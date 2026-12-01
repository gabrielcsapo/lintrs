use std::hint::black_box;
use std::time::Instant;
use tsrs_core::collections::OrderedMap;
use tsrs_core::json::Value;
const ORDER: &[&str] = &[
    "id",
    "flags",
    "objectFlags",
    "isTupleType",
    "value",
    "target",
    "typeParameters",
    "outerTypeParameters",
    "localTypeParameters",
    "elementFlags",
    "fixedLength",
    "readonly",
    "labeledElementDeclarations",
    "objectType",
    "indexType",
    "checkType",
    "extendsType",
    "baseType",
    "substConstraint",
    "typeParameter",
    "constraintType",
    "nameType",
    "templateType",
    "texts",
    "freshType",
    "regularType",
    "isThisType",
    "thisType",
    "intrinsicName",
    "aliasTypeArguments",
    "aliasSymbol",
    "symbol",
];
fn object() -> OrderedMap<String, Value> {
    [
        ("id", Value::Number(10.0)),
        ("flags", Value::Number(1.0)),
        ("objectFlags", Value::Number(0.0)),
        ("isTupleType", Value::Bool(false)),
        ("value", Value::Null),
        ("isThisType", Value::Bool(false)),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v))
    .collect()
}
fn main() {
    for round in 0..7 {
        for new in if round % 2 == 0 {
            [false, true]
        } else {
            [true, false]
        } {
            let start = Instant::now();
            for _ in 0..500_000 {
                let mut map = black_box(object());
                if new {
                    let rank = |key: &String| {
                        ORDER
                            .iter()
                            .position(|name| *name == key)
                            .unwrap_or(ORDER.len())
                    };
                    if !map.keys().map(rank).is_sorted() {
                        map.sort_by_cached_key(|key, _| rank(key));
                    }
                    black_box(map);
                } else {
                    let mut out = OrderedMap::default();
                    for key in black_box(ORDER) {
                        if let Some(value) = map.shift_remove(*key) {
                            out.insert(key.to_string(), value);
                        }
                    }
                    out.extend(map);
                    black_box(out);
                }
            }
            println!(
                "{round} {} {:.3}",
                if new { "after" } else { "before" },
                start.elapsed().as_secs_f64() * 1000.0
            );
        }
    }
}
