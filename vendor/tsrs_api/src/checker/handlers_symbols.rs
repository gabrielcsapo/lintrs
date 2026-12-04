// Modified by lintrs: see vendor/tsrs_api/README.md.
// Symbol-centric handlers (Go tsc/internal/api/session.go: handleGetSymbol*, handleGetTypeOfSymbol*,
// handleResolveName, handleGetSymbolsInScope, symbol property handlers, alias/module/JSDoc handlers).

use std::cmp::Ordering;

use tsrs_ast::{Symbol, SymbolFlags};
use tsrs_core::json::Value;
use tsrs_core::P;

use super::host::{CachedFileScope, CheckerError, CheckerHost, CheckerResult};
use super::params::{Params, SymbolReference, SYMBOL_OWNER_KIND_FILE, SYMBOL_OWNER_KIND_SNAPSHOT};
use super::setup::{file_symbol_response, symbol_owner_file, touching_property_name_at_utf16, Setup, SnapshotCtx};
use super::symbol_index::source_file_symbol;

fn setup<'h>(host: &'h dyn CheckerHost, p: &Params) -> CheckerResult<Setup<'h>> {
    Setup::new(host, p.u64("snapshot")?, p.project()?)
}

pub(crate) fn get_symbol_at_position(host: &dyn CheckerHost, p: &Params) -> CheckerResult<Value> {
    let mut s = setup(host, p)?;
    let file = s.source_file(&p.document("file")?)?;
    let node = touching_property_name_at_utf16(file, p.u32("position")?);
    let symbol = s.c().get_symbol_at_location_exported(node);
    s.opt_symbol_response(symbol)
}

pub(crate) fn get_symbols_at_positions(host: &dyn CheckerHost, p: &Params) -> CheckerResult<Value> {
    let mut s = setup(host, p)?;
    let file = s.source_file(&p.document("file")?)?;
    let positions = p.u32_array("positions")?;
    let mut out = Vec::with_capacity(positions.len());
    for pos in positions {
        let node = touching_property_name_at_utf16(file, pos);
        let symbol = s.c().get_symbol_at_location_exported(node);
        out.push(s.opt_symbol_response(symbol)?);
    }
    Ok(Value::Array(out))
}

pub(crate) fn get_symbol_at_location(host: &dyn CheckerHost, p: &Params) -> CheckerResult<Value> {
    let mut s = setup(host, p)?;
    let node = s.resolve_node(p.string("location")?)?;
    let symbol = s.c().get_symbol_at_location_exported(node);
    s.opt_symbol_response(symbol)
}

pub(crate) fn get_symbols_at_locations(host: &dyn CheckerHost, p: &Params) -> CheckerResult<Value> {
    let mut s = setup(host, p)?;
    let locations = p.string_array("locations")?;
    let mut out = Vec::with_capacity(locations.len());
    for loc in locations {
        let node = s.resolve_node(loc)?;
        let symbol = s.c().get_symbol_at_location_exported(node);
        out.push(s.opt_symbol_response(symbol)?);
    }
    Ok(Value::Array(out))
}

pub(crate) fn get_symbol_of_source_file(host: &dyn CheckerHost, p: &Params) -> CheckerResult<Value> {
    let mut s = setup(host, p)?;
    let file = s.source_file(&p.document("file")?)?;
    let symbol = s.c().get_symbol_at_location_exported(file.as_node());
    s.opt_symbol_response(symbol)
}

pub(crate) fn get_symbols_of_source_files(host: &dyn CheckerHost, p: &Params) -> CheckerResult<Value> {
    let mut s = setup(host, p)?;
    let files = p.documents("files")?;
    let mut out = Vec::with_capacity(files.len());
    for f in &files {
        let file = s.source_file(f)?;
        let symbol = s.c().get_symbol_at_location_exported(file.as_node());
        out.push(s.opt_symbol_response(symbol)?);
    }
    Ok(Value::Array(out))
}

#[derive(Clone, Copy)]
pub(crate) enum SymbolTypeQuery {
    TypeOf,
    DeclaredType,
    NonMissingType,
}

pub(crate) fn get_type_of_symbol(host: &dyn CheckerHost, p: &Params, query: SymbolTypeQuery) -> CheckerResult<Value> {
    let mut s = setup(host, p)?;
    let symbol = s.resolve_symbol(&p.symbol_ref("symbol")?)?;
    let t = match query {
        SymbolTypeQuery::TypeOf => s.c().get_type_of_symbol_exported(symbol),
        SymbolTypeQuery::DeclaredType => s.c().get_declared_type_of_symbol_exported(symbol),
        SymbolTypeQuery::NonMissingType => s.c().get_non_missing_type_of_symbol_exported(symbol),
    };
    s.type_response(t)
}

pub(crate) fn get_types_of_symbols(host: &dyn CheckerHost, p: &Params) -> CheckerResult<Value> {
    let mut s = setup(host, p)?;
    let refs = p.symbol_refs("symbols")?;
    let mut out = Vec::with_capacity(refs.len());
    for r in &refs {
        let symbol = s.resolve_symbol(r)?;
        let t = s.c().get_type_of_symbol_exported(symbol);
        out.push(s.type_response(t)?);
    }
    Ok(Value::Array(out))
}

pub(crate) fn resolve_name(host: &dyn CheckerHost, p: &Params) -> CheckerResult<Value> {
    let mut s = setup(host, p)?;
    let file = p.opt_document("file")?;
    let location = s.resolve_location(p.string("location")?, file.as_ref(), p.opt_u32("position")?)?;
    let meaning = SymbolFlags::from_bits_retain(p.u32("meaning")?);
    let name = p.string("name")?;
    let exclude_globals = p.bool("excludeGlobals")?;
    // Go `Checker.ResolveName(name, location, meaning, excludeGlobals)` accepts a nil location.
    let symbol = s.c().resolve_name_exported(name, location, meaning, exclude_globals);
    s.opt_symbol_response(symbol)
}

pub(crate) fn get_symbols_in_scope(host: &dyn CheckerHost, p: &Params) -> CheckerResult<Value> {
    let mut s = setup(host, p)?;
    let file = p.opt_document("file")?;
    let location = s.resolve_location(p.string("location")?, file.as_ref(), p.opt_u32("position")?)?;
    let Some(location) = location else {
        return Err(CheckerError::client("getSymbolsInScope requires a location"));
    };
    let meaning = SymbolFlags::from_bits_retain(p.u32("meaning")?);
    let symbols = s.c().get_symbols_in_scope_exported(location, meaning);
    s.symbols_response(&symbols)
}

pub(crate) fn get_shorthand_assignment_value_symbol(host: &dyn CheckerHost, p: &Params) -> CheckerResult<Value> {
    let mut s = setup(host, p)?;
    let node = s.resolve_node(p.string("location")?)?;
    let symbol = s.c().get_shorthand_assignment_value_symbol(Some(node));
    s.opt_symbol_response(symbol)
}

pub(crate) fn get_export_specifier_local_target_symbol(host: &dyn CheckerHost, p: &Params) -> CheckerResult<Value> {
    let mut s = setup(host, p)?;
    let node = s.resolve_node(p.string("location")?)?;
    let symbol = s.c().get_export_specifier_local_target_symbol(node);
    s.opt_symbol_response(symbol)
}

#[derive(Clone, Copy)]
pub(crate) enum AliasQuery {
    Aliased,
    ImmediateAliased,
    Target,
    ExportSymbol,
}

pub(crate) fn alias_query(host: &dyn CheckerHost, p: &Params, query: AliasQuery) -> CheckerResult<Value> {
    let mut s = setup(host, p)?;
    let symbol = s.resolve_symbol(&p.symbol_ref("symbol")?)?;
    let result = match query {
        AliasQuery::Aliased => Some(s.c().get_aliased_symbol(symbol)),
        AliasQuery::ImmediateAliased => s.c().get_immediate_aliased_symbol_exported(symbol),
        AliasQuery::Target => s.c().get_target_symbol_exported(symbol),
        AliasQuery::ExportSymbol => Some(s.c().get_export_symbol_of_symbol(symbol)),
    };
    s.opt_symbol_response(result)
}

pub(crate) fn get_fully_qualified_name(host: &dyn CheckerHost, p: &Params) -> CheckerResult<Value> {
    let mut s = setup(host, p)?;
    let symbol = s.resolve_symbol(&p.symbol_ref("symbol")?)?;
    Ok(Value::String(s.c().get_fully_qualified_name_exported(symbol)))
}

pub(crate) fn get_exports_of_module(host: &dyn CheckerHost, p: &Params) -> CheckerResult<Value> {
    let mut s = setup(host, p)?;
    let symbol = s.resolve_symbol(&p.symbol_ref("symbol")?)?;
    let mut exports = s.c().get_exports_of_module_exported(symbol);
    if exports.is_empty() {
        return Ok(Value::Array(Vec::new())); // Go nil slice: json/v2 encodes []
    }
    sort_by_checker(&mut s, &mut exports);
    s.symbols_response(&exports)
}

pub(crate) fn get_member_in_module_exports(host: &dyn CheckerHost, p: &Params) -> CheckerResult<Value> {
    let mut s = setup(host, p)?;
    let symbol = s.resolve_symbol(&p.symbol_ref("symbol")?)?;
    let member = s.c().try_get_member_in_module_exports(p.string("name")?, symbol);
    s.opt_symbol_response(member)
}

pub(crate) fn get_jsdoc_tags(host: &dyn CheckerHost, p: &Params) -> CheckerResult<Value> {
    let s = setup(host, p)?;
    let symbol = s.resolve_symbol(&p.symbol_ref("symbol")?)?;
    let tags = tsrs_ls::get_symbol_jsdoc_tags(Some(symbol));
    if tags.is_empty() {
        return Ok(Value::Array(Vec::new())); // Go nil slice: json/v2 encodes []
    }
    let mut out = Vec::with_capacity(tags.len());
    for tag in tags {
        let mut o = super::json::obj();
        o.set("name", Value::String(tag.name));
        o.str_nonempty("text", &tag.text);
        out.push(o.build());
    }
    Ok(Value::Array(out))
}

pub(crate) fn get_documentation_comment(host: &dyn CheckerHost, p: &Params) -> CheckerResult<Value> {
    let mut s = setup(host, p)?;
    let symbol = s.resolve_symbol(&p.symbol_ref("symbol")?)?;
    Ok(Value::String(tsrs_ls::get_symbol_documentation_comment(s.c(), Some(symbol))))
}

pub(crate) fn is_readonly_symbol(host: &dyn CheckerHost, p: &Params) -> CheckerResult<Value> {
    let mut s = setup(host, p)?;
    let symbol = s.resolve_symbol(&p.symbol_ref("symbol")?)?;
    Ok(Value::Bool(s.c().is_readonly_symbol_exported(symbol)))
}

/// Go `handleGetReferencesToSymbolInFile`.
pub(crate) fn get_references_to_symbol_in_file(host: &dyn CheckerHost, p: &Params) -> CheckerResult<Value> {
    let mut s = setup(host, p)?;
    let file = s.source_file(&p.document("file")?)?;
    let symbol = s.resolve_symbol(&p.symbol_ref("symbol")?)?;
    let refs = s.c().get_references_to_symbol_in_file(file, symbol);
    Ok(Value::Array(refs.into_iter().map(|n| host.node_handle(n).map(Value::String)).collect::<CheckerResult<_>>()?))
}

/// `slices.SortFunc(symbols, checker.CompareSymbols)`.
fn sort_by_checker(s: &mut Setup, symbols: &mut [P<Symbol>]) {
    let c = s.c();
    symbols.sort_by(|a, b| c.compare_symbols_exported(Some(*a), Some(*b)).cmp(&0));
}

// --- Symbol property handlers that Go serves without a checker (resolveSymbolReference) ---

/// The owner a context-free symbol reference resolved through (Go `resolveSymbolReference`).
enum Owner<'h> {
    File(#[expect(dead_code, reason = "held for its Drop: the lease keeps the cached file retained while the symbol is used")] CachedFileScope),
    Snapshot(SnapshotCtx<'h>),
}

impl Owner<'_> {
    fn respond(&self, host: &dyn CheckerHost, symbol: P<Symbol>) -> CheckerResult<Value> {
        match self {
            Owner::File(_) => file_owned_response(host, symbol),
            Owner::Snapshot(sd) => sd.symbol_response(symbol, &sd.project),
        }
    }
}

fn file_owned_response(host: &dyn CheckerHost, symbol: P<Symbol>) -> CheckerResult<Value> {
    if symbol_owner_file(symbol).is_none() {
        return Err(CheckerError::client("symbol related to a file-owned symbol is not file-owned"));
    }
    file_symbol_response(host, symbol)
}

fn resolve_symbol_reference<'h>(host: &'h dyn CheckerHost, r: &SymbolReference) -> CheckerResult<(P<Symbol>, Owner<'h>)> {
    match r.kind {
        SYMBOL_OWNER_KIND_FILE => {
            let Some(descriptor) = r.file.as_ref().filter(|_| r.snapshot == 0 && r.project.is_empty()) else {
                return Err(CheckerError::client("invalid file symbol reference"));
            };
            let lease = host.acquire_cached_source_file(descriptor)?;
            let symbol = source_file_symbol(lease.file, r.id).ok_or_else(|| CheckerError::client(format!("symbol {} not found in source file", r.id)))?;
            Ok((symbol, Owner::File(lease)))
        }
        SYMBOL_OWNER_KIND_SNAPSHOT => {
            if r.file.is_some() || r.snapshot == 0 || r.project.is_empty() {
                return Err(CheckerError::client("invalid snapshot symbol reference"));
            }
            let sd = SnapshotCtx::new(host, r.snapshot, &r.project)?;
            let symbol = sd.scope.registry.resolve_symbol(r.id)?;
            Ok((symbol, Owner::Snapshot(sd)))
        }
        kind => Err(CheckerError::client(format!("invalid symbol reference kind {kind}"))),
    }
}

#[derive(Clone, Copy)]
pub(crate) enum SymbolProperty {
    Parent,
    ExportSymbol,
}

/// Go `resolveSymbolPropertyOfSymbol`.
pub(crate) fn symbol_property(host: &dyn CheckerHost, p: &Params, property: SymbolProperty) -> CheckerResult<Value> {
    let (symbol, owner) = resolve_symbol_reference(host, &p.symbol_ref("symbol")?)?;
    let result = match property {
        SymbolProperty::Parent => symbol.parent(),
        SymbolProperty::ExportSymbol => symbol.export_symbol(),
    };
    match result {
        Some(result) => owner.respond(host, result),
        None => Ok(Value::Null),
    }
}

#[derive(Clone, Copy)]
pub(crate) enum SymbolTableProperty {
    Members,
    Exports,
}

/// Go `resolveSymbolTablePropertyOfSymbol`.
pub(crate) fn symbol_table_property(host: &dyn CheckerHost, p: &Params, property: SymbolTableProperty) -> CheckerResult<Value> {
    let r = p.symbol_ref("symbol")?;
    let (symbol, owner) = resolve_symbol_reference(host, &r)?;
    let table = match property {
        SymbolTableProperty::Members => symbol.members(),
        SymbolTableProperty::Exports => symbol.exports(),
    };
    let Some(table) = table.filter(|t| !t.is_empty()) else {
        return Ok(Value::Array(Vec::new())); // Go nil slice: json/v2 encodes []
    };
    let mut symbols = table.values();
    if symbols.len() == 1 {
        return Ok(Value::Array(vec![owner.respond(host, symbols[0])?]));
    }
    match owner {
        Owner::File(_) => {
            // Binder tables of a file-owned symbol only contain symbols from the same file, so they can
            // be ordered by declaration position without a checker.
            symbols.sort_by(compare_file_symbols);
            Ok(Value::Array(symbols.into_iter().map(|s| file_owned_response(host, s)).collect::<CheckerResult<_>>()?))
        }
        Owner::Snapshot(sd) => {
            drop(sd);
            // Tables of snapshot-owned symbols may contain symbols from several files: checker ordering.
            let mut s = Setup::new(host, r.snapshot, &r.project)?;
            sort_by_checker(&mut s, &mut symbols);
            // lintrs: always in full, like `Owner::respond`. The setup is the symbol's canonical
            // project, whose client registry may belong to another worker and never have received
            // a symbol compact responses would refer to.
            s.full_symbols_response(&symbols)
        }
    }
}

#[expect(clippy::trivially_copy_pass_by_ref, reason = "passed to sort_by, which hands the comparator references")]
fn compare_file_symbols(left: &P<Symbol>, right: &P<Symbol>) -> Ordering {
    let (ld, rd) = (left.declarations(), right.declarations());
    if ld.is_empty() != rd.is_empty() {
        return if !ld.is_empty() { Ordering::Less } else { Ordering::Greater };
    }
    if !ld.is_empty() {
        let order = ld[0].pos().cmp(&rd[0].pos());
        if order != Ordering::Equal {
            return order;
        }
    }
    // Go compares the (escaped-name) strings bytewise.
    left.name().cmp(right.name()).then_with(|| tsrs_ast::get_symbol_id(*left).0.cmp(&tsrs_ast::get_symbol_id(*right).0))
}

#[derive(Default)]
struct LintrsDeclarationHeaders {
    headers: Vec<Value>,
    seen: rustc_hash::FxHashSet<String>,
    position_maps: rustc_hash::FxHashMap<usize, std::sync::Arc<tsrs_api_codec::PositionMap>>,
}

impl LintrsDeclarationHeaders {
    fn append(&mut self, setup: &Setup<'_>, symbol: P<Symbol>) -> CheckerResult<()> {
        for node in symbol
            .declarations()
            .iter()
            .copied()
            .chain(symbol.value_declaration())
        {
            let id = setup.sd.host.node_handle(node)?;
            if !self.seen.insert(id.clone()) {
                continue;
            }
            let file = tsrs_ast::get_source_file_of_node(node)
                .ok_or_else(|| CheckerError::client("declaration has no source file"))?;
            let positions = match self.position_maps.entry(file.as_node().addr()) {
                std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::hash_map::Entry::Vacant(entry) => entry.insert(
                    setup
                        .sd
                        .scope
                        .registry
                        .compact_declaration_positions(file)?,
                ),
            };
            let mut header = super::json::Obj::new();
            header.set("id", Value::String(id));
            header.num("kind", node.kind() as u32 as f64);
            header.num(
                "pos",
                positions.utf8_to_utf16(node.pos() as i64) as u32 as f64,
            );
            header.num(
                "end",
                positions.utf8_to_utf16(node.end() as i64) as u32 as f64,
            );
            header.num("flags", node.flags().bits() as f64);
            if matches!(
                node.kind(),
                tsrs_ast::Kind::Identifier | tsrs_ast::Kind::StringLiteral
            ) {
                header.set("text", Value::String(node.text().to_owned()));
            }
            self.headers.push(header.build());
        }
        Ok(())
    }
}

pub(crate) fn lintrs_get_symbol_facts(host: &dyn CheckerHost, p: &Params) -> CheckerResult<Value> {
    let locations = p.string_array("locations")?;
    if locations.len() > 256 {
        return Err(CheckerError::invalid(
            "Symbol fact batches allow at most 256 locations",
        ));
    }
    let resolve_aliases = p.bool("resolveAliases")?;
    let include_declarations =
        p.raw("includeDeclarations").is_none() || p.bool("includeDeclarations")?;
    let mut s = setup(host, p)?;
    let nodes = locations
        .into_iter()
        .map(|location| s.resolve_node(location))
        .collect::<CheckerResult<Vec<_>>>()?;
    let mut declarations = LintrsDeclarationHeaders::default();
    let mut results = Vec::with_capacity(nodes.len());
    for node in nodes {
        let mut result = super::json::Obj::new();
        let symbol = s.c().get_symbol_at_location_exported(node);
        result.set("symbol", s.opt_full_symbol_response(symbol)?);
        if let Some(symbol) = symbol {
            if include_declarations {
                declarations.append(&s, symbol)?;
            }
            if resolve_aliases && symbol.flags().intersects(SymbolFlags::Alias) {
                let alias = s.c().get_aliased_symbol(symbol);
                result.set("alias", s.full_symbol_response(alias)?);
                if include_declarations {
                    declarations.append(&s, alias)?;
                }
            }
        }
        results.push(result.build());
    }
    Ok(crate::wire::Obj::new()
        .set("results", Value::Array(results))
        .set("declarations", Value::Array(declarations.headers))
        .build())
}

pub(crate) fn lintrs_get_aliased_symbol_facts(
    host: &dyn CheckerHost,
    p: &Params,
) -> CheckerResult<Value> {
    let include_declarations =
        p.raw("includeDeclarations").is_none() || p.bool("includeDeclarations")?;
    let mut s = setup(host, p)?;
    let symbol = s.resolve_symbol(&p.symbol_ref("symbol")?)?;
    let alias = s.c().get_aliased_symbol(symbol);
    let response = s.full_symbol_response(alias)?;
    let mut declarations = LintrsDeclarationHeaders::default();
    if include_declarations {
        declarations.append(&s, alias)?;
    }
    Ok(crate::wire::Obj::new()
        .set("symbol", response)
        .set("declarations", Value::Array(declarations.headers))
        .build())
}

/// lintrs: full symbol response fallback when a client received a compact symbol ref
/// for a symbol it no longer holds (e.g. after releasing a source file).
pub(crate) fn lintrs_get_symbol_by_ref(
    host: &dyn CheckerHost,
    p: &Params,
) -> CheckerResult<Value> {
    let sd = SnapshotCtx::new(host, p.u64("snapshot")?, p.project()?)?;
    let id = p.u64("id")?;
    let file_node_id = p.string("file")?;
    let symbol = if file_node_id.is_empty() {
        sd.scope.registry.resolve_symbol(id)?
    } else {
        let file = sd
            .scope
            .registry
            .file_by_node_id(file_node_id)?
            .ok_or_else(|| {
                super::host::CheckerError::client(format!(
                    "source file node id {file_node_id} not found"
                ))
            })?;
        sd.scope
            .registry
            .cached_file_symbol(file, id)?
            .ok_or_else(|| {
                super::host::CheckerError::client(format!(
                    "symbol handle {id} not found in source file"
                ))
            })?
    };
    sd.symbol_response(symbol, &sd.project)
}
