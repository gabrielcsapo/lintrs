//! Facade for native (Rust) lint rules loaded from dynamic libraries.
//!
//! Rule libraries are compiled against this crate (named `lintrs`) and are
//! loaded with `dlopen`; the Rust ABI is shared because the rule, this crate
//! and the in-process binding all come from the same rustc and the same
//! dependency graph. `RulesBundle::fingerprint` is checked before any rule
//! runs.

// Boundary types must resolve to this crate's dependency graph, never to an
// instance the plugin may also depend on. Re-exporting them lets the macro
// and plugin code go through `$crate::native::...` unconditionally. `serde`
// (with `derive`) is the instance `Value` deserializes into, so rule option
// types derive from it.
pub use serde;
pub use serde_json::{self, Value};
use tsrs_ast::{Kind, Node, NodeFlags, SourceFile, Symbol};
use tsrs_checker::{Checker, Type, TypeFlags};
use tsrs_compiler::Program;
use tsrs_core::P;

use crate::host::NativeRuleState;

/// ESLint source locations use one-based lines and zero-based UTF-16 columns.
/// Line zero is preserved for diagnostics about project configuration.
/// Column -1 preserves column-zero directive diagnostics in ESLint output.
#[derive(Clone, Copy)]
pub struct Position {
    pub line: u32,
    pub column: i32,
}

#[derive(Clone, Copy)]
pub struct Location {
    pub start: Position,
    pub end: Option<Position>,
}

/// Whether any declaration of `symbol` carries a JSDoc tag named `name`.
/// Mirrors the tag selection of `tsrs_ls::get_symbol_jsdoc_tags`.
pub fn symbol_has_jsdoc_tag(symbol: P<Symbol>, name: &str) -> bool {
    symbol.declarations().iter().any(|&declaration| {
        let tags = declaration_jsdoc_tags(declaration);
        // A @typedef/@callback comment documents no particular declaration
        // unless it also carries @param/@return.
        let typedef = tags
            .iter()
            .any(|tag| matches!(tag.kind(), Kind::JSDocTypedefTag | Kind::JSDocCallbackTag));
        let signature = tags
            .iter()
            .any(|tag| matches!(tag.kind(), Kind::JSDocParameterTag | Kind::JSDocReturnTag));
        (!typedef || signature) && tags.iter().any(|tag| tag.tag_name().text() == name)
    })
}

/// The tags of the JSDoc comment attached to a declaration, following the
/// comment location chain (tsrs_ls `declaration_jsdoc_tags`).
fn declaration_jsdoc_tags(node: P<Node>) -> &'static [P<Node>] {
    if node.flags().intersects(NodeFlags::JSDoc) {
        return &[];
    }
    let mut current = Some(node);
    while let Some(node) = current {
        if let Some(jsdoc) = node.jsdoc(None).last()
            && let Some(tags) = jsdoc.as_jsdoc().tags
        {
            return tags.nodes();
        }
        current = tsrs_ast::get_next_jsdoc_comment_location(node);
    }
    &[]
}

/// Unwraps `ParenthesizedExpression` wrappers around `node`, matching ESTree's
/// default parenthesization-transparent expression hierarchy.
#[inline]
pub fn unparen(mut node: P<Node>) -> P<Node> {
    while node.kind() == Kind::ParenthesizedExpression {
        node = node.as_parenthesized_expression().expression();
    }
    node
}

/// Returns `node`'s nearest non-`ParenthesizedExpression` ancestor, matching
/// ESTree's `node.parent`.
#[inline]
pub fn estree_parent(node: P<Node>) -> Option<P<Node>> {
    let mut parent = node.parent();
    while let Some(current) = parent {
        if current.kind() != Kind::ParenthesizedExpression {
            return Some(current);
        }
        parent = current.parent();
    }
    None
}

/// Returns `(start, end)` UTF-8 byte offsets of `node` in `source_file`,
/// skipping leading trivia so `start` aligns with ESLint's token start.
#[inline]
pub fn token_range(node: P<Node>, source_file: P<SourceFile>) -> (u32, u32) {
    let pos = tsrs_scanner::get_token_pos_of_node(node, source_file, false);
    (pos.max(0) as u32, node.end().max(0) as u32)
}

/// Returns `node`'s source slice in `source_file` without leading trivia.
#[inline]
pub fn node_text(node: P<Node>, source_file: P<SourceFile>) -> &'static str {
    let (start, end) = token_range(node, source_file);
    source_file
        .text()
        .get(start as usize..end as usize)
        .unwrap_or("")
}

/// Flattens `ty` into its leaf union constituents (or `[ty]` when `ty` is not a
/// union type).
pub fn union_parts(ty: P<Type>) -> Vec<P<Type>> {
    if !ty.flags().intersects(TypeFlags::Union) {
        return vec![ty];
    }
    let mut out = Vec::new();
    fn collect(current: P<Type>, out: &mut Vec<P<Type>>) {
        if current.flags().intersects(TypeFlags::Union) {
            for &part in current.types() {
                collect(part, out);
            }
        } else {
            out.push(current);
        }
    }
    collect(ty, &mut out);
    out
}

/// Whether `ty` (or any constituent when `ty` is a union) intersects `flag`.
pub fn type_has_flag(ty: P<Type>, flag: TypeFlags) -> bool {
    if ty.flags().intersects(flag) {
        return true;
    }
    if ty.flags().intersects(TypeFlags::Union) {
        return ty
            .types()
            .iter()
            .copied()
            .any(|part| type_has_flag(part, flag));
    }
    false
}

/// Resolves a type parameter to its base constraint when present, otherwise
/// returns `ty` unchanged.
#[inline]
pub fn base_constraint_or_self(checker: &mut Checker, ty: P<Type>) -> P<Type> {
    if ty.flags().intersects(TypeFlags::TypeParameter) {
        checker
            .get_base_constraint_of_type_exported(ty)
            .unwrap_or(ty)
    } else {
        ty
    }
}

/// Whether `symbol` has at least one declaration in a TypeScript default
/// library file (`lib.*.d.ts`).
pub fn is_default_library_symbol(program: &Program, symbol: P<Symbol>) -> bool {
    symbol.declarations().iter().any(|&decl| {
        tsrs_ast::get_source_file_of_node(decl)
            .is_some_and(|sf| program.is_source_file_default_library(sf.path()))
    })
}

/// tsrs types re-exported so rule libraries name them through this crate.
pub mod ts {
    pub use tsrs_ast as ast;
    pub use tsrs_checker as checker;
    pub use tsrs_compiler as compiler;
    pub use tsrs_core as core;
    pub use tsrs_scanner as scanner;
}

/// Identifies the exact Rust ABI surface a rule library was compiled for:
/// this crate's version, the pinned tsrs revision, and the rustc that built
/// the in-process binding. A library built for any other combination refuses
/// to load.
pub const ABI_FINGERPRINT: &str = concat!(
    "lintrs/",
    env!("CARGO_PKG_VERSION"),
    "/native-5/tsrs-c21a36ef/rustc-",
    env!("LINTRS_RUSTC_VERSION"),
    "/",
    env!("LINTRS_BUILD_ID")
);

/// Exposed for the single-copy guarantee: a rule library resolves this static
/// in the already-loaded image, so its address must match ours.
pub static LINTRS_PROBE: u8 = 0x42;

pub fn probe_address() -> usize {
    &LINTRS_PROBE as *const u8 as usize
}

pub trait Rule {
    /// Called once per file before traversal. Override to inspect the source
    /// file or prime per-file state.
    fn initialize(&self, _context: &mut RuleContext<'_>) {}
    fn listens_to(&self, kind: Kind) -> bool;
    fn visit(&self, node: P<Node>, context: &mut RuleContext<'_>);
    /// Called after the children of a node selected by `listens_to`.
    fn exit(&self, _node: P<Node>, _context: &mut RuleContext<'_>) {}
}

#[derive(Clone)]
pub struct Fix {
    /// UTF-8 byte offsets into the source text.
    pub pos: u32,
    pub end: u32,
    pub text: String,
}

#[derive(Clone)]
pub struct Utf16Fix {
    /// UTF-8 byte offsets into the source text, as with `Fix`.
    pub pos: u32,
    pub end: u32,
    /// JavaScript string code units, including unpaired surrogates.
    pub text: Vec<u16>,
}

#[derive(Clone)]
pub struct Suggestion {
    pub desc: String,
    pub fix: Fix,
    pub message_id: Option<String>,
    pub data: Option<Value>,
}

pub struct Diagnostic {
    pub rule_id: String,
    pub message: String,
    pub pos: u32,
    pub end: u32,
    pub fix: Option<Fix>,
    pub fix_utf16: Option<Utf16Fix>,
    pub suggestions: Vec<Suggestion>,
    pub message_id: Option<String>,
    pub node_type: Option<String>,
    pub location: Option<Location>,
}

/// Either a node (reported over its full range) or an explicit range.
/// All positions and ranges in this API are UTF-8 byte offsets into the
/// source text, the same units `Node::pos`/`Node::end` use; the runner
/// converts them to UTF-16 code units once at the boundary.
pub enum ReportTarget {
    Node(P<Node>),
    Range { pos: u32, end: u32 },
}

impl From<P<Node>> for ReportTarget {
    fn from(node: P<Node>) -> Self {
        ReportTarget::Node(node)
    }
}

impl From<(u32, u32)> for ReportTarget {
    fn from((pos, end): (u32, u32)) -> Self {
        ReportTarget::Range { pos, end }
    }
}

pub struct RuleContext<'a> {
    pub source_file: P<SourceFile>,
    pub program: &'static Program,
    pub checker: &'a mut Checker,
    pub options: &'a Value,
    rule_id: &'a str,
    diagnostics: &'a mut Vec<Diagnostic>,
    state: &'a NativeRuleState,
    cache_key: &'a str,
}

impl<'a> RuleContext<'a> {
    /// Built by the lintrs runner for each rule call.
    #[doc(hidden)]
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        source_file: P<SourceFile>,
        program: &'static Program,
        checker: &'a mut Checker,
        options: &'a Value,
        rule_id: &'a str,
        diagnostics: &'a mut Vec<Diagnostic>,
        state: &'a NativeRuleState,
        cache_key: &'a str,
    ) -> Self {
        Self {
            source_file,
            program,
            checker,
            options,
            rule_id,
            diagnostics,
            state,
            cache_key,
        }
    }
    /// Shared across files for this rule's library, id and options, within one
    /// snapshot, project and checker. A replacement checker starts empty.
    pub fn cache<T: Default + Send + 'static>(&self) -> std::sync::Arc<std::sync::Mutex<T>> {
        self.state.cache(self.cache_key)
    }

    pub fn report(&mut self, target: impl Into<ReportTarget>, message: impl Into<String>) {
        let (pos, end) = self.range(target);
        self.diagnostics.push(Diagnostic {
            rule_id: self.rule_id.to_string(),
            message: message.into(),
            pos,
            end,
            fix: None,
            suggestions: Vec::new(),
            message_id: None,
            node_type: None,
            location: None,
            fix_utf16: None,
        });
    }

    /// Reports an explicit ESLint location independently of source offsets.
    /// Lines are one-based (zero is allowed); columns are zero-based UTF-16.
    /// Column -1 produces ESLint column zero for directive diagnostics.
    /// Omit the end to retain a start-only diagnostic. Fix offsets remain UTF-8.
    pub fn report_at_location(
        &mut self,
        location: Location,
        message: impl Into<String>,
    ) -> &mut Diagnostic {
        self.report((0, 0), message);
        let diagnostic = self.diagnostics.last_mut().unwrap();
        diagnostic.location = Some(location);
        diagnostic
    }

    pub fn report_with_id(
        &mut self,
        target: impl Into<ReportTarget>,
        message: impl Into<String>,
        message_id: impl Into<String>,
        node_type: impl Into<String>,
    ) -> &mut Diagnostic {
        self.report(target, message);
        let diagnostic = self.diagnostics.last_mut().unwrap();
        diagnostic.message_id = Some(message_id.into());
        diagnostic.node_type = Some(node_type.into());
        diagnostic
    }

    pub fn report_with_fix(
        &mut self,
        target: impl Into<ReportTarget>,
        message: impl Into<String>,
        fix: Fix,
    ) {
        let (pos, end) = self.range(target);
        self.diagnostics.push(Diagnostic {
            rule_id: self.rule_id.to_string(),
            message: message.into(),
            pos,
            end,
            fix: Some(fix),
            suggestions: Vec::new(),
            message_id: None,
            node_type: None,
            location: None,
            fix_utf16: None,
        });
    }

    pub fn report_with_suggestions(
        &mut self,
        target: impl Into<ReportTarget>,
        message: impl Into<String>,
        suggestions: Vec<Suggestion>,
    ) {
        let (pos, end) = self.range(target);
        self.diagnostics.push(Diagnostic {
            rule_id: self.rule_id.to_string(),
            message: message.into(),
            pos,
            end,
            fix: None,
            suggestions,
            message_id: None,
            node_type: None,
            location: None,
            fix_utf16: None,
        });
    }

    /// Returns `(start, end)` UTF-8 byte offsets of `node` without leading trivia.
    #[inline]
    pub fn node_range(&self, node: P<Node>) -> (u32, u32) {
        token_range(node, self.source_file)
    }

    /// Returns `node`'s source slice without leading trivia.
    #[inline]
    pub fn node_text(&self, node: P<Node>) -> &'static str {
        node_text(node, self.source_file)
    }

    fn range(&self, target: impl Into<ReportTarget>) -> (u32, u32) {
        match target.into() {
            ReportTarget::Node(node) => token_range(node, self.source_file),
            ReportTarget::Range { pos, end } => (pos, end),
        }
    }
}

/// `fn(&options) -> Result<Box<dyn Rule>, String>` per exported rule name.
/// The boundary is Rust-ABI by design: plugin, facade and binding share one
/// compiler, so `Result`/`Box<dyn>`/`&str` cross it unchanged.
#[allow(improper_ctypes_definitions)]
pub type RuleFactory = unsafe extern "C" fn(&Value) -> Result<Box<dyn Rule>, String>;

#[repr(C)]
pub struct RuleEntry {
    pub name: &'static str,
    pub create: RuleFactory,
}

#[repr(C)]
pub struct RulesBundle {
    pub fingerprint: &'static str,
    pub rules: &'static [RuleEntry],
}

/// Constructor for option-less rules: `export_rules!("id" => simple::<R>)`.
pub fn simple<R: Rule + Default + 'static>(_options: &Value) -> Result<Box<dyn Rule>, String> {
    Ok(Box::new(R::default()))
}

/// Deserializes ESLint rule options into `T`, returning `T::default()` when no
/// option was supplied (`null` or `[]`) and unwrapping a single-element option
/// tuple (`[opts]`) when `T` deserializes from that inner value.
pub fn parse_options<T: serde::de::DeserializeOwned + Default>(
    options: &Value,
) -> Result<T, String> {
    match options {
        Value::Null => Ok(T::default()),
        Value::Array(items) if items.is_empty() => Ok(T::default()),
        Value::Array(items) if items.len() == 1 => serde_json::from_value(items[0].clone())
            .or_else(|_| serde_json::from_value(options.clone()))
            .map_err(|error| error.to_string()),
        _ => serde_json::from_value(options.clone()).map_err(|error| error.to_string()),
    }
}

/// Constructor for rules whose options deserialize with `serde` into `O`:
/// `export_rules!("id" => configured::<MyOptions, MyRule>)`.
pub fn configured<O, R>(options: &Value) -> Result<Box<dyn Rule>, String>
where
    O: serde::de::DeserializeOwned + Default,
    R: Rule + From<O> + 'static,
{
    parse_options::<O>(options).map(|parsed| Box::new(R::from(parsed)) as Box<dyn Rule>)
}

#[macro_export]
macro_rules! export_rules {
    ($($name:literal => $create:expr),+ $(,)?) => {
        static __LINTRS_RULES: &[$crate::native::RuleEntry] = &[
            $(
                $crate::native::RuleEntry {
                    name: $name,
                    create: {
                        struct __LintrsFactory;
                        impl __LintrsFactory {
                            #[allow(improper_ctypes_definitions)]
                            unsafe extern "C" fn call(
                                options: &$crate::native::Value,
                            ) -> Result<Box<dyn $crate::native::Rule>, String> {
                                ($create)(options)
                            }
                        }
                        __LintrsFactory::call
                    },
                }
            ),+
        ];
        static __LINTRS_BUNDLE: $crate::native::RulesBundle =
            $crate::native::RulesBundle {
                fingerprint: $crate::native::ABI_FINGERPRINT,
                rules: __LINTRS_RULES,
            };
        #[allow(improper_ctypes_definitions)]
        #[unsafe(no_mangle)]
        pub extern "C" fn lintrs_rules_v0() -> &'static $crate::native::RulesBundle {
            &__LINTRS_BUNDLE
        }
    };
}

pub use crate::export_rules;

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, Default, PartialEq, Eq, serde::Deserialize)]
    #[serde(default, deny_unknown_fields)]
    struct SampleOptions {
        allow: bool,
        names: Vec<String>,
    }

    struct SampleRule(SampleOptions);

    impl From<SampleOptions> for SampleRule {
        fn from(options: SampleOptions) -> Self {
            Self(options)
        }
    }

    impl Rule for SampleRule {
        fn listens_to(&self, _kind: Kind) -> bool {
            self.0.allow
        }
        fn visit(&self, _node: P<Node>, _context: &mut RuleContext<'_>) {}
    }

    #[test]
    fn parse_options_and_configured_support_empty_object_and_single_item_tuple_forms() {
        assert_eq!(
            parse_options::<SampleOptions>(&Value::Null).unwrap(),
            SampleOptions::default()
        );
        assert_eq!(
            parse_options::<SampleOptions>(&serde_json::json!([])).unwrap(),
            SampleOptions::default()
        );
        assert_eq!(
            parse_options::<SampleOptions>(&serde_json::json!({"allow": true, "names": ["a"]}))
                .unwrap(),
            SampleOptions {
                allow: true,
                names: vec!["a".into()],
            }
        );
        assert_eq!(
            parse_options::<SampleOptions>(&serde_json::json!([{"allow": true, "names": ["b"]}]))
                .unwrap(),
            SampleOptions {
                allow: true,
                names: vec!["b".into()],
            }
        );
        assert_eq!(
            parse_options::<Vec<String>>(&serde_json::json!(["only"])).unwrap(),
            vec!["only".to_string()]
        );
        assert!(parse_options::<SampleOptions>(&serde_json::json!({"unknown": 1})).is_err());

        let default_rule = configured::<SampleOptions, SampleRule>(&serde_json::json!([])).unwrap();
        assert!(!default_rule.listens_to(Kind::Identifier));
        let enabled_rule =
            configured::<SampleOptions, SampleRule>(&serde_json::json!([{"allow": true}])).unwrap();
        assert!(enabled_rule.listens_to(Kind::Identifier));
    }
}
