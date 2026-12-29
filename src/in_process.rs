//! Experimental Node-API sessions with optional direct checker access.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::ffi::{CString, c_char, c_void};
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock, Weak};
use std::time::Instant;

use tsrs_api::{Session, SessionOptions};

mod glob_set;
mod raw_parse;
#[cfg(feature = "typed-native")]
mod typed;

type Env = *mut c_void;
type Value = *mut c_void;
type CallbackInfo = *mut c_void;
type Callback = unsafe extern "C" fn(Env, CallbackInfo) -> Value;
type Finalizer = unsafe extern "C" fn(Env, *mut c_void, *mut c_void);

#[repr(C)]
struct TypeTag {
    lower: u64,
    upper: u64,
}

const SESSION_TAG: TypeTag = TypeTag {
    lower: 0x726c696e742d7473,
    upper: 0x72732d736573736e,
};

const FINALIZER_TAG: TypeTag = TypeTag {
    lower: 0x726c696e742d6669,
    upper: 0x6e616c697a657221,
};

// These declarations use the stable Node-API v8 C ABI; no generated headers or npm package is needed.
unsafe extern "C" {
    fn napi_get_value_bool(env: Env, value: Value, result: *mut bool) -> i32;
    fn napi_get_value_double(env: Env, value: Value, result: *mut f64) -> i32;
    fn napi_get_boolean(env: Env, value: bool, result: *mut Value) -> i32;
    fn napi_create_double(env: Env, value: f64, result: *mut Value) -> i32;
    fn napi_get_cb_info(
        env: Env,
        info: CallbackInfo,
        argc: *mut usize,
        argv: *mut Value,
        this: *mut Value,
        data: *mut *mut c_void,
    ) -> i32;
    fn napi_get_value_string_utf8(
        env: Env,
        value: Value,
        data: *mut c_char,
        size: usize,
        result: *mut usize,
    ) -> i32;
    fn napi_create_string_utf8(
        env: Env,
        data: *const c_char,
        size: usize,
        result: *mut Value,
    ) -> i32;
    fn napi_create_buffer_copy(
        env: Env,
        size: usize,
        data: *const c_void,
        copied: *mut *mut c_void,
        result: *mut Value,
    ) -> i32;
    fn napi_create_object(env: Env, result: *mut Value) -> i32;
    fn napi_create_function(
        env: Env,
        name: *const c_char,
        length: usize,
        callback: Option<Callback>,
        data: *mut c_void,
        result: *mut Value,
    ) -> i32;
    fn napi_set_named_property(env: Env, object: Value, name: *const c_char, value: Value) -> i32;
    fn napi_wrap(
        env: Env,
        object: Value,
        data: *mut c_void,
        finalize: Option<Finalizer>,
        hint: *mut c_void,
        reference: *mut *mut c_void,
    ) -> i32;
    fn napi_unwrap(env: Env, object: Value, data: *mut *mut c_void) -> i32;
    fn napi_type_tag_object(env: Env, object: Value, tag: *const TypeTag) -> i32;
    fn napi_check_object_type_tag(
        env: Env,
        object: Value,
        tag: *const TypeTag,
        result: *mut bool,
    ) -> i32;
    fn napi_get_undefined(env: Env, result: *mut Value) -> i32;
    fn napi_throw_error(env: Env, code: *const c_char, message: *const c_char) -> i32;
    fn napi_create_reference(env: Env, value: Value, count: u32, result: *mut Value) -> i32;
    fn napi_delete_reference(env: Env, reference: Value) -> i32;
    fn napi_get_reference_value(env: Env, reference: Value, result: *mut Value) -> i32;
    fn napi_add_env_cleanup_hook(
        env: Env,
        fun: Option<unsafe extern "C" fn(*mut c_void)>,
        arg: *mut c_void,
    ) -> i32;
    #[link_name = "napi_typeof"]
    fn clock_typeof(env: Env, value: Value, result: *mut i32) -> i32;
    #[link_name = "napi_get_typedarray_info"]
    fn clock_typedarray_info(
        env: Env,
        value: Value,
        kind: *mut i32,
        length: *mut usize,
        data: *mut *mut c_void,
        buffer: *mut Value,
        offset: *mut usize,
    ) -> i32;
    #[link_name = "napi_is_arraybuffer"]
    fn clock_is_arraybuffer(env: Env, value: Value, result: *mut bool) -> i32;
    #[link_name = "napi_is_detached_arraybuffer"]
    fn clock_is_detached(env: Env, value: Value, result: *mut bool) -> i32;
    fn napi_is_array(env: Env, value: Value, result: *mut bool) -> i32;
    fn napi_get_array_length(env: Env, value: Value, result: *mut u32) -> i32;
    fn napi_get_element(env: Env, object: Value, index: u32, result: *mut Value) -> i32;
}

static SHARED_SESSIONS: Mutex<Option<HashMap<String, Weak<SharedSession>>>> = Mutex::new(None);
static NEXT_SHARED_SESSION: AtomicU64 = AtomicU64::new(1);

static SHARED_FINALIZERS: Mutex<Option<HashMap<String, Weak<crate::host::StreamingFinalizer>>>> =
    Mutex::new(None);
static NEXT_SHARED_FINALIZER: AtomicU64 = AtomicU64::new(1);

type WaitSlot = Arc<(Mutex<Option<Result<String, String>>>, Condvar)>;

enum CacheEntry {
    InFlight(WaitSlot),
    Ready(String),
}

/// Concurrent read-optimized cache with per-key single-flight deduplication so
/// worker threads never hold a map lock across expensive `createSnapshot` or
/// tsconfig-parsing RPCs, and cache hits take only a shared read lock.
struct SingleFlightCache {
    entries: RwLock<HashMap<String, CacheEntry>>,
}

impl SingleFlightCache {
    fn new() -> Self {
        Self {
            entries: RwLock::new(HashMap::new()),
        }
    }

    fn get_or_try_insert(
        &self,
        key: &str,
        compute: impl FnOnce() -> Result<String, String>,
    ) -> Result<String, String> {
        {
            let guard = self.entries.read().map_err(|_| "Shared cache poisoned")?;
            if let Some(CacheEntry::Ready(value)) = guard.get(key) {
                return Ok(value.clone());
            }
        }
        let existing_waiter = {
            let mut guard = self.entries.write().map_err(|_| "Shared cache poisoned")?;
            match guard.get(key) {
                Some(CacheEntry::Ready(value)) => return Ok(value.clone()),
                Some(CacheEntry::InFlight(slot)) => Some(Arc::clone(slot)),
                None => {
                    let slot: WaitSlot = Arc::new((Mutex::new(None), Condvar::new()));
                    guard.insert(key.to_owned(), CacheEntry::InFlight(slot));
                    None
                }
            }
        };
        if let Some(slot) = existing_waiter {
            let (lock, signal) = &*slot;
            let mut outcome = lock.lock().map_err(|_| "Shared cache waiter poisoned")?;
            loop {
                if let Some(result) = outcome.as_ref() {
                    return result.clone();
                }
                outcome = signal
                    .wait(outcome)
                    .map_err(|_| "Shared cache waiter poisoned")?;
            }
        }
        // We own the single-flight slot for `key`. Ensure waiters are always
        // notified even if `compute()` unwinds.
        struct Cleanup<'a> {
            cache: &'a SingleFlightCache,
            key: String,
            armed: bool,
        }
        impl Drop for Cleanup<'_> {
            fn drop(&mut self) {
                if !self.armed {
                    return;
                }
                if let Ok(mut guard) = self.cache.entries.write()
                    && let Some(CacheEntry::InFlight(slot)) = guard.remove(&self.key)
                    && let Ok(mut outcome) = slot.0.lock()
                {
                    *outcome = Some(Err("Shared cache computation panicked".to_owned()));
                    slot.1.notify_all();
                }
            }
        }
        let mut cleanup = Cleanup {
            cache: self,
            key: key.to_owned(),
            armed: true,
        };
        let result = compute();
        let slot = {
            let mut guard = self.entries.write().map_err(|_| "Shared cache poisoned")?;
            match &result {
                Ok(value) => guard.insert(key.to_owned(), CacheEntry::Ready(value.clone())),
                Err(_) => guard.remove(key),
            }
        };
        cleanup.armed = false;
        if let Some(CacheEntry::InFlight(slot)) = slot
            && let Ok(mut outcome) = slot.0.lock()
        {
            *outcome = Some(result.clone());
            slot.1.notify_all();
        }
        result
    }

    fn ready_len(&self) -> Result<usize, String> {
        let guard = self.entries.read().map_err(|_| "Shared cache poisoned")?;
        Ok(guard
            .values()
            .filter(|entry| matches!(entry, CacheEntry::Ready(_)))
            .count())
    }

    fn remove(&self, key: &str) {
        if let Ok(mut guard) = self.entries.write() {
            guard.remove(key);
        }
    }
}

struct SnapshotCacheMeta {
    key: String,
    released: bool,
}

struct SharedSession {
    session: Arc<Session>,
    open: AtomicBool,
    snapshots: SingleFlightCache,
    snapshot_ids: RwLock<HashMap<u64, SnapshotCacheMeta>>,
    config_cache: SingleFlightCache,
    /// The next attached session's checker lane (see `NativeSession::lane`).
    next_lane: std::sync::atomic::AtomicU32,
}

struct NativeSession {
    shared: Arc<SharedSession>,
    attached: bool,
    /// Checker lane of this session's requests (vendor/tsrs_api checker/lane.rs). The owner uses lane 0,
    /// the program's persistent API checker; each attached session gets a lane, and with it a checker,
    /// of its own, so worker threads check concurrently instead of taking turns on one checker.
    /// `LINTRS_CHECKER_LANES=0` puts attached sessions on lane 0 too.
    lane: u32,
    session: RefCell<Option<Arc<Session>>>,
    requests: Cell<u64>,
    processing_ms: Cell<f64>,
    /// Typed-native callbacks only: time spent before the checker runs
    /// (receiver checks, reading and decoding arguments) and after it
    /// (encoding the result into JS values).
    arguments_ms: Cell<f64>,
    results_ms: Cell<f64>,
    /// Profiler clock: a napi reference to a Float64Array the host registered
    /// with `profileClock`, or null. After each request Rust adds the time it
    /// spent computing to [0], one to [1], and, when the array has a third
    /// element, the whole time inside the native callback (converting
    /// arguments and results included) to [2]. The host reads it before and
    /// after a checker call to split the call into Rust compute, Node-API
    /// conversion and the rest, with no extra call across the boundary.
    clock: Cell<Value>,
    /// Temporary snapshots created by this attached session via
    /// `updateSnapshot` (e.g. autofix virtual overlays), which it owns and
    /// releases independently of the shared owner snapshots.
    owned_snapshots: RefCell<HashSet<u64>>,
    #[cfg(feature = "typed-native")]
    typed_cache: RefCell<typed::TypedCache>,
}

impl NativeSession {
    fn close(&self) {
        if let Some(session) = self.session.borrow_mut().take() {
            if self.attached {
                if self.shared.open.load(Ordering::Acquire) {
                    for snapshot in self.owned_snapshots.borrow_mut().drain() {
                        let payload = format!("{{\"snapshot\":{snapshot}}}");
                        let _ = crate::type_api::dispatch_in_process(
                            &session,
                            "release",
                            payload.as_bytes(),
                        );
                    }
                }
            } else {
                self.shared.open.store(false, Ordering::Release);
                session.close();
            }
        }
    }
}

impl Drop for NativeSession {
    fn drop(&mut self) {
        self.close();
    }
}

fn checked(status: i32) -> Result<(), String> {
    if status == 0 {
        Ok(())
    } else {
        Err(format!("Node-API operation failed with status {status}"))
    }
}

fn panic_detail(payload: &(dyn std::any::Any + Send)) -> Option<&str> {
    if let Some(text) = payload.downcast_ref::<&str>() {
        Some(text)
    } else if let Some(text) = payload.downcast_ref::<String>() {
        Some(text.as_str())
    } else {
        None
    }
}

fn boundary(env: Env, action: impl FnOnce() -> Result<Value, String>) -> Value {
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(action));
    let message = match result {
        Ok(Ok(value)) => return value,
        Ok(Err(message)) => message,
        Err(payload) => match panic_detail(payload.as_ref()) {
            Some(detail) if !detail.is_empty() => {
                format!("Rust panicked in the in-process type bridge: {detail}")
            }
            _ => "Rust panicked in the in-process type bridge".to_owned(),
        },
    };
    let message = CString::new(message.replace('\0', "\\0")).unwrap_or_default();
    // SAFETY: Node supplied this environment, and CString remains live through the call.
    unsafe { napi_throw_error(env, ptr::null(), message.as_ptr()) };
    ptr::null_mut()
}

fn arguments<const N: usize>(env: Env, info: CallbackInfo) -> Result<([Value; N], Value), String> {
    let mut values = [ptr::null_mut(); N];
    let mut count = N;
    let mut this = ptr::null_mut();
    // SAFETY: All outputs point at live stack allocations sized for the supplied count.
    checked(unsafe {
        napi_get_cb_info(
            env,
            info,
            &mut count,
            values.as_mut_ptr(),
            &mut this,
            ptr::null_mut(),
        )
    })?;
    if count != N {
        return Err(format!("Expected {N} arguments, received {count}"));
    }
    Ok((values, this))
}

fn string(env: Env, value: Value) -> Result<String, String> {
    let mut length = 0;
    // SAFETY: The first call only measures a Node string; non-string values return an error.
    checked(unsafe { napi_get_value_string_utf8(env, value, ptr::null_mut(), 0, &mut length) })?;
    let mut bytes = vec![0u8; length + 1];
    // SAFETY: The buffer has room for the measured UTF-8 bytes and terminating null.
    checked(unsafe {
        napi_get_value_string_utf8(
            env,
            value,
            bytes.as_mut_ptr().cast(),
            bytes.len(),
            &mut length,
        )
    })?;
    bytes.truncate(length);
    String::from_utf8(bytes).map_err(|error| error.to_string())
}

fn js_string(env: Env, value: &str) -> Result<Value, String> {
    let mut result = ptr::null_mut();
    // SAFETY: Node copies exactly value.len() bytes before returning.
    checked(unsafe {
        napi_create_string_utf8(env, value.as_ptr().cast(), value.len(), &mut result)
    })?;
    Ok(result)
}

fn undefined(env: Env) -> Result<Value, String> {
    let mut result = ptr::null_mut();
    // SAFETY: Node writes a value into a live output slot.
    checked(unsafe { napi_get_undefined(env, &mut result) })?;
    Ok(result)
}

fn session_pointer(env: Env, value: Value) -> Result<*const NativeSession, String> {
    let mut matches = false;
    // SAFETY: The tag is a static ABI-compatible 128-bit value.
    checked(unsafe { napi_check_object_type_tag(env, value, &SESSION_TAG, &mut matches) })?;
    if !matches {
        return Err("Invalid in-process session receiver".to_owned());
    }
    let mut data = ptr::null_mut();
    // SAFETY: The verified tag is only assigned to objects wrapped with NativeSession below.
    checked(unsafe { napi_unwrap(env, value, &mut data) })?;
    if data.is_null() {
        return Err("The in-process session has been finalized".to_owned());
    }
    Ok(data.cast())
}

fn method(
    env: Env,
    object: Value,
    name: &std::ffi::CStr,
    callback: Callback,
) -> Result<(), String> {
    let mut function = ptr::null_mut();
    // SAFETY: Name is null-terminated, and the function pointer has the Node-API callback ABI.
    checked(unsafe {
        napi_create_function(
            env,
            name.as_ptr(),
            name.to_bytes().len(),
            Some(callback),
            ptr::null_mut(),
            &mut function,
        )
    })?;
    // SAFETY: Both object and function belong to this environment.
    checked(unsafe { napi_set_named_property(env, object, name.as_ptr(), function) })
}

unsafe extern "C" fn finalize(env: Env, data: *mut c_void, _hint: *mut c_void) {
    let _ = std::panic::catch_unwind(|| {
        if !data.is_null() {
            // SAFETY: napi_wrap transfers this unique Box to the finalizer exactly once.
            let state = unsafe { Box::from_raw(data.cast::<NativeSession>()) };
            let clock = state.clock.replace(ptr::null_mut());
            if !clock.is_null() {
                // SAFETY: The reference was created in this environment by profile_clock.
                unsafe { napi_delete_reference(env, clock) };
                #[cfg(feature = "typed-native")]
                crate::native::profiler_registered(false);
            }
            #[cfg(feature = "typed-native")]
            state.typed_cache.borrow_mut().clear(env);
            drop(state);
        }
    });
}

/// The registered clock's live Float64Array storage, or None when no clock
/// is registered or its buffer is no longer an attached, ordinary
/// Float64Array of at least two elements.
fn clock_slots(env: Env, state: &NativeSession) -> Option<(*mut f64, usize)> {
    let reference = state.clock.get();
    if reference.is_null() {
        return None;
    }
    let mut array = ptr::null_mut();
    // SAFETY: The reference belongs to this environment and is kept alive by its refcount.
    if unsafe { napi_get_reference_value(env, reference, &mut array) } != 0 || array.is_null() {
        return None;
    }
    let (mut kind, mut length, mut data, mut buffer, mut offset) =
        (0, 0, ptr::null_mut(), ptr::null_mut(), 0);
    // SAFETY: All outputs are live stack slots; non-typed-array values return an error status.
    let status = unsafe {
        clock_typedarray_info(
            env,
            array,
            &mut kind,
            &mut length,
            &mut data,
            &mut buffer,
            &mut offset,
        )
    };
    let mut ordinary = false;
    let mut detached = true;
    // SAFETY: Both checks only read the buffer handle Node just returned.
    if status != 0
        || unsafe { clock_is_arraybuffer(env, buffer, &mut ordinary) } != 0
        || unsafe { clock_is_detached(env, buffer, &mut detached) } != 0
    {
        return None;
    }
    // napi_float64_array is 8.
    (kind == 8 && length >= 2 && ordinary && !detached && !data.is_null())
        .then_some((data.cast::<f64>(), length))
}

/// Adds one request's Rust compute time to the registered clock, if any.
fn publish_compute(env: Env, state: &NativeSession, ms: f64) {
    if let Some((slots, _)) = clock_slots(env, state) {
        // SAFETY: clock_slots validated an attached Float64Array of at least two elements; this
        // runs on the environment's thread with no JS executing, so nothing else touches it.
        unsafe {
            *slots += ms;
            *slots.add(1) += 1.0;
        }
    }
}

/// Adds one callback's whole native time (from entry to the finished result
/// value) to the clock's third element, if it has one.
fn publish_native(env: Env, state: &NativeSession, entered: Instant) {
    if let Some((slots, length)) = clock_slots(env, state)
        && length >= 3
    {
        // SAFETY: As in publish_compute; the length check covers the third element.
        unsafe { *slots.add(2) += entered.elapsed().as_secs_f64() * 1000.0 };
    }
}

unsafe extern "C" fn profile_clock(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let ([array], this) = arguments(env, info)?;
        let pointer = session_pointer(env, this)?;
        // SAFETY: Node roots the validated receiver throughout this callback.
        let state = unsafe { &*pointer };
        let previous = state.clock.replace(ptr::null_mut());
        if !previous.is_null() {
            // SAFETY: The previous reference was created in this environment below.
            checked(unsafe { napi_delete_reference(env, previous) })?;
            #[cfg(feature = "typed-native")]
            crate::native::profiler_registered(false);
        }
        let mut kind = 0;
        // SAFETY: Node writes the value's type into a live slot.
        checked(unsafe { clock_typeof(env, array, &mut kind) })?;
        // undefined (0) or null (1) unregisters the clock.
        if kind <= 1 {
            return undefined(env);
        }
        let mut reference = ptr::null_mut();
        // SAFETY: A strong reference keeps the array alive until it is replaced or finalized.
        checked(unsafe { napi_create_reference(env, array, 1, &mut reference) })?;
        state.clock.set(reference);
        if clock_slots(env, state).is_none() {
            state.clock.set(ptr::null_mut());
            // SAFETY: Created just above in this environment.
            checked(unsafe { napi_delete_reference(env, reference) })?;
            return Err(
                "profileClock requires an ordinary Float64Array of at least two elements"
                    .to_owned(),
            );
        }
        #[cfg(feature = "typed-native")]
        crate::native::profiler_registered(true);
        undefined(env)
    })
}

/// `{ ruleId: { ms, calls } }` for native (Rust) rules since the last call.
#[cfg(feature = "typed-native")]
unsafe extern "C" fn native_rule_timing(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let (_, _this) = arguments::<0>(env, info)?;
        js_string(env, &crate::native::take_rule_times().to_string())
    })
}

unsafe extern "C" fn create_session(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let ([cwd], _) = arguments(env, info)?;
        let cwd = string(env, cwd)?;
        if !std::path::Path::new(&cwd).is_absolute() {
            return Err("The in-process session directory must be absolute".to_owned());
        }
        let library_path = crate::type_api::library_path(std::path::Path::new(&cwd));
        let fs = crate::type_api::library_fs(&library_path);
        let session = Session::new(SessionOptions::new(cwd, library_path, fs, true));
        // Mapped-type fields stay as TypeScript caches them; see vendor/tsrs_api.
        session.set_lintrs_lazy_mapped_types(true);
        let shared = Arc::new(SharedSession {
            session: Arc::clone(&session),
            open: AtomicBool::new(true),
            snapshots: SingleFlightCache::new(),
            snapshot_ids: RwLock::new(HashMap::new()),
            config_cache: SingleFlightCache::new(),
            next_lane: std::sync::atomic::AtomicU32::new(1),
        });
        wrap_session(env, shared, false)
    })
}

fn wrap_session(env: Env, shared: Arc<SharedSession>, attached: bool) -> Result<Value, String> {
    let lane = if attached && checker_lanes() {
        shared.next_lane.fetch_add(1, Ordering::Relaxed)
    } else {
        0
    };
    let state = Box::new(NativeSession {
        session: RefCell::new(Some(Arc::clone(&shared.session))),
        shared,
        attached,
        lane,
        requests: Cell::new(0),
        processing_ms: Cell::new(0.0),
        arguments_ms: Cell::new(0.0),
        results_ms: Cell::new(0.0),
        clock: Cell::new(ptr::null_mut()),
        owned_snapshots: RefCell::new(HashSet::new()),
        #[cfg(feature = "typed-native")]
        typed_cache: RefCell::new(typed::TypedCache::default()),
    });
    let mut object = ptr::null_mut();
    // SAFETY: Node writes the new object handle to a live output slot.
    checked(unsafe { napi_create_object(env, &mut object) })?;
    method(env, object, c"request", request)?;
    method(
        env,
        object,
        c"releaseSharedSnapshot",
        release_shared_snapshot,
    )?;
    method(env, object, c"close", close)?;
    method(env, object, c"timing", timing)?;
    method(env, object, c"resetTiming", reset_timing)?;
    method(env, object, c"share", share)?;
    method(
        env,
        object,
        c"setCompactKnownTypes",
        set_compact_known_types,
    )?;
    method(env, object, c"profileClock", profile_clock)?;
    #[cfg(feature = "typed-native")]
    method(env, object, c"nativeRuleTiming", native_rule_timing)?;
    #[cfg(feature = "typed-native")]
    typed::install(env, object)?;
    // SAFETY: Tagging precedes wrapping, and this object has not escaped to JavaScript.
    checked(unsafe { napi_type_tag_object(env, object, &SESSION_TAG) })?;
    let data = Box::into_raw(state);
    // SAFETY: On success ownership transfers to finalize; on failure we reconstruct the Box.
    let status = unsafe {
        napi_wrap(
            env,
            object,
            data.cast(),
            Some(finalize),
            ptr::null_mut(),
            ptr::null_mut(),
        )
    };
    if status != 0 {
        // SAFETY: A failed napi_wrap did not take ownership.
        drop(unsafe { Box::from_raw(data) });
        checked(status)?;
    }
    Ok(object)
}

fn checker_lanes() -> bool {
    std::env::var_os("LINTRS_CHECKER_LANES").is_none_or(|value| value != "0")
}

/// Answers types this client already received in full as `{"id"}` only; see
/// `Session::set_lintrs_compact_known_types`. A client may turn it on only if
/// the registry that records what was sent is its own: an owning session's, or
/// an attached session's on a lane of its own.
unsafe extern "C" fn set_compact_known_types(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let ([value], this) = arguments(env, info)?;
        let pointer = session_pointer(env, this)?;
        // SAFETY: Node roots the validated receiver throughout this callback.
        let state = unsafe { &*pointer };
        let mut compact = false;
        // SAFETY: Node writes the boolean to a live output slot.
        checked(unsafe { napi_get_value_bool(env, value, &mut compact) })?;
        if compact && state.attached && state.lane == 0 {
            return Err(
                "Attached sessions without a checker lane cannot compact known types".to_owned(),
            );
        }
        if let Some(session) = state.session.borrow().as_ref() {
            session.set_lintrs_compact_known_types(compact);
        }
        undefined(env)
    })
}

unsafe extern "C" fn share(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let (_, this) = arguments::<0>(env, info)?;
        let pointer = session_pointer(env, this)?;
        // SAFETY: Node roots the validated receiver throughout this callback.
        let state = unsafe { &*pointer };
        if state.attached || state.session.borrow().is_none() {
            return Err("Only an open owning session can share its project".to_owned());
        }
        let token = NEXT_SHARED_SESSION
            .fetch_add(1, Ordering::Relaxed)
            .to_string();
        let mut registry = SHARED_SESSIONS
            .lock()
            .map_err(|_| "Shared session registry poisoned")?;
        let sessions = registry.get_or_insert_with(HashMap::new);
        sessions.retain(|_, session| session.strong_count() > 0);
        sessions.insert(token.clone(), Arc::downgrade(&state.shared));
        js_string(env, &token)
    })
}

unsafe extern "C" fn attach_session(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let ([token], _) = arguments(env, info)?;
        let token = string(env, token)?;
        let shared = SHARED_SESSIONS
            .lock()
            .map_err(|_| "Shared session registry poisoned")?
            .as_ref()
            .and_then(|sessions| sessions.get(&token))
            .and_then(Weak::upgrade)
            .ok_or("Unknown or expired shared session")?;
        if !shared.open.load(Ordering::Acquire) {
            return Err("Shared session owner is closed".to_owned());
        }
        wrap_session(env, shared, true)
    })
}

fn shared_request(
    state: &NativeSession,
    session: &Arc<Session>,
    method: &str,
    params: &str,
) -> Result<tsrs_api::Response, String> {
    if !state.shared.open.load(Ordering::Acquire) {
        return Err("Shared session owner is closed".to_owned());
    }
    if state.attached && method == "createSnapshot" {
        let json = state.shared.snapshots.get_or_try_insert(params, || {
            match crate::type_api::dispatch_in_process(session, method, params.as_bytes())
                .map_err(|error| error.to_string())?
            {
                tsrs_api::Response::Json(value) => {
                    if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&value)
                        && let Some(id) = parsed["snapshot"].as_u64()
                    {
                        state
                            .shared
                            .snapshot_ids
                            .write()
                            .map_err(|_| "Shared snapshot registry poisoned".to_owned())?
                            .insert(
                                id,
                                SnapshotCacheMeta {
                                    key: params.to_owned(),
                                    released: false,
                                },
                            );
                    }
                    Ok(value)
                }
                tsrs_api::Response::Binary(_) => {
                    Err("Unexpected binary response for createSnapshot".to_owned())
                }
            }
        })?;
        return Ok(tsrs_api::Response::Json(json));
    }
    if state.attached && matches!(method, "readConfigFile" | "parseJsonConfigFileContent") {
        let key = format!("{method}\0{params}");
        let json = state.shared.config_cache.get_or_try_insert(&key, || {
            match crate::type_api::dispatch_in_process(session, method, params.as_bytes())
                .map_err(|error| error.to_string())?
            {
                tsrs_api::Response::Json(value) => Ok(value),
                tsrs_api::Response::Binary(_) => {
                    Err(format!("Unexpected binary response for {method}"))
                }
            }
        })?;
        return Ok(tsrs_api::Response::Json(json));
    }
    if state.attached && method == "updateSnapshot" {
        let base_id = serde_json::from_str::<serde_json::Value>(params)
            .ok()
            .and_then(|value| value["snapshot"].as_u64());
        let response = crate::type_api::dispatch_in_process(session, method, params.as_bytes())
            .map_err(|error| error.to_string())?;
        if let tsrs_api::Response::Json(ref value) = response
            && let Ok(parsed) = serde_json::from_str::<serde_json::Value>(value)
            && let Some(id) = parsed["snapshot"].as_u64()
            && Some(id) != base_id
        {
            state.owned_snapshots.borrow_mut().insert(id);
        }
        return Ok(response);
    }
    if state.attached && method == "release" {
        let released: serde_json::Value =
            serde_json::from_str(params).map_err(|error| error.to_string())?;
        let Some(id) = released["snapshot"].as_u64() else {
            return Err("Unknown shared snapshot release".to_owned());
        };
        if state.owned_snapshots.borrow_mut().remove(&id) {
            return crate::type_api::dispatch_in_process(session, method, params.as_bytes())
                .map_err(|error| error.to_string());
        }
        let known = state
            .shared
            .snapshot_ids
            .read()
            .map_err(|_| "Shared snapshot registry poisoned".to_owned())?
            .contains_key(&id);
        if !known {
            return Err("Unknown shared snapshot release".to_owned());
        }
        // Individual worker SDK views release their JS objects here; once every
        // thread finishes the project's files, `releaseSharedSnapshot` releases
        // the underlying Rust snapshot.
        return Ok(tsrs_api::Response::Json(String::new()));
    }
    crate::type_api::dispatch_in_process(session, method, params.as_bytes())
        .map_err(|error| error.to_string())
}

/// Releases a shared `createSnapshot` entry once no worker has files left in
/// its project. Idempotent across threads: the first caller removes the cache
/// entry and dispatches `release` to `tsrs`; later callers no-op cleanly.
unsafe extern "C" fn release_shared_snapshot(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let ([snapshot_arg], this) = arguments(env, info)?;
        let mut raw_id = 0.0;
        // SAFETY: Node writes into a live f64 slot; non-numbers return an error status.
        checked(unsafe { napi_get_value_double(env, snapshot_arg, &mut raw_id) })?;
        if !raw_id.is_finite() || raw_id < 0.0 || raw_id.fract() != 0.0 {
            return Err("Invalid shared snapshot id".to_owned());
        }
        let id = raw_id as u64;
        let pointer = session_pointer(env, this)?;
        // SAFETY: Node roots the receiver for the entire callback.
        let state = unsafe { &*pointer };
        if !state.shared.open.load(Ordering::Acquire) {
            return undefined(env);
        }
        let Some(session) = state.session.borrow().clone() else {
            return undefined(env);
        };
        let key_to_remove = {
            let mut ids = state
                .shared
                .snapshot_ids
                .write()
                .map_err(|_| "Shared snapshot registry poisoned".to_owned())?;
            match ids.get_mut(&id) {
                Some(meta) if !meta.released => {
                    meta.released = true;
                    Some(meta.key.clone())
                }
                _ => None,
            }
        };
        if let Some(key) = key_to_remove {
            state.shared.snapshots.remove(&key);
            let payload = format!("{{\"snapshot\":{id}}}");
            let start = Instant::now();
            let result = tsrs_api::with_lintrs_checker_lane(state.lane, || {
                crate::type_api::dispatch_in_process(&session, "release", payload.as_bytes())
                    .map_err(|error| error.to_string())
            });
            let elapsed = start.elapsed().as_secs_f64() * 1000.0;
            state.requests.set(state.requests.get() + 1);
            state.processing_ms.set(state.processing_ms.get() + elapsed);
            publish_compute(env, state, elapsed);
            result?;
        }
        undefined(env)
    })
}

unsafe extern "C" fn request(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let entered = Instant::now();
        let ([method, params], this) = arguments(env, info)?;
        let method = string(env, method)?;
        let params = string(env, params)?;
        let pointer = session_pointer(env, this)?;
        // SAFETY: Node roots the receiver for the entire callback and no JS callbacks run below.
        let state = unsafe { &*pointer };
        let session = state
            .session
            .borrow()
            .clone()
            .ok_or("The in-process session is closed")?;
        let start = Instant::now();
        let response = tsrs_api::with_lintrs_checker_lane(state.lane, || {
            shared_request(state, &session, &method, &params)
        });
        let elapsed = start.elapsed().as_secs_f64() * 1000.0;
        state.requests.set(state.requests.get() + 1);
        state.processing_ms.set(state.processing_ms.get() + elapsed);
        publish_compute(env, state, elapsed);
        let value = match response.map_err(|error| error.to_string())? {
            tsrs_api::Response::Json(value) => js_string(env, &value)?,
            tsrs_api::Response::Binary(value) => {
                let mut result = ptr::null_mut();
                // SAFETY: Node copies the live Rust byte vector into a managed Buffer.
                checked(unsafe {
                    napi_create_buffer_copy(
                        env,
                        value.len(),
                        value.as_ptr().cast(),
                        ptr::null_mut(),
                        &mut result,
                    )
                })?;
                result
            }
        };
        publish_native(env, state, entered);
        Ok(value)
    })
}

unsafe extern "C" fn close(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let (_, this) = arguments::<0>(env, info)?;
        let pointer = session_pointer(env, this)?;
        // SAFETY: Node roots the receiver for the entire callback.
        unsafe { &*pointer }.close();
        undefined(env)
    })
}

unsafe extern "C" fn timing(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let (_, this) = arguments::<0>(env, info)?;
        let pointer = session_pointer(env, this)?;
        // SAFETY: Node roots the receiver for the entire callback.
        let state = unsafe { &*pointer };
        let value = serde_json::json!({
            "shared": {
                "snapshotCount": state.shared.snapshots.ready_len()?,
                "ownerOpen": state.shared.open.load(Ordering::Acquire),
            },
            "checkerLane": state.lane,
            "enabled": true,
            "totals": {
                "requestCount": state.requests.get(),
                "totalProcessingTimeMs": state.processing_ms.get(),
                "typedArgumentsMs": state.arguments_ms.get(),
                "typedResultsMs": state.results_ms.get(),
            },
            "recentRequests": [],
        });
        js_string(env, &value.to_string())
    })
}

/// `hostCommand(mode, input)`: the binary's helper modes (`--finalize-host`,
/// `--inline-comments`, `--directive-rule-ids`, `--parse-graphql`) in process, same input and output.
/// The host otherwise spawns the binary for them, and on Linux that fork can
/// fail with ENOMEM once oxlint has allocated its multi-GiB raw-transfer
/// buffers: the default heuristic overcommit refuses to duplicate a writable
/// mapping larger than RAM + swap.
unsafe extern "C" fn host_command(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let ([mode, input], _) = arguments(env, info)?;
        let mode = string(env, mode)?;
        let input = string(env, input)?;
        let output = match mode.as_str() {
            "finalize-host" => crate::host::finalize_json(&input),
            "inline-comments" => crate::host::inline_comments_json(&input),
            "directive-rule-ids" => crate::host::directive_rule_ids_json(&input),
            "jsx-child-lines" => crate::host::jsx_child_lines_json(&input),
            "parse-graphql" => crate::languages::graphql::bridge::parse_json(&input),
            _ => return Err(format!("Unknown host command: {mode}")),
        }
        .map_err(|error| format!("{error:#}"))?;
        js_string(env, &output)
    })
}

/// `parseCli(argvJson)`: the binary's clap parse of a JSON string array, as
/// `crate::cli::parse_json` describes, so the npm launcher can lint in-process
/// with the binary's exact argument semantics.
unsafe extern "C" fn parse_cli(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let ([argv], _) = arguments(env, info)?;
        let argv: Vec<String> = serde_json::from_str(&string(env, argv)?)
            .map_err(|error| format!("Invalid argv JSON: {error}"))?;
        js_string(env, &crate::cli::parse_json(&argv))
    })
}

struct NativeFinalizer {
    finalizer: RefCell<Option<Arc<crate::host::StreamingFinalizer>>>,
    attached: bool,
}

impl NativeFinalizer {
    fn close(&self) {
        if let Some(finalizer) = self.finalizer.borrow_mut().take()
            && !self.attached
        {
            finalizer.close();
        }
    }

    fn active(&self) -> Result<Arc<crate::host::StreamingFinalizer>, String> {
        self.finalizer
            .borrow()
            .clone()
            .ok_or_else(|| "The streaming finalizer is closed".to_owned())
    }
}

impl Drop for NativeFinalizer {
    fn drop(&mut self) {
        self.close();
    }
}

fn finalizer_pointer(env: Env, value: Value) -> Result<*const NativeFinalizer, String> {
    let mut matches = false;
    // SAFETY: The tag is a static ABI-compatible 128-bit value.
    checked(unsafe { napi_check_object_type_tag(env, value, &FINALIZER_TAG, &mut matches) })?;
    if !matches {
        return Err("Invalid streaming finalizer receiver".to_owned());
    }
    let mut data = ptr::null_mut();
    // SAFETY: The verified tag is only assigned to objects wrapped with NativeFinalizer below.
    checked(unsafe { napi_unwrap(env, value, &mut data) })?;
    if data.is_null() {
        return Err("The streaming finalizer has been finalized".to_owned());
    }
    Ok(data.cast())
}

unsafe extern "C" fn drop_finalizer(_env: Env, data: *mut c_void, _hint: *mut c_void) {
    let _ = std::panic::catch_unwind(|| {
        if !data.is_null() {
            // SAFETY: napi_wrap transfers this unique Box to the finalizer exactly once.
            drop(unsafe { Box::from_raw(data.cast::<NativeFinalizer>()) });
        }
    });
}

fn wrap_finalizer(
    env: Env,
    finalizer: Arc<crate::host::StreamingFinalizer>,
    attached: bool,
) -> Result<Value, String> {
    let state = Box::into_raw(Box::new(NativeFinalizer {
        finalizer: RefCell::new(Some(finalizer)),
        attached,
    }));
    let mut object = ptr::null_mut();
    // SAFETY: Output points at a live stack slot.
    if let Err(error) = checked(unsafe { napi_create_object(env, &mut object) }) {
        // SAFETY: Object creation failed before napi_wrap took ownership.
        drop(unsafe { Box::from_raw(state) });
        return Err(error);
    }
    // SAFETY: Object belongs to this environment and receives unique ownership of state.
    if let Err(error) = checked(unsafe {
        napi_wrap(
            env,
            object,
            state.cast(),
            Some(drop_finalizer),
            ptr::null_mut(),
            ptr::null_mut(),
        )
    }) {
        // SAFETY: napi_wrap failed, so ownership was not transferred.
        drop(unsafe { Box::from_raw(state) });
        return Err(error);
    }
    // SAFETY: Tagging this freshly wrapped object lets methods verify the receiver type.
    checked(unsafe { napi_type_tag_object(env, object, &FINALIZER_TAG) })?;
    method(env, object, c"push", finalizer_push)?;
    method(env, object, c"pushBatch", finalizer_push_batch)?;
    method(env, object, c"pushCleanBatch", finalizer_push_clean_batch)?;
    method(env, object, c"dropsClean", finalizer_drops_clean)?;
    method(env, object, c"share", finalizer_share)?;
    method(env, object, c"finishJson", finalizer_finish_json)?;
    method(env, object, c"finishToOutput", finalizer_finish_to_output)?;
    method(env, object, c"close", finalizer_close)?;
    Ok(object)
}

/// `createFinalizer(knownRulesJson, keepSource, dropClean?)` starts a background
/// finalizer thread that processes `HostFile` JSON payloads as files finish linting.
unsafe extern "C" fn create_finalizer(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let mut argc = 3;
        let mut argv = [ptr::null_mut(); 3];
        let mut this = ptr::null_mut();
        // SAFETY: Outputs point at live stack allocations sized for up to 3 arguments.
        checked(unsafe {
            napi_get_cb_info(
                env,
                info,
                &mut argc,
                argv.as_mut_ptr(),
                &mut this,
                ptr::null_mut(),
            )
        })?;
        if argc != 2 && argc != 3 {
            return Err(format!("Expected 2 or 3 arguments, received {argc}"));
        }
        let known_rules_json = string(env, argv[0])?;
        let known_rules: std::collections::HashSet<String> =
            serde_json::from_str(&known_rules_json)
                .map_err(|error| format!("Invalid knownRules JSON: {error}"))?;
        let mut keep_source = true;
        // SAFETY: Node writes into a live bool slot; non-booleans return an error status.
        checked(unsafe { napi_get_value_bool(env, argv[1], &mut keep_source) })?;
        let mut drop_clean = false;
        if argc == 3 {
            // SAFETY: Node writes into a live bool slot; non-booleans return an error status.
            checked(unsafe { napi_get_value_bool(env, argv[2], &mut drop_clean) })?;
        }

        let finalizer = Arc::new(crate::host::StreamingFinalizer::with_options(
            known_rules,
            keep_source,
            drop_clean,
        ));
        wrap_finalizer(env, finalizer, false)
    })
}

unsafe extern "C" fn finalizer_share(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let (_, this) = arguments::<0>(env, info)?;
        let pointer = finalizer_pointer(env, this)?;
        // SAFETY: Node roots the receiver for the entire callback.
        let state = unsafe { &*pointer };
        if state.attached {
            return Err("Only an owning streaming finalizer can be shared".to_owned());
        }
        let finalizer = state.active()?;
        let token = NEXT_SHARED_FINALIZER
            .fetch_add(1, Ordering::Relaxed)
            .to_string();
        let mut registry = SHARED_FINALIZERS
            .lock()
            .map_err(|_| "Shared finalizer registry poisoned")?;
        let finalizers = registry.get_or_insert_with(HashMap::new);
        finalizers.retain(|_, entry| entry.strong_count() > 0);
        finalizers.insert(token.clone(), Arc::downgrade(&finalizer));
        js_string(env, &token)
    })
}

unsafe extern "C" fn attach_finalizer(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let ([token], _) = arguments(env, info)?;
        let token = string(env, token)?;
        let finalizer = SHARED_FINALIZERS
            .lock()
            .map_err(|_| "Shared finalizer registry poisoned")?
            .as_ref()
            .and_then(|finalizers| finalizers.get(&token))
            .and_then(Weak::upgrade)
            .ok_or("Unknown or expired shared streaming finalizer")?;
        wrap_finalizer(env, finalizer, true)
    })
}

unsafe extern "C" fn finalizer_push(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let ([file_json], this) = arguments(env, info)?;
        let pointer = finalizer_pointer(env, this)?;
        let file_json = string(env, file_json)?;
        // SAFETY: Node roots the receiver for the entire callback.
        let finalizer = unsafe { &*pointer }.active()?;
        finalizer
            .push_json(file_json)
            .map_err(|error| format!("lintrs: {error:#}"))?;
        undefined(env)
    })
}

unsafe extern "C" fn finalizer_push_batch(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let ([files_json], this) = arguments(env, info)?;
        let pointer = finalizer_pointer(env, this)?;
        let files_json = string(env, files_json)?;
        // SAFETY: Node roots the receiver for the entire callback.
        let finalizer = unsafe { &*pointer }.active()?;
        finalizer
            .push_batch_json(files_json)
            .map_err(|error| format!("lintrs: {error:#}"))?;
        undefined(env)
    })
}

unsafe extern "C" fn finalizer_push_clean_batch(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let ([paths_arg], this) = arguments(env, info)?;
        let pointer = finalizer_pointer(env, this)?;
        // SAFETY: Node roots the receiver for the entire callback.
        let finalizer = unsafe { &*pointer }.active()?;
        if finalizer.drops_clean() {
            return undefined(env);
        }
        let mut is_array = false;
        // SAFETY: `is_array` is a live stack slot.
        checked(unsafe { napi_is_array(env, paths_arg, &mut is_array) })?;
        if is_array {
            let mut len = 0u32;
            // SAFETY: `len` is a live stack slot.
            checked(unsafe { napi_get_array_length(env, paths_arg, &mut len) })?;
            let mut paths = Vec::with_capacity(len as usize);
            for i in 0..len {
                let mut elem = ptr::null_mut();
                // SAFETY: `elem` is a live stack slot and `i < len`.
                checked(unsafe { napi_get_element(env, paths_arg, i, &mut elem) })?;
                paths.push(string(env, elem)?);
            }
            finalizer
                .push_clean_paths(paths)
                .map_err(|error| format!("lintrs: {error:#}"))?;
        } else {
            let paths_json = string(env, paths_arg)?;
            finalizer
                .push_clean_batch_json(paths_json)
                .map_err(|error| format!("lintrs: {error:#}"))?;
        }
        undefined(env)
    })
}

unsafe extern "C" fn finalizer_drops_clean(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let (_, this) = arguments::<0>(env, info)?;
        let pointer = finalizer_pointer(env, this)?;
        // SAFETY: Node roots the receiver for the entire callback.
        let finalizer = unsafe { &*pointer }.active()?;
        let mut result = ptr::null_mut();
        // SAFETY: Node writes a boolean handle into a live output slot.
        checked(unsafe { napi_get_boolean(env, finalizer.drops_clean(), &mut result) })?;
        Ok(result)
    })
}

unsafe extern "C" fn finalizer_finish_json(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let (_, this) = arguments::<0>(env, info)?;
        let pointer = finalizer_pointer(env, this)?;
        // SAFETY: Node roots the receiver for the entire callback.
        let state = unsafe { &*pointer };
        if state.attached {
            return Err("Only an owning streaming finalizer can finish".to_owned());
        }
        let finalizer = state.active()?;
        let json = finalizer
            .finish_json()
            .map_err(|error| format!("lintrs: {error:#}"))?;
        js_string(env, &json)
    })
}

unsafe extern "C" fn finalizer_finish_to_output(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let ([format_arg, quiet_arg, files_report_arg, output_file_arg], this) =
            arguments(env, info)?;
        let pointer = finalizer_pointer(env, this)?;
        let format = string(env, format_arg)?;
        let mut quiet = false;
        // SAFETY: Node writes into a live bool slot; non-booleans return an error status.
        checked(unsafe { napi_get_value_bool(env, quiet_arg, &mut quiet) })?;
        let mut report_kind = 0;
        // SAFETY: Output points at a live stack slot.
        checked(unsafe { clock_typeof(env, files_report_arg, &mut report_kind) })?;
        let files_report = match report_kind {
            0 | 1 => None, // napi_undefined | napi_null
            4 => Some(std::path::PathBuf::from(string(env, files_report_arg)?)), // napi_string
            _ => return Err("Expected filesReport to be a string, null, or undefined".to_owned()),
        };
        let mut output_kind = 0;
        // SAFETY: Output points at a live stack slot.
        checked(unsafe { clock_typeof(env, output_file_arg, &mut output_kind) })?;
        let output_file = match output_kind {
            0 | 1 => None, // napi_undefined | napi_null
            4 => Some(std::path::PathBuf::from(string(env, output_file_arg)?)), // napi_string
            _ => return Err("Expected outputFile to be a string, null, or undefined".to_owned()),
        };
        // SAFETY: Node roots the receiver for the entire callback.
        let state = unsafe { &*pointer };
        if state.attached {
            return Err("Only an owning streaming finalizer can finish".to_owned());
        }
        let finalizer = state.active()?;
        let has_errors = finalizer
            .finish_to_output(
                &format,
                quiet,
                files_report.as_deref(),
                output_file.as_deref(),
            )
            .map_err(|error| format!("lintrs: {error:#}"))?;
        let mut result = ptr::null_mut();
        // SAFETY: Node writes a boolean handle into a live output slot.
        checked(unsafe { napi_get_boolean(env, has_errors, &mut result) })?;
        Ok(result)
    })
}

unsafe extern "C" fn finalizer_close(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let (_, this) = arguments::<0>(env, info)?;
        let pointer = finalizer_pointer(env, this)?;
        // SAFETY: Node roots the receiver for the entire callback.
        unsafe { &*pointer }.close();
        undefined(env)
    })
}

unsafe extern "C" fn native_abi(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let (_, _this) = arguments::<0>(env, info)?;
        js_string(env, crate::native::ABI_FINGERPRINT)
    })
}

/// The process's physical memory footprint in bytes where the platform
/// reports one (macOS: what Activity Monitor shows, which, unlike resident
/// memory, includes pages the system compressed or swapped out), else
/// `undefined`, and callers use resident memory. `--concurrency auto` keeps
/// the process under a memory budget with it.
unsafe extern "C" fn memory_footprint(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let (_, _this) = arguments::<0>(env, info)?;
        let Some(bytes) = phys_footprint() else {
            return undefined(env);
        };
        let mut result = ptr::null_mut();
        // SAFETY: Node writes the number to a live output slot.
        checked(unsafe { napi_create_double(env, bytes as f64, &mut result) })?;
        Ok(result)
    })
}

#[cfg(target_os = "macos")]
fn phys_footprint() -> Option<u64> {
    unsafe extern "C" {
        // libproc (libSystem): `int proc_pid_rusage(int pid, int flavor, rusage_info_t *buffer)`.
        fn proc_pid_rusage(pid: i32, flavor: i32, buffer: *mut u64) -> i32;
    }
    const RUSAGE_INFO_V0: i32 = 0;
    // `struct rusage_info_v0` (sys/resource.h): a 16-byte UUID, then ten
    // `uint64_t` fields, of which `ri_phys_footprint` is the eighth.
    const PHYS_FOOTPRINT: usize = 2 + 7;
    let mut info = [0u64; 12];
    let pid = i32::try_from(std::process::id()).ok()?;
    // SAFETY: `info` is a live, writable, 8-byte-aligned buffer the size of `rusage_info_v0`.
    let status = unsafe { proc_pid_rusage(pid, RUSAGE_INFO_V0, info.as_mut_ptr()) };
    (status == 0).then_some(info[PHYS_FOOTPRINT])
}

#[cfg(not(target_os = "macos"))]
fn phys_footprint() -> Option<u64> {
    None
}

unsafe extern "C" fn reset_timing(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let (_, this) = arguments::<0>(env, info)?;
        let pointer = session_pointer(env, this)?;
        // SAFETY: Node roots the receiver for the entire callback.
        let state = unsafe { &*pointer };
        state.requests.set(0);
        state.processing_ms.set(0.0);
        state.arguments_ms.set(0.0);
        state.results_ms.set(0.0);
        undefined(env)
    })
}

/// napi module entry point exported by the `.node` wrapper crate; `env` and
/// `exports` are the raw napi handles Node passes at registration time.
/// # Safety
/// Called only by Node's module loader with valid napi handles.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lintrs_napi_register_module_v1(env: Env, exports: Value) -> Value {
    #[cfg(feature = "typed-native")]
    crate::native::install_runner();
    boundary(env, || {
        method(env, exports, c"createSession", create_session)?;
        method(env, exports, c"attachSession", attach_session)?;
        method(env, exports, c"nativeAbi", native_abi)?;
        method(env, exports, c"memoryFootprint", memory_footprint)?;
        method(env, exports, c"hostCommand", host_command)?;
        method(env, exports, c"parseCli", parse_cli)?;
        method(env, exports, c"createFinalizer", create_finalizer)?;
        method(env, exports, c"attachFinalizer", attach_finalizer)?;
        method(env, exports, c"rawParse", raw_parse::start)?;
        method(env, exports, c"rawParseStream", raw_parse::start_stream)?;
        method(env, exports, c"rawTransferLayout", raw_parse::layout_json)?;
        method(env, exports, c"createRegexSet", glob_set::create)?;
        method(env, exports, c"scopePrune", glob_set::scope_prune)?;
        method(
            env,
            exports,
            c"orderFilesBySize",
            glob_set::order_files_by_size,
        )?;
        Ok(exports)
    })
}

/// Node-API 10 (Node >= 22.14, so every supported Node): among other things,
/// references to strings, which the typed property-key cache relies on.
#[unsafe(no_mangle)]
pub extern "C" fn node_api_module_get_api_version_v1() -> i32 {
    10
}
