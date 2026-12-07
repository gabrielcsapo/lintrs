import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import {
  JSONRPC_METHOD_NOT_FOUND,
  LSP_SERVER_NOT_INITIALIZED,
  LineIndex,
  LspMessageParser,
  applyContentChanges,
  computeCodeActions,
  computeFixAllEdits,
  encodeLspMessage,
  messageToDiagnostic,
  offsetToPosition,
  positionToOffset,
} from "./lsp.mjs";
import { binary, root } from "./test-support/fixture.mjs";

const hostDir = resolve(import.meta.dirname);
const nativeBin = join(root, "target/lintrs-native/bin/lintrs");
const nativeBinding = join(root, "target/lintrs-native/lib/liblintrs.node");
const fixtureCrate = join(root, "fixtures/native/demo-rules");
const haveNative = existsSync(nativeBin) && existsSync(nativeBinding);

function makeTempDir(t, prefix = ".fixture-lsp-") {
  const dir = mkdtempSync(join(hostDir, prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ type: "commonjs" }),
  );
  return dir;
}

/** Applies LSP `TextEdit[]` to `text` (descending by start offset). */
function applyTextEdits(text, edits) {
  const index = new LineIndex(text);
  const resolved = edits
    .map(edit => ({
      start: index.offsetAt(edit.range.start),
      end: index.offsetAt(edit.range.end),
      newText: edit.newText,
    }))
    .sort((a, b) => b.start - a.start || b.end - a.end);
  let out = text;
  for (const edit of resolved) {
    out = out.slice(0, edit.start) + edit.newText + out.slice(edit.end);
  }
  return out;
}

/** Spawns `lintrs --lsp` and provides framed JSON-RPC helpers. */
function startLsp(t, cwd, extraArgs = [], extraEnv = {}) {
  const executable = extraEnv.LINTRS_USE_NATIVE ? nativeBin : binary;
  const env = { ...process.env, ...extraEnv };
  delete env.LINTRS_USE_NATIVE;
  const child = spawn(executable, ["--lsp", ...extraArgs], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });

  const parser = new LspMessageParser();
  const queue = [];
  const waiters = [];
  let stderr = "";
  let nextId = 1;

  const deliver = message => {
    for (let i = 0; i < waiters.length; i++) {
      if (waiters[i].predicate(message)) {
        const waiter = waiters.splice(i, 1)[0];
        clearTimeout(waiter.timer);
        waiter.resolve(message);
        return;
      }
    }
    queue.push(message);
  };

  child.stderr.on("data", chunk => {
    stderr += chunk.toString("utf8");
  });

  child.stdout.on("data", chunk => {
    for (const frame of parser.push(chunk)) {
      if (!frame.ok) {
        for (const waiter of waiters.splice(0)) {
          clearTimeout(waiter.timer);
          waiter.reject(
            new Error(`Invalid LSP frame from server: ${frame.error.message}`),
          );
        }
        return;
      }
      deliver(frame.value);
    }
  });

  const exitPromise = new Promise(resolveExit => {
    child.once("close", (code, signal) => resolveExit({ code, signal }));
  });

  const waitFor = (predicate, label = "LSP message", timeoutMs = 20_000) => {
    for (let i = 0; i < queue.length; i++) {
      if (predicate(queue[i])) return Promise.resolve(queue.splice(i, 1)[0]);
    }
    return new Promise((resolveWait, rejectWait) => {
      const waiter = {
        predicate,
        resolve: resolveWait,
        reject: rejectWait,
        timer: setTimeout(() => {
          const idx = waiters.indexOf(waiter);
          if (idx !== -1) waiters.splice(idx, 1);
          rejectWait(
            new Error(`Timed out waiting for ${label}.\nstderr:\n${stderr}`),
          );
        }, timeoutMs),
      };
      waiters.push(waiter);
    });
  };

  const send = message => {
    child.stdin.write(encodeLspMessage(message));
  };

  const request = (method, params) => {
    const id = nextId++;
    send({ jsonrpc: "2.0", id, method, params });
    return waitFor(
      msg => Object.hasOwn(msg, "id") && msg.id === id,
      `response to ${method} (#${id})`,
    );
  };

  const notify = (method, params) => {
    send({ jsonrpc: "2.0", method, params });
  };

  const waitForDiagnostics = (uri, predicate = () => true) =>
    waitFor(
      msg =>
        msg.method === "textDocument/publishDiagnostics" &&
        msg.params?.uri === uri &&
        predicate(msg.params),
      `publishDiagnostics for ${uri}`,
    ).then(msg => msg.params);

  return {
    send,
    request,
    notify,
    waitFor,
    waitForDiagnostics,
    exitPromise,
    stderr: () => stderr,
  };
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

test("LspMessageParser handles chunked buffers, multi-byte UTF-8, and coalesced frames", () => {
  const parser = new LspMessageParser();
  const msg1 = {
    jsonrpc: "2.0",
    id: 1,
    method: "textDocument/didOpen",
    params: { text: "const emoji = '😀🚀日本語 café';\n" },
  };
  const msg2 = {
    jsonrpc: "2.0",
    method: "initialized",
    params: {},
  };
  const frame1 = encodeLspMessage(msg1);
  const frame2 = encodeLspMessage(msg2);
  // Byte length must exceed JS string length because of multi-byte UTF-8.
  const body1 = JSON.stringify(msg1);
  assert.ok(Buffer.byteLength(body1, "utf8") > body1.length);
  assert.ok(
    frame1
      .toString("ascii")
      .startsWith(
        `Content-Length: ${Buffer.byteLength(body1, "utf8")}\r\n\r\n`,
      ),
  );

  // Feed both frames concatenated, 1 byte at a time (splitting headers and UTF-8 bytes).
  const combined = Buffer.concat([frame1, frame2]);
  const received = [];
  for (let i = 0; i < combined.length; i++) {
    received.push(...parser.push(combined.subarray(i, i + 1)));
  }
  assert.equal(received.length, 2);
  assert.equal(received[0].ok, true);
  assert.deepEqual(received[0].value, msg1);
  assert.equal(received[1].ok, true);
  assert.deepEqual(received[1].value, msg2);

  // Multiple messages in a single chunk + extra case-insensitive headers.
  const body2 = Buffer.from(JSON.stringify(msg2), "utf8");
  const customFramed = Buffer.concat([
    Buffer.from(
      `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\ncontent-length: ${body2.length}\r\n\r\n`,
      "ascii",
    ),
    body2,
    frame1,
  ]);
  const batch = parser.push(customFramed);
  assert.equal(batch.length, 2);
  assert.deepEqual(batch[0].value, msg2);
  assert.deepEqual(batch[1].value, msg1);

  // Invalid header and malformed JSON return structured parse errors.
  const bad = parser.push(
    Buffer.from("X-Other: 1\r\n\r\nContent-Length: 3\r\n\r\n{x}", "ascii"),
  );
  assert.equal(bad.length, 2);
  assert.equal(bad[0].ok, false);
  assert.equal(bad[1].ok, false);
});

test("LineIndex converts UTF-16 offsets and LSP positions across LF, CRLF, emoji, and EOF", () => {
  const lf = "const a = '😀';\nconst b = 2;\n";
  // "const a = '" = 11 code units; '😀' = 2 UTF-16 code units (offsets 11..13); "';" = 13..15; '\n' = 15
  assert.deepEqual(offsetToPosition(lf, 0), { line: 0, character: 0 });
  assert.deepEqual(offsetToPosition(lf, 11), { line: 0, character: 11 });
  assert.deepEqual(offsetToPosition(lf, 13), { line: 0, character: 13 });
  assert.deepEqual(offsetToPosition(lf, 15), { line: 0, character: 15 });
  assert.deepEqual(offsetToPosition(lf, 16), { line: 1, character: 0 });
  assert.deepEqual(offsetToPosition(lf, lf.length), { line: 2, character: 0 });
  assert.equal(positionToOffset(lf, { line: 0, character: 13 }), 13);
  assert.equal(positionToOffset(lf, { line: 1, character: 6 }), 22);
  assert.equal(positionToOffset(lf, { line: 2, character: 0 }), lf.length);

  const crlf = "ab\r\ncd\r\nef";
  assert.deepEqual(offsetToPosition(crlf, 2), { line: 0, character: 2 });
  assert.deepEqual(offsetToPosition(crlf, 4), { line: 1, character: 0 });
  assert.deepEqual(offsetToPosition(crlf, 8), { line: 2, character: 0 });
  assert.deepEqual(offsetToPosition(crlf, 10), { line: 2, character: 2 });
  assert.equal(positionToOffset(crlf, { line: 0, character: 99 }), 2);
  assert.equal(positionToOffset(crlf, { line: 1, character: 1 }), 5);
  assert.equal(positionToOffset(crlf, { line: 2, character: 2 }), 10);

  assert.deepEqual(offsetToPosition("", 0), { line: 0, character: 0 });
  assert.equal(
    applyContentChanges("hello world", [
      {
        range: {
          start: { line: 0, character: 6 },
          end: { line: 0, character: 11 },
        },
        text: "lintrs",
      },
    ]),
    "hello lintrs",
  );
});

test("messageToDiagnostic converts ranges, severities, codes, and missing end locations", () => {
  const full = messageToDiagnostic({
    ruleId: "prefer-const",
    severity: 2,
    message: "'x' is never reassigned.",
    line: 2,
    column: 5,
    endLine: 2,
    endColumn: 6,
  });
  assert.deepEqual(full, {
    range: {
      start: { line: 1, character: 4 },
      end: { line: 1, character: 5 },
    },
    severity: 1,
    source: "lintrs",
    code: "prefer-const",
    message: "'x' is never reassigned.",
  });

  const pointWarn = messageToDiagnostic({
    ruleId: "no-console",
    severity: 1,
    message: "Unexpected console statement.",
    line: 1,
    column: 1,
  });
  assert.deepEqual(pointWarn.range, {
    start: { line: 0, character: 0 },
    end: { line: 0, character: 0 },
  });
  assert.equal(pointWarn.severity, 2);

  const fatal = messageToDiagnostic({
    ruleId: null,
    severity: 2,
    message: "Parsing error",
    line: 0,
    column: 0,
  });
  assert.equal("code" in fatal, false);
  assert.deepEqual(fatal.range, {
    start: { line: 0, character: 0 },
    end: { line: 0, character: 0 },
  });
});

test("computeFixAllEdits skips overlapping fixes and computeCodeActions filters by kind and range", () => {
  const text = "let a = '😀';\nlet b = 2;\n";
  const messages = [
    {
      ruleId: "prefer-const",
      severity: 2,
      message: "'a' is never reassigned.",
      line: 1,
      column: 5,
      endLine: 1,
      endColumn: 6,
      fix: { range: [0, 3], text: "const" },
    },
    {
      ruleId: "overlap-rule",
      severity: 1,
      message: "Overlapping edit",
      line: 1,
      column: 2,
      endLine: 1,
      endColumn: 4,
      fix: { range: [1, 4], text: "var" },
    },
    {
      ruleId: "prefer-const",
      severity: 2,
      message: "'b' is never reassigned.",
      line: 2,
      column: 5,
      endLine: 2,
      endColumn: 6,
      fix: { range: [14, 17], text: "const" },
      suggestions: [
        {
          desc: "Rename b to c",
          fix: { range: [18, 19], text: "c" },
        },
      ],
    },
  ];
  const diagnostics = messages.map(messageToDiagnostic);
  const uri = "file:///example/a.ts";

  const fixAllEdits = computeFixAllEdits(messages, text);
  assert.equal(fixAllEdits.length, 2);
  assert.equal(
    applyTextEdits(text, fixAllEdits),
    "const a = '😀';\nconst b = 2;\n",
  );

  const quickFixesLine2 = computeCodeActions({
    uri,
    text,
    messages,
    diagnostics,
    range: { start: { line: 1, character: 4 }, end: { line: 1, character: 5 } },
    only: ["quickfix"],
  });
  assert.equal(quickFixesLine2.length, 2);
  assert.equal(quickFixesLine2[0].kind, "quickfix");
  assert.equal(quickFixesLine2[0].isPreferred, true);
  assert.equal(quickFixesLine2[0].title, "Fix this prefer-const problem");
  assert.equal(quickFixesLine2[1].kind, "quickfix");
  assert.equal(quickFixesLine2[1].title, "Rename b to c");

  const fixAllOnly = computeCodeActions({
    uri,
    text,
    messages,
    diagnostics,
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
    only: ["source.fixAll"],
  });
  assert.equal(fixAllOnly.length, 1);
  assert.equal(fixAllOnly[0].kind, "source.fixAll.lintrs");
  assert.equal(fixAllOnly[0].edit.changes[uri].length, 2);

  const refactorOnly = computeCodeActions({
    uri,
    text,
    messages,
    diagnostics,
    range: { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } },
    only: ["refactor"],
  });
  assert.deepEqual(refactorOnly, []);
});

// ---------------------------------------------------------------------------
// End-to-end stdio integration tests against the real `lintrs --lsp` binary
// ---------------------------------------------------------------------------

test("lintrs --lsp handles lifecycle, pre-init errors, unknown methods, and clean exit", async t => {
  const dir = makeTempDir(t);
  const lsp = startLsp(t, dir);

  // Notification before initialize is ignored; request returns -32002.
  lsp.notify("initialized", {});
  const preInit = await lsp.request("textDocument/codeAction", {
    textDocument: { uri: pathToFileURL(join(dir, "a.ts")).href },
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
    context: { diagnostics: [] },
  });
  assert.equal(preInit.error?.code, LSP_SERVER_NOT_INITIALIZED);

  const init = await lsp.request("initialize", {
    processId: process.pid,
    rootUri: pathToFileURL(dir).href,
    capabilities: {},
  });
  assert.equal(init.error, undefined);
  assert.equal(init.result.serverInfo.name, "lintrs");
  assert.equal(typeof init.result.serverInfo.version, "string");
  assert.deepEqual(init.result.capabilities, {
    textDocumentSync: {
      openClose: true,
      change: 1,
      save: { includeText: true },
    },
    codeActionProvider: {
      codeActionKinds: ["quickfix", "source.fixAll", "source.fixAll.lintrs"],
    },
  });

  lsp.notify("initialized", {});

  const unknown = await lsp.request("workspace/doesNotExist", {});
  assert.equal(unknown.error?.code, JSONRPC_METHOD_NOT_FOUND);

  const shutdown = await lsp.request("shutdown", null);
  assert.equal(shutdown.result, null);
  assert.equal(shutdown.error, undefined);

  lsp.notify("exit", null);
  const { code } = await lsp.exitPromise;
  assert.equal(code, 0, lsp.stderr());
});

test("lintrs --lsp exits with code 1 when exit arrives without shutdown", async t => {
  const dir = makeTempDir(t);
  const lsp = startLsp(t, dir);

  lsp.notify("exit", null);
  const { code } = await lsp.exitPromise;
  assert.equal(code, 1, lsp.stderr());
});

test("lintrs --lsp publishes live diagnostics for unsaved edits, provides quickfix/suggestions/fixAll, and clears on close", async t => {
  const dir = makeTempDir(t);
  const filePath = join(dir, "sample.ts");
  const diskText = "export const diskOnly = 1;\n";
  writeFileSync(filePath, diskText);

  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import ts from "typescript-eslint";
const customPlugin = {
  rules: {
    "suggest-rename": {
      meta: {
        type: "suggestion",
        hasSuggestions: true,
        schema: [],
      },
      create(context) {
        // Stray stdout from a plugin must never corrupt LSP framing.
        console.log("NOISY_PLUGIN_STDOUT");
        return {
          Identifier(node) {
            if (node.name === "legacyVar") {
              context.report({
                node,
                message: "Avoid legacyVar.",
                suggest: [
                  {
                    desc: "Rename legacyVar to modernVar",
                    fix(fixer) {
                      return fixer.replaceText(node, "modernVar");
                    },
                  },
                ],
              });
            }
          },
        };
      },
    },
  },
};
export default [{
  files: ["**/*.ts"],
  plugins: { custom: customPlugin },
  languageOptions: { parser: ts.parser, ecmaVersion: 2024 },
  rules: {
    "prefer-const": "error",
    "no-console": "warn",
    "custom/suggest-rename": "warn",
  },
}];
`,
  );

  const lsp = startLsp(t, dir);
  const init = await lsp.request("initialize", {
    processId: process.pid,
    rootUri: pathToFileURL(dir).href,
    capabilities: {},
  });
  assert.equal(init.error, undefined);
  lsp.notify("initialized", {});

  const uri = pathToFileURL(filePath).href;

  // 1. didOpen with unsaved buffer text different from disk.
  const openText =
    "let a = '😀';\nlet legacyVar = 2;\nconsole.log(a, legacyVar);\n";
  lsp.notify("textDocument/didOpen", {
    textDocument: {
      uri,
      languageId: "typescript",
      version: 1,
      text: openText,
    },
  });

  const openDiags = await lsp.waitForDiagnostics(uri, d => d.version === 1);
  assert.equal(openDiags.version, 1);
  const codes = openDiags.diagnostics.map(d => d.code).sort();
  assert.deepEqual(codes, [
    "custom/suggest-rename",
    "custom/suggest-rename",
    "no-console",
    "prefer-const",
    "prefer-const",
  ]);
  for (const diag of openDiags.diagnostics) {
    assert.equal(diag.source, "lintrs");
  }
  const preferConstDiags = openDiags.diagnostics.filter(
    d => d.code === "prefer-const",
  );
  assert.equal(preferConstDiags[0].severity, 1);
  assert.equal(preferConstDiags[0].range.start.line, 0);
  const consoleDiag = openDiags.diagnostics.find(d => d.code === "no-console");
  assert.equal(consoleDiag.severity, 2);
  assert.equal(consoleDiag.range.start.line, 2);

  // 2. codeAction quickfix + suggestion on line 2 (`let legacyVar = 2;`).
  const suggestDiag = openDiags.diagnostics.find(
    d => d.code === "custom/suggest-rename" && d.range.start.line === 1,
  );
  const quickActionResp = await lsp.request("textDocument/codeAction", {
    textDocument: { uri },
    range: suggestDiag.range,
    context: { diagnostics: [suggestDiag], only: ["quickfix"] },
  });
  assert.equal(quickActionResp.error, undefined);
  const quickActions = quickActionResp.result;
  assert.ok(
    quickActions.some(
      a =>
        a.kind === "quickfix" &&
        a.isPreferred === true &&
        a.title === "Fix this prefer-const problem",
    ),
    JSON.stringify(quickActions),
  );
  const renameAction = quickActions.find(
    a => a.title === "Rename legacyVar to modernVar",
  );
  assert.ok(renameAction !== undefined, JSON.stringify(quickActions));
  assert.equal(renameAction.kind, "quickfix");
  assert.equal(
    applyTextEdits(openText, renameAction.edit.changes[uri]),
    "let a = '😀';\nlet modernVar = 2;\nconsole.log(a, legacyVar);\n",
  );

  // 3. codeAction source.fixAll.lintrs fixes both `let` declarations at once.
  const fixAllResp = await lsp.request("textDocument/codeAction", {
    textDocument: { uri },
    range: { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } },
    context: { diagnostics: [], only: ["source.fixAll.lintrs"] },
  });
  assert.equal(fixAllResp.error, undefined);
  assert.equal(fixAllResp.result.length, 1);
  assert.equal(fixAllResp.result[0].kind, "source.fixAll.lintrs");

  // Apply fixAll edits, rename legacyVar, and drop console.log via didChange.
  let updatedText = applyTextEdits(
    openText,
    fixAllResp.result[0].edit.changes[uri],
  );
  assert.equal(
    updatedText,
    "const a = '😀';\nconst legacyVar = 2;\nconsole.log(a, legacyVar);\n",
  );
  updatedText = updatedText.replaceAll("legacyVar", "modernVar");
  updatedText = updatedText.replace(
    "console.log(a, modernVar);\n",
    "export { a, modernVar };\n",
  );

  // 4. didChange with the fixed unsaved buffer -> zero diagnostics!
  lsp.notify("textDocument/didChange", {
    textDocument: { uri, version: 2 },
    contentChanges: [{ text: updatedText }],
  });
  const cleanDiags = await lsp.waitForDiagnostics(uri, d => d.version === 2);
  assert.deepEqual(cleanDiags.diagnostics, []);

  // 5. didChange with inline disable/config comments in unsaved buffer.
  lsp.notify("textDocument/didChange", {
    textDocument: { uri, version: 3 },
    contentChanges: [
      {
        text: '/* eslint no-console: "off" */\n// eslint-disable-next-line prefer-const\nlet kept = 1;\nconsole.log(kept);\n',
      },
    ],
  });
  const inlineDiags = await lsp.waitForDiagnostics(uri, d => d.version === 3);
  assert.deepEqual(inlineDiags.diagnostics, []);

  // 6. Ignored file publishes empty diagnostics without crashing.
  const ignoredUri = pathToFileURL(join(dir, "README.md")).href;
  lsp.notify("textDocument/didOpen", {
    textDocument: {
      uri: ignoredUri,
      languageId: "markdown",
      version: 1,
      text: "# hello\n",
    },
  });
  const ignoredDiags = await lsp.waitForDiagnostics(
    ignoredUri,
    d => d.version === 1,
  );
  assert.deepEqual(ignoredDiags.diagnostics, []);

  // Disk file must never have been touched!
  assert.equal(readFileSync(filePath, "utf8"), diskText);

  // 7. didClose clears diagnostics.
  lsp.notify("textDocument/didClose", {
    textDocument: { uri },
  });
  const closedDiags = await lsp.waitForDiagnostics(uri);
  assert.deepEqual(closedDiags.diagnostics, []);

  await lsp.request("shutdown", null);
  lsp.notify("exit", null);
  const { code } = await lsp.exitPromise;
  assert.equal(code, 0, lsp.stderr());
});

test("lintrs --lsp reloads configuration on workspace/didChangeWatchedFiles", async t => {
  const dir = makeTempDir(t);
  const configPath = join(dir, "eslint.config.mjs");
  const filePath = join(dir, "app.ts");
  const source = "debugger;\n";
  writeFileSync(filePath, source);
  writeFileSync(
    configPath,
    `import ts from "typescript-eslint";
export default [{
  files: ["**/*.ts"],
  languageOptions: { parser: ts.parser, ecmaVersion: 2024 },
  rules: { "no-debugger": "off" },
}];
`,
  );

  const lsp = startLsp(t, dir);
  await lsp.request("initialize", {
    processId: process.pid,
    rootUri: pathToFileURL(dir).href,
    capabilities: {},
  });
  lsp.notify("initialized", {});

  const uri = pathToFileURL(filePath).href;
  lsp.notify("textDocument/didOpen", {
    textDocument: { uri, languageId: "typescript", version: 1, text: source },
  });
  const initial = await lsp.waitForDiagnostics(uri);
  assert.deepEqual(initial.diagnostics, []);

  // Update eslint.config.mjs to enable no-debugger and notify the server.
  writeFileSync(
    configPath,
    `import ts from "typescript-eslint";
export default [{
  files: ["**/*.ts"],
  languageOptions: { parser: ts.parser, ecmaVersion: 2024 },
  rules: { "no-debugger": "error" },
}];
`,
  );
  const future = new Date(Date.now() + 5000);
  utimesSync(configPath, future, future);

  lsp.notify("workspace/didChangeWatchedFiles", {
    changes: [{ uri: pathToFileURL(configPath).href, type: 2 }],
  });
  const reloaded = await lsp.waitForDiagnostics(
    uri,
    d => d.diagnostics.length === 1,
  );
  assert.equal(reloaded.diagnostics[0].code, "no-debugger");
  assert.equal(reloaded.diagnostics[0].severity, 1);

  await lsp.request("shutdown", null);
  lsp.notify("exit", null);
  const { code } = await lsp.exitPromise;
  assert.equal(code, 0, lsp.stderr());
});

test(
  "lintrs --lsp lints unsaved in-memory edits with typed TS and native Rust rules",
  { skip: !haveNative && "native build missing" },
  async t => {
    const dir = makeTempDir(t);
    const crateDir = join(dir, "demo-rules");
    cpSync(fixtureCrate, crateDir, { recursive: true });
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          target: "es2022",
          module: "nodenext",
          skipLibCheck: true,
        },
        include: ["*.ts"],
      }),
    );
    const filePath = join(dir, "typed.ts");
    const diskText = "export const cleanName = 1;\n";
    writeFileSync(filePath, diskText);
    writeFileSync(
      join(dir, "eslint.config.mjs"),
      `import ts from "typescript-eslint";
import { nativePlugin } from ${JSON.stringify(pathToFileURL(join(root, "host/native/index.mjs")).href)};
export default [{
  files: ["**/*.ts"],
  plugins: {
    "@typescript-eslint": ts.plugin,
    demo: nativePlugin({ name: "demo", rules: ["rename-value"], crate: ${JSON.stringify(crateDir)} }),
  },
  languageOptions: {
    parser: ts.parser,
    ecmaVersion: 2024,
    parserOptions: { projectService: true },
  },
  rules: {
    "@typescript-eslint/no-floating-promises": "error",
    "demo/rename-value": ["error", { match: "oldName", replacement: "newName" }],
  },
}];
`,
    );

    const lsp = startLsp(t, dir, [], {
      LINTRS_USE_NATIVE: "1",
      LINTRS_TYPED_NATIVE: "1",
      LINTRS_IN_PROCESS_BINDING: nativeBinding,
    });
    await lsp.request("initialize", {
      processId: process.pid,
      rootUri: pathToFileURL(dir).href,
      capabilities: {},
    });
    lsp.notify("initialized", {});

    const uri = pathToFileURL(filePath).href;
    // Open with clean on-disk content.
    lsp.notify("textDocument/didOpen", {
      textDocument: {
        uri,
        languageId: "typescript",
        version: 1,
        text: diskText,
      },
    });
    const clean = await lsp.waitForDiagnostics(uri, d => d.version === 1);
    assert.deepEqual(clean.diagnostics, []);

    // Edit in memory ONLY (do not write to disk!) to trigger both the native
    // Rust rule (`demo/rename-value`) and typed TS rule (`no-floating-promises`).
    const edited =
      "export const oldName = 1;\nasync function task() { return 1; }\ntask();\n";
    lsp.notify("textDocument/didChange", {
      textDocument: { uri, version: 2 },
      contentChanges: [{ text: edited }],
    });
    const dirty = await lsp.waitForDiagnostics(uri, d => d.version === 2);
    assert.deepEqual(dirty.diagnostics.map(d => d.code).sort(), [
      "@typescript-eslint/no-floating-promises",
      "demo/rename-value",
    ]);

    // Quick-fix for the native Rust rule should rename `oldName` -> `newName`.
    const nativeDiag = dirty.diagnostics.find(
      d => d.code === "demo/rename-value",
    );
    const actionsResp = await lsp.request("textDocument/codeAction", {
      textDocument: { uri },
      range: nativeDiag.range,
      context: { diagnostics: [nativeDiag], only: ["quickfix"] },
    });
    assert.equal(actionsResp.error, undefined);
    assert.equal(actionsResp.result.length, 1);
    assert.equal(
      actionsResp.result[0].title,
      "Fix this demo/rename-value problem",
    );
    const fixedText = applyTextEdits(
      edited,
      actionsResp.result[0].edit.changes[uri],
    );
    assert.ok(fixedText.startsWith("export const newName = 1;\n"), fixedText);

    // Disk file was never modified.
    assert.equal(readFileSync(filePath, "utf8"), diskText);

    await lsp.request("shutdown", null);
    lsp.notify("exit", null);
    const { code } = await lsp.exitPromise;
    assert.equal(code, 0, lsp.stderr());
  },
);
