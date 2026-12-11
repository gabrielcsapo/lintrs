use std::process::ExitCode;

use lintrs::cli::{Cli, Helper, Invocation};

fn run(cli: &Cli) -> anyhow::Result<bool> {
    if cli.finalize_host {
        let input = std::io::read_to_string(std::io::stdin().lock())?;
        print!("{}", lintrs::host::finalize_json(&input)?);
        return Ok(false);
    }
    if cli.lsp {
        return lintrs::host::run_lsp(&lintrs::host::LspOptions {
            config: cli.config.as_deref(),
            quiet: cli.quiet,
            require_native: cli.require_native,
            cache_dir: cli.cache_dir.as_deref(),
        });
    }
    let fix_types = cli.fix_types();
    if cli.worker || cli.persistent_worker {
        let mode = if cli.persistent_worker {
            lintrs::host::WorkerMode::Bazel
        } else {
            lintrs::host::WorkerMode::Ndjson
        };
        let concurrency = cli.concurrency.as_host_arg();
        return lintrs::host::run_worker(&lintrs::host::WorkerOptions {
            mode,
            default_config: cli.config.as_deref(),
            max_rss_mb: cli.worker_max_rss,
            quiet: cli.quiet,
            max_warnings: cli.max_warnings,
            fix: cli.fix,
            fix_dry_run: cli.fix_dry_run,
            fix_type: &fix_types,
            require_native: cli.require_native,
            no_warn_ignored: cli.no_warn_ignored,
            no_error_on_unmatched_pattern: cli.no_error_on_unmatched_pattern,
            no_inline_config: cli.no_inline_config,
            format: &cli.format,
            concurrency: &concurrency,
            // A default for every request, which may set its own.
            max_concurrency: cli.max_concurrency()?,
            cache_dir: cli.cache_dir.as_deref(),
        });
    }
    let config_path = cli.config_path();
    if cli.warm_cache {
        return lintrs::host::warm_cache(&config_path, cli.cache_dir.as_deref());
    }
    if let Some(file) = &cli.print_config {
        return lintrs::host::print_config(&config_path, file, cli.cache_dir.as_deref());
    }
    let max_concurrency = cli.max_concurrency()?;
    let concurrency = cli.concurrency.as_host_arg();
    lintrs::host::run(&lintrs::host::RunOptions {
        config: &config_path,
        paths: &cli.lint_paths(),
        quiet: cli.quiet,
        max_warnings: cli.max_warnings,
        fix: cli.fix,
        fix_dry_run: cli.fix_dry_run,
        fix_type: &fix_types,
        require_native: cli.require_native,
        no_warn_ignored: cli.no_warn_ignored,
        no_error_on_unmatched_pattern: cli.no_error_on_unmatched_pattern,
        no_inline_config: cli.no_inline_config,
        files_report: cli.files_report.as_deref(),
        format: &cli.format,
        output_file: cli.output_file.as_deref(),
        concurrency: &concurrency,
        max_concurrency,
        cache_dir: cli.cache_dir.as_deref(),
    })
}

fn helper(helper: Helper) -> ExitCode {
    let (name, result) = match helper {
        Helper::InlineComments => ("comment parser", lintrs::host::inline_comments()),
        Helper::DirectiveRuleIds => ("comment parser", lintrs::host::directive_rule_ids()),
        Helper::JsxChildLines => ("JSX parser", lintrs::host::jsx_child_lines()),
        Helper::ParseGraphql => ("GraphQL parser", lintrs::languages::graphql::bridge::run()),
        Helper::Api => ("type API", lintrs::type_api::run()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("lintrs {name}: {error:#}");
            ExitCode::from(2)
        }
    }
}

fn main() -> ExitCode {
    let cli = match lintrs::cli::parse(std::env::args_os()) {
        Ok(Invocation::Helper(mode)) => return helper(mode),
        Ok(Invocation::Cli(cli)) => *cli,
        Err(error) => error.exit(),
    };
    if let Err(message) = cli.validate() {
        // ESLint's wording and exit status (lib/cli.js), without lintrs's prefix.
        eprintln!("{message}");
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
