//! The rule-facing API of lintrs native rules.
//!
//! Rule crates compile against this crate under the name `lintrs`
//! (`--extern lintrs=<liblintrs_rule_api>`), and the `lintrs` crate re-exports
//! it at the same paths, so `lintrs::native`, `lintrs::ts` and
//! `lintrs::export_rules!` mean the same thing in either build. Its dependency
//! closure is everything the rule-crate SDK has to ship.

pub mod host;
pub mod native;
/// tsrs types re-exported so rule libraries name them through `lintrs::ts`.
pub use native::ts;
