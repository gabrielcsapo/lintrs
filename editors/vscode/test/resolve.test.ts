import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import {
  expandPath,
  localCandidates,
  resolveExecutable,
} from "../src/resolve.ts";

const root = realpathSync(
  mkdtempSync(join(tmpdir(), "lintrs-vscode-resolve-")),
);
after(() => rmSync(root, { recursive: true, force: true }));

function executable(path: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "#!/bin/sh\n");
  chmodSync(path, 0o755);
  return path;
}

// <root>/repo/node_modules/.bin/lintrs, <root>/repo/packages/app (the folder),
// <root>/global/bin/lintrs (on PATH), <root>/custom/lintrs (for the setting).
const repo = join(root, "repo");
const folder = join(repo, "packages/app");
mkdirSync(folder, { recursive: true });
const globalBin = join(root, "global/bin");
const onPath = executable(join(globalBin, "lintrs"));
const custom = executable(join(root, "custom/lintrs"));
const env = { PATH: [join(root, "empty"), globalBin].join(":") };

describe("resolveExecutable", { skip: process.platform === "win32" }, () => {
  test("falls back to lintrs on PATH", () => {
    assert.deepEqual(resolveExecutable({ folder, env }), {
      found: true,
      command: onPath,
      source: "path",
    });
  });

  test("prefers the nearest node_modules/.bin/lintrs, walking up", () => {
    const rootShim = executable(join(repo, "node_modules/.bin/lintrs"));
    assert.deepEqual(resolveExecutable({ folder, env }), {
      found: true,
      command: rootShim,
      source: "local",
    });
    const folderShim = executable(join(folder, "node_modules/.bin/lintrs"));
    const result = resolveExecutable({ folder, env });
    assert.ok(result.found);
    assert.equal(result.command, folderShim);
    assert.equal(result.source, "local");
  });

  test("lintrs.path wins over local and PATH installs", () => {
    assert.deepEqual(resolveExecutable({ folder, env, setting: custom }), {
      found: true,
      command: custom,
      source: "setting",
    });
    const relative = resolveExecutable({
      folder,
      env,
      setting: "../../../custom/lintrs",
    });
    assert.ok(relative.found);
    assert.equal(relative.command, custom);
    const variable = resolveExecutable({
      folder,
      env,
      setting: "${workspaceFolder}/../../../custom/lintrs",
    });
    assert.ok(variable.found);
    assert.equal(variable.command, custom);
  });

  test("a bare lintrs.path is looked up on PATH", () => {
    const renamed = executable(join(globalBin, "lintrs-nightly"));
    assert.deepEqual(
      resolveExecutable({ folder, env, setting: "lintrs-nightly" }),
      {
        found: true,
        command: renamed,
        source: "setting",
      },
    );
  });

  test("a lintrs.path that does not exist is reported, not skipped", () => {
    const result = resolveExecutable({
      folder,
      env,
      setting: "./missing/lintrs",
    });
    assert.equal(result.found, false);
    assert.ok(!result.found && result.reason.includes("lintrs.path"));
    assert.ok(
      !result.found && result.searched.includes(join(folder, "missing/lintrs")),
    );
  });

  test("non-executable files are skipped", () => {
    const plain = join(root, "plain/lintrs");
    mkdirSync(join(root, "plain"), { recursive: true });
    writeFileSync(plain, "");
    const result = resolveExecutable({ folder, env, setting: plain });
    assert.equal(result.found, false);
  });

  test("reports what it searched when nothing is found", () => {
    const lonely = join(root, "lonely");
    mkdirSync(lonely);
    const result = resolveExecutable({
      folder: lonely,
      env: { PATH: join(root, "empty") },
    });
    assert.equal(result.found, false);
    assert.ok(!result.found && result.reason.includes("@lintrs/cli"));
    assert.ok(
      !result.found &&
        result.searched.includes(join(lonely, "node_modules/.bin/lintrs")),
    );
    assert.ok(
      !result.found && result.searched.includes(join(root, "empty/lintrs")),
    );
  });
});

test("localCandidates walks to the filesystem root, nearest first", () => {
  const candidates = localCandidates("/a/b", "linux");
  assert.deepEqual(candidates, [
    "/a/b/node_modules/.bin/lintrs",
    "/a/node_modules/.bin/lintrs",
    "/node_modules/.bin/lintrs",
  ]);
});

test("expandPath expands ~ and resolves relative paths", () => {
  assert.equal(expandPath("~/bin/lintrs", "/w"), join(homedir(), "bin/lintrs"));
  assert.equal(expandPath("tools/lintrs", "/w"), "/w/tools/lintrs");
  assert.equal(expandPath("/abs/lintrs", "/w"), "/abs/lintrs");
});
