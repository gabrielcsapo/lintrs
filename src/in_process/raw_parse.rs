//! Node-API side of the parse driver for the vendored oxlint JS plugin
//! runtime (`crate::raw_transfer`): `rawParse` and `rawTransferLayout`.

use std::cell::RefCell;
use std::ffi::c_void;
use std::ptr;
use std::sync::Arc;

use super::{
    CallbackInfo, Env, TypeTag, Value, arguments, boundary, checked, clock_typeof, js_string,
    method, napi_add_env_cleanup_hook, napi_create_reference, napi_delete_reference,
    napi_get_cb_info, napi_get_reference_value, napi_get_value_bool, string, undefined,
};
use crate::raw_transfer::{
    BUFFER_SIZE, Driver, Failure, Job, OXC_VERSION, PARSER_BUFFERS, RawAllocation, RawGuard,
    SharedRawPool, layout,
};

unsafe extern "C" {
    fn napi_create_external_arraybuffer(
        env: Env,
        data: *mut c_void,
        length: usize,
        finalize: Option<unsafe extern "C" fn(Env, *mut c_void, *mut c_void)>,
        hint: *mut c_void,
        result: *mut Value,
    ) -> i32;
    fn napi_create_typedarray(
        env: Env,
        kind: i32,
        length: usize,
        arraybuffer: Value,
        offset: usize,
        result: *mut Value,
    ) -> i32;
    fn napi_create_array_with_length(env: Env, length: usize, result: *mut Value) -> i32;
    fn napi_set_element(env: Env, object: Value, index: u32, value: Value) -> i32;
    fn napi_create_uint32(env: Env, value: u32, result: *mut Value) -> i32;
    fn napi_get_null(env: Env, result: *mut Value) -> i32;
}

const NAPI_UINT8_ARRAY: i32 = 1;

const PARSER_TAG: TypeTag = TypeTag {
    lower: 0x6c69_6e74_7273_2d72,
    upper: 0x6177_2d70_6172_7365,
};

struct EnvRawState {
    env: Env,
    pool: Arc<SharedRawPool>,
    /// Persistent `Uint8Array` references indexed by `slot.id` so repeated
    /// drivers on the same JS thread reuse both the 2 GiB arena and its V8
    /// `ArrayBuffer` without stranding external buffers for GC.
    typed_arrays: Vec<Option<Value>>,
}

thread_local! {
    static ENV_STATES: RefCell<Vec<EnvRawState>> = const { RefCell::new(Vec::new()) };
}

unsafe extern "C" fn cleanup_env_state(arg: *mut c_void) {
    let env: Env = arg;
    ENV_STATES.with(|states| {
        let mut states = states.borrow_mut();
        if let Some(pos) = states.iter().position(|state| state.env == env) {
            let state = states.swap_remove(pos);
            for reference in state.typed_arrays.into_iter().flatten() {
                unsafe {
                    let _ = napi_delete_reference(env, reference);
                }
            }
        }
    });
}

fn env_pool(env: Env) -> Result<Arc<SharedRawPool>, String> {
    ENV_STATES.with(|states| {
        let mut states = states.borrow_mut();
        if let Some(existing) = states.iter().find(|state| state.env == env) {
            return Ok(Arc::clone(&existing.pool));
        }
        let pool = Arc::new(SharedRawPool::new());
        checked(unsafe { napi_add_env_cleanup_hook(env, Some(cleanup_env_state), env) })?;
        states.push(EnvRawState {
            env,
            pool: Arc::clone(&pool),
            typed_arrays: Vec::new(),
        });
        Ok(pool)
    })
}

/// `rawTransferLayout()`: `{ oxc, constants }` as JSON: the oxc release and
/// the raw-transfer layout this build writes, under the names of the
/// runtime's constants. The host compares them with the vendored runtime.
pub(super) unsafe extern "C" fn layout_json(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let (_, _) = arguments::<0>(env, info)?;
        let constants: serde_json::Map<_, _> = layout()
            .into_iter()
            .map(|(name, value)| (name.to_owned(), value.into()))
            .collect();
        let value = serde_json::json!({
            "oxc": OXC_VERSION,
            "constants": constants,
            "parserBuffers": PARSER_BUFFERS,
            "sharedEnvPool": true,
        });
        js_string(env, &value.to_string())
    })
}

unsafe extern "C" fn free_buffer(_env: Env, _data: *mut c_void, hint: *mut c_void) {
    if !hint.is_null() {
        // SAFETY: `hint` was created via `Arc::into_raw` in `buffer_for`, and
        // V8 invokes the external `ArrayBuffer` finalizer once.
        drop(unsafe { Arc::from_raw(hint.cast::<RawAllocation>()) });
    }
}

/// The allocator's id and, the first time this `Driver` yields that slot to JS,
/// a `Uint8Array` over its memory (the runtime caches buffers by id); `null`
/// on subsequent files using the same slot within this `Driver`.
fn buffer_for(
    env: Env,
    current_driver: &Driver,
    guard: &RawGuard<'_>,
) -> Result<(u32, Value), String> {
    let id = guard.id();
    let mut buffer = ptr::null_mut();
    if current_driver.mark_slot_sent(id) {
        // SAFETY: Node writes into a live output slot.
        checked(unsafe { napi_get_null(env, &mut buffer) })?;
        return Ok((id, buffer));
    }

    let cached_ref = ENV_STATES.with(|states| {
        states
            .borrow()
            .iter()
            .find(|state| state.env == env)
            .and_then(|state| state.typed_arrays.get(id as usize).copied().flatten())
    });
    if let Some(reference) = cached_ref {
        checked(unsafe { napi_get_reference_value(env, reference, &mut buffer) })?;
        if !buffer.is_null() {
            return Ok((id, buffer));
        }
    }

    let hint = Arc::into_raw(Arc::clone(guard.allocation()))
        .cast_mut()
        .cast::<c_void>();
    let mut arraybuffer = ptr::null_mut();
    // SAFETY: `guard.block()` holds `BUFFER_SIZE` bytes and stays mapped until
    // both the Rust pool and this V8 `ArrayBuffer` drop their `Arc<RawAllocation>`.
    let status = unsafe {
        napi_create_external_arraybuffer(
            env,
            guard.block().cast(),
            BUFFER_SIZE,
            Some(free_buffer),
            hint,
            &mut arraybuffer,
        )
    };
    if status != 0 {
        drop(unsafe { Arc::from_raw(hint.cast::<RawAllocation>()) });
        checked(status)?;
    }
    // SAFETY: the array buffer belongs to this environment.
    checked(unsafe {
        napi_create_typedarray(
            env,
            NAPI_UINT8_ARRAY,
            BUFFER_SIZE,
            arraybuffer,
            0,
            &mut buffer,
        )
    })?;
    let mut reference = ptr::null_mut();
    if unsafe { napi_create_reference(env, buffer, 1, &mut reference) } == 0 && !reference.is_null()
    {
        ENV_STATES.with(|states| {
            let mut states = states.borrow_mut();
            if let Some(state) = states.iter_mut().find(|state| state.env == env) {
                let idx = id as usize;
                if state.typed_arrays.len() <= idx {
                    state.typed_arrays.resize(idx + 1, None);
                }
                if let Some(old) = state.typed_arrays[idx].replace(reference) {
                    unsafe {
                        let _ = napi_delete_reference(env, old);
                    }
                }
            } else {
                unsafe {
                    let _ = napi_delete_reference(env, reference);
                }
            }
        });
    }
    Ok((id, buffer))
}

fn driver(env: Env, this: Value) -> Result<Arc<Driver>, String> {
    let mut matches = false;
    // SAFETY: the tag is a static ABI-compatible 128-bit value.
    checked(unsafe { super::napi_check_object_type_tag(env, this, &PARSER_TAG, &mut matches) })?;
    if !matches {
        return Err("Invalid raw parser receiver".to_owned());
    }
    let mut data = ptr::null_mut();
    // SAFETY: the verified tag is only assigned to objects wrapped with an `Arc<Driver>` below.
    checked(unsafe { super::napi_unwrap(env, this, &mut data) })?;
    if data.is_null() {
        return Err("The raw parser has been finalized".to_owned());
    }
    // SAFETY: `data` is the `Box<Arc<Driver>>` `start` wrapped; Node roots the receiver.
    Ok(Arc::clone(unsafe { &*data.cast::<Arc<Driver>>() }))
}

unsafe extern "C" fn finalize(_env: Env, data: *mut c_void, _hint: *mut c_void) {
    let _ = std::panic::catch_unwind(|| {
        if !data.is_null() {
            // SAFETY: napi_wrap hands this unique Box to the finalizer once.
            let driver = unsafe { Box::from_raw(data.cast::<Arc<Driver>>()) };
            driver.close();
        }
    });
}

/// A tagged object with the parser methods, not yet wrapped.
fn parser_object(env: Env, streaming: bool) -> Result<Value, String> {
    let mut object = ptr::null_mut();
    // SAFETY: Node writes the new object handle to a live output slot.
    checked(unsafe { super::napi_create_object(env, &mut object) })?;
    method(env, object, c"next", next)?;
    method(env, object, c"close", close)?;
    if streaming {
        method(env, object, c"push", push)?;
        method(env, object, c"end", end)?;
    }
    // SAFETY: tagging precedes wrapping, and the object has not escaped to JavaScript.
    checked(unsafe { super::napi_type_tag_object(env, object, &PARSER_TAG) })?;
    Ok(object)
}

fn wrap_driver(env: Env, driver: Arc<Driver>, streaming: bool) -> Result<Value, String> {
    let object = match parser_object(env, streaming) {
        Ok(object) => object,
        Err(error) => {
            // Nothing will ever call `close`, so stop the parser threads here;
            // a streaming driver's threads would otherwise wait for input.
            driver.close();
            return Err(error);
        }
    };
    let data = Box::into_raw(Box::new(Arc::clone(&driver)));
    // SAFETY: on success ownership moves to `finalize`; on failure we take it back.
    let status = unsafe {
        super::napi_wrap(
            env,
            object,
            data.cast(),
            Some(finalize),
            ptr::null_mut(),
            ptr::null_mut(),
        )
    };
    if status != 0 {
        // SAFETY: a failed napi_wrap did not take ownership.
        drop(unsafe { Box::from_raw(data) });
        driver.close();
        checked(status)?;
    }
    Ok(object)
}

/// `rawParse(files)`: `files` a JSON array of `{ path, sourceType,
/// earlyErrors }`, in the order to parse them: `sourceType` is the file's
/// `languageOptions.sourceType` (or null), `earlyErrors` whether early
/// errors are parsing errors. Returns a parser with `next()` and `close()`;
/// parsing starts at once.
pub(super) unsafe extern "C" fn start(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let ([files], _) = arguments(env, info)?;
        let jobs: Vec<Job> =
            serde_json::from_str(&string(env, files)?).map_err(|error| error.to_string())?;
        let pool = env_pool(env)?;
        let driver = Driver::start_with_pool(jobs, Some(pool))?;
        wrap_driver(env, driver, false)
    })
}

/// `rawParseStream(singleBuffer?)`: starts a reusable parser driver whose jobs
/// are fed via `push(filesJson)` until `end()` is called, reusing one parser
/// thread and the environment's shared raw-transfer pool across batches. When
/// `singleBuffer` is `true` (synchronous autofix re-parsing), only 1 arena is
/// acquired instead of 2.
pub(super) unsafe extern "C" fn start_stream(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let mut values = [ptr::null_mut(); 1];
        let mut count = 1usize;
        let mut this = ptr::null_mut();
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
        if count > 1 {
            return Err(format!("Expected at most 1 argument, received {count}"));
        }
        let mut single_buffer = false;
        if count == 1 {
            let mut kind = 0;
            checked(unsafe { clock_typeof(env, values[0], &mut kind) })?;
            if kind != 0 {
                checked(unsafe { napi_get_value_bool(env, values[0], &mut single_buffer) })?;
            }
        }
        let pool = env_pool(env)?;
        let driver = Driver::start_streaming_with_pool(single_buffer, Some(pool))?;
        wrap_driver(env, driver, true)
    })
}

/// `push(files)`: appends another JSON array of `{ path, sourceType, earlyErrors }`
/// jobs to a streaming parser.
unsafe extern "C" fn push(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let ([files], this) = arguments(env, info)?;
        let jobs: Vec<Job> =
            serde_json::from_str(&string(env, files)?).map_err(|error| error.to_string())?;
        driver(env, this)?.push(jobs)?;
        undefined(env)
    })
}

/// `end()`: marks a streaming parser's input complete.
unsafe extern "C" fn end(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let (_, this) = arguments::<0>(env, info)?;
        driver(env, this)?.finish_input();
        undefined(env)
    })
}

/// `next()`: for the next file, in order, `[bufferId, buffer | null]`, or
/// its parsing error as a JSON string (`{ message, line, column }`); `null`
/// after the last file. Throws if the file could not be read.
unsafe extern "C" fn next(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let (_, this) = arguments::<0>(env, info)?;
        let driver = driver(env, this)?;
        let mut result = ptr::null_mut();
        match driver.next()? {
            None => {
                // SAFETY: Node writes into a live output slot.
                checked(unsafe { napi_get_null(env, &mut result) })?;
            }
            Some(Ok(guard)) => {
                let shared = buffer_for(env, &driver, &guard);
                driver.hold(guard);
                let (id, buffer) = shared?;
                let mut id_value = ptr::null_mut();
                // SAFETY: Node writes into live output slots; all values belong to this environment.
                unsafe {
                    checked(napi_create_array_with_length(env, 2, &mut result))?;
                    checked(napi_create_uint32(env, id, &mut id_value))?;
                    checked(napi_set_element(env, result, 0, id_value))?;
                    checked(napi_set_element(env, result, 1, buffer))?;
                }
            }
            Some(Err(Failure::Syntax(error))) => {
                let value = serde_json::json!({
                    "message": error.message,
                    "column": error.column,
                    "line": error.line,
                });
                result = js_string(env, &value.to_string())?;
            }
            Some(Err(Failure::Read(message))) => return Err(message),
        }
        Ok(result)
    })
}

/// `close()`: stops the parser threads and returns the allocators to the pool.
unsafe extern "C" fn close(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let (_, this) = arguments::<0>(env, info)?;
        driver(env, this)?.close();
        undefined(env)
    })
}
