use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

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
                        .map(|file| finalize_file(file, known_rules))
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
/// inline configuration comment (`/* eslint ... */`, `/* global ... */`, `#`
/// in GraphQL), its path and comments, in input order. The files are read
/// and checked on all cores, so the host never reads every file just to look
/// for one.
pub fn inline_comments() -> anyhow::Result<()> {
    let input = std::io::read_to_string(std::io::stdin().lock())?;
    print!("{}", inline_comments_json(&input)?);
    Ok(())
}

/// The `--inline-comments` transform as a function, for the in-process binding.
pub fn inline_comments_json(input: &str) -> anyhow::Result<String> {
    let paths: Vec<PathBuf> = serde_json::from_str(input)?;
    let pattern = regex::Regex::new(r"(?:/\*|#)\s*(?:eslint|globals?)\s")?;
    let threads = std::thread::available_parallelism().map_or(1, std::num::NonZero::get);
    let chunk = paths.len().div_ceil(threads).max(1);
    let found = std::thread::scope(|scope| {
        let workers: Vec<_> = paths
            .chunks(chunk)
            .map(|paths| {
                let pattern = &pattern;
                scope.spawn(move || {
                    let mut found = Vec::new();
                    for path in paths {
                        let text = std::fs::read_to_string(path)
                            .with_context(|| format!("reading {}", path.display()))?;
                        let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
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

fn finalize_file(file: HostFile, known_rules: &HashSet<String>) -> anyhow::Result<LintResult> {
    if file.parse_failed {
        let mut result = LintResult::new(
            file.file_path.to_string_lossy().into_owned(),
            &file.text,
            file.messages,
            Vec::new(),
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
    let comments = if may_have_directives(&file.text, extra_prefixes) {
        // Only files no JavaScript rule ran on can fail here (the others got
        // their parsing error before): their native results stand, and
        // without comments no directive applies to them.
        source_comments(&file.file_path, &file.text)?.unwrap_or_default()
    } else {
        Vec::new()
    };
    let is_global = |comment: &Comment| {
        comment.kind == CommentKind::Block
            && matches!(
                comment.value.split_whitespace().next(),
                Some("global" | "globals")
            )
    };
    for comment in &comments {
        let value = comment.value.trim();
        if (is_global(comment) && (!file.handled_inline_globals || file.no_inline_config))
            || (comment.kind == CommentKind::Block && value.starts_with("exported "))
            || (file.no_inline_config
                && (value.starts_with("eslint-")
                    || directives::is_extra_directive(&comment.value, extra_prefixes)))
        {
            bail!(
                "unsupported inline configuration in {} at byte {}; unused-inline severity {}",
                file.file_path.display(),
                comment.start,
                file.report_unused_inline_configs
            );
        }
    }
    let index = LineIndex::with_js_line_terminators(&file.text, !is_graphql);
    let disable_comments: Vec<_> = comments
        .iter()
        .filter(|comment| {
            !(comment.value.trim().starts_with("eslint ")
                || file.handled_inline_globals && is_global(comment))
        })
        .cloned()
        .collect();
    let directives = directives::collect(
        &index,
        &disable_comments,
        if is_graphql { "GraphQL" } else { "TypeScript" },
        extra_prefixes,
        &|id| known_rules.contains(id),
    );
    let mut all = directives.problems.clone();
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
    let mut result = LintResult::new(
        file.file_path.to_string_lossy().into_owned(),
        &file.text,
        messages,
        suppressed,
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

/// The Node host started on `cli.mjs` with `config`; callers add the mode's arguments.
fn host_command(config: &Path) -> anyhow::Result<Command> {
    let script = host_dir()?.join("cli.mjs");
    let mut command = Command::new("node");
    command
        .args([
            "--conditions=@typescript/source",
            "--experimental-transform-types",
        ])
        .arg(script)
        .arg("--config")
        .arg(config);
    command.env("LINTRS_BINARY", std::env::current_exe()?);
    Ok(command)
}

/// `--print-config`: ESLint's calculated config for `file`, as ESLint prints it.
pub fn print_config(config: &Path, file: &Path) -> anyhow::Result<bool> {
    let status = host_command(config)?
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

pub fn run(
    config: &Path,
    paths: &[PathBuf],
    quiet: bool,
    require_native: bool,
    files_report: Option<&Path>,
    json: bool,
    concurrency: &str,
) -> anyhow::Result<bool> {
    let mut command = host_command(config)?;
    if quiet {
        command.arg("--quiet");
    }
    if require_native {
        command.arg("--require-native");
    }
    if let Some(path) = files_report {
        command.arg("--files-report").arg(path);
    }
    command.args(["--concurrency", concurrency]);
    if json {
        command.args(["--format", "json"]);
    }
    command.arg("--").args(paths);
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
                input["files"][0]["noInlineConfig"] = serde_json::json!(true);
                assert!(super::finalize(serde_json::from_value(input).unwrap()).is_err());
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
}
