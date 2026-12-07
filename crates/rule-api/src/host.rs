//! Host-side pieces of the rule boundary: lintrs and its vendored `tsrs_api`
//! use these; rules never name them.

use std::any::{Any, TypeId};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

/// Rule caches belong to one snapshot, project and checker. Keeping them in
/// the checker registry prevents symbols from escaping into a later program.
#[derive(Default)]
pub struct NativeRuleState {
    caches: Mutex<HashMap<(String, TypeId), Arc<dyn Any + Send + Sync>>>,
}

impl NativeRuleState {
    pub fn cache<T: Default + Send + 'static>(&self, key: &str) -> Arc<Mutex<T>> {
        let mut caches = self.caches.lock().unwrap();
        Arc::clone(
            caches
                .entry((key.to_string(), TypeId::of::<T>()))
                .or_insert_with(|| Arc::new(Mutex::new(T::default()))),
        )
        .downcast::<Mutex<T>>()
        .unwrap_or_else(|_| unreachable!("cache type is part of the key"))
    }
}
