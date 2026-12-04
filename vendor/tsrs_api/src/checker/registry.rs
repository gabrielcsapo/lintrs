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
//
// lintrs concurrency model:
// - Per-lane state (`projects`, `lanes`, `project_lanes`, plus L1 read-through caches for immutable
//   per-snapshot metadata like `file_descriptors`, `file_node_ids`, `file_symbols`, `known_symbols`,
//   and `compact_declaration_positions`) lives in `LaneState`, stored in cache-line-padded inline slots
//   for lanes 0..INLINE_LANES (and an overflow map beyond that). Hot checker queries on concurrent
//   worker lanes touch only their own lane slot with zero cross-lane lock contention.
// - Shared snapshot-wide state (`symbols`, `files`, `lifecycle`) uses separate locks and is touched
//   only on per-lane L1 cache misses or lifecycle transitions (first lane setup, snapshot release).
// - Lock ordering: a lane lock is NEVER held while acquiring any shared lock (`symbols`, `files`,
//   `lifecycle`, `overflow_lanes`), preventing deadlocks.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock};

use rustc_hash::{FxHashMap, FxHashSet};
use tsrs_ast::Symbol;
use tsrs_checker::{Signature, Type};
use tsrs_core::P;

use super::host::{CheckerError, CheckerResult};

const INLINE_LANES: usize = 32;

#[repr(align(128))]
struct CachePadded<T>(T);

impl<T: Default> Default for CachePadded<T> {
    fn default() -> Self {
        Self(T::default())
    }
}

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
    native_rules: Arc<crate::native_rules::NativeRuleState>,
}

struct CachedFileDescriptor {
    value: tsrs_core::json::Value,
    is_object: bool,
    file_name: String,
    path: String,
    content_hash: String,
    parse_options_key: String,
    script_kind: Option<f64>,
    node_id: String,
}

impl CachedFileDescriptor {
    fn from_value(value: tsrs_core::json::Value) -> Self {
        let is_object = matches!(value, tsrs_core::json::Value::Object(_));
        let (file_name, path, content_hash, parse_options_key, script_kind, node_id) =
            if let tsrs_core::json::Value::Object(map) = &value {
                let str_field = |k: &str| match map.get(k) {
                    Some(tsrs_core::json::Value::String(s)) => s.clone(),
                    _ => String::new(),
                };
                let script_kind = match map.get("scriptKind") {
                    Some(tsrs_core::json::Value::Number(n)) => Some(*n),
                    _ => None,
                };
                (
                    str_field("fileName"),
                    str_field("path"),
                    str_field("contentHash"),
                    str_field("parseOptionsKey"),
                    script_kind,
                    str_field("nodeId"),
                )
            } else {
                (
                    String::new(),
                    String::new(),
                    String::new(),
                    String::new(),
                    None,
                    String::new(),
                )
            };
        Self {
            value,
            is_object,
            file_name,
            path,
            content_hash,
            parse_options_key,
            script_kind,
            node_id,
        }
    }

    #[inline]
    #[allow(clippy::too_many_arguments)]
    fn matches(
        &self,
        file_name: &str,
        path: &str,
        content_hash: &str,
        parse_options_key: &str,
        script_kind: i32,
        node_id: &str,
    ) -> bool {
        self.is_object
            && self.file_name == file_name
            && self.path == path
            && self.content_hash == content_hash
            && self.parse_options_key == parse_options_key
            && self.script_kind == Some(script_kind as f64)
            && self.node_id == node_id
    }
}

#[derive(Default)]
struct LaneState {
    released: bool,
    projects: FxHashMap<String, ProjectRegistry>,
    /// lintrs: each lane's own checker, keyed by program address.
    lanes: FxHashMap<usize, Arc<super::lane::LaneChecker>>,
    /// lintrs: per-lane cached program pointer per project id (immutable for this snapshot).
    programs: FxHashMap<String, &'static tsrs_compiler::Program>,
    /// lintrs: per-lane cached `(program, lane_checker)` per project id (for lane != 0).
    project_lanes: FxHashMap<String, (&'static tsrs_compiler::Program, Arc<super::lane::LaneChecker>)>,
    /// lintrs: L1 cache of `source_file_descriptor` per `P<SourceFile>` pointer.
    file_descriptors: FxHashMap<usize, Arc<CachedFileDescriptor>>,
    /// lintrs: L1 cache of `source_file_node_id` strings per `P<SourceFile>` pointer.
    file_node_ids: FxHashMap<usize, String>,
    /// lintrs: L1 cache of bound file symbol indices (shared via Arc with L2).
    file_symbols: FxHashMap<usize, Arc<FxHashMap<u64, P<Symbol>>>>,
    /// lintrs: L1 cache of snapshot-owned `(symbol, canonical_project)` (immutable once registered).
    known_symbols: FxHashMap<u64, (P<Symbol>, String)>,
    /// lintrs: L1 cache of `PositionMap`s (shared via Arc with L2).
    compact_declaration_positions: FxHashMap<u64, Arc<tsrs_api_codec::PositionMap>>,
}

#[derive(Default)]
struct SharedSymbolState {
    symbols: FxHashMap<u64, P<Symbol>>,
    // Go `symbolCanonicalProjects`: first writer wins.
    symbol_projects: FxHashMap<u64, String>,
}

#[derive(Default)]
struct SharedFileState {
    file_symbols: FxHashMap<usize, Arc<FxHashMap<u64, P<Symbol>>>>,
    file_descriptors: FxHashMap<usize, Arc<CachedFileDescriptor>>,
    file_node_ids: FxHashMap<usize, String>,
    files_by_node_id: FxHashMap<String, P<tsrs_ast::SourceFile>>,
    compact_declaration_positions: FxHashMap<u64, Arc<tsrs_api_codec::PositionMap>>,
}

#[derive(Default)]
struct SharedLifecycleState {
    released: bool,
    checker_gates: FxHashMap<usize, Arc<super::lease::ApiCheckerGatePin>>,
    // Snapshots derived during a request (auto-import preparation) whose symbols were handed out;
    // dereferenced on release so those pointers stay valid exactly as long as the registry.
    retained: Vec<Arc<tsrs_project::Snapshot>>,
}

pub struct CheckerRegistry {
    released: AtomicBool,
    inline_lanes: [CachePadded<Mutex<LaneState>>; INLINE_LANES],
    overflow_lanes: RwLock<FxHashMap<u32, Arc<Mutex<LaneState>>>>,
    symbols: RwLock<SharedSymbolState>,
    files: RwLock<SharedFileState>,
    lifecycle: Mutex<SharedLifecycleState>,
}

impl Default for CheckerRegistry {
    fn default() -> Self {
        Self {
            released: AtomicBool::new(false),
            inline_lanes: std::array::from_fn(|_| CachePadded::default()),
            overflow_lanes: RwLock::new(FxHashMap::default()),
            symbols: RwLock::new(SharedSymbolState::default()),
            files: RwLock::new(SharedFileState::default()),
            lifecycle: Mutex::new(SharedLifecycleState::default()),
        }
    }
}

impl CheckerRegistry {
    #[cfg(test)]
    pub fn new() -> CheckerRegistry {
        CheckerRegistry::default()
    }

    #[inline]
    fn check_live_flag(&self) -> CheckerResult<()> {
        if self.released.load(Ordering::Acquire) {
            return Err(CheckerError::client("snapshot has been released"));
        }
        Ok(())
    }

    #[inline]
    fn check_lane_live(lane: &LaneState) -> CheckerResult<()> {
        if lane.released {
            return Err(CheckerError::client("snapshot has been released"));
        }
        Ok(())
    }

    #[inline]
    fn with_lane_state<R>(&self, lane: u32, f: impl FnOnce(&mut LaneState) -> R) -> R {
        if (lane as usize) < INLINE_LANES {
            let mut guard = self.inline_lanes[lane as usize]
                .0
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            return f(&mut guard);
        }
        let arc = {
            let read = self.overflow_lanes.read().unwrap_or_else(|e| e.into_inner());
            read.get(&lane).cloned()
        };
        let arc = match arc {
            Some(arc) => arc,
            None => {
                let mut write = self.overflow_lanes.write().unwrap_or_else(|e| e.into_inner());
                let released = self.released.load(Ordering::Acquire);
                Arc::clone(write.entry(lane).or_insert_with(|| {
                    Arc::new(Mutex::new(LaneState {
                        released,
                        ..Default::default()
                    }))
                }))
            }
        };
        let mut guard = arc.lock().unwrap_or_else(|e| e.into_inner());
        f(&mut guard)
    }

    #[inline]
    fn with_current_lane<R>(&self, f: impl FnOnce(&mut LaneState) -> R) -> R {
        self.with_lane_state(super::lane::current(), f)
    }

    fn lock_lifecycle(&self) -> MutexGuard<'_, SharedLifecycleState> {
        self.lifecycle.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Drops every registered pointer. Runs when the snapshot's `SnapshotData` is dropped.
    pub fn release(&self) {
        self.released.store(true, Ordering::Release);

        let (checker_gates, retained) = {
            let mut lc = self.lock_lifecycle();
            lc.released = true;
            (
                std::mem::take(&mut lc.checker_gates),
                std::mem::take(&mut lc.retained),
            )
        };

        let mut all_lanes: Vec<Arc<super::lane::LaneChecker>> = Vec::new();
        let clear_lane = |st: &mut LaneState, all: &mut Vec<Arc<super::lane::LaneChecker>>| {
            st.released = true;
            st.projects = FxHashMap::default();
            st.programs = FxHashMap::default();
            st.project_lanes = FxHashMap::default();
            st.file_descriptors = FxHashMap::default();
            st.file_node_ids = FxHashMap::default();
            st.file_symbols = FxHashMap::default();
            st.known_symbols = FxHashMap::default();
            st.compact_declaration_positions = FxHashMap::default();
            for (_, checker) in st.lanes.drain() {
                all.push(checker);
            }
        };

        for slot in &self.inline_lanes {
            let mut st = slot.0.lock().unwrap_or_else(|e| e.into_inner());
            clear_lane(&mut st, &mut all_lanes);
        }
        let overflow: Vec<_> = {
            let mut map = self.overflow_lanes.write().unwrap_or_else(|e| e.into_inner());
            map.drain().map(|(_, lane)| lane).collect()
        };
        for lane in overflow {
            let mut st = lane.lock().unwrap_or_else(|e| e.into_inner());
            clear_lane(&mut st, &mut all_lanes);
        }

        {
            let mut syms = self.symbols.write().unwrap_or_else(|e| e.into_inner());
            syms.symbols = FxHashMap::default();
            syms.symbol_projects = FxHashMap::default();
        }
        {
            let mut files = self.files.write().unwrap_or_else(|e| e.into_inner());
            files.file_symbols = FxHashMap::default();
            files.file_descriptors = FxHashMap::default();
            files.file_node_ids = FxHashMap::default();
            files.files_by_node_id = FxHashMap::default();
            files.compact_declaration_positions = FxHashMap::default();
        }

        // Lane checkers go first, while the retained snapshots keep their programs alive; their regions
        // last, once nothing that may point into them is left (see lane.rs).
        let regions: Vec<_> = all_lanes.iter().filter_map(|lane| lane.dispose()).collect();
        drop(all_lanes);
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
        retain: impl FnOnce() -> CheckerResult<Arc<tsrs_project::Snapshot>>,
    ) -> CheckerResult<Arc<super::lane::LaneChecker>> {
        let key = std::ptr::from_ref(program) as usize;
        if let Some(checker) = self.with_lane_state(lane, |st| {
            Self::check_lane_live(st)?;
            Ok(st.lanes.get(&key).cloned())
        })? {
            return Ok(checker);
        }
        {
            let mut lc = self.lock_lifecycle();
            if lc.released {
                return Err(CheckerError::client("snapshot has been released"));
            }
            let snapshot = retain()?;
            lc.retained.push(snapshot);
        }
        let created = Arc::new(super::lane::LaneChecker::new(program));
        let outcome = self.with_lane_state(lane, |st| {
            if st.released {
                return Err(CheckerError::client("snapshot has been released"));
            }
            Ok(Arc::clone(st.lanes.entry(key).or_insert_with(|| Arc::clone(&created))))
        });
        match outcome {
            Ok(checker) => {
                if !Arc::ptr_eq(&checker, &created) {
                    let region = created.dispose();
                    drop(created);
                    drop(region);
                }
                Ok(checker)
            }
            Err(err) => {
                let region = created.dispose();
                drop(created);
                drop(region);
                Err(err)
            }
        }
    }

    /// lintrs: per-lane cached `(program, lane_checker)` lookup by project name for `lane != 0`,
    /// avoiding repeated `ID(project.clone())` allocations and `project_collection` lookups.
    pub(crate) fn lane_program_and_checker(
        &self,
        project: &str,
        lane: u32,
        resolve_program: impl FnOnce() -> CheckerResult<&'static tsrs_compiler::Program>,
        retain: impl FnOnce() -> CheckerResult<Arc<tsrs_project::Snapshot>>,
    ) -> CheckerResult<(&'static tsrs_compiler::Program, Arc<super::lane::LaneChecker>)> {
        if let Some(hit) = self.with_lane_state(lane, |st| {
            Self::check_lane_live(st)?;
            Ok(st.project_lanes.get(project).map(|(p, c)| (*p, Arc::clone(c))))
        })? {
            return Ok(hit);
        }
        let program = resolve_program()?;
        let checker = self.lane_checker(program, lane, retain)?;
        self.with_lane_state(lane, |st| {
            Self::check_lane_live(st)?;
            if !st.project_lanes.contains_key(project) {
                st.project_lanes
                    .insert(project.to_string(), (program, Arc::clone(&checker)));
            }
            Ok((program, checker))
        })
    }

    /// lintrs: per-lane cached program lookup by project name for lane 0.
    pub(crate) fn lane_program(
        &self,
        project: &str,
        resolve_program: impl FnOnce() -> CheckerResult<&'static tsrs_compiler::Program>,
    ) -> CheckerResult<&'static tsrs_compiler::Program> {
        if let Some(program) = self.with_current_lane(|st| {
            Self::check_lane_live(st)?;
            Ok(st.programs.get(project).copied())
        })? {
            return Ok(program);
        }
        let program = resolve_program()?;
        self.with_current_lane(|st| {
            Self::check_lane_live(st)?;
            if !st.programs.contains_key(project) {
                st.programs.insert(project.to_string(), program);
            }
            Ok(program)
        })
    }

    /// Takes over one reference of `snapshot` until `release` (see `retained`).
    pub fn retain_snapshot(&self, snapshot: Arc<tsrs_project::Snapshot>) -> CheckerResult<()> {
        let mut lc = self.lock_lifecycle();
        if lc.released {
            drop(lc);
            snapshot.deref();
            return Err(CheckerError::client("snapshot has been released"));
        }
        lc.retained.push(snapshot);
        Ok(())
    }

    #[cfg(test)]
    pub fn is_released(&self) -> bool {
        self.released.load(Ordering::Acquire)
    }

    /// Go `registerSymbol`. Returns the symbol id and its canonical project.
    pub fn register_symbol(&self, symbol: P<Symbol>, canonical_project: &str) -> CheckerResult<(u64, String)> {
        assert!(!canonical_project.is_empty(), "registerSymbol requires a non-empty canonical project");
        let id = tsrs_ast::get_symbol_id(symbol).0;
        if let Some(project) = self.with_current_lane(|st| {
            Self::check_lane_live(st)?;
            if let Some((existing, project)) = st.known_symbols.get(&id) {
                assert!(*existing == symbol, "duplicate symbol");
                return Ok(Some(project.clone()));
            }
            Ok(None)
        })? {
            return Ok((id, project));
        }

        // Fast read check in shared registry before taking a write lock.
        let existing_project = {
            let syms = self.symbols.read().unwrap_or_else(|e| e.into_inner());
            self.check_live_flag()?;
            if let Some(existing) = syms.symbols.get(&id) {
                assert!(*existing == symbol, "duplicate symbol");
                syms.symbol_projects.get(&id).cloned()
            } else {
                None
            }
        };
        let project = match existing_project {
            Some(project) => project,
            None => {
                let mut syms = self.symbols.write().unwrap_or_else(|e| e.into_inner());
                self.check_live_flag()?;
                match syms.symbols.get(&id) {
                    Some(existing) => assert!(*existing == symbol, "duplicate symbol"),
                    None => {
                        syms.symbols.insert(id, symbol);
                    }
                }
                syms.symbol_projects
                    .entry(id)
                    .or_insert_with(|| canonical_project.to_string())
                    .clone()
            }
        };
        self.with_current_lane(|st| {
            if !st.released {
                st.known_symbols.insert(id, (symbol, project.clone()));
            }
        });
        Ok((id, project))
    }

    /// Go `resolveSymbolHandle`.
    pub fn resolve_symbol(&self, id: u64) -> CheckerResult<P<Symbol>> {
        if id == 0 {
            return Err(CheckerError::client("empty symbol handle"));
        }
        if let Some(symbol) = self.with_current_lane(|st| {
            Self::check_lane_live(st)?;
            Ok(st.known_symbols.get(&id).map(|(sym, _)| *sym))
        })? {
            return Ok(symbol);
        }
        let found = {
            let syms = self.symbols.read().unwrap_or_else(|e| e.into_inner());
            self.check_live_flag()?;
            syms.symbols.get(&id).copied().map(|sym| {
                let project = syms.symbol_projects.get(&id).cloned().unwrap_or_default();
                (sym, project)
            })
        };
        let Some((sym, project)) = found else {
            return Err(CheckerError::client(format!("symbol handle {id} not found in snapshot registry")));
        };
        if !project.is_empty() {
            self.with_current_lane(|st| {
                if !st.released {
                    st.known_symbols.insert(id, (sym, project));
                }
            });
        }
        Ok(sym)
    }

    fn project_for_checker<'a>(st: &'a mut LaneState, project: &str, checker_id: u32) -> &'a mut ProjectRegistry {
        if !st.projects.contains_key(project) {
            st.projects.insert(
                project.to_string(),
                ProjectRegistry {
                    checker_id,
                    ..Default::default()
                },
            );
        }
        let reg = st.projects.get_mut(project).unwrap();
        if reg.checker_id != checker_id {
            // The project's API checker changed: handles from the previous checker are stale.
            *reg = ProjectRegistry {
                checker_id,
                ..Default::default()
            };
        }
        reg
    }

    pub fn native_rule_state(&self, project: &str, checker_id: u32) -> CheckerResult<Arc<crate::native_rules::NativeRuleState>> {
        self.with_current_lane(|st| {
            Self::check_lane_live(st)?;
            Ok(Arc::clone(&Self::project_for_checker(st, project, checker_id).native_rules))
        })
    }

    /// Go `registerType`. `checker_id` is the id of the API checker that produced `t`.
    pub fn register_type(&self, project: &str, checker_id: u32, t: P<Type>) -> CheckerResult<u32> {
        assert!(!project.is_empty(), "registerType: empty project ID");
        let id = t.id().0;
        self.with_current_lane(|st| {
            Self::check_lane_live(st)?;
            let reg = Self::project_for_checker(st, project, checker_id);
            match reg.types.get(&id) {
                Some(existing) => assert!(*existing == t, "duplicate type"),
                None => {
                    reg.types.insert(id, t);
                }
            }
            Ok(id)
        })
    }

    /// `register_type`, also recording that the type is being sent to the client. With `compact`,
    /// returns false when the client already received it in full: answer with its id only.
    pub fn register_type_for_response(&self, project: &str, checker_id: u32, t: P<Type>, compact: bool) -> CheckerResult<(u32, bool)> {
        assert!(!project.is_empty(), "registerType: empty project ID");
        let id = t.id().0;
        self.with_current_lane(|st| {
            Self::check_lane_live(st)?;
            let reg = Self::project_for_checker(st, project, checker_id);
            match reg.types.get(&id) {
                Some(existing) => assert!(*existing == t, "duplicate type"),
                None => {
                    reg.types.insert(id, t);
                }
            }
            let full = reg.sent_types.insert(id) || !compact;
            Ok((id, full))
        })
    }

    /// Go `resolveTypeHandle`. With `checker_id = Some(id)` the handle must come from that checker.
    pub fn resolve_type(&self, project: &str, id: u32, checker_id: Option<u32>) -> CheckerResult<P<Type>> {
        if id == 0 {
            return Err(CheckerError::client("empty type handle"));
        }
        if project.is_empty() {
            return Err(CheckerError::client(format!("empty project ID for type handle {id}")));
        }
        self.with_current_lane(|st| {
            Self::check_lane_live(st)?;
            let Some(reg) = st.projects.get(project) else {
                return Err(CheckerError::client(format!("type handle {id} not found (no registry for project {project})")));
            };
            if checker_id.is_some_and(|c| c != reg.checker_id) {
                return Err(CheckerError::client(format!("type handle {id} is stale (the project's API checker was replaced)")));
            }
            reg.types.get(&id).copied().ok_or_else(|| CheckerError::client(format!("type handle {id} not found in project registry")))
        })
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
        self.with_current_lane(|st| {
            Self::check_lane_live(st)?;
            let reg = Self::project_for_checker(st, project, checker_id);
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
        })
    }

    fn load_file_descriptor(
        &self,
        key: usize,
        build: impl FnOnce() -> CheckerResult<tsrs_core::json::Value>,
    ) -> CheckerResult<Arc<CachedFileDescriptor>> {
        if let Some(existing) = {
            let files = self.files.read().unwrap_or_else(|e| e.into_inner());
            self.check_live_flag()?;
            files.file_descriptors.get(&key).cloned()
        } {
            self.with_current_lane(|st| {
                if !st.released {
                    st.file_descriptors.insert(key, Arc::clone(&existing));
                }
            });
            return Ok(existing);
        }
        let built = Arc::new(CachedFileDescriptor::from_value(build()?));
        let stored = {
            let mut files = self.files.write().unwrap_or_else(|e| e.into_inner());
            self.check_live_flag()?;
            Arc::clone(files.file_descriptors.entry(key).or_insert_with(|| Arc::clone(&built)))
        };
        self.with_current_lane(|st| {
            if !st.released {
                st.file_descriptors.insert(key, Arc::clone(&stored));
            }
        });
        Ok(stored)
    }

    /// lintrs: caches `source_file_descriptor` per `SourceFile` pointer for the snapshot's lifetime.
    pub fn cached_file_descriptor(
        &self,
        file: P<tsrs_ast::SourceFile>,
        build: impl FnOnce() -> CheckerResult<tsrs_core::json::Value>,
    ) -> CheckerResult<tsrs_core::json::Value> {
        let key = file.as_node().addr();
        if let Some(existing) = self.with_current_lane(|st| {
            Self::check_lane_live(st)?;
            Ok(st.file_descriptors.get(&key).map(|entry| entry.value.clone()))
        })? {
            return Ok(existing);
        }
        Ok(self.load_file_descriptor(key, build)?.value.clone())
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
        if let Some(matched) = self.with_current_lane(|st| {
            Self::check_lane_live(st)?;
            Ok(st.file_descriptors.get(&key).map(|entry| {
                entry.matches(file_name, path, content_hash, parse_options_key, script_kind, node_id)
            }))
        })? {
            return Ok(matched);
        }
        let entry = self.load_file_descriptor(key, build)?;
        Ok(entry.matches(file_name, path, content_hash, parse_options_key, script_kind, node_id))
    }

    /// lintrs: caches `source_file_node_id(file).to_string()` and records reverse lookup for
    /// `lintrsGetSymbolByRef` fallback if the client evicted the file's symbol cache.
    pub fn cached_file_node_id(
        &self,
        file: P<tsrs_ast::SourceFile>,
        build: impl FnOnce() -> CheckerResult<u64>,
    ) -> CheckerResult<String> {
        let key = file.as_node().addr();
        if let Some(existing) = self.with_current_lane(|st| {
            Self::check_lane_live(st)?;
            Ok(st.file_node_ids.get(&key).cloned())
        })? {
            return Ok(existing);
        }
        if let Some(existing) = {
            let files = self.files.read().unwrap_or_else(|e| e.into_inner());
            self.check_live_flag()?;
            files.file_node_ids.get(&key).cloned()
        } {
            self.with_current_lane(|st| {
                if !st.released {
                    st.file_node_ids.insert(key, existing.clone());
                }
            });
            return Ok(existing);
        }
        let id_str = build()?.to_string();
        let stored = {
            let mut files = self.files.write().unwrap_or_else(|e| e.into_inner());
            self.check_live_flag()?;
            let s = files.file_node_ids.entry(key).or_insert_with(|| id_str.clone()).clone();
            files.files_by_node_id.entry(s.clone()).or_insert(file);
            s
        };
        self.with_current_lane(|st| {
            if !st.released {
                st.file_node_ids.insert(key, stored.clone());
            }
        });
        Ok(stored)
    }

    pub fn file_by_node_id(&self, node_id: &str) -> CheckerResult<Option<P<tsrs_ast::SourceFile>>> {
        let files = self.files.read().unwrap_or_else(|e| e.into_inner());
        self.check_live_flag()?;
        Ok(files.files_by_node_id.get(node_id).copied())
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
        self.with_current_lane(|st| {
            Self::check_lane_live(st)?;
            let reg = Self::project_for_checker(st, project, checker_id);
            Ok(reg.sent_file_symbols.insert((file.as_node().addr(), id)) || !compact)
        })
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
        self.with_current_lane(|st| {
            Self::check_lane_live(st)?;
            let reg = Self::project_for_checker(st, project, checker_id);
            Ok(reg.sent_snapshot_symbols.insert(id) || !compact)
        })
    }

    /// Go `resolveSignatureHandle`.
    pub fn resolve_signature(&self, project: &str, id: u64, checker_id: Option<u32>) -> CheckerResult<P<Signature>> {
        if id == 0 {
            return Err(CheckerError::client("empty signature handle"));
        }
        if project.is_empty() {
            return Err(CheckerError::client(format!("empty project ID for signature handle {id}")));
        }
        self.with_current_lane(|st| {
            Self::check_lane_live(st)?;
            let Some(reg) = st.projects.get(project) else {
                return Err(CheckerError::client(format!("signature handle {id} not found (no registry for project {project})")));
            };
            if checker_id.is_some_and(|c| c != reg.checker_id) {
                return Err(CheckerError::client(format!("signature handle {id} is stale (the project's API checker was replaced)")));
            }
            reg.signatures.get(&id).copied().ok_or_else(|| CheckerError::client(format!("signature handle {id} not found in project registry")))
        })
    }

    /// Checker that produced the project's registered types/signatures (0 if none yet).
    pub fn project_checker_id(&self, project: &str) -> u32 {
        self.with_current_lane(|st| st.projects.get(project).map_or(0, |r| r.checker_id))
    }
}

impl CheckerRegistry {
    pub(crate) fn cached_file_symbol(
        &self,
        file: P<tsrs_ast::SourceFile>,
        id: u64,
    ) -> CheckerResult<Option<P<Symbol>>> {
        if !file.is_bound() {
            self.check_live_flag()?;
            // An unbound file may acquire binder symbols later. Do not retain an incomplete index.
            return Ok(super::symbol_index::source_file_symbol(file, id));
        }
        let key = file.as_node().addr();
        if let Some(found) = self.with_current_lane(|st| {
            Self::check_lane_live(st)?;
            Ok(st.file_symbols.get(&key).map(|index| index.get(&id).copied()))
        })? {
            return Ok(found);
        }
        if let Some(index) = {
            let files = self.files.read().unwrap_or_else(|e| e.into_inner());
            self.check_live_flag()?;
            files.file_symbols.get(&key).cloned()
        } {
            let result = index.get(&id).copied();
            self.with_current_lane(|st| {
                if !st.released {
                    st.file_symbols.insert(key, index);
                }
            });
            return Ok(result);
        }
        let built = Arc::new(super::symbol_index::build_source_file_symbol_index(file));
        let index = {
            let mut files = self.files.write().unwrap_or_else(|e| e.into_inner());
            self.check_live_flag()?;
            Arc::clone(files.file_symbols.entry(key).or_insert_with(|| Arc::clone(&built)))
        };
        let result = index.get(&id).copied();
        self.with_current_lane(|st| {
            if !st.released {
                st.file_symbols.insert(key, index);
            }
        });
        Ok(result)
    }

    #[cfg(test)]
    pub(crate) fn file_symbol_cache_count(&self) -> usize {
        self.files.read().unwrap_or_else(|e| e.into_inner()).file_symbols.len()
    }
}

impl CheckerRegistry {
    pub(crate) fn compact_declaration_positions(
        &self,
        file: P<tsrs_ast::SourceFile>,
    ) -> CheckerResult<Arc<tsrs_api_codec::PositionMap>> {
        let id = tsrs_ast::get_node_id(file.as_node()).0;
        if let Some(positions) = self.with_current_lane(|st| {
            Self::check_lane_live(st)?;
            Ok(st.compact_declaration_positions.get(&id).cloned())
        })? {
            return Ok(positions);
        }
        if let Some(positions) = {
            let files = self.files.read().unwrap_or_else(|e| e.into_inner());
            self.check_live_flag()?;
            files.compact_declaration_positions.get(&id).cloned()
        } {
            self.with_current_lane(|st| {
                if !st.released {
                    st.compact_declaration_positions.insert(id, Arc::clone(&positions));
                }
            });
            return Ok(positions);
        }
        let built = Arc::new(tsrs_api_codec::PositionMap::compute(file.text()));
        let positions = {
            let mut files = self.files.write().unwrap_or_else(|e| e.into_inner());
            self.check_live_flag()?;
            Arc::clone(
                files
                    .compact_declaration_positions
                    .entry(id)
                    .or_insert_with(|| Arc::clone(&built)),
            )
        };
        self.with_current_lane(|st| {
            if !st.released {
                st.compact_declaration_positions.insert(id, Arc::clone(&positions));
            }
        });
        Ok(positions)
    }
}

impl CheckerRegistry {
    pub(crate) fn acquire_checker_gate(
        &self,
        program: &'static tsrs_compiler::Program,
    ) -> CheckerResult<super::lease::ApiCheckerLease> {
        let pin = {
            let mut lc = self.lock_lifecycle();
            if lc.released {
                return Err(CheckerError::client("snapshot has been released"));
            }
            Arc::clone(
                lc.checker_gates
                    .entry(std::ptr::from_ref(program) as usize)
                    .or_insert_with(|| Arc::new(super::lease::pin(program))),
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

    #[test]
    fn lintrs_per_lane_state_is_isolated_across_inline_and_overflow_lanes_and_released() {
        use super::super::lane::with_lane;
        let registry = Arc::new(CheckerRegistry::new());
        let lanes = [0u32, 1, 7, 31, 32, 40];
        let handles: Vec<_> = lanes
            .into_iter()
            .map(|lane| {
                let reg = Arc::clone(&registry);
                std::thread::spawn(move || {
                    with_lane(lane, || {
                        let state = reg.native_rule_state("project", 1).unwrap();
                        *state.cache::<u32>("lane-id").lock().unwrap() = lane + 100;
                        let same = reg.native_rule_state("project", 1).unwrap();
                        assert!(Arc::ptr_eq(&state, &same));
                        assert_eq!(*same.cache::<u32>("lane-id").lock().unwrap(), lane + 100);
                        Arc::downgrade(&state)
                    })
                })
            })
            .collect();
        let weaks: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        for (lane, weak) in lanes.into_iter().zip(&weaks) {
            let live = weak.upgrade().expect("lane state stays live until release");
            assert_eq!(*live.cache::<u32>("lane-id").lock().unwrap(), lane + 100);
        }
        registry.release();
        for weak in weaks {
            assert!(weak.upgrade().is_none(), "released registry must drop all lane states");
        }
    }
}
