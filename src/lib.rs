//! Rust parsing and type services for an ESLint-compatible JavaScript rule host.

pub mod cli;
pub mod diagnostic;
pub mod directives;
#[cfg(any(feature = "in-process-node", test))]
mod glob_set;
pub mod host;
#[cfg(feature = "in-process-node")]
pub mod in_process;
mod jsonc;
pub mod native;
pub use lintrs_rule_api::export_rules;
/// tsrs types re-exported so rule libraries name them through `lintrs::ts`.
pub use native::ts;
pub mod languages;
pub mod output;
#[cfg(any(feature = "in-process-node", test))]
mod raw_transfer;
mod text;
pub mod type_api;
