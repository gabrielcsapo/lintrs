//! Parallel multi-pattern regex matching for flat-config glob evaluation.
//!
//! Compiles pattern sets into one or more [`RegexSet`] batches so matching runs
//! as combined lazy-DFA passes rather than per-pattern sequential checks, and
//! evaluates large file batches across worker threads with [`rayon`].

use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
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

#[derive(Clone, Copy)]
enum SegmentMatcher<'a> {
    Literal(&'a str),
    Wildcard(&'a str),
}

fn wildcard_slice<T: PartialEq>(pat: &[T], text: &[T], star: T, qmark: T) -> bool {
    let (mut p, mut t) = (0usize, 0usize);
    let (mut star_idx, mut match_t) = (None::<usize>, 0usize);
    while t < text.len() {
        if p < pat.len() && (pat[p] == qmark || pat[p] == text[t]) {
            p += 1;
            t += 1;
        } else if p < pat.len() && pat[p] == star {
            star_idx = Some(p);
            p += 1;
            match_t = t;
        } else if let Some(sp) = star_idx {
            p = sp + 1;
            match_t += 1;
            t = match_t;
        } else {
            return false;
        }
    }
    while p < pat.len() && pat[p] == star {
        p += 1;
    }
    p == pat.len()
}

/// Matches a single path segment against a wildcard pattern containing only
/// literal characters, `*`, and `?`, using UTF-16 code units like `minimatch`.
fn wildcard_matches_segment(pattern: &str, segment: &str) -> bool {
    if pattern.is_ascii() && segment.is_ascii() {
        return wildcard_slice(pattern.as_bytes(), segment.as_bytes(), b'*', b'?');
    }
    let pat_u16: Vec<u16> = pattern.encode_utf16().collect();
    let seg_u16: Vec<u16> = segment.encode_utf16().collect();
    wildcard_slice(&pat_u16, &seg_u16, u16::from(b'*'), u16::from(b'?'))
}

fn matches_required_segments(path_segments: &[&str], required: &[SegmentMatcher<'_>]) -> bool {
    let mut index = 0usize;
    for &segment in path_segments {
        let matched = match required[index] {
            SegmentMatcher::Literal(lit) => segment == lit,
            SegmentMatcher::Wildcard(pat) => wildcard_matches_segment(pat, segment),
        };
        if matched {
            index += 1;
            if index == required.len() {
                return true;
            }
        }
    }
    false
}

fn has_prefix(sorted_paths: &[&str], prefix: &str) -> bool {
    let idx = sorted_paths.partition_point(|&p| p < prefix);
    sorted_paths.get(idx).is_some_and(|p| p.starts_with(prefix))
}

fn has_path_under(sorted_paths: &[&str], base_path: &str) -> bool {
    let dir_prefix = if base_path == "/" {
        "/".to_owned()
    } else {
        format!("{base_path}/")
    };
    has_prefix(sorted_paths, &dir_prefix) || sorted_paths.binary_search(&base_path).is_ok()
}

/// Evaluates flat-config `scopeConfig` pruning queries in Rust over a zero-copy
/// inverted segment index built from `joined_paths`.
///
/// Returns `base_count + query_count` bytes (`1` = possible, `0` = impossible).
pub(crate) fn scope_prune(
    path_count: usize,
    joined_paths: &str,
    base_count: usize,
    joined_bases: &str,
    query_count: usize,
    joined_queries: &str,
) -> Result<Vec<u8>, String> {
    let mut sorted_paths: Vec<&str> = if path_count == 0 {
        Vec::new()
    } else {
        let parts: Vec<&str> = joined_paths.split('\0').collect();
        if parts.len() != path_count {
            return Err(format!(
                "Expected {path_count} NUL-delimited paths, got {}",
                parts.len()
            ));
        }
        parts
    };
    if sorted_paths.len() >= PARALLEL_PATH_THRESHOLD {
        sorted_paths.par_sort_unstable();
    } else {
        sorted_paths.sort_unstable();
    }

    let bases: Vec<&str> = if base_count == 0 {
        Vec::new()
    } else {
        let parts: Vec<&str> = joined_bases.split('\0').collect();
        if parts.len() != base_count {
            return Err(format!(
                "Expected {base_count} NUL-delimited base paths, got {}",
                parts.len()
            ));
        }
        parts
    };

    let query_parts: Vec<&str> = if query_count == 0 {
        Vec::new()
    } else {
        let expected = query_count
            .checked_mul(2)
            .ok_or_else(|| "Scope query count overflow".to_owned())?;
        let parts: Vec<&str> = joined_queries.split('\0').collect();
        if parts.len() != expected {
            return Err(format!(
                "Expected {expected} NUL-delimited query fields, got {}",
                parts.len()
            ));
        }
        parts
    };

    let mut segments_per_path: Vec<Vec<&str>> = Vec::with_capacity(sorted_paths.len());
    let mut paths_by_segment: HashMap<&str, Vec<u32>> =
        HashMap::with_capacity(sorted_paths.len() / 2 + 16);
    let mut seen_in_path: HashSet<&str> = HashSet::with_capacity(16);

    for (path_idx, &path) in sorted_paths.iter().enumerate() {
        let path_u32 = u32::try_from(path_idx).map_err(|_| "Too many input paths".to_owned())?;
        let parts: Vec<&str> = path.split('/').collect();
        seen_in_path.clear();
        for &part in &parts {
            if seen_in_path.insert(part) {
                paths_by_segment.entry(part).or_default().push(path_u32);
            }
        }
        segments_per_path.push(parts);
    }
    let unique_segments: Vec<&str> = paths_by_segment.keys().copied().collect();

    let eval_segments = |pattern: &str| -> bool {
        if pattern.bytes().any(|b| {
            matches!(
                b,
                b'{' | b'}' | b'[' | b']' | b'(' | b')' | b'!' | b'+' | b'@' | b'|'
            )
        }) {
            return true;
        }
        let mut required: Vec<SegmentMatcher<'_>> = Vec::with_capacity(8);
        let mut rarest_bucket: Option<&[u32]> = None;
        for part in pattern.split('/') {
            if part == "." || part == ".." {
                return true;
            }
            if part.is_empty() || part.bytes().all(|b| b == b'*') {
                continue;
            }
            if !part.bytes().any(|b| b == b'*' || b == b'?') {
                let Some(bucket) = paths_by_segment.get(part) else {
                    return false;
                };
                if rarest_bucket.is_none_or(|prev| bucket.len() < prev.len()) {
                    rarest_bucket = Some(bucket.as_slice());
                }
                required.push(SegmentMatcher::Literal(part));
            } else {
                required.push(SegmentMatcher::Wildcard(part));
            }
        }
        if required.is_empty() {
            return !sorted_paths.is_empty();
        }
        if let Some(bucket) = rarest_bucket {
            if required.len() == 1 {
                return !bucket.is_empty();
            }
            return bucket.iter().any(|&idx| {
                matches_required_segments(&segments_per_path[idx as usize], &required)
            });
        }
        if required.len() == 1 {
            let SegmentMatcher::Wildcard(pat) = required[0] else {
                unreachable!();
            };
            return unique_segments
                .iter()
                .any(|&seg| wildcard_matches_segment(pat, seg));
        }
        let mut smallest: Option<(usize, Vec<&str>)> = None;
        for matcher in &required {
            let SegmentMatcher::Wildcard(pat) = *matcher else {
                continue;
            };
            let mut total = 0usize;
            let mut matched_segs = Vec::new();
            for &seg in &unique_segments {
                if wildcard_matches_segment(pat, seg) {
                    matched_segs.push(seg);
                    total += paths_by_segment[seg].len();
                }
            }
            if matched_segs.is_empty() {
                return false;
            }
            if smallest.as_ref().is_none_or(|(best, _)| total < *best) {
                smallest = Some((total, matched_segs));
            }
        }
        if let Some((_, matched_segs)) = smallest {
            let mut seen_paths = HashSet::new();
            for seg in matched_segs {
                for &idx in &paths_by_segment[seg] {
                    if seen_paths.insert(idx)
                        && matches_required_segments(&segments_per_path[idx as usize], &required)
                    {
                        return true;
                    }
                }
            }
        }
        false
    };

    let eval_query = |abs_prefix: &str, pattern: &str| -> u8 {
        if !abs_prefix.is_empty() && !has_prefix(&sorted_paths, abs_prefix) {
            return 0;
        }
        u8::from(eval_segments(pattern))
    };

    let mut out = Vec::with_capacity(base_count + query_count);
    for &base in &bases {
        out.push(u8::from(has_path_under(&sorted_paths, base)));
    }
    if query_count >= 32 {
        let query_results: Vec<u8> = query_parts
            .par_chunks_exact(2)
            .map(|pair| eval_query(pair[0], pair[1]))
            .collect();
        out.extend_from_slice(&query_results);
    } else {
        for &[abs_prefix, pattern] in query_parts.as_chunks::<2>().0 {
            out.push(eval_query(abs_prefix, pattern));
        }
    }
    Ok(out)
}

fn posix_dirname(path: &str) -> &str {
    if path.is_empty() {
        return ".";
    }
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        return "/";
    }
    let Some(slash) = trimmed.rfind('/') else {
        return ".";
    };
    let head = trimmed[..slash].trim_end_matches('/');
    if head.is_empty() { "/" } else { head }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum LptUnitKey<'a> {
    Project(i32),
    Dir(&'a str),
}

struct LptDirGroup {
    files: Vec<(u32, i32)>,
    total_size: u64,
    order: usize,
}

struct LptUnit<'a> {
    dirs: Vec<LptDirGroup>,
    dir_lookup: HashMap<&'a str, usize>,
    total_size: u64,
    order: usize,
}

/// Computes file byte sizes in parallel and produces project- and directory-coherent
/// LPT ordering (`out[0..count]` = original file indices, `out[count..2*count]` = sizes).
pub(crate) fn order_files_by_size(
    count: usize,
    joined_paths: &str,
    project_ids: Option<&[i32]>,
) -> Result<Vec<i32>, String> {
    if count == 0 {
        return Ok(Vec::new());
    }
    let paths: Vec<&str> = joined_paths.split('\0').collect();
    if paths.len() != count {
        return Err(format!(
            "Expected {count} NUL-delimited paths, got {}",
            paths.len()
        ));
    }
    if let Some(ids) = project_ids
        && ids.len() != count
    {
        return Err(format!("Expected {count} project IDs, got {}", ids.len()));
    }

    let raw_sizes: Vec<i32> = if count >= 32 {
        paths
            .par_iter()
            .map(|&p| {
                std::fs::metadata(p)
                    .map(|m| m.len().min(i32::MAX as u64) as i32)
                    .unwrap_or(0)
            })
            .collect()
    } else {
        paths
            .iter()
            .map(|&p| {
                std::fs::metadata(p)
                    .map(|m| m.len().min(i32::MAX as u64) as i32)
                    .unwrap_or(0)
            })
            .collect()
    };

    let mut units: Vec<LptUnit<'_>> = Vec::new();
    let mut unit_lookup: HashMap<LptUnitKey<'_>, usize> = HashMap::new();

    for (idx, &path) in paths.iter().enumerate() {
        let idx_u32 = u32::try_from(idx).map_err(|_| "Too many files to order".to_owned())?;
        let size = raw_sizes[idx];
        let dir = posix_dirname(path);
        let pid = project_ids.map_or(-1, |ids| ids[idx]);
        let unit_key = if pid >= 0 {
            LptUnitKey::Project(pid)
        } else {
            LptUnitKey::Dir(dir)
        };
        let unit_idx = match unit_lookup.get(&unit_key) {
            Some(&i) => i,
            None => {
                let i = units.len();
                units.push(LptUnit {
                    dirs: Vec::new(),
                    dir_lookup: HashMap::new(),
                    total_size: 0,
                    order: i,
                });
                unit_lookup.insert(unit_key, i);
                i
            }
        };
        let unit = &mut units[unit_idx];
        let dir_idx = match unit.dir_lookup.get(dir) {
            Some(&i) => i,
            None => {
                let i = unit.dirs.len();
                unit.dirs.push(LptDirGroup {
                    files: Vec::new(),
                    total_size: 0,
                    order: i,
                });
                unit.dir_lookup.insert(dir, i);
                i
            }
        };
        let group = &mut unit.dirs[dir_idx];
        group.files.push((idx_u32, size));
        group.total_size += size as u64;
        unit.total_size += size as u64;
    }

    units.sort_by(|a, b| {
        b.total_size
            .cmp(&a.total_size)
            .then_with(|| a.order.cmp(&b.order))
    });

    let mut out = vec![0i32; count * 2];
    let mut pos = 0usize;
    for unit in &mut units {
        unit.dirs.sort_by(|a, b| {
            b.total_size
                .cmp(&a.total_size)
                .then_with(|| a.order.cmp(&b.order))
        });
        for group in &mut unit.dirs {
            group.files.sort_by_key(|a| std::cmp::Reverse(a.1));
            for &(orig_idx, size) in &group.files {
                out[pos] = orig_idx as i32;
                out[count + pos] = size;
                pos += 1;
            }
        }
    }
    Ok(out)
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

    #[test]
    fn scope_prune_evaluates_prefixes_disjoint_segments_and_utf16_wildcards() {
        let paths = [
            "/repo/packages/alpha/src/handler.ts",
            "/repo/packages/beta/test/helper.spec.ts",
            "/repo/apps/web/😀.ts",
        ];
        let bases = [
            "/repo/packages",
            "/repo/missing",
            "/repo/packages/alpha/src/handler.ts",
        ];
        let queries = [
            "",
            "**/alpha/**/test/*.ts",
            "",
            "**/b*/*.spec.*",
            "/repo/apps/",
            "**/?.ts",
            "/repo/apps/",
            "**/??.ts",
            "/repo/missing/",
            "**/*.ts",
        ];
        let out = super::scope_prune(
            paths.len(),
            &paths.join("\0"),
            bases.len(),
            &bases.join("\0"),
            queries.len() / 2,
            &queries.join("\0"),
        )
        .unwrap();
        // Bases: /repo/packages -> 1, /repo/missing -> 0, exact file -> 1
        assert_eq!(&out[..3], &[1, 0, 1]);
        // Queries: disjoint alpha+test -> 0, b*/*.spec.* -> 1, single UTF-16 ? on 😀 -> 0, ?? on 😀 -> 1, missing prefix -> 0
        assert_eq!(&out[3..], &[0, 1, 0, 1, 0]);
    }

    #[test]
    fn order_files_by_size_groups_by_project_and_directory_lpt() {
        assert_eq!(super::posix_dirname(""), ".");
        assert_eq!(super::posix_dirname("/"), "/");
        assert_eq!(super::posix_dirname("/a.ts"), "/");
        assert_eq!(super::posix_dirname("/a/b/c.ts"), "/a/b");
        assert_eq!(super::posix_dirname("rel.ts"), ".");

        let tmp = std::env::temp_dir().join(format!("lintrs-order-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(tmp.join("p1/small")).unwrap();
        std::fs::create_dir_all(tmp.join("p1/big")).unwrap();
        std::fs::create_dir_all(tmp.join("p2/mid")).unwrap();

        let f0 = tmp.join("p1/small/a.ts");
        let f1 = tmp.join("p2/mid/b.ts");
        let f2 = tmp.join("p1/big/c.ts");
        std::fs::write(&f0, vec![b'x'; 10]).unwrap();
        std::fs::write(&f1, vec![b'x'; 50]).unwrap();
        std::fs::write(&f2, vec![b'x'; 100]).unwrap();

        let strs = [
            f0.to_str().unwrap(),
            f1.to_str().unwrap(),
            f2.to_str().unwrap(),
        ];
        // Project 0 owns f0 (10B) + f2 (100B) = 110B > Project 1 owning f1 (50B).
        // Inside Project 0, p1/big (100B) comes before p1/small (10B).
        let out = super::order_files_by_size(3, &strs.join("\0"), Some(&[0, 1, 0])).unwrap();
        assert_eq!(&out[..3], &[2, 0, 1]);
        assert_eq!(&out[3..], &[100, 10, 50]);
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
