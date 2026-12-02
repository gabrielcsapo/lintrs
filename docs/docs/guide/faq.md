# FAQ

## Do I need Rust to use lintrs?

No. A lint run needs Node ≥ 24. Cargo, `rustc` and the SDK (`@lintrs/sdk` or
the release tarball) are needed only to
[build rule crates from source](./packaging#local-packages).

## Does it work with typescript-eslint?

Yes, with gaps. See [Limitations](./limitations).

## Why are typed rules slower than in ESLint?

Each type answer crosses from the Rust checker to JavaScript and is turned
into the objects typescript-eslint rules expect; under ESLint, TypeScript is
already in the same process. Untyped work and the checker itself are faster.
See [Typed JavaScript rules are slower than ESLint](./limitations#typed-javascript-rules-are-slower-than-eslint).

## How does it differ from oxlint's JS plugins?

See [Compared with](./introduction#compared-with).

## Are `oxlint-disable` comments honored?

Not by default: only `eslint-disable*` and `eslint-enable`, as in ESLint. Set
`settings: { lintrs: { directivePrefixes: ["oxlint"] } }` to let them suppress
lintrs diagnostics too, in JavaScript and TypeScript files, for registered
lintrs rule IDs. They keep their own block state and do not take part in
ESLint's unknown-rule or unused-directive reporting. Oxlint's `typescript/*`
and `eslint/*` IDs match registered `@typescript-eslint/*` and core rules when no
exact ID is registered. See
[Configuration](./configuration#other-linters-directive-comments).

## Can I mix JS and Rust rules?

Yes. They share one config, program, checker and report pipeline. Files whose
enabled rules are all native skip the JS rule runtime.
