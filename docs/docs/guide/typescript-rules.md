---
description: "typescript-eslint's await-thenable and no-unnecessary-condition in Rust, shipped with lintrs: how to turn them on, what stays the same, and how they are kept in step."
---

# typescript-eslint rules in Rust

lintrs runs typescript-eslint's rules as they are. Two of them ask the type
checker about nearly every expression, so lintrs also ships them in Rust:

- [`@typescript-eslint/await-thenable`](https://typescript-eslint.io/rules/await-thenable)
- [`@typescript-eslint/no-unnecessary-condition`](https://typescript-eslint.io/rules/no-unnecessary-condition)

They are off until you ask for them. Wrap your config:

```js
// eslint.config.mjs
import { withNativeTypescriptRules } from "@lintrs/cli/typescript";
import tseslint from "typescript-eslint";

export default withNativeTypescriptRules([
  {
    files: ["src/**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { projectService: true },
    },
    plugins: { "@typescript-eslint": tseslint.plugin },
    rules: {
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-unnecessary-condition": "error",
    },
  },
]);
```

Nothing else changes: rule IDs, options, severities, `eslint-disable`
comments, messages and suggestions stay the same, and so do your other rules.
ESLint can still run the config, and uses typescript-eslint's own versions.
The compiled rules come with `@lintrs/cli`; you need neither Rust nor
`@lintrs/sdk`.

The more of a run's type questions these two rules ask, the more it saves.
[Profile your rules](./profiling) to see whether they are among your slowest.

## Which version they follow

The Rust rules follow typescript-eslint **8.72.2**, whichever version you have
installed. Rules change between releases, so with another version a few
findings or suggestions may differ from what its own rules report.

lintrs's tests run typescript-eslint's test cases for both rules through the
Rust rules and through the originals, and compare every message, position and
suggestion.

Unlike the originals, the Rust rules do not need a syntax tree in JavaScript. A
file that no JavaScript rule applies to is therefore not checked for
[parsing errors](./limitations).

## Other plugins

`withNativeRules` from `@lintrs/cli/native` does the same with your own
[Rust rules](./rust-rules) in place of any plugin's. See the
[Native rules API](/reference/native-api#withnativerules).
