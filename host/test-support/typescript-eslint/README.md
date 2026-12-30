Test cases of typescript-eslint 8.72.2 (MIT, see LICENSE), taken from
`packages/eslint-plugin/tests/rules/<rule>.test.ts` as data: the code, its
options, the fixture project it uses when that is not the default one, and the
errors expected. `host/native-typescript.test.mjs` runs them through the Rust
rules of `crates/typescript-rules` and through typescript-eslint's own.
