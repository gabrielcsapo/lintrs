//! Node-API wrapper around [`crate::glob_set::GlobRegexSet`].

use std::ffi::c_void;
use std::ptr;
use std::sync::Arc;

use super::{CallbackInfo, Env, TypeTag, Value, arguments, boundary, checked, method, string};
use crate::glob_set::GlobRegexSet;

unsafe extern "C" {
    fn napi_get_value_uint32(env: Env, value: Value, result: *mut u32) -> i32;
}

const REGEX_SET_TAG: TypeTag = TypeTag {
    lower: 0x6c69_6e74_7273_2d67,
    upper: 0x6c6f_622d_7267_7873,
};

unsafe extern "C" fn finalize(_env: Env, data: *mut c_void, _hint: *mut c_void) {
    let _ = std::panic::catch_unwind(|| {
        if !data.is_null() {
            // SAFETY: `napi_wrap` hands this unique `Box<Arc<GlobRegexSet>>` once.
            drop(unsafe { Box::from_raw(data.cast::<Arc<GlobRegexSet>>()) });
        }
    });
}

fn unwrap_set(env: Env, this: Value) -> Result<Arc<GlobRegexSet>, String> {
    let mut matches = false;
    // SAFETY: `REGEX_SET_TAG` is a static 128-bit tag.
    checked(unsafe { super::napi_check_object_type_tag(env, this, &REGEX_SET_TAG, &mut matches) })?;
    if !matches {
        return Err("Invalid GlobRegexSet receiver".to_owned());
    }
    let mut data = ptr::null_mut();
    // SAFETY: only `Arc<GlobRegexSet>` pointers carry `REGEX_SET_TAG`.
    checked(unsafe { super::napi_unwrap(env, this, &mut data) })?;
    if data.is_null() {
        return Err("GlobRegexSet has been finalized".to_owned());
    }
    // SAFETY: `data` is live for the duration of the callback because Node roots `this`.
    Ok(Arc::clone(unsafe { &*data.cast::<Arc<GlobRegexSet>>() }))
}

/// `createRegexSet(joinedPatternsJsonOrNul, count)`:
/// Accepts `(count: number, joinedPatterns: string)` where `joinedPatterns` is
/// `count` NUL-separated regex source strings. Returns an object with
/// `matchJoined(pathCount, joinedPaths)` returning a `Buffer` of `u32` CSR words.
pub(super) unsafe extern "C" fn create(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let ([count_arg, joined_arg], _) = arguments(env, info)?;
        let mut count_u32 = 0u32;
        // SAFETY: `count_u32` is a live stack slot.
        checked(unsafe { napi_get_value_uint32(env, count_arg, &mut count_u32) })?;
        let count = count_u32 as usize;
        let joined = string(env, joined_arg)?;
        let patterns: Vec<String> = if count == 0 {
            Vec::new()
        } else {
            let parts: Vec<String> = joined.split('\0').map(str::to_owned).collect();
            if parts.len() != count {
                return Err(format!(
                    "Expected {count} NUL-delimited regex patterns, got {}",
                    parts.len()
                ));
            }
            parts
        };

        let set = GlobRegexSet::shared(patterns)?;

        let mut object = ptr::null_mut();
        // SAFETY: Node writes the new object handle into `object`.
        checked(unsafe { super::napi_create_object(env, &mut object) })?;
        method(env, object, c"matchJoined", match_joined)?;
        // SAFETY: tagging precedes wrapping before `object` escapes.
        checked(unsafe { super::napi_type_tag_object(env, object, &REGEX_SET_TAG) })?;

        let raw = Box::into_raw(Box::new(set));
        // SAFETY: `napi_wrap` takes ownership of `raw` on status 0.
        let status = unsafe {
            super::napi_wrap(
                env,
                object,
                raw.cast(),
                Some(finalize),
                ptr::null_mut(),
                ptr::null_mut(),
            )
        };
        if status != 0 {
            // SAFETY: failed `napi_wrap` leaves ownership with caller.
            drop(unsafe { Box::from_raw(raw) });
            checked(status)?;
        }
        Ok(object)
    })
}

/// `regexSet.matchJoined(count, joinedPaths)` -> `Buffer` containing native-endian `u32` CSR words.
unsafe extern "C" fn match_joined(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let ([count_arg, joined_arg], this) = arguments(env, info)?;
        let mut count_u32 = 0u32;
        // SAFETY: `count_u32` is a live stack slot.
        checked(unsafe { napi_get_value_uint32(env, count_arg, &mut count_u32) })?;
        let joined = string(env, joined_arg)?;
        let set = unwrap_set(env, this)?;
        let csr = set.match_joined(count_u32 as usize, &joined)?;
        let byte_len = csr
            .len()
            .checked_mul(std::mem::size_of::<u32>())
            .ok_or_else(|| "CSR byte length overflow".to_owned())?;
        let mut buffer = ptr::null_mut();
        // SAFETY: `csr.as_ptr()` is valid for `byte_len` bytes during the copy.
        checked(unsafe {
            super::napi_create_buffer_copy(
                env,
                byte_len,
                csr.as_ptr().cast(),
                ptr::null_mut(),
                &mut buffer,
            )
        })?;
        Ok(buffer)
    })
}

/// `scopePrune(pathCount, joinedPaths, baseCount, joinedBases, queryCount, joinedQueries)`
/// -> `Buffer` of `baseCount + queryCount` `u8` flags (`0` or `1`).
pub(super) unsafe extern "C" fn scope_prune(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let (
            [
                path_count_arg,
                joined_paths_arg,
                base_count_arg,
                joined_bases_arg,
                query_count_arg,
                joined_queries_arg,
            ],
            _,
        ) = arguments(env, info)?;
        let (mut path_count, mut base_count, mut query_count) = (0u32, 0u32, 0u32);
        // SAFETY: All three output slots live on the stack.
        checked(unsafe { napi_get_value_uint32(env, path_count_arg, &mut path_count) })?;
        checked(unsafe { napi_get_value_uint32(env, base_count_arg, &mut base_count) })?;
        checked(unsafe { napi_get_value_uint32(env, query_count_arg, &mut query_count) })?;
        let joined_paths = string(env, joined_paths_arg)?;
        let joined_bases = string(env, joined_bases_arg)?;
        let joined_queries = string(env, joined_queries_arg)?;

        let flags = crate::glob_set::scope_prune(
            path_count as usize,
            &joined_paths,
            base_count as usize,
            &joined_bases,
            query_count as usize,
            &joined_queries,
        )?;
        let mut buffer = ptr::null_mut();
        // SAFETY: `flags.as_ptr()` is valid for `flags.len()` bytes during the copy.
        checked(unsafe {
            super::napi_create_buffer_copy(
                env,
                flags.len(),
                flags.as_ptr().cast(),
                ptr::null_mut(),
                &mut buffer,
            )
        })?;
        Ok(buffer)
    })
}

/// `orderFilesBySize(count, joinedPaths, projectIdsInt32ArrayOrUndefined)`
/// -> `Buffer` of `2 * count` `i32` words (`[order..., sizes...]`).
pub(super) unsafe extern "C" fn order_files_by_size(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let mut argc = 3;
        let mut argv = [ptr::null_mut(); 3];
        // SAFETY: `argv` holds 3 stack slots.
        checked(unsafe {
            super::napi_get_cb_info(
                env,
                info,
                &mut argc,
                argv.as_mut_ptr(),
                ptr::null_mut(),
                ptr::null_mut(),
            )
        })?;
        if argc < 2 {
            return Err("orderFilesBySize requires at least 2 arguments".to_owned());
        }
        let mut count_u32 = 0u32;
        // SAFETY: `count_u32` is a live stack slot.
        checked(unsafe { napi_get_value_uint32(env, argv[0], &mut count_u32) })?;
        let count = count_u32 as usize;
        let joined_paths = string(env, argv[1])?;

        let mut project_ids_vec: Option<Vec<i32>> = None;
        if argc >= 3 && !argv[2].is_null() {
            let mut val_type = 0i32;
            // SAFETY: `val_type` is a live stack slot; 0 is `napi_undefined`, 1 is `napi_null`.
            checked(unsafe { super::clock_typeof(env, argv[2], &mut val_type) })?;
            if val_type != 0 && val_type != 1 {
                let (mut kind, mut length, mut data, mut ab, mut offset) =
                    (0i32, 0usize, ptr::null_mut(), ptr::null_mut(), 0usize);
                // SAFETY: All outputs are live stack slots; `napi_int32_array` is 5.
                const NAPI_INT32_ARRAY: i32 = 5;
                checked(unsafe {
                    super::clock_typedarray_info(
                        env,
                        argv[2],
                        &mut kind,
                        &mut length,
                        &mut data,
                        &mut ab,
                        &mut offset,
                    )
                })?;
                if kind != NAPI_INT32_ARRAY {
                    return Err("projectIds must be an Int32Array".to_owned());
                }
                let mut detached = true;
                // SAFETY: `ab` is the ArrayBuffer returned by `napi_get_typedarray_info`.
                checked(unsafe { super::clock_is_detached(env, ab, &mut detached) })?;
                if detached {
                    return Err("projectIds ArrayBuffer is detached".to_owned());
                }
                let slice = if length == 0 {
                    &[][..]
                } else {
                    // SAFETY: Verified non-detached Int32Array of `length` i32 elements.
                    unsafe { std::slice::from_raw_parts(data.cast::<i32>(), length) }
                };
                project_ids_vec = Some(slice.to_vec());
            }
        }

        let words =
            crate::glob_set::order_files_by_size(count, &joined_paths, project_ids_vec.as_deref())?;
        let byte_len = words
            .len()
            .checked_mul(std::mem::size_of::<i32>())
            .ok_or_else(|| "Ordered file buffer byte length overflow".to_owned())?;
        let mut buffer = ptr::null_mut();
        // SAFETY: `words.as_ptr()` is valid for `byte_len` bytes during the copy.
        checked(unsafe {
            super::napi_create_buffer_copy(
                env,
                byte_len,
                words.as_ptr().cast(),
                ptr::null_mut(),
                &mut buffer,
            )
        })?;
        Ok(buffer)
    })
}
