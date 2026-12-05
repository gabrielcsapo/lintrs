use super::*;
use tsrs_core::collections::OrderedMap;
use tsrs_core::json::Value as Json;

unsafe extern "C" {
    fn napi_typeof(env: Env, value: Value, result: *mut i32) -> i32;
    fn napi_get_value_double(env: Env, value: Value, result: *mut f64) -> i32;
    fn napi_get_value_bool(env: Env, value: Value, result: *mut bool) -> i32;
    fn napi_get_value_string_utf16(
        env: Env,
        value: Value,
        data: *mut u16,
        size: usize,
        result: *mut usize,
    ) -> i32;
    fn napi_is_array(env: Env, value: Value, result: *mut bool) -> i32;
    fn napi_get_array_length(env: Env, value: Value, result: *mut u32) -> i32;
    fn napi_get_element(env: Env, value: Value, index: u32, result: *mut Value) -> i32;
    fn napi_get_property(env: Env, value: Value, key: Value, result: *mut Value) -> i32;
    fn napi_get_named_property(
        env: Env,
        value: Value,
        key: *const c_char,
        result: *mut Value,
    ) -> i32;
    fn napi_get_all_property_names(
        env: Env,
        value: Value,
        mode: i32,
        filter: i32,
        conversion: i32,
        result: *mut Value,
    ) -> i32;
    fn napi_get_prototype(env: Env, value: Value, result: *mut Value) -> i32;
    fn napi_get_global(env: Env, result: *mut Value) -> i32;
    fn napi_strict_equals(env: Env, left: Value, right: Value, result: *mut bool) -> i32;
    fn napi_get_null(env: Env, result: *mut Value) -> i32;
    fn napi_get_boolean(env: Env, value: bool, result: *mut Value) -> i32;
    fn napi_create_int32(env: Env, value: i32, result: *mut Value) -> i32;
    fn napi_create_uint32(env: Env, value: u32, result: *mut Value) -> i32;
    fn napi_create_double(env: Env, value: f64, result: *mut Value) -> i32;
    fn napi_create_array_with_length(env: Env, size: usize, result: *mut Value) -> i32;
    fn napi_set_element(env: Env, value: Value, index: u32, element: Value) -> i32;
    fn napi_set_property(env: Env, value: Value, key: Value, element: Value) -> i32;
    fn napi_is_typedarray(env: Env, value: Value, result: *mut bool) -> i32;
    fn napi_is_arraybuffer(env: Env, value: Value, result: *mut bool) -> i32;
    fn napi_is_detached_arraybuffer(env: Env, value: Value, result: *mut bool) -> i32;
    fn napi_get_typedarray_info(
        env: Env,
        value: Value,
        kind: *mut i32,
        length: *mut usize,
        data: *mut *mut c_void,
        buffer: *mut Value,
        offset: *mut usize,
    ) -> i32;
    // Node-API 10 (Node >= 22.9; lintrs requires Node 24): creates the
    // internalized string V8 uses for property names, so setting a property
    // with it skips V8's per-assignment string-table lookup.
    fn node_api_create_property_key_utf8(
        env: Env,
        data: *const c_char,
        length: usize,
        result: *mut Value,
    ) -> i32;
}

// All Node calls below run on the owning environment's thread. Inputs are converted before acquiring
// a checker, and outputs are converted after the lease is released, so getters cannot reenter it.
fn kind(env: Env, value: Value) -> Result<i32, String> {
    let mut result = 0;
    checked(unsafe { napi_typeof(env, value, &mut result) })?;
    Ok(result)
}

fn same(env: Env, left: Value, right: Value) -> Result<bool, String> {
    let mut result = false;
    checked(unsafe { napi_strict_equals(env, left, right, &mut result) })?;
    Ok(result)
}

fn number(env: Env, value: Value) -> Result<f64, String> {
    let mut result = 0.0;
    checked(unsafe { napi_get_value_double(env, value, &mut result) })?;
    if !result.is_finite() {
        return Err("Typed queries reject non-finite numbers".to_owned());
    }
    Ok(result)
}

fn unsigned(env: Env, value: Value, max: f64) -> Result<u64, String> {
    let result = number(env, value)?;
    if result < 0.0 || result > max || result.fract() != 0.0 {
        return Err("Expected an unsigned integer in range".to_owned());
    }
    Ok(result as u64)
}

pub(super) struct TypedCache {
    object_proto: Value,
    keys: HashMap<String, Value>,
}

impl Default for TypedCache {
    fn default() -> Self {
        Self {
            object_proto: ptr::null_mut(),
            keys: HashMap::new(),
        }
    }
}

impl TypedCache {
    fn object_proto(&mut self, env: Env) -> Result<Value, String> {
        if !self.object_proto.is_null() {
            let mut value = ptr::null_mut();
            // SAFETY: Reference belongs to this environment and is rooted by refcount 1.
            checked(unsafe { napi_get_reference_value(env, self.object_proto, &mut value) })?;
            return Ok(value);
        }
        let mut global = ptr::null_mut();
        checked(unsafe { napi_get_global(env, &mut global) })?;
        let proto = get(env, get(env, global, c"Object")?, c"prototype")?;
        let mut reference = ptr::null_mut();
        if unsafe { napi_create_reference(env, proto, 1, &mut reference) } == 0
            && !reference.is_null()
        {
            self.object_proto = reference;
        }
        Ok(proto)
    }

    fn key(&mut self, env: Env, name: &str) -> Result<Value, String> {
        if let Some(&reference) = self.keys.get(name) {
            let mut value = ptr::null_mut();
            // SAFETY: Reference belongs to this environment and is rooted by refcount 1.
            checked(unsafe { napi_get_reference_value(env, reference, &mut value) })?;
            return Ok(value);
        }
        let mut handle = ptr::null_mut();
        // SAFETY: Node copies exactly name.len() bytes before returning.
        checked(unsafe {
            node_api_create_property_key_utf8(env, name.as_ptr().cast(), name.len(), &mut handle)
        })?;
        let mut reference = ptr::null_mut();
        // References to strings need Node-API 10, which the module declares;
        // without one the key is simply not cached.
        if unsafe { napi_create_reference(env, handle, 1, &mut reference) } == 0
            && !reference.is_null()
        {
            self.keys.insert(name.to_owned(), reference);
        }
        Ok(handle)
    }

    pub(super) fn clear(&mut self, env: Env) {
        let proto = std::mem::replace(&mut self.object_proto, ptr::null_mut());
        if !proto.is_null() {
            // SAFETY: Reference was created in this environment above.
            unsafe { napi_delete_reference(env, proto) };
        }
        for (_, reference) in self.keys.drain() {
            if !reference.is_null() {
                // SAFETY: Reference was created in this environment above.
                unsafe { napi_delete_reference(env, reference) };
            }
        }
    }
}

fn signed32(env: Env, value: Value) -> Result<i32, String> {
    let result = number(env, value)?;
    if result < f64::from(i32::MIN) || result > f64::from(i32::MAX) || result.fract() != 0.0 {
        return Err("Expected a 32-bit integer in range".to_owned());
    }
    Ok(result as i32)
}

fn extra_int(env: Env, value: Value) -> Result<i64, String> {
    let result = number(env, value)?;
    if result < f64::from(i32::MIN) || result > f64::from(u32::MAX) || result.fract() != 0.0 {
        return Err("Expected an integer in range".to_owned());
    }
    Ok(result as i64)
}

/// Whether `napi_get_value_string_utf8` read the whole string into a buffer of
/// `capacity` bytes. It reserves one byte for the terminator and writes only
/// whole UTF-8 characters, so a longer string can stop up to 3 bytes short of
/// the end; only a result at least 4 bytes short proves the string ended.
fn utf8_fits(written: usize, capacity: usize) -> bool {
    written + 4 < capacity
}

/// Whether UTF-8 from `napi_get_value_string_utf8` may hide an unpaired
/// surrogate, which it writes as U+FFFD. Such strings (and any real U+FFFD)
/// take `strict_string`, which rejects unpaired surrogates as the generic
/// `requestValue` path does.
fn maybe_replaced(bytes: &[u8]) -> bool {
    bytes.windows(3).any(|window| window == [0xEF, 0xBF, 0xBD])
}

fn fast_str<'a>(
    env: Env,
    value: Value,
    buf: &'a mut [u8; 256],
    overflow: &'a mut String,
) -> Result<&'a str, String> {
    let mut written = 0;
    checked(unsafe {
        napi_get_value_string_utf8(env, value, buf.as_mut_ptr().cast(), buf.len(), &mut written)
    })?;
    if utf8_fits(written, buf.len()) && !maybe_replaced(&buf[..written]) {
        return std::str::from_utf8(&buf[..written])
            .map_err(|_| "Invalid UTF-8 string argument".to_owned());
    }
    *overflow = strict_string(env, value)?;
    Ok(overflow.as_str())
}

fn strict_string(env: Env, value: Value) -> Result<String, String> {
    let mut short = [0u16; 256];
    let mut length = 0;
    checked(unsafe {
        napi_get_value_string_utf16(env, value, short.as_mut_ptr(), short.len(), &mut length)
    })?;
    if length < short.len() - 1 {
        let slice = &short[..length];
        if slice.iter().all(|&unit| unit < 128) {
            let mut bytes = Vec::with_capacity(length);
            bytes.extend(slice.iter().map(|&unit| unit as u8));
            // SAFETY: Every code unit is strictly < 128, so every byte is valid ASCII UTF-8.
            return Ok(unsafe { String::from_utf8_unchecked(bytes) });
        }
        return String::from_utf16(slice)
            .map_err(|_| "Typed queries reject unpaired UTF-16 surrogates".to_owned());
    }
    checked(unsafe { napi_get_value_string_utf16(env, value, ptr::null_mut(), 0, &mut length) })?;
    let mut units = vec![0u16; length + 1];
    checked(unsafe {
        napi_get_value_string_utf16(env, value, units.as_mut_ptr(), units.len(), &mut length)
    })?;
    units.truncate(length);
    String::from_utf16(&units)
        .map_err(|_| "Typed queries reject unpaired UTF-16 surrogates".to_owned())
}

fn get(env: Env, value: Value, key: &std::ffi::CStr) -> Result<Value, String> {
    let mut result = ptr::null_mut();
    // SAFETY: The key is null-terminated and the handles belong to this callback's environment.
    checked(unsafe { napi_get_named_property(env, value, key.as_ptr(), &mut result) })?;
    Ok(result)
}

fn element(env: Env, value: Value, index: u32) -> Result<Value, String> {
    let mut result = ptr::null_mut();
    checked(unsafe { napi_get_element(env, value, index, &mut result) })?;
    Ok(result)
}

fn length(env: Env, value: Value) -> Result<u32, String> {
    let mut result = 0;
    checked(unsafe { napi_get_array_length(env, value, &mut result) })?;
    Ok(result)
}

struct Decoder {
    // A container can enter at depth 64; its children then exceed the limit.
    ancestors: [Value; 65],
    depth: usize,
    remaining: usize,
    /// `Object.prototype`, looked up on the first non-array object of a call
    /// rather than once per object.
    plain: Option<Value>,
}

impl Decoder {
    fn decode(&mut self, env: Env, value: Value) -> Result<Json, String> {
        self.decode_kind(env, value, kind(env, value)?)
    }

    fn decode_kind(&mut self, env: Env, value: Value, kind: i32) -> Result<Json, String> {
        if self.remaining == 0 || self.depth > 64 {
            return Err("Typed query input exceeds its size or depth limit".to_owned());
        }
        self.remaining -= 1;
        match kind {
            0 | 1 => Ok(Json::Null),
            2 => {
                let mut result = false;
                checked(unsafe { napi_get_value_bool(env, value, &mut result) })?;
                Ok(Json::Bool(result))
            }
            3 => Ok(Json::Number(number(env, value)?)),
            4 => Ok(Json::String(strict_string(env, value)?)),
            6 => {
                for ancestor in &self.ancestors[..self.depth] {
                    if same(env, *ancestor, value)? {
                        return Err("Typed queries reject cyclic objects".to_owned());
                    }
                }
                self.ancestors[self.depth] = value;
                self.depth += 1;
                let result = self.object(env, value);
                self.depth -= 1;
                result
            }
            _ => Err("Typed queries accept JSON-compatible plain values only".to_owned()),
        }
    }

    fn object(&mut self, env: Env, value: Value) -> Result<Json, String> {
        let mut array = false;
        checked(unsafe { napi_is_array(env, value, &mut array) })?;
        if array {
            let count = length(env, value)?;
            if count as usize > self.remaining {
                return Err("Typed query array exceeds its size limit".to_owned());
            }
            let mut values = Vec::with_capacity(count as usize);
            for index in 0..count {
                values.push(self.decode(env, element(env, value, index)?)?);
            }
            return Ok(Json::Array(values));
        }
        let mut prototype = ptr::null_mut();
        checked(unsafe { napi_get_prototype(env, value, &mut prototype) })?;
        if kind(env, prototype)? != 1 {
            let plain = match self.plain {
                Some(plain) => plain,
                None => {
                    let mut global = ptr::null_mut();
                    checked(unsafe { napi_get_global(env, &mut global) })?;
                    let plain = get(env, get(env, global, c"Object")?, c"prototype")?;
                    self.plain = Some(plain);
                    plain
                }
            };
            if !same(env, prototype, plain)? {
                return Err("Typed queries require plain objects".to_owned());
            }
        }
        let mut names = ptr::null_mut();
        // Own enumerable string keys, including numeric keys converted to strings. Symbol keys are
        // omitted like JSON.stringify; symbol values still fail conversion.
        checked(unsafe { napi_get_all_property_names(env, value, 1, 18, 1, &mut names) })?;
        let count = length(env, names)?;
        if count as usize > self.remaining {
            return Err("Typed query object exceeds its size limit".to_owned());
        }
        let mut fields = OrderedMap::with_capacity_and_hasher(count as usize, Default::default());
        for index in 0..count {
            let key_value = element(env, names, index)?;
            let key = strict_string(env, key_value)?;
            let mut field = ptr::null_mut();
            checked(unsafe { napi_get_property(env, value, key_value, &mut field) })?;
            let field_kind = kind(env, field)?;
            if field_kind != 0 {
                fields.insert(key, self.decode_kind(env, field, field_kind)?);
            }
        }
        Ok(Json::Object(fields))
    }
}

fn decode(env: Env, value: Value, plain: Option<Value>) -> Result<Json, String> {
    Decoder {
        ancestors: [ptr::null_mut(); 65],
        depth: 0,
        remaining: 100_000,
        plain,
    }
    .decode(env, value)
}

/// Builds a result's JS value. Responses are mostly arrays of same-shaped
/// objects (types, symbols, nodes), so each distinct key is reused from the
/// session's persistent internalized property-key table and kept inline for
/// the current response.
struct Encoder<'a, 'c> {
    env: Env,
    cache: Option<&'c mut TypedCache>,
    keys: [Option<(&'a str, Value)>; 8],
    overflow: Option<HashMap<&'a str, Value>>,
}

impl<'a, 'c> Encoder<'a, 'c> {
    fn key(&mut self, key: &'a str) -> Result<Value, String> {
        for entry in &self.keys {
            match entry {
                Some((name, handle)) if *name == key => return Ok(*handle),
                None => break,
                _ => {}
            }
        }
        if let Some(handle) = self.overflow.as_ref().and_then(|map| map.get(key)) {
            return Ok(*handle);
        }
        let handle = match self.cache.as_deref_mut() {
            Some(cache) => cache.key(self.env, key)?,
            None => {
                let mut handle = ptr::null_mut();
                // SAFETY: Node copies exactly key.len() bytes before returning.
                checked(unsafe {
                    node_api_create_property_key_utf8(
                        self.env,
                        key.as_ptr().cast(),
                        key.len(),
                        &mut handle,
                    )
                })?;
                handle
            }
        };
        if let Some(entry) = self.keys.iter_mut().find(|entry| entry.is_none()) {
            *entry = Some((key, handle));
        } else {
            self.overflow
                .get_or_insert_with(HashMap::new)
                .insert(key, handle);
        }
        Ok(handle)
    }

    fn value(&mut self, value: &'a Json) -> Result<Value, String> {
        let env = self.env;
        let mut result = ptr::null_mut();
        match value {
            Json::Null => checked(unsafe { napi_get_null(env, &mut result) })?,
            Json::Bool(value) => checked(unsafe { napi_get_boolean(env, *value, &mut result) })?,
            Json::Number(value) => {
                if !value.is_sign_negative()
                    && *value <= f64::from(i32::MAX)
                    && value.fract() == 0.0
                {
                    checked(unsafe { napi_create_int32(env, *value as i32, &mut result) })?;
                } else {
                    checked(unsafe { napi_create_double(env, *value, &mut result) })?;
                }
            }
            Json::Integer(value) => {
                if let Ok(small) = i32::try_from(*value) {
                    checked(unsafe { napi_create_int32(env, small, &mut result) })?;
                } else {
                    checked(unsafe { napi_create_double(env, *value as f64, &mut result) })?;
                }
            }
            Json::String(value) => return js_string(env, value),
            Json::Array(values) => {
                checked(unsafe { napi_create_array_with_length(env, values.len(), &mut result) })?;
                for (index, value) in values.iter().enumerate() {
                    let element = self.value(value)?;
                    checked(unsafe {
                        napi_set_element(
                            env,
                            result,
                            u32::try_from(index).map_err(|_| "Output array too large")?,
                            element,
                        )
                    })?;
                }
            }
            Json::Object(fields) => {
                checked(unsafe { napi_create_object(env, &mut result) })?;
                for (key, value) in fields {
                    let key = self.key(key)?;
                    let value = self.value(value)?;
                    checked(unsafe { napi_set_property(env, result, key, value) })?;
                }
            }
        }
        Ok(result)
    }
}

fn encode_scalar(env: Env, value: &Json) -> Option<Result<Value, String>> {
    let mut result = ptr::null_mut();
    match value {
        Json::Null => Some(checked(unsafe { napi_get_null(env, &mut result) }).map(|()| result)),
        Json::Bool(v) => {
            Some(checked(unsafe { napi_get_boolean(env, *v, &mut result) }).map(|()| result))
        }
        Json::Number(v) => {
            let status = if !v.is_sign_negative() && *v <= f64::from(i32::MAX) && v.fract() == 0.0 {
                unsafe { napi_create_int32(env, *v as i32, &mut result) }
            } else {
                unsafe { napi_create_double(env, *v, &mut result) }
            };
            Some(checked(status).map(|()| result))
        }
        Json::Integer(v) => {
            let status = if let Ok(small) = i32::try_from(*v) {
                unsafe { napi_create_int32(env, small, &mut result) }
            } else {
                unsafe { napi_create_double(env, *v as f64, &mut result) }
            };
            Some(checked(status).map(|()| result))
        }
        Json::String(v) => Some(js_string(env, v)),
        Json::Array(_) | Json::Object(_) => None,
    }
}

fn encode(env: Env, value: &Json, cache: Option<&mut TypedCache>) -> Result<Value, String> {
    if let Some(scalar) = encode_scalar(env, value) {
        return scalar;
    }
    Encoder {
        env,
        cache,
        keys: [None; 8],
        overflow: None,
    }
    .value(value)
}

fn with_session_state(
    env: Env,
    state: &NativeSession,
    entered: Instant,
    action: impl FnOnce(&Session) -> Result<Json, tsrs_api::ApiError>,
) -> Result<Value, String> {
    let start = Instant::now();
    state
        .arguments_ms
        .set(state.arguments_ms.get() + (start - entered).as_secs_f64() * 1000.0);
    let response = {
        let borrow = state.session.borrow();
        let session = borrow
            .as_deref()
            .ok_or("The in-process session is closed")?;
        tsrs_api::with_lintrs_checker_lane(state.lane, || action(session))
    };
    let encoding = Instant::now();
    let elapsed = (encoding - start).as_secs_f64() * 1000.0;
    state.requests.set(state.requests.get() + 1);
    state.processing_ms.set(state.processing_ms.get() + elapsed);
    publish_compute(env, state, elapsed);
    let response = response.map_err(|error| error.to_string())?;
    let value = match encode_scalar(env, &response) {
        Some(scalar) => scalar?,
        None => {
            let mut cache = state.typed_cache.borrow_mut();
            encode(env, &response, Some(&mut cache))?
        }
    };
    state
        .results_ms
        .set(state.results_ms.get() + encoding.elapsed().as_secs_f64() * 1000.0);
    publish_native(env, state, entered);
    Ok(value)
}

fn with_session(
    env: Env,
    this: Value,
    entered: Instant,
    action: impl FnOnce(&Session) -> Result<Json, tsrs_api::ApiError>,
) -> Result<Value, String> {
    let pointer = session_pointer(env, this)?;
    // SAFETY: The receiver is rooted by Node for this callback and has the validated session tag.
    let state = unsafe { &*pointer };
    with_session_state(env, state, entered, action)
}

unsafe extern "C" fn typed_methods(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let (_, this) = arguments::<0>(env, info)?;
        let pointer = session_pointer(env, this)?;
        let state = unsafe { &*pointer };
        let session = state
            .session
            .borrow()
            .clone()
            .ok_or("The in-process session is closed")?;
        let mut cache = state.typed_cache.borrow_mut();
        encode(
            env,
            &Json::Array(
                session
                    .lintrs_typed_methods()
                    .into_iter()
                    .map(|name| Json::String(name.to_owned()))
                    .collect(),
            ),
            Some(&mut cache),
        )
    })
}

unsafe extern "C" fn request_value(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let entered = Instant::now();
        let ([method, params], this) = arguments(env, info)?;
        let pointer = session_pointer(env, this)?;
        // SAFETY: The receiver is rooted by Node for this callback and has the validated session tag.
        let state = unsafe { &*pointer };
        let method = strict_string(env, method)?;
        if kind(env, params)? != 6 {
            return Err("Typed query params must be a plain object".to_owned());
        }
        // Obtain the cached Object.prototype handle and drop the RefCell borrow before reading JS properties.
        let plain = state.typed_cache.borrow_mut().object_proto(env)?;
        let params = decode(env, params, Some(plain))?;
        if !matches!(params, Json::Object(_)) {
            return Err("Typed query params must be a plain object".to_owned());
        }
        with_session_state(env, state, entered, |session| {
            session.lintrs_typed_query(&method, &params)
        })
    })
}

fn indices(env: Env, value: Value) -> Result<Vec<u32>, String> {
    let mut typed = false;
    checked(unsafe { napi_is_typedarray(env, value, &mut typed) })?;
    if !typed {
        return Err("nodeFacts indices must be a Uint32Array".to_owned());
    }
    let mut kind = 0;
    let mut count = 0;
    let mut data = ptr::null_mut();
    let mut buffer = ptr::null_mut();
    let mut offset = 0;
    checked(unsafe {
        napi_get_typedarray_info(
            env,
            value,
            &mut kind,
            &mut count,
            &mut data,
            &mut buffer,
            &mut offset,
        )
    })?;
    if kind != 6 || count > 256 {
        return Err("nodeFacts requires a Uint32Array of at most 256 indices".to_owned());
    }
    let mut ordinary = false;
    checked(unsafe { napi_is_arraybuffer(env, buffer, &mut ordinary) })?;
    if !ordinary {
        return Err("Shared indices are unsupported".to_owned());
    }
    let mut detached = false;
    checked(unsafe { napi_is_detached_arraybuffer(env, buffer, &mut detached) })?;
    if detached {
        return Err("nodeFacts indices are detached".to_owned());
    }
    if count == 0 {
        return Ok(Vec::new());
    }
    if data.is_null() {
        return Err("nodeFacts indices are detached".to_owned());
    }
    // SAFETY: NAPI guarantees this ordinary, non-shared Uint32Array's length and alignment. No JS
    // callback runs while copying, so its backing buffer cannot change or detach during this read.
    Ok(unsafe { std::slice::from_raw_parts(data.cast::<u32>(), count) }.to_vec())
}

unsafe extern "C" fn node_facts(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let entered = Instant::now();
        let ([snapshot, project, file, nodes, mask], this) = arguments(env, info)?;
        let snapshot = unsigned(env, snapshot, 9_007_199_254_740_991.0)?;
        let project = strict_string(env, project)?;
        let file = strict_string(env, file)?;
        let nodes = indices(env, nodes)?;
        let mask = u32::try_from(unsigned(env, mask, f64::from(u32::MAX))?)
            .map_err(|error| error.to_string())?;
        with_session(env, this, entered, |session| {
            session.lintrs_node_facts(snapshot, &project, &file, &nodes, mask)
        })
    })
}

unsafe extern "C" fn object_property(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let entered = Instant::now();
        let ([snapshot, project, kind_val, handle, property], this) = arguments(env, info)?;
        let pointer = session_pointer(env, this)?;
        let state = unsafe { &*pointer };
        let snapshot = unsigned(env, snapshot, 9_007_199_254_740_991.0)?;
        let project = strict_string(env, project)?;
        let kind_str = strict_string(env, kind_val)?;
        let plain = state.typed_cache.borrow_mut().object_proto(env)?;
        let handle = decode(env, handle, Some(plain))?;
        let property = strict_string(env, property)?;
        let mut missing = false;
        let result = with_session_state(env, state, entered, |session| {
            session
                .lintrs_object_property(snapshot, &project, &kind_str, &handle, &property)
                .map(|value| {
                    missing = value.is_none();
                    value.unwrap_or(Json::Null)
                })
        })?;
        if missing { undefined(env) } else { Ok(result) }
    })
}

unsafe extern "C" fn node_facts_planned(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let entered = Instant::now();
        let ([snapshot, project, file, nodes, mask, fields], this) = arguments(env, info)?;
        let pointer = session_pointer(env, this)?;
        let state = unsafe { &*pointer };
        let snapshot = unsigned(env, snapshot, 9_007_199_254_740_991.0)?;
        let project = strict_string(env, project)?;
        let file = strict_string(env, file)?;
        let nodes = indices(env, nodes)?;
        let mask = u32::try_from(unsigned(env, mask, f64::from(u32::MAX))?)
            .map_err(|error| error.to_string())?;
        let plain = state.typed_cache.borrow_mut().object_proto(env)?;
        let Json::Array(fields) = decode(env, fields, Some(plain))? else {
            return Err("nodeFactsPlanned symbol fields must be a string array".to_owned());
        };
        let fields = fields
            .into_iter()
            .map(|field| match field {
                Json::String(field) => Ok(field),
                _ => Err("nodeFactsPlanned symbol fields must be strings".to_owned()),
            })
            .collect::<Result<Vec<_>, _>>()?;
        with_session_state(env, state, entered, |session| {
            session.lintrs_node_facts_planned(snapshot, &project, &file, &nodes, mask, &fields)
        })
    })
}

unsafe extern "C" fn fast_locations(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let entered = Instant::now();
        let ([op, snapshot, project, locations_val], this) = arguments(env, info)?;
        let op = u32::try_from(unsigned(env, op, f64::from(u32::MAX))?)
            .map_err(|error| error.to_string())?;
        let snapshot = unsigned(env, snapshot, 9_007_199_254_740_991.0)?;
        let mut proj_buf = [0u8; 256];
        let mut proj_overflow = String::new();
        let project = fast_str(env, project, &mut proj_buf, &mut proj_overflow)?;
        let mut is_array = false;
        checked(unsafe { napi_is_array(env, locations_val, &mut is_array) })?;
        if !is_array {
            return Err("locations must be a string array".to_owned());
        }
        let count = length(env, locations_val)?;
        let mut storage = Vec::<u8>::with_capacity((count as usize).saturating_mul(32));
        let mut spans = Vec::<(usize, usize)>::with_capacity(count as usize);
        let mut elem_buf = [0u8; 256];
        for index in 0..count {
            let elem = element(env, locations_val, index)?;
            if kind(env, elem)? != 4 {
                return Err("location must be a string".to_owned());
            }
            let start = storage.len();
            let mut written = 0;
            checked(unsafe {
                napi_get_value_string_utf8(
                    env,
                    elem,
                    elem_buf.as_mut_ptr().cast(),
                    elem_buf.len(),
                    &mut written,
                )
            })?;
            if utf8_fits(written, elem_buf.len()) && !maybe_replaced(&elem_buf[..written]) {
                storage.extend_from_slice(&elem_buf[..written]);
            } else {
                let full = strict_string(env, elem)?;
                storage.extend_from_slice(full.as_bytes());
            }
            spans.push((start, storage.len()));
        }
        let storage_str =
            std::str::from_utf8(&storage).map_err(|_| "Invalid UTF-8 location".to_owned())?;
        let locations: Vec<&str> = spans.iter().map(|&(s, e)| &storage_str[s..e]).collect();
        with_session(env, this, entered, |session| {
            session.lintrs_fast_locations(op, snapshot, project, &locations)
        })
    })
}

unsafe extern "C" fn fast_node(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let entered = Instant::now();
        let ([op, snapshot, project, location, index], this) = arguments(env, info)?;
        let op = u32::try_from(unsigned(env, op, f64::from(u32::MAX))?)
            .map_err(|error| error.to_string())?;
        let snapshot = unsigned(env, snapshot, 9_007_199_254_740_991.0)?;
        let mut proj_buf = [0u8; 256];
        let mut proj_overflow = String::new();
        let project = fast_str(env, project, &mut proj_buf, &mut proj_overflow)?;
        let mut loc_buf = [0u8; 256];
        let mut loc_overflow = String::new();
        let location = fast_str(env, location, &mut loc_buf, &mut loc_overflow)?;
        let index = signed32(env, index)?;
        with_session(env, this, entered, |session| {
            session.lintrs_fast_node(op, snapshot, project, location, index)
        })
    })
}

unsafe extern "C" fn fast_type(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let entered = Instant::now();
        let ([op, snapshot, project, type_id, extra_num, extra_str], this) = arguments(env, info)?;
        let op = u32::try_from(unsigned(env, op, f64::from(u32::MAX))?)
            .map_err(|error| error.to_string())?;
        let snapshot = unsigned(env, snapshot, 9_007_199_254_740_991.0)?;
        let mut proj_buf = [0u8; 256];
        let mut proj_overflow = String::new();
        let project = fast_str(env, project, &mut proj_buf, &mut proj_overflow)?;
        let type_id = u32::try_from(unsigned(env, type_id, f64::from(u32::MAX))?)
            .map_err(|error| error.to_string())?;
        let extra_num = extra_int(env, extra_num)?;
        let mut str_buf = [0u8; 256];
        let mut str_overflow = String::new();
        let extra_str = if op == 0 {
            fast_str(env, extra_str, &mut str_buf, &mut str_overflow)?
        } else {
            ""
        };
        with_session(env, this, entered, |session| {
            session.lintrs_fast_type(op, snapshot, project, type_id, extra_num, extra_str)
        })
    })
}

unsafe extern "C" fn fast_signature(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let entered = Instant::now();
        let ([op, snapshot, project, sig_id], this) = arguments(env, info)?;
        let op = u32::try_from(unsigned(env, op, f64::from(u32::MAX))?)
            .map_err(|error| error.to_string())?;
        let snapshot = unsigned(env, snapshot, 9_007_199_254_740_991.0)?;
        let mut proj_buf = [0u8; 256];
        let mut proj_overflow = String::new();
        let project = fast_str(env, project, &mut proj_buf, &mut proj_overflow)?;
        let sig_id = unsigned(env, sig_id, 9_007_199_254_740_991.0)?;
        with_session(env, this, entered, |session| {
            session.lintrs_fast_signature(op, snapshot, project, sig_id)
        })
    })
}

unsafe extern "C" fn fast_type_of_symbol_at_location(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let entered = Instant::now();
        let (
            [
                snapshot,
                project,
                sym_kind,
                sym_id,
                sym_snapshot,
                sym_project,
                file_path,
                file_name,
                content_hash,
                parse_options_key,
                script_kind,
                node_id,
                location,
            ],
            this,
        ) = arguments(env, info)?;
        let snapshot = unsigned(env, snapshot, 9_007_199_254_740_991.0)?;
        let mut proj_buf = [0u8; 256];
        let mut proj_overflow = String::new();
        let project = fast_str(env, project, &mut proj_buf, &mut proj_overflow)?;
        let sym_kind = u32::try_from(unsigned(env, sym_kind, f64::from(u32::MAX))?)
            .map_err(|error| error.to_string())?;
        let sym_id = unsigned(env, sym_id, 9_007_199_254_740_991.0)?;
        let sym_snapshot = unsigned(env, sym_snapshot, 9_007_199_254_740_991.0)?;
        let mut sp_buf = [0u8; 256];
        let mut sp_overflow = String::new();
        let sym_project = if sym_kind == 1 {
            fast_str(env, sym_project, &mut sp_buf, &mut sp_overflow)?
        } else {
            ""
        };
        let mut fp_buf = [0u8; 256];
        let mut fp_overflow = String::new();
        let mut fn_buf = [0u8; 256];
        let mut fn_overflow = String::new();
        let mut ch_buf = [0u8; 256];
        let mut ch_overflow = String::new();
        let mut pok_buf = [0u8; 256];
        let mut pok_overflow = String::new();
        let mut nid_buf = [0u8; 256];
        let mut nid_overflow = String::new();
        let (file_path, file_name, content_hash, parse_options_key, script_kind, node_id) =
            if sym_kind == 0 {
                (
                    fast_str(env, file_path, &mut fp_buf, &mut fp_overflow)?,
                    fast_str(env, file_name, &mut fn_buf, &mut fn_overflow)?,
                    fast_str(env, content_hash, &mut ch_buf, &mut ch_overflow)?,
                    fast_str(env, parse_options_key, &mut pok_buf, &mut pok_overflow)?,
                    signed32(env, script_kind)?,
                    fast_str(env, node_id, &mut nid_buf, &mut nid_overflow)?,
                )
            } else {
                ("", "", "", "", 0, "")
            };
        let mut loc_buf = [0u8; 256];
        let mut loc_overflow = String::new();
        let location = fast_str(env, location, &mut loc_buf, &mut loc_overflow)?;
        with_session(env, this, entered, |session| {
            session.lintrs_fast_type_of_symbol_at_location(
                snapshot,
                project,
                sym_kind,
                sym_id,
                sym_snapshot,
                sym_project,
                file_path,
                file_name,
                content_hash,
                parse_options_key,
                script_kind,
                node_id,
                location,
            )
        })
    })
}

unsafe extern "C" fn fast_node_indices(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let entered = Instant::now();
        let ([op, snapshot, project, file_path, nodes_val], this) = arguments(env, info)?;
        let op = u32::try_from(unsigned(env, op, f64::from(u32::MAX))?)
            .map_err(|error| error.to_string())?;
        let snapshot = unsigned(env, snapshot, 9_007_199_254_740_991.0)?;
        let mut proj_buf = [0u8; 256];
        let mut proj_overflow = String::new();
        let project = fast_str(env, project, &mut proj_buf, &mut proj_overflow)?;
        let mut file_buf = [0u8; 256];
        let mut file_overflow = String::new();
        let file_path = fast_str(env, file_path, &mut file_buf, &mut file_overflow)?;
        let mut typed = false;
        checked(unsafe { napi_is_typedarray(env, nodes_val, &mut typed) })?;
        if !typed {
            return Err("fastNodeIndices requires a Uint32Array".to_owned());
        }
        let (mut ta_kind, mut count, mut data, mut buffer, mut offset) =
            (0, 0, ptr::null_mut(), ptr::null_mut(), 0);
        checked(unsafe {
            napi_get_typedarray_info(
                env,
                nodes_val,
                &mut ta_kind,
                &mut count,
                &mut data,
                &mut buffer,
                &mut offset,
            )
        })?;
        if ta_kind != 6 {
            return Err("fastNodeIndices requires a Uint32Array".to_owned());
        }
        let mut ordinary = false;
        checked(unsafe { napi_is_arraybuffer(env, buffer, &mut ordinary) })?;
        if !ordinary {
            return Err("Shared indices are unsupported".to_owned());
        }
        let mut detached = false;
        checked(unsafe { napi_is_detached_arraybuffer(env, buffer, &mut detached) })?;
        if detached || (count > 0 && data.is_null()) {
            return Err("fastNodeIndices buffer is detached".to_owned());
        }
        // SAFETY: Ordinary, non-shared, attached Uint32Array; no JS runs during this callback.
        let slice = if count == 0 {
            &[]
        } else {
            unsafe { std::slice::from_raw_parts(data.cast::<u32>(), count) }
        };
        with_session(env, this, entered, |session| {
            session.lintrs_fast_node_indices(op, snapshot, project, file_path, slice)
        })
    })
}

unsafe extern "C" fn fast_property_of_type(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let entered = Instant::now();
        let ([snapshot, project, type_id, name], this) = arguments(env, info)?;
        let snapshot = unsigned(env, snapshot, 9_007_199_254_740_991.0)?;
        let mut proj_buf = [0u8; 256];
        let mut proj_overflow = String::new();
        let project = fast_str(env, project, &mut proj_buf, &mut proj_overflow)?;
        let type_id = u32::try_from(unsigned(env, type_id, f64::from(u32::MAX))?)
            .map_err(|error| error.to_string())?;
        let mut name_buf = [0u8; 256];
        let mut name_overflow = String::new();
        let name = fast_str(env, name, &mut name_buf, &mut name_overflow)?;
        with_session(env, this, entered, |session| {
            session.lintrs_fast_type(0, snapshot, project, type_id, 0, name)
        })
    })
}

unsafe extern "C" fn fast_contextual_type_for_argument(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let entered = Instant::now();
        let ([snapshot, project, file_path, node_index, arg_index], this) = arguments(env, info)?;
        let snapshot = unsigned(env, snapshot, 9_007_199_254_740_991.0)?;
        let mut proj_buf = [0u8; 256];
        let mut proj_overflow = String::new();
        let project = fast_str(env, project, &mut proj_buf, &mut proj_overflow)?;
        let mut file_buf = [0u8; 256];
        let mut file_overflow = String::new();
        let file_path = fast_str(env, file_path, &mut file_buf, &mut file_overflow)?;
        let node_index = u32::try_from(unsigned(env, node_index, f64::from(u32::MAX))?)
            .map_err(|error| error.to_string())?;
        let arg_index = signed32(env, arg_index)?;
        with_session(env, this, entered, |session| {
            session.lintrs_fast_contextual_type_for_argument(
                snapshot, project, file_path, node_index, arg_index,
            )
        })
    })
}

unsafe extern "C" fn fast_signatures_of_type(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let entered = Instant::now();
        let ([snapshot, project, type_id, sig_kind], this) = arguments(env, info)?;
        let snapshot = unsigned(env, snapshot, 9_007_199_254_740_991.0)?;
        let mut proj_buf = [0u8; 256];
        let mut proj_overflow = String::new();
        let project = fast_str(env, project, &mut proj_buf, &mut proj_overflow)?;
        let type_id = u32::try_from(unsigned(env, type_id, f64::from(u32::MAX))?)
            .map_err(|error| error.to_string())?;
        let sig_kind = extra_int(env, sig_kind)?;
        with_session(env, this, entered, |session| {
            session.lintrs_fast_type(2, snapshot, project, type_id, sig_kind, "")
        })
    })
}

#[cfg(feature = "typed-native")]
unsafe extern "C" fn register_native_rule_set(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let ([libraries_js, rules_js], this) = arguments(env, info)?;
        let pointer = session_pointer(env, this)?;
        // SAFETY: The receiver is rooted by Node for this callback and has the validated session tag.
        let state = unsafe { &*pointer };
        let plain = state.typed_cache.borrow_mut().object_proto(env)?;
        let Json::Array(lib_values) = decode(env, libraries_js, Some(plain))? else {
            return Err("libraries must be an array".to_owned());
        };
        let mut libraries = Vec::with_capacity(lib_values.len());
        for value in lib_values {
            let Json::String(library) = value else {
                return Err("library path must be a string".to_owned());
            };
            libraries.push(library);
        }
        let Json::Array(rule_values) = decode(env, rules_js, Some(plain))? else {
            return Err("rules must be an array".to_owned());
        };
        let mut specs = Vec::with_capacity(rule_values.len());
        for value in rule_values {
            let Json::Object(mut fields) = value else {
                return Err("rule spec must be an object".to_owned());
            };
            let Some(Json::String(name)) = fields.swap_remove("name") else {
                return Err("rule name must be a string".to_owned());
            };
            let Some(Json::String(id)) = fields.swap_remove("id") else {
                return Err("rule id must be a string".to_owned());
            };
            // As `lintrsRunNativeRules`: omitted means unambiguous by name.
            let library = match fields.swap_remove("library") {
                None => None,
                Some(Json::String(library)) => Some(library),
                _ => return Err("rule library must be a string".to_owned()),
            };
            let options = fields.swap_remove("options").unwrap_or(Json::Null);
            specs.push(tsrs_api::native_rules::LintrsNativeRuleSpec {
                name,
                id,
                library,
                options,
            });
        }
        let id = crate::native::register_rule_set(&libraries, &specs)
            .map_err(|error| format!("native rules: {error}"))?;
        let mut result = ptr::null_mut();
        checked(unsafe { napi_create_uint32(env, id, &mut result) })?;
        Ok(result)
    })
}

#[cfg(feature = "typed-native")]
unsafe extern "C" fn fast_run_native_rules(env: Env, info: CallbackInfo) -> Value {
    boundary(env, || {
        let entered = Instant::now();
        let ([snapshot, project, file, rule_set_id], this) = arguments(env, info)?;
        let snapshot = unsigned(env, snapshot, 9_007_199_254_740_991.0)?;
        let mut proj_buf = [0u8; 256];
        let mut proj_overflow = String::new();
        let project = fast_str(env, project, &mut proj_buf, &mut proj_overflow)?;
        let mut file_buf = [0u8; 256];
        let mut file_overflow = String::new();
        let file = fast_str(env, file, &mut file_buf, &mut file_overflow)?;
        let rule_set_id = u32::try_from(unsigned(env, rule_set_id, f64::from(u32::MAX))?)
            .map_err(|error| error.to_string())?;
        with_session(env, this, entered, |session| {
            session.lintrs_fast_run_native_rules(snapshot, project, file, rule_set_id)
        })
    })
}

pub(super) fn install(env: Env, object: Value) -> Result<(), String> {
    method(env, object, c"typedMethods", typed_methods)?;
    method(env, object, c"requestValue", request_value)?;
    method(env, object, c"nodeFacts", node_facts)?;
    method(env, object, c"nodeFactsPlanned", node_facts_planned)?;
    method(env, object, c"objectProperty", object_property)?;
    method(env, object, c"fastLocations", fast_locations)?;
    method(env, object, c"fastNode", fast_node)?;
    method(env, object, c"fastType", fast_type)?;
    method(env, object, c"fastSignature", fast_signature)?;
    method(
        env,
        object,
        c"fastTypeOfSymbolAtLocation",
        fast_type_of_symbol_at_location,
    )?;
    method(env, object, c"fastNodeIndices", fast_node_indices)?;
    method(env, object, c"fastPropertyOfType", fast_property_of_type)?;
    method(
        env,
        object,
        c"fastContextualTypeForArgument",
        fast_contextual_type_for_argument,
    )?;
    method(
        env,
        object,
        c"fastSignaturesOfType",
        fast_signatures_of_type,
    )?;
    #[cfg(feature = "typed-native")]
    {
        method(
            env,
            object,
            c"registerNativeRuleSet",
            register_native_rule_set,
        )?;
        method(env, object, c"fastRunNativeRules", fast_run_native_rules)?;
    }
    Ok(())
}
