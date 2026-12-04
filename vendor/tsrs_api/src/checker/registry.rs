// Modified by lintrs: see vendor/tsrs_api/README.md.
// Port of the registries in Go `snapshotData` / `projectRegistryData` (tsc/internal/api/session.go).
//
// Symbol ids come from `tsrs_ast::get_symbol_id` (a process-wide counter, like Go `ast.GetSymbolId`), so
// snapshot-owned symbols are registered snapshot-wide. Type and signature ids are per-checker sequential
// ids, so they are registered per project, and additionally pinned to the id of the API checker that
// produced them: if the project's persistent API checker is replaced (e.g. after cancellation), every
// handle produced by the old checker becomes a stale-handle client error instead of silently resolving
// against a different checker.
//
// Raw pointers in here are only valid while the owning snapshot is retained. `release()` runs when the
// snapshot's `SnapshotData` is dropped (`CheckerSnapshotState::drop`, right after `SnapshotData::drop` derefs the
// project snapshot); no request can reach the registry by then, and after release every lookup fails.

use std::sync::Mutex;

use rustc_hash::{FxHashMap, FxHashSet};
use tsrs_ast::Symbol;
use tsrs_checker::{Signature, Type};
use tsrs_core::P;

use super::host::{CheckerError, CheckerResult};

#[derive(Default)]
struct ProjectRegistry {
    checker_id: u32,
    types: FxHashMap<u32, P<Type>>,
    /// lintrs: type ids already sent to the client in full (see `register_type_for_response`).
    sent_types: FxHashSet<u32>,
    signatures: FxHashMap<u64, P<Signature>>,
    /// lintrs: signature ids already sent to the client in full (see `register_signature_for_response`).
    sent_signatures: FxHashSet<u64>,
    /// lintrs: file-owned `(file_addr, symbol_id)` already sent in full.
    sent_file_symbols: FxHashSet<(usize, u64)>,
    /// lintrs: snapshot-owned symbol ids already sent in full.
    sent_snapshot_symbols: FxHashSet<u64>,
    native_rules: std::sync::Arc<crate::native_rules::NativeRuleState>,
}

#[derive(Default)]
struct RegistryState {
    released: bool,
    symbols: FxHashMap<u64, P<Symbol>>,
    file_symbols: FxHashMap<usize, FxHashMap<u64, P<Symbol>>>,
    /// lintrs: cached `source_file_descriptor` wire values per `P<SourceFile>` pointer.
    file_descriptors: FxHashMap<usize, tsrs_core::json::Value>,
    /// lintrs: cached `source_file_node_id` strings per `P<SourceFile>` pointer and reverse lookup.
    file_node_ids: FxHashMap<usize, String>,
    files_by_node_id: FxHashMap<String, P<tsrs_ast::SourceFile>>,
    compact_declaration_positions: FxHashMap<u64, std::sync::Arc<tsrs_api_codec::PositionMap>>,
    checker_gates: FxHashMap<usize, std::sync::Arc<super::lease::ApiCheckerGatePin>>,
    // Go `symbolCanonicalProjects`: first writer wins.
    symbol_projects: FxHashMap<u64, String>,
    /// lintrs: per checker lane (`lane.rs`), then per project. Lane 0 is the persistent API checker's.
    projects: FxHashMap<u32, FxHashMap<String, ProjectRegistry>>,
    /// lintrs: each lane's own checker, per program address (`lane.rs`).
    lanes: FxHashMap<(usize, u32), std::sync::Arc<super::lane::LaneChecker>>,
    // Snapshots derived during a request (auto-import preparation) whose symbols were handed out;
    // dereferenced on release so those pointers stay valid exactly as long as the registry.
    retained: Vec<std::sync::Arc<tsrs_project::Snapshot>>,
}

#[derive(Default)]
pub struct CheckerRegistry {
    state: Mutex<RegistryState>,
}

impl CheckerRegistry {
    #[cfg(test)]
    pub fn new() -> CheckerRegistry {
        CheckerRegistry::default()
    }

    /// Drops every registered pointer. Runs when the snapshot's `SnapshotData` is dropped.
    pub fn release(&self) {
        let mut st = self.lock();
        st.released = true;
        st.symbols = FxHashMap::default();
        st.file_symbols = FxHashMap::default();
        st.file_descriptors = FxHashMap::default();
        st.file_node_ids = FxHashMap::default();
        st.files_by_node_id = FxHashMap::default();
        st.compact_declaration_positions = FxHashMap::default();
        st.symbol_projects = FxHashMap::default();
        st.projects = FxHashMap::default();
        let lanes = std::mem::take(&mut st.lanes);
        let checker_gates = std::mem::take(&mut st.checker_gates);
        let retained = std::mem::take(&mut st.retained);
        drop(st);
        // Lane checkers go first, while the retained snapshots keep their programs alive; their regions
        // last, once nothing that may point into them is left (see lane.rs).
        let regions: Vec<_> = lanes.values().filter_map(|lane| lane.dispose()).collect();
        drop(lanes);
        drop(checker_gates);
        for snapshot in retained {
            snapshot.deref();
        }
        drop(regions);
    }

    /// lintrs: the current lane's checker for `program`, created on the lane's first request. `retain`
    /// takes a reference to the snapshot the checker is created for, which keeps the program alive until
    /// the registry is released.
    pub(crate) fn lane_checker(
        &self,
        program: &'static tsrs_compiler::Program,
        lane: u32,
        retain: impl FnOnce() -> CheckerResult<std::sync::Arc<tsrs_project::Snapshot>>,
    ) -> CheckerResult<std::sync::Arc<super::lane::LaneChecker>> {
        let key = (std::ptr::from_ref(program) as usize, lane);
        let mut st = self.lock();
        Self::check_live(&st)?;
        if let Some(checker) = st.lanes.get(&key) {
            return Ok(std::sync::Arc::clone(checker));
        }
        let snapshot = retain()?;
        st.retained.push(snapshot);
        let checker = std::sync::Arc::new(super::lane::LaneChecker::new(program));
        st.lanes.insert(key, std::sync::Arc::clone(&checker));
        Ok(checker)
    }

    /// Takes over one reference of `snapshot` until `release` (see `retained`).
    pub fn retain_snapshot(&self, snapshot: std::sync::Arc<tsrs_project::Snapshot>) -> CheckerResult<()> {
        let mut st = self.lock();
        if st.released {
            drop(st);
            snapshot.deref();
            return Err(CheckerError::client("snapshot has been released"));
        }
        st.retained.push(snapshot);
        Ok(())
    }

    #[cfg(test)]
    pub fn is_released(&self) -> bool {
        self.lock().released
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, RegistryState> {
        // A panic while holding this short-lived lock cannot leave the maps half-updated in a way that
        // matters (every operation is a single insert/lookup), so recover from poisoning.
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn check_live(st: &RegistryState) -> CheckerResult<()> {
        if st.released {
            return Err(CheckerError::client("snapshot has been released"));
        }
        Ok(())
    }

    /// Go `registerSymbol`. Returns the symbol id and its canonical project.
    pub fn register_symbol(&self, symbol: P<Symbol>, canonical_project: &str) -> CheckerResult<(u64, String)> {
        assert!(!canonical_project.is_empty(), "registerSymbol requires a non-empty canonical project");
        let id = tsrs_ast::get_symbol_id(symbol).0;
        let mut st = self.lock();
        Self::check_live(&st)?;
        match st.symbols.get(&id) {
            Some(existing) => assert!(*existing == symbol, "duplicate symbol"),
            None => {
                st.symbols.insert(id, symbol);
            }
        }
        let project = st.symbol_projects.entry(id).or_insert_with(|| canonical_project.to_string()).clone();
        Ok((id, project))
    }

    /// Go `resolveSymbolHandle`.
    pub fn resolve_symbol(&self, id: u64) -> CheckerResult<P<Symbol>> {
        if id == 0 {
            return Err(CheckerError::client("empty symbol handle"));
        }
        let st = self.lock();
        Self::check_live(&st)?;
        st.symbols.get(&id).copied().ok_or_else(|| CheckerError::client(format!("symbol handle {id} not found in snapshot registry")))
    }

    /// lintrs: the project's registry on the current lane.
    fn project<'a>(st: &'a RegistryState, project: &str) -> Option<&'a ProjectRegistry> {
        st.projects.get(&super::lane::current())?.get(project)
    }

    fn project_for_checker<'a>(st: &'a mut RegistryState, project: &str, checker_id: u32) -> &'a mut ProjectRegistry {
        let reg = st.projects.entry(super::lane::current()).or_default().entry(project.to_string()).or_default();
        if reg.checker_id != checker_id {
            // The project's API checker changed: handles from the previous checker are stale.
            *reg = ProjectRegistry { checker_id, ..Default::default() };
        }
        reg
    }

    pub fn native_rule_state(&self, project: &str, checker_id: u32) -> CheckerResult<std::sync::Arc<crate::native_rules::NativeRuleState>> {
        let mut st = self.lock();
        Self::check_live(&st)?;
        Ok(std::sync::Arc::clone(&Self::project_for_checker(&mut st, project, checker_id).native_rules))
    }

    /// Go `registerType`. `checker_id` is the id of the API checker that produced `t`.
    pub fn register_type(&self, project: &str, checker_id: u32, t: P<Type>) -> CheckerResult<u32> {
        assert!(!project.is_empty(), "registerType: empty project ID");
        let id = t.id().0;
        let mut st = self.lock();
        Self::check_live(&st)?;
        let reg = Self::project_for_checker(&mut st, project, checker_id);
        match reg.types.get(&id) {
            Some(existing) => assert!(*existing == t, "duplicate type"),
            None => {
                reg.types.insert(id, t);
            }
        }
        Ok(id)
    }

    /// `register_type`, also recording that the type is being sent to the client. With `compact`,
    /// returns false when the client already received it in full: answer with its id only.
    pub fn register_type_for_response(&self, project: &str, checker_id: u32, t: P<Type>, compact: bool) -> CheckerResult<(u32, bool)> {
        assert!(!project.is_empty(), "registerType: empty project ID");
        let id = t.id().0;
        let mut st = self.lock();
        Self::check_live(&st)?;
        let reg = Self::project_for_checker(&mut st, project, checker_id);
        match reg.types.get(&id) {
            Some(existing) => assert!(*existing == t, "duplicate type"),
            None => {
                reg.types.insert(id, t);
            }
        }
        let full = reg.sent_types.insert(id) || !compact;
        Ok((id, full))
    }

    /// Go `resolveTypeHandle`. With `checker_id = Some(id)` the handle must come from that checker.
    pub fn resolve_type(&self, project: &str, id: u32, checker_id: Option<u32>) -> CheckerResult<P<Type>> {
        if id == 0 {
            return Err(CheckerError::client("empty type handle"));
        }
        if project.is_empty() {
            return Err(CheckerError::client(format!("empty project ID for type handle {id}")));
        }
        let st = self.lock();
        Self::check_live(&st)?;
        let Some(reg) = Self::project(&st, project) else {
            return Err(CheckerError::client(format!("type handle {id} not found (no registry for project {project})")));
        };
        if checker_id.is_some_and(|c| c != reg.checker_id) {
            return Err(CheckerError::client(format!("type handle {id} is stale (the project's API checker was replaced)")));
        }
        reg.types.get(&id).copied().ok_or_else(|| CheckerError::client(format!("type handle {id} not found in project registry")))
    }

    /// Go `registerSignature`.
    pub fn register_signature(&self, project: &str, checker_id: u32, sig: P<Signature>) -> CheckerResult<u64> {
        self.register_signature_for_response(project, checker_id, sig, false).map(|(id, _)| id)
    }

    /// `register_signature`, also recording that the signature is being sent to the client.
    /// With `compact`, returns `false` when the client already received it in full.
    pub fn register_signature_for_response(&self, project: &str, checker_id: u32, sig: P<Signature>, compact: bool) -> CheckerResult<(u64, bool)> {
        assert!(!project.is_empty(), "registerSignature: empty project ID");
        let id = sig.id().0 as u64;
        let mut st = self.lock();
        Self::check_live(&st)?;
        let reg = Self::project_for_checker(&mut st, project, checker_id);
        match reg.signatures.get(&id) {
            Some(existing) => assert!(*existing == sig, "duplicate signature"),
            None => {
                reg.signatures.insert(id, sig);
            }
        }
        // Only a compact-aware response records the signature as sent: `register_signature` sends
        // just the id, so the client may not hold the signature yet.
        let full = !compact || reg.sent_signatures.insert(id);
        Ok((id, full))
    }

    /// lintrs: caches `source_file_descriptor` per `SourceFile` pointer for the snapshot's lifetime.
    pub fn cached_file_descriptor(
        &self,
        file: P<tsrs_ast::SourceFile>,
        build: impl FnOnce() -> CheckerResult<tsrs_core::json::Value>,
    ) -> CheckerResult<tsrs_core::json::Value> {
        let key = file.as_node().addr();
        {
            let st = self.lock();
            Self::check_live(&st)?;
            if let Some(existing) = st.file_descriptors.get(&key) {
                return Ok(existing.clone());
            }
        }
        let value = build()?;
        let mut st = self.lock();
        Self::check_live(&st)?;
        st.file_descriptors.insert(key, value.clone());
        Ok(value)
    }

    /// lintrs: checks whether positional file-descriptor fields match the cached descriptor without
    /// constructing a temporary `Value::Object`.
    #[expect(clippy::too_many_arguments, reason = "positional fast-path arguments, decoded without an intermediate object")]
    pub fn file_descriptor_matches(
        &self,
        file: P<tsrs_ast::SourceFile>,
        build: impl FnOnce() -> CheckerResult<tsrs_core::json::Value>,
        file_name: &str,
        path: &str,
        content_hash: &str,
        parse_options_key: &str,
        script_kind: i32,
        node_id: &str,
    ) -> CheckerResult<bool> {
        let key = file.as_node().addr();
        let check = |desc: &tsrs_core::json::Value| -> bool {
            let tsrs_core::json::Value::Object(map) = desc else {
                return false;
            };
            matches!(map.get("fileName"), Some(tsrs_core::json::Value::String(s)) if s == file_name)
                && matches!(map.get("path"), Some(tsrs_core::json::Value::String(s)) if s == path)
                && matches!(map.get("contentHash"), Some(tsrs_core::json::Value::String(s)) if s == content_hash)
                && matches!(map.get("parseOptionsKey"), Some(tsrs_core::json::Value::String(s)) if s == parse_options_key)
                && matches!(map.get("scriptKind"), Some(tsrs_core::json::Value::Number(n)) if *n == script_kind as f64)
                && matches!(map.get("nodeId"), Some(tsrs_core::json::Value::String(s)) if s == node_id)
        };
        {
            let st = self.lock();
            Self::check_live(&st)?;
            if let Some(existing) = st.file_descriptors.get(&key) {
                return Ok(check(existing));
            }
        }
        let value = build()?;
        let matches = check(&value);
        let mut st = self.lock();
        Self::check_live(&st)?;
        st.file_descriptors.insert(key, value);
        Ok(matches)
    }

    /// lintrs: caches `source_file_node_id(file).to_string()` and records reverse lookup for
    /// `lintrsGetSymbolByRef` fallback if the client evicted the file's symbol cache.
    pub fn cached_file_node_id(
        &self,
        file: P<tsrs_ast::SourceFile>,
        build: impl FnOnce() -> CheckerResult<u64>,
    ) -> CheckerResult<String> {
        let key = file.as_node().addr();
        {
            let st = self.lock();
            Self::check_live(&st)?;
            if let Some(existing) = st.file_node_ids.get(&key) {
                return Ok(existing.clone());
            }
        }
        let id_str = build()?.to_string();
        let mut st = self.lock();
        Self::check_live(&st)?;
        st.file_node_ids.insert(key, id_str.clone());
        st.files_by_node_id.insert(id_str.clone(), file);
        Ok(id_str)
    }

    pub fn file_by_node_id(&self, node_id: &str) -> CheckerResult<Option<P<tsrs_ast::SourceFile>>> {
        let st = self.lock();
        Self::check_live(&st)?;
        Ok(st.files_by_node_id.get(node_id).copied())
    }

    /// lintrs: records a file-owned symbol as sent to the client for `(project, checker_id)`.
    /// Returns `true` when the client needs the full symbol payload.
    pub fn mark_file_symbol_sent(
        &self,
        project: &str,
        checker_id: u32,
        file: P<tsrs_ast::SourceFile>,
        id: u64,
        compact: bool,
    ) -> CheckerResult<bool> {
        let mut st = self.lock();
        Self::check_live(&st)?;
        let reg = Self::project_for_checker(&mut st, project, checker_id);
        Ok(reg.sent_file_symbols.insert((file.as_node().addr(), id)) || !compact)
    }

    /// lintrs: records a snapshot-owned symbol as sent to the client for `(project, checker_id)`.
    /// Returns `true` when the client needs the full symbol payload.
    pub fn mark_snapshot_symbol_sent(
        &self,
        project: &str,
        checker_id: u32,
        id: u64,
        compact: bool,
    ) -> CheckerResult<bool> {
        let mut st = self.lock();
        Self::check_live(&st)?;
        let reg = Self::project_for_checker(&mut st, project, checker_id);
        Ok(reg.sent_snapshot_symbols.insert(id) || !compact)
    }

    /// Go `resolveSignatureHandle`.
    pub fn resolve_signature(&self, project: &str, id: u64, checker_id: Option<u32>) -> CheckerResult<P<Signature>> {
        if id == 0 {
            return Err(CheckerError::client("empty signature handle"));
        }
        if project.is_empty() {
            return Err(CheckerError::client(format!("empty project ID for signature handle {id}")));
        }
        let st = self.lock();
        Self::check_live(&st)?;
        let Some(reg) = Self::project(&st, project) else {
            return Err(CheckerError::client(format!("signature handle {id} not found (no registry for project {project})")));
        };
        if checker_id.is_some_and(|c| c != reg.checker_id) {
            return Err(CheckerError::client(format!("signature handle {id} is stale (the project's API checker was replaced)")));
        }
        reg.signatures.get(&id).copied().ok_or_else(|| CheckerError::client(format!("signature handle {id} not found in project registry")))
    }

    /// Checker that produced the project's registered types/signatures (0 if none yet).
    pub fn project_checker_id(&self, project: &str) -> u32 {
        Self::project(&self.lock(), project).map_or(0, |r| r.checker_id)
    }
}

impl CheckerRegistry {
    pub(crate) fn cached_file_symbol(
        &self,
        file: P<tsrs_ast::SourceFile>,
        id: u64,
    ) -> CheckerResult<Option<P<Symbol>>> {
        let mut state = self.lock();
        Self::check_live(&state)?;
        if !file.is_bound() {
            // An unbound file may acquire binder symbols later. Do not retain an incomplete index.
            drop(state);
            return Ok(super::symbol_index::source_file_symbol(file, id));
        }
        let index = state
            .file_symbols
            .entry(file.as_node().addr())
            .or_insert_with(|| super::symbol_index::build_source_file_symbol_index(file));
        Ok(index.get(&id).copied())
    }

    #[cfg(test)]
    pub(crate) fn file_symbol_cache_count(&self) -> usize {
        self.lock().file_symbols.len()
    }
}

impl CheckerRegistry {
    pub(crate) fn compact_declaration_positions(
        &self,
        file: P<tsrs_ast::SourceFile>,
    ) -> CheckerResult<std::sync::Arc<tsrs_api_codec::PositionMap>> {
        let mut state = self.lock();
        Self::check_live(&state)?;
        let id = tsrs_ast::get_node_id(file.as_node()).0;
        let positions = state
            .compact_declaration_positions
            .entry(id)
            .or_insert_with(|| {
                std::sync::Arc::new(tsrs_api_codec::PositionMap::compute(file.text()))
            });
        Ok(std::sync::Arc::clone(positions))
    }
}

impl CheckerRegistry {
    pub(crate) fn acquire_checker_gate(
        &self,
        program: &'static tsrs_compiler::Program,
    ) -> CheckerResult<super::lease::ApiCheckerLease> {
        let pin = {
            let mut state = self.lock();
            Self::check_live(&state)?;
            std::sync::Arc::clone(
                state
                    .checker_gates
                    .entry(std::ptr::from_ref(program) as usize)
                    .or_insert_with(|| std::sync::Arc::new(super::lease::pin(program))),
            )
        };
        pin.acquire()
    }
}

#[cfg(test)]
mod lintrs_native_cache_tests {
    use super::CheckerRegistry;
    use std::sync::Arc;

    #[test]
    fn lintrs_native_cache_reuses_only_the_same_snapshot_project_and_checker() {
        let first = CheckerRegistry::new();
        let state = first.native_rule_state("project", 1).unwrap();
        *state.cache::<usize>("rule/options").lock().unwrap() = 7;
        let same = first.native_rule_state("project", 1).unwrap();
        assert!(Arc::ptr_eq(&state, &same));
        assert_eq!(*same.cache::<usize>("rule/options").lock().unwrap(), 7);
        assert_eq!(*same.cache::<usize>("other-rule/options").lock().unwrap(), 0);
        assert!(same.cache::<String>("rule/options").lock().unwrap().is_empty());

        for isolated in [
            first.native_rule_state("other-project", 1).unwrap(),
            CheckerRegistry::new().native_rule_state("project", 1).unwrap(),
            first.native_rule_state("project", 2).unwrap(),
        ] {
            assert_eq!(*isolated.cache::<usize>("rule/options").lock().unwrap(), 0);
        }
    }

    #[test]
    fn lintrs_native_cache_is_dropped_on_snapshot_release() {
        let registry = CheckerRegistry::new();
        let state = registry.native_rule_state("project", 1).unwrap();
        let weak = Arc::downgrade(&state);
        drop(state);
        registry.release();
        assert!(weak.upgrade().is_none());
        assert!(registry.native_rule_state("project", 1).is_err());
    }
}
