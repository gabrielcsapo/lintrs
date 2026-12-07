import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { buildLaunch } from "../src/server.ts";
import {
  DEFAULT_VALIDATE,
  normalizeSettings,
  serverSettings,
} from "../src/settings.ts";

test("normalizeSettings applies defaults and drops invalid values", () => {
  assert.deepEqual(
    normalizeSettings(() => undefined),
    {
      enable: true,
      path: null,
      runtime: null,
      config: null,
      run: "onType",
      validate: DEFAULT_VALIDATE,
      quiet: false,
      codeActionsOnSave: { mode: "all" },
    },
  );
  const values: Record<string, unknown> = {
    enable: false,
    path: "  ",
    runtime: "/opt/node/bin/node",
    config: "configs/eslint.config.mjs",
    run: "onSave",
    validate: ["javascript", 3, "vue"],
    quiet: true,
    "codeActionsOnSave.mode": "problems",
  };
  assert.deepEqual(
    normalizeSettings(key => values[key]),
    {
      enable: false,
      path: null,
      runtime: "/opt/node/bin/node",
      config: "configs/eslint.config.mjs",
      run: "onSave",
      validate: ["javascript", "vue"],
      quiet: true,
      codeActionsOnSave: { mode: "problems" },
    },
  );
});

test("serverSettings resolves config and names the workspace folder", () => {
  const settings = normalizeSettings(key =>
    key === "config" ? "lint/eslint.config.mjs" : undefined,
  );
  const sent = serverSettings(settings, {
    name: "app",
    uri: "file:///w/app",
    fsPath: "/w/app",
  });
  assert.equal(sent.config, "/w/app/lint/eslint.config.mjs");
  assert.deepEqual(sent.workspaceFolder, { name: "app", uri: "file:///w/app" });
  assert.equal(sent.run, "onType");
  assert.deepEqual(sent.codeActionsOnSave, { mode: "all" });
});

test("buildLaunch starts --lsp in the folder with --config and --quiet", () => {
  const result = buildLaunch(
    "/w/node_modules/.bin/lintrs",
    { config: "eslint.config.ts", quiet: true, runtime: null },
    "/w",
    { PATH: "/usr/bin" },
    "darwin",
  );
  assert.ok(result.ok);
  assert.deepEqual(result.launch, {
    command: "/w/node_modules/.bin/lintrs",
    args: ["--lsp", "--config", "/w/eslint.config.ts", "--quiet"],
    options: { cwd: "/w", env: { PATH: "/usr/bin" }, shell: false },
  });
  const plain = buildLaunch(
    "lintrs",
    { config: null, quiet: false, runtime: null },
    "/w",
    {},
    "linux",
  );
  assert.ok(plain.ok);
  assert.deepEqual(plain.launch.args, ["--lsp"]);
});

test("buildLaunch puts lintrs.runtime's directory first on PATH", () => {
  const dir = realpathSync(
    mkdtempSync(join(tmpdir(), "lintrs-vscode-runtime-")),
  );
  try {
    const node = join(dir, "node");
    writeFileSync(node, "");
    const result = buildLaunch(
      "lintrs",
      { config: null, quiet: false, runtime: node },
      "/w",
      { PATH: "/usr/bin" },
      "darwin",
    );
    assert.ok(result.ok);
    assert.equal(result.launch.options.env.PATH, `${dir}:/usr/bin`);
    const missing = buildLaunch(
      "lintrs",
      { config: null, quiet: false, runtime: join(dir, "nope") },
      "/w",
      {},
      "darwin",
    );
    assert.equal(missing.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildLaunch runs Windows .cmd shims through a shell", () => {
  const result = buildLaunch(
    "C:\\Program Files\\w\\node_modules\\.bin\\lintrs.cmd",
    { config: null, quiet: false, runtime: null },
    "C:\\w",
    { Path: "C:\\Windows" },
    "win32",
  );
  assert.ok(result.ok);
  assert.equal(result.launch.options.shell, true);
  assert.equal(
    result.launch.command,
    '"C:\\Program Files\\w\\node_modules\\.bin\\lintrs.cmd"',
  );
});
