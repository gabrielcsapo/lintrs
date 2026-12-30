//! Rust ports of typescript-eslint rules that spend most of their time asking
//! for types. They report what typescript-eslint 8.72.2 reports: same places,
//! messages and suggestions. `host/native-typescript.test.mjs` compares them
//! with the JavaScript rules on typescript-eslint's own test cases.

mod await_thenable;
mod estree;
mod no_unnecessary_condition;
mod types;

lintrs::export_rules! {
    "await-thenable" => lintrs::native::configured::<await_thenable::Options, await_thenable::AwaitThenable>,
    "no-unnecessary-condition" => lintrs::native::configured::<no_unnecessary_condition::Options, no_unnecessary_condition::NoUnnecessaryCondition>,
}
