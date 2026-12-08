// Loads the bundled out/extension.js against a stubbed `vscode` module.
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import Module, { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { createVscodeStub } from "./vscode-stub.mjs";

const require = createRequire(import.meta.url);
const bundle = require.resolve("../out/extension.js");
const manifest = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);

let restore;
function loadExtension(stub) {
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === "vscode") return stub.vscode;
    return originalLoad.call(this, request, ...rest);
  };
  delete require.cache[bundle];
  restore = () => {
    Module._load = originalLoad;
  };
  return require(bundle);
}
afterEach(() => restore?.());

function fakeContext() {
  const state = new Map();
  return {
    subscriptions: [],
    workspaceState: {
      get: key => state.get(key),
      update: async (key, value) => state.set(key, value),
    },
  };
}

test("the bundle loads and registers the contributed commands", async () => {
  const stub = createVscodeStub();
  const extension = loadExtension(stub);
  assert.equal(typeof extension.activate, "function");
  assert.equal(typeof extension.deactivate, "function");
  extension.activate(fakeContext());
  const contributed = manifest.contributes.commands
    .map(command => command.command)
    .sort();
  assert.deepEqual([...stub.calls.commands.keys()].sort(), contributed);
  assert.deepEqual(contributed, [
    "lintrs.fixAll",
    "lintrs.restart",
    "lintrs.showOutputChannel",
  ]);
  await extension.deactivate();
});

test("a folder without lintrs reports not found with an install link", async () => {
  const folder = realpathSync(
    mkdtempSync(join(tmpdir(), "lintrs-vscode-bundle-")),
  );
  const originalPath = process.env.PATH;
  process.env.PATH = join(folder, "empty");
  try {
    mkdirSync(join(folder, "src"));
    const document = {
      path: join(folder, "src/index.ts"),
      languageId: "typescript",
    };
    const stub = createVscodeStub({
      folders: [folder],
      documents: [document],
      activeDocument: document,
    });
    const extension = loadExtension(stub);
    extension.activate(fakeContext());
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stub.calls.warnings.length, 1);
    const [message, ...buttons] = stub.calls.warnings[0];
    assert.match(message, /@lintrs\/cli/);
    assert.ok(buttons.includes("Install @lintrs/cli"));
    assert.equal(stub.calls.statusBar.visible, true);
    assert.equal(stub.calls.statusBar.text, "$(warning) lintrs");
    assert.ok(
      stub.calls.log.some(line => line.includes("node_modules/.bin/lintrs")),
    );
    await extension.deactivate();
  } finally {
    process.env.PATH = originalPath;
    rmSync(folder, { recursive: true, force: true });
  }
});

test("documents that are not validated start no server", async () => {
  const stub = createVscodeStub({
    folders: ["/w"],
    documents: [
      { path: "/w/README.md", languageId: "markdown" },
      { path: "/w/a.ts", languageId: "typescript" },
    ],
    settings: { enable: false },
  });
  const extension = loadExtension(stub);
  extension.activate(fakeContext());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stub.calls.warnings.length, 0);
  assert.equal(stub.calls.statusBar.visible, false);
  await extension.deactivate();
});

test("without a server command, lintrs.fixAll applies the source.fixAll.lintrs action", async t => {
  // No lintrs anywhere, so no client starts and the code action path runs.
  const originalPath = process.env.PATH;
  process.env.PATH = "/nonexistent";
  t.after(() => {
    process.env.PATH = originalPath;
  });
  const stub = createVscodeStub({
    activeDocument: { path: "/w/a.ts", languageId: "typescript" },
  });
  const extension = loadExtension(stub);
  extension.activate(fakeContext());
  const { CodeAction, CodeActionKind } = stub.api;
  const quickfix = new CodeAction("Fix this", CodeActionKind.QuickFix);
  quickfix.edit = "quickfix-edit";
  const fixAll = new CodeAction(
    "Fix all",
    CodeActionKind.SourceFixAll.append("lintrs"),
  );
  fixAll.edit = "fix-all-edit";
  stub.api.executeCommandResult = id =>
    id === "vscode.executeCodeActionProvider"
      ? [{ title: "a command", command: "x" }, quickfix, fixAll]
      : undefined;
  await stub.calls.commands.get("lintrs.fixAll")();
  const [request] = stub.calls.executed;
  assert.equal(request[0], "vscode.executeCodeActionProvider");
  assert.equal(request[3], "source.fixAll.lintrs");
  assert.deepEqual(stub.calls.appliedEdits, ["fix-all-edit"]);
  await extension.deactivate();
});
