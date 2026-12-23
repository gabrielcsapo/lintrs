//! Parallel multi-pattern regex matching for flat-config glob evaluation.
//!
//! Compiles pattern sets into one or more [`RegexSet`] batches so matching runs
//! as combined lazy-DFA passes rather than per-pattern sequential checks, and
//! evaluates large file batches across worker threads with [`rayon`].

use std::collections::HashMap;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, LazyLock, RwLock, Weak};

use rayon::prelude::*;
use regex::{RegexSet, RegexSetBuilder};

/// Compiled NFA/DFA size cap per `RegexSet` batch.
const DFA_SIZE_LIMIT: usize = 10 * 1024 * 1024;

/// Capacity of each lazy DFA cache. `regex`'s 2 MiB default overflows when
/// hundreds of glob patterns share one `RegexSet`, causing a sharp fallback to
/// slower NFA simulation; 16 MiB keeps combined config rules on the lazy DFA.
const LAZY_DFA_CACHE_LIMIT: usize = 16 * 1024 * 1024;

/// Maximum patterns per `RegexSet` chunk when the combined set exceeds
/// [`DFA_SIZE_LIMIT`].
const CHUNK_SIZE: usize = 500;

/// Minimum path count before dispatching `match_joined` across Rayon threads.
const PARALLEL_PATH_THRESHOLD: usize = 64;

struct Batch {
    set: RegexSet,
    offset: u32,
}

pub(crate) struct GlobRegexSet {
    batches: Vec<Batch>,
}

/// Weak, so a set is freed with the last config array using it: patterns depend
/// on the files linted, and a long-lived process (`--lsp`, persistent workers)
/// would otherwise keep one for every selection it ever linted.
type SharedEntry = (Box<[String]>, Weak<GlobRegexSet>);

static SHARED_SETS: LazyLock<RwLock<HashMap<u64, Vec<SharedEntry>>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

fn hash_patterns(patterns: &[String]) -> u64 {
    let mut hasher = DefaultHasher::new();
    patterns.hash(&mut hasher);
    hasher.finish()
}

fn build_single_set(chunk: &[String], size_limit: usize) -> Result<RegexSet, regex::Error> {
    RegexSetBuilder::new(chunk)
        .dot_matches_new_line(true)
        .size_limit(size_limit)
        .dfa_size_limit(LAZY_DFA_CACHE_LIMIT)
        .build()
}

fn compile_chunk_recursive(chunk: &[String], offset: usize) -> Result<Vec<Batch>, String> {
    let offset_u32 = u32::try_from(offset).map_err(|_| "Too many glob patterns".to_owned())?;
    if let Ok(set) = build_single_set(chunk, DFA_SIZE_LIMIT) {
        return Ok(vec![Batch {
            set,
            offset: offset_u32,
        }]);
    }
    if chunk.len() <= 1 {
        let set = build_single_set(chunk, DFA_SIZE_LIMIT * 8)
            .map_err(|err| format!("Invalid glob regex at index {offset}: {err}"))?;
        return Ok(vec![Batch {
            set,
            offset: offset_u32,
        }]);
    }
    let mid = chunk.len() / 2;
    let (left, right) = rayon::join(
        || compile_chunk_recursive(&chunk[..mid], offset),
        || compile_chunk_recursive(&chunk[mid..], offset + mid),
    );
    let mut out = left?;
    out.extend(right?);
    Ok(out)
}

impl GlobRegexSet {
    pub(crate) fn compile(patterns: &[String]) -> Result<Self, String> {
        if patterns.is_empty() {
            return Ok(Self {
                batches: vec![Batch {
                    set: RegexSet::empty(),
                    offset: 0,
                }],
            });
        }

        if patterns.len() <= CHUNK_SIZE
            && let Ok(set) = build_single_set(patterns, DFA_SIZE_LIMIT)
        {
            return Ok(Self {
                batches: vec![Batch { set, offset: 0 }],
            });
        }

        // Try one combined DFA first even above CHUNK_SIZE when it fits cleanly.
        if patterns.len() <= CHUNK_SIZE * 2
            && let Ok(set) = build_single_set(patterns, DFA_SIZE_LIMIT)
        {
            return Ok(Self {
                batches: vec![Batch { set, offset: 0 }],
            });
        }

        let chunks: Vec<(usize, &[String])> = patterns.chunks(CHUNK_SIZE).enumerate().collect();
        let compiled: Result<Vec<Vec<Batch>>, String> = chunks
            .par_iter()
            .map(|&(idx, chunk)| compile_chunk_recursive(chunk, idx * CHUNK_SIZE))
            .collect();

        let batches = compiled?.into_iter().flatten().collect();
        Ok(Self { batches })
    }

    /// Returns the process-wide [`GlobRegexSet`] for `patterns` while any thread
    /// holds it, so worker threads with identical config plans share compiled
    /// DFAs without recompiling.
    pub(crate) fn shared(patterns: Vec<String>) -> Result<Arc<Self>, String> {
        fn find(bucket: &[SharedEntry], patterns: &[String]) -> Option<Arc<GlobRegexSet>> {
            bucket
                .iter()
                .find(|(stored, _)| stored.as_ref() == patterns)
                .and_then(|(_, set)| set.upgrade())
        }

        let key = hash_patterns(&patterns);
        if let Ok(guard) = SHARED_SETS.read()
            && let Some(set) = guard.get(&key).and_then(|bucket| find(bucket, &patterns))
        {
            return Ok(set);
        }

        let compiled = Arc::new(Self::compile(&patterns)?);
        if let Ok(mut guard) = SHARED_SETS.write() {
            guard.retain(|_, bucket| {
                bucket.retain(|(_, set)| set.strong_count() > 0);
                !bucket.is_empty()
            });
            let bucket = guard.entry(key).or_default();
            if let Some(set) = find(bucket, &patterns) {
                return Ok(set);
            }
            bucket.push((patterns.into_boxed_slice(), Arc::downgrade(&compiled)));
        }
        Ok(compiled)
    }

    fn match_one(&self, path: &str, out: &mut Vec<u32>) {
        for batch in &self.batches {
            for local_idx in batch.set.matches(path).iter() {
                out.push(batch.offset + local_idx as u32);
            }
        }
    }

    /// Matches `count` NUL-delimited UTF-8 relative paths and returns a packed
    /// CSR `Vec<u32>` where `csr[0 ..= count]` holds direct start/end indices
    /// into `csr` (`csr[csr[i] as usize .. csr[i + 1] as usize]`).
    pub(crate) fn match_joined(&self, count: usize, joined: &str) -> Result<Vec<u32>, String> {
        if count == 0 {
            return Ok(vec![1]);
        }

        let paths: Vec<&str> = joined.split('\0').collect();
        if paths.len() != count {
            return Err(format!(
                "Expected {count} NUL-delimited paths, got {}",
                paths.len()
            ));
        }

        let header_len = count
            .checked_add(1)
            .ok_or_else(|| "Path batch length overflow".to_owned())?;

        if count < PARALLEL_PATH_THRESHOLD {
            let mut csr = Vec::with_capacity(header_len + count * 4);
            csr.resize(header_len, 0);
            for (i, path) in paths.iter().enumerate() {
                csr[i] = u32::try_from(csr.len())
                    .map_err(|_| "Matched pattern CSR offset overflow".to_owned())?;
                self.match_one(path, &mut csr);
            }
            csr[count] = u32::try_from(csr.len())
                .map_err(|_| "Matched pattern CSR offset overflow".to_owned())?;
            return Ok(csr);
        }

        let per_file: Vec<Vec<u32>> = paths
            .par_iter()
            .map(|path| {
                let mut hits = Vec::with_capacity(8);
                self.match_one(path, &mut hits);
                hits
            })
            .collect();

        let total_hits: usize = per_file.iter().map(Vec::len).sum();
        let total_words = header_len
            .checked_add(total_hits)
            .ok_or_else(|| "Matched pattern CSR size overflow".to_owned())?;
        let _ = u32::try_from(total_words)
            .map_err(|_| "Matched pattern CSR offset overflow".to_owned())?;

        let mut csr = Vec::with_capacity(total_words);
        csr.resize(header_len, 0);
        for (i, hits) in per_file.iter().enumerate() {
            csr[i] = csr.len() as u32;
            csr.extend_from_slice(hits);
        }
        csr[count] = csr.len() as u32;
        Ok(csr)
    }
}

#[cfg(test)]
mod tests {
    use super::GlobRegexSet;

    #[test]
    fn matches_single_and_chunked_pattern_sets_across_sequential_and_parallel_batches() {
        let patterns: Vec<String> = (0..1200)
            .map(|i| format!(r"^(?:pkg-{i}/(?:.+/)?[^/]*\.ts)$"))
            .collect();
        let set = GlobRegexSet::shared(patterns.clone()).unwrap();
        let cached = GlobRegexSet::shared(patterns).unwrap();
        assert!(std::sync::Arc::ptr_eq(&set, &cached));

        // Sequential (< 64 paths)
        let small = [
            "pkg-0/a.ts",
            "pkg-599/sub/b.ts",
            "pkg-1199/c.ts",
            "other/x.js",
        ];
        let csr_small = set.match_joined(small.len(), &small.join("\0")).unwrap();
        fn slice_for(csr: &[u32], idx: usize) -> &[u32] {
            let start = csr[idx] as usize;
            let end = csr[idx + 1] as usize;
            &csr[start..end]
        }
        assert_eq!(slice_for(&csr_small, 0), &[0]);
        assert_eq!(slice_for(&csr_small, 1), &[599]);
        assert_eq!(slice_for(&csr_small, 2), &[1199]);
        assert_eq!(slice_for(&csr_small, 3), &[] as &[u32]);

        // Parallel (>= 64 paths, including newline inside filename)
        let mut large: Vec<String> = (0..200)
            .map(|i| format!("pkg-{}/dir/file-{i}.ts", i * 5))
            .collect();
        large.push("pkg-7/line\nbreak/a.ts".to_owned());
        let csr_large = set.match_joined(large.len(), &large.join("\0")).unwrap();
        for i in 0..200 {
            assert_eq!(slice_for(&csr_large, i), &[(i * 5) as u32]);
        }
        assert_eq!(slice_for(&csr_large, 200), &[7]);
    }

    #[test]
    fn shared_sets_are_freed_with_their_last_user() {
        let patterns = |name: &str| vec![format!(r"^(?:freed-{name}/[^/]*\.ts)$")];
        let first = GlobRegexSet::shared(patterns("a")).unwrap();
        let weak = std::sync::Arc::downgrade(&first);
        drop(first);
        assert!(weak.upgrade().is_none());

        let again = GlobRegexSet::shared(patterns("a")).unwrap();
        let _other = GlobRegexSet::shared(patterns("b")).unwrap();
        let cached = GlobRegexSet::shared(patterns("a")).unwrap();
        assert!(std::sync::Arc::ptr_eq(&again, &cached));
    }
}
