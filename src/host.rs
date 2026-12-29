use std::collections::{HashSet, VecDeque};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};

use anyhow::{Context, bail};
use oxc_allocator::Allocator;
use oxc_parser::{ParseOptions, Parser};
use oxc_span::SourceType;
use serde::Deserialize;

use crate::diagnostic::{LintMessage, LintResult};
use crate::directives::{self, Comment, CommentKind};
use crate::text::LineIndex;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostFile {
    file_path: PathBuf,
    text: String,
    messages: Vec<LintMessage>,
    used_deprecated_rules: Vec<serde_json::Value>,
    skipped_rules: HashSet<String>,
    no_inline_config: bool,
    #[serde(default)]
    handled_inline_globals: bool,
    report_unused_disable_directives: u8,
    report_unused_inline_configs: u8,
    /// The parser rejected the file (ESLint's fatal parsing error): no rules
    /// ran and no directives apply.
    #[serde(default)]
    parse_failed: bool,
    /// `settings.lintrs.directivePrefixes`: extra prefixes whose
    /// disable/enable comments also suppress diagnostics.
    #[serde(default)]
    directive_prefixes: Vec<String>,
    /// True when the host already inspected the parsed AST's comments and
    /// confirmed none can contain a directive or inline configuration.
    #[serde(default)]
    skip_comments: bool,
    /// Rules this file's directives name that the host resolved, beyond the
    /// run's `known_rules`: plugin rules are looked up only when a directive
    /// names them, as ESLint's `ruleMapper` does.
    #[serde(default)]
    known_rules: Vec<String>,
    /// The file's text began with a BOM, which `text` leaves out (rules and
    /// directives see the text without it) and ESLint's `source` keeps.
    #[serde(default, rename = "hasBOM")]
    has_bom: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostOutput {
    files: Vec<HostFile>,
    known_rules: HashSet<String>,
}

/// Finalizes every file on all cores; files are independent, and results keep
/// the input order.
pub fn finalize(output: HostOutput) -> anyhow::Result<Vec<LintResult>> {
    let HostOutput { files, known_rules } = output;
    let threads = std::thread::available_parallelism().map_or(1, std::num::NonZero::get);
    let chunk = files.len().div_ceil(threads).max(1);
    let mut chunks = Vec::new();
    let mut files = files.into_iter().peekable();
    while files.peek().is_some() {
        chunks.push(files.by_ref().take(chunk).collect::<Vec<_>>());
    }
    let known_rules = &known_rules;
    let results = std::thread::scope(|scope| {
        let workers: Vec<_> = chunks
            .into_iter()
            .map(|chunk| {
                scope.spawn(move || {
                    chunk
                        .into_iter()
                        .map(|file| finalize_file(file, known_rules, true))
                        .collect::<anyhow::Result<Vec<_>>>()
                })
            })
            .collect();
        workers
            .into_iter()
            .map(|worker| worker.join().expect("finalize worker panicked"))
            .collect::<anyhow::Result<Vec<_>>>()
    })?;
    Ok(results.concat())
}

struct FinalizerQueue {
    pending: VecDeque<FinalizerJob>,
    closed: bool,
    results: Vec<LintResult>,
    error: Option<String>,
}

enum FinalizerJob {
    Single(String),
    Batch(String),
    CleanBatch(Vec<String>),
}

/// Streams `HostFile` JSON payloads onto a background finalizer thread so JS
/// can drop per-file source text immediately instead of retaining every file
/// until the end of the run.
pub struct StreamingFinalizer {
    known_rules: Arc<HashSet<String>>,
    keep_source: bool,
    drop_clean: bool,
    queue: Arc<(Mutex<FinalizerQueue>, Condvar)>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl StreamingFinalizer {
    pub fn new(known_rules: HashSet<String>, keep_source: bool) -> Self {
        Self::with_options(known_rules, keep_source, false)
    }

    pub fn with_options(known_rules: HashSet<String>, keep_source: bool, drop_clean: bool) -> Self {
        let known_rules = Arc::new(known_rules);
        let queue = Arc::new((
            Mutex::new(FinalizerQueue {
                pending: VecDeque::new(),
                closed: false,
                results: Vec::new(),
                error: None,
            }),
            Condvar::new(),
        ));
        let worker_rules = Arc::clone(&known_rules);
        let worker_queue = Arc::clone(&queue);
        let worker = thread::spawn(move || {
            drain_finalizer(&worker_queue, &worker_rules, keep_source, true);
        });
        Self {
            known_rules,
            keep_source,
            drop_clean,
            queue,
            worker: Mutex::new(Some(worker)),
        }
    }

    pub fn drops_clean(&self) -> bool {
        self.drop_clean
    }

    pub fn push_json(&self, file_json: String) -> anyhow::Result<()> {
        self.push_job(FinalizerJob::Single(file_json))
    }

    pub fn push_batch_json(&self, files_json: String) -> anyhow::Result<()> {
        self.push_job(FinalizerJob::Batch(files_json))
    }

    pub fn push_clean_paths(&self, paths: Vec<String>) -> anyhow::Result<()> {
        if self.drop_clean || paths.is_empty() {
            return Ok(());
        }
        self.push_job(FinalizerJob::CleanBatch(paths))
    }

    pub fn push_clean_batch_json(&self, paths_json: String) -> anyhow::Result<()> {
        if self.drop_clean {
            return Ok(());
        }
        let paths: Vec<String> =
            serde_json::from_str(&paths_json).context("invalid clean path batch JSON")?;
        self.push_clean_paths(paths)
    }

    fn push_job(&self, job: FinalizerJob) -> anyhow::Result<()> {
        let (lock, signal) = &*self.queue;
        let mut state = lock.lock().expect("finalizer lock poisoned");
        if let Some(error) = &state.error {
            bail!("{error}");
        }
        if state.closed {
            bail!("Streaming finalizer has already finished");
        }
        state.pending.push_back(job);
        signal.notify_one();
        Ok(())
    }

    pub fn finish(&self) -> anyhow::Result<Vec<LintResult>> {
        {
            let (lock, signal) = &*self.queue;
            let mut state = lock.lock().expect("finalizer lock poisoned");
            state.closed = true;
            signal.notify_all();
        }
        // Help drain any remaining queued items on this thread while the
        // background worker finishes its current item.
        drain_finalizer(&self.queue, &self.known_rules, self.keep_source, false);
        if let Some(worker) = self.worker.lock().expect("finalizer worker lock").take() {
            worker.join().expect("finalize worker panicked");
        }
        let mut state = self.queue.0.lock().expect("finalizer lock poisoned");
        if let Some(error) = state.error.take() {
            bail!("{error}");
        }
        let mut results = std::mem::take(&mut state.results);
        results.sort_by(|a, b| cmp_utf16(&a.file_path, &b.file_path));
        Ok(results)
    }

    pub fn finish_json(&self) -> anyhow::Result<String> {
        let results = self.finish()?;
        crate::output::json(&results)
    }

    /// Finalizes, writes optional `--files-report`, filters `--quiet`, and
    /// streams the formatted output directly to `output_file` or stdout.
    /// Returns whether any emitted result has errors (`error_count > 0`).
    pub fn finish_to_output(
        &self,
        format: &str,
        quiet: bool,
        files_report: Option<&Path>,
        output_file: Option<&Path>,
    ) -> anyhow::Result<bool> {
        let mut results = self.finish()?;
        if let Some(path) = output_file
            && path.is_dir()
        {
            bail!(
                "Cannot write to output file path, it is a directory: {}",
                path.display()
            );
        }
        if let Some(path) = files_report {
            let paths: Vec<&str> = results
                .iter()
                .map(|result| result.file_path.as_str())
                .collect();
            let mut report = serde_json::to_string(&paths)?;
            report.push('\n');
            std::fs::write(path, report)
                .with_context(|| format!("failed to write files report {}", path.display()))?;
        }
        if quiet {
            results = results.into_iter().filter_map(error_result).collect();
        }
        let has_errors = results.iter().any(|result| result.error_count > 0);
        if let Some(path) = output_file {
            // As ESLint's printResults: the formatter's output verbatim (no
            // newline console.log would add), and one error for any failure.
            let write = || -> std::io::Result<()> {
                if let Some(parent) = path.parent()
                    && !parent.as_os_str().is_empty()
                {
                    std::fs::create_dir_all(parent)?;
                }
                let mut out = BufWriter::with_capacity(64 * 1024, std::fs::File::create(path)?);
                write_formatted(&results, format, &mut out, false)?;
                out.flush()
            };
            write().map_err(|error| {
                anyhow::anyhow!("There was a problem writing the output file:\n{error}")
            })?;
        } else {
            let stdout = std::io::stdout();
            let mut out = BufWriter::with_capacity(64 * 1024, BlockingStdout(stdout.lock()));
            write_formatted(&results, format, &mut out, true)?;
            out.flush()?;
        }
        Ok(has_errors)
    }

    pub fn close(&self) {
        {
            let (lock, signal) = &*self.queue;
            let mut state = lock.lock().expect("finalizer lock poisoned");
            state.closed = true;
            state.pending.clear();
            signal.notify_all();
        }
        if let Some(worker) = self.worker.lock().expect("finalizer worker lock").take() {
            let _ = worker.join();
        }
    }
}

/// ESLint's `ESLint.getErrorResults` (`--quiet`): each result with only its
/// error-level messages and suppressed messages, for results that have any.
fn error_result(mut result: LintResult) -> Option<LintResult> {
    result.messages.retain(|message| message.severity == 2);
    if result.messages.is_empty() {
        return None;
    }
    result
        .suppressed_messages
        .retain(|message| message.severity == 2);
    result.error_count = result.messages.len();
    result.warning_count = 0;
    result.fixable_warning_count = 0;
    Some(result)
}

impl Drop for StreamingFinalizer {
    fn drop(&mut self) {
        self.close();
    }
}

fn drain_finalizer(
    queue: &(Mutex<FinalizerQueue>, Condvar),
    known_rules: &HashSet<String>,
    keep_source: bool,
    wait: bool,
) {
    let (lock, signal) = queue;
    loop {
        let next = {
            let mut state = lock.lock().expect("finalizer lock poisoned");
            loop {
                if state.error.is_some() {
                    return;
                }
                if let Some(item) = state.pending.pop_front() {
                    break Some(item);
                }
                if state.closed || !wait {
                    break None;
                }
                state = signal.wait(state).expect("finalizer condvar poisoned");
            }
        };
        let Some(job) = next else {
            return;
        };
        let finalized: anyhow::Result<Vec<LintResult>> = match job {
            FinalizerJob::Single(file_json) => serde_json::from_str::<HostFile>(&file_json)
                .context("invalid host file JSON")
                .and_then(|file| finalize_file(file, known_rules, keep_source))
                .map(|result| vec![result]),
            FinalizerJob::Batch(files_json) => serde_json::from_str::<Vec<HostFile>>(&files_json)
                .context("invalid host file batch JSON")
                .and_then(|files| {
                    files
                        .into_iter()
                        .map(|file| finalize_file(file, known_rules, keep_source))
                        .collect()
                }),
            FinalizerJob::CleanBatch(paths) => Ok(paths
                .into_iter()
                .map(|file_path| {
                    LintResult::from_owned(file_path, String::new(), Vec::new(), Vec::new(), false)
                })
                .collect()),
        };
        let mut state = lock.lock().expect("finalizer lock poisoned");
        match finalized {
            Ok(batch) => {
                state.results.extend(batch);
            }
            Err(error) => {
                state.error.get_or_insert_with(|| format!("{error:#}"));
                state.pending.clear();
                signal.notify_all();
                return;
            }
        }
    }
}

/// Node marks piped `stdout` as `O_NONBLOCK`, so large synchronous writes from
/// a native addon hit `EAGAIN` (`WouldBlock`) once the OS pipe buffer fills.
/// Waiting for writability lets Rust stream directly without copying the whole
/// payload back into V8.
struct BlockingStdout<'a>(std::io::StdoutLock<'a>);

impl Write for BlockingStdout<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        loop {
            match self.0.write(buf) {
                Ok(n) => return Ok(n),
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    wait_stdout_writable();
                }
                Err(error) => return Err(error),
            }
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        loop {
            match self.0.flush() {
                Ok(()) => return Ok(()),
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    wait_stdout_writable();
                }
                Err(error) => return Err(error),
            }
        }
    }
}

#[cfg(unix)]
fn wait_stdout_writable() {
    #[repr(C)]
    struct PollFd {
        fd: i32,
        events: i16,
        revents: i16,
    }
    const POLLOUT: i16 = 0x0004;
    unsafe extern "C" {
        fn poll(fds: *mut PollFd, nfds: u32, timeout: i32) -> i32;
    }
    let mut pfd = PollFd {
        fd: 1,
        events: POLLOUT,
        revents: 0,
    };
    // SAFETY: pfd is a valid single-element PollFd for stdout (fd 1).
    unsafe {
        poll(&mut pfd, 1, 50);
    }
}

#[cfg(not(unix))]
fn wait_stdout_writable() {
    thread::yield_now();
}

fn cmp_utf16(a: &str, b: &str) -> std::cmp::Ordering {
    if a.is_ascii() && b.is_ascii() {
        a.cmp(b)
    } else {
        a.encode_utf16().cmp(b.encode_utf16())
    }
}

/// `newline`: end with the newline `console.log` adds on stdout; files get
/// the formatter's output as is, as in ESLint.
fn write_formatted(
    results: &[LintResult],
    format: &str,
    out: &mut impl Write,
    newline: bool,
) -> std::io::Result<()> {
    if format == "json" {
        serde_json::to_writer(&mut *out, results)?;
        if newline {
            out.write_all(b"\n")?;
        }
        Ok(())
    } else if newline {
        write_unix(results, out)
    } else {
        // The unix formatter's own output: lintrs's stdout form without the
        // final newline (an empty string for a clean run).
        let mut text = Vec::new();
        write_unix(results, &mut text)?;
        text.pop();
        out.write_all(&text)
    }
}

/// Formats `LintResult`s in ESLint's `unix` format, matching `host/results.mjs`.
pub fn write_unix(results: &[LintResult], out: &mut impl Write) -> std::io::Result<()> {
    let mut total: usize = 0;
    for result in results {
        for message in &result.messages {
            if total > 0 {
                out.write_all(b"\n")?;
            }
            total += 1;
            let severity = if message.severity == crate::diagnostic::ERROR {
                "Error"
            } else {
                "Warning"
            };
            let line = if message.line == crate::diagnostic::UNLOCATED {
                0
            } else {
                message.line
            };
            let column = if message.column == crate::diagnostic::UNLOCATED {
                0
            } else {
                message.column
            };
            match &message.rule_id {
                Some(rule_id) => write!(
                    out,
                    "{}:{line}:{column}: {} [{severity}/{rule_id}]",
                    result.file_path, message.message
                )?,
                None => write!(
                    out,
                    "{}:{line}:{column}: {} [{severity}]",
                    result.file_path, message.message
                )?,
            }
        }
    }
    if total > 0 {
        let plural = if total == 1 { "" } else { "s" };
        write!(out, "\n\n{total} problem{plural}\n")
    } else {
        out.write_all(b"\n")
    }
}

/// A file's comments, or `None` if oxc rejects it: such a file gets ESLint's
/// fatal parsing error, and none of its comments apply.
fn source_comments(file_path: &Path, text: &str) -> anyhow::Result<Option<Vec<Comment>>> {
    let allocator = Allocator::default();
    if file_path
        .extension()
        .is_some_and(|extension| extension == "graphql")
    {
        crate::languages::graphql::bridge::comments(text).map(Some)
    } else {
        let mut source_type = SourceType::from_path(file_path)?;
        // JS files parse with JSX enabled, as for the rules.
        if source_type.is_javascript() {
            source_type = source_type.with_jsx(true);
        }
        let parsed = Parser::new(&allocator, text, source_type)
            .with_options(ParseOptions {
                allow_return_outside_function: true,
                ..ParseOptions::default()
            })
            .parse();
        if !parsed.diagnostics.is_empty() {
            return Ok(None);
        }
        Ok(Some(
            parsed
                .program
                .comments
                .iter()
                .map(|comment| Comment {
                    value: text[comment.content_span().start as usize
                        ..comment.content_span().end as usize]
                        .to_owned(),
                    kind: if comment.is_line() {
                        CommentKind::Line
                    } else {
                        CommentKind::Block
                    },
                    start: comment.span.start as usize,
                    end: comment.span.end as usize,
                })
                .collect(),
        ))
    }
}

/// A file's comments as ESLint `Comment` objects; `None` if it does not parse.
fn comments_json(file_path: &Path, text: &str) -> anyhow::Result<Option<Vec<serde_json::Value>>> {
    let index = LineIndex::with_js_line_terminators(text, true);
    let Some(comments) = source_comments(file_path, text)? else {
        return Ok(None);
    };
    Ok(Some(comments.into_iter().map(|comment| {
        let start = index.position(comment.start);
        let end = index.position(comment.end);
        serde_json::json!({
            "type": if comment.kind == CommentKind::Block { "Block" } else { "Line" },
            "value": comment.value,
            "range": [index.utf16_offset(comment.start), index.utf16_offset(comment.end)],
            "loc": { "start": { "line": start.line, "column": start.column }, "end": { "line": end.line, "column": end.column } },
        })
    }).collect()))
}

/// `--inline-comments`: file paths on stdin; for each file whose text has an
/// inline configuration comment (`/* eslint ... */`, `/* global ... */`,
/// `/* exported ... */`, `#` in GraphQL), its path and comments, in input order. The files are read
/// and checked on all cores, so the host never reads every file just to look
/// for one.
pub fn inline_comments() -> anyhow::Result<()> {
    let input = std::io::read_to_string(std::io::stdin().lock())?;
    print!("{}", inline_comments_json(&input)?);
    Ok(())
}

/// The `--inline-comments` transform as a function, for the in-process binding.
pub fn inline_comments_json(input: &str) -> anyhow::Result<String> {
    /// A file to scan: a path read from disk, or `{ filePath, text }` with
    /// the text the caller holds in memory (an editor buffer, an autofix
    /// pass's output).
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Target {
        Path(PathBuf),
        #[serde(rename_all = "camelCase")]
        Text {
            file_path: PathBuf,
            text: String,
        },
    }
    let targets: Vec<Target> = serde_json::from_str(input)?;
    let pattern = regex::Regex::new(r"(?:/\*|#)\s*(?:eslint|globals?|exported)\s")?;
    let threads = std::thread::available_parallelism().map_or(1, std::num::NonZero::get);
    let chunk = targets.len().div_ceil(threads).max(1);
    let found = std::thread::scope(|scope| {
        let workers: Vec<_> = targets
            .chunks(chunk)
            .map(|targets| {
                let pattern = &pattern;
                scope.spawn(move || {
                    let mut found = Vec::new();
                    for target in targets {
                        let read;
                        let (path, text) = match target {
                            Target::Path(path) => {
                                // Parallel runs scan every discovered file
                                // before configs are evaluated, ignored ones
                                // included, so a file that can't be read has
                                // no inline configuration here: linting it
                                // (if configured) reports the error. Decoded
                                // as Node's `readFileSync(path, "utf8")` does.
                                let Ok(bytes) = std::fs::read(path) else {
                                    continue;
                                };
                                read = String::from_utf8_lossy(&bytes).into_owned();
                                (path, read.as_str())
                            }
                            Target::Text { file_path, text } => (file_path, text.as_str()),
                        };
                        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
                        // A file that does not parse has no inline configuration.
                        if pattern.is_match(text)
                            && let Some(comments) = comments_json(path, text)?
                        {
                            found.push(serde_json::json!({
                                "filePath": path,
                                "comments": comments,
                            }));
                        }
                    }
                    anyhow::Ok(found)
                })
            })
            .collect();
        workers
            .into_iter()
            .map(|worker| worker.join().expect("inline comment reader panicked"))
            .collect::<anyhow::Result<Vec<_>>>()
    })?;
    Ok(serde_json::to_string(&found.concat())?)
}

/// `--directive-rule-ids`: `{ filePath, text }` on stdin; the rule IDs its
/// ESLint disable and enable directives name, from the parsed comments.
pub fn directive_rule_ids() -> anyhow::Result<()> {
    let input = std::io::read_to_string(std::io::stdin().lock())?;
    print!("{}", directive_rule_ids_json(&input)?);
    Ok(())
}

/// The `--directive-rule-ids` transform as a function, for the in-process
/// binding. A file that does not parse has no directives, as in `finalize`.
pub fn directive_rule_ids_json(input: &str) -> anyhow::Result<String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Input {
        file_path: PathBuf,
        text: String,
    }
    let Input { file_path, text } = serde_json::from_str(input)?;
    let comments = source_comments(&file_path, &text)?.unwrap_or_default();
    Ok(serde_json::to_string(&directives::named_rule_ids(
        &comments,
    ))?)
}

/// `--jsx-child-lines`: `{ filePath, text, lines }` on stdin; for each
/// 1-based line (lines end at `\n`, `\r\n` or `\r`, as editors count them),
/// whether its first token sits among a JSX element's or fragment's
/// children, where a comment must be a `{/* */}` expression rather than
/// `//`, which would be text. A file that does not parse has none.
pub fn jsx_child_lines() -> anyhow::Result<()> {
    let input = std::io::read_to_string(std::io::stdin().lock())?;
    print!("{}", jsx_child_lines_json(&input)?);
    Ok(())
}

/// The `--jsx-child-lines` transform as a function, for the in-process binding.
pub fn jsx_child_lines_json(input: &str) -> anyhow::Result<String> {
    use oxc_ast::ast::{JSXChild, JSXElement, JSXFragment};
    use oxc_ast_visit::{Visit, walk};
    use oxc_span::GetSpan;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Input {
        file_path: PathBuf,
        text: String,
        lines: Vec<usize>,
    }
    /// Where children may start (after the opening tag, up to the closing
    /// tag) and the children that are not text, inside which a position
    /// belongs to that child instead.
    struct Region {
        start: u32,
        end: u32,
        nested: Vec<(u32, u32)>,
    }
    #[derive(Default)]
    struct Regions(Vec<Region>);
    impl Regions {
        fn add(&mut self, start: u32, end: u32, children: &[JSXChild<'_>]) {
            let nested = children
                .iter()
                .filter(|child| !matches!(child, JSXChild::Text(_)))
                .map(|child| (child.span().start, child.span().end))
                .collect();
            self.0.push(Region { start, end, nested });
        }
    }
    impl<'a> Visit<'a> for Regions {
        fn visit_jsx_element(&mut self, it: &JSXElement<'a>) {
            if let Some(closing) = &it.closing_element {
                self.add(
                    it.opening_element.span.end,
                    closing.span.start,
                    &it.children,
                );
            }
            walk::walk_jsx_element(self, it);
        }
        fn visit_jsx_fragment(&mut self, it: &JSXFragment<'a>) {
            self.add(
                it.opening_fragment.span.end,
                it.closing_fragment.span.start,
                &it.children,
            );
            walk::walk_jsx_fragment(self, it);
        }
    }

    let Input {
        file_path,
        text,
        lines,
    } = serde_json::from_str(input)?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let mut source_type = SourceType::from_path(&file_path)?;
    if source_type.is_javascript() {
        source_type = source_type.with_jsx(true);
    }
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, text, source_type)
        .with_options(ParseOptions {
            allow_return_outside_function: true,
            ..ParseOptions::default()
        })
        .parse();
    let mut regions = Regions::default();
    if parsed.diagnostics.is_empty() && source_type.is_jsx() {
        regions.visit_program(&parsed.program);
    }
    let bytes = text.as_bytes();
    let mut starts = vec![0usize];
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'\r' if bytes.get(index + 1) == Some(&b'\n') => {
                index += 1;
                starts.push(index + 1);
            }
            b'\r' | b'\n' => starts.push(index + 1),
            _ => {}
        }
        index += 1;
    }
    let found: Vec<bool> = lines
        .iter()
        .map(|&line| {
            let Some(&start) = line.checked_sub(1).and_then(|line| starts.get(line)) else {
                return false;
            };
            let mut first = start;
            while first < bytes.len() && matches!(bytes[first], b' ' | b'\t') {
                first += 1;
            }
            if first >= bytes.len() || matches!(bytes[first], b'\r' | b'\n') {
                return false;
            }
            let Ok(first) = u32::try_from(first) else {
                return false;
            };
            regions.0.iter().any(|region| {
                region.start <= first
                    && first <= region.end
                    && !region
                        .nested
                        .iter()
                        .any(|&(start, end)| start < first && first < end)
            })
        })
        .collect();
    Ok(serde_json::to_string(&found)?)
}

/// The `--finalize-host` transform as a function, for the in-process binding.
pub fn finalize_json(input: &str) -> anyhow::Result<String> {
    crate::output::json(&finalize(serde_json::from_str(input)?)?)
}

/// Whether a comment in `text` could matter here: directives, inline
/// configuration and `exported` comments all contain one of these words or a
/// configured directive prefix. Most files have none and need no parse.
fn may_have_directives(text: &str, extra_prefixes: &[String]) -> bool {
    ["eslint", "global", "exported"]
        .iter()
        .any(|word| text.contains(word))
        || extra_prefixes
            .iter()
            .any(|prefix| text.contains(prefix.as_str()))
}

fn finalize_file(
    file: HostFile,
    known_rules: &HashSet<String>,
    keep_source: bool,
) -> anyhow::Result<LintResult> {
    let has_bom = file.has_bom;
    let mut result = finalize_text(file, known_rules, keep_source)?;
    // ESLint's `source` is the file's text as read, BOM included.
    if has_bom && let Some(source) = &mut result.source {
        source.insert(0, '\u{FEFF}');
    }
    Ok(result)
}

fn finalize_text(
    mut file: HostFile,
    known_rules: &HashSet<String>,
    keep_source: bool,
) -> anyhow::Result<LintResult> {
    if file.parse_failed {
        let mut result = LintResult::from_owned(
            file.file_path.to_string_lossy().into_owned(),
            file.text,
            file.messages,
            Vec::new(),
            keep_source,
        );
        result.used_deprecated_rules = file.used_deprecated_rules;
        return Ok(result);
    }
    let is_graphql = file
        .file_path
        .extension()
        .is_some_and(|extension| extension == "graphql");
    let extra_prefixes: &[String] = if is_graphql {
        &[]
    } else {
        &file.directive_prefixes
    };
    let comments = if !file.skip_comments && may_have_directives(&file.text, extra_prefixes) {
        // Only files no JavaScript rule ran on can fail here (the others got
        // their parsing error before): their native results stand, and
        // without comments no directive applies to them.
        source_comments(&file.file_path, &file.text)?.unwrap_or_default()
    } else {
        Vec::new()
    };
    if comments.is_empty() {
        if file.messages.len() > 1
            && file
                .messages
                .windows(2)
                .any(|w| (w[0].line, w[0].column) > (w[1].line, w[1].column))
        {
            file.messages
                .sort_by_key(|message| (message.line, message.column));
        }
        // As below: a message that arrives already suppressed stays out of
        // the counts.
        let (suppressed, messages) = if file
            .messages
            .iter()
            .any(|message| message.suppressions.is_some())
        {
            file.messages
                .into_iter()
                .partition(|message| message.suppressions.is_some())
        } else {
            (Vec::new(), file.messages)
        };
        let mut result = LintResult::from_owned(
            file.file_path.to_string_lossy().into_owned(),
            file.text,
            messages,
            suppressed,
            keep_source,
        );
        result.used_deprecated_rules = file.used_deprecated_rules;
        return Ok(result);
    }
    let is_global = |comment: &Comment| {
        comment.kind == CommentKind::Block
            && matches!(
                comment.value.split_whitespace().next(),
                Some("global" | "globals")
            )
    };
    // `noInlineConfig` turns every inline configuration comment into a
    // warning (`no_inline_config_warnings`). Otherwise the host applied rule
    // configuration, globals and `exported` before the rules ran; a global
    // it did not apply would change what rules report.
    if !file.no_inline_config
        && let Some(comment) = comments
            .iter()
            .find(|comment| is_global(comment) && !file.handled_inline_globals)
    {
        bail!(
            "unsupported inline configuration in {} at byte {}; unused-inline severity {}",
            file.file_path.display(),
            comment.start,
            file.report_unused_inline_configs
        );
    }
    let index = LineIndex::with_js_line_terminators(&file.text, !is_graphql);
    let disable_comments: Vec<_> = if file.no_inline_config {
        Vec::new()
    } else {
        comments
            .iter()
            .filter(|comment| {
                !(comment.value.trim().starts_with("eslint ")
                    || file.handled_inline_globals && is_global(comment))
            })
            .cloned()
            .collect()
    };
    let directives = directives::collect(&index, &disable_comments, extra_prefixes, &|id| {
        known_rules.contains(id) || file.known_rules.iter().any(|known| known == id)
    });
    let mut all = directives.problems.clone();
    if file.no_inline_config {
        all.extend(directives::no_inline_config_warnings(&index, &comments));
    }
    all.extend(file.messages);
    all.sort_by_key(|message| (message.line, message.column));
    let messages: Vec<_> = directives
        .apply_to(all, &file.skipped_rules, &index)
        .into_iter()
        .filter_map(|mut message| {
            if message.rule_id.is_none()
                && (message
                    .message
                    .starts_with("Unused eslint-disable directive")
                    || message
                        .message
                        .starts_with("Unused eslint-enable directive"))
            {
                if file.report_unused_disable_directives == 0 {
                    return None;
                }
                message.severity = file.report_unused_disable_directives;
            }
            Some(message)
        })
        .collect();
    let (suppressed, messages): (Vec<_>, Vec<_>) = messages
        .into_iter()
        .partition(|message| message.suppressions.is_some());
    let mut result = LintResult::from_owned(
        file.file_path.to_string_lossy().into_owned(),
        file.text,
        messages,
        suppressed,
        keep_source,
    );
    result.used_deprecated_rules = file.used_deprecated_rules;
    Ok(result)
}

fn select_host_dir(candidates: &[PathBuf]) -> anyhow::Result<PathBuf> {
    let mut tried = Vec::new();
    for candidate in candidates {
        let script = candidate.join("cli.mjs");
        if script.is_file() {
            return Ok(candidate.clone());
        }
        tried.push(script);
    }
    bail!(
        "cannot find the JavaScript rule host; tried: {}",
        tried
            .iter()
            .map(|path| path.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(", ")
    )
}

fn host_dir() -> anyhow::Result<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(directory) = std::env::var("LINTRS_HOST_DIR") {
        candidates.push(PathBuf::from(directory));
    }
    // <prefix>/bin/lintrs resolves the installed host at <prefix>/host.
    if let Ok(executable) = std::env::current_exe()
        && let Ok(canonical) = executable.canonicalize()
        && let Some(prefix) = canonical.parent().and_then(Path::parent)
    {
        candidates.push(prefix.join("host"));
    }
    candidates.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("host"));
    select_host_dir(&candidates)
}

/// Persistent worker protocol mode forwarded to `host/cli.mjs`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorkerMode {
    /// Generic newline-delimited JSON stdio worker (`--worker`).
    Ndjson,
    /// Bazel persistent worker JSON protocol (`--persistent_worker`).
    Bazel,
}

/// The Node host started on `cli.mjs` (with `config`, if given); callers add
/// the mode's arguments.
/// `--name=value` as one argument, so a value starting with `-` is never
/// read as a flag by the host's argument parser.
fn flag_value(name: &str, value: impl AsRef<std::ffi::OsStr>) -> std::ffi::OsString {
    let mut argument = std::ffi::OsString::from(format!("--{name}="));
    argument.push(value);
    argument
}

fn host_command(config: Option<&Path>, cache_dir: Option<&Path>) -> anyhow::Result<Command> {
    let script = host_dir()?.join("cli.mjs");
    let mut command = Command::new("node");
    // The SDK no longer needs these (it is pre-emitted to plain ESM), but user
    // code does: a TypeScript `--config` or local plugin may use enums,
    // namespaces or parameter properties, and workspace packages may export
    // their sources through the `@typescript/source` condition.
    command
        .args([
            "--conditions=@typescript/source",
            "--experimental-transform-types",
        ])
        .arg(script);
    if let Some(config) = config {
        command.arg(flag_value("config", config));
    }
    if let Some(dir) = cache_dir {
        command.arg(flag_value("cache-dir", dir));
        if std::env::var_os("NODE_V8_COVERAGE").is_none()
            && std::env::var_os("NODE_DISABLE_COMPILE_CACHE").is_none()
        {
            let resolved = if dir.is_absolute() {
                dir.to_path_buf()
            } else {
                std::env::current_dir()?.join(dir)
            };
            command.env("NODE_COMPILE_CACHE", resolved);
        }
    }
    command.env("LINTRS_BINARY", std::env::current_exe()?);
    Ok(command)
}

fn attach_native_binding(command: &mut Command) {
    // The native layout ships lib/liblintrs.node next to bin/lintrs; point the
    // host at it so typed services and native rules work without env setup.
    if std::env::var_os("LINTRS_IN_PROCESS_BINDING").is_none()
        && let Ok(executable) = std::env::current_exe()
        && let Ok(canonical) = executable.canonicalize()
        && let Some(bin) = canonical.parent()
    {
        let binding = bin.join("../lib/liblintrs.node");
        if binding.exists() {
            command.env("LINTRS_IN_PROCESS_BINDING", binding);
            if std::env::var_os("LINTRS_TYPED_NATIVE").is_none() {
                command.env("LINTRS_TYPED_NATIVE", "1");
            }
        }
    }
}

/// `--warm-cache`: populate the V8 compile cache for the host and configuration,
/// then exit 0.
pub fn warm_cache(config: &Path, cache_dir: Option<&Path>) -> anyhow::Result<bool> {
    let mut command = host_command(Some(config), cache_dir)?;
    command.arg("--warm-cache");
    attach_native_binding(&mut command);
    let status = command
        .stdin(Stdio::null())
        .status()
        .context("starting JavaScript rule runtime")?;
    match status.code() {
        Some(0) => Ok(false),
        _ => bail!("ESLint-compatible rule host failed: {status}"),
    }
}

/// A persistent worker's startup flags: defaults every request may override.
pub struct WorkerOptions<'a> {
    pub mode: WorkerMode,
    pub default_config: Option<&'a Path>,
    pub max_rss_mb: Option<f64>,
    pub quiet: bool,
    pub max_warnings: Option<i64>,
    pub fix: bool,
    pub fix_dry_run: bool,
    pub fix_type: &'a [String],
    pub require_native: bool,
    pub no_warn_ignored: bool,
    pub no_error_on_unmatched_pattern: bool,
    pub no_inline_config: bool,
    pub format: &'a str,
    pub concurrency: &'a str,
    pub max_concurrency: Option<usize>,
    pub cache_dir: Option<&'a Path>,
}

/// `--worker` / `--persistent_worker`: keep one warm Node host alive across
/// lint requests received over stdin.
pub fn run_worker(options: &WorkerOptions<'_>) -> anyhow::Result<bool> {
    let WorkerOptions {
        mode,
        default_config,
        max_rss_mb,
        quiet,
        max_warnings,
        fix,
        fix_dry_run,
        fix_type,
        require_native,
        no_warn_ignored,
        no_error_on_unmatched_pattern,
        no_inline_config,
        format,
        concurrency,
        max_concurrency,
        cache_dir,
    } = *options;
    let mut command = host_command(default_config, cache_dir)?;
    match mode {
        WorkerMode::Ndjson => {
            command.arg("--worker");
        }
        WorkerMode::Bazel => {
            command.arg("--persistent_worker");
        }
    }
    if let Some(limit) = max_rss_mb {
        command.args(["--worker-max-rss", &limit.to_string()]);
    }
    if quiet {
        command.arg("--quiet");
    }
    if let Some(max) = max_warnings {
        command.arg(flag_value("max-warnings", max.to_string()));
    }
    if fix {
        command.arg("--fix");
    }
    if fix_dry_run {
        command.arg("--fix-dry-run");
    }
    for kind in fix_type {
        command.arg(flag_value("fix-type", kind));
    }
    if require_native {
        command.arg("--require-native");
    }
    if no_warn_ignored {
        command.arg("--no-warn-ignored");
    }
    if no_error_on_unmatched_pattern {
        command.arg("--no-error-on-unmatched-pattern");
    }
    if no_inline_config {
        command.arg("--no-inline-config");
    }
    if format != "unix" {
        command.args(["--format", format]);
    }
    if concurrency != "off" {
        command.args(["--concurrency", concurrency]);
    }
    if let Some(max) = max_concurrency {
        command.args(["--max-concurrency", &max.to_string()]);
    }
    attach_native_binding(&mut command);
    #[cfg(unix)]
    let _protocol = route_protocol_fd(&mut command, "LINTRS_WORKER_PROTOCOL_FD")
        .context("routing the worker protocol")?;
    let status = command
        .stdin(Stdio::inherit())
        .status()
        .context("starting JavaScript rule runtime")?;
    match status.code() {
        Some(0) => Ok(false),
        _ => bail!("ESLint-compatible rule host failed: {status}"),
    }
}

/// Startup flags for `--lsp`.
pub struct LspOptions<'a> {
    pub config: Option<&'a Path>,
    pub quiet: bool,
    pub require_native: bool,
    pub cache_dir: Option<&'a Path>,
}

/// `--lsp`: run as a Language Server Protocol server over stdio. The server
/// exits 0 after `shutdown` and `exit`, and 1 when the client exits it (or
/// closes stdin) without `shutdown`, as the LSP specification asks.
pub fn run_lsp(options: &LspOptions<'_>) -> anyhow::Result<bool> {
    let LspOptions {
        config,
        quiet,
        require_native,
        cache_dir,
    } = *options;
    let mut command = host_command(config, cache_dir)?;
    command.arg("--lsp");
    if quiet {
        command.arg("--quiet");
    }
    if require_native {
        command.arg("--require-native");
    }
    attach_native_binding(&mut command);
    #[cfg(unix)]
    let _protocol = route_protocol_fd(&mut command, "LINTRS_LSP_PROTOCOL_FD")
        .context("routing the LSP protocol")?;
    let status = command
        .stdin(Stdio::inherit())
        .status()
        .context("starting JavaScript rule runtime")?;
    match status.code() {
        Some(0) => Ok(false),
        Some(1) => Ok(true),
        _ => bail!("ESLint-compatible rule host failed: {status}"),
    }
}

/// Gives a stdio protocol (a worker's or the language server's) its own
/// descriptor: this process's stdout becomes the host's fd 3 (advertised in
/// `env_name`), and the host's fd 1 goes to stderr, so child processes,
/// native code or `fs.writeSync(1)` cannot interleave with protocol frames.
/// The returned descriptor must outlive the spawn.
#[cfg(unix)]
fn route_protocol_fd(
    command: &mut Command,
    env_name: &str,
) -> std::io::Result<std::os::fd::OwnedFd> {
    use std::os::fd::{AsFd, AsRawFd};
    use std::os::unix::process::CommandExt;

    unsafe extern "C" {
        fn dup2(old: i32, new: i32) -> i32;
        fn fcntl(fd: i32, cmd: i32, ...) -> i32;
    }
    const PROTOCOL_FD: i32 = 3;
    // The same value on Linux, macOS and the BSDs.
    const F_SETFD: i32 = 2;

    let protocol = std::io::stdout().as_fd().try_clone_to_owned()?;
    let stderr = std::io::stderr().as_fd().try_clone_to_owned()?;
    let raw = protocol.as_raw_fd();
    command
        .stdout(Stdio::from(stderr))
        .env(env_name, PROTOCOL_FD.to_string());
    // SAFETY: the hook only makes async-signal-safe calls on descriptors this
    // process owns until exec.
    unsafe {
        command.pre_exec(move || {
            // dup2 leaves the copy without close-on-exec; a descriptor that
            // already is fd 3 needs the flag cleared instead.
            let result = if raw == PROTOCOL_FD {
                fcntl(PROTOCOL_FD, F_SETFD, 0)
            } else {
                dup2(raw, PROTOCOL_FD)
            };
            if result == -1 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    Ok(protocol)
}

/// `--print-config`: ESLint's calculated config for `file`, as ESLint prints it.
pub fn print_config(config: &Path, file: &Path, cache_dir: Option<&Path>) -> anyhow::Result<bool> {
    let status = host_command(Some(config), cache_dir)?
        .arg("--print-config")
        .arg(file)
        .stdin(Stdio::null())
        .status()
        .context("starting JavaScript rule runtime")?;
    match status.code() {
        Some(0) => Ok(false),
        _ => bail!("ESLint-compatible rule host failed: {status}"),
    }
}

pub struct RunOptions<'a> {
    pub config: &'a Path,
    pub paths: &'a [PathBuf],
    pub quiet: bool,
    pub max_warnings: Option<i64>,
    pub fix: bool,
    pub fix_dry_run: bool,
    pub fix_type: &'a [String],
    pub require_native: bool,
    pub no_warn_ignored: bool,
    pub no_error_on_unmatched_pattern: bool,
    pub no_inline_config: bool,
    pub files_report: Option<&'a Path>,
    pub format: &'a str,
    pub output_file: Option<&'a Path>,
    pub concurrency: &'a str,
    pub max_concurrency: Option<usize>,
    pub cache_dir: Option<&'a Path>,
}

const MAX_INLINE_PATH_BYTES: usize = 64 * 1024;

struct TempPathsFile(PathBuf);

impl TempPathsFile {
    fn create(paths: &[PathBuf]) -> anyhow::Result<Self> {
        let dir = std::env::temp_dir();
        let pid = std::process::id();
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        for attempt in 0u32..1024 {
            let candidate = dir.join(format!("lintrs-paths-{pid}-{nanos}-{attempt}.json"));
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            match options.open(&candidate) {
                Ok(file) => {
                    let guard = Self(candidate);
                    let mut writer = BufWriter::new(file);
                    serde_json::to_writer(&mut writer, paths)
                        .context("writing temporary host paths file")?;
                    writer
                        .flush()
                        .context("flushing temporary host paths file")?;
                    return Ok(guard);
                }
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(err) => {
                    return Err(err).context("creating temporary host paths file");
                }
            }
        }
        bail!("could not allocate unique temporary host paths file")
    }
}

impl Drop for TempPathsFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

pub fn run(options: &RunOptions<'_>) -> anyhow::Result<bool> {
    let mut command = host_command(Some(options.config), options.cache_dir)?;
    if options.quiet {
        command.arg("--quiet");
    }
    if let Some(max) = options.max_warnings {
        command.arg(flag_value("max-warnings", max.to_string()));
    }
    if options.fix {
        command.arg("--fix");
    }
    if options.fix_dry_run {
        command.arg("--fix-dry-run");
    }
    for kind in options.fix_type {
        command.arg(flag_value("fix-type", kind));
    }
    if options.require_native {
        command.arg("--require-native");
    }
    if options.no_warn_ignored {
        command.arg("--no-warn-ignored");
    }
    if options.no_error_on_unmatched_pattern {
        command.arg("--no-error-on-unmatched-pattern");
    }
    if options.no_inline_config {
        command.arg("--no-inline-config");
    }
    if let Some(path) = options.files_report {
        command.arg(flag_value("files-report", path));
    }
    command.args(["--concurrency", options.concurrency]);
    if let Some(max) = options.max_concurrency {
        command.args(["--max-concurrency", &max.to_string()]);
    }
    if options.format != "unix" {
        command.arg(flag_value("format", options.format));
    }
    if let Some(path) = options.output_file {
        command.arg(flag_value("output-file", path));
    }
    let total_path_bytes: usize = options
        .paths
        .iter()
        .map(|p| p.as_os_str().len().saturating_add(1))
        .sum();
    let _temp_paths = if total_path_bytes > MAX_INLINE_PATH_BYTES {
        let temp = TempPathsFile::create(options.paths)?;
        command.arg(flag_value("paths-file", &temp.0));
        Some(temp)
    } else {
        command.arg("--").args(options.paths);
        None
    };
    attach_native_binding(&mut command);
    let status = command
        .stdin(Stdio::null())
        .status()
        .context("starting JavaScript rule runtime")?;
    match status.code() {
        Some(0) => Ok(false),
        Some(1) => Ok(true),
        _ => bail!("ESLint-compatible rule host failed: {status}"),
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    use super::select_host_dir;

    #[test]
    fn global_comments_require_host_acknowledgement() {
        for label in ["global", "globals"] {
            for separator in [" ", "\n"] {
                let mut input = serde_json::json!({
                    "files": [{
                        "filePath": "sample.ts",
                        "text": format!("/* {label}{separator}value: readonly */\nvalue;\n"),
                        "messages": [],
                        "usedDeprecatedRules": [],
                        "skippedRules": [],
                        "noInlineConfig": false,
                        "reportUnusedDisableDirectives": 0,
                        "reportUnusedInlineConfigs": 0,
                    }],
                    "knownRules": [],
                });
                assert!(super::finalize(serde_json::from_value(input.clone()).unwrap()).is_err());
                input["files"][0]["handledInlineGlobals"] = serde_json::json!(true);
                let results =
                    super::finalize(serde_json::from_value(input.clone()).unwrap()).unwrap();
                assert_eq!(results.len(), 1);
                assert!(results[0].messages.is_empty());
                // Under `noInlineConfig` ESLint warns instead.
                input["files"][0]["noInlineConfig"] = serde_json::json!(true);
                input["files"][0]["handledInlineGlobals"] = serde_json::json!(false);
                let results = super::finalize(serde_json::from_value(input).unwrap()).unwrap();
                assert_eq!(results[0].messages.len(), 1);
                assert_eq!(results[0].messages[0].severity, 1);
                assert_eq!(
                    results[0].messages[0].message,
                    format!(
                        "'/* {label}{separator}value: readonly */' has no effect because you have 'noInlineConfig' setting in your config."
                    )
                );
            }
        }
    }

    /// `exported` (applied by the host) and `eslint-env` (ignored under flat
    /// config) comments report nothing, as in ESLint.
    #[test]
    fn exported_and_eslint_env_comments_report_nothing() {
        for text in [
            "/* exported value */\nvar value;\n",
            "/* eslint-env node */\nvalue;\n",
        ] {
            for path in ["sample.js", "sample.ts"] {
                let input = serde_json::json!({
                    "files": [{
                        "filePath": path,
                        "text": text,
                        "messages": [],
                        "usedDeprecatedRules": [],
                        "skippedRules": [],
                        "noInlineConfig": false,
                        "reportUnusedDisableDirectives": 2,
                        "reportUnusedInlineConfigs": 2,
                    }],
                    "knownRules": [],
                });
                let results = super::finalize(serde_json::from_value(input).unwrap()).unwrap();
                assert!(results[0].messages.is_empty(), "{path}: {text}");
            }
        }
    }

    /// A file only native rules ran on is not parsed by oxc before finalize;
    /// if it does not parse, its results stand without directives.
    #[test]
    fn finalize_keeps_results_of_a_file_whose_comments_do_not_parse() {
        let input = serde_json::json!({
            "files": [{
                "filePath": "native.ts",
                "text": "// eslint-disable-next-line\nconst = ;\nvalue;\n",
                "messages": [{
                    "ruleId": "demo/rule",
                    "severity": 2,
                    "message": "native finding",
                    "line": 3,
                    "column": 1,
                    "nodeType": null,
                }],
                "usedDeprecatedRules": [],
                "skippedRules": [],
                "noInlineConfig": false,
                "reportUnusedDisableDirectives": 2,
                "reportUnusedInlineConfigs": 0,
            }],
            "knownRules": ["demo/rule"],
        });
        let results = super::finalize(serde_json::from_value(input).unwrap()).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(
            results[0]
                .messages
                .iter()
                .map(|message| message.message.as_str())
                .collect::<Vec<_>>(),
            ["native finding"]
        );
    }

    /// `text` leaves a BOM out, for directives' locations; `source` keeps
    /// it, as ESLint's does, with and without directive comments.
    #[test]
    fn finalize_puts_a_bom_back_in_source() {
        for text in [
            "value;\n",
            "// eslint-disable-next-line other/rule\nvalue;\n",
        ] {
            let input = serde_json::json!({
                "files": [{
                    "filePath": "sample.ts",
                    "text": text,
                    "hasBOM": true,
                    "messages": [{
                        "ruleId": "demo/rule",
                        "severity": 2,
                        "message": "finding",
                        "line": if text.starts_with("//") { 2 } else { 1 },
                        "column": 1,
                        "nodeType": null,
                    }],
                    "usedDeprecatedRules": [],
                    "skippedRules": [],
                    "noInlineConfig": false,
                    "reportUnusedDisableDirectives": 0,
                    "reportUnusedInlineConfigs": 0,
                }],
                "knownRules": ["demo/rule", "other/rule"],
            });
            let results = super::finalize(serde_json::from_value(input).unwrap()).unwrap();
            assert_eq!(results[0].messages.len(), 1);
            assert_eq!(
                results[0].source.as_deref(),
                Some(format!("\u{FEFF}{text}").as_str())
            );
        }
    }

    /// Plugin rules a directive names are known per file, from the host.
    #[test]
    fn finalize_accepts_rules_the_file_resolved() {
        let mut input = serde_json::json!({
            "files": [{
                "filePath": "sample.ts",
                "text": "// eslint-disable-next-line demo/rule\nvalue;\n",
                "messages": [],
                "usedDeprecatedRules": [],
                "skippedRules": [],
                "noInlineConfig": false,
                "reportUnusedDisableDirectives": 0,
                "reportUnusedInlineConfigs": 0,
            }],
            "knownRules": [],
        });
        let messages = |input: &serde_json::Value| {
            super::finalize(serde_json::from_value(input.clone()).unwrap()).unwrap()[0]
                .messages
                .iter()
                .map(|message| message.message.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            messages(&input),
            ["Definition for rule 'demo/rule' was not found."]
        );
        input["files"][0]["knownRules"] = serde_json::json!(["demo/rule"]);
        assert!(messages(&input).is_empty());
    }

    #[test]
    fn directive_rule_ids_come_from_comments_only() {
        let input = serde_json::json!({
            "filePath": "sample.ts",
            "text": "const code = \"// eslint-disable-line sb/x\";\n// eslint-disable-next-line p/a/b, 'q/r' -- why\nvalue;\n/* eslint p/s: off */\n// eslint-disable p/t\n",
        });
        let ids: Vec<String> =
            serde_json::from_str(&super::directive_rule_ids_json(&input.to_string()).unwrap())
                .unwrap();
        assert_eq!(ids, ["p/a/b", "q/r"]);
    }

    #[test]
    fn inline_comments_skip_files_that_do_not_parse() {
        let dir = tempfile::tempdir().unwrap();
        let broken = dir.path().join("broken.js");
        let jsx = dir.path().join("jsx.js");
        fs::write(&broken, "/* eslint no-debugger: off */\nconst = ;\n").unwrap();
        fs::write(&jsx, "/* eslint no-debugger: off */\nconst a = <div />;\n").unwrap();
        let output =
            super::inline_comments_json(&serde_json::to_string(&[&broken, &jsx]).unwrap()).unwrap();
        let found: Vec<serde_json::Value> = serde_json::from_str(&output).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0]["filePath"], jsx.to_str().unwrap());
    }

    #[test]
    fn inline_comments_scan_in_memory_text_instead_of_disk() {
        let dir = tempfile::tempdir().unwrap();
        let saved = dir.path().join("saved.ts");
        // On disk without inline configuration; in memory with it.
        fs::write(&saved, "console.log(1);\n").unwrap();
        let unsaved = dir.path().join("unsaved.ts");
        let input = serde_json::json!([
            { "filePath": saved, "text": "/* eslint no-console: off */\nconsole.log(1);\n" },
            { "filePath": unsaved, "text": "\u{feff}/* global answer */\nanswer;\n" },
        ]);
        let output = super::inline_comments_json(&input.to_string()).unwrap();
        let found: Vec<serde_json::Value> = serde_json::from_str(&output).unwrap();
        let paths: Vec<_> = found
            .iter()
            .map(|entry| entry["filePath"].clone())
            .collect();
        assert_eq!(
            paths,
            [
                serde_json::json!(saved.to_str().unwrap()),
                serde_json::json!(unsaved.to_str().unwrap())
            ]
        );
    }

    #[test]
    fn comments_accept_top_level_returns_from_typescript_parser() {
        let comments = super::source_comments(
            std::path::Path::new("query.ts"),
            "if (!inputs.length) return; // guarded\nrun(inputs);",
        )
        .unwrap()
        .unwrap();
        assert_eq!(comments.len(), 1);
        assert_eq!(comments[0].value, " guarded");
    }

    #[test]
    fn host_dir_prefers_candidates_in_order() {
        let root = tempfile::tempdir().unwrap();
        let env_dir = root.path().join("env-host");
        let prefix_host = root.path().join("prefix/host");
        let manifest_host = root.path().join("repo/host");
        for directory in [&env_dir, &prefix_host, &manifest_host] {
            fs::create_dir_all(directory).unwrap();
        }
        let candidates = vec![env_dir.clone(), prefix_host.clone(), manifest_host.clone()];
        assert!(select_host_dir(&candidates).is_err());
        fs::write(manifest_host.join("cli.mjs"), "").unwrap();
        assert_eq!(select_host_dir(&candidates).unwrap(), manifest_host);
        fs::write(prefix_host.join("cli.mjs"), "").unwrap();
        assert_eq!(select_host_dir(&candidates).unwrap(), prefix_host);
        fs::write(env_dir.join("cli.mjs"), "").unwrap();
        assert_eq!(select_host_dir(&candidates).unwrap(), env_dir);
        assert!(
            select_host_dir(&[PathBuf::from("definitely-missing")])
                .unwrap_err()
                .to_string()
                .contains("definitely-missing")
        );
    }

    #[test]
    fn streaming_finalizer_sorts_results_and_respects_keep_source() {
        let known_rules: std::collections::HashSet<String> =
            ["demo/rule".to_owned()].into_iter().collect();
        let finalizer = super::StreamingFinalizer::new(known_rules, false);
        let b = serde_json::json!({
            "filePath": "/tmp/b.js",
            "text": "const x = 1;\n",
            "messages": [{
                "ruleId": "demo/rule",
                "severity": 2,
                "message": "bad b",
                "line": 1,
                "column": 1,
                "nodeType": "Identifier",
                "suggestions": [],
            }],
            "usedDeprecatedRules": [],
            "skippedRules": [],
            "noInlineConfig": false,
            "reportUnusedDisableDirectives": 1,
            "reportUnusedInlineConfigs": 0,
        });
        let a = serde_json::json!({
            "filePath": "/tmp/a.js",
            "text": "/* eslint-disable demo/rule */\nconst y = 2;\n",
            "messages": [{
                "ruleId": "demo/rule",
                "severity": 2,
                "message": "suppressed a",
                "line": 2,
                "column": 1,
                "nodeType": "Identifier",
                "suggestions": [],
            }],
            "usedDeprecatedRules": [],
            "skippedRules": [],
            "noInlineConfig": false,
            "reportUnusedDisableDirectives": 1,
            "reportUnusedInlineConfigs": 0,
        });
        finalizer.push_json(b.to_string()).unwrap();
        finalizer.push_json(a.to_string()).unwrap();
        let results = finalizer.finish().unwrap();
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].file_path, "/tmp/a.js");
        assert!(results[0].messages.is_empty());
        assert_eq!(results[1].file_path, "/tmp/b.js");
        assert_eq!(results[1].messages.len(), 1);
        assert_eq!(results[1].source, None);
    }

    #[test]
    fn skip_comments_fast_path_preserves_order_and_source_ownership() {
        let mut known = super::HashSet::new();
        known.insert("demo/rule".to_owned());
        let finalizer = super::StreamingFinalizer::new(known, true);
        let payload = serde_json::json!({
            "filePath": "/tmp/global.js",
            "text": "const globalThisCopy = globalThis;\n",
            "skipComments": true,
            "messages": [
                {
                    "ruleId": "demo/rule",
                    "severity": 2,
                    "message": "later",
                    "line": 2,
                    "column": 1,
                    "nodeType": "Identifier",
                    "suggestions": [],
                },
                {
                    "ruleId": "demo/rule",
                    "severity": 2,
                    "message": "earlier",
                    "line": 1,
                    "column": 7,
                    "nodeType": "Identifier",
                    "suggestions": [],
                }
            ],
            "usedDeprecatedRules": [],
            "skippedRules": [],
            "noInlineConfig": false,
            "reportUnusedDisableDirectives": 1,
            "reportUnusedInlineConfigs": 0,
        });
        finalizer.push_json(payload.to_string()).unwrap();
        let results = finalizer.finish().unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].messages.len(), 2);
        assert_eq!(results[0].messages[0].line, 1);
        assert_eq!(results[0].messages[1].line, 2);
        assert_eq!(
            results[0].source.as_deref(),
            Some("const globalThisCopy = globalThis;\n")
        );

        // Without keep_source, neither the fast path nor a file that failed
        // to parse keeps its source.
        let mut known = super::HashSet::new();
        known.insert("demo/rule".to_owned());
        let finalizer = super::StreamingFinalizer::new(known, false);
        let mut failed = payload.clone();
        failed["filePath"] = serde_json::json!("/tmp/failed.js");
        failed["skipComments"] = serde_json::json!(false);
        failed["messages"] = serde_json::json!([{
            "ruleId": null,
            "severity": 2,
            "fatal": true,
            "message": "Parsing error: Unexpected token",
            "line": 1,
            "column": 1,
        }]);
        finalizer
            .push_batch_json(serde_json::json!([payload, failed]).to_string())
            .unwrap();
        let results = finalizer.finish().unwrap();
        assert_eq!(results.len(), 2);
        assert!(results.iter().all(|result| result.source.is_none()));
    }

    #[test]
    fn write_unix_matches_eslint_unix_format() {
        let mut empty = Vec::new();
        super::write_unix(&[], &mut empty).unwrap();
        assert_eq!(String::from_utf8(empty).unwrap(), "\n");

        let single = crate::diagnostic::LintResult::new(
            "a.ts".to_owned(),
            "",
            vec![crate::diagnostic::LintMessage {
                rule_id: Some("no-debugger".to_owned()),
                severity: 2,
                message: "Unexpected 'debugger' statement.".to_owned(),
                line: 1,
                column: 1,
                node_type: None,
                message_id: None,
                end_line: None,
                end_column: None,
                fatal: false,
                fix: None,
                suggestions: Vec::new(),
                suppressions: None,
            }],
            Vec::new(),
        );
        let mut one = Vec::new();
        super::write_unix(std::slice::from_ref(&single), &mut one).unwrap();
        assert_eq!(
            String::from_utf8(one).unwrap(),
            "a.ts:1:1: Unexpected 'debugger' statement. [Error/no-debugger]\n\n1 problem\n"
        );

        let unlocated = crate::diagnostic::LintResult::new(
            "b.ts".to_owned(),
            "",
            vec![crate::diagnostic::LintMessage::fatal(
                "Parsing error".to_owned(),
                crate::diagnostic::UNLOCATED,
                crate::diagnostic::UNLOCATED,
            )],
            Vec::new(),
        );
        let mut two = Vec::new();
        super::write_unix(&[single, unlocated], &mut two).unwrap();
        assert_eq!(
            String::from_utf8(two).unwrap(),
            "a.ts:1:1: Unexpected 'debugger' statement. [Error/no-debugger]\nb.ts:0:0: Parsing error [Error]\n\n2 problems\n"
        );
    }

    #[test]
    fn finish_to_output_writes_file_creating_parent_dirs_and_rejects_directories() {
        let dir = tempfile::tempdir().unwrap();
        let output_path = dir.path().join("nested/dir/report.json");
        let known: std::collections::HashSet<String> =
            ["demo/rule".to_owned()].into_iter().collect();
        let finalizer = super::StreamingFinalizer::new(known.clone(), true);
        let payload = serde_json::json!({
            "filePath": "/tmp/a.js",
            "text": "debugger;\n",
            "messages": [{
                "ruleId": "demo/rule",
                "severity": 2,
                "message": "bad",
                "line": 1,
                "column": 1,
                "nodeType": "DebuggerStatement",
                "suggestions": [],
            }],
            "usedDeprecatedRules": [],
            "skippedRules": [],
            "noInlineConfig": false,
            "reportUnusedDisableDirectives": 0,
            "reportUnusedInlineConfigs": 0,
        });
        finalizer.push_json(payload.to_string()).unwrap();
        let has_errors = finalizer
            .finish_to_output("json", false, None, Some(&output_path))
            .unwrap();
        assert!(has_errors);
        let written: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&output_path).unwrap()).unwrap();
        assert_eq!(written.as_array().unwrap().len(), 1);
        assert_eq!(written[0]["filePath"], "/tmp/a.js");

        let dir_finalizer = super::StreamingFinalizer::new(known, false);
        let err = dir_finalizer
            .finish_to_output("unix", false, None, Some(dir.path()))
            .unwrap_err();
        assert!(
            err.to_string()
                .contains("Cannot write to output file path, it is a directory"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn temp_paths_file_writes_valid_json_and_unlinks_on_drop() {
        let paths = vec![PathBuf::from("src/a.ts"), PathBuf::from("src/b.ts")];
        let created_path = {
            let guard = super::TempPathsFile::create(&paths).unwrap();
            let path = guard.0.clone();
            assert!(path.is_file(), "temp paths file should exist while live");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = fs::metadata(&path).unwrap().permissions().mode();
                assert_eq!(mode & 0o777, 0o600);
            }
            let decoded: Vec<PathBuf> =
                serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
            assert_eq!(decoded, paths);
            path
        };
        assert!(
            !created_path.exists(),
            "temp paths file should be unlinked on drop"
        );
    }
}
