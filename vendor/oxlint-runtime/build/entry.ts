// Added by lintrs: the entry point of the vendored runtime bundle.
//
// oxlint's own entry (`src-js/cli.ts`) starts oxlint's Rust lint loop and
// lazy-loads `plugins/index.ts`. lintrs drives the runtime itself, so it
// imports the same module first (it patches `WeakMap` before any plugin
// loads) and re-exports, under their upstream names, the functions and the
// raw-transfer layout that host/engine.mjs and src/in_process/raw_parse.rs
// rely on.
export { lintFile } from "./plugins/index.ts";
export { buffers } from "./plugins/lint.ts";
export { registerPlugin } from "./plugins/load.ts";
export { setOptions } from "./plugins/options.ts";
export { TOKEN_SIZE } from "./plugins/tokens.ts";
export * from "./generated/constants.ts";
