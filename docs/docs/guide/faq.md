# FAQ

## Do I need Rust to use lintrs?

No. A lint run needs Node ≥ 24. Cargo, `rustc` and the SDK (`@lintrs/sdk` or
the release tarball) are needed only to
[build rule crates from source](./packaging#local-packages).

## Does it work with typescript-eslint?

Yes, with gaps. See [Limitations](./limitations).

## Are typed rules faster than in ESLint?

Yes: installed through npm or a release archive, lintrs takes less wall time,
CPU and memory than ESLint on every [benchmark](/benchmarks) suite, reporting
ESLint's findings (each suite notes any differences). Each type answer still
crosses from the Rust checker into the objects typescript-eslint rules
expect; see [Where typed-rule time goes](/benchmarks#where-typed-rule-time-goes).
A `lintrs` executable without its bundled native library needs a native
layout elsewhere for JavaScript rules and answers types more slowly; see
[Limitations](./limitations#javascript-and-typed-rules-need-the-bundled-native-library).

## How does it differ from oxlint's JS plugins?

See [Compared with](./introduction#compared-with).

## Are `oxlint-disable` comments honored?

Not by default: only `eslint-disable*` and `eslint-enable`, as in ESLint. Set
`settings: { lintrs: { directivePrefixes: ["oxlint"] } }` to let them suppress
lintrs diagnostics too, in JavaScript and TypeScript files. As in Oxlint, IDs
match by rule name across plugins, so `typescript/no-explicit-any` matches
`@typescript-eslint/no-explicit-any`. They keep their own block state and do
not take part in ESLint's unknown-rule or unused-directive reporting. See
[Configuration](./configuration#other-linters-directive-comments).

## Can I mix JS and Rust rules?

Yes. They share one config, program, checker and report pipeline. Files whose
enabled rules are all native skip the JS rule runtime.
