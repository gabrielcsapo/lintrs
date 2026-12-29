//! Loads and runs native (Rust) lint rules from dynamic libraries.
//!
//! The rule-facing API is `lintrs_rule_api::native`, re-exported here; rule
//! libraries compile against that crate and are loaded with `dlopen`.
//! `RulesBundle::fingerprint` is checked before any rule runs.

#[cfg(feature = "typed-native")]
use std::collections::HashMap;
#[cfg(feature = "typed-native")]
use std::ffi::CStr;
#[cfg(feature = "in-process-node")]
use std::ffi::{c_char, c_void};
#[cfg(feature = "typed-native")]
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
#[cfg(feature = "typed-native")]
use std::sync::{Arc, Mutex, OnceLock};
#[cfg(feature = "typed-native")]
use std::time::Instant;

// The rule-facing API lives in lintrs-rule-api, the crate rule libraries
// compile against as `lintrs`; re-exported here at the same paths.
pub use lintrs_rule_api::native::*;
#[cfg(feature = "typed-native")]
use tsrs_ast::{Kind, Node};
#[cfg(feature = "typed-native")]
use tsrs_core::P;

#[cfg(feature = "in-process-node")]
unsafe extern "C" {
    fn dlopen(path: *const c_char, mode: i32) -> *mut c_void;
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    #[cfg(feature = "typed-native")]
    fn dlerror() -> *mut c_char;
}

#[cfg(feature = "in-process-node")]
const RTLD_NOW: i32 = 2;
/// Keep plugin code and its bundle statics alive for the process lifetime;
/// rules outlive the snapshot they run against.
#[cfg(all(feature = "in-process-node", target_os = "macos"))]
const RTLD_NODELETE: i32 = 0x80;
#[cfg(all(feature = "in-process-node", target_os = "linux"))]
const RTLD_NODELETE: i32 = 0x1000;

#[cfg(feature = "typed-native")]
static BUNDLES: OnceLock<Mutex<HashMap<String, &'static RulesBundle>>> = OnceLock::new();

/// Per-rule timing for TIMING / LINTRS_TYPE_PROFILE: the number of sessions
/// with a registered profiler clock (`profileClock`). Timing is on while any
/// is registered, so normal runs never read the clock around a rule call, and
/// one --concurrency worker finishing does not switch it off for the others.
#[cfg(feature = "typed-native")]
static PROFILERS: AtomicUsize = AtomicUsize::new(0);
/// Rule id -> (milliseconds, calls) across every file since the last take.
#[cfg(feature = "typed-native")]
static RULE_TIMES: Mutex<Option<HashMap<String, (f64, u64)>>> = Mutex::new(None);

#[cfg(feature = "typed-native")]
pub(crate) fn profiler_registered(registered: bool) {
    if registered {
        PROFILERS.fetch_add(1, Ordering::AcqRel);
    } else {
        let _ = PROFILERS.try_update(Ordering::AcqRel, Ordering::Acquire, |count| {
            count.checked_sub(1)
        });
    }
}

/// Returns and clears the accumulated per-rule times as
/// `{ ruleId: { ms, calls } }`; calls count `initialize`, `visit` and `exit`.
#[cfg(feature = "typed-native")]
pub(crate) fn take_rule_times() -> Value {
    let times = RULE_TIMES
        .lock()
        .map(|mut times| times.take().unwrap_or_default())
        .unwrap_or_default();
    Value::Object(
        times
            .into_iter()
            .map(|(id, (ms, calls))| (id, serde_json::json!({ "ms": ms, "calls": calls })))
            .collect(),
    )
}

/// Times `action` into `times[index]` when profiling, else just runs it.
#[cfg(feature = "typed-native")]
fn timed(times: &mut Option<Vec<(f64, u64)>>, index: usize, action: impl FnOnce()) {
    match times {
        None => action(),
        Some(times) => {
            let start = Instant::now();
            action();
            let entry = &mut times[index];
            entry.0 += start.elapsed().as_secs_f64() * 1000.0;
            entry.1 += 1;
        }
    }
}

#[cfg(feature = "typed-native")]
unsafe fn load_library(path: &str) -> Result<&'static RulesBundle, String> {
    let path_c = std::ffi::CString::new(path).map_err(|_| format!("bad path {path}"))?;
    let handle = unsafe { dlopen(path_c.as_ptr(), RTLD_NOW | RTLD_NODELETE) };
    if handle.is_null() {
        let error = unsafe {
            let e = dlerror();
            if e.is_null() {
                "unknown".to_string()
            } else {
                CStr::from_ptr(e).to_string_lossy().into_owned()
            }
        };
        return Err(format!("dlopen {path}: {error}"));
    }
    let symbol = unsafe { dlsym(handle, c"lintrs_rules_v0".as_ptr()) };
    if symbol.is_null() {
        return Err(format!("{path} does not export lintrs_rules_v0"));
    }
    let bundle_fn: extern "C" fn() -> &'static RulesBundle = unsafe { std::mem::transmute(symbol) };
    let bundle = bundle_fn();
    if bundle.fingerprint != ABI_FINGERPRINT {
        return Err(format!(
            "{path} was built for {}, this process is {}",
            bundle.fingerprint, ABI_FINGERPRINT,
        ));
    }
    Ok(bundle)
}

#[cfg(feature = "typed-native")]
struct PreparedRule {
    create: RuleFactory,
    id: String,
    options: Value,
    cache_key: String,
}

#[cfg(feature = "typed-native")]
struct PreparedRuleSet {
    rules: Vec<PreparedRule>,
    listeners: ListenerTable,
}

/// Every distinct prepared set, with its id by content: hosts register one
/// per config, and a long-lived process (repeated runs, inline options)
/// reuses an equal set instead of growing the registry.
#[cfg(feature = "typed-native")]
#[derive(Default)]
struct PreparedRuleSets {
    sets: Vec<Arc<PreparedRuleSet>>,
    by_key: std::collections::HashMap<String, u32>,
}

#[cfg(feature = "typed-native")]
static PREPARED_RULE_SETS: OnceLock<Mutex<PreparedRuleSets>> = OnceLock::new();

#[cfg(feature = "typed-native")]
const KIND_COUNT: usize = Kind::Count as usize + 1;

/// Contiguous listener lookup table indexed by `kind as usize`: rule indices
/// whose `listens_to(kind)` is true, populated lazily once per
/// `(PreparedRuleSet, Kind)` without per-kind heap allocations and shared
/// across files and worker threads.
#[cfg(feature = "typed-native")]
struct ListenerTable {
    stride: usize,
    arena: Box<[AtomicU32]>,
    counts: [AtomicU32; KIND_COUNT],
}

#[cfg(feature = "typed-native")]
impl ListenerTable {
    fn new(stride: usize) -> Self {
        let total = KIND_COUNT * stride;
        let arena = (0..total)
            .map(|_| AtomicU32::new(0))
            .collect::<Vec<_>>()
            .into_boxed_slice();
        Self {
            stride,
            arena,
            counts: std::array::from_fn(|_| AtomicU32::new(u32::MAX)),
        }
    }

    #[inline]
    fn get<'a>(&'a self, kind: Kind, rules: &[Box<dyn Rule>]) -> &'a [AtomicU32] {
        let k = kind as usize;
        if k >= KIND_COUNT || self.stride == 0 {
            return &[];
        }
        let base = k * self.stride;
        let mut len = self.counts[k].load(Ordering::Acquire);
        if len == u32::MAX {
            len = self.populate(kind, k, base, rules);
        }
        &self.arena[base..base + len as usize]
    }

    #[cold]
    fn populate(&self, kind: Kind, k: usize, base: usize, rules: &[Box<dyn Rule>]) -> u32 {
        let mut count = 0usize;
        for (index, rule) in rules.iter().enumerate() {
            if rule.listens_to(kind) {
                self.arena[base + count].store(index as u32, Ordering::Relaxed);
                count += 1;
            }
        }
        let count_u32 = count as u32;
        self.counts[k].store(count_u32, Ordering::Release);
        count_u32
    }
}

#[cfg_attr(not(feature = "typed-native"), allow(dead_code))]
struct Utf16Offsets<'a> {
    text: &'a str,
    deltas: Option<Vec<(u32, u32)>>,
}

#[cfg_attr(not(feature = "typed-native"), allow(dead_code))]
impl<'a> Utf16Offsets<'a> {
    fn new(text: &'a str) -> Self {
        let Some(first_non_ascii) = text.as_bytes().iter().position(|&b| b >= 0x80) else {
            return Self { text, deltas: None };
        };
        let mut deltas = Vec::new();
        let mut cumulative_delta = 0_u32;
        for (rel_byte, ch) in text[first_non_ascii..].char_indices() {
            let utf8_len = ch.len_utf8();
            if utf8_len > 1 {
                cumulative_delta += (utf8_len - ch.len_utf16()) as u32;
                let end_byte = (first_non_ascii + rel_byte + utf8_len) as u32;
                deltas.push((end_byte, cumulative_delta));
            }
        }
        Self {
            text,
            deltas: Some(deltas),
        }
    }

    #[inline]
    fn to_utf16(&self, offset: u32) -> u32 {
        let Some(deltas) = &self.deltas else {
            return offset;
        };
        if !self.text.is_char_boundary(offset as usize) {
            return offset;
        }
        let idx = deltas.partition_point(|&(end_byte, _)| end_byte <= offset);
        if idx == 0 {
            offset
        } else {
            offset - deltas[idx - 1].1
        }
    }
}

#[cfg(feature = "typed-native")]
unsafe fn prepare_rule_set(
    specs: &[tsrs_api::native_rules::LintrsNativeRuleSpec],
    libraries: &[String],
) -> Result<PreparedRuleSet, String> {
    let cache = BUNDLES.get_or_init(|| Mutex::new(HashMap::new()));
    let mut cache = cache.lock().unwrap();
    let mut bundles = Vec::with_capacity(libraries.len());
    for library in libraries {
        let bundle = match cache.get(library) {
            Some(bundle) => *bundle,
            None => {
                let bundle = unsafe { load_library(library)? };
                cache.insert(library.clone(), bundle);
                bundle
            }
        };
        bundles.push(bundle);
    }
    drop(cache);
    let mut rules = Vec::with_capacity(specs.len());
    for spec in specs {
        let parsed = tsrs_core::json::marshal(&spec.options)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or(Value::Null);
        let mut found = None;
        for (library, bundle) in libraries.iter().zip(&bundles) {
            if spec.library.as_ref().is_some_and(|owner| owner != library) {
                continue;
            }
            for entry in bundle.rules {
                if entry.name == spec.name {
                    if found.is_some() {
                        return Err(format!(
                            "ambiguous native rule {}; specify its library",
                            spec.name
                        ));
                    }
                    found = Some((library, entry));
                }
            }
        }
        let Some((library, entry)) = found else {
            return Err(format!(
                "no native rule named {} in its configured library",
                spec.name
            ));
        };
        let cache_key = serde_json::to_string(&(library, &spec.name, &spec.id, &parsed)).unwrap();
        rules.push(PreparedRule {
            create: entry.create,
            id: spec.id.clone(),
            options: parsed,
            cache_key,
        });
    }
    let listeners = ListenerTable::new(rules.len());
    Ok(PreparedRuleSet { rules, listeners })
}

#[cfg(feature = "typed-native")]
pub(crate) fn register_rule_set(
    libraries: &[String],
    specs: &[tsrs_api::native_rules::LintrsNativeRuleSpec],
) -> Result<u32, String> {
    let mut entries = Vec::with_capacity(specs.len());
    for spec in specs {
        let options = tsrs_core::json::marshal(&spec.options)?;
        entries.push((&spec.name, &spec.id, &spec.library, options));
    }
    let key = serde_json::to_string(&(libraries, entries)).map_err(|error| error.to_string())?;
    let registry = PREPARED_RULE_SETS.get_or_init(Default::default);
    if let Some(&id) = registry.lock().unwrap().by_key.get(&key) {
        return Ok(id);
    }
    let prepared = unsafe { prepare_rule_set(specs, libraries)? };
    let mut registry = registry.lock().unwrap();
    // Another thread may have registered the same set meanwhile.
    if let Some(&id) = registry.by_key.get(&key) {
        return Ok(id);
    }
    let id =
        u32::try_from(registry.sets.len()).map_err(|_| "too many native rule sets".to_string())?;
    registry.sets.push(Arc::new(prepared));
    registry.by_key.insert(key, id);
    Ok(id)
}

#[cfg(feature = "typed-native")]
unsafe fn execute_prepared(
    call: &mut tsrs_api::native_rules::LintrsNativeCall<'_>,
    prepared: &PreparedRuleSet,
) -> Result<Vec<tsrs_api::native_rules::LintrsNativeDiagnostic>, String> {
    let mut rules: Vec<Box<dyn Rule>> = Vec::with_capacity(prepared.rules.len());
    for entry in &prepared.rules {
        rules.push(unsafe { (entry.create)(&entry.options) }?);
    }
    let mut diagnostics = Vec::new();
    let listeners = &prepared.listeners;
    let mut times = (PROFILERS.load(Ordering::Acquire) > 0).then(|| vec![(0.0, 0); rules.len()]);
    fn visit_fast(
        node: P<Node>,
        rules: &[Box<dyn Rule>],
        listeners: &ListenerTable,
        call: &mut tsrs_api::native_rules::LintrsNativeCall<'_>,
        prepared: &[PreparedRule],
        diagnostics: &mut Vec<Diagnostic>,
    ) {
        let active = listeners.get(node.kind(), rules);
        for slot in active {
            let index = slot.load(Ordering::Relaxed) as usize;
            let entry = &prepared[index];
            let mut context = RuleContext::new(
                call.source_file,
                call.program,
                call.checker,
                &entry.options,
                &entry.id,
                diagnostics,
                &call.state,
                &entry.cache_key,
            );
            rules[index].visit(node, &mut context);
        }
        node.for_each_child(&mut |child| {
            visit_fast(child, rules, listeners, call, prepared, diagnostics);
            false
        });
        for slot in active {
            let index = slot.load(Ordering::Relaxed) as usize;
            let entry = &prepared[index];
            let mut context = RuleContext::new(
                call.source_file,
                call.program,
                call.checker,
                &entry.options,
                &entry.id,
                diagnostics,
                &call.state,
                &entry.cache_key,
            );
            rules[index].exit(node, &mut context);
        }
    }
    #[allow(clippy::too_many_arguments)]
    fn visit_timed(
        node: P<Node>,
        rules: &[Box<dyn Rule>],
        listeners: &ListenerTable,
        call: &mut tsrs_api::native_rules::LintrsNativeCall<'_>,
        prepared: &[PreparedRule],
        diagnostics: &mut Vec<Diagnostic>,
        times: &mut Option<Vec<(f64, u64)>>,
    ) {
        let active = listeners.get(node.kind(), rules);
        for slot in active {
            let index = slot.load(Ordering::Relaxed) as usize;
            let entry = &prepared[index];
            let mut context = RuleContext::new(
                call.source_file,
                call.program,
                call.checker,
                &entry.options,
                &entry.id,
                diagnostics,
                &call.state,
                &entry.cache_key,
            );
            timed(times, index, || rules[index].visit(node, &mut context));
        }
        node.for_each_child(&mut |child| {
            visit_timed(child, rules, listeners, call, prepared, diagnostics, times);
            false
        });
        for slot in active {
            let index = slot.load(Ordering::Relaxed) as usize;
            let entry = &prepared[index];
            let mut context = RuleContext::new(
                call.source_file,
                call.program,
                call.checker,
                &entry.options,
                &entry.id,
                diagnostics,
                &call.state,
                &entry.cache_key,
            );
            timed(times, index, || rules[index].exit(node, &mut context));
        }
    }
    for (index, rule) in rules.iter().enumerate() {
        let entry = &prepared.rules[index];
        let mut context = RuleContext::new(
            call.source_file,
            call.program,
            call.checker,
            &entry.options,
            &entry.id,
            &mut diagnostics,
            &call.state,
            &entry.cache_key,
        );
        timed(&mut times, index, || rule.initialize(&mut context));
    }
    if times.is_none() {
        call.source_file.as_node().for_each_child(&mut |child| {
            visit_fast(
                child,
                &rules,
                listeners,
                call,
                &prepared.rules,
                &mut diagnostics,
            );
            false
        });
    } else {
        call.source_file.as_node().for_each_child(&mut |child| {
            visit_timed(
                child,
                &rules,
                listeners,
                call,
                &prepared.rules,
                &mut diagnostics,
                &mut times,
            );
            false
        });
    }
    if let Some(times) = times
        && let Ok(mut totals) = RULE_TIMES.lock()
    {
        let totals = totals.get_or_insert_with(HashMap::new);
        for (entry, (ms, calls)) in prepared.rules.iter().zip(times) {
            let total = totals.entry(entry.id.clone()).or_insert((0.0, 0));
            total.0 += ms;
            total.1 += calls;
        }
    }
    if diagnostics.is_empty() {
        return Ok(Vec::new());
    }
    // tsrs positions are UTF-8 byte offsets; everything past this boundary
    // (and every other lintrs path) uses UTF-16 code units, so convert here.
    let offsets = Utf16Offsets::new(call.source_file.text());
    let utf16 = |offset: u32| -> u32 { offsets.to_utf16(offset) };
    Ok(diagnostics
        .into_iter()
        .map(
            |diagnostic| tsrs_api::native_rules::LintrsNativeDiagnostic {
                rule_id: diagnostic.rule_id,
                message: diagnostic.message,
                message_id: diagnostic.message_id,
                node_type: diagnostic.node_type,
                location: diagnostic.location,
                pos: utf16(diagnostic.pos),
                end: utf16(diagnostic.end),
                fix: diagnostic
                    .fix_utf16
                    .map(|fix| tsrs_api::native_rules::LintrsNativeFix {
                        pos: utf16(fix.pos),
                        end: utf16(fix.end),
                        text: String::new(),
                        text_utf16: Some(fix.text),
                    })
                    .or_else(|| {
                        diagnostic
                            .fix
                            .map(|fix| tsrs_api::native_rules::LintrsNativeFix {
                                pos: utf16(fix.pos),
                                end: utf16(fix.end),
                                text: fix.text,
                                text_utf16: None,
                            })
                    }),
                suggestions: diagnostic
                    .suggestions
                    .into_iter()
                    .map(
                        |suggestion| tsrs_api::native_rules::LintrsNativeSuggestion {
                            desc: suggestion.desc,
                            message_id: suggestion.message_id,
                            data: suggestion.data.map(|value| {
                                tsrs_core::json::unmarshal(&value.to_string()).unwrap()
                            }),
                            fix: tsrs_api::native_rules::LintrsNativeFix {
                                pos: utf16(suggestion.fix.pos),
                                end: utf16(suggestion.fix.end),
                                text: suggestion.fix.text,
                                text_utf16: None,
                            },
                        },
                    )
                    .collect(),
            },
        )
        .collect())
}

/// The runner installed into the tsrs dispatch. Builds a checker-bound
/// context per rule and walks the file once, dispatching on `listens_to`.
/// `tsrs_api::native_rules` is lintrs' addition to the vendored tsrs_api
/// (vendor/tsrs_api); the runner is only built with `typed-native`.
#[cfg(feature = "typed-native")]
unsafe fn run(
    call: &mut tsrs_api::native_rules::LintrsNativeCall<'_>,
    specs: &[tsrs_api::native_rules::LintrsNativeRuleSpec],
    libraries: &[String],
) -> Result<Vec<tsrs_api::native_rules::LintrsNativeDiagnostic>, String> {
    let prepared = unsafe { prepare_rule_set(specs, libraries)? };
    unsafe { execute_prepared(call, &prepared) }
}

#[cfg(feature = "typed-native")]
unsafe fn run_prepared(
    call: &mut tsrs_api::native_rules::LintrsNativeCall<'_>,
    rule_set_id: u32,
) -> Result<Vec<tsrs_api::native_rules::LintrsNativeDiagnostic>, String> {
    let prepared = {
        let sets = PREPARED_RULE_SETS
            .get()
            .ok_or_else(|| format!("unknown native rule set {rule_set_id}"))?;
        let sets = sets.lock().unwrap();
        Arc::clone(
            sets.sets
                .get(rule_set_id as usize)
                .ok_or_else(|| format!("unknown native rule set {rule_set_id}"))?,
        )
    };
    unsafe { execute_prepared(call, &prepared) }
}

#[cfg(feature = "typed-native")]
pub fn install_runner() {
    tsrs_api::native_rules::set_native_rules_runner(run);
    tsrs_api::native_rules::set_prepared_native_rules_runner(run_prepared);
}

/// Single-copy proof hook for tests: a rule library may export `lintrs_probe`
/// returning `probe_address()`; the host compares it against its own address.
#[cfg(feature = "in-process-node")]
pub fn plugin_probe(library: &str) -> Option<usize> {
    let path_c = std::ffi::CString::new(library).ok()?;
    let handle = unsafe { dlopen(path_c.as_ptr(), RTLD_NOW | RTLD_NODELETE) };
    if handle.is_null() {
        return None;
    }
    let probe = unsafe { dlsym(handle, c"lintrs_probe".as_ptr()) };
    if probe.is_null() {
        return None;
    }
    let probe_fn: extern "C" fn() -> usize = unsafe { std::mem::transmute(probe) };
    Some(probe_fn())
}

#[cfg(test)]
mod export_rules_tests {
    use super::{Rule, Value};

    fn create(options: &Value) -> Result<Box<dyn Rule>, String> {
        Err(format!("create:{options}"))
    }

    fn call(options: &Value) -> Result<Box<dyn Rule>, String> {
        Err(format!("call:{options}"))
    }

    crate::export_rules! {
        "bare-create" => create,
        "bare-call" => call,
        "qualified" => self::create,
        "closure" => |options| create(options).map_err(|message| format!("closure:{message}")),
    }

    #[test]
    fn factory_names_do_not_resolve_to_the_abi_trampoline() {
        let bundle = lintrs_rules_v0();
        for (entry, expected) in
            bundle
                .rules
                .iter()
                .zip(["create:42", "call:42", "create:42", "closure:create:42"])
        {
            let result = unsafe { (entry.create)(&Value::from(42)) };
            assert_eq!(result.err().as_deref(), Some(expected));
        }
    }

    #[test]
    fn utf16_offsets_match_char_scan_across_multibyte_and_invalid_boundaries() {
        let samples = [
            "",
            "const ascii = 123;\n",
            "const accented = 'café naïve'; // — dash 😀 emoji 𝄞 clef\nconst tail = 1;\n",
            "😀aé—b",
        ];
        for text in samples {
            let offsets = super::Utf16Offsets::new(text);
            for raw in 0..=(text.len() as u32 + 4) {
                let expected = text
                    .get(..raw as usize)
                    .map(|prefix| prefix.chars().map(char::len_utf16).sum::<usize>() as u32)
                    .unwrap_or(raw);
                assert_eq!(offsets.to_utf16(raw), expected, "offset {raw} in {text:?}");
            }
        }
    }

    #[cfg(feature = "typed-native")]
    #[test]
    fn listener_table_queries_each_kind_once_across_calls() {
        use std::cell::Cell;
        use std::rc::Rc;
        use tsrs_ast::{Kind, Node};
        use tsrs_core::P;

        struct CountingRule {
            match_kind: Kind,
            queries: Rc<Cell<usize>>,
        }

        impl crate::native::Rule for CountingRule {
            fn listens_to(&self, kind: Kind) -> bool {
                self.queries.set(self.queries.get() + 1);
                kind == self.match_kind
            }

            fn visit(&self, _node: P<Node>, _context: &mut crate::native::RuleContext<'_>) {}
        }

        let queries = Rc::new(Cell::new(0));
        let rules: Vec<Box<dyn crate::native::Rule>> = vec![
            Box::new(CountingRule {
                match_kind: Kind::Identifier,
                queries: Rc::clone(&queries),
            }),
            Box::new(CountingRule {
                match_kind: Kind::CallExpression,
                queries: Rc::clone(&queries),
            }),
        ];
        let table = super::ListenerTable::new(rules.len());
        let values = |kind| {
            table
                .get(kind, &rules)
                .iter()
                .map(|slot| slot.load(std::sync::atomic::Ordering::Relaxed))
                .collect::<Vec<_>>()
        };
        assert_eq!(values(Kind::Identifier), vec![0]);
        assert_eq!(values(Kind::CallExpression), vec![1]);
        assert_eq!(values(Kind::BinaryExpression), Vec::<u32>::new());
        assert_eq!(queries.get(), 6);
        assert_eq!(values(Kind::Identifier), vec![0]);
        assert_eq!(values(Kind::CallExpression), vec![1]);
        assert_eq!(queries.get(), 6);
    }
}
