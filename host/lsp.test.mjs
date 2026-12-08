import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import {
  CONFIG_FILENAMES,
  JSONRPC_METHOD_NOT_FOUND,
  LSP_REQUEST_CANCELLED,
  LSP_SERVER_NOT_INITIALIZED,
  LineIndex,
  LspMessageParser,
  WATCHED_FILES,
  applyContentChanges,
  canonicalizePath,
  computeCodeActions,
  createLspWriter,
  disableFileEdit,
  disableLineEdit,
  encodeLspMessage,
  findConfigFile,
  jsxChildLines,
  messageToDiagnostic,
  minimalEdits,
  normalizeSettings,
  offsetToPosition,
  positionToOffset,
  problemFixEdits,
} from "./lsp.mjs";
import { binary, root } from "./test-support/fixture.mjs";

const hostDir = resolve(import.meta.dirname);
const nativeBin = join(root, "target/lintrs-native/bin/lintrs");
const nativeBinding = join(root, "target/lintrs-native/lib/liblintrs.node");
const fixtureCrate = join(root, "fixtures/native/demo-rules");
const haveNative = existsSync(nativeBin) && existsSync(nativeBinding);
const BOM = "﻿";

function makeTempDir(t, prefix = ".fixture-lsp-") {
  // Under host/, so configs resolve the repository's eslint.
  const dir = realpathSync(mkdtempSync(join(hostDir, prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ type: "commonjs" }),
  );
  return dir;
}

function write(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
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
  for (const edit of resolved)
    out = out.slice(0, edit.start) + edit.newText + out.slice(edit.end);
  return out;
}

/** The text edits a `WorkspaceEdit` makes to `uri`, in either shape. */
function editsFor(edit, uri) {
  if (edit.changes !== undefined) return edit.changes[uri];
  return edit.documentChanges.find(change => change.textDocument.uri === uri)
    .edits;
}

/**
 * Spawns `lintrs --lsp` (or `command`) and provides framed JSON-RPC helpers.
 * `onRequest` answers the server's requests to the client by method.
 */
function startLsp(
  t,
  cwd,
  { args = [], env = {}, command, onRequest = {} } = {},
) {
  const [executable, ...prefix] = command ?? [binary];
  const child = spawn(executable, [...prefix, "--lsp", ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });

  const parser = new LspMessageParser();
  const queue = [];
  const waiters = [];
  const serverRequests = [];
  let stderr = "";
  let nextId = 1;

  const send = message => child.stdin.write(encodeLspMessage(message));

  const deliver = message => {
    if (typeof message.method === "string" && message.id !== undefined) {
      serverRequests.push(message);
      const handler = onRequest[message.method];
      Promise.resolve(handler === undefined ? null : handler(message.params))
        .then(result => send({ jsonrpc: "2.0", id: message.id, result }))
        .catch(() => {});
    }
    for (let i = 0; i < waiters.length; i++) {
      if (waiters[i].predicate(message)) {
        const [waiter] = waiters.splice(i, 1);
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

  const waitFor = (predicate, label = "LSP message", timeoutMs = 30_000) => {
    for (let i = 0; i < queue.length; i++)
      if (predicate(queue[i])) return Promise.resolve(queue.splice(i, 1)[0]);
    return new Promise((resolveWait, rejectWait) => {
      const waiter = {
        predicate,
        resolve: resolveWait,
        reject: rejectWait,
        timer: setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index !== -1) waiters.splice(index, 1);
          rejectWait(
            new Error(`Timed out waiting for ${label}.\nstderr:\n${stderr}`),
          );
        }, timeoutMs),
      };
      waiters.push(waiter);
    });
  };

  const request = (method, params) => {
    const id = nextId++;
    send({ jsonrpc: "2.0", id, method, params });
    const response = waitFor(
      message => message.id === id && message.method === undefined,
      `response to ${method} (#${id})`,
    );
    response.id = id;
    return response;
  };
  const notify = (method, params) => send({ jsonrpc: "2.0", method, params });

  const waitForDiagnostics = (uri, predicate = () => true) =>
    waitFor(
      message =>
        message.method === "textDocument/publishDiagnostics" &&
        message.params?.uri === uri &&
        predicate(message.params),
      `publishDiagnostics for ${uri}`,
    ).then(message => message.params);

  /** Every diagnostics notification for `uri` received so far. */
  const published = uri =>
    queue.filter(
      message =>
        message.method === "textDocument/publishDiagnostics" &&
        message.params?.uri === uri,
    );

  const initialize = async (params = {}) => {
    const response = await request("initialize", {
      processId: process.pid,
      rootUri: pathToFileURL(cwd).href,
      capabilities: {},
      ...params,
    });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    notify("initialized", {});
    return response.result;
  };

  const open = (path, text, { languageId, version = 1 } = {}) => {
    const uri = pathToFileURL(path).href;
    notify("textDocument/didOpen", {
      textDocument: {
        uri,
        languageId: languageId ?? languageFor(path),
        version,
        text,
      },
    });
    return uri;
  };

  const change = (uri, version, text) =>
    notify("textDocument/didChange", {
      textDocument: { uri, version },
      contentChanges: [{ text }],
    });

  const codeActions = (uri, range, only) =>
    request("textDocument/codeAction", {
      textDocument: { uri },
      range,
      context: { diagnostics: [], ...(only === undefined ? {} : { only }) },
    });

  const stop = async () => {
    const shutdown = await request("shutdown", null);
    assert.equal(shutdown.error, undefined);
    notify("exit", null);
    const { code } = await exitPromise;
    assert.equal(code, 0, stderr);
  };

  return {
    child,
    send,
    request,
    notify,
    waitFor,
    waitForDiagnostics,
    published,
    serverRequests,
    initialize,
    open,
    change,
    codeActions,
    stop,
    exitPromise,
    stderr: () => stderr,
  };
}

function languageFor(path) {
  if (path.endsWith(".tsx")) return "typescriptreact";
  if (path.endsWith(".ts")) return "typescript";
  if (path.endsWith(".jsx")) return "javascriptreact";
  return "javascript";
}

const WHOLE = {
  start: { line: 0, character: 0 },
  end: { line: 10_000, character: 0 },
};

/** `lintrs --fix-dry-run -f json <file>` from `cwd`: the fixed text. */
function fixDryRun(cwd, file) {
  const run = spawnSync(binary, ["--fix-dry-run", "-f", "json", file], {
    cwd,
    encoding: "utf8",
  });
  assert.notEqual(run.status, 2, run.stderr);
  const [result] = JSON.parse(run.stdout);
  return result.output ?? readFileSync(file, "utf8");
}

// A plugin of test rules: `shrink` reports each run of two or more `x`s in
// an identifier and fixes it one `x` at a time, so fixing takes passes;
// `crash` ends its thread on `CRASH`; `slow` spins on `SLOW`; `documented`
// has docs and reports `undocumented`.
const TEST_PLUGIN = `const plugin = {
  rules: {
    shrink: {
      meta: { type: "suggestion", fixable: "code", schema: [], docs: { url: "https://example.com/rules/shrink" } },
      create(context) {
        return {
          Identifier(node) {
            if (/^xx+$/.test(node.name))
              context.report({ node, message: "Too many x.", fix: fixer => fixer.replaceText(node, node.name.slice(1)) });
          },
        };
      },
    },
    crash: {
      meta: { type: "problem", schema: [] },
      create(context) {
        if (context.sourceCode.text.includes("CRASH")) process.exit(3);
        return {};
      },
    },
    slow: {
      meta: { type: "problem", schema: [] },
      create(context) {
        if (context.sourceCode.text.includes("SLOW")) {
          const end = Date.now() + 4000;
          while (Date.now() < end);
        }
        return {};
      },
    },
    noisy: {
      meta: { type: "problem", schema: [] },
      create() {
        console.log("NOISY_PLUGIN_STDOUT");
        return {};
      },
    },
  },
};
`;

function pluginConfig(rules, extra = "") {
  return `${TEST_PLUGIN}
export default [${extra}{
  files: ["**/*.js", "**/*.jsx", "**/*.mjs"],
  plugins: { test: plugin },
  languageOptions: { ecmaVersion: 2024, sourceType: "module", parserOptions: { ecmaFeatures: { jsx: true } } },
  rules: ${JSON.stringify(rules)},
}];
`;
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
  const msg2 = { jsonrpc: "2.0", method: "initialized", params: {} };
  const frame1 = encodeLspMessage(msg1);
  const frame2 = encodeLspMessage(msg2);
  const body1 = JSON.stringify(msg1);
  assert.ok(Buffer.byteLength(body1, "utf8") > body1.length);
  assert.ok(
    frame1
      .toString("ascii")
      .startsWith(
        `Content-Length: ${Buffer.byteLength(body1, "utf8")}\r\n\r\n`,
      ),
  );

  const combined = Buffer.concat([frame1, frame2]);
  const received = [];
  for (let i = 0; i < combined.length; i++)
    received.push(...parser.push(combined.subarray(i, i + 1)));
  assert.deepEqual(
    received.map(frame => frame.value),
    [msg1, msg2],
  );

  const body2 = Buffer.from(JSON.stringify(msg2), "utf8");
  const batch = parser.push(
    Buffer.concat([
      Buffer.from(
        `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\ncontent-length: ${body2.length}\r\n\r\n`,
        "ascii",
      ),
      body2,
      frame1,
    ]),
  );
  assert.deepEqual(
    batch.map(frame => frame.value),
    [msg2, msg1],
  );

  const bad = parser.push(
    Buffer.from("X-Other: 1\r\n\r\nContent-Length: 3\r\n\r\n{x}", "ascii"),
  );
  assert.deepEqual(
    bad.map(frame => frame.ok),
    [false, false],
  );
});

test("LineIndex converts UTF-16 offsets and LSP positions across LF, CRLF, emoji, and EOF", () => {
  const lf = "const a = '😀';\nconst b = 2;\n";
  assert.deepEqual(offsetToPosition(lf, 0), { line: 0, character: 0 });
  assert.deepEqual(offsetToPosition(lf, 13), { line: 0, character: 13 });
  assert.deepEqual(offsetToPosition(lf, 16), { line: 1, character: 0 });
  assert.deepEqual(offsetToPosition(lf, lf.length), { line: 2, character: 0 });
  assert.equal(positionToOffset(lf, { line: 1, character: 6 }), 22);
  assert.equal(positionToOffset(lf, { line: 2, character: 0 }), lf.length);

  const crlf = "ab\r\ncd\r\nef";
  assert.deepEqual(offsetToPosition(crlf, 4), { line: 1, character: 0 });
  assert.deepEqual(offsetToPosition(crlf, 10), { line: 2, character: 2 });
  assert.equal(positionToOffset(crlf, { line: 0, character: 99 }), 2);
  assert.equal(positionToOffset(crlf, { line: 1, character: 1 }), 5);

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

test("messageToDiagnostic converts ranges, severities, codes, docs links, BOMs and unused directives", () => {
  const message = {
    ruleId: "prefer-const",
    severity: 2,
    message: "'x' is never reassigned.",
    line: 1,
    column: 5,
    endLine: 1,
    endColumn: 6,
  };
  assert.deepEqual(
    messageToDiagnostic(message, {
      text: "let x = 1;\n",
      rulesMeta: {
        "prefer-const": {
          docs: { url: "https://eslint.org/docs/latest/rules/prefer-const" },
        },
      },
    }),
    {
      range: {
        start: { line: 0, character: 4 },
        end: { line: 0, character: 5 },
      },
      severity: 1,
      source: "lintrs",
      code: "prefer-const",
      codeDescription: {
        href: "https://eslint.org/docs/latest/rules/prefer-const",
      },
      message: "'x' is never reassigned.",
    },
  );
  // ESLint's columns leave out a BOM, which the editor's first line counts.
  assert.deepEqual(
    messageToDiagnostic(message, { text: `${BOM}let x = 1;\n` }).range,
    { start: { line: 0, character: 5 }, end: { line: 0, character: 6 } },
  );
  assert.deepEqual(
    messageToDiagnostic(
      { ...message, line: 2, endLine: 2 },
      { text: `${BOM}\nlet x = 1;\n` },
    ).range.start,
    { line: 1, character: 4 },
  );

  const point = messageToDiagnostic({
    ruleId: "no-console",
    severity: 1,
    message: "Unexpected console statement.",
    line: 1,
    column: 1,
  });
  assert.equal(point.severity, 2);
  assert.equal(point.codeDescription, undefined);

  const unused = messageToDiagnostic({
    ruleId: null,
    severity: 1,
    message:
      "Unused eslint-disable directive (no problems were reported from 'no-console').",
    line: 1,
    column: 1,
  });
  assert.deepEqual(unused.tags, [1]);
  assert.equal("code" in unused, false);

  const fatal = messageToDiagnostic({
    ruleId: null,
    severity: 2,
    message: "Parsing error",
    line: 0,
    column: 0,
  });
  assert.equal("code" in fatal, false);
  assert.equal("tags" in fatal, false);
});

test("computeCodeActions offers fixes, suggestions, disables, docs and fix-all for one lint", () => {
  const text = "let a = 1;\nlet b = 2;\n";
  const messages = [
    {
      ruleId: "prefer-const",
      severity: 2,
      message: "'b' is never reassigned.",
      line: 2,
      column: 5,
      endLine: 2,
      endColumn: 6,
      fix: { range: [11, 14], text: "const" },
      suggestions: [
        { desc: "Rename b to c", fix: { range: [15, 16], text: "c" } },
      ],
    },
  ];
  const lint = {
    text,
    messages,
    diagnostics: messages.map(message =>
      messageToDiagnostic(message, { text }),
    ),
    rulesMeta: { "prefer-const": { docs: { url: "https://example.com/pc" } } },
  };
  const uri = "file:///example/a.js";
  const range = {
    start: { line: 1, character: 4 },
    end: { line: 1, character: 5 },
  };
  const actions = computeCodeActions({
    uri,
    version: 3,
    lint,
    range,
    only: ["quickfix"],
    showDocument: true,
  });
  assert.deepEqual(
    actions.map(action => action.title),
    [
      "Fix this prefer-const problem",
      "Rename b to c",
      "Disable prefer-const for this line",
      "Disable prefer-const for the entire file",
      "Show documentation for prefer-const",
      "Fix all auto-fixable problems",
    ],
  );
  assert.equal(actions[0].isPreferred, true);
  assert.equal(
    applyTextEdits(text, actions[0].edit.changes[uri]),
    "let a = 1;\nconst b = 2;\n",
  );
  assert.equal(
    applyTextEdits(text, actions[2].edit.changes[uri]),
    "let a = 1;\n// eslint-disable-next-line prefer-const\nlet b = 2;\n",
  );
  assert.deepEqual(actions[4].command.arguments, ["https://example.com/pc"]);
  assert.deepEqual(actions[5].command, {
    title: "Fix all auto-fixable problems",
    command: "lintrs.applyAllFixes",
    arguments: [{ uri, version: 3 }],
  });

  // Versioned edits for clients that take them; nothing for other kinds or
  // ranges; no docs action without window/showDocument.
  const versioned = computeCodeActions({
    uri,
    version: 3,
    lint,
    range,
    documentChanges: true,
  });
  assert.deepEqual(versioned[0].edit.documentChanges[0].textDocument, {
    uri,
    version: 3,
  });
  assert.equal(
    versioned.some(action => action.title.startsWith("Show documentation")),
    false,
  );
  assert.deepEqual(
    computeCodeActions({ uri, version: 3, lint, range, only: ["refactor"] }),
    [],
  );
  assert.deepEqual(
    computeCodeActions({
      uri,
      version: 3,
      lint,
      range: {
        start: { line: 0, character: 0 },
        end: { line: 0, character: 1 },
      },
    }),
    [],
  );
});

test("fix edits, disable comments and fix-all keep a BOM", () => {
  const text = `${BOM}let a = 1;\n`;
  const messages = [
    {
      ruleId: "prefer-const",
      severity: 2,
      message: "x",
      line: 1,
      column: 5,
      endLine: 1,
      endColumn: 6,
      fix: { range: [0, 3], text: "const" },
    },
  ];
  const lint = {
    text,
    messages,
    diagnostics: messages.map(message =>
      messageToDiagnostic(message, { text }),
    ),
  };
  const uri = "file:///a.js";
  const [fix, , disableFile] = computeCodeActions({
    uri,
    lint,
    range: lint.diagnostics[0].range,
  });
  assert.equal(
    applyTextEdits(text, fix.edit.changes[uri]),
    `${BOM}const a = 1;\n`,
  );
  assert.equal(
    applyTextEdits(text, disableFile.edit.changes[uri]),
    `${BOM}/* eslint-disable prefer-const */\nlet a = 1;\n`,
  );
  assert.equal(
    applyTextEdits(text, problemFixEdits(lint)),
    `${BOM}const a = 1;\n`,
  );
});

test("disable comments follow indentation, shebangs, existing directives and JSX children", () => {
  const apply = (text, edit) => applyTextEdits(text, [edit]);
  assert.equal(
    apply(
      "if (a) {\n    foo();\n}\n",
      disableLineEdit("if (a) {\n    foo();\n}\n", 1, "r"),
    ),
    "if (a) {\n    // eslint-disable-next-line r\n    foo();\n}\n",
  );
  const existing = "  // eslint-disable-next-line a, b -- why\n  foo();\n";
  assert.equal(
    apply(existing, disableLineEdit(existing, 1, "c")),
    "  // eslint-disable-next-line a, b, c -- why\n  foo();\n",
  );
  const jsx =
    "export const A = () => (\n  <div>\n    <span onClick={() => go()} />\n    {items}\n    <b />\n  </div>\n);\n";
  const options = { languageId: "javascriptreact", filePath: "/a.jsx" };
  const disable = (text, line, ruleId, opts = options) =>
    apply(
      text,
      disableLineEdit(text, line, ruleId, {
        jsx: jsxChildLines(text, [line], opts).has(line),
      }),
    );
  assert.equal(
    disable(jsx, 2, "r"),
    jsx.replace(
      "    <span",
      "    {/* eslint-disable-next-line r */}\n    <span",
    ),
  );
  assert.equal(
    disable(jsx, 4, "r"),
    jsx.replace(
      "    <b />",
      "    {/* eslint-disable-next-line r */}\n    <b />",
    ),
  );
  // Children after expression containers, including one spanning lines.
  const containers =
    "const A = () => (\n  <ul>\n    {a}\n    {b.map(x => (\n      <li>{x}</li>\n    ))}\n    {c}\n  </ul>\n);\n";
  assert.deepEqual(
    [...jsxChildLines(containers, [0, 1, 2, 3, 4, 5, 6, 7], options)],
    [2, 3, 6, 7],
  );
  assert.equal(
    disable(containers, 3, "r"),
    containers.replace(
      "    {b.map",
      "    {/* eslint-disable-next-line r */}\n    {b.map",
    ),
  );
  // Code after a JSX expression is code, not children.
  const ternary = "const v = cond ? <A />\n  : <B />;\n";
  assert.equal(
    disable(ternary, 1, "r"),
    "const v = cond ? <A />\n  // eslint-disable-next-line r\n  : <B />;\n",
  );
  const statement = "const el = <div />\nfoo()\n";
  assert.equal(
    disable(statement, 1, "r"),
    "const el = <div />\n// eslint-disable-next-line r\nfoo()\n",
  );
  // The opening element itself, a type argument, a .ts file and a buffer
  // that does not parse are code.
  assert.equal(jsxChildLines(jsx, [1], options).size, 0);
  const generic = "type A = Array<string>\nconst b = 1\n";
  assert.equal(
    jsxChildLines(generic, [1], {
      languageId: "typescriptreact",
      filePath: "/a.tsx",
    }).size,
    0,
  );
  assert.equal(
    jsxChildLines(jsx, [2], { languageId: "typescript", filePath: "/a.ts" })
      .size,
    0,
  );
  assert.equal(jsxChildLines("<div>\n  <b>\n", [1], options).size, 0);
  const inJsx =
    "<div>\n  {/* eslint-disable-next-line a */}\n  <b />\n</div>\n";
  assert.equal(
    disable(inJsx, 2, "c"),
    "<div>\n  {/* eslint-disable-next-line a, c */}\n  <b />\n</div>\n",
  );

  assert.equal(
    apply(
      "#!/usr/bin/env node\nfoo();\n",
      disableFileEdit("#!/usr/bin/env node\nfoo();\n", "r"),
    ),
    "#!/usr/bin/env node\n/* eslint-disable r */\nfoo();\n",
  );
  assert.equal(
    apply("#!/usr/bin/env node", disableFileEdit("#!/usr/bin/env node", "r")),
    "#!/usr/bin/env node\n/* eslint-disable r */",
  );
  assert.equal(
    apply("foo();\n", disableFileEdit("foo();\n", "r")),
    "/* eslint-disable r */\nfoo();\n",
  );

  // The document's own line ending.
  const crlf = "#!/usr/bin/env node\r\nif (a) {\r\n  foo();\r\n}\r\n";
  assert.equal(
    apply(crlf, disableLineEdit(crlf, 2, "r")),
    "#!/usr/bin/env node\r\nif (a) {\r\n  // eslint-disable-next-line r\r\n  foo();\r\n}\r\n",
  );
  assert.equal(
    apply(crlf, disableFileEdit(crlf, "r")),
    "#!/usr/bin/env node\r\n/* eslint-disable r */\r\nif (a) {\r\n  foo();\r\n}\r\n",
  );
  assert.equal(
    apply("foo();\r\n", disableFileEdit("foo();\r\n", "r")),
    "/* eslint-disable r */\r\nfoo();\r\n",
  );
  const jsxCrlf = "<div>\r\n  <b />\r\n</div>\r\n";
  assert.equal(
    disable(jsxCrlf, 1, "r"),
    "<div>\r\n  {/* eslint-disable-next-line r */}\r\n  <b />\r\n</div>\r\n",
  );
});

test("minimalEdits makes one edit without splitting CRLFs or surrogate pairs", () => {
  assert.deepEqual(minimalEdits("same", "same"), []);
  for (const [before, after] of [
    ["let a = 1;\nlet b = 2;\n", "const a = 1;\nlet b = 2;\n"],
    ["a\r\nb", "a\nb"],
    ["x😀y", "x😃y"],
    ["abc", ""],
    ["", "abc"],
  ]) {
    const edits = minimalEdits(before, after);
    assert.equal(edits.length, 1);
    assert.equal(applyTextEdits(before, edits), after);
  }
});

test("findConfigFile finds the nearest config in ESLint's order", t => {
  const dir = makeTempDir(t);
  write(join(dir, "eslint.config.mjs"), "export default [];\n");
  write(join(dir, "pkg/eslint.config.ts"), "export default [];\n");
  write(join(dir, "pkg/eslint.config.js"), "export default [];\n");
  assert.deepEqual(CONFIG_FILENAMES.slice(0, 2), [
    "eslint.config.js",
    "eslint.config.mjs",
  ]);
  assert.equal(
    findConfigFile(join(dir, "pkg/src/a.js")),
    join(dir, "pkg/eslint.config.js"),
  );
  assert.equal(
    findConfigFile(join(dir, "other/a.js")),
    join(dir, "eslint.config.mjs"),
  );
});

test("canonicalizePath resolves directories but keeps a symlinked file's own name", t => {
  const dir = makeTempDir(t);
  write(join(dir, "common/shared.js"), "export {};\n");
  mkdirSync(join(dir, "src"));
  symlinkSync("../common/shared.js", join(dir, "src/shared.js"));
  symlinkSync(join(dir, "src"), join(dir, "linked"));
  assert.equal(
    canonicalizePath(join(dir, "src/shared.js")),
    join(dir, "src/shared.js"),
  );
  assert.equal(
    canonicalizePath(join(dir, "linked/shared.js")),
    join(dir, "src/shared.js"),
  );
  assert.equal(
    canonicalizePath(join(dir, "linked/new/unsaved.js")),
    join(dir, "src/new/unsaved.js"),
  );
  assert.equal(
    canonicalizePath(join(dir, "common/shared.js")),
    join(dir, "common/shared.js"),
  );
  if (existsSync(join(dir, "COMMON/SHARED.JS")))
    assert.equal(
      canonicalizePath(join(dir, "COMMON/SHARED.JS")),
      join(dir, "common/shared.js"),
    );
});

test("normalizeSettings reads the VS Code extension's settings shape", () => {
  const base = {
    enable: true,
    run: "onType",
    validate: ["javascript"],
    quiet: false,
    config: undefined,
    codeActionsOnSave: { mode: "all" },
  };
  assert.deepEqual(
    normalizeSettings(
      {
        enable: false,
        run: "onSave",
        quiet: true,
        validate: ["typescript", 3],
        config: " /x/eslint.config.mjs ",
        codeActionsOnSave: { mode: "problems" },
        workspaceFolder: { name: "x", uri: "file:///x" },
      },
      base,
    ),
    {
      enable: false,
      run: "onSave",
      validate: ["typescript"],
      quiet: true,
      config: "/x/eslint.config.mjs",
      codeActionsOnSave: { mode: "problems" },
    },
  );
  assert.deepEqual(
    normalizeSettings({ run: "sometimes", config: null }, base),
    base,
  );
  assert.deepEqual(base.codeActionsOnSave, { mode: "all" });
});

test("a failed write does not stop the frames after it", async () => {
  const written = [];
  const errors = [];
  let calls = 0;
  const writer = createLspWriter({
    write(bytes, callback) {
      calls++;
      if (calls === 1) {
        const error = new Error("write EPIPE");
        error.code = "EPIPE";
        callback(error);
      } else if (calls === 2) throw new Error("synchronous failure");
      else {
        written.push(bytes.toString());
        callback();
      }
    },
    onError: error => errors.push(error.message),
  });
  writer.send({ id: 1 });
  writer.send({ id: 2 });
  await writer.send({ id: 3 });
  await writer.flush();
  assert.deepEqual(errors, ["write EPIPE", "synchronous failure"]);
  assert.equal(written.length, 1);
  assert.match(written[0], /"id":3/u);
});

// ---------------------------------------------------------------------------
// End-to-end stdio tests against the real `lintrs --lsp`
// ---------------------------------------------------------------------------

test("lintrs --lsp handles lifecycle, pre-init errors, unknown methods, and clean exit", async t => {
  const dir = makeTempDir(t);
  const lsp = startLsp(t, dir);

  lsp.notify("initialized", {});
  const preInit = await lsp.request("textDocument/codeAction", {
    textDocument: { uri: pathToFileURL(join(dir, "a.ts")).href },
    range: WHOLE,
    context: { diagnostics: [] },
  });
  assert.equal(preInit.error?.code, LSP_SERVER_NOT_INITIALIZED);

  const result = await lsp.initialize();
  assert.equal(result.serverInfo.name, "lintrs");
  assert.equal(typeof result.serverInfo.version, "string");
  assert.deepEqual(result.capabilities, {
    textDocumentSync: {
      openClose: true,
      change: 2,
      save: { includeText: true },
    },
    codeActionProvider: {
      codeActionKinds: ["quickfix", "source.fixAll", "source.fixAll.lintrs"],
    },
    executeCommandProvider: {
      commands: ["lintrs.applyAllFixes", "lintrs.showDocumentation"],
    },
    workspace: {
      workspaceFolders: { supported: true, changeNotifications: true },
    },
  });

  const unknown = await lsp.request("workspace/doesNotExist", {});
  assert.equal(unknown.error?.code, JSONRPC_METHOD_NOT_FOUND);
  await lsp.stop();
});

test("lintrs --lsp exits with code 1 when exit arrives without shutdown", async t => {
  const lsp = startLsp(t, makeTempDir(t));
  lsp.notify("exit", null);
  const { code } = await lsp.exitPromise;
  assert.equal(code, 1, lsp.stderr());
});

test("lintrs --lsp publishes live diagnostics for unsaved edits, with quick fixes, suggestions and fix-all", async t => {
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
      meta: { type: "suggestion", hasSuggestions: true, schema: [] },
      create(context) {
        // Stray stdout from a plugin must never corrupt LSP framing.
        console.log("NOISY_PLUGIN_STDOUT");
        return {
          Identifier(node) {
            if (node.name === "legacyVar")
              context.report({
                node,
                message: "Avoid legacyVar.",
                suggest: [{ desc: "Rename legacyVar to modernVar", fix: fixer => fixer.replaceText(node, "modernVar") }],
              });
          },
        };
      },
    },
  },
};
export default [
  { ignores: ["ignored.ts"] },
  {
    files: ["**/*.ts"],
    plugins: { custom: customPlugin },
    languageOptions: { parser: ts.parser, ecmaVersion: 2024 },
    rules: { "prefer-const": "error", "no-console": "warn", "custom/suggest-rename": "warn" },
  },
];
`,
  );

  const lsp = startLsp(t, dir);
  await lsp.initialize();
  const openText =
    "let a = '😀';\nlet legacyVar = 2;\nconsole.log(a, legacyVar);\n";
  const uri = lsp.open(filePath, openText);

  const openDiags = await lsp.waitForDiagnostics(uri, d => d.version === 1);
  assert.deepEqual(openDiags.diagnostics.map(d => d.code).sort(), [
    "custom/suggest-rename",
    "custom/suggest-rename",
    "no-console",
    "prefer-const",
    "prefer-const",
  ]);
  for (const diag of openDiags.diagnostics) assert.equal(diag.source, "lintrs");
  const preferConst = openDiags.diagnostics.find(
    d => d.code === "prefer-const",
  );
  assert.equal(preferConst.severity, 1);
  assert.equal(
    preferConst.codeDescription.href,
    "https://eslint.org/docs/latest/rules/prefer-const",
  );
  const consoleDiag = openDiags.diagnostics.find(d => d.code === "no-console");
  assert.equal(consoleDiag.severity, 2);
  assert.equal(consoleDiag.range.start.line, 2);
  assert.match(lsp.stderr(), /NOISY_PLUGIN_STDOUT/u);

  const suggestDiag = openDiags.diagnostics.find(
    d => d.code === "custom/suggest-rename" && d.range.start.line === 1,
  );
  const quick = await lsp.codeActions(uri, suggestDiag.range, ["quickfix"]);
  assert.equal(quick.error, undefined);
  const titles = quick.result.map(a => a.title);
  assert.ok(titles.includes("Fix this prefer-const problem"), titles.join());
  assert.ok(titles.includes("Disable custom/suggest-rename for this line"));
  assert.ok(titles.includes("Fix all auto-fixable problems"));
  const rename = quick.result.find(
    a => a.title === "Rename legacyVar to modernVar",
  );
  assert.equal(
    applyTextEdits(openText, rename.edit.changes[uri]),
    "let a = '😀';\nlet modernVar = 2;\nconsole.log(a, legacyVar);\n",
  );

  const fixAll = await lsp.codeActions(uri, WHOLE, ["source.fixAll.lintrs"]);
  assert.equal(fixAll.error, undefined);
  assert.deepEqual(
    fixAll.result.map(a => a.kind),
    ["source.fixAll.lintrs"],
  );
  let updated = applyTextEdits(openText, fixAll.result[0].edit.changes[uri]);
  assert.equal(
    updated,
    "const a = '😀';\nconst legacyVar = 2;\nconsole.log(a, legacyVar);\n",
  );
  // source.fixAll asks for the same action.
  const sourceFixAll = await lsp.codeActions(uri, WHOLE, ["source.fixAll"]);
  assert.deepEqual(sourceFixAll.result, fixAll.result);

  updated = updated
    .replaceAll("legacyVar", "modernVar")
    .replace("console.log(a, modernVar);\n", "export { a, modernVar };\n");
  lsp.change(uri, 2, updated);
  assert.deepEqual(
    (await lsp.waitForDiagnostics(uri, d => d.version === 2)).diagnostics,
    [],
  );

  // Inline configuration in the unsaved buffer applies.
  lsp.change(
    uri,
    3,
    '/* eslint no-console: "off" */\n// eslint-disable-next-line prefer-const\nlet kept = 1;\nconsole.log(kept);\n',
  );
  assert.deepEqual(
    (await lsp.waitForDiagnostics(uri, d => d.version === 3)).diagnostics,
    [],
  );

  // An ignored file publishes no problems.
  const ignored = lsp.open(
    join(dir, "ignored.ts"),
    "let x = 1;\nconsole.log(x);\n",
  );
  assert.deepEqual(
    (await lsp.waitForDiagnostics(ignored, d => d.version === 1)).diagnostics,
    [],
  );
  assert.equal(readFileSync(filePath, "utf8"), diskText);

  lsp.notify("textDocument/didClose", { textDocument: { uri } });
  assert.deepEqual((await lsp.waitForDiagnostics(uri)).diagnostics, []);
  await lsp.stop();
});

test("lintrs --lsp fix-all runs the fix passes and equals lintrs --fix-dry-run", async t => {
  const dir = makeTempDir(t);
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    pluginConfig({
      "test/shrink": "warn",
      "prefer-const": "error",
      semi: "error",
    }),
  );
  const filePath = join(dir, "multi.js");
  // `shrink` needs three passes; `prefer-const`'s and `semi`'s fixes touch,
  // so ESLint applies them in different passes.
  const text = "let a = 1\nconst xxxx = a\nfoo(xxxx)\n";
  writeFileSync(filePath, text);
  const expected = fixDryRun(dir, filePath);
  assert.equal(expected, "const a = 1;\nconst x = a;\nfoo(x);\n");

  const lsp = startLsp(t, dir);
  await lsp.initialize();
  const uri = lsp.open(filePath, text);
  await lsp.waitForDiagnostics(uri, d => d.version === 1);
  const fixAll = await lsp.codeActions(uri, WHOLE, ["source.fixAll.lintrs"]);
  assert.equal(
    applyTextEdits(text, fixAll.result[0].edit.changes[uri]),
    expected,
  );

  // `codeActionsOnSave.mode: "problems"` applies the current problems' fixes
  // once, as vscode-eslint does.
  lsp.notify("workspace/didChangeConfiguration", {
    settings: { lintrs: { codeActionsOnSave: { mode: "problems" } } },
  });
  await lsp.waitForDiagnostics(uri, d => d.version === 1);
  const problems = await lsp.codeActions(uri, WHOLE, ["source.fixAll.lintrs"]);
  assert.equal(
    applyTextEdits(text, problems.result[0].edit.changes[uri]),
    "const a = 1\nconst xxx = a;\nfoo(xxx);\n",
  );
  assert.equal(readFileSync(filePath, "utf8"), text);
  await lsp.stop();
});

test("lintrs --lsp maps positions past a BOM and keeps it when fixing", async t => {
  const dir = makeTempDir(t);
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    pluginConfig({ "prefer-const": "error", semi: "error" }),
  );
  const filePath = join(dir, "bom.js");
  const text = `${BOM}let a = 1\nexport { a }\n`;
  writeFileSync(filePath, text);
  const lsp = startLsp(t, dir);
  await lsp.initialize();
  const uri = lsp.open(filePath, text);
  const { diagnostics } = await lsp.waitForDiagnostics(uri);
  const preferConst = diagnostics.find(d => d.code === "prefer-const");
  // `a` is at character 5 of the buffer: the BOM is character 0.
  assert.deepEqual(preferConst.range, {
    start: { line: 0, character: 5 },
    end: { line: 0, character: 6 },
  });
  const quick = await lsp.codeActions(uri, preferConst.range, ["quickfix"]);
  const fix = quick.result.find(
    a => a.title === "Fix this prefer-const problem",
  );
  assert.equal(
    applyTextEdits(text, fix.edit.changes[uri]),
    `${BOM}const a = 1\nexport { a }\n`,
  );
  const fixAll = await lsp.codeActions(uri, WHOLE, ["source.fixAll.lintrs"]);
  const fixed = applyTextEdits(text, fixAll.result[0].edit.changes[uri]);
  assert.equal(fixed, `${BOM}const a = 1;\nexport { a };\n`);
  assert.equal(fixed, fixDryRun(dir, filePath));
  await lsp.stop();
});

test("lintrs --lsp survives a lint thread crash and never blocks later messages", async t => {
  const dir = makeTempDir(t);
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    pluginConfig({
      "test/crash": "error",
      "test/slow": "error",
      "no-debugger": "error",
    }),
  );
  const filePath = join(dir, "crash.js");
  const lsp = startLsp(t, dir);
  await lsp.initialize();

  // A plugin calling process.exit ends the lint thread (twice: it is retried).
  const uri = lsp.open(filePath, "// CRASH\ndebugger;\n");
  const shown = await lsp.waitFor(
    message => message.method === "window/showMessage",
    "window/showMessage",
  );
  assert.equal(shown.params.type, 1);
  assert.match(shown.params.message, /exited with code 3/u);
  // The failed lint is recorded: its code actions answer, empty.
  const actions = await lsp.codeActions(uri, WHOLE, ["quickfix"]);
  assert.deepEqual(actions.result, []);

  lsp.change(uri, 2, "debugger;\n");
  const recovered = await lsp.waitForDiagnostics(uri, d => d.version === 2);
  assert.deepEqual(
    recovered.diagnostics.map(d => d.code),
    ["no-debugger"],
  );

  // While a slow lint runs, other requests answer, and a code action waiting
  // on it can be cancelled.
  lsp.change(uri, 3, "// SLOW\ndebugger;\n");
  const started = Date.now();
  const waiting = lsp.codeActions(uri, WHOLE, ["quickfix"]);
  const unknown = await lsp.request("workspace/doesNotExist", {});
  assert.equal(unknown.error?.code, JSONRPC_METHOD_NOT_FOUND);
  lsp.notify("$/cancelRequest", { id: waiting.id });
  const cancelled = await waiting;
  assert.equal(cancelled.error?.code, LSP_REQUEST_CANCELLED);
  assert.ok(Date.now() - started < 3500, "cancelled before the lint finished");
  await lsp.waitForDiagnostics(uri, d => d.version === 3);
  await lsp.stop();
});

test("lintrs --lsp reports a config that fails to load once and keeps the last diagnostics", async t => {
  const dir = makeTempDir(t);
  const configPath = join(dir, "eslint.config.mjs");
  writeFileSync(configPath, pluginConfig({ "no-debugger": "error" }));
  const filePath = join(dir, "a.js");
  const lsp = startLsp(t, dir);
  await lsp.initialize();
  const uri = lsp.open(filePath, "debugger;\n");
  const first = await lsp.waitForDiagnostics(uri, d => d.version === 1);
  assert.equal(first.diagnostics.length, 1);

  writeFileSync(
    configPath,
    'import "./missing-module.mjs";\nexport default [];\n',
  );
  const future = new Date(Date.now() + 5000);
  utimesSync(configPath, future, future);
  lsp.change(uri, 2, "debugger;\ndebugger;\n");
  const shown = await lsp.waitFor(
    message => message.method === "window/showMessage",
    "window/showMessage",
  );
  assert.match(shown.params.message, /missing-module/u);
  lsp.change(uri, 3, "debugger;\n");
  // The same error is not shown again, and nothing replaced the diagnostics.
  const actions = await lsp.codeActions(uri, WHOLE, ["quickfix"]);
  assert.deepEqual(actions.result, []);
  assert.equal(
    lsp.published(uri).length,
    0,
    "no diagnostics published after the config broke",
  );
  assert.match(lsp.stderr(), /missing-module/u);
  await lsp.stop();
});

test("lintrs --lsp publishes nothing for a file no config applies to", async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lintrs-lsp-noconfig-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // No eslint.config.* here or above (outside the repository).
  if (findConfigFile(join(dir, "a.js")) !== undefined) {
    t.skip("a config exists above the temporary directory");
    return;
  }
  const lsp = startLsp(t, dir);
  await lsp.initialize();
  const uri = lsp.open(join(dir, "a.js"), "debugger;\n");
  const actions = await lsp.codeActions(uri, WHOLE, ["quickfix"]);
  assert.deepEqual(actions.result, []);
  assert.equal(lsp.published(uri).length, 0);
  await lsp.stop();
});

test("lintrs --lsp writes frames to stdout without the protocol descriptor", async t => {
  const dir = makeTempDir(t);
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    pluginConfig({ "test/noisy": "error", "no-debugger": "error" }),
  );
  // The host run directly, as on Windows: no LINTRS_LSP_PROTOCOL_FD.
  const env = { LINTRS_BINARY: binary };
  const lsp = startLsp(t, dir, {
    command: [process.execPath, join(hostDir, "cli.mjs")],
    env,
  });
  await lsp.initialize();
  const uri = lsp.open(join(dir, "a.js"), "debugger;\n");
  const published = await lsp.waitForDiagnostics(uri);
  assert.deepEqual(
    published.diagnostics.map(d => d.code),
    ["no-debugger"],
  );
  assert.match(lsp.stderr(), /NOISY_PLUGIN_STDOUT/u);
  await lsp.stop();
});

test("lintrs --lsp uses the nearest config per file, from monorepo packages to a folder below the config root", async t => {
  const dir = makeTempDir(t);
  write(
    join(dir, "eslint.config.mjs"),
    `export default [{ files: ["**/*.js"], rules: { "no-debugger": "warn" } }];\n`,
  );
  // Patterns resolve from the package, as ESLint's lookup has them.
  write(
    join(dir, "packages/a/eslint.config.mjs"),
    `export default [{ files: ["src/**/*.js"], rules: { "no-debugger": "error", "no-console": "error" } }];\n`,
  );
  write(join(dir, "packages/b/src/b.js"), "");
  const lsp = startLsp(t, join(dir, "packages/b/src"));
  await lsp.initialize({
    rootUri: pathToFileURL(join(dir, "packages/b/src")).href,
  });
  const a = lsp.open(
    join(dir, "packages/a/src/a.js"),
    "debugger;\nconsole.log(1);\n",
  );
  const b = lsp.open(
    join(dir, "packages/b/src/b.js"),
    "debugger;\nconsole.log(1);\n",
  );
  const aDiags = await lsp.waitForDiagnostics(a);
  assert.deepEqual(
    aDiags.diagnostics.map(d => [d.code, d.severity]),
    [
      ["no-debugger", 1],
      ["no-console", 1],
    ],
  );
  const bDiags = await lsp.waitForDiagnostics(b);
  assert.deepEqual(
    bDiags.diagnostics.map(d => [d.code, d.severity]),
    [["no-debugger", 2]],
  );
  await lsp.stop();
});

test("lintrs --lsp serves every workspace folder, and an explicit config resolves from each", async t => {
  const dir = makeTempDir(t);
  for (const [name, rule] of [
    ["one", "no-debugger"],
    ["two", "no-console"],
  ]) {
    write(
      join(dir, name, "lint/custom.mjs"),
      `export default [{ files: ["src/**/*.js"], rules: { "${rule}": "error" } }];\n`,
    );
    // Not used: the config setting wins over lookup.
    write(join(dir, name, "eslint.config.mjs"), "export default [];\n");
  }
  const lsp = startLsp(t, dir);
  const folder = name => ({ uri: pathToFileURL(join(dir, name)).href, name });
  await lsp.initialize({
    workspaceFolders: [folder("one")],
    initializationOptions: { config: "lint/custom.mjs" },
  });
  const source = "debugger;\nconsole.log(1);\n";
  const one = lsp.open(join(dir, "one/src/a.js"), source);
  assert.deepEqual(
    (await lsp.waitForDiagnostics(one)).diagnostics.map(d => d.code),
    ["no-debugger"],
  );
  lsp.notify("workspace/didChangeWorkspaceFolders", {
    event: { added: [folder("two")], removed: [] },
  });
  const two = lsp.open(join(dir, "two/src/a.js"), source);
  assert.deepEqual(
    (await lsp.waitForDiagnostics(two)).diagnostics.map(d => d.code),
    ["no-console"],
  );
  await lsp.stop();
});

test("lintrs --lsp disable comments, JSX children and shebangs end to end", async t => {
  const dir = makeTempDir(t);
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    pluginConfig({ "no-console": "error", "no-debugger": "error" }),
  );
  const lsp = startLsp(t, dir);
  await lsp.initialize();

  const jsxPath = join(dir, "view.jsx");
  const jsx =
    "export const View = () => (\n  <div>\n    <span onClick={() => console.log(1)} />\n  </div>\n);\n";
  const jsxUri = lsp.open(jsxPath, jsx);
  const [consoleDiag] = (await lsp.waitForDiagnostics(jsxUri)).diagnostics;
  const actions = await lsp.codeActions(jsxUri, consoleDiag.range, [
    "quickfix",
  ]);
  const disableLine = actions.result.find(
    a => a.title === "Disable no-console for this line",
  );
  const disabled = applyTextEdits(jsx, disableLine.edit.changes[jsxUri]);
  assert.equal(
    disabled,
    jsx.replace(
      "    <span",
      "    {/* eslint-disable-next-line no-console */}\n    <span",
    ),
  );
  lsp.change(jsxUri, 2, disabled);
  assert.deepEqual(
    (await lsp.waitForDiagnostics(jsxUri, d => d.version === 2)).diagnostics,
    [],
  );

  // Children after expression containers take the JSX form; code after a
  // JSX expression (a ternary branch, the next statement) takes `//`.
  const listPath = join(dir, "list.jsx");
  const list =
    "export const List = ({ a, b }) => (\n  <ul>\n    {a}\n    {b.map(x => console.log(x))}\n  </ul>\n);\nexport const pick = c => c ? <i />\n  : console.log(2);\nexport const el = <div />\nconsole.log(3)\n";
  const listUri = lsp.open(listPath, list);
  const listDiags = (await lsp.waitForDiagnostics(listUri)).diagnostics;
  assert.deepEqual(
    listDiags.map(d => d.range.start.line),
    [3, 7, 9],
  );
  const lineDisables = [];
  for (const diagnostic of listDiags) {
    const { result } = await lsp.codeActions(listUri, diagnostic.range, [
      "quickfix",
    ]);
    lineDisables.push(
      ...result.find(a => a.title === "Disable no-console for this line").edit
        .changes[listUri],
    );
  }
  const listDisabled = applyTextEdits(list, lineDisables);
  assert.equal(
    listDisabled,
    "export const List = ({ a, b }) => (\n  <ul>\n    {a}\n    {/* eslint-disable-next-line no-console */}\n    {b.map(x => console.log(x))}\n  </ul>\n);\nexport const pick = c => c ? <i />\n  // eslint-disable-next-line no-console\n  : console.log(2);\nexport const el = <div />\n// eslint-disable-next-line no-console\nconsole.log(3)\n",
  );
  lsp.change(listUri, 2, listDisabled);
  assert.deepEqual(
    (await lsp.waitForDiagnostics(listUri, d => d.version === 2)).diagnostics,
    [],
  );

  // A CRLF document gets CRLF comments.
  const crlfPath = join(dir, "crlf.js");
  const crlf = "if (a) {\r\n  debugger;\r\n}\r\n";
  const crlfUri = lsp.open(crlfPath, crlf);
  const [crlfDiag] = (await lsp.waitForDiagnostics(crlfUri)).diagnostics;
  const crlfActions = (
    await lsp.codeActions(crlfUri, crlfDiag.range, ["quickfix"])
  ).result;
  assert.equal(
    applyTextEdits(
      crlf,
      crlfActions.find(a => a.title === "Disable no-debugger for this line")
        .edit.changes[crlfUri],
    ),
    "if (a) {\r\n  // eslint-disable-next-line no-debugger\r\n  debugger;\r\n}\r\n",
  );
  assert.equal(
    applyTextEdits(
      crlf,
      crlfActions.find(
        a => a.title === "Disable no-debugger for the entire file",
      ).edit.changes[crlfUri],
    ),
    "/* eslint-disable no-debugger */\r\nif (a) {\r\n  debugger;\r\n}\r\n",
  );

  const scriptPath = join(dir, "tool.js");
  const script = "#!/usr/bin/env node\ndebugger;\nconsole.log(1);\n";
  const scriptUri = lsp.open(scriptPath, script);
  const diags = (await lsp.waitForDiagnostics(scriptUri)).diagnostics;
  const debuggerDiag = diags.find(d => d.code === "no-debugger");
  const scriptActions = await lsp.codeActions(scriptUri, debuggerDiag.range, [
    "quickfix",
  ]);
  const disableFile = scriptActions.result.find(
    a => a.title === "Disable no-debugger for the entire file",
  );
  const withFileDisable = applyTextEdits(
    script,
    disableFile.edit.changes[scriptUri],
  );
  assert.equal(
    withFileDisable,
    "#!/usr/bin/env node\n/* eslint-disable no-debugger */\ndebugger;\nconsole.log(1);\n",
  );
  const disableScriptLine = scriptActions.result.find(
    a => a.title === "Disable no-debugger for this line",
  );
  assert.equal(
    applyTextEdits(script, disableScriptLine.edit.changes[scriptUri]),
    "#!/usr/bin/env node\n// eslint-disable-next-line no-debugger\ndebugger;\nconsole.log(1);\n",
  );
  lsp.change(scriptUri, 2, withFileDisable);
  assert.deepEqual(
    (
      await lsp.waitForDiagnostics(scriptUri, d => d.version === 2)
    ).diagnostics.map(d => d.code),
    ["no-console"],
  );
  await lsp.stop();
});

test("lintrs --lsp links rule docs and opens them through window/showDocument", async t => {
  const dir = makeTempDir(t);
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    pluginConfig({ "test/shrink": "error", "no-debugger": "error" }),
  );
  const opened = [];
  const lsp = startLsp(t, dir, {
    onRequest: {
      "window/showDocument": params => {
        opened.push(params);
        return { success: true };
      },
    },
  });
  await lsp.initialize({
    capabilities: { window: { showDocument: { support: true } } },
  });
  const uri = lsp.open(join(dir, "a.js"), "const xx = 1;\nexport { xx };\n");
  const { diagnostics } = await lsp.waitForDiagnostics(uri);
  assert.equal(
    diagnostics[0].codeDescription.href,
    "https://example.com/rules/shrink",
  );
  const actions = await lsp.codeActions(uri, diagnostics[0].range, [
    "quickfix",
  ]);
  const docs = actions.result.find(
    a => a.title === "Show documentation for test/shrink",
  );
  assert.deepEqual(docs.command.arguments, [
    "https://example.com/rules/shrink",
  ]);
  const executed = await lsp.request("workspace/executeCommand", docs.command);
  assert.equal(executed.error, undefined);
  assert.deepEqual(opened, [
    { uri: "https://example.com/rules/shrink", external: true },
  ]);
  await lsp.stop();
});

test("lintrs --lsp applies all fixes through workspace/applyEdit", async t => {
  const dir = makeTempDir(t);
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    pluginConfig({ "test/shrink": "error", "prefer-const": "error" }),
  );
  const applied = [];
  const lsp = startLsp(t, dir, {
    onRequest: {
      "workspace/applyEdit": params => {
        applied.push(params);
        return { applied: true };
      },
    },
  });
  await lsp.initialize({
    capabilities: { workspace: { workspaceEdit: { documentChanges: true } } },
  });
  const text = "let xxx = 1;\nfoo(xxx);\n";
  const uri = lsp.open(join(dir, "a.js"), text, { version: 7 });
  await lsp.waitForDiagnostics(uri);
  const response = await lsp.request("workspace/executeCommand", {
    command: "lintrs.applyAllFixes",
    arguments: [{ uri, version: 7 }],
  });
  assert.deepEqual(response.result, { applied: true });
  assert.equal(applied.length, 1);
  const [change] = applied[0].edit.documentChanges;
  assert.deepEqual(change.textDocument, { uri, version: 7 });
  assert.equal(applyTextEdits(text, change.edits), "const x = 1;\nfoo(x);\n");
  const unknown = await lsp.request("workspace/executeCommand", {
    command: "lintrs.nope",
  });
  assert.equal(unknown.error?.code, -32602);
  await lsp.stop();
});

test("lintrs --lsp tags unused disable directives and offers to remove them", async t => {
  const dir = makeTempDir(t);
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    pluginConfig({ "no-debugger": "error" }),
  );
  const lsp = startLsp(t, dir);
  await lsp.initialize();
  const text = "// eslint-disable-next-line no-debugger\nexport const a = 1;\n";
  const uri = lsp.open(join(dir, "a.js"), text);
  const { diagnostics } = await lsp.waitForDiagnostics(uri);
  assert.equal(diagnostics.length, 1);
  assert.deepEqual(diagnostics[0].tags, [1]);
  assert.equal(diagnostics[0].code, undefined);
  const actions = await lsp.codeActions(uri, diagnostics[0].range, [
    "quickfix",
  ]);
  const remove = actions.result.find(
    a => a.title === "Remove unused eslint-disable directive",
  );
  assert.equal(remove.isPreferred, true);
  assert.equal(
    applyTextEdits(text, remove.edit.changes[uri]),
    // ESLint's fix leaves a space where the comment was.
    " \nexport const a = 1;\n",
  );
  // A directive being typed reports its problem; linting goes on.
  lsp.change(
    uri,
    2,
    '/* eslint no-nope: "error", no-debugger: [error */\ndebugger;\n',
  );
  const typing = await lsp.waitForDiagnostics(uri, d => d.version === 2);
  assert.deepEqual(
    typing.diagnostics.map(d => [d.code, d.message.split(":")[0]]),
    [
      [undefined, 'Failed to parse JSON from \'"no-nope"'],
      ["no-debugger", "Unexpected 'debugger' statement."],
    ],
  );
  lsp.change(uri, 3, '/* eslint no-nope: "error" */\ndebugger;\n');
  const unknown = await lsp.waitForDiagnostics(uri, d => d.version === 3);
  assert.deepEqual(
    unknown.diagnostics.map(d => [d.code, d.message]),
    [
      ["no-nope", "Definition for rule 'no-nope' was not found."],
      ["no-debugger", "Unexpected 'debugger' statement."],
    ],
  );
  await lsp.stop();
});

test("lintrs --lsp honors the run, quiet, validate and enable settings", async t => {
  const dir = makeTempDir(t);
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    pluginConfig({ "no-debugger": "error", "no-console": "warn" }),
  );
  let settings = { run: "onSave", quiet: false, validate: ["javascript"] };
  const lsp = startLsp(t, dir, {
    onRequest: {
      "workspace/configuration": params => params.items.map(() => settings),
    },
  });
  await lsp.initialize({
    capabilities: { workspace: { configuration: true } },
  });
  await lsp.waitFor(
    message => message.method === "workspace/configuration",
    "workspace/configuration",
  );
  const source = "debugger;\nconsole.log(1);\n";

  // validate: a language not listed is not linted.
  const skipped = lsp.open(join(dir, "skip.jsx"), source, {
    languageId: "javascriptreact",
  });
  const uri = lsp.open(join(dir, "a.js"), source);
  const opened = await lsp.waitForDiagnostics(uri, d => d.version === 1);
  assert.deepEqual(
    opened.diagnostics.map(d => d.code),
    ["no-debugger", "no-console"],
  );

  // run: onSave lints on save, not on change.
  lsp.change(uri, 2, "export {};\n");
  const actions = await lsp.codeActions(uri, WHOLE, ["quickfix"]);
  assert.deepEqual(actions.result, []);
  assert.equal(lsp.published(uri).length, 0);
  lsp.notify("textDocument/didSave", {
    textDocument: { uri },
    text: "export {};\n",
  });
  assert.deepEqual(
    (await lsp.waitForDiagnostics(uri, d => d.version === 2)).diagnostics,
    [],
  );

  // quiet, re-read on didChangeConfiguration: warnings are dropped.
  settings = { run: "onType", quiet: true, validate: ["javascript"] };
  lsp.notify("workspace/didChangeConfiguration", { settings: null });
  lsp.change(uri, 3, source);
  assert.deepEqual(
    (await lsp.waitForDiagnostics(uri, d => d.version === 3)).diagnostics.map(
      d => d.code,
    ),
    ["no-debugger"],
  );
  assert.equal(lsp.published(skipped).length, 0);

  // enable: false clears what was published.
  settings = { enable: false };
  lsp.notify("workspace/didChangeConfiguration", { settings: null });
  await lsp.waitForDiagnostics(
    uri,
    d => d.version === 3 && d.diagnostics.length === 0,
  );
  await lsp.stop();
});

test("lintrs --lsp reloads configuration on workspace/didChangeWatchedFiles", async t => {
  const dir = makeTempDir(t);
  const configPath = join(dir, "eslint.config.mjs");
  const filePath = join(dir, "app.js");
  writeFileSync(configPath, pluginConfig({ "no-debugger": "off" }));
  const lsp = startLsp(t, dir);
  await lsp.initialize();
  const uri = lsp.open(filePath, "debugger;\n");
  assert.deepEqual((await lsp.waitForDiagnostics(uri)).diagnostics, []);

  writeFileSync(configPath, pluginConfig({ "no-debugger": "error" }));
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
  await lsp.stop();
});

test("lintrs --lsp fix-all fixes error-level problems with quiet, and problems mode lints on demand when linting on save", async t => {
  const dir = makeTempDir(t);
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    pluginConfig({ "prefer-const": "error", semi: "warn" }),
  );
  let settings = { quiet: true };
  const lsp = startLsp(t, dir, {
    onRequest: {
      "workspace/configuration": params => params.items.map(() => settings),
    },
  });
  await lsp.initialize({
    capabilities: { workspace: { configuration: true } },
  });
  const fixAll = async (uri, text) => {
    const { result } = await lsp.codeActions(uri, WHOLE, [
      "source.fixAll.lintrs",
    ]);
    assert.equal(result.length, 1, JSON.stringify(result));
    return applyTextEdits(text, result[0].edit.changes[uri]);
  };
  const source = "let a = 1\nfoo(a)\n";
  const uri = lsp.open(join(dir, "a.js"), source);
  assert.deepEqual(
    (await lsp.waitForDiagnostics(uri)).diagnostics.map(d => d.code),
    ["prefer-const"],
  );
  // quiet: the error is fixed, not the warning, though no error remains.
  assert.equal(await fixAll(uri, source), "const a = 1\nfoo(a)\n");

  // Linting on save, the save's fixes are asked for before its didSave.
  settings = { run: "onSave", codeActionsOnSave: { mode: "problems" } };
  lsp.notify("workspace/didChangeConfiguration", { settings: null });
  await lsp.waitForDiagnostics(uri, d => d.diagnostics.length === 3);
  const edited = "let b = 2\nfoo(b)\n";
  lsp.change(uri, 2, edited);
  // One pass over its problems' fixes: `semi` on line 1 touches
  // `prefer-const`'s fix and waits for a later pass.
  assert.equal(await fixAll(uri, edited), "const b = 2\nfoo(b);\n");
  await lsp.stop();
});

test("lintrs --lsp resets removed settings to their defaults", async t => {
  const dir = makeTempDir(t);
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    pluginConfig({ "no-debugger": "error", "no-console": "warn" }),
  );
  const source = "debugger;\nconsole.log(1);\n";
  const codes = d => d.diagnostics.map(diagnostic => diagnostic.code);

  // Pulled through workspace/configuration.
  let settings = { quiet: true };
  const pulled = startLsp(t, dir, {
    onRequest: {
      "workspace/configuration": params => params.items.map(() => settings),
    },
  });
  await pulled.initialize({
    capabilities: { workspace: { configuration: true } },
  });
  const uri = pulled.open(join(dir, "a.js"), source);
  assert.deepEqual(codes(await pulled.waitForDiagnostics(uri)), [
    "no-debugger",
  ]);
  settings = {};
  pulled.notify("workspace/didChangeConfiguration", { settings: null });
  assert.deepEqual(
    codes(await pulled.waitForDiagnostics(uri, d => d.diagnostics.length > 1)),
    ["no-debugger", "no-console"],
  );
  await pulled.stop();

  // Pushed with didChangeConfiguration.
  const pushed = startLsp(t, dir);
  await pushed.initialize();
  pushed.notify("workspace/didChangeConfiguration", {
    settings: { lintrs: { quiet: true } },
  });
  const pushedUri = pushed.open(join(dir, "a.js"), source);
  assert.deepEqual(
    codes(
      await pushed.waitForDiagnostics(
        pushedUri,
        d => d.diagnostics.length === 1,
      ),
    ),
    ["no-debugger"],
  );
  pushed.notify("workspace/didChangeConfiguration", {
    settings: { lintrs: {} },
  });
  assert.deepEqual(
    codes(
      await pushed.waitForDiagnostics(pushedUri, d => d.diagnostics.length > 1),
    ),
    ["no-debugger", "no-console"],
  );
  await pushed.stop();
});

test("lintrs --lsp publishes a save's problems when the text changes during its lint", async t => {
  const dir = makeTempDir(t);
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    pluginConfig({ "no-debugger": "error", "test/slow": "error" }),
  );
  const lsp = startLsp(t, dir, {
    onRequest: {
      "workspace/configuration": params =>
        params.items.map(() => ({ run: "onSave" })),
    },
  });
  await lsp.initialize({
    capabilities: { workspace: { configuration: true } },
  });
  const uri = lsp.open(join(dir, "a.js"), "export {};\n");
  assert.deepEqual((await lsp.waitForDiagnostics(uri)).diagnostics, []);
  const saved = "debugger;\n// SLOW\n";
  lsp.change(uri, 2, saved);
  lsp.notify("textDocument/didSave", { textDocument: { uri }, text: saved });
  // Typing while the save's lint (four seconds of `test/slow`) runs.
  await new Promise(resolveDelay => setTimeout(resolveDelay, 1000));
  lsp.change(uri, 3, "debugger;\n// SLOW\nfoo();\n");
  const published = await lsp.waitForDiagnostics(uri, d => d.version === 2);
  assert.deepEqual(
    published.diagnostics.map(d => d.code),
    ["no-debugger"],
  );
  await lsp.stop();
});

test("lintrs --lsp lints a symlinked file where it is opened", async t => {
  const dir = makeTempDir(t);
  write(join(dir, "common/shared.js"), "export {};\n");
  write(
    join(dir, "app/eslint.config.mjs"),
    pluginConfig({ "no-debugger": "error" }),
  );
  mkdirSync(join(dir, "app/src"));
  const link = join(dir, "app/src/shared.js");
  symlinkSync("../../common/shared.js", link);
  const lsp = startLsp(t, join(dir, "app"));
  await lsp.initialize();
  const uri = lsp.open(link, "debugger;\n");
  const published = await lsp.waitForDiagnostics(uri);
  assert.deepEqual(
    published.diagnostics.map(d => d.code),
    ["no-debugger"],
  );
  await lsp.stop();
});

test("lintrs --lsp registers file watchers and reloads only the config root a change affects", async t => {
  const dir = makeTempDir(t);
  const configA = join(dir, "a/eslint.config.mjs");
  write(configA, pluginConfig({ "no-debugger": "off" }));
  write(
    join(dir, "b/eslint.config.mjs"),
    pluginConfig({ "no-debugger": "off" }),
  );
  const lsp = startLsp(t, dir);
  await lsp.initialize({
    capabilities: {
      workspace: { didChangeWatchedFiles: { dynamicRegistration: true } },
    },
  });
  const registration = await lsp.waitFor(
    message => message.method === "client/registerCapability",
    "client/registerCapability",
  );
  assert.deepEqual(registration.params.registrations, [
    {
      id: "lintrs-watched-files",
      method: "workspace/didChangeWatchedFiles",
      registerOptions: { watchers: WATCHED_FILES },
    },
  ]);
  assert.deepEqual(
    WATCHED_FILES.map(watcher => watcher.globPattern),
    [
      "**/{eslint.config.js,eslint.config.mjs,eslint.config.cjs,eslint.config.ts,eslint.config.mts,eslint.config.cts}",
      "**/package.json",
      "**/tsconfig*.json",
    ],
  );
  const uriA = lsp.open(join(dir, "a/x.js"), "debugger;\n");
  const uriB = lsp.open(join(dir, "b/x.js"), "debugger;\n");
  assert.deepEqual((await lsp.waitForDiagnostics(uriA)).diagnostics, []);
  assert.deepEqual((await lsp.waitForDiagnostics(uriB)).diagnostics, []);

  writeFileSync(configA, pluginConfig({ "no-debugger": "error" }));
  const future = new Date(Date.now() + 5000);
  utimesSync(configA, future, future);
  lsp.notify("workspace/didChangeWatchedFiles", {
    changes: [{ uri: pathToFileURL(configA).href, type: 2 }],
  });
  const reloaded = await lsp.waitForDiagnostics(
    uriA,
    d => d.diagnostics.length === 1,
  );
  assert.equal(reloaded.diagnostics[0].code, "no-debugger");
  // b's lint, were one scheduled, finishes before its code actions.
  await lsp.codeActions(uriB, WHOLE, ["quickfix"]);
  assert.equal(lsp.published(uriB).length, 0);

  // A config created under a folder applies to its open documents.
  const nested = join(dir, "b/sub/eslint.config.mjs");
  const uriNested = lsp.open(join(dir, "b/sub/y.js"), "debugger;\n");
  assert.deepEqual((await lsp.waitForDiagnostics(uriNested)).diagnostics, []);
  write(nested, pluginConfig({ "no-debugger": "warn" }));
  lsp.notify("workspace/didChangeWatchedFiles", {
    changes: [{ uri: pathToFileURL(nested).href, type: 1 }],
  });
  assert.equal(
    (await lsp.waitForDiagnostics(uriNested, d => d.diagnostics.length === 1))
      .diagnostics[0].severity,
    2,
  );
  await lsp.stop();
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
  languageOptions: { parser: ts.parser, ecmaVersion: 2024, parserOptions: { projectService: true } },
  rules: {
    "@typescript-eslint/no-floating-promises": "error",
    "demo/rename-value": ["error", { match: "oldName", replacement: "newName" }],
  },
}];
`,
    );

    const lsp = startLsp(t, dir, {
      command: [nativeBin],
      env: {
        LINTRS_TYPED_NATIVE: "1",
        LINTRS_IN_PROCESS_BINDING: nativeBinding,
      },
    });
    await lsp.initialize();
    const uri = lsp.open(filePath, diskText);
    assert.deepEqual(
      (await lsp.waitForDiagnostics(uri, d => d.version === 1)).diagnostics,
      [],
    );

    const edited =
      "export const oldName = 1;\nasync function task() { return 1; }\ntask();\n";
    lsp.change(uri, 2, edited);
    const dirty = await lsp.waitForDiagnostics(uri, d => d.version === 2);
    assert.deepEqual(dirty.diagnostics.map(d => d.code).sort(), [
      "@typescript-eslint/no-floating-promises",
      "demo/rename-value",
    ]);
    const nativeDiag = dirty.diagnostics.find(
      d => d.code === "demo/rename-value",
    );
    const actions = await lsp.codeActions(uri, nativeDiag.range, ["quickfix"]);
    const fix = actions.result.find(
      a => a.title === "Fix this demo/rename-value problem",
    );
    assert.ok(
      applyTextEdits(edited, fix.edit.changes[uri]).startsWith(
        "export const newName = 1;\n",
      ),
    );
    assert.equal(readFileSync(filePath, "utf8"), diskText);
    await lsp.stop();
  },
);

test(
  "lintrs --lsp keys buffers by the engine's path through symlinks and case differences",
  { skip: !haveNative && "native build missing" },
  async t => {
    const dir = makeTempDir(t);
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
    writeFileSync(
      join(dir, "eslint.config.mjs"),
      `import ts from "typescript-eslint";
export default [{
  files: ["**/*.ts"],
  plugins: { "@typescript-eslint": ts.plugin },
  languageOptions: { parser: ts.parser, parserOptions: { projectService: true } },
  rules: { "@typescript-eslint/no-floating-promises": "error" },
}];
`,
    );
    const diskText = "export const clean = 1;\n";
    writeFileSync(join(dir, "a.ts"), diskText);
    writeFileSync(join(dir, "b.ts"), diskText);
    // The workspace and documents are reached through a symlink, as
    // /tmp is on macOS.
    const link = join(hostDir, `${dir.split("/").pop()}-link`);
    symlinkSync(dir, link);
    t.after(() => rmSync(link, { force: true }));
    const lsp = startLsp(t, link, {
      command: [nativeBin],
      env: {
        LINTRS_TYPED_NATIVE: "1",
        LINTRS_IN_PROCESS_BINDING: nativeBinding,
      },
    });
    await lsp.initialize({ rootUri: pathToFileURL(link).href });
    const buffer = "async function task() { return 1; }\ntask();\nexport {};\n";
    const viaLink = lsp.open(join(link, "a.ts"), buffer);
    assert.deepEqual(
      (await lsp.waitForDiagnostics(viaLink)).diagnostics.map(d => d.code),
      ["@typescript-eslint/no-floating-promises"],
    );
    const upper = join(dir, "B.TS");
    if (existsSync(upper)) {
      // A case-insensitive file system: another case is the same file.
      const viaCase = lsp.open(upper, buffer);
      assert.deepEqual(
        (await lsp.waitForDiagnostics(viaCase)).diagnostics.map(d => d.code),
        ["@typescript-eslint/no-floating-promises"],
      );
    }
    assert.equal(readFileSync(join(dir, "a.ts"), "utf8"), diskText);
    await lsp.stop();
  },
);
