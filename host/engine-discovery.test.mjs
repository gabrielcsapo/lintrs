import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { discoverFiles, rebaseOntoBasePath, selectFiles } from "./engine.mjs";
import { binary } from "./test-support/fixture.mjs";

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), "lintrs-engine-discovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of files) {
    const file = join(root, name);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "");
  }
  return root;
}

test("directory discovery preserves extensions, ordering, ignores, and overlapping inputs", t => {
  const names = [
    "nested/z.ts",
    "nested/a.jsx",
    "nested/b.cts",
    "nested/c.mjs",
    ".hidden/d.tsx",
    "schema.graphql",
    "data.json",
    "ignored/skipped.ts",
  ];
  const root = fixture(t, names);
  const configs = {
    isDirectoryIgnored: path => path === join(root, "ignored"),
    getConfig: file => (file.endsWith(".jsx") ? undefined : {}),
  };
  const paths = [join(root, "nested/z.ts"), root, join(root, "nested")];
  const expected = names
    .filter(name => name !== "data.json" && !name.startsWith("ignored/"))
    .map(name => join(root, name))
    .sort();
  assert.deepEqual(discoverFiles(paths, configs), expected);
  assert.deepEqual(
    selectFiles(paths, configs),
    expected.filter(file => !file.endsWith(".jsx")),
  );
});

test("discovery rejects explicit and nested symlinks, including unsupported extensions", t => {
  const root = fixture(t, ["source.ts", "data.json"]);
  const configs = { isDirectoryIgnored: () => false };
  for (const target of ["source.ts", "data.json"]) {
    const link = join(root, `linked-${target}`);
    symlinkSync(join(root, target), link);
    assert.throws(
      () => discoverFiles([link], configs),
      /Symlink discovery is not implemented/,
    );
    assert.throws(
      () => discoverFiles([root], configs),
      /Symlink discovery is not implemented/,
    );
    rmSync(link);
  }
  const directory = join(root, "linked-directory");
  symlinkSync(root, directory, "dir");
  assert.throws(
    () => discoverFiles([root], configs),
    /Symlink discovery is not implemented/,
  );
});

test("ignored directories remain unvisited and missing explicit inputs still fail", t => {
  const root = fixture(t, ["ignored/source.ts"]);
  symlinkSync(join(root, "missing"), join(root, "ignored/broken-link"));
  const configs = {
    isDirectoryIgnored: path => path === join(root, "ignored"),
    getConfig: () => ({}),
  };
  assert.deepEqual(discoverFiles([root], configs), []);
  assert.throws(
    () => selectFiles([root], configs),
    /No configured files selected/,
  );
  assert.deepEqual(selectFiles([root], configs, { allowEmpty: true }), []);
  assert.throws(() => discoverFiles([join(root, "missing.ts")], configs), {
    code: "ENOENT",
  });
});

test("--no-warn-ignored accepts ignored or unconfigured explicit files while still rejecting empty directories and missing paths", t => {
  const root = realpathSync(
    mkdtempSync(join(import.meta.dirname, ".fixture-")),
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "empty"), { recursive: true });
  writeFileSync(join(root, "README.md"), "# docs\n");
  writeFileSync(join(root, "empty", "ignored.ts"), "export const x = 1;\n");
  const configPath = join(root, "eslint.config.mjs");
  writeFileSync(
    configPath,
    'export default [{ ignores: ["ignored.ts", "empty/**"] }, { files: ["**/*.ts"], rules: { "no-debugger": "error" } }];\n',
  );
  writeFileSync(join(root, "ignored.ts"), "const = invalid syntax;\n");
  writeFileSync(join(root, "configured.ts"), "export const ok = 1;\n");

  for (const concurrency of ["off", "2"]) {
    const ignoredRun = spawnSync(
      binary,
      [
        "-c",
        configPath,
        "-f",
        "json",
        "--no-warn-ignored",
        "--concurrency",
        concurrency,
        join(root, "ignored.ts"),
        join(root, "README.md"),
      ],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(ignoredRun.status, 0, ignoredRun.stderr);
    assert.deepEqual(JSON.parse(ignoredRun.stdout), []);

    const withoutFlag = spawnSync(
      binary,
      [
        "-c",
        configPath,
        "-f",
        "json",
        "--concurrency",
        concurrency,
        join(root, "ignored.ts"),
      ],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(withoutFlag.status, 2);
    assert.match(withoutFlag.stderr, /No configured files selected/u);

    const emptyDir = spawnSync(
      binary,
      [
        "-c",
        configPath,
        "-f",
        "json",
        "--no-warn-ignored",
        "--concurrency",
        concurrency,
        join(root, "empty"),
      ],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(emptyDir.status, 2);
    assert.match(emptyDir.stderr, /No configured files selected/u);

    const missing = spawnSync(
      binary,
      [
        "-c",
        configPath,
        "-f",
        "json",
        "--no-warn-ignored",
        join(root, "missing.ts"),
      ],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /ENOENT/u);
  }
});

test("--no-error-on-unmatched-pattern tolerates missing paths and empty directories while still rejecting symlinks", t => {
  const root = realpathSync(
    mkdtempSync(join(import.meta.dirname, ".fixture-")),
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "empty"), { recursive: true });
  writeFileSync(join(root, "empty", "ignored.ts"), "export const x = 1;\n");
  writeFileSync(join(root, "source.ts"), "export const y = 1;\n");
  const configPath = join(root, "eslint.config.mjs");
  writeFileSync(
    configPath,
    'export default [{ ignores: ["empty/**"] }, { files: ["**/*.ts"], rules: { "no-debugger": "error" } }];\n',
  );
  symlinkSync(join(root, "source.ts"), join(root, "linked.ts"));

  const ok = spawnSync(
    binary,
    [
      "-c",
      configPath,
      "-f",
      "json",
      "--no-error-on-unmatched-pattern",
      join(root, "missing.ts"),
      join(root, "empty"),
    ],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), []);

  const linked = spawnSync(
    binary,
    [
      "-c",
      configPath,
      "--no-error-on-unmatched-pattern",
      join(root, "linked.ts"),
    ],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(linked.status, 2);
  assert.match(linked.stderr, /Symlink discovery is not implemented/u);
});

test("symlinked ancestor aliases of cwd resolve files and --print-config without allowing workspace symlinks", t => {
  const parent = realpathSync(
    mkdtempSync(join(import.meta.dirname, ".fixture-")),
  );
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const realWs = join(parent, "real-ws");
  const aliasParent = join(parent, "alias-parent");
  mkdirSync(join(realWs, "src"), { recursive: true });
  symlinkSync(realWs, aliasParent, "dir");

  const aliasConfig = join(aliasParent, "eslint.config.mjs");
  const aliasFile = join(aliasParent, "src", "example.js");
  writeFileSync(
    join(realWs, "eslint.config.mjs"),
    'export default [{ files: ["**/*.js"], rules: { "no-debugger": "error" } }];\n',
  );
  writeFileSync(join(realWs, "src", "example.js"), "debugger;\n");

  assert.equal(
    rebaseOntoBasePath(aliasFile, realWs),
    join(realWs, "src", "example.js"),
  );
  assert.equal(rebaseOntoBasePath(aliasParent, realWs), realWs);

  // Spawning with cwd: aliasParent makes the OS resolve process.cwd() to realWs
  // while CLI arguments still carry aliasParent prefixes (just like macOS /var/folders).
  const lintRun = spawnSync(
    binary,
    ["-c", aliasConfig, "-f", "json", aliasFile],
    { cwd: aliasParent, encoding: "utf8" },
  );
  assert.equal(lintRun.status, 1, lintRun.stderr);
  const [result] = JSON.parse(lintRun.stdout);
  assert.equal(result.filePath, join(realWs, "src", "example.js"));
  assert.equal(result.errorCount, 1);

  const printRun = spawnSync(
    binary,
    ["-c", aliasConfig, "--print-config", aliasFile],
    { cwd: aliasParent, encoding: "utf8" },
  );
  assert.equal(printRun.status, 0, printRun.stderr);
  assert.ok(JSON.parse(printRun.stdout)?.rules?.["no-debugger"] !== undefined);

  // A symlink inside the workspace pointing back to the workspace root must still fail.
  const selfLink = join(realWs, "linked-self");
  symlinkSync(realWs, selfLink, "dir");
  assert.equal(
    rebaseOntoBasePath(join(aliasParent, "linked-self"), realWs),
    selfLink,
  );
  const selfLinkRun = spawnSync(
    binary,
    ["-c", aliasConfig, join(aliasParent, "linked-self")],
    { cwd: aliasParent, encoding: "utf8" },
  );
  assert.equal(selfLinkRun.status, 2);
  assert.match(selfLinkRun.stderr, /Symlink discovery is not implemented/u);
});
