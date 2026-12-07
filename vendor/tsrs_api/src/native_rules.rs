// Added by lintrs: see vendor/tsrs_api/README.md.
//! lintrs native rule libraries: shared types and the registered runner.
//! The runner lives in the `lintrs` facade crate and is installed once per
//! process; both sides see the same definitions, so pointers between them are
//! ordinary typed references (same compiler, same crate sources).

use tsrs_ast::SourceFile;
use tsrs_compiler::Program;
use tsrs_core::P;
use tsrs_core::json::Value;
use std::sync::Arc;

// The types rules see live in lintrs-rule-api, the crate rule libraries
// compile against; re-exported under their tsrs_api names.
pub use lintrs_rule_api::host::NativeRuleState;
pub use lintrs_rule_api::native::{Location as LintrsNativeLocation, Position as LintrsNativePosition};

pub struct LintrsNativeRuleSpec {
    /// Exported rule name inside the library (e.g. "no-string-value").
    pub name: String,
    /// ESLint rule id to report (e.g. "demo/no-string-value").
    pub id: String,
    /// Owning library. Older callers may omit it for unambiguous rule names.
    pub library: Option<String>,
    pub options: Value,
}

pub struct LintrsNativeFix {
    pub pos: u32,
    pub end: u32,
    pub text: String,
    pub text_utf16: Option<Vec<u16>>,
}

pub struct LintrsNativeSuggestion {
    pub desc: String,
    pub fix: LintrsNativeFix,
    pub message_id: Option<String>,
    pub data: Option<Value>,
}

pub struct LintrsNativeDiagnostic {
    pub rule_id: String,
    pub message: String,
    pub message_id: Option<String>,
    pub node_type: Option<String>,
    pub location: Option<LintrsNativeLocation>,
    pub pos: u32,
    pub end: u32,
    pub fix: Option<LintrsNativeFix>,
    pub suggestions: Vec<LintrsNativeSuggestion>,
}

pub struct LintrsNativeCall<'a> {
    pub checker: &'a mut tsrs_checker::Checker,
    pub program: &'static Program,
    pub source_file: P<SourceFile>,
    pub state: Arc<NativeRuleState>,
}

pub type LintrsNativeRunner = for<'a> unsafe fn(
    &mut LintrsNativeCall<'a>,
    &[LintrsNativeRuleSpec],
    &[String],
) -> Result<Vec<LintrsNativeDiagnostic>, String>;

pub type LintrsPreparedNativeRunner =
    for<'a> unsafe fn(&mut LintrsNativeCall<'a>, u32) -> Result<Vec<LintrsNativeDiagnostic>, String>;

static NATIVE_RULES_RUNNER: std::sync::RwLock<Option<LintrsNativeRunner>> =
    std::sync::RwLock::new(None);

static PREPARED_NATIVE_RULES_RUNNER: std::sync::RwLock<Option<LintrsPreparedNativeRunner>> =
    std::sync::RwLock::new(None);

pub fn set_native_rules_runner(runner: LintrsNativeRunner) {
    *NATIVE_RULES_RUNNER.write().unwrap() = Some(runner);
}

pub(crate) fn native_rules_runner() -> Option<LintrsNativeRunner> {
    *NATIVE_RULES_RUNNER.read().unwrap()
}

pub fn set_prepared_native_rules_runner(runner: LintrsPreparedNativeRunner) {
    *PREPARED_NATIVE_RULES_RUNNER.write().unwrap() = Some(runner);
}

pub(crate) fn prepared_native_rules_runner() -> Option<LintrsPreparedNativeRunner> {
    *PREPARED_NATIVE_RULES_RUNNER.read().unwrap()
}
