// Modified by lintrs: see vendor/tsrs_api/README.md.
// Small JSON object builder mirroring Go encoding/json tags (`omitempty`, `omitzero`).

use tsrs_checker::LiteralValue;
use tsrs_core::collections::OrderedMap;
use tsrs_core::json::Value;

#[derive(Default)]
pub(crate) struct Obj {
    map: OrderedMap<String, Value>,
}

impl Obj {
    pub(crate) fn new() -> Obj {
        Obj::default()
    }

    pub(crate) fn with_capacity(capacity: usize) -> Obj {
        Obj { map: OrderedMap::with_capacity_and_hasher(capacity, Default::default()) }
    }

    pub(crate) fn set(&mut self, key: &str, value: Value) {
        self.map.insert(key.to_string(), value);
    }

    pub(crate) fn num(&mut self, key: &str, n: f64) {
        self.set(key, Value::Number(n));
    }

    /// `omitzero` numbers (encoding/json v2 `omitempty` would still emit 0).
    pub(crate) fn nonzero(&mut self, key: &str, n: f64) {
        if n != 0.0 {
            self.num(key, n);
        }
    }

    /// `omitempty` strings ("" is an empty JSON value under encoding/json v2).
    pub(crate) fn str_nonempty(&mut self, key: &str, s: &str) {
        if !s.is_empty() {
            self.set(key, Value::String(s.to_string()));
        }
    }

    /// `omitempty` id slices ([] is an empty JSON value under encoding/json v2).
    pub(crate) fn ids(&mut self, key: &str, ids: impl Iterator<Item = f64>) {
        let ids: Vec<Value> = ids.map(Value::Number).collect();
        if !ids.is_empty() {
            self.set(key, Value::Array(ids));
        }
    }

    pub(crate) fn extend(&mut self, other: Obj) {
        self.map.extend(other.map);
    }

    pub(crate) fn build(self) -> Value {
        Value::Object(self.map)
    }

    /// Emits the fields in `order` (unknown fields keep their relative order at the end).
    pub(crate) fn build_ordered(mut self, order: &[&str]) -> Value {
        let rank = |key: &String| order.iter().position(|name| *name == key).unwrap_or(order.len());
        if !self.map.keys().map(rank).is_sorted() {
            self.map.sort_by_cached_key(|key, _| rank(key));
        }
        Value::Object(self.map)
    }
}

pub(crate) fn obj() -> Obj {
    Obj::new()
}

/// Go `literalValueToJSON`.
pub(crate) fn literal_value_to_json(value: Option<LiteralValue>) -> Value {
    match value {
        Some(LiteralValue::String(s)) => Value::String(s.to_string()),
        Some(LiteralValue::Number(n)) => {
            let f = n.0;
            if f.is_infinite() {
                Value::String(if f > 0.0 { "+Infinity" } else { "-Infinity" }.to_string())
            } else if f.is_nan() {
                Value::String("NaN".to_string())
            } else {
                Value::Number(f)
            }
        }
        Some(LiteralValue::Boolean(b)) => Value::Bool(b),
        Some(LiteralValue::BigInt(b)) => Value::String(b.to_string()),
        None => Value::Null,
    }
}

#[cfg(test)]
mod lintrs_order_tests {
    use super::*;

    #[test]
    fn lintrs_response_order_preserves_values_and_unknown_field_order() {
        let mut object = Obj::new();
        object.str_nonempty("extensionB", "second");
        object.num("flags", 1.0);
        object.set("value", Value::Null);
        object.str_nonempty("extensionA", "first");
        object.num("id", 7.0);
        object.num("flags", 2.0);
        let Value::Object(fields) = object.build_ordered(&["id", "missing", "flags", "value"]) else { panic!("expected an object") };
        assert_eq!(fields.keys().map(String::as_str).collect::<Vec<_>>(), ["id", "flags", "value", "extensionB", "extensionA"]);
        assert_eq!(fields["id"], Value::Number(7.0));
        assert_eq!(fields["flags"], Value::Number(2.0));
        assert_eq!(fields["value"], Value::Null);
        assert_eq!(fields["extensionB"], Value::String("second".into()));
        assert_eq!(fields["extensionA"], Value::String("first".into()));
    }

    #[test]
    fn lintrs_response_order_accepts_empty_objects_and_order() {
        let Value::Object(empty) = Obj::new().build_ordered(&["id"]) else { panic!("expected an object") };
        assert!(empty.is_empty());
        let mut object = Obj::new();
        object.num("b", 2.0);
        object.num("a", 1.0);
        let Value::Object(fields) = object.build_ordered(&[]) else { panic!("expected an object") };
        assert_eq!(fields.keys().map(String::as_str).collect::<Vec<_>>(), ["b", "a"]);
    }
}
