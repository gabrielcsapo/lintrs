// Public `@lintrs/cli/typescript` surface: typescript-eslint rules that lintrs
// also ships in Rust. The rules live in crates/typescript-rules.
import { createRequire } from "node:module";
import { join } from "node:path";

import { nativePlugin } from "./plugin.mjs";
import { withNativeRules } from "./replace.mjs";

// TypeScript turned `strict` on by default in version 6.
function strictByDefault() {
  try {
    const require = createRequire(join(process.cwd(), "noop.js"));
    return parseInt(require("typescript/package.json").version, 10) >= 6;
  } catch {
    return true;
  }
}

const plugin = nativePlugin({
  name: "lintrs-typescript-rules",
  rules: ["await-thenable", "no-unnecessary-condition"],
  bundled: "typescript",
  prepareOptions: {
    "no-unnecessary-condition": options => ({
      ...(Array.isArray(options) ? options[0] : options),
      strictByDefault: strictByDefault(),
    }),
  },
});

/**
 * The same flat config with typescript-eslint's `await-thenable` and
 * `no-unnecessary-condition` running in Rust under lintrs. ESLint keeps running
 * typescript-eslint's own.
 */
export function withNativeTypescriptRules(config) {
  return withNativeRules(config, {
    "@typescript-eslint/eslint-plugin": plugin,
  });
}
