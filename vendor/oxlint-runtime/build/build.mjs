// Bundles oxlint's JS plugin runtime as oxc's apps/oxlint/tsdown.config.ts
// builds its main entry (same defines, transform plugins and externals), with
// two differences: the entry is lintrs's (entry.ts, copied to
// src-js/lintrs.ts), and the output is not minified, so it stays readable.
//
// Run by scripts/vendor-oxlint-runtime.mjs inside a scratch copy of
// apps/oxlint ({src-js,tsdown_plugins}) whose node_modules come from this
// directory's package.json and package-lock.json.
import { writeFileSync } from "node:fs";

import { rolldown } from "rolldown";

import inlineSearchPlugin from "./tsdown_plugins/inline_search.ts";
import replaceAssertsPlugin from "./tsdown_plugins/replace_asserts.ts";
import replaceGlobalsPlugin from "./tsdown_plugins/replace_globals.ts";

const [output, modulesOutput] = process.argv.slice(2);
if (modulesOutput === undefined)
  throw new Error("usage: build.mjs <output file> <module list file>");

const bundle = await rolldown({
  input: "src-js/lintrs.ts",
  platform: "node",
  // A release build: DEBUG and CONFORMANCE off, debug assertions removed.
  transform: {
    target: "node20",
    define: { DEBUG: "false", CONFORMANCE: "false" },
  },
  plugins: [inlineSearchPlugin, replaceGlobalsPlugin, replaceAssertsPlugin],
  experimental: { nativeMagicString: true },
});
const { output: chunks } = await bundle.write({
  file: output,
  format: "esm",
  minify: false,
  codeSplitting: false,
});
await bundle.close();
if (chunks.length !== 1)
  throw new Error(`Expected one output chunk, got ${chunks.length}`);
// Every bundled module, for the third-party license list.
writeFileSync(modulesOutput, JSON.stringify(chunks[0].moduleIds, null, 2));
