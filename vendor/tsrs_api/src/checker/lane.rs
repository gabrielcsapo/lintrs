// Added by lintrs: see vendor/tsrs_api/README.md.
// Checker lanes: private API checkers for concurrent clients of one snapshot.
//
// Every program has one persistent API checker (`checkerPool.persistentSem`, capacity 1), so clients on
// several threads that query the same program take turns on it. A lane is one such client. On lane 0
// (the default) requests use the persistent checker exactly as upstream does. On any other lane a request
// uses a checker of its own: the snapshot registry creates it on the lane's first request for a program
// and keeps it, its region and its own type and signature registries until the registry is released.
// Symbol ids are process-wide, so symbols stay registered snapshot-wide.
//
// The checker is created and used like the pool's persistent checker (tsrs_project checkerpool.rs
// `get_persistent_checker`): in a region of its own, which is the holding thread's allocation target
// while the checker is held. Teardown follows the pool's `free_checkers` too: the checker is dropped while
// its program is alive (the registry retains a reference to the snapshot it was created for) and its
// region only once that reference is gone, after anything outside it that may point into the region.

use std::cell::Cell;
use std::sync::{Arc, Condvar, Mutex};

use tsrs_compiler::{CheckerHandle, PooledChecker, Program};
use tsrs_core::arena::Region;

thread_local! {
    static LANE: Cell<u32> = const { Cell::new(0) };
}

/// Runs `f` with this thread's checker requests on `lane` (0: the program's persistent API checker).
pub fn with_lane<R>(lane: u32, f: impl FnOnce() -> R) -> R {
    struct Restore(u32);
    impl Drop for Restore {
        fn drop(&mut self) {
            LANE.with(|current| current.set(self.0));
        }
    }
    let _restore = Restore(LANE.with(|current| current.replace(lane)));
    f()
}

/// The lane of the current thread's checker requests.
pub(crate) fn current() -> u32 {
    LANE.with(Cell::get)
}

struct LaneCheckerState {
    checker: Option<PooledChecker>,
    region: Option<Region>,
    held: bool,
    waiters: u32,
}

/// One lane's checker for one program.
pub(crate) struct LaneChecker {
    state: Mutex<LaneCheckerState>,
    released: Condvar,
}

impl LaneChecker {
    pub(crate) fn new(program: &'static Program) -> LaneChecker {
        let region = Region::new(1 << 20);
        let checker = {
            let _scope = region.enter();
            PooledChecker::new(tsrs_checker::new_checker(program))
        };
        LaneChecker {
            state: Mutex::new(LaneCheckerState {
                checker: Some(checker),
                region: Some(region),
                held: false,
                waiters: 0,
            }),
            released: Condvar::new(),
        }
    }

    /// Holds the checker until the handle is dropped. A lane belongs to one thread, so this waits only if
    /// the lane is misused from two threads at once.
    pub(crate) fn acquire(self: &Arc<Self>) -> CheckerHandle {
        let (checker, scope) = {
            let mut st = self.state.lock().unwrap_or_else(|error| error.into_inner());
            while st.held {
                st.waiters += 1;
                st = self.released.wait(st).unwrap_or_else(|error| error.into_inner());
                st.waiters -= 1;
            }
            st.held = true;
            let checker = st
                .checker
                .as_mut()
                .expect("lane checker used after its registry was released")
                .as_non_null();
            let scope = st.region.as_ref().map(Region::enter);
            (checker, scope)
        };
        let lane = Arc::clone(self);
        let release = move || {
            drop(scope);
            let mut st = lane.state.lock().unwrap_or_else(|error| error.into_inner());
            st.held = false;
            if st.waiters > 0 {
                lane.released.notify_one();
            }
        };
        // SAFETY: `held` gives this handle the checker exclusively until `release` runs, and the registry
        // keeps the checker alive until it is released, which no request can outlive.
        unsafe { CheckerHandle::from_raw(checker, release) }
    }

    /// Drops the checker and hands back its region, to be dropped once the program is gone.
    pub(crate) fn dispose(&self) -> Option<Region> {
        let mut st = self.state.lock().unwrap_or_else(|error| error.into_inner());
        drop(st.checker.take());
        st.region.take()
    }
}
