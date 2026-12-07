use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, ValueEnum};

#[derive(Clone, Copy, ValueEnum)]
enum Format {
    /// ESLint's `unix` formatter.
    Unix,
    /// ESLint's `LintResult[]` JSON.
    Json,
}

/// Runs unchanged ESLint-compatible rules with Rust parsing and type services.
#[derive(Parser)]
#[command(version)]
struct Cli {
    /// Flat-config module. Defaults to `eslint.config.mjs`.
    #[arg(short, long)]
    config: Option<PathBuf>,
    /// Finalize JSON diagnostics emitted by the JavaScript rule host.
    #[arg(long, hide = true)]
    finalize_host: bool,
    #[arg(short, long, value_enum, default_value = "unix")]
    format: Format,
    /// Run only error-level rules and report only errors.
    #[arg(long)]
    quiet: bool,
    /// Fail if an enabled rule needs the JavaScript rule runtime.
    #[arg(long)]
    require_native: bool,
    /// Write the paths of all linted files as JSON, including clean files in quiet mode.
    #[arg(long)]
    files_report: Option<PathBuf>,
    /// Lint in parallel worker threads: a positive count, `auto`, `auto:<max>`, or `off`.
    #[arg(long, value_name = "n|auto|auto:<max>|off", default_value = "off", allow_hyphen_values = true, value_parser = parse_concurrency)]
    concurrency: Concurrency,
    /// Upper bound on parallel worker threads (fallback: `LINTRS_MAX_CONCURRENCY`).
    #[arg(long, value_name = "n", allow_hyphen_values = true, value_parser = parse_positive_usize)]
    max_concurrency: Option<usize>,
    /// Print the configuration for the given file.
    #[arg(long, value_name = "path")]
    print_config: Option<PathBuf>,
    /// Accepted for ESLint compatibility: lintrs never searches parent
    /// directories for a configuration, so this changes nothing.
    #[arg(long)]
    no_config_lookup: bool,
    /// Files or directories to lint. Default: `.`.
    paths: Vec<PathBuf>,
}

/// `--concurrency` values: `off`, `auto`, `auto:<max>`, or a positive integer.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Concurrency {
    Off,
    Auto,
    AutoBounded(usize),
    Count(usize),
}

impl Concurrency {
    fn as_host_arg(&self) -> String {
        match self {
            Self::Off => "off".to_owned(),
            Self::Auto => "auto".to_owned(),
            Self::AutoBounded(max) => format!("auto:{max}"),
            Self::Count(count) => count.to_string(),
        }
    }
}

fn parse_positive_usize(value: &str) -> Result<usize, String> {
    if !value.is_empty()
        && value.bytes().all(|byte| byte.is_ascii_digit())
        && let Ok(count) = value.parse::<usize>()
        && count > 0
    {
        return Ok(count);
    }
    Err(format!("expected a positive integer, found `{value}`"))
}

fn parse_concurrency(value: &str) -> Result<Concurrency, String> {
    match value {
        "off" => Ok(Concurrency::Off),
        "auto" => Ok(Concurrency::Auto),
        _ => {
            if let Some(max) = value.strip_prefix("auto:") {
                return parse_positive_usize(max)
                    .map(Concurrency::AutoBounded)
                    .map_err(|_| {
                        format!(
                            "expected a positive integer, `auto`, `auto:<max>`, or `off`, found `{value}`"
                        )
                    });
            }
            parse_positive_usize(value)
                .map(Concurrency::Count)
                .map_err(|_| {
                    format!(
                        "expected a positive integer, `auto`, `auto:<max>`, or `off`, found `{value}`"
                    )
                })
        }
    }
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

fn run(cli: &Cli) -> anyhow::Result<bool> {
    if cli.finalize_host {
        let input = std::io::read_to_string(std::io::stdin().lock())?;
        print!("{}", lintrs::host::finalize_json(&input)?);
        return Ok(false);
    }
    let config_path = cli
        .config
        .clone()
        .unwrap_or_else(|| PathBuf::from("eslint.config.mjs"));
    if let Some(file) = &cli.print_config {
        return lintrs::host::print_config(&config_path, file);
    }
    let max_concurrency =
        resolve_max_concurrency(cli.max_concurrency, std::env::var("LINTRS_MAX_CONCURRENCY"))?;
    let concurrency = cli.concurrency.as_host_arg();
    let default_paths = [PathBuf::from(".")];
    lintrs::host::run(&lintrs::host::RunOptions {
        config: &config_path,
        paths: if cli.paths.is_empty() {
            &default_paths
        } else {
            &cli.paths
        },
        quiet: cli.quiet,
        require_native: cli.require_native,
        files_report: cli.files_report.as_deref(),
        json: matches!(cli.format, Format::Json),
        concurrency: &concurrency,
        max_concurrency,
    })
}

fn main() -> ExitCode {
    if std::env::args().any(|argument| argument == "--inline-comments") {
        return match lintrs::host::inline_comments() {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("lintrs comment parser: {error:#}");
                ExitCode::from(2)
            }
        };
    }
    if std::env::args().any(|argument| argument == "--parse-graphql") {
        return match lintrs::languages::graphql::bridge::run() {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("lintrs GraphQL parser: {error:#}");
                ExitCode::from(2)
            }
        };
    }
    if std::env::args().any(|argument| argument == "--api") {
        return match lintrs::type_api::run() {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("lintrs type API: {error:#}");
                ExitCode::from(2)
            }
        };
    }
    let cli = Cli::parse();
    if cli.print_config.is_some() && !cli.paths.is_empty() {
        // ESLint's wording and exit status (lib/cli.js), without lintrs's prefix.
        eprintln!("The --print-config option must be used with exactly one file name.");
        return ExitCode::from(2);
    }
    match run(&cli) {
        Ok(false) => ExitCode::SUCCESS,
        Ok(true) => ExitCode::from(1),
        Err(error) => {
            eprintln!("lintrs: {error:#}");
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_concurrency_accepts_valid_values() {
        assert_eq!(parse_concurrency("off").unwrap(), Concurrency::Off);
        assert_eq!(parse_concurrency("auto").unwrap(), Concurrency::Auto);
        assert_eq!(
            parse_concurrency("auto:1").unwrap(),
            Concurrency::AutoBounded(1)
        );
        assert_eq!(
            parse_concurrency("auto:4").unwrap(),
            Concurrency::AutoBounded(4)
        );
        assert_eq!(parse_concurrency("auto:4").unwrap().as_host_arg(), "auto:4");
        assert_eq!(parse_concurrency("04").unwrap(), Concurrency::Count(4));
        assert_eq!(parse_concurrency("3").unwrap(), Concurrency::Count(3));
        assert_eq!(parse_concurrency("3").unwrap().as_host_arg(), "3");
    }

    #[test]
    fn parse_concurrency_rejects_invalid_values() {
        for invalid in [
            "", "0", "-1", "+2", "fast", "1.5", "auto:", "auto:0", "auto:-1", "auto:abc",
            "auto:1.5", "auto:+2", "auto: 4", "auto:4 ",
        ] {
            assert!(
                parse_concurrency(invalid).is_err(),
                "expected `{invalid}` to be rejected"
            );
        }
    }

    #[test]
    fn cli_parses_bounded_concurrency_and_max_concurrency() {
        let cli = Cli::try_parse_from([
            "lintrs",
            "--concurrency",
            "auto:4",
            "--max-concurrency",
            "2",
            "src",
        ])
        .unwrap();
        assert_eq!(cli.concurrency, Concurrency::AutoBounded(4));
        assert_eq!(cli.max_concurrency, Some(2));

        for args in [
            vec!["lintrs", "--concurrency", "auto:0", "src"],
            vec!["lintrs", "--concurrency", "auto:foo", "src"],
            vec!["lintrs", "--max-concurrency", "0", "src"],
            vec!["lintrs", "--max-concurrency", "-1", "src"],
            vec!["lintrs", "--max-concurrency", "abc", "src"],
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
}
