// Starts the real `lintrs --lsp` with the extension's launch logic (resolve
// node_modules/.bin/lintrs, build the command line, cwd = workspace folder)
// and drives it over stdio like the language client does. Uses LINTRS_BIN, or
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

import { resolveExecutable } from "../src/resolve.ts";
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

function connect(child: ReturnType<typeof spawn>) {
  let buffer = Buffer.alloc(0);
  const waiters: Array<{
    match: (message: Message) => boolean;
    resolve: (message: Message) => void;
  }> = [];
  const seen: Message[] = [];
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
      const message = JSON.parse(
        buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString(),
      );
      buffer = buffer.subarray(headerEnd + 4 + length);
      seen.push(message);
      const index = waiters.findIndex(waiter => waiter.match(message));
      if (index !== -1) waiters.splice(index, 1)[0].resolve(message);
    }
  });
  let nextId = 1;
  const send = (message: object) => {
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    child.stdin!.write(
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  };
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

test(
  "the extension's launch logic starts lintrs --lsp and it lints",
  { skip, timeout: 120_000 },
  async () => {
    const folder = realpathSync(
      mkdtempSync(join(tmpdir(), "lintrs-vscode-e2e-")),
    );
    let child: ReturnType<typeof spawn> | undefined;
    try {
      mkdirSync(join(folder, "node_modules/.bin"), { recursive: true });
      symlinkSync(lintrs, join(folder, "node_modules/.bin/lintrs"));
      symlinkSync(eslint, join(folder, "node_modules/eslint"));
      writeFileSync(
        join(folder, "eslint.config.mjs"),
        'export default [{ rules: { "no-var": "error" } }];\n',
      );
      const file = join(folder, "index.js");
      const text = "var answer = 42;\nconsole.log(answer);\n";
      writeFileSync(file, text);

      const settings = normalizeSettings(() => undefined);
      const resolved = resolveExecutable({ folder, setting: settings.path });
      assert.ok(resolved.found);
      assert.equal(resolved.source, "local");
      const launch = buildLaunch(resolved.command, settings, folder);
      assert.ok(launch.ok);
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
      const server = connect(spawned);

      const folderUri = pathToFileURL(folder).href;
      const initialize = await server.request("initialize", {
        processId: process.pid,
        rootUri: folderUri,
        rootPath: folder,
        workspaceFolders: [{ uri: folderUri, name: "e2e" }],
        capabilities: { workspace: { configuration: true } },
        initializationOptions: serverSettings(settings, {
          name: "e2e",
          uri: folderUri,
          fsPath: folder,
        }),
      });
      assert.equal(initialize.error, undefined, stderr);
      assert.equal(initialize.result.serverInfo.name, "lintrs");
      assert.ok(
        initialize.result.capabilities.codeActionProvider.codeActionKinds.includes(
          "source.fixAll.lintrs",
        ),
      );
      server.notify("initialized", {});

      const uri = pathToFileURL(file).href;
      server.notify("textDocument/didOpen", {
        textDocument: { uri, languageId: "javascript", version: 1, text },
      });
      const published = await server.waitFor(
        message =>
          message.method === "textDocument/publishDiagnostics" &&
          message.params.uri === uri,
      );
      assert.deepEqual(
        published.params.diagnostics.map((diagnostic: any) => diagnostic.code),
        ["no-var"],
        stderr,
      );

      const actions = await server.request("textDocument/codeAction", {
        textDocument: { uri },
        range: {
          start: { line: 0, character: 0 },
          end: { line: 2, character: 0 },
        },
        context: { diagnostics: [], only: ["source.fixAll.lintrs"] },
      });
      assert.equal(actions.result.length, 1);
      assert.equal(actions.result[0].kind, "source.fixAll.lintrs");
      assert.equal(actions.result[0].edit.changes[uri][0].newText, "let");

      // A settings push re-lints open documents.
      server.notify("workspace/didChangeConfiguration", {
        settings: serverSettings(settings, {
          name: "e2e",
          uri: folderUri,
          fsPath: folder,
        }),
      });
      await server.waitFor(
        message =>
          message.method === "textDocument/publishDiagnostics" &&
          message.params.uri === uri,
      );

      const shutdown = await server.request("shutdown", {});
      assert.equal(shutdown.error, undefined);
      server.notify("exit", {});
      assert.equal(await exited, 0, stderr);
    } finally {
      if (child?.exitCode === null) child.kill();
      rmSync(folder, { recursive: true, force: true });
    }
  },
);
