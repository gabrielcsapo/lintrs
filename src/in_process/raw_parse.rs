//! Node-API side of the parse driver for the vendored oxlint JS plugin
//! runtime (`crate::raw_transfer`): `rawParse` and `rawTransferLayout`.

use std::ffi::c_void;
use std::ptr::{self, NonNull};
use std::sync::Arc;
use std::sync::atomic::Ordering;

use oxc_allocator::{Allocator, free_fixed_size_allocator};

use super::{
    CallbackInfo, Env, TypeTag, Value, arguments, boundary, checked, js_string, method, string,
    undefined,
};
use crate::raw_transfer::{
    BLOCK_ALIGN, BUFFER_SIZE, Driver, Failure, Job, OXC_VERSION, PARSER_BUFFERS, layout,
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
        });
        js_string(env, &value.to_string())
    })
}

unsafe extern "C" fn free_buffer(_env: Env, _data: *mut c_void, hint: *mut c_void) {
    if let Some(metadata) = NonNull::new(hint.cast()) {
        // SAFETY: `hint` is the metadata of the fixed-size allocator whose
        // memory this buffer covers (`buffer_for`), and JS just let go of it.
        unsafe { free_fixed_size_allocator(metadata) };
    }
}

/// The allocator's id and, the first time JS sees it, a `Uint8Array` over
/// its memory (the runtime caches buffers by id); `null` after that.
fn buffer_for(env: Env, allocator: &Allocator) -> Result<(u32, Value), String> {
    // SAFETY: every allocator here comes from a fixed-size pool.
    let metadata_ptr = unsafe { allocator.fixed_size_metadata_ptr() };
    // SAFETY: fixed-size allocators keep valid metadata at this pointer.
    let metadata = unsafe { metadata_ptr.as_ref() };
    let id = metadata.id;
    let mut buffer = ptr::null_mut();
    if metadata.is_double_owned.swap(true, Ordering::SeqCst) {
        // SAFETY: Node writes into a live output slot.
        checked(unsafe { napi_get_null(env, &mut buffer) })?;
        return Ok((id, buffer));
    }
    let pointer = metadata_ptr.cast::<u8>().as_ptr();
    // SAFETY: the block starts at the `BLOCK_ALIGN` boundary below its metadata.
    let block = unsafe { pointer.sub(pointer.addr() % BLOCK_ALIGN) };
    let mut arraybuffer = ptr::null_mut();
    // SAFETY: the block holds `BUFFER_SIZE` bytes from its start, and stays
    // allocated until both the pool and this buffer let go of it.
    let status = unsafe {
        napi_create_external_arraybuffer(
            env,
            block.cast(),
            BUFFER_SIZE,
            Some(free_buffer),
            metadata_ptr.as_ptr().cast(),
            &mut arraybuffer,
        )
    };
    if status != 0 {
        metadata.is_double_owned.store(false, Ordering::SeqCst);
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
        let driver = Driver::start(jobs)?;
        wrap_driver(env, driver, false)
    })
}

/// `rawParseStream()`: starts a reusable parser driver whose jobs are fed via
/// `push(filesJson)` until `end()` is called, reusing one parser thread and
/// fixed-size allocator pool across dynamically claimed batches.
pub(super) unsafe extern "C" fn start_stream(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let (_, _) = arguments::<0>(env, info)?;
        let driver = Driver::start_streaming()?;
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
                let shared = buffer_for(env, &guard);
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
                    "line": error.line,
                    "column": error.column,
                });
                result = js_string(env, &value.to_string())?;
            }
            Some(Err(Failure::Read(message))) => return Err(message),
        }
        Ok(result)
    })
}

/// `close()`: stops the parser threads and frees the allocators.
unsafe extern "C" fn close(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let (_, this) = arguments::<0>(env, info)?;
        driver(env, this)?.close();
        undefined(env)
    })
}
