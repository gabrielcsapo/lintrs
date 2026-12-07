// Runs test/integration/suite.cjs inside a real VS Code with the extension
// under development loaded, against a fixture project whose
// node_modules/.bin/lintrs is LINTRS_BIN (default: the repository's
// target/lintrs-native/bin/lintrs). Uses VSCODE_EXECUTABLE if set, otherwise
// downloads VS Code. Needs a display (on Linux, run under xvfb-run).
// LINTRS_KEEP_FIXTURE=1 keeps the fixture and VS Code logs for debugging.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { runTests } from "@vscode/test-electron";

const extensionDevelopmentPath = resolve(import.meta.dirname, "../..");
const repo = resolve(extensionDevelopmentPath, "../..");
const lintrs =
  process.env.LINTRS_BIN ?? join(repo, "target/lintrs-native/bin/lintrs");
const eslint =
  process.env.LINTRS_ESLINT_DIR ?? join(repo, "node_modules/eslint");
for (const [name, path] of [
  ["LINTRS_BIN", lintrs],
  ["LINTRS_ESLINT_DIR", eslint],
])
  if (!existsSync(path)) throw new Error(`${path} does not exist; set ${name}`);

// A short root: VS Code's IPC socket lives in the user data dir, and Unix
// socket paths are limited to ~103 characters.
const root = realpathSync(
  mkdtempSync(
    join(process.platform === "win32" ? tmpdir() : "/tmp", "lintrs-vsc-"),
  ),
);
const project = join(root, "project");
mkdirSync(join(project, "node_modules/.bin"), { recursive: true });
mkdirSync(join(project, ".vscode"));
symlinkSync(lintrs, join(project, "node_modules/.bin/lintrs"));
symlinkSync(eslint, join(project, "node_modules/eslint"));
writeFileSync(
  join(project, "eslint.config.mjs"),
  'export default [{ rules: { "no-var": "error", "prefer-const": "error" } }];\n',
);
writeFileSync(
  join(project, "index.js"),
  "var answer = 42;\nconsole.log(answer);\n",
);
writeFileSync(
  join(project, "fix.js"),
  "var fixed = 42;\nconsole.log(fixed);\n",
);
writeFileSync(
  join(project, "save.js"),
  "var saved = 1;\nconsole.log(saved);\n",
);
writeFileSync(
  join(project, ".vscode/settings.json"),
  JSON.stringify({
    "editor.codeActionsOnSave": { "source.fixAll.lintrs": "explicit" },
  }),
);

// A second folder with its own config and its own lintrs shim (the first
// folder's is used), opened as a multi-root workspace.
const other = join(root, "other");
mkdirSync(join(other, "node_modules/.bin"), { recursive: true });
symlinkSync(lintrs, join(other, "node_modules/.bin/lintrs"));
symlinkSync(eslint, join(other, "node_modules/eslint"));
writeFileSync(
  join(other, "eslint.config.mjs"),
  'export default [{ rules: { eqeqeq: "error", "no-var": "error" } }];\n',
);
writeFileSync(
  join(other, "index.js"),
  "var value = 1;\nif (value == 1) console.log(value);\n",
);
writeFileSync(join(other, "fix.js"), "var other = 1;\nconsole.log(other);\n");

// A package with its own config inside the first folder: its files use the
// nearest config, not the folder's.
const pkg = join(project, "packages/pkg");
mkdirSync(pkg, { recursive: true });
writeFileSync(
  join(pkg, "eslint.config.mjs"),
  'export default [{ rules: { eqeqeq: "error" } }];\n',
);
writeFileSync(
  join(pkg, "index.js"),
  "var nested = 1;\nif (nested == 1) console.log(nested);\n",
);
const workspace = join(root, "lintrs.code-workspace");
writeFileSync(
  workspace,
  JSON.stringify({
    folders: [{ path: project }, { path: other }],
    settings: {
      "editor.codeActionsOnSave": { "source.fixAll.lintrs": "explicit" },
    },
  }),
);

try {
  await runTests({
    vscodeExecutablePath: process.env.VSCODE_EXECUTABLE,
    extensionDevelopmentPath,
    extensionTestsPath: resolve(import.meta.dirname, "suite.cjs"),
    launchArgs: [
      workspace,
      "--disable-extensions",
      "--disable-workspace-trust",
      "--skip-welcome",
      "--skip-release-notes",
      `--user-data-dir=${join(root, "user-data")}`,
      `--extensions-dir=${join(root, "extensions")}`,
    ],
  });
} finally {
  if (!process.env.LINTRS_KEEP_FIXTURE)
    rmSync(root, { recursive: true, force: true });
}
