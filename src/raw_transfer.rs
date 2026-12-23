//! lintrs's parse driver for oxlint's JS plugin runtime (vendor/oxlint-runtime).
//!
//! A [`Driver`] parses files with oxc on a background thread, in order, into
//! fixed-size allocators whose memory JS reads as raw-transfer buffers (the
//! Node-API side is `in_process/raw_parse.rs`). The runtime deserializes the
//! AST from that memory lazily, as under oxlint's own lint loop; each buffer
//! is prepared as oxc's `convert_and_call_external_linter` does
//! (crates/oxc_linter/src/lib.rs at the vendored runtime's revision).
//!
//! JS takes one file at a time ([`Driver::next`]); the previous file's
//! allocator goes back to the pool when it asks for the next one.
//! [`Driver::close`] stops the threads and frees the allocators, so an
//! aborted run leaves nothing behind. Each driver owns its allocators, so
//! `--concurrency` workers, which share this process, never share a buffer:
//! each has its own runtime and buffer cache.

use std::alloc::Layout;
use std::cmp::Reverse;
use std::collections::{HashSet, VecDeque};
use std::mem::{ManuallyDrop, offset_of, size_of};
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::ptr::{self, NonNull};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::JoinHandle;

use oxc_allocator::Allocator;
use oxc_ast::ast::{Comment, CommentContent, CommentKind, Program};
use oxc_ast_visit::utf8_to_utf16::Utf8ToUtf16;
use oxc_diagnostics::OxcDiagnostic;
use oxc_estree_tokens::update_tokens_as_js;
use oxc_parser::{ParseOptions, Parser, Token, config::RuntimeParserConfig};
use oxc_semantic::SemanticBuilder;
use oxc_span::{LabeledSpan, SourceType};

use crate::text::LineIndex;

/// The oxc release these crates are, which the vendored runtime was built for
/// (vendor/oxlint-runtime/build/upstream.json).
pub(crate) const OXC_VERSION: &str = "0.161.0";

// Raw-transfer layout of fixed-size allocators (oxc_allocator's generated
// `fixed_size_constants`, which it does not export): each block is aligned on
// `BLOCK_ALIGN`; JS sees its first `BUFFER_SIZE` bytes; the AST fills the
// first `ACTIVE_SIZE` bytes, and `RawTransferMetadata` the rest of that.
// Tests check these against the allocator and against the runtime's copy.
pub(crate) const BLOCK_ALIGN: usize = 1 << 32;
const BLOCK_SIZE: usize = 2_147_483_632;
pub(crate) const BUFFER_SIZE: usize = 2_147_483_576;
const ACTIVE_SIZE: usize = 2_147_483_560;

// `RawTransferMetadata` (oxc_linter's `RawTransferMetadata2`), as `#[ast]`
// lays it out: three `u32`s, then three flags.
const DATA_OFFSET_POS: usize = ACTIVE_SIZE;
const TOKENS_OFFSET_POS: usize = ACTIVE_SIZE + 4;
const TOKENS_LEN_POS: usize = ACTIVE_SIZE + 8;
const IS_TS_FLAG_POS: usize = ACTIVE_SIZE + 12;
const IS_JSX_FLAG_POS: usize = ACTIVE_SIZE + 13;
const HAS_BOM_FLAG_POS: usize = ACTIVE_SIZE + 14;

const BOM: &str = "\u{feff}";

/// Parser threads per run, and buffers beyond one per thread. One thread
/// parsing the next file while JS lints the current one keeps ahead of the
/// JS thread, which is the bottleneck. More buffers cost more than they
/// save: each is a 2 GiB external `ArrayBuffer` to V8, which collects
/// garbage harder as they add up. On n8n's typed config, 4 threads and 6
/// buffers took 3.6 s more CPU than oxlint's loop, while 1 and 2 matched it.
const MAX_THREADS: usize = 1;
const SPARE_BUFFERS: usize = 1;
/// The most buffers one parser's pool holds; their ids are `0..PARSER_BUFFERS`.
/// The host gives a second parser's buffers ids past these (see host/engine.mjs).
pub(crate) const PARSER_BUFFERS: usize = MAX_THREADS + SPARE_BUFFERS;

/// The layout this build writes, under the names of the runtime's constants
/// (src-js/generated/constants.ts and plugins/tokens.ts). The host compares
/// each with the vendored runtime before linting.
pub(crate) fn layout() -> Vec<(&'static str, u64)> {
    let pairs: [(&'static str, usize); 19] = [
        ("BLOCK_ALIGN", BLOCK_ALIGN),
        ("BUFFER_SIZE", BUFFER_SIZE),
        ("ACTIVE_SIZE", ACTIVE_SIZE),
        ("DATA_POINTER_POS_32", DATA_OFFSET_POS / 4),
        ("TOKENS_OFFSET_POS_32", TOKENS_OFFSET_POS / 4),
        ("TOKENS_LEN_POS_32", TOKENS_LEN_POS / 4),
        ("IS_TS_FLAG_POS", IS_TS_FLAG_POS),
        ("IS_JSX_FLAG_POS", IS_JSX_FLAG_POS),
        ("HAS_BOM_FLAG_POS", HAS_BOM_FLAG_POS),
        // The data pointer is the `Program`'s address: correct only while
        // `Program` starts the runtime's `RawTransferData`.
        ("PROGRAM_OFFSET", 0),
        ("SOURCE_START_OFFSET", offset_of!(Program, source_text)),
        // `&str` is a pointer, then a length.
        ("SOURCE_LEN_OFFSET", offset_of!(Program, source_text) + 8),
        ("COMMENTS_OFFSET", offset_of!(Program, comments)),
        // oxc's arena `Vec` is a pointer, then a length.
        ("COMMENTS_LEN_OFFSET", offset_of!(Program, comments) + 8),
        ("COMMENT_SIZE", size_of::<Comment>()),
        ("COMMENT_KIND_OFFSET", offset_of!(Comment, kind)),
        (
            "COMMENT_DESERIALIZED_FLAG_OFFSET",
            offset_of!(Comment, content),
        ),
        ("COMMENT_LINE_KIND", CommentKind::Line as usize),
        ("TOKEN_SIZE", size_of::<Token>()),
    ];
    pairs.map(|(name, value)| (name, value as u64)).into()
}

/// A file that did not parse: ESLint's fatal parsing error for it.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct SyntaxError {
    pub message: String,
    /// One-based, as ESLint reports parsing errors.
    pub line: u32,
    pub column: u32,
}

#[derive(Debug)]
pub(crate) enum Failure {
    /// The file is not valid source: reported as its parsing error.
    Syntax(SyntaxError),
    /// The file could not be read: the run fails.
    Read(String),
}

/// A file's `languageOptions.sourceType`, which decides whether it parses
/// as a module (strict, `import`/`export`) or a script, as in ESLint.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ModuleType {
    Module,
    Script,
    Commonjs,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Job {
    pub path: PathBuf,
    /// The file's text when the caller has it in memory (an editor buffer, or
    /// an autofix pass's output); `None` reads `path` from disk.
    #[serde(default)]
    pub text: Option<String>,
    /// `None` when the config sets none: oxc decides from the extension
    /// and the file's own `import`/`export`s.
    pub source_type: Option<ModuleType>,
    /// Report early errors (redeclarations, `break` outside a loop, ...) as
    /// parsing errors, as ESLint's default parser does. Parsers that, like
    /// typescript-eslint's, leave them to rules get `false`.
    pub early_errors: bool,
}

#[cfg(all(
    any(
        target_os = "macos",
        all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        )
    ),
    target_pointer_width = "64",
    target_endian = "little"
))]
mod sys_mmap {
    use std::ffi::c_void;
    use std::ptr::{self, NonNull};

    use super::BLOCK_ALIGN;

    const MAP_LEN: usize = 1 << 31;
    const PROT_NONE: i32 = 0x0;
    const PROT_READ: i32 = 0x1;
    const PROT_WRITE: i32 = 0x2;
    const MAP_PRIVATE: i32 = 0x02;
    #[cfg(target_os = "macos")]
    const MAP_ANON: i32 = 0x1000;
    #[cfg(target_os = "macos")]
    const MAP_NORESERVE: i32 = 0x0040;
    #[cfg(target_os = "linux")]
    const MAP_ANON: i32 = 0x0020;
    #[cfg(target_os = "linux")]
    const MAP_NORESERVE: i32 = 0x4000;

    unsafe extern "C" {
        fn mmap(
            addr: *mut c_void,
            len: usize,
            prot: i32,
            flags: i32,
            fd: i32,
            offset: i64,
        ) -> *mut c_void;
        fn munmap(addr: *mut c_void, len: usize) -> i32;
        fn mprotect(addr: *mut c_void, len: usize, prot: i32) -> i32;
    }

    pub(super) fn alloc_aligned_2gib() -> Result<(NonNull<u8>, usize), String> {
        let reserve_len = BLOCK_ALIGN + MAP_LEN;
        let map_failed = usize::MAX as *mut c_void;
        // Prefer `MAP_NORESERVE` so swapless Linux runners under heuristic
        // overcommit do not reject the untouched 2 GiB arena or `fork()` calls,
        // and trim the unaligned prefix/suffix immediately so steady-state
        // virtual size is 2 GiB rather than 4 GiB.
        let raw = unsafe {
            mmap(
                ptr::null_mut(),
                reserve_len,
                PROT_READ | PROT_WRITE,
                MAP_PRIVATE | MAP_ANON | MAP_NORESERVE,
                -1,
                0,
            )
        };
        if raw != map_failed && !raw.is_null() {
            let raw_addr = raw.addr();
            let aligned_addr = (raw_addr + (BLOCK_ALIGN - 1)) & !(BLOCK_ALIGN - 1);
            if aligned_addr > raw_addr {
                unsafe {
                    let _ = munmap(raw, aligned_addr - raw_addr);
                }
            }
            let end_addr = aligned_addr + MAP_LEN;
            let raw_end = raw_addr + reserve_len;
            if raw_end > end_addr {
                unsafe {
                    let _ = munmap(raw.byte_add(end_addr - raw_addr), raw_end - end_addr);
                }
            }
            let ptr = NonNull::new(raw.with_addr(aligned_addr).cast::<u8>())
                .ok_or_else(|| "mmap returned a null aligned block".to_owned())?;
            return Ok((ptr, MAP_LEN));
        }

        // Fallback for strict no-overcommit kernels (`vm.overcommit_memory = 2`)
        // where a 6 GiB writable reservation was rejected: reserve `PROT_NONE`,
        // unmap the 4 GiB alignment slack first, then commit only 2 GiB.
        let reserved = unsafe {
            mmap(
                ptr::null_mut(),
                reserve_len,
                PROT_NONE,
                MAP_PRIVATE | MAP_ANON,
                -1,
                0,
            )
        };
        if reserved == map_failed || reserved.is_null() {
            return Err(format!(
                "cannot reserve raw-transfer parse buffer: {}",
                std::io::Error::last_os_error()
            ));
        }
        let raw_addr = reserved.addr();
        let aligned_addr = (raw_addr + (BLOCK_ALIGN - 1)) & !(BLOCK_ALIGN - 1);
        if aligned_addr > raw_addr {
            unsafe {
                let _ = munmap(reserved, aligned_addr - raw_addr);
            }
        }
        let end_addr = aligned_addr + MAP_LEN;
        let raw_end = raw_addr + reserve_len;
        if raw_end > end_addr {
            unsafe {
                let _ = munmap(reserved.byte_add(end_addr - raw_addr), raw_end - end_addr);
            }
        }
        let aligned_ptr = reserved.with_addr(aligned_addr);
        if unsafe { mprotect(aligned_ptr, MAP_LEN, PROT_READ | PROT_WRITE) } != 0 {
            let err = std::io::Error::last_os_error();
            unsafe {
                let _ = munmap(aligned_ptr, MAP_LEN);
            }
            return Err(format!("cannot commit raw-transfer parse buffer: {err}"));
        }
        let ptr = NonNull::new(aligned_ptr.cast::<u8>())
            .ok_or_else(|| "mmap returned a null aligned block".to_owned())?;
        Ok((ptr, MAP_LEN))
    }

    pub(super) unsafe fn free_aligned_2gib(ptr: NonNull<u8>, len: usize) {
        unsafe {
            let _ = munmap(ptr.as_ptr().cast(), len);
        }
    }
}

enum Backing {
    #[cfg(all(
        any(
            target_os = "macos",
            all(
                target_os = "linux",
                any(target_arch = "x86_64", target_arch = "aarch64")
            )
        ),
        target_pointer_width = "64",
        target_endian = "little"
    ))]
    Mmap { ptr: NonNull<u8>, len: usize },
    #[cfg(not(all(
        any(
            target_os = "macos",
            all(
                target_os = "linux",
                any(target_arch = "x86_64", target_arch = "aarch64")
            )
        ),
        target_pointer_width = "64",
        target_endian = "little"
    )))]
    Fallback(Mutex<Option<Allocator>>),
}

/// Backing memory of one fixed-size raw-transfer arena, shared via `Arc`
/// between the Rust pool and any external `ArrayBuffer` handed to V8 so the
/// mapping is unmapped once both sides let go.
pub(crate) struct RawAllocation {
    block: NonNull<u8>,
    #[cfg_attr(not(any(feature = "in-process-node", test)), allow(dead_code))]
    id: u32,
    backing: Backing,
}

// SAFETY: `RawAllocation` owns an isolated virtual address range and only
// unmaps it in `Drop` when the last `Arc<RawAllocation>` drops.
unsafe impl Send for RawAllocation {}
unsafe impl Sync for RawAllocation {}

impl Drop for RawAllocation {
    fn drop(&mut self) {
        match &mut self.backing {
            #[cfg(all(
                any(
                    target_os = "macos",
                    all(
                        target_os = "linux",
                        any(target_arch = "x86_64", target_arch = "aarch64")
                    )
                ),
                target_pointer_width = "64",
                target_endian = "little"
            ))]
            Backing::Mmap { ptr, len } => unsafe {
                sys_mmap::free_aligned_2gib(*ptr, *len);
            },
            #[cfg(not(all(
                any(
                    target_os = "macos",
                    all(
                        target_os = "linux",
                        any(target_arch = "x86_64", target_arch = "aarch64")
                    )
                ),
                target_pointer_width = "64",
                target_endian = "little"
            )))]
            Backing::Fallback(retired) => {
                drop(lock(retired).take());
            }
        }
    }
}

struct RawSlot {
    allocator: ManuallyDrop<Allocator>,
    allocation: Arc<RawAllocation>,
}

// SAFETY: An unborrowed `RawSlot` has exclusive ownership of its `Allocator`
// chunk and no live references into its arena.
unsafe impl Send for RawSlot {}

impl RawSlot {
    fn try_new(id: u32) -> Result<Self, String> {
        #[cfg(all(
            any(
                target_os = "macos",
                all(
                    target_os = "linux",
                    any(target_arch = "x86_64", target_arch = "aarch64")
                )
            ),
            target_pointer_width = "64",
            target_endian = "little"
        ))]
        {
            let (block, len) = sys_mmap::alloc_aligned_2gib()?;
            let layout = Layout::from_size_align(BLOCK_SIZE, Allocator::RAW_MIN_ALIGN)
                .map_err(|err| err.to_string())?;
            // SAFETY: `block..block + BLOCK_SIZE` lies inside our writable 2 GiB
            // mapping aligned on 4 GiB, and `ManuallyDrop` prevents `Allocator`
            // from calling `System.dealloc`.
            let allocator = ManuallyDrop::new(unsafe {
                Allocator::from_raw_parts(block, BLOCK_SIZE, block, layout)
            });
            // SAFETY: `ACTIVE_SIZE` is within the chunk and before `ChunkFooter`.
            unsafe {
                allocator.set_cursor_ptr(block.add(ACTIVE_SIZE));
            }
            let allocation = Arc::new(RawAllocation {
                block,
                id,
                backing: Backing::Mmap { ptr: block, len },
            });
            Ok(Self {
                allocator,
                allocation,
            })
        }

        #[cfg(not(all(
            any(
                target_os = "macos",
                all(
                    target_os = "linux",
                    any(target_arch = "x86_64", target_arch = "aarch64")
                )
            ),
            target_pointer_width = "64",
            target_endian = "little"
        )))]
        {
            let allocator = Allocator::new_fixed_size()
                .ok_or_else(|| "cannot allocate raw-transfer parse buffer".to_owned())?;
            let probe = allocator.alloc_str("x").as_ptr();
            let block = NonNull::new(unsafe { probe.cast_mut().sub(probe.addr() % BLOCK_ALIGN) })
                .ok_or_else(|| "fixed-size allocator returned null block".to_owned())?;
            unsafe {
                allocator.set_cursor_ptr(block.add(ACTIVE_SIZE));
            }
            let allocation = Arc::new(RawAllocation {
                block,
                id,
                backing: Backing::Fallback(Mutex::new(None)),
            });
            Ok(Self {
                allocator: ManuallyDrop::new(allocator),
                allocation,
            })
        }
    }

    fn reset(&mut self) {
        // SAFETY: No references into the arena exist when resetting a returned slot,
        // and `ACTIVE_SIZE` is within the chunk right below `RawTransferMetadata`.
        unsafe {
            self.allocator
                .set_cursor_ptr(self.allocation.block.add(ACTIVE_SIZE));
        }
    }
}

impl Drop for RawSlot {
    fn drop(&mut self) {
        #[cfg(not(all(
            any(
                target_os = "macos",
                all(
                    target_os = "linux",
                    any(target_arch = "x86_64", target_arch = "aarch64")
                )
            ),
            target_pointer_width = "64",
            target_endian = "little"
        )))]
        {
            let Backing::Fallback(retired) = &self.allocation.backing;
            // Move the `Allocator` into `RawAllocation` so its backing memory
            // frees only when all Rust and JS `Arc<RawAllocation>` handles drop.
            let owned = unsafe { ManuallyDrop::take(&mut self.allocator) };
            *lock(retired) = Some(owned);
        }
    }
}

/// Reusable pool of fixed-size raw-transfer arenas scoped to one JS `Env`
/// (thread) so sequential lint runs, autofix passes, and persistent-worker
/// requests reuse arenas without accumulating multi-GiB mappings.
pub(crate) struct SharedRawPool {
    idle: Mutex<Vec<RawSlot>>,
    next_id: AtomicU32,
}

impl SharedRawPool {
    #[cfg_attr(not(any(feature = "in-process-node", test)), allow(dead_code))]
    pub(crate) fn new() -> Self {
        Self {
            idle: Mutex::new(Vec::new()),
            next_id: AtomicU32::new(0),
        }
    }

    fn acquire(&self, count: usize) -> Result<Vec<RawSlot>, String> {
        let mut acquired = Vec::with_capacity(count);
        {
            let mut idle = lock(&self.idle);
            while acquired.len() < count {
                let Some(mut slot) = idle.pop() else {
                    break;
                };
                slot.reset();
                acquired.push(slot);
            }
        }
        while acquired.len() < count {
            let id = self.next_id.fetch_add(1, Ordering::Relaxed);
            match RawSlot::try_new(id) {
                Ok(slot) => acquired.push(slot),
                Err(err) => {
                    self.release(acquired);
                    return Err(err);
                }
            }
        }
        Ok(acquired)
    }

    fn release(&self, mut slots: Vec<RawSlot>) {
        if slots.is_empty() {
            return;
        }
        for slot in &mut slots {
            slot.reset();
        }
        let mut idle = lock(&self.idle);
        idle.append(&mut slots);
        // Keep lowest IDs at the end so `pop()` always hands out 0, 1, ...
        idle.sort_by_key(|slot| Reverse(slot.allocation.id));
    }
}

struct DriverPool {
    slots: Mutex<Vec<RawSlot>>,
    shared: Option<Arc<SharedRawPool>>,
}

impl DriverPool {
    fn new(count: usize, shared: Option<Arc<SharedRawPool>>) -> Result<Self, String> {
        let slots = match &shared {
            Some(pool) => pool.acquire(count)?,
            None => {
                let mut slots = Vec::with_capacity(count);
                for id in 0..count {
                    slots.push(RawSlot::try_new(id as u32)?);
                }
                slots.reverse();
                slots
            }
        };
        Ok(Self {
            slots: Mutex::new(slots),
            shared,
        })
    }

    fn get(&self) -> RawGuard<'_> {
        let slot = lock(&self.slots)
            .pop()
            .expect("DriverPool::get called with no available slot");
        RawGuard {
            slot: ManuallyDrop::new(slot),
            pool: self,
        }
    }
}

impl Drop for DriverPool {
    fn drop(&mut self) {
        let slots = std::mem::take(&mut *lock(&self.slots));
        if let Some(shared) = &self.shared {
            shared.release(slots);
        }
    }
}

pub(crate) struct RawGuard<'a> {
    slot: ManuallyDrop<RawSlot>,
    pool: &'a DriverPool,
}

impl std::fmt::Debug for RawGuard<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RawGuard")
            .field("id", &self.slot.allocation.id)
            .finish_non_exhaustive()
    }
}

impl Deref for RawGuard<'_> {
    type Target = Allocator;

    fn deref(&self) -> &Allocator {
        &self.slot.allocator
    }
}

#[cfg_attr(not(any(feature = "in-process-node", test)), allow(dead_code))]
impl RawGuard<'_> {
    pub(crate) fn id(&self) -> u32 {
        self.slot.allocation.id
    }

    pub(crate) fn block(&self) -> *mut u8 {
        self.slot.allocation.block.as_ptr()
    }

    #[cfg(feature = "in-process-node")]
    pub(crate) fn allocation(&self) -> &Arc<RawAllocation> {
        &self.slot.allocation
    }
}

impl Drop for RawGuard<'_> {
    fn drop(&mut self) {
        // SAFETY: `self.slot` is initialized and only taken here in `Drop`.
        let mut slot = unsafe { ManuallyDrop::take(&mut self.slot) };
        slot.reset();
        lock(&self.pool.slots).push(slot);
    }
}

pub(crate) type Parsed = Result<RawGuard<'static>, Failure>;

struct Queue {
    jobs: Vec<Job>,
    /// The next file a parser thread takes.
    next: usize,
    /// Allocators no thread, waiting result or JS holds.
    available: usize,
    /// Results in file order: `results[0]` is file `consumed`.
    results: VecDeque<Option<Parsed>>,
    consumed: usize,
    /// The allocator of the file JS is linting.
    current: Option<RawGuard<'static>>,
    /// True once no further jobs will be pushed into `jobs`.
    input_closed: bool,
    closed: bool,
    /// Parser threads that have not exited. Once none is left, a result
    /// still missing will never come.
    running: usize,
}

pub(crate) struct Driver {
    // Field order matters: `queue` holds guards that borrow `pool`, and
    // fields drop in declaration order.
    queue: Mutex<Queue>,
    changed: Condvar,
    threads: Mutex<Vec<JoinHandle<()>>>,
    sent_slots: AtomicU64,
    sent_overflow: Mutex<HashSet<u32>>,
    /// Boxed so the guards' `&'static` borrows stay valid while it is owned
    /// here; freed by `close` once no guard is left.
    pool: Mutex<Option<Box<DriverPool>>>,
}

/// Counts a parser thread out of `Queue::running` when it ends, normally or
/// by a panic, and wakes `next` so it never waits on a thread that is gone.
struct ThreadExit<'a>(&'a Driver);

impl Drop for ThreadExit<'_> {
    fn drop(&mut self) {
        lock(&self.0.queue).running -= 1;
        self.0.changed.notify_all();
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl Driver {
    #[cfg_attr(feature = "in-process-node", allow(dead_code))]
    pub(crate) fn start(jobs: Vec<Job>) -> Result<Arc<Self>, String> {
        Self::start_with_pool(jobs, None)
    }

    pub(crate) fn start_with_pool(
        jobs: Vec<Job>,
        shared_pool: Option<Arc<SharedRawPool>>,
    ) -> Result<Arc<Self>, String> {
        let threads = if jobs.is_empty() {
            0
        } else {
            std::thread::available_parallelism()
                .map_or(1, std::num::NonZero::get)
                .min(MAX_THREADS)
                .min(jobs.len())
                .max(1)
        };
        let buffers = match jobs.len() {
            0 => 0,
            1 => 1,
            _ => threads + SPARE_BUFFERS,
        };
        Self::start_inner(jobs, threads, buffers, true, shared_pool)
    }

    /// Starts a parser driver whose jobs are fed dynamically via [`Self::push`]
    /// until [`Self::finish_input`] is called, reusing one allocator pool and
    /// background parser thread across all dynamically claimed batches.
    #[cfg_attr(feature = "in-process-node", allow(dead_code))]
    pub(crate) fn start_streaming() -> Result<Arc<Self>, String> {
        Self::start_streaming_with_pool(false, None)
    }

    pub(crate) fn start_streaming_with_pool(
        single_buffer: bool,
        shared_pool: Option<Arc<SharedRawPool>>,
    ) -> Result<Arc<Self>, String> {
        let threads = std::thread::available_parallelism()
            .map_or(1, std::num::NonZero::get)
            .clamp(1, MAX_THREADS);
        let buffers = if single_buffer {
            1
        } else {
            threads + SPARE_BUFFERS
        };
        Self::start_inner(Vec::new(), threads, buffers, false, shared_pool)
    }

    #[cfg_attr(not(any(feature = "in-process-node", test)), allow(dead_code))]
    pub(crate) fn mark_slot_sent(&self, id: u32) -> bool {
        if id < 64 {
            let mask = 1u64 << id;
            (self.sent_slots.fetch_or(mask, Ordering::AcqRel) & mask) != 0
        } else {
            !lock(&self.sent_overflow).insert(id)
        }
    }

    fn start_inner(
        jobs: Vec<Job>,
        threads: usize,
        buffers: usize,
        input_closed: bool,
        shared_pool: Option<Arc<SharedRawPool>>,
    ) -> Result<Arc<Self>, String> {
        debug_assert!(buffers <= PARSER_BUFFERS);
        let pool = Box::new(DriverPool::new(buffers, shared_pool)?);
        // SAFETY: the pool is boxed and only freed by `close` (or dropped
        // after `queue`) once every thread exited and every guard dropped.
        let pool_ref: &'static DriverPool = unsafe { &*ptr::from_ref(pool.as_ref()) };
        let driver = Arc::new(Self {
            queue: Mutex::new(Queue {
                jobs,
                next: 0,
                available: buffers,
                results: VecDeque::new(),
                consumed: 0,
                current: None,
                input_closed,
                closed: false,
                running: threads,
            }),
            changed: Condvar::new(),
            threads: Mutex::new(Vec::new()),
            sent_slots: AtomicU64::new(0),
            sent_overflow: Mutex::new(HashSet::new()),
            pool: Mutex::new(Some(pool)),
        });
        for _ in 0..threads {
            let worker = Arc::clone(&driver);
            let spawned = std::thread::Builder::new()
                .name("lintrs-parse".to_owned())
                .spawn(move || {
                    // Counts the thread out however it ends, panics included.
                    let _exit = ThreadExit(&worker);
                    worker.parse_files(pool_ref);
                });
            match spawned {
                Ok(handle) => lock(&driver.threads).push(handle),
                Err(error) => {
                    lock(&driver.queue).running -= 1;
                    driver.close();
                    return Err(format!("cannot start a parser thread: {error}"));
                }
            }
        }
        Ok(driver)
    }

    /// Appends another batch of files to parse on a streaming driver.
    pub(crate) fn push(&self, mut new_jobs: Vec<Job>) -> Result<(), String> {
        let mut queue = lock(&self.queue);
        if queue.closed || queue.input_closed {
            return Err("the parser input is closed".to_owned());
        }
        if new_jobs.is_empty() {
            return Ok(());
        }
        queue.jobs.append(&mut new_jobs);
        drop(queue);
        self.changed.notify_all();
        Ok(())
    }

    /// Marks the streaming driver's input complete so `next()` returns `None`
    /// after all pushed files are consumed.
    pub(crate) fn finish_input(&self) {
        let mut queue = lock(&self.queue);
        queue.input_closed = true;
        drop(queue);
        self.changed.notify_all();
    }

    fn parse_files(&self, pool: &'static DriverPool) {
        loop {
            {
                let mut queue = lock(&self.queue);
                loop {
                    if queue.closed || (queue.input_closed && queue.next >= queue.jobs.len()) {
                        return;
                    }
                    if queue.available > 0 && queue.next < queue.jobs.len() {
                        break;
                    }
                    queue = self.changed.wait(queue).unwrap_or_else(|e| e.into_inner());
                }
                queue.available -= 1;
            }
            // Take an allocator before claiming a file, so the earliest file
            // not yet parsed always goes to a thread that can parse it. Unix
            // pools hold an allocator for every permit; on Windows the pool
            // may hold fewer, and `get` waits for one.
            let guard = pool.get();
            let (index, path, text, module_type, early_errors) = {
                let mut queue = lock(&self.queue);
                if queue.closed || queue.next >= queue.jobs.len() {
                    let done = queue.closed || queue.input_closed;
                    queue.available += 1;
                    drop(queue);
                    drop(guard);
                    self.changed.notify_all();
                    if done {
                        return;
                    }
                    continue;
                }
                let index = queue.next;
                queue.next += 1;
                let job = &mut queue.jobs[index];
                (
                    index,
                    job.path.clone(),
                    job.text.take(),
                    job.source_type,
                    job.early_errors,
                )
            };
            // Tests: a panic outside `parse_into`, which nothing catches.
            #[cfg(test)]
            assert!(
                !path.ends_with("panic-in-driver"),
                "parser thread panicked on purpose"
            );
            // A panic must still leave a result, or JS would wait on it forever.
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                parse_into(&guard, &path, text.as_deref(), module_type, early_errors)
            }))
            .unwrap_or_else(|_| {
                Err(Failure::Read(format!(
                    "{}: oxc panicked while parsing",
                    path.display()
                )))
            });
            let parsed = match result {
                Ok(()) => Ok(guard),
                Err(failure) => {
                    drop(guard);
                    Err(failure)
                }
            };
            let mut queue = lock(&self.queue);
            if parsed.is_err() {
                queue.available += 1;
            }
            if queue.closed {
                drop(queue);
                drop(parsed);
                self.changed.notify_all();
                return;
            }
            let slot = index - queue.consumed;
            while queue.results.len() <= slot {
                queue.results.push_back(None);
            }
            queue.results[slot] = Some(parsed);
            drop(queue);
            self.changed.notify_all();
        }
    }

    /// The next file's result, in order (`None` after the last); releases
    /// the previous file's allocator.
    pub(crate) fn next(&self) -> Result<Option<Parsed>, String> {
        let mut queue = lock(&self.queue);
        if queue.current.take().is_some() {
            queue.available += 1;
            self.changed.notify_all();
        }
        loop {
            if queue.closed {
                return Err("the parser is closed".to_owned());
            }
            if let Some(Some(_)) = queue.results.front() {
                let parsed = queue.results.pop_front().flatten();
                queue.consumed += 1;
                return Ok(parsed);
            }
            if queue.consumed >= queue.jobs.len() && queue.input_closed {
                return Ok(None);
            }
            // Every parser thread exited, and this file has no result: it
            // never will (a thread panicked outside `parse_into`).
            if queue.running == 0 {
                let path = queue.jobs.get(queue.consumed).map_or_else(
                    || "<stream>".to_owned(),
                    |job| job.path.display().to_string(),
                );
                return Err(format!("{path}: the parser thread stopped"));
            }
            queue = self.changed.wait(queue).unwrap_or_else(|e| e.into_inner());
        }
    }

    /// Keeps the allocator of the file JS is linting until the next call to
    /// [`Self::next`] (or [`Self::close`]).
    pub(crate) fn hold(&self, guard: RawGuard<'static>) {
        let mut queue = lock(&self.queue);
        if queue.closed {
            queue.available += 1;
            drop(queue);
            drop(guard);
            return;
        }
        let previous = queue.current.replace(guard);
        debug_assert!(previous.is_none());
    }

    /// Stops the threads and frees every allocator. Idempotent.
    pub(crate) fn close(&self) {
        let pending = {
            let mut queue = lock(&self.queue);
            queue.closed = true;
            let current = queue.current.take();
            let results = std::mem::take(&mut queue.results);
            (current, results)
        };
        drop(pending);
        self.changed.notify_all();
        let threads = std::mem::take(&mut *lock(&self.threads));
        for thread in threads {
            let _ = thread.join();
        }
        // Every guard is gone: the threads exited, and the queue holds none.
        drop(lock(&self.pool).take());
    }
}

/// Where a diagnostic points: its primary label, else its last one (the
/// redeclaration of a redeclared name, say), as a byte offset.
fn diagnostic_offset(labels: &[LabeledSpan]) -> Option<u32> {
    labels
        .iter()
        .find(|label| label.primary())
        .or_else(|| labels.last())
        .map(LabeledSpan::offset)
}

/// The first error in the source, as ESLint's parsers stop at the first one.
fn syntax_error(text: &str, diagnostics: &[OxcDiagnostic]) -> SyntaxError {
    let (message, offset) = diagnostics
        .iter()
        .map(|diagnostic| (diagnostic, diagnostic_offset(&diagnostic.labels)))
        .min_by_key(|(_, offset)| offset.unwrap_or(u32::MAX))
        .map_or(
            (String::from("Unknown parsing error"), 0),
            |(diagnostic, offset)| (diagnostic.message.to_string(), offset.unwrap_or(0)),
        );
    let mut offset = (offset as usize).min(text.len());
    while !text.is_char_boundary(offset) {
        offset -= 1;
    }
    let position = LineIndex::with_js_line_terminators(text, true).position(offset);
    SyntaxError {
        message,
        line: position.line,
        column: position.column + 1,
    }
}

/// Copies `text` into `allocator` without its BOM, returning the copy and
/// whether there was one. ESLint parses the text without its BOM
/// (`sourceCode.hasBOM` says whether there was one), so a hashbang after a
/// BOM still parses. The source text goes in first: the runtime expects it
/// after every other string in the buffer, and the allocator bumps downwards.
fn copy_source<'a>(allocator: &'a Allocator, text: &str) -> (&'a str, bool) {
    let has_bom = text.starts_with(BOM);
    let source = allocator.alloc_str(&text[if has_bom { BOM.len() } else { 0 }..]);
    (source, has_bom)
}

/// Parses `text` (or, without one, `path` read from disk) into `allocator`
/// and writes the raw-transfer metadata the runtime reads (offset of
/// `Program`, tokens, TS/JSX/BOM flags).
fn parse_into(
    allocator: &Allocator,
    path: &Path,
    text: Option<&str>,
    module_type: Option<ModuleType>,
    early_errors: bool,
) -> Result<(), Failure> {
    let (source_text, has_bom) = match text {
        Some(text) => copy_source(allocator, text),
        None => {
            // Read into a temporary freed as soon as it is copied in, so a
            // parser thread never holds a file twice.
            let read = std::fs::read_to_string(path)
                .map_err(|error| Failure::Read(format!("{}: {error}", path.display())))?;
            copy_source(allocator, &read)
        }
    };
    let mut source_type = SourceType::from_path(path)
        .map_err(|error| Failure::Read(format!("{}: {error}", path.display())))?;
    // As oxlint's loader: JS files parse with JSX enabled.
    if source_type.is_javascript() {
        source_type = source_type.with_jsx(true);
    }
    source_type = match module_type {
        Some(ModuleType::Module) => source_type.with_module(true),
        Some(ModuleType::Script) => source_type.with_script(true),
        Some(ModuleType::Commonjs) => source_type.with_commonjs(true),
        None => source_type,
    };
    let ret = Parser::new(allocator, source_text, source_type)
        .with_options(ParseOptions {
            parse_regular_expression: true,
            allow_return_outside_function: true,
            ..ParseOptions::default()
        })
        .with_config(RuntimeParserConfig::new(true))
        .parse();
    if !ret.diagnostics.is_empty() {
        return Err(Failure::Syntax(syntax_error(source_text, &ret.diagnostics)));
    }
    let program = allocator.alloc(ret.program);
    if early_errors {
        let semantic = SemanticBuilder::new_compiler().build(program);
        if !semantic.diagnostics.is_empty() {
            let diagnostics = semantic.diagnostics.into_vec();
            return Err(Failure::Syntax(syntax_error(source_text, &diagnostics)));
        }
    }
    let mut tokens = ret.tokens;

    // The runtime reports a hashbang as a comment, as ESLint does.
    if let Some(hashbang) = &program.hashbang {
        let comment = Comment::new(hashbang.span.start, hashbang.span.end, CommentKind::Line);
        program.comments.insert(0, comment);
    }
    let span_converter = Utf8ToUtf16::new(program.source_text);
    let (tokens_offset, tokens_len) = if tokens.is_empty() {
        (0, 0)
    } else {
        update_tokens_as_js(&mut tokens, program, &span_converter);
        (tokens.as_ptr() as u32, tokens.len() as u32)
    };
    span_converter.convert_program(program);
    // The runtime uses each comment's `content` byte as its "deserialized" flag.
    if let Some(mut converter) = span_converter.converter() {
        for comment in &mut program.comments {
            converter.convert_span(&mut comment.span);
            comment.content = CommentContent::None;
        }
    } else {
        for comment in &mut program.comments {
            comment.content = CommentContent::None;
        }
    }
    // Offsets within the buffer are the bottom 32 bits of pointers, since
    // blocks are aligned on 4 GiB.
    let program_ptr = ptr::from_ref(program).cast::<u8>().cast_mut();
    let program_offset_usize = program_ptr.addr() % BLOCK_ALIGN;
    let program_offset = program_offset_usize as u32;

    // SAFETY: the allocator's block starts at the `BLOCK_ALIGN` boundary
    // below `program_ptr` and reserves the 16 bytes at `ACTIVE_SIZE` for
    // `RawTransferMetadata`.
    unsafe {
        let block = program_ptr.sub(program_offset_usize);
        block
            .add(DATA_OFFSET_POS)
            .cast::<u32>()
            .write(program_offset);
        block
            .add(TOKENS_OFFSET_POS)
            .cast::<u32>()
            .write(tokens_offset);
        block.add(TOKENS_LEN_POS).cast::<u32>().write(tokens_len);
        block
            .add(IS_TS_FLAG_POS)
            .write(u8::from(source_type.is_typescript()));
        block
            .add(IS_JSX_FLAG_POS)
            .write(u8::from(source_type.is_jsx()));
        block.add(HAS_BOM_FLAG_POS).write(u8::from(has_bom));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use oxc_allocator::AllocatorPool;

    use super::*;

    #[test]
    fn layout_matches_the_allocator() {
        let pool = AllocatorPool::new_fixed_size(1);
        let allocator = pool.get();
        // SAFETY: the allocator comes from a fixed-size pool.
        let metadata = unsafe { allocator.fixed_size_metadata_ptr() }.addr().get();
        // The allocator's metadata follows the buffer JS sees, in a block
        // aligned on `BLOCK_ALIGN`.
        assert_eq!(metadata % BLOCK_ALIGN, BUFFER_SIZE);
        // Allocation starts just below `RawTransferMetadata`.
        let byte = allocator.alloc_str("x").as_ptr().addr();
        assert_eq!(byte % BLOCK_ALIGN, ACTIVE_SIZE - 1);
        assert_eq!(ACTIVE_SIZE + 16, BUFFER_SIZE);
    }

    /// The runtime's own copy of each constant (vendor/oxlint-runtime/runtime.js).
    #[test]
    fn layout_matches_the_vendored_runtime() {
        let runtime = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("vendor/oxlint-runtime/runtime.js"),
        )
        .unwrap();
        for (name, value) in layout() {
            let declaration = format!("const {name} = ");
            let start = runtime
                .find(&declaration)
                .unwrap_or_else(|| panic!("the runtime does not declare {name}"))
                + declaration.len();
            let literal: String = runtime[start..]
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '_' || *c == ' ' || *c == '<')
                .collect();
            let runtime_value = match literal.split_once("<<") {
                Some((base, shift)) => {
                    base.trim().parse::<u64>().unwrap() << shift.trim().parse::<u64>().unwrap()
                }
                None => literal.trim().parse::<u64>().unwrap(),
            };
            assert_eq!(runtime_value, value, "{name}");
        }
    }

    /// Every oxc crate must be the release the runtime was built for: one
    /// crate on another release could lay out AST nodes differently.
    #[test]
    fn every_oxc_crate_is_the_runtime_release() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        let upstream: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(root.join("vendor/oxlint-runtime/build/upstream.json"))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(upstream["oxcCrates"], OXC_VERSION);
        let lock = std::fs::read_to_string(root.join("Cargo.lock")).unwrap();
        let mut checked = 0;
        let mut lines = lock.lines();
        while let Some(line) = lines.next() {
            let Some(name) = line.strip_prefix("name = \"oxc_") else {
                continue;
            };
            let name = name.trim_end_matches('"');
            let version = lines
                .next()
                .unwrap()
                .trim_start_matches("version = ")
                .trim_matches('"');
            // oxc_index is versioned on its own.
            if name == "index" {
                continue;
            }
            assert_eq!(version, OXC_VERSION, "oxc_{name}");
            checked += 1;
        }
        assert!(checked >= 6);
    }

    fn parse_error(name: &str, source: &str, early_errors: bool) -> Option<SyntaxError> {
        parse_error_as(name, source, None, early_errors)
    }

    fn parse_error_as(
        name: &str,
        source: &str,
        module_type: Option<ModuleType>,
        early_errors: bool,
    ) -> Option<SyntaxError> {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(name);
        std::fs::write(&path, source).unwrap();
        let pool = AllocatorPool::new_fixed_size(1);
        let allocator = pool.get();
        match parse_into(&allocator, &path, None, module_type, early_errors) {
            Ok(()) => None,
            Err(Failure::Syntax(error)) => Some(error),
            Err(Failure::Read(message)) => panic!("{message}"),
        }
    }

    #[test]
    fn parse_into_accepts_in_memory_text_without_reading_disk() {
        let dir = tempfile::tempdir().unwrap();
        let unsaved = dir.path().join("unsaved.ts");
        let pool = AllocatorPool::new_fixed_size(1);
        let allocator = pool.get();
        assert!(
            parse_into(
                &allocator,
                &unsaved,
                Some("export const x = 1;\n"),
                None,
                false
            )
            .is_ok()
        );
        match parse_into(&allocator, &unsaved, Some("const = ;\n"), None, false) {
            Err(Failure::Syntax(syntax)) => assert_eq!(syntax.line, 1),
            Err(Failure::Read(message)) => panic!("unexpected read failure: {message}"),
            Ok(()) => panic!("expected a syntax error"),
        }
        // Without text, a missing file is a read failure.
        assert!(matches!(
            parse_into(&allocator, &unsaved, None, None, false),
            Err(Failure::Read(_))
        ));
    }

    #[test]
    fn syntax_errors_point_at_the_first_error_in_eslint_positions() {
        let error = parse_error("a.js", "let a = 1;\n  const = 2;\n", false).unwrap();
        assert_eq!((error.line, error.column), (2, 9));
        // The BOM is not part of the text ESLint parses; columns count UTF-16 units.
        let error = parse_error("a.ts", "\u{feff}const s = '😀😀'; const = 2;\n", false).unwrap();
        assert_eq!((error.line, error.column), (1, 25));
        let error = parse_error(
            "a.js",
            "\u{feff}#!/usr/bin/env node\r\nx;\r\n  const = 2;\n",
            false,
        )
        .unwrap();
        assert_eq!((error.line, error.column), (3, 9));
        assert_eq!(
            parse_error("a.js", "\u{feff}#!/usr/bin/env node\nx;\n", false),
            None
        );
    }

    #[test]
    fn early_errors_are_parsing_errors_only_when_asked() {
        let source = "let y;\nlet y;\n";
        assert_eq!(parse_error("a.js", source, false), None);
        let error = parse_error("a.js", source, true).unwrap();
        assert_eq!(error.message, "Identifier `y` has already been declared");
        // At the redeclaration, as ESLint's default parser reports it.
        assert_eq!((error.line, error.column), (2, 5));
    }

    #[test]
    fn the_configured_source_type_decides_module_syntax() {
        // Sloppy-mode syntax: valid in a script, a parsing error in a module.
        let sloppy = "with (o) {}\nvar n = 010;\n";
        assert_eq!(
            parse_error_as("a.js", sloppy, Some(ModuleType::Script), true),
            None
        );
        assert_eq!(
            parse_error_as("a.js", sloppy, Some(ModuleType::Commonjs), true),
            None
        );
        let error = parse_error_as("a.js", sloppy, Some(ModuleType::Module), true).unwrap();
        assert_eq!((error.line, error.column), (1, 1));
        // `import` is only valid in a module, whatever the extension.
        let module = "import x from 'x';\nx;\n";
        assert_eq!(
            parse_error_as("a.cjs", module, Some(ModuleType::Module), true),
            None
        );
        assert!(parse_error_as("a.js", module, Some(ModuleType::Script), true).is_some());
        // CommonJS allows a top-level `return`.
        assert_eq!(
            parse_error_as("a.js", "return;\n", Some(ModuleType::Commonjs), true),
            None
        );
    }

    #[test]
    fn a_parser_thread_that_dies_without_a_result_fails_next_instead_of_hanging() {
        let dir = tempfile::tempdir().unwrap();
        let mut files = jobs(dir.path(), 4);
        let panicking = dir.path().join("panic-in-driver");
        std::fs::write(&panicking, "x;\n").unwrap();
        files.insert(
            1,
            Job {
                path: panicking,
                source_type: None,
                early_errors: false,
                text: None,
            },
        );
        let driver = Driver::start(files).unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        let waiter = Arc::clone(&driver);
        std::thread::spawn(move || {
            let first = matches!(waiter.next(), Ok(Some(Ok(_))));
            let second = waiter.next().map(|_| ()).unwrap_err();
            sender.send((first, second)).unwrap();
        });
        let (first, second) = receiver
            .recv_timeout(std::time::Duration::from_secs(30))
            .expect("next() hung after the parser thread panicked");
        assert!(first);
        assert!(second.contains("panic-in-driver"), "{second}");
        assert!(second.contains("parser thread stopped"), "{second}");
        driver.close();
    }

    /// Files whose index `i` is odd fail to parse on line `i`; even ones parse.
    fn jobs(dir: &Path, count: usize) -> Vec<Job> {
        (0..count)
            .map(|index| {
                let path = dir.join(format!("{index}.ts"));
                let source = if index % 2 == 0 {
                    format!("export const value{index} = {index};\n")
                } else {
                    format!("{}const = ;\n", "\n".repeat(index - 1))
                };
                std::fs::write(&path, source).unwrap();
                Job {
                    path,
                    source_type: None,
                    early_errors: false,
                    text: None,
                }
            })
            .collect()
    }

    #[test]
    fn driver_returns_every_file_in_order() {
        let dir = tempfile::tempdir().unwrap();
        let driver = Driver::start(jobs(dir.path(), 40)).unwrap();
        for index in 0..40 {
            match driver.next().unwrap() {
                Some(Ok(guard)) => {
                    assert_eq!(index % 2, 0, "file {index}");
                    driver.hold(guard);
                }
                Some(Err(Failure::Syntax(error))) => {
                    assert_eq!(index % 2, 1, "file {index}");
                    assert_eq!(error.line as usize, index, "file {index}");
                }
                Some(Err(Failure::Read(message))) => panic!("{message}"),
                None => panic!("missing file {index}"),
            }
        }
        assert!(driver.next().unwrap().is_none());
        driver.close();
    }

    #[test]
    fn closing_mid_run_stops_the_threads_and_frees_the_pool() {
        let dir = tempfile::tempdir().unwrap();
        let mut files = jobs(dir.path(), 200);
        files.insert(
            3,
            Job {
                path: dir.path().join("missing.ts"),
                source_type: None,
                early_errors: false,
                text: None,
            },
        );
        let driver = Driver::start(files).unwrap();
        let mut read_failures = 0;
        for _ in 0..5 {
            match driver.next().unwrap() {
                Some(Ok(guard)) => driver.hold(guard),
                Some(Err(Failure::Read(message))) => {
                    assert!(message.contains("missing.ts"), "{message}");
                    read_failures += 1;
                }
                Some(Err(Failure::Syntax(_))) => {}
                None => unreachable!(),
            }
        }
        assert_eq!(read_failures, 1);
        driver.close();
        assert!(lock(&driver.threads).is_empty());
        assert!(lock(&driver.pool).is_none());
        assert!(driver.next().is_err());
        // Closing again is harmless.
        driver.close();
        // Only this handle is left: the threads let go of theirs.
        assert_eq!(Arc::strong_count(&driver), 1);
    }

    #[test]
    fn streaming_driver_parses_pushed_batches_in_order() {
        let dir = tempfile::tempdir().unwrap();
        let all = jobs(dir.path(), 12);
        let driver = Driver::start_streaming().unwrap();
        let mut iter = all.into_iter();
        let first_batch: Vec<Job> = iter.by_ref().take(5).collect();
        let second_batch: Vec<Job> = iter.collect();
        driver.push(first_batch).unwrap();
        for index in 0..5 {
            match driver.next().unwrap() {
                Some(Ok(guard)) => {
                    assert_eq!(index % 2, 0, "file {index}");
                    driver.hold(guard);
                }
                Some(Err(Failure::Syntax(error))) => {
                    assert_eq!(index % 2, 1, "file {index}");
                    assert_eq!(error.line as usize, index, "file {index}");
                }
                Some(Err(Failure::Read(message))) => panic!("{message}"),
                None => panic!("missing file {index}"),
            }
        }
        driver.push(second_batch).unwrap();
        driver.finish_input();
        for index in 5..12 {
            match driver.next().unwrap() {
                Some(Ok(guard)) => {
                    assert_eq!(index % 2, 0, "file {index}");
                    driver.hold(guard);
                }
                Some(Err(Failure::Syntax(error))) => {
                    assert_eq!(index % 2, 1, "file {index}");
                    assert_eq!(error.line as usize, index, "file {index}");
                }
                Some(Err(Failure::Read(message))) => panic!("{message}"),
                None => panic!("missing file {index}"),
            }
        }
        assert!(driver.next().unwrap().is_none());
        assert!(driver.push(Vec::new()).is_err());
        driver.close();
        assert_eq!(Arc::strong_count(&driver), 1);
    }

    #[test]
    fn streaming_driver_parses_in_memory_text_without_reading_disk() {
        let dir = tempfile::tempdir().unwrap();
        let virtual_path = dir.path().join("virtual.ts");
        let driver = Driver::start_streaming().unwrap();
        driver
            .push(vec![
                Job {
                    path: virtual_path.clone(),
                    source_type: Some(ModuleType::Module),
                    early_errors: false,
                    text: Some("export const ok = 1;\n".to_owned()),
                },
                Job {
                    path: virtual_path,
                    source_type: Some(ModuleType::Module),
                    early_errors: false,
                    text: Some("export const = ;\n".to_owned()),
                },
            ])
            .unwrap();
        driver.finish_input();
        match driver.next().unwrap() {
            Some(Ok(guard)) => driver.hold(guard),
            Some(Err(err)) => panic!("expected parsed virtual file, got err {err:?}"),
            None => panic!("expected parsed virtual file, got None"),
        }
        match driver.next().unwrap() {
            Some(Err(Failure::Syntax(error))) => assert_eq!(error.line, 1),
            Some(Err(err)) => panic!("expected syntax error, got err {err:?}"),
            Some(Ok(_)) => panic!("expected syntax error, got Ok"),
            None => panic!("expected syntax error, got None"),
        }
        assert!(driver.next().unwrap().is_none());
        driver.close();
    }

    #[test]
    fn shared_pool_reuses_arenas_and_sizes_single_file_or_empty_runs_minimally() {
        let shared = Arc::new(SharedRawPool::new());
        // Empty run allocates zero arenas and spawns zero threads.
        let empty = Driver::start_with_pool(Vec::new(), Some(Arc::clone(&shared))).unwrap();
        assert!(empty.next().unwrap().is_none());
        empty.close();
        assert_eq!(lock(&shared.idle).len(), 0);

        // Single-file run allocates only 1 arena (id 0), not 2.
        let dir = tempfile::tempdir().unwrap();
        let single_job = jobs(dir.path(), 1);
        let single = Driver::start_with_pool(single_job, Some(Arc::clone(&shared))).unwrap();
        let first_block = match single.next().unwrap() {
            Some(Ok(guard)) => {
                assert_eq!(guard.id(), 0);
                assert_eq!(guard.block().addr() % BLOCK_ALIGN, 0);
                assert!(!single.mark_slot_sent(guard.id()));
                assert!(single.mark_slot_sent(guard.id()));
                let addr = guard.block().addr();
                single.hold(guard);
                addr
            }
            other => panic!("expected single parsed file, got {other:?}"),
        };
        assert!(single.next().unwrap().is_none());
        single.close();
        assert_eq!(lock(&shared.idle).len(), 1);

        // Single-buffer streaming driver (autofix pass) reuses that exact arena.
        let stream = Driver::start_streaming_with_pool(true, Some(Arc::clone(&shared))).unwrap();
        stream
            .push(vec![Job {
                path: dir.path().join("fix.ts"),
                source_type: Some(ModuleType::Module),
                early_errors: false,
                text: Some("export const fixed = 2;\n".to_owned()),
            }])
            .unwrap();
        stream.finish_input();
        match stream.next().unwrap() {
            Some(Ok(guard)) => {
                assert_eq!(guard.id(), 0);
                assert_eq!(guard.block().addr(), first_block);
                stream.hold(guard);
            }
            other => panic!("expected reused arena, got {other:?}"),
        }
        assert!(stream.next().unwrap().is_none());
        stream.close();
        assert_eq!(lock(&shared.idle).len(), 1);
    }
}
