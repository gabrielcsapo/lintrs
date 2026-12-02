//! Benchmark-only native port of `eslint-plugin-import-x`'s `no-cycle`. It is
//! not shipped: the n8n benchmark suite runs it in place of the JavaScript rule
//! to measure what a native import graph saves on a large project.
//!
//! import-x builds its module graph by resolving and re-parsing every
//! imported file. The Rust checker has already resolved and parsed them, so
//! this walks the program's graph instead. Semantics follow import-x 4.15
//! (`lib/rules/no-cycle.js` and the `ExportMap` it reads), including its
//! quirks; see the comments marked "import-x:".

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

use lintrs::native::{Rule, RuleContext, Value};
use lintrs::ts::ast::{self, Kind, ModifierFlags, Node, SourceFile};
use lintrs::ts::core::P;
use lintrs::ts::scanner;

/// One import or re-export of a module, as `ExportMap` records it.
#[derive(Clone)]
struct Declaration {
    source: String,
    line: usize,
    type_only: bool,
    dynamic: bool,
    external: bool,
}

/// `ExportMap`'s `imports`: resolved path to declarations, in insertion order.
struct Module {
    path: String,
    imports: Vec<(String, Vec<Declaration>)>,
}

/// Modules by resolved path, shared across the files of one project.
#[derive(Default)]
struct Modules(HashMap<String, Option<Arc<Module>>>);

const EXTENSIONS: [&str; 8] = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

fn line_of(file: P<SourceFile>, node: P<Node>) -> usize {
    let pos = scanner::get_token_pos_of_node(node, file, false);
    scanner::compute_line_of_position(file.ecma_line_map(), pos).max(0) as usize + 1
}

/// The resolved file name and whether it is an external library.
fn resolve(
    context: &RuleContext<'_>,
    file: P<SourceFile>,
    specifier: P<Node>,
) -> Option<(String, bool)> {
    let resolved = context
        .program
        .get_resolved_module_from_module_specifier(file, specifier)?;
    resolved.is_resolved().then(|| {
        (
            resolved.resolved_file_name.to_owned(),
            resolved.is_external_library_import,
        )
    })
}

fn is_string_literal(node: P<Node>) -> bool {
    node.kind() == Kind::StringLiteral
}

/// `import(...)` calls anywhere in the file, in source order.
fn dynamic_imports(node: P<Node>, out: &mut Vec<P<Node>>) {
    node.for_each_child(&mut |child| {
        if child.kind() == Kind::CallExpression
            && child
                .expression()
                .is_some_and(|callee| callee.kind() == Kind::ImportKeyword)
        {
            out.push(child);
        }
        dynamic_imports(child, out);
        false
    });
}

/// import-x: an import declaration is type-only when it says `import type`
/// or every specifier does. With no specifiers at all (`import "x"`) the
/// `every` check is vacuously true on the importer side only.
fn import_type_only(declaration: P<Node>, vacuous: bool) -> bool {
    let Some(clause) = declaration.import_clause() else {
        return vacuous;
    };
    if clause.is_type_only() {
        return true;
    }
    let clause = clause.as_import_clause();
    if clause.name.is_some() {
        return false;
    }
    match clause.named_bindings {
        Some(bindings) if bindings.kind() == Kind::NamedImports => {
            let elements = bindings.as_named_imports().elements().nodes();
            if elements.is_empty() {
                vacuous
            } else {
                elements.iter().all(|element| element.is_type_only())
            }
        }
        Some(_) => false,
        None => vacuous,
    }
}

/// import-x's `isUnambiguousModule`: any top-level import or export.
fn has_module_syntax(file: P<SourceFile>) -> bool {
    file.statements().nodes().iter().any(|&statement| {
        matches!(
            statement.kind(),
            Kind::ImportDeclaration | Kind::ExportDeclaration | Kind::ExportAssignment
        ) || ast::has_syntactic_modifier(statement, ModifierFlags::Export)
    })
}

fn build(context: &RuleContext<'_>, path: &str) -> Option<Arc<Module>> {
    if !EXTENSIONS.iter().any(|extension| path.ends_with(extension)) {
        return None;
    }
    let file = context.program.get_source_file(path)?;
    let mut imports: Vec<(String, Vec<Declaration>)> = Vec::new();
    let mut add = |resolved: String, declaration: Declaration, replace: bool| {
        match imports.iter_mut().find(|(path, _)| *path == resolved) {
            // import-x: a dynamic import `set`s, replacing earlier declarations
            // but keeping the entry's position.
            Some((_, declarations)) if replace => *declarations = vec![declaration],
            Some((_, declarations)) => declarations.push(declaration),
            None => imports.push((resolved, vec![declaration])),
        }
    };
    let declaration =
        |specifier: P<Node>, type_only: bool, dynamic: bool, external: bool| Declaration {
            source: specifier.text().to_owned(),
            line: line_of(file, specifier),
            type_only,
            dynamic,
            external,
        };
    // import-x: dynamic imports are recorded first, during a full traversal.
    let mut calls = Vec::new();
    dynamic_imports(file.as_node(), &mut calls);
    for call in &calls {
        if let Some(&specifier) = call.arguments().first()
            && is_string_literal(specifier)
            && let Some((resolved, external)) = resolve(context, file, specifier)
        {
            add(
                resolved,
                declaration(specifier, false, true, external),
                true,
            );
        }
    }
    if calls.is_empty() && !has_module_syntax(file) {
        return None;
    }
    for &statement in file.statements().nodes() {
        let (specifier, type_only) = match statement.kind() {
            Kind::ImportDeclaration => (
                statement.module_specifier(),
                import_type_only(statement, false),
            ),
            Kind::ExportDeclaration => {
                let export = statement.as_export_declaration();
                match export.export_clause {
                    // `export * from`: type-only with `export type *`.
                    None => (export.module_specifier, export.is_type_only),
                    // import-x: `export * as ns from` adds no dependency.
                    Some(clause) if clause.kind() == Kind::NamespaceExport => continue,
                    // import-x: re-export specifiers have no `importKind`, so
                    // named re-exports are never type-only.
                    Some(_) => (export.module_specifier, false),
                }
            }
            _ => continue,
        };
        if let Some(specifier) = specifier.filter(|&specifier| is_string_literal(specifier))
            && let Some((resolved, external)) = resolve(context, file, specifier)
        {
            add(
                resolved,
                declaration(specifier, type_only, false, external),
                false,
            );
        }
    }
    Some(Arc::new(Module {
        path: file.file_name().to_owned(),
        imports,
    }))
}

fn module(context: &RuleContext<'_>, modules: &mut Modules, path: &str) -> Option<Arc<Module>> {
    if let Some(module) = modules.0.get(path) {
        return module.clone();
    }
    let module = build(context, path);
    modules.0.insert(path.to_owned(), module.clone());
    module
}

struct NoCycle {
    max_depth: usize,
    ignore_external: bool,
    allow_unsafe_dynamic: bool,
}

impl NoCycle {
    fn new(options: &Value) -> Result<Box<dyn Rule>, String> {
        // The rule's first option object (or an options array, defensively).
        let options = if options.is_array() {
            options.get(0).unwrap_or(&Value::Null)
        } else {
            options
        };
        let max_depth = match options.get("maxDepth") {
            Some(Value::Number(depth)) => depth
                .as_u64()
                .ok_or("maxDepth must be a positive integer")?
                as usize,
            Some(Value::String(infinity)) if infinity == "∞" => usize::MAX,
            None => usize::MAX,
            Some(other) => return Err(format!("unsupported maxDepth: {other}")),
        };
        let flag = |name: &str| options.get(name).and_then(Value::as_bool).unwrap_or(false);
        for unsupported in ["ignore", "commonjs", "amd"] {
            if options.get(unsupported).is_some() {
                return Err(format!(
                    "no-cycle option `{unsupported}` is not supported yet"
                ));
            }
        }
        Ok(Box::new(NoCycle {
            max_depth,
            ignore_external: flag("ignoreExternal"),
            allow_unsafe_dynamic: flag("allowUnsafeDynamicCyclicDependency"),
        }))
    }

    /// import-x's `detectCycle` breadth-first search from `imported`; the
    /// route of the declaration that closes the cycle.
    fn find_cycle(
        &self,
        context: &RuleContext<'_>,
        modules: &mut Modules,
        traversed: &mut HashSet<String>,
        filename: &str,
        imported: Arc<Module>,
    ) -> Option<Vec<Declaration>> {
        let mut untraversed: VecDeque<(Option<Arc<Module>>, Vec<Declaration>)> =
            VecDeque::from([(Some(imported), Vec::new())]);
        while let Some((module_entry, route)) = untraversed.pop_front() {
            let Some(current) = module_entry else {
                continue;
            };
            if !traversed.insert(current.path.clone()) {
                continue;
            }
            'imports: for (path, declarations) in &current.imports {
                if traversed.contains(path) {
                    continue;
                }
                let to_traverse: Vec<&Declaration> = declarations
                    .iter()
                    .filter(|declaration| {
                        !(self.ignore_external && declaration.external) && !declaration.type_only
                    })
                    .collect();
                if self.allow_unsafe_dynamic
                    && to_traverse.iter().any(|declaration| declaration.dynamic)
                {
                    // import-x: `return` ends this module's search, not just this import.
                    break 'imports;
                }
                if path == filename && !to_traverse.is_empty() {
                    return Some(route);
                }
                if route.len() + 1 < self.max_depth {
                    for declaration in to_traverse {
                        let mut next = route.clone();
                        next.push(declaration.clone());
                        untraversed.push_back((module(context, modules, path), next));
                    }
                }
            }
        }
        None
    }
}

impl Rule for NoCycle {
    fn listens_to(&self, _kind: Kind) -> bool {
        false
    }

    fn visit(&self, _node: P<Node>, _context: &mut RuleContext<'_>) {}

    fn initialize(&self, context: &mut RuleContext<'_>) {
        let file = context.source_file;
        let filename = file.file_name().to_owned();
        // Importers in source order: top-level imports and re-exports, and
        // `import()` calls anywhere.
        let mut importers: Vec<(P<Node>, P<Node>, bool)> = Vec::new();
        for &statement in file.statements().nodes() {
            match statement.kind() {
                Kind::ImportDeclaration => {
                    // import-x: type-only imports never start a search, including
                    // `import "x"`, whose empty specifier list passes `every`.
                    if !import_type_only(statement, true)
                        && let Some(specifier) = statement.module_specifier()
                    {
                        importers.push((statement, specifier, false));
                    }
                }
                Kind::ExportDeclaration => {
                    if let Some(specifier) = statement.module_specifier() {
                        importers.push((statement, specifier, false));
                    }
                }
                _ => {}
            }
        }
        let mut calls = Vec::new();
        dynamic_imports(file.as_node(), &mut calls);
        for call in calls {
            if let Some(&specifier) = call.arguments().first()
                && is_string_literal(specifier)
                && call.arguments().len() == 1
            {
                importers.push((call, specifier, true));
            }
        }
        importers.sort_by_key(|(node, _, _)| node.pos());

        let cache = context.cache::<Modules>();
        let mut modules = cache.lock().unwrap();
        let mut traversed = HashSet::new();
        let mut reports = Vec::new();
        for (importer, specifier, dynamic) in importers {
            if !is_string_literal(specifier) || (self.allow_unsafe_dynamic && dynamic) {
                continue;
            }
            let Some((resolved, external)) = resolve(context, file, specifier) else {
                continue;
            };
            if self.ignore_external && external {
                continue;
            }
            let Some(imported) = module(context, &mut modules, &resolved) else {
                continue;
            };
            if imported.path == filename {
                continue;
            }
            if let Some(route) =
                self.find_cycle(context, &mut modules, &mut traversed, &filename, imported)
            {
                reports.push((importer, route));
            }
        }
        drop(modules);
        for (importer, route) in reports {
            if route.is_empty() {
                context.report_with_id(
                    importer,
                    "Dependency cycle detected",
                    "cycle",
                    node_type(importer),
                );
            } else {
                let route = route
                    .iter()
                    .map(|declaration| format!("{}:{}", declaration.source, declaration.line))
                    .collect::<Vec<_>>()
                    .join("=>");
                context.report_with_id(
                    importer,
                    format!("Dependency cycle via \"{route}\""),
                    "cycleSource",
                    node_type(importer),
                );
            }
        }
    }
}

fn node_type(node: P<Node>) -> &'static str {
    match node.kind() {
        Kind::ImportDeclaration => "ImportDeclaration",
        Kind::CallExpression => "ImportExpression",
        _ if node.as_export_declaration().export_clause.is_none() => "ExportAllDeclaration",
        _ => "ExportNamedDeclaration",
    }
}

lintrs::export_rules! {
    "no-cycle" => NoCycle::new,
}
