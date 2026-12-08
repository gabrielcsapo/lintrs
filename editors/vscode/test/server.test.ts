// Starts the real `lintrs --lsp` with the extension's launch logic (resolve
// node_modules/.bin/lintrs across the workspace folders, build the command
// line, cwd = first folder) and drives it over stdio like the language client
// does: one server for a two-folder workspace. Uses LINTRS_BIN, or
// the repository's `node scripts/build-native.mjs` output; skipped if neither
// exists.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { resolveForWorkspace } from "../src/resolve.ts";
import { buildLaunch } from "../src/server.ts";
import { normalizeSettings, serverSettings } from "../src/settings.ts";

const lintrs =
  process.env.LINTRS_BIN ??
  resolve(import.meta.dirname, "../../../target/lintrs-native/bin/lintrs");
// lintrs loads eslint from the linted project, like ESLint's own CLI.
const eslint =
  process.env.LINTRS_ESLINT_DIR ??
  resolve(import.meta.dirname, "../../../node_modules/eslint");
const skip =
  (!existsSync(lintrs) &&
    `no lintrs at ${lintrs}; set LINTRS_BIN or run node scripts/build-native.mjs`) ||
  (!existsSync(eslint) &&
    `no eslint at ${eslint}; set LINTRS_ESLINT_DIR or install the repository's dependencies`);

type Message = {
  id?: number;
  method?: string;
  params?: any;
  result?: any;
  error?: any;
};

type Handlers = Record<string, (params: any) => unknown>;

/** A minimal LSP client: requests, notifications, and server requests. */
function connect(child: ReturnType<typeof spawn>, handlers: Handlers) {
  let buffer = Buffer.alloc(0);
  const waiters: Array<{
    match: (message: Message) => boolean;
    resolve: (message: Message) => void;
  }> = [];
  const seen: Message[] = [];
  const send = (message: object) => {
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    child.stdin!.write(
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  };
  child.stdout!.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const length = Number(
        /Content-Length: (\d+)/i.exec(
          buffer.subarray(0, headerEnd).toString(),
        )![1],
      );
      if (buffer.length < headerEnd + 4 + length) return;
      const message: Message = JSON.parse(
        buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString(),
      );
      buffer = buffer.subarray(headerEnd + 4 + length);
      if (message.id !== undefined && message.method !== undefined) {
        // A request from the server.
        const handler = handlers[message.method];
        send({
          id: message.id,
          result: handler ? handler(message.params) : null,
        });
      }
      seen.push(message);
      const index = waiters.findIndex(waiter => waiter.match(message));
      if (index !== -1) waiters.splice(index, 1)[0].resolve(message);
    }
  });
  let nextId = 1;
  const waitFor = (match: (message: Message) => boolean) =>
    new Promise<Message>(resolveMessage => {
      const earlier = seen.find(match);
      if (earlier !== undefined) {
        seen.splice(seen.indexOf(earlier), 1);
        resolveMessage(earlier);
      } else waiters.push({ match, resolve: resolveMessage });
    });
  return {
    notify: (method: string, params: object) => send({ method, params }),
    request: (method: string, params: object) => {
      const id = nextId++;
      send({ id, method, params });
      return waitFor(
        message => message.id === id && message.method === undefined,
      );
    },
    waitFor,
  };
}

/** Applies LSP text edits (single-line ranges are enough here). */
function applyEdits(text: string, edits: any[]): string {
  const lines = text.split("\n");
  const offset = (position: { line: number; character: number }) =>
    lines
      .slice(0, position.line)
      .reduce((sum, line) => sum + line.length + 1, 0) + position.character;
  return [...edits]
    .sort((a, b) => offset(b.range.start) - offset(a.range.start))
    .reduce(
      (result, edit) =>
        result.slice(0, offset(edit.range.start)) +
        edit.newText +
        result.slice(offset(edit.range.end)),
      text,
    );
}

function project(root: string, name: string, config: string): string {
  const folder = join(root, name);
  mkdirSync(join(folder, "node_modules/.bin"), { recursive: true });
  symlinkSync(lintrs, join(folder, "node_modules/.bin/lintrs"));
  symlinkSync(eslint, join(folder, "node_modules/eslint"));
  writeFileSync(join(folder, "eslint.config.mjs"), config);
  return folder;
}

test(
  "one server from the extension's launch logic lints a two-folder workspace",
  { skip, timeout: 120_000 },
  async () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "lintrs-vscode-e2e-")),
    );
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const first = project(
        root,
        "first",
        'export default [{ rules: { "no-var": "error" } }];\n',
      );
      const second = project(
        root,
        "second",
        'export default [{ rules: { "prefer-const": "error" } }];\n',
      );
      const firstFile = join(first, "index.js");
      const firstText = "var answer = 42;\nconsole.log(answer);\n";
      writeFileSync(firstFile, firstText);
      const secondFile = join(second, "index.js");
      const secondText = "let value = 1;\nconsole.log(value);\n";
      writeFileSync(secondFile, secondText);

      const settings = normalizeSettings(() => undefined);
      const { result, folder, differing } = resolveForWorkspace(
        [first, second],
        [settings.path, settings.path],
      );
      assert.ok(result.found);
      assert.equal(result.source, "local");
      assert.equal(folder, first);
      // The second folder's own shim is reported, not used.
      assert.deepEqual(differing, [
        { folder: second, command: join(second, "node_modules/.bin/lintrs") },
      ]);
      const launch = buildLaunch(result.command, settings, first);
      assert.ok(launch.ok);
      assert.deepEqual(launch.launch.args, ["--lsp"]);
      const { command, args, options } = launch.launch;
      const spawned = spawn(command, args, {
        ...options,
        stdio: ["pipe", "pipe", "pipe"],
      });
      child = spawned;
      let stderr = "";
      spawned.stderr.on("data", chunk => (stderr += chunk));
      const exited = new Promise<number | null>(resolveExit =>
        spawned.on("exit", resolveExit),
      );
      const applied: any[] = [];
      const configurationRequests: any[] = [];
      const server = connect(spawned, {
        "workspace/configuration": params => {
          configurationRequests.push(params);
          return params.items.map(() => serverSettings(settings));
        },
        "workspace/applyEdit": params => {
          applied.push(params);
          return { applied: true };
        },
      });

      const folders = [first, second].map(path => ({
        uri: pathToFileURL(path).href,
        name: path.split("/").at(-1),
      }));
      const initialize = await server.request("initialize", {
        processId: process.pid,
        rootUri: folders[0].uri,
        workspaceFolders: folders,
        capabilities: { workspace: { configuration: true, applyEdit: true } },
        initializationOptions: serverSettings(settings),
      });
      assert.equal(initialize.error, undefined, stderr);
      assert.equal(initialize.result.serverInfo.name, "lintrs");
      const capabilities = initialize.result.capabilities;
      assert.ok(
        capabilities.codeActionProvider.codeActionKinds.includes(
          "source.fixAll.lintrs",
        ),
      );
      assert.ok(
        capabilities.executeCommandProvider.commands.includes(
          "lintrs.applyAllFixes",
        ),
      );
      server.notify("initialized", {});

      const diagnosticsFor = async (file: string, text: string) => {
        const uri = pathToFileURL(file).href;
        server.notify("textDocument/didOpen", {
          textDocument: { uri, languageId: "javascript", version: 1, text },
        });
        const published = await server.waitFor(
          message =>
            message.method === "textDocument/publishDiagnostics" &&
            message.params.uri === uri &&
            message.params.diagnostics.length > 0,
        );
        return {
          uri,
          codes: published.params.diagnostics.map((item: any) => item.code),
        };
      };
      // Each folder's documents use that folder's config.
      const firstDoc = await diagnosticsFor(firstFile, firstText);
      assert.deepEqual(firstDoc.codes, ["no-var"], stderr);
      const secondDoc = await diagnosticsFor(secondFile, secondText);
      assert.deepEqual(secondDoc.codes, ["prefer-const"], stderr);
      assert.ok(configurationRequests.length > 0);

      // A fix-all code action in the second folder.
      const actions = await server.request("textDocument/codeAction", {
        textDocument: { uri: secondDoc.uri },
        range: {
          start: { line: 0, character: 0 },
          end: { line: 2, character: 0 },
        },
        context: { diagnostics: [], only: ["source.fixAll.lintrs"] },
      });
      assert.equal(actions.result.length, 1);
      assert.equal(actions.result[0].kind, "source.fixAll.lintrs");

      // lintrs.applyAllFixes (what the extension's lintrs.fixAll runs) in
      // the second folder: the server applies it with workspace/applyEdit.
      const executed = await server.request("workspace/executeCommand", {
        command: "lintrs.applyAllFixes",
        arguments: [{ uri: secondDoc.uri, version: 1 }],
      });
      assert.equal(executed.error, undefined, stderr);
      assert.equal(applied.length, 1);
      const edits =
        applied[0].edit.changes?.[secondDoc.uri] ??
        applied[0].edit.documentChanges?.[0]?.edits;
      assert.equal(
        applyEdits(secondText, edits),
        "const value = 1;\nconsole.log(value);\n",
      );

      // A settings push re-lints open documents.
      server.notify("workspace/didChangeConfiguration", {
        settings: { lintrs: serverSettings(settings) },
      });
      await server.waitFor(
        message =>
          message.method === "textDocument/publishDiagnostics" &&
          message.params.uri === firstDoc.uri,
      );

      const shutdown = await server.request("shutdown", {});
      assert.equal(shutdown.error, undefined);
      server.notify("exit", {});
      assert.equal(await exited, 0, stderr);
    } finally {
      if (child?.exitCode === null) child.kill();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
