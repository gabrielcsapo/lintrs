// Language Server Protocol (LSP) server for lintrs (`--lsp`).
// Communicates over stdio using JSON-RPC 2.0 `Content-Length` framing and runs
// linting inside a warm lint thread (lint-thread.mjs) with automatic config
// invalidation and in-memory buffer overlays for unsaved editor documents.
import { existsSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { formatErrorDetails, inputSignature } from "./persistent-worker.mjs";

const HEADER_DELIMITER = Buffer.from("\r\n\r\n", "ascii");
const DEFAULT_CONFIG_CANDIDATES = [
  "eslint.config.mjs",
  "eslint.config.js",
  "eslint.config.cjs",
];

// JSON-RPC 2.0 / LSP error codes.
export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INTERNAL_ERROR = -32603;
export const LSP_SERVER_NOT_INITIALIZED = -32002;

// LSP DiagnosticSeverity values.
const DIAGNOSTIC_SEVERITY_ERROR = 1;
const DIAGNOSTIC_SEVERITY_WARNING = 2;

const CODE_ACTION_QUICKFIX = "quickfix";
const CODE_ACTION_FIX_ALL = "source.fixAll";
const CODE_ACTION_FIX_ALL_LINTRS = "source.fixAll.lintrs";

let cachedVersion;
function serverVersion() {
  if (cachedVersion !== undefined) return cachedVersion;
  try {
    const manifest = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    cachedVersion =
      typeof manifest.version === "string" ? manifest.version : "0.0.0";
  } catch {
    cachedVersion = "0.0.0";
  }
  return cachedVersion;
}

/**
 * Encodes a JSON-RPC message into an LSP `Content-Length`-framed Buffer.
 * `Content-Length` is always the UTF-8 byte length of the serialized payload.
 */
export function encodeLspMessage(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
  return Buffer.concat([header, body]);
}

/**
 * Incremental `Buffer`-based parser for JSON-RPC 2.0 messages framed with
 * LSP `Content-Length: <bytes>\r\n\r\n<utf8-json>` headers.
 */
export class LspMessageParser {
  buffer = Buffer.alloc(0);
  contentLength = null;

  push(chunk) {
    const incoming = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === "string"
        ? Buffer.from(chunk, "utf8")
        : Buffer.from(chunk);
    if (incoming.length === 0) return [];
    this.buffer =
      this.buffer.length === 0
        ? incoming
        : Buffer.concat([this.buffer, incoming]);

    const messages = [];
    for (;;) {
      if (this.contentLength === null) {
        const headerEnd = this.buffer.indexOf(HEADER_DELIMITER);
        if (headerEnd === -1) break;
        const headerText = this.buffer.subarray(0, headerEnd).toString("ascii");
        this.buffer = this.buffer.subarray(headerEnd + HEADER_DELIMITER.length);
        let length = null;
        let invalidHeader = false;
        for (const line of headerText.split("\r\n")) {
          if (line.length === 0) continue;
          const colon = line.indexOf(":");
          if (colon === -1) continue;
          const name = line.slice(0, colon).trim().toLowerCase();
          if (name === "content-length") {
            const rawValue = line.slice(colon + 1).trim();
            if (!/^\d+$/u.test(rawValue)) {
              invalidHeader = true;
              break;
            }
            const parsed = Number(rawValue);
            if (!Number.isSafeInteger(parsed)) {
              invalidHeader = true;
              break;
            }
            length = parsed;
          }
        }
        if (invalidHeader || length === null) {
          messages.push({
            ok: false,
            error: new SyntaxError("Missing or invalid Content-Length header"),
          });
          continue;
        }
        this.contentLength = length;
      }

      if (this.buffer.length < this.contentLength) break;
      const bodyBytes = this.buffer.subarray(0, this.contentLength);
      this.buffer = this.buffer.subarray(this.contentLength);
      this.contentLength = null;
      const text = bodyBytes.toString("utf8");
      try {
        messages.push({ ok: true, value: JSON.parse(text) });
      } catch (error) {
        messages.push({ ok: false, error });
      }
    }
    return messages;
  }
}

/**
 * Line index for converting between UTF-16 code-unit offsets (JavaScript
 * string indices, as used by ESLint/lintrs fixes) and 0-based LSP Positions.
 */
export class LineIndex {
  constructor(text) {
    this.text = text;
    const starts = [0];
    const len = text.length;
    for (let i = 0; i < len; i++) {
      const ch = text.charCodeAt(i);
      if (ch === 10) {
        starts.push(i + 1);
      } else if (ch === 13) {
        if (i + 1 < len && text.charCodeAt(i + 1) === 10) i++;
        starts.push(i + 1);
      }
    }
    this.starts = starts;
  }

  /** Converts a UTF-16 code-unit offset into a 0-based LSP `{ line, character }`. */
  positionAt(offset) {
    const clamped = Math.max(0, Math.min(offset, this.text.length));
    const starts = this.starts;
    let lo = 0;
    let hi = starts.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= clamped) lo = mid;
      else hi = mid;
    }
    return { line: lo, character: clamped - starts[lo] };
  }

  /** Converts a 0-based LSP `{ line, character }` into a UTF-16 code-unit offset. */
  offsetAt(position) {
    const starts = this.starts;
    const line = Math.max(0, Math.min(position.line, starts.length - 1));
    const lineStart = starts[line];
    let lineEnd =
      line + 1 < starts.length ? starts[line + 1] : this.text.length;
    if (line + 1 < starts.length) {
      if (lineEnd > lineStart && this.text.charCodeAt(lineEnd - 1) === 10)
        lineEnd--;
      if (lineEnd > lineStart && this.text.charCodeAt(lineEnd - 1) === 13)
        lineEnd--;
    }
    const character = Math.max(0, position.character);
    return Math.min(lineStart + character, lineEnd);
  }
}

export function createLineIndex(text) {
  return new LineIndex(text);
}

export function offsetToPosition(text, offset) {
  return new LineIndex(text).positionAt(offset);
}

export function positionToOffset(text, position) {
  return new LineIndex(text).offsetAt(position);
}

export function applyContentChanges(text, contentChanges) {
  let current = text;
  for (const change of contentChanges) {
    if (change.range === undefined) {
      current = change.text;
    } else {
      const index = new LineIndex(current);
      const start = index.offsetAt(change.range.start);
      const end = index.offsetAt(change.range.end);
      current = current.slice(0, start) + change.text + current.slice(end);
    }
  }
  return current;
}

/**
 * Canonicalizes existing path prefixes so symlinked roots (e.g. macOS
 * `/var` -> `/private/var`) match consistently between `basePath`, `filePath`,
 * `FlatConfigArray`, and `tsrs`, even for unsaved files not yet on disk.
 */
export function canonicalizePath(filePath) {
  const absolute = resolve(filePath);
  const missingSegments = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync(current);
      return missingSegments.length === 0
        ? real
        : join(real, ...missingSegments.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      missingSegments.push(basename(current));
      current = parent;
    }
  }
}

/** Converts a `file://` URI into a canonicalized filesystem path, or `undefined`. */
export function uriToFilePath(uri) {
  if (typeof uri !== "string" || !uri.startsWith("file:")) return undefined;
  try {
    return canonicalizePath(fileURLToPath(uri));
  } catch {
    return undefined;
  }
}

/** Converts an ESLint/lintrs `LintMessage` into an LSP `Diagnostic`. */
export function messageToDiagnostic(message) {
  const startLine = Math.max(0, (message.line || 1) - 1);
  const startChar = Math.max(0, (message.column || 1) - 1);
  let endLine =
    message.endLine !== undefined && message.endLine > 0
      ? Math.max(0, message.endLine - 1)
      : startLine;
  let endChar =
    message.endColumn !== undefined && message.endColumn > 0
      ? Math.max(0, message.endColumn - 1)
      : startChar;
  if (endLine < startLine || (endLine === startLine && endChar < startChar)) {
    endLine = startLine;
    endChar = startChar;
  }
  const diagnostic = {
    range: {
      start: { line: startLine, character: startChar },
      end: { line: endLine, character: endChar },
    },
    severity:
      message.severity === 2
        ? DIAGNOSTIC_SEVERITY_ERROR
        : DIAGNOSTIC_SEVERITY_WARNING,
    source: "lintrs",
    message: message.message,
  };
  if (message.ruleId !== null && message.ruleId !== undefined) {
    diagnostic.code = message.ruleId;
  }
  return diagnostic;
}

function comparePositions(a, b) {
  return a.line - b.line || a.character - b.character;
}

/** Whether two LSP ranges overlap or touch at a boundary. */
export function rangesOverlap(a, b) {
  return (
    comparePositions(a.start, b.end) <= 0 &&
    comparePositions(b.start, a.end) <= 0
  );
}

function matchesCodeActionKind(only, actionKind) {
  if (!Array.isArray(only) || only.length === 0) return true;
  return only.some(
    requested =>
      actionKind === requested || actionKind.startsWith(`${requested}.`),
  );
}

function isValidFix(fix, textLength) {
  if (
    fix === undefined ||
    fix === null ||
    !Array.isArray(fix.range) ||
    fix.range.length !== 2 ||
    typeof fix.text !== "string"
  ) {
    return false;
  }
  const [start, end] = fix.range;
  return (
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    start >= 0 &&
    end >= start &&
    end <= textLength
  );
}

/**
 * Selects non-overlapping auto-fixes across `messages` and converts them to
 * LSP `TextEdit[]` against `text`.
 */
export function computeFixAllEdits(
  messages,
  text,
  lineIndex = new LineIndex(text),
) {
  const fixable = [];
  for (const message of messages) {
    if (!isValidFix(message.fix, text.length)) continue;
    fixable.push(message.fix);
  }
  if (fixable.length === 0) return [];
  fixable.sort((a, b) => a.range[0] - b.range[0] || a.range[1] - b.range[1]);

  const edits = [];
  let lastStart = -1;
  let lastEnd = -1;
  for (const fix of fixable) {
    const [start, end] = fix.range;
    if (start < lastEnd) continue;
    if (start === lastEnd && lastStart === lastEnd && start === end) continue;
    edits.push({
      range: {
        start: lineIndex.positionAt(start),
        end: lineIndex.positionAt(end),
      },
      newText: fix.text,
    });
    lastStart = start;
    lastEnd = end;
  }
  return edits;
}

/** Computes LSP `CodeAction[]` for a document's stored lint messages. */
export function computeCodeActions({
  uri,
  text,
  messages,
  diagnostics,
  range,
  only,
}) {
  const actions = [];
  const wantQuickFix = matchesCodeActionKind(only, CODE_ACTION_QUICKFIX);
  const wantFixAll = matchesCodeActionKind(only, CODE_ACTION_FIX_ALL_LINTRS);
  if (!wantQuickFix && !wantFixAll) return actions;

  const lineIndex = new LineIndex(text);

  if (wantQuickFix) {
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i];
      const diagnostic = diagnostics[i];
      if (diagnostic === undefined || !rangesOverlap(diagnostic.range, range))
        continue;

      if (isValidFix(message.fix, text.length)) {
        const [start, end] = message.fix.range;
        actions.push({
          title: message.ruleId
            ? `Fix this ${message.ruleId} problem`
            : "Fix this lintrs problem",
          kind: CODE_ACTION_QUICKFIX,
          isPreferred: true,
          diagnostics: [diagnostic],
          edit: {
            changes: {
              [uri]: [
                {
                  range: {
                    start: lineIndex.positionAt(start),
                    end: lineIndex.positionAt(end),
                  },
                  newText: message.fix.text,
                },
              ],
            },
          },
        });
      }

      for (const suggestion of message.suggestions ?? []) {
        if (!isValidFix(suggestion?.fix, text.length)) continue;
        const [start, end] = suggestion.fix.range;
        actions.push({
          title: suggestion.desc,
          kind: CODE_ACTION_QUICKFIX,
          diagnostics: [diagnostic],
          edit: {
            changes: {
              [uri]: [
                {
                  range: {
                    start: lineIndex.positionAt(start),
                    end: lineIndex.positionAt(end),
                  },
                  newText: suggestion.fix.text,
                },
              ],
            },
          },
        });
      }
    }
  }

  if (wantFixAll) {
    const edits = computeFixAllEdits(messages, text, lineIndex);
    if (edits.length > 0) {
      actions.push({
        title: "Fix all auto-fixable lintrs problems",
        kind: CODE_ACTION_FIX_ALL_LINTRS,
        edit: {
          changes: {
            [uri]: edits,
          },
        },
      });
    }
  }

  return actions;
}

class LspLintThread {
  constructor(env, writeStderr) {
    this.inputs = new Map();
    this.exited = false;
    this.terminating = false;
    this.pending = undefined;
    this.worker = new Worker(new URL("./lint-thread.mjs", import.meta.url), {
      env,
      stdout: true,
    });
    this.worker.stdout.on("data", chunk => writeStderr(chunk));
    this.worker.on("message", message => {
      for (const [kind, path, signature] of message.inputs ?? [])
        this.inputs.set(`${kind}\0${path}`, [kind, path, signature]);
      const pending = this.pending;
      this.pending = undefined;
      pending?.resolve(message);
    });
    const stop = error => {
      this.exited = true;
      const pending = this.pending;
      this.pending = undefined;
      if (pending !== undefined) pending.reject(error);
      else if (!this.terminating)
        writeStderr(
          `lintrs lsp: lint thread stopped: ${formatErrorDetails(error)}\n`,
        );
    };
    this.worker.on("error", stop);
    this.worker.on("exit", code => {
      if (!this.exited) stop(new Error(`lint thread exited with code ${code}`));
    });
  }

  stale() {
    for (const [kind, path, signature] of this.inputs.values())
      if (inputSignature(kind, path) !== signature) return true;
    return false;
  }

  run(request) {
    this.pending = Promise.withResolvers();
    this.worker.postMessage(request);
    return this.pending.promise;
  }

  async terminate() {
    this.terminating = true;
    if (!this.exited) await this.worker.terminate();
  }
}

function createLspWriter(stdout, fd) {
  let chain = Promise.resolve();
  const writeBytes =
    fd === undefined
      ? bytes =>
          new Promise((resolveWrite, rejectWrite) => {
            stdout.write(bytes, error => {
              if (error) rejectWrite(error);
              else resolveWrite();
            });
          })
      : async bytes => {
          for (let offset = 0; offset < bytes.length;) {
            try {
              offset += writeSync(fd, bytes, offset);
            } catch (error) {
              if (error.code !== "EAGAIN") throw error;
              await new Promise(resolveRetry => setTimeout(resolveRetry, 1));
            }
          }
        };
  return {
    send(message) {
      const bytes = encodeLspMessage(message);
      chain = chain.then(() => writeBytes(bytes));
      return chain;
    },
    flush() {
      return chain;
    },
  };
}

function resolveWorkspaceRoot(params, fallbackCwd) {
  const folderUri = params?.workspaceFolders?.[0]?.uri;
  if (typeof folderUri === "string") {
    const folderPath = uriToFilePath(folderUri);
    if (folderPath !== undefined) return folderPath;
  }
  if (typeof params?.rootUri === "string") {
    const rootPath = uriToFilePath(params.rootUri);
    if (rootPath !== undefined) return rootPath;
  }
  if (typeof params?.rootPath === "string" && params.rootPath.length > 0) {
    return canonicalizePath(params.rootPath);
  }
  return canonicalizePath(fallbackCwd);
}

function resolveConfigPath(explicitConfig, initialCwd, workspaceRoot) {
  if (explicitConfig !== undefined) {
    const fromCwd = resolve(initialCwd, explicitConfig);
    if (existsSync(fromCwd)) return canonicalizePath(fromCwd);
    return canonicalizePath(resolve(workspaceRoot, explicitConfig));
  }
  for (const candidate of DEFAULT_CONFIG_CANDIDATES) {
    const full = join(workspaceRoot, candidate);
    if (existsSync(full)) return canonicalizePath(full);
  }
  return join(workspaceRoot, DEFAULT_CONFIG_CANDIDATES[0]);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Runs the `lintrs` LSP server until an `exit` notification or stdin EOF.
 * Returns the process exit code (`0` after `shutdown` + `exit`, `1` otherwise).
 */
export async function runLspServer({
  config: explicitConfig,
  quiet = false,
  requireNative = false,
  stdin = process.stdin,
  stdout = process.stdout,
} = {}) {
  const initialCwd = process.cwd();
  const protocolFd =
    stdout === process.stdout && process.env.LINTRS_LSP_PROTOCOL_FD
      ? Number(process.env.LINTRS_LSP_PROTOCOL_FD)
      : undefined;
  delete process.env.LINTRS_LSP_PROTOCOL_FD;

  // Keep the native addon loaded on the main thread so retiring the lint
  // thread on config invalidation never dlcloses it under active threads.
  if (process.env.LINTRS_IN_PROCESS_BINDING !== undefined) {
    try {
      createRequire(import.meta.url)(process.env.LINTRS_IN_PROCESS_BINDING);
    } catch {
      // The lint thread reports load errors where needed.
    }
  }

  const writeStderr = process.stderr.write.bind(process.stderr);
  const originalStdoutWrite = process.stdout.write;
  if (stdout === process.stdout) {
    process.stdout.write = (chunk, encoding, callback) =>
      writeStderr(chunk, encoding, callback);
  }

  const writer = createLspWriter(stdout, protocolFd);
  const sendResponse = (id, result) =>
    writer.send({ jsonrpc: "2.0", id, result });
  const sendError = (id, code, message) =>
    writer.send({ jsonrpc: "2.0", id, error: { code, message } });
  const sendNotification = (method, params) =>
    writer.send({ jsonrpc: "2.0", method, params });

  let initialized = false;
  let shuttingDown = false;
  let exited = false;
  let exitCode = 1;
  let workspaceRoot = canonicalizePath(initialCwd);
  let configGeneration = 0;

  /** @type {Map<string, { uri: string, filePath: string, version: number | null, text: string, messages: any[], diagnostics: any[], lintedVersion: number | null, lintedGeneration: number, waiters: Array<() => void> }>} */
  const documents = new Map();
  const pendingUris = new Set();
  let activeLintUri = undefined;
  let draining = false;

  let thread;
  let threadGeneration = -1;
  const retireThread = async () => {
    const retired = thread;
    thread = undefined;
    await retired?.terminate();
  };

  const resolveWaiters = doc => {
    if (doc.waiters.length === 0) return;
    const waiters = doc.waiters.splice(0);
    for (const resolveWaiter of waiters) resolveWaiter();
  };

  const resolveAllWaiters = () => {
    for (const doc of documents.values()) resolveWaiters(doc);
  };

  const waitForDocumentLint = uri => {
    const doc = documents.get(uri);
    if (doc === undefined || shuttingDown || exited) return Promise.resolve();
    const upToDate =
      doc.lintedVersion === doc.version &&
      doc.lintedGeneration === configGeneration &&
      !pendingUris.has(uri) &&
      activeLintUri !== uri;
    if (upToDate) return Promise.resolve();
    return new Promise(resolveWaiter => {
      doc.waiters.push(resolveWaiter);
    });
  };

  const currentTextOverrides = () => {
    const overrides = Object.create(null);
    for (const doc of documents.values()) {
      overrides[doc.filePath] = doc.text;
    }
    return overrides;
  };

  const publishDiagnostics = (uri, diagnostics, version) =>
    sendNotification("textDocument/publishDiagnostics", {
      uri,
      ...(version !== undefined && version !== null ? { version } : {}),
      diagnostics,
    });

  const lintSingleDocument = async (doc, generation) => {
    const configPath = resolveConfigPath(
      explicitConfig,
      initialCwd,
      workspaceRoot,
    );
    if (
      thread !== undefined &&
      (thread.exited || threadGeneration !== generation || thread.stale())
    ) {
      await retireThread();
    }
    if (shuttingDown || exited) return undefined;
    if (thread === undefined) {
      thread = new LspLintThread({ ...process.env }, writeStderr);
      threadGeneration = generation;
    }
    let outcome;
    try {
      outcome = await thread.run({
        kind: "lspLint",
        config: configPath,
        cwd: workspaceRoot,
        paths: [doc.filePath],
        quiet,
        requireNative,
        textOverrides: currentTextOverrides(),
      });
    } catch (error) {
      await retireThread();
      if (!shuttingDown && !exited) {
        writeStderr(`lintrs lsp: ${formatErrorDetails(error)}\n`);
      }
      return undefined;
    }
    if (outcome.stderr) writeStderr(outcome.stderr);
    if (outcome.retire) await retireThread();
    if (outcome.exitCode !== 0) {
      return [];
    }
    const matched = (outcome.results ?? []).find(
      item => item.filePath === doc.filePath,
    );
    return matched?.messages ?? [];
  };

  const drainLintQueue = async () => {
    if (draining) return;
    draining = true;
    try {
      while (!shuttingDown && !exited && pendingUris.size > 0) {
        const uri = pendingUris.values().next().value;
        pendingUris.delete(uri);
        const doc = documents.get(uri);
        if (doc === undefined) continue;

        const targetVersion = doc.version;
        const targetGeneration = configGeneration;
        activeLintUri = uri;
        let messages;
        try {
          messages = await lintSingleDocument(doc, targetGeneration);
        } finally {
          activeLintUri = undefined;
        }
        if (shuttingDown || exited) break;

        const latest = documents.get(uri);
        if (latest === undefined) continue;
        // Discard stale results if the buffer or config changed mid-lint.
        if (
          latest.version !== targetVersion ||
          configGeneration !== targetGeneration
        ) {
          pendingUris.add(uri);
          continue;
        }

        if (messages !== undefined) {
          latest.messages = messages;
          latest.diagnostics = messages.map(messageToDiagnostic);
          latest.lintedVersion = targetVersion;
          latest.lintedGeneration = targetGeneration;
          await publishDiagnostics(uri, latest.diagnostics, targetVersion);
        }
        resolveWaiters(latest);
      }
    } finally {
      draining = false;
      if (shuttingDown || exited) resolveAllWaiters();
    }
  };

  const scheduleLint = uri => {
    if (shuttingDown || exited) return;
    if (!documents.has(uri)) return;
    pendingUris.add(uri);
    void drainLintQueue();
  };

  const invalidateConfigAndRelint = () => {
    configGeneration++;
    for (const uri of documents.keys()) {
      pendingUris.add(uri);
    }
    void drainLintQueue();
  };

  const done = Promise.withResolvers();
  const finish = code => {
    if (exited) return;
    exited = true;
    exitCode = code;
    pendingUris.clear();
    resolveAllWaiters();
    done.resolve();
  };

  const handleMessage = async message => {
    if (!isObject(message) || typeof message.method !== "string") {
      if (isObject(message) && Object.hasOwn(message, "id")) {
        await sendError(message.id, JSONRPC_INVALID_REQUEST, "Invalid Request");
      }
      return;
    }

    const isRequest = Object.hasOwn(message, "id") && message.id !== undefined;
    const { id, method, params } = message;

    if (method === "exit") {
      finish(shuttingDown ? 0 : 1);
      return;
    }

    if (!initialized) {
      if (method === "initialize") {
        workspaceRoot = resolveWorkspaceRoot(params, initialCwd);
        try {
          process.chdir(workspaceRoot);
        } catch {
          // Keep current working directory if workspaceRoot is not on disk yet.
        }
        initialized = true;
        if (isRequest) {
          await sendResponse(id, {
            serverInfo: {
              name: "lintrs",
              version: serverVersion(),
            },
            capabilities: {
              textDocumentSync: {
                openClose: true,
                change: 1,
                save: { includeText: true },
              },
              codeActionProvider: {
                codeActionKinds: [
                  CODE_ACTION_QUICKFIX,
                  CODE_ACTION_FIX_ALL,
                  CODE_ACTION_FIX_ALL_LINTRS,
                ],
              },
            },
          });
        }
        return;
      }
      if (isRequest) {
        await sendError(
          id,
          LSP_SERVER_NOT_INITIALIZED,
          "Server not initialized",
        );
      }
      return;
    }

    if (shuttingDown) {
      if (isRequest) {
        await sendError(id, JSONRPC_INVALID_REQUEST, "Server is shutting down");
      }
      return;
    }

    switch (method) {
      case "initialized":
        return;

      case "shutdown":
        shuttingDown = true;
        pendingUris.clear();
        resolveAllWaiters();
        await retireThread();
        if (isRequest) await sendResponse(id, null);
        return;

      case "textDocument/didOpen": {
        const textDocument = params?.textDocument;
        const uri = textDocument?.uri;
        const filePath = uriToFilePath(uri);
        if (filePath === undefined || typeof textDocument?.text !== "string")
          return;
        const existing = documents.get(uri);
        if (existing !== undefined) resolveWaiters(existing);
        documents.set(uri, {
          uri,
          filePath,
          version: textDocument.version ?? null,
          text: textDocument.text,
          messages: [],
          diagnostics: [],
          lintedVersion: null,
          lintedGeneration: -1,
          waiters: [],
        });
        scheduleLint(uri);
        return;
      }

      case "textDocument/didChange": {
        const uri = params?.textDocument?.uri;
        const doc = documents.get(uri);
        if (doc === undefined) return;
        if (params.textDocument.version !== undefined)
          doc.version = params.textDocument.version;
        if (Array.isArray(params?.contentChanges)) {
          doc.text = applyContentChanges(doc.text, params.contentChanges);
        }
        scheduleLint(uri);
        return;
      }

      case "textDocument/didSave": {
        const uri = params?.textDocument?.uri;
        const doc = documents.get(uri);
        if (doc === undefined) return;
        if (typeof params?.text === "string") doc.text = params.text;
        scheduleLint(uri);
        return;
      }

      case "textDocument/didClose": {
        const uri = params?.textDocument?.uri;
        if (typeof uri !== "string") return;
        const doc = documents.get(uri);
        documents.delete(uri);
        pendingUris.delete(uri);
        if (doc !== undefined) resolveWaiters(doc);
        await publishDiagnostics(uri, [], undefined);
        return;
      }

      case "workspace/didChangeConfiguration":
      case "workspace/didChangeWatchedFiles":
        invalidateConfigAndRelint();
        return;

      case "textDocument/codeAction": {
        if (!isRequest) return;
        const uri = params?.textDocument?.uri;
        const doc = documents.get(uri);
        if (doc === undefined || params?.range === undefined) {
          await sendResponse(id, []);
          return;
        }
        await waitForDocumentLint(uri);
        const latest = documents.get(uri);
        if (latest === undefined) {
          await sendResponse(id, []);
          return;
        }
        const actions = computeCodeActions({
          uri,
          text: latest.text,
          messages: latest.messages,
          diagnostics: latest.diagnostics,
          range: params.range,
          only: params?.context?.only,
        });
        await sendResponse(id, actions);
        return;
      }

      default:
        if (isRequest) {
          await sendError(
            id,
            JSONRPC_METHOD_NOT_FOUND,
            `Method not found: ${method}`,
          );
        }
    }
  };

  const parser = new LspMessageParser();
  let dispatchChain = Promise.resolve();

  const onData = chunk => {
    if (exited) return;
    const frames = parser.push(chunk);
    for (const frame of frames) {
      dispatchChain = dispatchChain.then(async () => {
        if (exited) return;
        if (!frame.ok) {
          await sendError(
            null,
            JSONRPC_PARSE_ERROR,
            `Parse error: ${frame.error.message}`,
          );
          return;
        }
        try {
          await handleMessage(frame.value);
        } catch (error) {
          writeStderr(`lintrs lsp: ${formatErrorDetails(error)}\n`);
          if (
            isObject(frame.value) &&
            Object.hasOwn(frame.value, "id") &&
            frame.value.id !== undefined
          ) {
            await sendError(
              frame.value.id,
              JSONRPC_INTERNAL_ERROR,
              formatErrorDetails(error),
            );
          }
        }
      });
    }
  };

  const onEnd = () => {
    void dispatchChain.finally(() => finish(shuttingDown ? 0 : 1));
  };

  const onError = error => {
    writeStderr(`lintrs lsp: stdin error: ${formatErrorDetails(error)}\n`);
    finish(1);
  };

  stdin.on("data", onData);
  stdin.on("end", onEnd);
  stdin.on("error", onError);
  stdin.resume?.();

  try {
    await done.promise;
    await writer.flush();
  } finally {
    stdin.off("data", onData);
    stdin.off("end", onEnd);
    stdin.off("error", onError);
    await retireThread();
    if (stdout === process.stdout) process.stdout.write = originalStdoutWrite;
    stdin.pause?.();
    try {
      process.chdir(initialCwd);
    } catch {
      // Starting directory may have been removed.
    }
  }

  return exitCode;
}
