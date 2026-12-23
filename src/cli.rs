//! The `lintrs` command line. The binary and the npm launcher's in-process
//! path (`parseCli` in the Node binding) both parse with this definition, so
//! clap stays the single source of truth for argument semantics.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use clap::{ArgGroup, CommandFactory, Parser};
use serde::{Serialize, Serializer};

/// Runs unchanged ESLint-compatible rules with Rust parsing and type services.
// Serialized (camelCase) as the options of the in-process launcher's
// `runCli`, so a new flag reaches the host without launcher changes.
#[derive(Parser, Serialize)]
#[command(name = "lintrs", version)]
#[command(group(ArgGroup::new("worker_mode").args(["worker", "persistent_worker"])))]
#[command(group(ArgGroup::new("daemon_mode").args(["worker", "persistent_worker", "lsp"])))]
#[serde(rename_all = "camelCase")]
pub struct Cli {
    /// Flat-config module. Defaults to `eslint.config.mjs`.
    #[arg(short, long)]
    pub config: Option<PathBuf>,
    /// Finalize JSON diagnostics emitted by the JavaScript rule host.
    #[arg(long, hide = true)]
    #[serde(skip)]
    pub finalize_host: bool,
    /// Output format: `unix` (default), `json`, an ESLint formatter name, or a path to a formatter module.
    #[arg(short, long, value_name = "format", default_value = "unix")]
    pub format: String,
    /// Specify file to write report to.
    #[arg(short = 'o', long, value_name = "file", conflicts_with = "daemon_mode")]
    pub output_file: Option<PathBuf>,
    /// Run only error-level rules and report only errors.
    #[arg(long)]
    pub quiet: bool,
    /// Number of warnings to trigger a nonzero exit code. Default: `-1` (no limit).
    #[arg(
        long,
        value_name = "n",
        allow_hyphen_values = true,
        value_parser = parse_safe_i64,
        conflicts_with = "lsp"
    )]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_warnings: Option<i64>,
    /// Automatically fix problems.
    #[arg(long)]
    pub fix: bool,
    /// Automatically fix problems without saving the changes to the file system.
    #[arg(long)]
    pub fix_dry_run: bool,
    /// Specify the types of fixes to apply (`directive`, `problem`, `suggestion`, `layout`).
    #[arg(long, value_name = "type", value_parser = parse_fix_type_arg)]
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub fix_type: Vec<String>,
    /// Fail if an enabled rule needs the JavaScript rule runtime.
    #[arg(long)]
    pub require_native: bool,
    /// Write the paths of all linted files as JSON, including clean files in quiet mode.
    #[arg(long, conflicts_with = "daemon_mode")]
    pub files_report: Option<PathBuf>,
    /// Lint in parallel worker threads: a positive count, `auto`, or `off`.
    #[arg(long, value_name = "n|auto|off", default_value = "off", allow_hyphen_values = true, value_parser = parse_concurrency)]
    pub concurrency: Concurrency,
    /// At most this many worker threads, whatever `--concurrency` asks for
    /// (fallback: `LINTRS_MAX_CONCURRENCY`).
    #[arg(long, value_name = "n", allow_hyphen_values = true, value_parser = parse_positive_usize)]
    pub max_concurrency: Option<usize>,
    /// Print the configuration for the given file.
    #[arg(long, value_name = "path", conflicts_with = "daemon_mode")]
    pub print_config: Option<PathBuf>,
    /// Populate the Node.js V8 compile cache for the host and configuration, then exit.
    #[arg(long, conflicts_with = "daemon_mode")]
    pub warm_cache: bool,
    /// Directory for the Node.js V8 compile cache.
    #[arg(long, value_name = "dir")]
    pub cache_dir: Option<PathBuf>,
    /// Run as a persistent NDJSON worker reading lint requests from stdin.
    #[arg(long, conflicts_with_all = ["persistent_worker", "lsp"])]
    #[serde(skip)]
    pub worker: bool,
    /// Run as a Bazel persistent JSON worker reading WorkRequests from stdin.
    #[arg(
        long = "persistent_worker",
        alias = "persistent-worker",
        conflicts_with_all = ["worker", "lsp"]
    )]
    #[serde(skip)]
    pub persistent_worker: bool,
    /// Run as a Language Server Protocol (LSP) server over stdio, for editors.
    #[arg(
        long,
        conflicts_with_all = ["worker_mode", "fix", "fix_dry_run", "fix_type"]
    )]
    #[serde(skip)]
    pub lsp: bool,
    /// Exit cleanly after completing a worker request if RSS exceeds this limit (MiB).
    #[arg(long, value_name = "MB", value_parser = parse_positive_f64, requires = "worker_mode")]
    #[serde(skip)]
    pub worker_max_rss: Option<f64>,
    /// Accepted for ESLint compatibility: lintrs never searches parent
    /// directories for a configuration, so this changes nothing.
    #[arg(long)]
    pub no_config_lookup: bool,
    /// Suppress warnings when the file list includes ignored files.
    #[arg(long, conflicts_with = "lsp")]
    pub no_warn_ignored: bool,
    /// Prevent errors when a pattern is unmatched.
    #[arg(long, conflicts_with = "lsp")]
    pub no_error_on_unmatched_pattern: bool,
    /// Prevent comments from changing config or rules.
    #[arg(long, conflicts_with = "lsp")]
    pub no_inline_config: bool,
    /// Accepted for ESLint compatibility (lintrs does not use a per-file result cache).
    #[arg(long, conflicts_with = "lsp")]
    #[serde(skip)]
    pub cache: bool,
    /// Accepted for ESLint compatibility (lintrs does not use a per-file result cache).
    #[arg(long, value_name = "path", conflicts_with = "lsp")]
    #[serde(skip)]
    pub cache_location: Option<PathBuf>,
    /// Accepted for ESLint compatibility (`metadata` or `content`).
    #[arg(
        long,
        value_name = "metadata|content",
        value_parser = ["metadata", "content"],
        conflicts_with = "lsp"
    )]
    #[serde(skip)]
    pub cache_strategy: Option<String>,
    /// Files or directories to lint. Default: `.`.
    #[arg(conflicts_with = "daemon_mode")]
    pub paths: Vec<PathBuf>,
}

/// ESLint's `--concurrency` values: `off`, `auto`, or a positive integer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Concurrency {
    Off,
    Auto,
    Count(usize),
}

impl Concurrency {
    pub fn as_host_arg(&self) -> String {
        match self {
            Self::Off => "off".to_owned(),
            Self::Auto => "auto".to_owned(),
            Self::Count(count) => count.to_string(),
        }
    }
}

impl Serialize for Concurrency {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.as_host_arg())
    }
}

/// A positive integer the host (JavaScript) can represent exactly; like
/// ESLint's option parsing, a leading `+` is accepted.
fn parse_positive_usize(value: &str) -> Result<usize, String> {
    const MAX_SAFE_INTEGER: usize = (1 << 53) - 1;
    value
        .parse::<usize>()
        .ok()
        .filter(|count| (1..=MAX_SAFE_INTEGER).contains(count))
        .ok_or_else(|| format!("expected a positive integer, found `{value}`"))
}

/// An integer the host (JavaScript) can represent exactly (`--max-warnings`).
fn parse_safe_i64(value: &str) -> Result<i64, String> {
    const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;
    value
        .parse::<i64>()
        .ok()
        .filter(|count| (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(count))
        .ok_or_else(|| format!("expected an integer, found `{value}`"))
}

fn parse_positive_f64(value: &str) -> Result<f64, String> {
    value
        .parse::<f64>()
        .ok()
        .filter(|number| number.is_finite() && *number > 0.0)
        .ok_or_else(|| format!("expected a positive number, found `{value}`"))
}

fn parse_concurrency(value: &str) -> Result<Concurrency, String> {
    match value {
        "off" => Ok(Concurrency::Off),
        "auto" => Ok(Concurrency::Auto),
        _ => parse_positive_usize(value)
            .map(Concurrency::Count)
            .map_err(|_| format!("expected a positive integer, `auto`, or `off`, found `{value}`")),
    }
}

const VALID_FIX_TYPES: &[&str] = &["directive", "problem", "suggestion", "layout"];

fn parse_fix_type_arg(value: &str) -> Result<String, String> {
    if value.is_empty() {
        return Err(
            "expected one or more of `directive`, `problem`, `suggestion`, `layout`, found ``"
                .to_owned(),
        );
    }
    let mut normalized = Vec::new();
    for item in value.split(',') {
        if !VALID_FIX_TYPES.contains(&item) {
            return Err(format!(
                "expected one or more of `directive`, `problem`, `suggestion`, `layout`, found `{item}`"
            ));
        }
        normalized.push(item);
    }
    Ok(normalized.join(","))
}

fn resolve_max_concurrency(
    cli_value: Option<usize>,
    env_value: Result<String, std::env::VarError>,
) -> anyhow::Result<Option<usize>> {
    if cli_value.is_some() {
        return Ok(cli_value);
    }
    match env_value {
        Ok(value) if !value.is_empty() => parse_positive_usize(&value)
            .map(Some)
            .map_err(|message| anyhow::anyhow!("LINTRS_MAX_CONCURRENCY: {message}")),
        Ok(_) | Err(std::env::VarError::NotPresent) => Ok(None),
        Err(std::env::VarError::NotUnicode(_)) => {
            anyhow::bail!("LINTRS_MAX_CONCURRENCY: expected a positive integer")
        }
    }
}

/// Helper modes the host starts the binary in; they bypass clap and are
/// recognized anywhere in the arguments.
#[derive(Clone, Copy)]
pub enum Helper {
    InlineComments,
    DirectiveRuleIds,
    JsxChildLines,
    ParseGraphql,
    Api,
}

pub enum Invocation {
    Helper(Helper),
    Cli(Box<Cli>),
}

/// ESLint's message and exit status (lib/cli.js) for `--print-config` with paths.
pub const PRINT_CONFIG_WITH_PATHS: &str =
    "The --print-config option must be used with exactly one file name.";
/// ESLint's message (lib/cli.js) when both `--fix` and `--fix-dry-run` are passed.
pub const FIX_AND_FIX_DRY_RUN: &str =
    "The --fix option and the --fix-dry-run option cannot be used together.";
/// ESLint's message (lib/cli.js) when `--fix-type` is used without `--fix` or `--fix-dry-run`.
pub const FIX_TYPE_REQUIRES_FIX: &str =
    "The --fix-type option requires either --fix or --fix-dry-run.";
/// Error message when `--fix`, `--fix-dry-run`, or `--fix-type` is combined with `--warm-cache`.
pub const WARM_CACHE_WITH_FIX: &str =
    "The --warm-cache option cannot be used with --fix, --fix-dry-run, or --fix-type.";

/// Expands `@flagfile` response files (one argument per line, `@@x` escaping a
/// literal `@x`), matching `expandFlagFiles` in `host/persistent-worker.mjs` so
/// CLI callers can pass arbitrarily large file lists without hitting `E2BIG`.
/// Existing `@scope/...` paths on disk and values of options like `-f @scope/x`
/// are preserved verbatim. Relative paths resolve from `cwd`.
fn expand_response_files(args: Vec<OsString>, cwd: &Path) -> Result<Vec<OsString>, clap::Error> {
    if !args
        .iter()
        .skip(1)
        .any(|arg| arg.as_encoded_bytes().starts_with(b"@"))
    {
        return Ok(args);
    }
    let mut command = Cli::command();
    command.build();
    let value_flags: Vec<String> = command
        .get_arguments()
        .filter(|arg| arg.get_action().takes_values())
        .flat_map(|arg| {
            let long = arg.get_long().map(|name| format!("--{name}"));
            let short = arg.get_short().map(|name| format!("-{name}"));
            long.into_iter().chain(short)
        })
        .collect();
    let mut expanded = Vec::with_capacity(args.len());
    let mut iter = args.into_iter();
    if let Some(program) = iter.next() {
        expanded.push(program);
    }
    let mut takes_value = false;
    let mut after_double_dash = false;
    for arg in iter {
        if takes_value {
            takes_value = false;
            expanded.push(arg);
            continue;
        }
        let Some(text) = arg.to_str() else {
            expanded.push(arg);
            continue;
        };
        if !after_double_dash {
            if text == "--" {
                after_double_dash = true;
                expanded.push(arg);
                continue;
            }
            if value_flags.iter().any(|flag| flag == text) {
                takes_value = true;
                expanded.push(arg);
                continue;
            }
        }
        if let Some(escaped) = text.strip_prefix("@@") {
            if cwd.join(text).exists() {
                expanded.push(arg);
            } else {
                expanded.push(OsString::from(format!("@{escaped}")));
            }
            continue;
        }
        if let Some(flagfile) = text.strip_prefix('@')
            && !flagfile.is_empty()
            && !cwd.join(text).exists()
        {
            let path = cwd.join(flagfile);
            if path.is_file() {
                let content = std::fs::read_to_string(&path).map_err(|error| {
                    clap::Error::raw(
                        clap::error::ErrorKind::Io,
                        format!("cannot read response file `{}`: {error}\n", path.display()),
                    )
                })?;
                let mut lines: Vec<&str> = content.split('\n').collect();
                if lines.last() == Some(&"") {
                    lines.pop();
                }
                for line in lines {
                    let line = line.strip_suffix('\r').unwrap_or(line);
                    expanded.push(OsString::from(line));
                }
                continue;
            }
        }
        expanded.push(arg);
    }
    Ok(expanded)
}

/// Parses `args` (including the program name) as the binary does.
pub fn parse<I, T>(args: I) -> Result<Invocation, clap::Error>
where
    I: IntoIterator<Item = T>,
    T: Into<OsString> + Clone,
{
    let args: Vec<OsString> = args.into_iter().map(Into::into).collect();
    for (flag, helper) in [
        ("--inline-comments", Helper::InlineComments),
        ("--directive-rule-ids", Helper::DirectiveRuleIds),
        ("--jsx-child-lines", Helper::JsxChildLines),
        ("--parse-graphql", Helper::ParseGraphql),
        ("--api", Helper::Api),
    ] {
        if args.iter().skip(1).any(|argument| argument == flag) {
            return Ok(Invocation::Helper(helper));
        }
    }
    let args = expand_response_files(args, Path::new(""))?;
    Cli::try_parse_from(args).map(|cli| Invocation::Cli(Box::new(cli)))
}

impl Cli {
    pub fn config_path(&self) -> PathBuf {
        self.config
            .clone()
            .unwrap_or_else(|| PathBuf::from("eslint.config.mjs"))
    }

    /// `--max-concurrency`, else `LINTRS_MAX_CONCURRENCY`; lint runs only.
    pub fn max_concurrency(&self) -> anyhow::Result<Option<usize>> {
        resolve_max_concurrency(
            self.max_concurrency,
            std::env::var("LINTRS_MAX_CONCURRENCY"),
        )
    }

    /// The paths to lint: `.` when none are given.
    pub fn lint_paths(&self) -> Vec<PathBuf> {
        if self.paths.is_empty() {
            vec![PathBuf::from(".")]
        } else {
            self.paths.clone()
        }
    }

    /// Flattened `--fix-type` values (splitting comma-separated lists and
    /// preserving order without duplicates).
    pub fn fix_types(&self) -> Vec<String> {
        let mut types = Vec::new();
        for group in &self.fix_type {
            for item in group.split(',') {
                if !item.is_empty() && !types.iter().any(|existing| existing == item) {
                    types.push(item.to_owned());
                }
            }
        }
        types
    }

    /// Cross-flag validation that emits ESLint-compatible error messages
    /// (exit code 2).
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.print_config.is_some() {
            // ESLint (lib/cli.js) prints the config before it looks at the
            // fix options, so they are ignored rather than rejected.
            return if self.paths.is_empty() {
                Ok(())
            } else {
                Err(PRINT_CONFIG_WITH_PATHS)
            };
        }
        if self.warm_cache && (self.fix || self.fix_dry_run || !self.fix_type.is_empty()) {
            return Err(WARM_CACHE_WITH_FIX);
        }
        if self.fix && self.fix_dry_run {
            return Err(FIX_AND_FIX_DRY_RUN);
        }
        if !self.fix_type.is_empty() && !self.fix && !self.fix_dry_run {
            return Err(FIX_TYPE_REQUIRES_FIX);
        }
        Ok(())
    }
}

/// `parse` as JSON for the npm launcher, which lints in-process for the modes
/// it supports and hands everything else to the binary:
/// `{"mode":"lint"|"printConfig"|"warmCache","options":{...}}` with the
/// binary's defaults (and `LINTRS_MAX_CONCURRENCY`) applied and unset
/// options omitted; `{"mode":"exit","exitCode","stream","message"}` for help,
/// version, and usage errors (`message` is clap's uncolored rendering, or the
/// binary's own message); or
/// `{"mode":"delegate"}` for helper and worker modes (the binary gives a
/// worker its protocol descriptor).
pub fn parse_json(args: &[String]) -> String {
    let arguments = std::iter::once("lintrs").chain(args.iter().map(String::as_str));
    let value = match parse(arguments) {
        Err(error) => serde_json::json!({
            "mode": "exit",
            "exitCode": error.exit_code(),
            "stream": if error.use_stderr() { "stderr" } else { "stdout" },
            "message": error.render().to_string(),
        }),
        Ok(Invocation::Helper(_)) => serde_json::json!({ "mode": "delegate" }),
        Ok(Invocation::Cli(cli)) => cli_json(&cli),
    };
    value.to_string()
}

fn cli_json(cli: &Cli) -> serde_json::Value {
    if cli.finalize_host {
        return serde_json::json!({ "mode": "delegate" });
    }
    if let Err(message) = cli.validate() {
        return serde_json::json!({
            "mode": "exit",
            "exitCode": 2,
            "stream": "stderr",
            "message": format!("{message}\n"),
        });
    }
    if cli.worker || cli.persistent_worker || cli.lsp {
        return serde_json::json!({ "mode": "delegate" });
    }
    let mode = if cli.warm_cache {
        "warmCache"
    } else if cli.print_config.is_some() {
        "printConfig"
    } else {
        "lint"
    };
    // Non-UTF-8 paths do not serialize; the binary handles those.
    let Ok(serde_json::Value::Object(mut options)) = serde_json::to_value(cli) else {
        return serde_json::json!({ "mode": "delegate" });
    };
    options.retain(|_, value| !value.is_null());
    options.insert(
        "config".to_owned(),
        serde_json::to_value(cli.config_path()).unwrap_or_default(),
    );
    let fix_types = cli.fix_types();
    if !fix_types.is_empty() {
        options.insert(
            "fixType".to_owned(),
            serde_json::to_value(fix_types).unwrap_or_default(),
        );
    }
    if mode == "lint" {
        options.insert(
            "paths".to_owned(),
            serde_json::to_value(cli.lint_paths()).unwrap_or_default(),
        );
        match cli.max_concurrency() {
            Ok(Some(max)) => {
                options.insert("maxConcurrency".to_owned(), max.into());
            }
            Ok(None) => {}
            Err(error) => {
                return serde_json::json!({
                    "mode": "exit",
                    "exitCode": 2,
                    "stream": "stderr",
                    "message": format!("lintrs: {error:#}\n"),
                });
            }
        }
    }
    serde_json::json!({ "mode": mode, "options": options })
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;

    use clap::Parser;

    use super::{Cli, Concurrency, parse_concurrency, parse_json, resolve_max_concurrency};

    #[test]
    fn parse_concurrency_accepts_eslint_values() {
        assert_eq!(parse_concurrency("off").unwrap(), Concurrency::Off);
        assert_eq!(parse_concurrency("auto").unwrap(), Concurrency::Auto);
        assert_eq!(parse_concurrency("04").unwrap(), Concurrency::Count(4));
        assert_eq!(parse_concurrency("+2").unwrap(), Concurrency::Count(2));
        assert_eq!(parse_concurrency("3").unwrap().as_host_arg(), "3");
    }

    #[test]
    fn parse_concurrency_rejects_invalid_values() {
        for invalid in [
            "",
            "0",
            "-1",
            "fast",
            "1.5",
            " 4",
            "auto:4",
            "9007199254740992",
        ] {
            assert!(
                parse_concurrency(invalid).is_err(),
                "expected `{invalid}` to be rejected"
            );
        }
    }

    #[test]
    fn cli_parses_max_concurrency() {
        let cli = Cli::try_parse_from([
            "lintrs",
            "--concurrency",
            "auto",
            "--max-concurrency",
            "2",
            "src",
        ])
        .unwrap();
        assert_eq!(cli.concurrency, Concurrency::Auto);
        assert_eq!(cli.max_concurrency, Some(2));

        for args in [
            vec!["lintrs", "--max-concurrency", "0", "src"],
            vec!["lintrs", "--max-concurrency", "-1", "src"],
            vec!["lintrs", "--max-concurrency", "abc", "src"],
            vec!["lintrs", "--max-concurrency", "9007199254740993", "src"],
        ] {
            assert!(
                Cli::try_parse_from(&args).is_err(),
                "expected `{args:?}` to fail CLI parsing"
            );
        }
    }

    #[test]
    fn resolve_max_concurrency_precedence() {
        assert_eq!(
            resolve_max_concurrency(Some(2), Ok("8".to_owned())).unwrap(),
            Some(2)
        );
        assert_eq!(
            resolve_max_concurrency(Some(2), Ok("0".to_owned())).unwrap(),
            Some(2)
        );
        assert_eq!(
            resolve_max_concurrency(None, Ok("4".to_owned())).unwrap(),
            Some(4)
        );
        assert_eq!(
            resolve_max_concurrency(None, Ok(String::new())).unwrap(),
            None
        );
        assert_eq!(
            resolve_max_concurrency(None, Err(std::env::VarError::NotPresent)).unwrap(),
            None
        );
        for invalid in ["0", "-1", "abc"] {
            let err = resolve_max_concurrency(None, Ok(invalid.to_owned())).unwrap_err();
            assert!(
                err.to_string().contains("LINTRS_MAX_CONCURRENCY"),
                "unexpected error for `{invalid}`: {err}"
            );
        }
    }

    fn parsed(args: &[&str]) -> serde_json::Value {
        let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
        serde_json::from_str(&parse_json(&args)).unwrap()
    }

    #[test]
    fn applies_the_binary_defaults() {
        let value = parsed(&[]);
        assert_eq!(value["mode"], "lint");
        // LINTRS_MAX_CONCURRENCY in the test environment may add one.
        let mut options = value["options"].clone();
        options.as_object_mut().unwrap().remove("maxConcurrency");
        assert_eq!(
            options,
            serde_json::json!({
                "config": "eslint.config.mjs",
                "format": "unix",
                "quiet": false,
                "fix": false,
                "fixDryRun": false,
                "requireNative": false,
                "concurrency": "off",
                "warmCache": false,
                "noConfigLookup": false,
                "noWarnIgnored": false,
                "noErrorOnUnmatchedPattern": false,
                "noInlineConfig": false,
                "paths": ["."],
            })
        );
    }

    #[test]
    fn parses_eslint_compat_flags() {
        let compat = parsed(&[
            "--max-warnings",
            "0",
            "--no-warn-ignored",
            "--no-error-on-unmatched-pattern",
            "--no-inline-config",
            "--cache",
            "--cache-location",
            ".eslintcache",
            "--cache-strategy",
            "content",
            "src",
        ]);
        assert_eq!(compat["mode"], "lint");
        assert_eq!(compat["options"]["maxWarnings"], 0);
        assert_eq!(compat["options"]["noWarnIgnored"], true);
        assert_eq!(compat["options"]["noErrorOnUnmatchedPattern"], true);
        assert_eq!(compat["options"]["noInlineConfig"], true);
        assert!(compat["options"].get("cache").is_none());
        assert!(compat["options"].get("cacheLocation").is_none());
        assert!(compat["options"].get("cacheStrategy").is_none());

        assert_eq!(
            parsed(&["--max-warnings", "-1"])["options"]["maxWarnings"],
            -1
        );
        assert_eq!(parsed(&["--max-warnings=+4"])["options"]["maxWarnings"], 4);

        for bad in [
            &["--max-warnings", "abc"][..],
            &["--max-warnings", "1.5"],
            &["--max-warnings", ""],
            &["--max-warnings", "9007199254740992"],
            &["--cache-strategy", "bogus"],
            &["--lsp", "--max-warnings", "0"],
            &["--lsp", "--no-warn-ignored"],
            &["--lsp", "--no-error-on-unmatched-pattern"],
            &["--lsp", "--no-inline-config"],
            &["--lsp", "--cache"],
        ] {
            let err = parsed(bad);
            assert_eq!(err["mode"], "exit", "expected `{bad:?}` to fail");
            assert_eq!(err["exitCode"], 2, "expected exit code 2 for `{bad:?}`");
        }
    }

    #[test]
    fn parses_and_validates_fix_flags() {
        let fix = parsed(&["--fix", "src"]);
        assert_eq!(fix["mode"], "lint");
        assert_eq!(fix["options"]["fix"], true);
        assert_eq!(fix["options"]["fixDryRun"], false);
        assert!(fix["options"].get("fixType").is_none());

        let dry = parsed(&[
            "--fix-dry-run",
            "--fix-type",
            "problem,layout",
            "--fix-type",
            "directive,problem",
        ]);
        assert_eq!(dry["mode"], "lint");
        assert_eq!(dry["options"]["fix"], false);
        assert_eq!(dry["options"]["fixDryRun"], true);
        assert_eq!(
            dry["options"]["fixType"],
            serde_json::json!(["problem", "layout", "directive"])
        );

        for args in [
            &["--fix", "--fix-dry-run"][..],
            &["--fix-type", "problem"],
            &["--fix", "--fix-type", "invalid"],
            &["--fix", "--fix-type", ""],
            &["--fix", "--fix-type", "problem,"],
            &["--fix", "--warm-cache"],
            &["--worker", "--fix", "--fix-dry-run"],
            &["--worker", "--fix-type", "problem"],
        ] {
            let err = parsed(args);
            assert_eq!(err["mode"], "exit", "expected `{args:?}` to fail");
            assert_eq!(err["exitCode"], 2, "expected exit code 2 for `{args:?}`");
            assert_eq!(err["stream"], "stderr");
        }

        // As ESLint: --print-config wins, and the fix options are ignored.
        for args in [
            &["--fix", "--print-config", "a.js"][..],
            &["--fix-dry-run", "--print-config", "a.js"],
            &["--fix", "--fix-dry-run", "--print-config", "a.js"],
            &["--fix-type", "layout", "--print-config", "a.js"],
        ] {
            assert_eq!(parsed(args)["mode"], "printConfig", "`{args:?}`");
        }
        assert_eq!(
            parsed(&["--fix", "--print-config", "a.js", "b.js"])["message"],
            format!("{}\n", super::PRINT_CONFIG_WITH_PATHS)
        );
    }

    #[test]
    fn reports_modes_and_usage_errors() {
        assert_eq!(parsed(&["-c=x.mjs"])["options"]["config"], "x.mjs");
        assert_eq!(
            parsed(&["-o", "out/report.json"])["options"]["outputFile"],
            "out/report.json"
        );
        assert_eq!(
            parsed(&["--output-file=report.txt"])["options"]["outputFile"],
            "report.txt"
        );
        assert_eq!(
            parsed(&["-f", "./custom-formatter.js"])["options"]["format"],
            "./custom-formatter.js"
        );
        assert_eq!(
            parsed(&["--format", "stylish"])["options"]["format"],
            "stylish"
        );
        assert_eq!(
            parsed(&["--max-concurrency", "+3"])["options"]["maxConcurrency"],
            3
        );
        assert_eq!(parsed(&["--warm-cache"])["mode"], "warmCache");
        assert_eq!(parsed(&["--print-config", "a.js"])["mode"], "printConfig");
        assert_eq!(parsed(&["--api"])["mode"], "delegate");
        assert_eq!(parsed(&["--finalize-host"])["mode"], "delegate");
        let error = parsed(&["--config="]);
        assert_eq!(error["mode"], "exit");
        assert_eq!(error["exitCode"], 2);
        assert_eq!(error["stream"], "stderr");
        let version = parsed(&["--version"]);
        assert_eq!(version["exitCode"], 0);
        assert_eq!(version["stream"], "stdout");
        assert_eq!(
            version["message"],
            format!("lintrs {}\n", env!("CARGO_PKG_VERSION"))
        );
        let both = parsed(&["--print-config", "a.js", "b.js"]);
        assert_eq!(both["exitCode"], 2);
        assert_eq!(parsed(&["--worker"])["mode"], "delegate");
        assert_eq!(
            parsed(&["--persistent_worker", "--quiet"])["mode"],
            "delegate"
        );
        assert_eq!(parsed(&["--worker", "src"])["mode"], "exit");
        assert_eq!(parsed(&["--lsp"])["mode"], "delegate");
        assert_eq!(parsed(&["--lsp", "-c", "x.mjs"])["mode"], "delegate");
        assert_eq!(parsed(&["--lsp", "src"])["mode"], "exit");
    }

    #[test]
    fn parses_lsp_flags_and_rejects_conflicts() {
        let lsp = Cli::try_parse_from(["lintrs", "--lsp"]).unwrap();
        assert!(lsp.lsp);
        assert_eq!(lsp.config, None);

        let with_config =
            Cli::try_parse_from(["lintrs", "--lsp", "-c", "custom.mjs", "--quiet"]).unwrap();
        assert!(with_config.lsp);
        assert_eq!(with_config.config.as_deref(), Some("custom.mjs".as_ref()));
        assert!(with_config.quiet);

        for args in [
            &["--lsp", "--worker"][..],
            &["--lsp", "--persistent_worker"],
            &["--lsp", "--print-config", "a.ts"],
            &["--lsp", "--warm-cache"],
            &["--lsp", "src"],
            &["--lsp", "--files-report", "files.json"],
            &["--lsp", "--output-file", "report.json"],
            &["--lsp", "--worker-max-rss", "512"],
            &["--lsp", "--fix"],
            &["--lsp", "--fix-dry-run"],
            &["--lsp", "--fix-type", "problem"],
        ] {
            assert!(
                Cli::try_parse_from(std::iter::once("lintrs").chain(args.iter().copied())).is_err(),
                "expected `{args:?}` to be rejected"
            );
        }
    }

    #[test]
    fn parses_worker_flags() {
        let ndjson = Cli::try_parse_from(["lintrs", "--worker"]).unwrap();
        assert!(ndjson.worker);
        assert!(!ndjson.persistent_worker);
        assert_eq!(ndjson.worker_max_rss, None);

        let bazel =
            Cli::try_parse_from(["lintrs", "--persistent_worker", "--worker-max-rss", "1024"])
                .unwrap();
        assert!(!bazel.worker);
        assert!(bazel.persistent_worker);
        assert_eq!(bazel.worker_max_rss, Some(1024.0));
        // Startup lint flags remain per-request defaults.
        assert!(
            Cli::try_parse_from(["lintrs", "--worker", "--quiet", "-c", "eslint.config.mjs"])
                .is_ok()
        );
    }

    #[test]
    fn rejects_conflicting_or_invalid_worker_flags() {
        for args in [
            &["--worker", "--persistent_worker"][..],
            &["--worker", "--print-config", "a.ts"],
            &["--worker", "--warm-cache"],
            &["--worker", "--worker-max-rss", "0"],
            &["--worker", "--worker-max-rss", "-10"],
            &["--worker", "--worker-max-rss", "abc"],
            &["--worker", "src"],
            &["--persistent_worker", "src/a.ts"],
            &["--worker", "--files-report", "files.json"],
            &["--worker", "--output-file", "report.json"],
            &["--persistent_worker", "-o", "report.json"],
            &["--worker-max-rss", "1024"],
            &["--worker-max-rss", "1024", "src"],
        ] {
            assert!(
                Cli::try_parse_from(std::iter::once("lintrs").chain(args.iter().copied())).is_err(),
                "expected `{args:?}` to be rejected"
            );
        }
    }

    #[test]
    fn expands_response_files_while_preserving_scoped_paths_and_option_values() {
        let dir = tempfile::tempdir().unwrap();
        let params = dir.path().join("files.params");
        std::fs::write(&params, "--quiet\r\nsrc/a.ts\nsrc/b.ts\n").unwrap();
        let scoped_dir = dir.path().join("@scope/pkg");
        std::fs::create_dir_all(&scoped_dir).unwrap();
        let scoped_file = scoped_dir.join("index.ts");
        std::fs::write(&scoped_file, "export {};\n").unwrap();

        let flag_arg = format!("@{}", params.display());
        let value = parsed(&["-f", "@scope/formatter", &flag_arg, "@@literal.ts"]);
        assert_eq!(value["mode"], "lint");
        assert_eq!(value["options"]["format"], "@scope/formatter");
        assert_eq!(value["options"]["quiet"], true);
        assert_eq!(
            value["options"]["paths"],
            serde_json::json!(["src/a.ts", "src/b.ts", "@literal.ts"])
        );

        // An existing `@scope/...` path on disk is treated as a literal path, not a response file.
        let expand = |args: &[&str]| {
            let args = std::iter::once("lintrs").chain(args.iter().copied());
            super::expand_response_files(args.map(OsString::from).collect(), dir.path()).unwrap()
        };
        assert_eq!(
            expand(&["@scope/pkg/index.ts", "@files.params"]),
            [
                "lintrs",
                "@scope/pkg/index.ts",
                "--quiet",
                "src/a.ts",
                "src/b.ts"
            ]
        );

        // Every option taking a value keeps an `@` value, long or short.
        for flag in ["-c", "--config", "-o", "--cache-location", "--print-config"] {
            assert_eq!(
                expand(&[flag, "@files.params"]),
                ["lintrs", flag, "@files.params"]
            );
        }
        // A boolean flag takes none.
        assert_eq!(expand(&["--fix", "@files.params"]).len(), 5);
    }
}
