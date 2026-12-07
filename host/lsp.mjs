// Language Server Protocol (LSP) server for lintrs (`--lsp`), at daily-use
// parity with ESLint's editor integration (vscode-eslint's server).
//
// JSON-RPC 2.0 with `Content-Length` framing over stdio. Documents lint in
// warm lint threads (lint-thread.mjs, the persistent worker's) through
// `kind: "results"` requests, with every open buffer as a text override, so
// unsaved text is what gets parsed, configured inline and type-checked. Each
// document uses the nearest `eslint.config.*` above it, as ESLint's config
// lookup does, unless a config file is given (`--config` or the `config`
// setting); there is one warm thread per config root.
//
// Messages are handled in arrival order, without waiting on lints: requests
// that need a lint (code actions, commands) answer when it is done, so a slow
// or crashed lint never holds up the messages behind it.
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { applyFixes } from "./fix.mjs";
import { hostCommand, useEngineBinding } from "./host-command.mjs";
import { pinNativeBinding } from "./native/home.mjs";
import { formatErrorDetails, inputSignature } from "./persistent-worker.mjs";

const HEADER_DELIMITER = Buffer.from("\r\n\r\n", "ascii");
const BOM = "\uFEFF";

/** ESLint's flat config file names, in its lookup order. */
export const CONFIG_FILENAMES = [
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
  "eslint.config.mts",
  "eslint.config.cts",
];

export const DEFAULT_VALIDATE = [
  "javascript",
  "javascriptreact",
  "typescript",
  "typescriptreact",
  "graphql",
];

// Warm lint threads kept, one per config root; the least recently used is
// retired past this.
const MAX_THREADS = 4;
// How long linting waits for the client's `workspace/configuration` answer.
const SETTINGS_TIMEOUT_MS = 2000;

// JSON-RPC 2.0 / LSP error codes.
export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;
export const LSP_SERVER_NOT_INITIALIZED = -32002;
export const LSP_REQUEST_CANCELLED = -32800;

const SEVERITY_ERROR = 1;
const SEVERITY_WARNING = 2;
const TAG_UNNECESSARY = 1;
const MESSAGE_TYPE_ERROR = 1;

const QUICKFIX = "quickfix";
const SOURCE_FIX_ALL = "source.fixAll";
/** The files whose changes reload lint threads, as client watchers. */
export const WATCHED_FILES = [
  { globPattern: `**/{${CONFIG_FILENAMES.join(",")}}` },
  { globPattern: "**/package.json" },
  { globPattern: "**/tsconfig*.json" },
];

export const SOURCE_FIX_ALL_LINTRS = "source.fixAll.lintrs";
export const COMMAND_APPLY_ALL_FIXES = "lintrs.applyAllFixes";
export const COMMAND_SHOW_DOCUMENTATION = "lintrs.showDocumentation";

const UNUSED_DIRECTIVE = /^Unused eslint-(?:disable|enable) directive/u;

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
          const colon = line.indexOf(":");
          if (colon === -1) continue;
          if (line.slice(0, colon).trim().toLowerCase() !== "content-length")
            continue;
          const rawValue = line.slice(colon + 1).trim();
          const parsed = Number(rawValue);
          if (!/^\d+$/u.test(rawValue) || !Number.isSafeInteger(parsed)) {
            invalidHeader = true;
            break;
          }
          length = parsed;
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
      try {
        messages.push({ ok: true, value: JSON.parse(bodyBytes.toString()) });
      } catch (error) {
        messages.push({ ok: false, error });
      }
    }
    return messages;
  }
}

/**
 * Line index for converting between UTF-16 code-unit offsets (JavaScript
 * string indices, as ESLint's fixes use) and 0-based LSP positions.
 */
export class LineIndex {
  constructor(text) {
    this.text = text;
    const starts = [0];
    const length = text.length;
    for (let i = 0; i < length; i++) {
      const ch = text.charCodeAt(i);
      if (ch === 10) {
        starts.push(i + 1);
      } else if (ch === 13) {
        if (i + 1 < length && text.charCodeAt(i + 1) === 10) i++;
        starts.push(i + 1);
      }
    }
    this.starts = starts;
  }

  /** Converts a UTF-16 code-unit offset into a 0-based `{ line, character }`. */
  positionAt(offset) {
    const clamped = Math.max(0, Math.min(offset, this.text.length));
    const { starts } = this;
    let lo = 0;
    let hi = starts.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= clamped) lo = mid;
      else hi = mid;
    }
    return { line: lo, character: clamped - starts[lo] };
  }

  /** The offset where 0-based `line` ends, before its line break. */
  lineEnd(line) {
    const { starts, text } = this;
    if (line + 1 >= starts.length) return text.length;
    let end = starts[line + 1];
    if (end > starts[line] && text.charCodeAt(end - 1) === 10) end--;
    if (end > starts[line] && text.charCodeAt(end - 1) === 13) end--;
    return end;
  }

  /** Converts a 0-based `{ line, character }` into a UTF-16 code-unit offset. */
  offsetAt(position) {
    const line = Math.max(0, Math.min(position.line, this.starts.length - 1));
    const character = Math.max(0, position.character);
    return Math.min(this.starts[line] + character, this.lineEnd(line));
  }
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
 * `/tmp` -> `/private/tmp`) and case differences on case-insensitive file
 * systems match between configs, documents and type services: in-memory
 * text is keyed by this path, which must be the one the engine discovers.
 * The file keeps its own name: a symlinked file is linted where it is
 * opened (its directory's config, patterns and ignores), as ESLint lints
 * the path it is given. An unsaved file keeps its own name under its
 * directory's real path.
 */
export function canonicalizePath(filePath) {
  const absolute = resolve(filePath);
  const name = basename(absolute);
  const parent = dirname(absolute);
  if (parent === absolute) return absolute;
  try {
    if (!lstatSync(absolute).isSymbolicLink()) {
      // The native realpath also gives the case the file system stores, so
      // a document's path is the one the engine and type services see.
      const real = realpathSync.native(absolute);
      if (basename(real).toLowerCase() === name.toLowerCase())
        return join(realDirectory(parent), basename(real));
    }
  } catch {
    // Unsaved: keep the name.
  }
  return join(realDirectory(parent), name);
}

/** `directory`'s real path, its missing trailing segments kept as given. */
function realDirectory(directory) {
  const missingSegments = [];
  let current = directory;
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return missingSegments.length === 0
        ? real
        : join(real, ...missingSegments.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return directory;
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

/**
 * The flat config ESLint's lookup finds for `filePath`: the first
 * `eslint.config.*` in its directory or the nearest ancestor that has one.
 */
export function findConfigFile(filePath) {
  let directory = dirname(filePath);
  for (;;) {
    for (const name of CONFIG_FILENAMES) {
      const candidate = join(directory, name);
      if (existsSync(candidate)) return candidate;
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

function isInside(directory, filePath) {
  return (
    filePath === directory ||
    filePath.startsWith(directory.endsWith(sep) ? directory : directory + sep)
  );
}

const bomLength = text => (text.startsWith(BOM) ? 1 : 0);

/**
 * Converts an ESLint `LintMessage` into an LSP `Diagnostic` for `text`, the
 * buffer it was linted from. ESLint's lines and columns, like its fix
 * ranges, leave out a leading BOM, which the buffer's first line counts.
 */
export function messageToDiagnostic(message, { text = "", rulesMeta } = {}) {
  const bom = bomLength(text);
  const character = (line, column) =>
    Math.max(0, (column || 1) - 1) + (line === 0 ? bom : 0);
  const startLine = Math.max(0, (message.line || 1) - 1);
  const startChar = character(startLine, message.column);
  let endLine =
    message.endLine > 0 ? Math.max(0, message.endLine - 1) : startLine;
  let endChar =
    message.endColumn > 0 ? character(endLine, message.endColumn) : startChar;
  if (endLine < startLine || (endLine === startLine && endChar < startChar)) {
    endLine = startLine;
    endChar = startChar;
  }
  const diagnostic = {
    range: {
      start: { line: startLine, character: startChar },
      end: { line: endLine, character: endChar },
    },
    severity: message.severity === 2 ? SEVERITY_ERROR : SEVERITY_WARNING,
    source: "lintrs",
    message: message.message,
  };
  if (message.ruleId) {
    diagnostic.code = message.ruleId;
    const url = rulesMeta?.[message.ruleId]?.docs?.url;
    if (typeof url === "string" && url.length > 0)
      diagnostic.codeDescription = { href: url };
  } else if (UNUSED_DIRECTIVE.test(message.message ?? "")) {
    diagnostic.tags = [TAG_UNNECESSARY];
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

function matchesKind(only, kind) {
  if (!Array.isArray(only) || only.length === 0) return true;
  return only.some(
    requested => kind === requested || kind.startsWith(`${requested}.`),
  );
}

function isValidFix(fix, textLength) {
  if (
    fix === undefined ||
    fix === null ||
    !Array.isArray(fix.range) ||
    fix.range.length !== 2 ||
    typeof fix.text !== "string"
  )
    return false;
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
 * The smallest single edit turning `before` into `after` (`[]` when they are
 * equal), never splitting a surrogate pair or a CRLF.
 */
export function minimalEdits(before, after) {
  if (before === after) return [];
  let start = 0;
  const shorter = Math.min(before.length, after.length);
  while (start < shorter && before[start] === after[start]) start++;
  let endBefore = before.length;
  let endAfter = after.length;
  while (
    endBefore > start &&
    endAfter > start &&
    before[endBefore - 1] === after[endAfter - 1]
  ) {
    endBefore--;
    endAfter--;
  }
  const splits = (text, offset) => {
    const previous = text.charCodeAt(offset - 1);
    const next = text.charCodeAt(offset);
    return (
      (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00) ||
      (previous === 13 && next === 10)
    );
  };
  if (start > 0 && (splits(before, start) || splits(after, start))) start--;
  if (
    endBefore < before.length &&
    (splits(before, endBefore) || splits(after, endAfter))
  ) {
    endBefore++;
    endAfter++;
  }
  const index = new LineIndex(before);
  return [
    {
      range: {
        start: index.positionAt(start),
        end: index.positionAt(endBefore),
      },
      newText: after.slice(start, endAfter),
    },
  ];
}

const JSX_FILE = /\.(?:[cm]?jsx?|tsx)$/u;
const JSX_LANGUAGE_FILES = {
  javascript: "file.jsx",
  javascriptreact: "file.jsx",
  typescriptreact: "file.tsx",
};

/**
 * Which of the 0-based `lines` start among JSX children, where a `//`
 * comment would be text, decided from the parsed source: an empty set for a
 * language without JSX, or a buffer that does not parse.
 */
export function jsxChildLines(text, lines, { languageId, filePath } = {}) {
  const found = new Set();
  const path =
    filePath !== undefined && JSX_FILE.test(filePath)
      ? filePath
      : filePath === undefined || !/\.[^./\\]+$/u.test(filePath)
        ? JSX_LANGUAGE_FILES[languageId ?? "javascriptreact"]
        : undefined;
  const wanted = [...new Set(lines)];
  if (path === undefined || wanted.length === 0) return found;
  try {
    const result = JSON.parse(
      hostCommand(
        "jsx-child-lines",
        JSON.stringify({
          filePath: path,
          text,
          lines: wanted.map(line => line + 1),
        }),
      ),
    );
    wanted.forEach((line, i) => {
      if (result[i] === true) found.add(line);
    });
  } catch {
    // Without the helper the comment is `//`, right everywhere but children.
  }
  return found;
}

/** The document's line ending: its first one, `\n` when it has none. */
function lineEnding(text) {
  return /\r\n?|\n/u.exec(text)?.[0] ?? "\n";
}

// `// eslint-disable-next-line a, b -- why` or the JSX `{/* … */}` form,
// with the rule list captured.
const NEXT_LINE_DIRECTIVE =
  /^\s*(?:\/\/|\{?\/\*)\s*eslint-disable-next-line(?<rules>(?:\s+(?:(?!--|\*\/)[^\s,])+(?:\s*,\s*(?:(?!--|\*\/)[^\s,])+)*)?)/u;

/**
 * The edit for "Disable `ruleId` for this line": an
 * `// eslint-disable-next-line` comment above 0-based `line`, indented as
 * that line is, or `ruleId` added to one already there. With `options.jsx`
 * (the line starts among JSX children) the comment is wrapped in braces.
 */
export function disableLineEdit(text, line, ruleId, options = {}) {
  const index = new LineIndex(text);
  const bom = bomLength(text);
  const lineStart = index.starts[line] + (line === 0 ? bom : 0);
  if (line > 0) {
    const previousStart = index.starts[line - 1] + (line === 1 ? bom : 0);
    const previous = text.slice(previousStart, index.lineEnd(line - 1));
    const match = NEXT_LINE_DIRECTIVE.exec(previous);
    if (match !== null && match.groups.rules.trim().length > 0) {
      const at = previousStart + match.index + match[0].length;
      const position = index.positionAt(at);
      return {
        range: { start: position, end: position },
        newText: `, ${ruleId}`,
      };
    }
  }
  const indentation = /^[ \t]*/u.exec(
    text.slice(lineStart, index.lineEnd(line)),
  )[0];
  const comment = options.jsx
    ? `{/* eslint-disable-next-line ${ruleId} */}`
    : `// eslint-disable-next-line ${ruleId}`;
  const position = index.positionAt(lineStart);
  return {
    range: { start: position, end: position },
    newText: `${indentation}${comment}${lineEnding(text)}`,
  };
}

/**
 * The edit for "Disable `ruleId` for the entire file": an `eslint-disable`
 * block comment at the top, after a shebang.
 */
export function disableFileEdit(text, ruleId) {
  const index = new LineIndex(text);
  const bom = bomLength(text);
  const comment = `/* eslint-disable ${ruleId} */`;
  const eol = lineEnding(text);
  if (text.startsWith("#!", bom)) {
    if (index.starts.length > 1) {
      const position = { line: 1, character: 0 };
      return {
        range: { start: position, end: position },
        newText: `${comment}${eol}`,
      };
    }
    const position = index.positionAt(text.length);
    return {
      range: { start: position, end: position },
      newText: `${eol}${comment}`,
    };
  }
  const position = { line: 0, character: bom };
  return {
    range: { start: position, end: position },
    newText: `${comment}${eol}`,
  };
}

/**
 * A `WorkspaceEdit` for one document: versioned `documentChanges` when the
 * client takes them, so it drops edits made for an older text.
 */
function workspaceEdit(uri, version, edits, documentChanges) {
  return documentChanges && Number.isInteger(version)
    ? { documentChanges: [{ textDocument: { uri, version }, edits }] }
    : { changes: { [uri]: edits } };
}

/**
 * The per-problem code actions for `range` from one lint of a document:
 * `lint` holds the text it linted, its messages, their diagnostics and the
 * rules' metadata. Every edit is computed against that same text.
 */
export function computeCodeActions({
  uri,
  version,
  lint,
  range,
  only,
  languageId,
  filePath,
  showDocument = false,
  documentChanges = false,
}) {
  const actions = [];
  if (!matchesKind(only, QUICKFIX)) return actions;
  const { text, messages, diagnostics, rulesMeta = {} } = lint;
  const bom = bomLength(text);
  const length = text.length - bom;
  const index = new LineIndex(text);
  const edit = edits => workspaceEdit(uri, version, edits, documentChanges);
  const fixEdit = fix => {
    const [start, end] = fix.range;
    return {
      range: {
        start: index.positionAt(start + bom),
        end: index.positionAt(end + bom),
      },
      newText: fix.text,
    };
  };
  const disables = [];
  const seen = new Set();
  const jsxLines = jsxChildLines(
    text,
    messages.flatMap((message, i) =>
      message.ruleId &&
      diagnostics[i] !== undefined &&
      rangesOverlap(diagnostics[i].range, range)
        ? [Math.max(0, (message.line || 1) - 1)]
        : [],
    ),
    { languageId, filePath },
  );
  let fixable = false;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    const diagnostic = diagnostics[i];
    if (isValidFix(message.fix, length)) fixable = true;
    if (diagnostic === undefined || !rangesOverlap(diagnostic.range, range))
      continue;
    const { ruleId } = message;
    if (isValidFix(message.fix, length)) {
      actions.push({
        title: ruleId
          ? `Fix this ${ruleId} problem`
          : UNUSED_DIRECTIVE.test(message.message ?? "")
            ? "Remove unused eslint-disable directive"
            : "Fix this problem",
        kind: QUICKFIX,
        isPreferred: true,
        diagnostics: [diagnostic],
        edit: edit([fixEdit(message.fix)]),
      });
    }
    for (const suggestion of message.suggestions ?? []) {
      if (!isValidFix(suggestion?.fix, length)) continue;
      actions.push({
        title: suggestion.desc,
        kind: QUICKFIX,
        diagnostics: [diagnostic],
        edit: edit([fixEdit(suggestion.fix)]),
      });
    }
    if (!ruleId) continue;
    const line = Math.max(0, (message.line || 1) - 1);
    if (!seen.has(`line\0${ruleId}\0${line}`)) {
      seen.add(`line\0${ruleId}\0${line}`);
      disables.push({
        title: `Disable ${ruleId} for this line`,
        kind: QUICKFIX,
        diagnostics: [diagnostic],
        edit: edit([
          disableLineEdit(text, line, ruleId, { jsx: jsxLines.has(line) }),
        ]),
      });
    }
    if (!seen.has(`file\0${ruleId}`)) {
      seen.add(`file\0${ruleId}`);
      disables.push({
        title: `Disable ${ruleId} for the entire file`,
        kind: QUICKFIX,
        diagnostics: [diagnostic],
        edit: edit([disableFileEdit(text, ruleId)]),
      });
      const url = rulesMeta[ruleId]?.docs?.url;
      if (showDocument && typeof url === "string" && url.length > 0)
        disables.push({
          title: `Show documentation for ${ruleId}`,
          kind: QUICKFIX,
          command: {
            title: `Show documentation for ${ruleId}`,
            command: COMMAND_SHOW_DOCUMENTATION,
            arguments: [url],
          },
        });
    }
  }
  actions.push(...disables);
  if (fixable && actions.length > 0)
    actions.push({
      title: "Fix all auto-fixable problems",
      kind: QUICKFIX,
      command: {
        title: "Fix all auto-fixable problems",
        command: COMMAND_APPLY_ALL_FIXES,
        arguments: [{ uri, version }],
      },
    });
  return actions;
}

/**
 * Edits fixing the problems of one lint (`codeActionsOnSave.mode`
 * `problems`): a single pass over the fixes its messages carry, as ESLint
 * applies them, without linting again.
 */
export function problemFixEdits(lint) {
  const { output } = applyFixes(
    lint.text,
    lint.messages.filter(message =>
      isValidFix(message.fix, lint.text.length - bomLength(lint.text)),
    ),
  );
  return minimalEdits(lint.text, output);
}

const isObject = value =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The `lintrs` settings, normalized over `base`. */
export function normalizeSettings(raw, base) {
  const settings = {
    ...base,
    codeActionsOnSave: { ...base.codeActionsOnSave },
  };
  if (!isObject(raw)) return settings;
  if (typeof raw.enable === "boolean") settings.enable = raw.enable;
  if (raw.run === "onType" || raw.run === "onSave") settings.run = raw.run;
  if (typeof raw.quiet === "boolean") settings.quiet = raw.quiet;
  if (Array.isArray(raw.validate))
    settings.validate = raw.validate.filter(item => typeof item === "string");
  if (typeof raw.config === "string" && raw.config.trim() !== "")
    settings.config = raw.config.trim();
  else if (raw.config === null) settings.config = undefined;
  const mode = isObject(raw.codeActionsOnSave)
    ? raw.codeActionsOnSave.mode
    : raw["codeActionsOnSave.mode"];
  if (mode === "all" || mode === "problems")
    settings.codeActionsOnSave.mode = mode;
  return settings;
}

class LspLintThread {
  constructor(env, writeStderr) {
    this.outdated = false;
    this.inputs = new Map();
    this.exited = false;
    this.terminating = false;
    this.pending = undefined;
    this.worker = new Worker(new URL("./lint-thread.mjs", import.meta.url), {
      env,
      // Plugins' stray output must never reach the protocol stream.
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

/**
 * Serializes protocol frames: to the protocol descriptor the lintrs binary
 * hands over, else through `write`, stdout's own writer saved before stdout
 * was redirected. A failed write is reported (`onError`) without stopping
 * the frames after it.
 */
export function createLspWriter({ write, fd, onError }) {
  let chain = Promise.resolve();
  const writeBytes =
    fd === undefined
      ? bytes =>
          new Promise((resolveWrite, rejectWrite) => {
            try {
              write(bytes, error => {
                if (error) rejectWrite(error);
                else resolveWrite();
              });
            } catch (error) {
              rejectWrite(error);
            }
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
      chain = chain
        .then(() => writeBytes(bytes))
        .catch(error => onError(error));
      return chain;
    },
    flush() {
      return chain;
    },
  };
}

function workspaceFolder(uri, name) {
  const path = uriToFilePath(uri);
  return path === undefined
    ? undefined
    : { uri, path, name: name ?? basename(path) };
}

/**
 * Runs the `lintrs` LSP server until an `exit` notification or stdin EOF.
 * Returns the process exit code (`0` after `shutdown` + `exit`, `1` otherwise).
 */
export async function runLspServer({
  config: startupConfig,
  quiet: startupQuiet = false,
  requireNative = false,
  stdin = process.stdin,
  stdout = process.stdout,
} = {}) {
  const initialCwd = process.cwd();
  // The lintrs binary hands the protocol its own descriptor (src/host.rs), so
  // whatever reaches fd 1 (child processes, native code) goes to stderr.
  const protocolFd =
    stdout === process.stdout && process.env.LINTRS_LSP_PROTOCOL_FD
      ? Number(process.env.LINTRS_LSP_PROTOCOL_FD)
      : undefined;
  delete process.env.LINTRS_LSP_PROTOCOL_FD;

  // Hold the native binding on this thread before any lint thread loads
  // it: on Linux, retiring a lint thread (a config change, a crash, the
  // thread cache's eviction) would otherwise unload it under the threads it
  // started. Helper modes (the JSX parse for disable comments) then run in
  // it rather than in a spawned binary.
  const binding = pinNativeBinding();
  if (binding !== undefined) useEngineBinding(binding);

  const writeStderr = process.stderr.write.bind(process.stderr);
  // Frames go through stdout's own writer, saved before anything else
  // written to stdout is sent to stderr.
  const stdoutWrite = stdout.write.bind(stdout);
  const originalProcessStdoutWrite = process.stdout.write;
  if (stdout === process.stdout) {
    process.stdout.write = (chunk, encoding, callback) =>
      writeStderr(chunk, encoding, callback);
  }

  let exited = false;
  let exitCode = 1;
  const done = Promise.withResolvers();
  const finish = code => {
    if (exited) return;
    exited = true;
    exitCode = code;
    pending.clear();
    notifyLintState();
    done.resolve();
  };

  let reportedWriteError = false;
  const onWriteError = error => {
    if (!reportedWriteError) {
      reportedWriteError = true;
      writeStderr(
        `lintrs lsp: cannot write to the client: ${formatErrorDetails(error)}\n`,
      );
    }
    // The client is gone.
    if (error?.code === "EPIPE" || error?.code === "EBADF") finish(1);
  };
  const onStdoutError = error => onWriteError(error);
  stdout.on?.("error", onStdoutError);
  const writer = createLspWriter({
    write: stdoutWrite,
    fd: protocolFd,
    onError: onWriteError,
  });
  const sendResponse = (id, result) =>
    writer.send({ jsonrpc: "2.0", id, result });
  const sendError = (id, code, message) =>
    writer.send({ jsonrpc: "2.0", id, error: { code, message } });
  const sendNotification = (method, params) =>
    writer.send({ jsonrpc: "2.0", method, params });

  // Requests to the client.
  let nextRequestId = 1;
  const outgoing = new Map();
  const sendRequest = (method, params) => {
    const id = `lintrs-${nextRequestId++}`;
    const reply = Promise.withResolvers();
    outgoing.set(id, reply);
    void writer.send({ jsonrpc: "2.0", id, method, params });
    return reply.promise;
  };

  const shownErrors = new Map();
  const showError = (key, message) => {
    if (shownErrors.get(key) === message) return;
    shownErrors.set(key, message);
    void sendNotification("window/showMessage", {
      type: MESSAGE_TYPE_ERROR,
      message: `lintrs: ${message}`,
    });
  };

  let initialized = false;
  let shuttingDown = false;
  let clientCapabilities = {};
  let folders = [];

  // Settings: the client's global `lintrs` section, and each folder's.
  const baseSettings = {
    enable: true,
    run: "onType",
    validate: DEFAULT_VALIDATE,
    quiet: startupQuiet,
    config: undefined,
    codeActionsOnSave: { mode: "all" },
  };
  let globalSettings = normalizeSettings(undefined, baseSettings);
  let folderSettings = new Map();
  let settingsPull = Promise.resolve();

  const folderFor = filePath => {
    let best;
    for (const folder of folders)
      if (
        isInside(folder.path, filePath) &&
        (best === undefined || folder.path.length > best.path.length)
      )
        best = folder;
    return best;
  };
  const settingsFor = doc =>
    folderSettings.get(folderFor(doc.filePath)?.path) ?? globalSettings;

  const pullSettings = () => {
    if (clientCapabilities.workspace?.configuration !== true) return;
    const scoped = [...folders];
    const pull = sendRequest("workspace/configuration", {
      items: [
        { section: "lintrs" },
        ...scoped.map(folder => ({ scopeUri: folder.uri, section: "lintrs" })),
      ],
    }).then(
      result => {
        if (!Array.isArray(result)) return;
        const before = JSON.stringify([globalSettings, [...folderSettings]]);
        if (isObject(result[0]))
          globalSettings = normalizeSettings(result[0], baseSettings);
        const next = new Map();
        scoped.forEach((folder, i) => {
          if (isObject(result[i + 1]))
            next.set(
              folder.path,
              normalizeSettings(result[i + 1], globalSettings),
            );
        });
        folderSettings = next;
        // Documents linted while the answer was on its way.
        if (JSON.stringify([globalSettings, [...folderSettings]]) !== before)
          relintAll();
      },
      error => {
        writeStderr(
          `lintrs lsp: workspace/configuration failed: ${formatErrorDetails(error)}\n`,
        );
      },
    );
    let timer;
    settingsPull = Promise.race([
      pull,
      new Promise(resolveTimeout => {
        timer = setTimeout(resolveTimeout, SETTINGS_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    return settingsPull;
  };

  // The config a document uses, and the directory its patterns resolve
  // from: `--config` or the `config` setting from the workspace folder, as
  // `eslint -c` from that folder would; otherwise the nearest
  // `eslint.config.*` from its own directory, as ESLint's lookup does.
  const resolveTarget = (doc, settings) => {
    const folder = folderFor(doc.filePath);
    const explicit =
      settings.config !== undefined
        ? resolve(folder?.path ?? initialCwd, settings.config)
        : startupConfig !== undefined
          ? resolve(initialCwd, startupConfig)
          : undefined;
    if (explicit !== undefined)
      return {
        config: canonicalizePath(explicit),
        cwd: folder?.path ?? canonicalizePath(initialCwd),
      };
    const found = findConfigFile(doc.filePath);
    return found === undefined
      ? undefined
      : { config: found, cwd: dirname(found) };
  };

  // Warm lint threads by config root, least recently used first.
  const threads = new Map();
  const retiring = new Set();
  const retire = key => {
    const thread = threads.get(key);
    if (thread === undefined) return;
    threads.delete(key);
    const terminated = thread
      .terminate()
      .finally(() => retiring.delete(terminated));
    retiring.add(terminated);
  };
  const retireAll = () => {
    for (const key of [...threads.keys()]) retire(key);
  };
  const threadFor = key => {
    let thread = threads.get(key);
    if (
      thread !== undefined &&
      (thread.exited || thread.outdated || thread.stale())
    ) {
      retire(key);
      thread = undefined;
    }
    if (thread === undefined) {
      thread = new LspLintThread({ ...process.env }, writeStderr);
      while (threads.size >= MAX_THREADS) retire(threads.keys().next().value);
    } else threads.delete(key);
    threads.set(key, thread);
    return thread;
  };

  // One lint at a time: threads share the working directory.
  let lintLock = Promise.resolve();
  const exclusive = task => {
    const run = lintLock.then(task);
    lintLock = run.catch(() => {});
    return run;
  };

  /** @type {Map<string, any>} */
  const documents = new Map();
  const overrides = () => {
    const texts = Object.create(null);
    for (const doc of documents.values()) texts[doc.filePath] = doc.text;
    return texts;
  };

  /**
   * Lints `text` as `doc`'s content: `{ ok: true, result, rulesMeta }`
   * (`result` undefined when no config applies or the file is ignored), or
   * `{ ok: false, error }`. A lint thread that dies (a plugin calling
   * `process.exit`) is replaced and the lint tried once more.
   */
  const lintText = async (doc, text, settings, extra = {}) => {
    const target = resolveTarget(doc, settings);
    if (target === undefined) return { ok: true, noConfig: true };
    const key = `${target.config}\0${target.cwd}`;
    const request = {
      kind: "results",
      cwd: target.cwd,
      config: target.config,
      paths: [doc.filePath],
      textOverrides: { ...overrides(), [doc.filePath]: text },
      quiet: settings.quiet,
      requireNative,
      concurrency: "off",
      ...extra,
    };
    let outcome;
    for (let attempt = 1; ; attempt++) {
      if (shuttingDown || exited) return { ok: false, cancelled: true };
      try {
        process.chdir(target.cwd);
      } catch {
        // A config root that is gone fails the lint itself.
      }
      const thread = threadFor(key);
      try {
        outcome = await thread.run(request);
        break;
      } catch (error) {
        retire(key);
        if (shuttingDown || exited) return { ok: false, cancelled: true };
        writeStderr(`lintrs lsp: ${formatErrorDetails(error)}\n`);
        if (attempt >= 2)
          return { ok: false, key, error: formatErrorDetails(error) };
      }
    }
    // Plugins' output goes to the log, never to the protocol stream.
    if (outcome.stdout) writeStderr(outcome.stdout);
    if (outcome.stderr) writeStderr(outcome.stderr);
    if (outcome.retire) retire(key);
    if (outcome.exitCode !== 0 || outcome.results === undefined) {
      const error =
        outcome.stderr
          .trim()
          .replace(/^lintrs: /u, "")
          .split("\n")[0] || `lint failed with exit code ${outcome.exitCode}`;
      return { ok: false, key, error };
    }
    shownErrors.delete(key);
    return {
      ok: true,
      result: outcome.results.find(item => item.filePath === doc.filePath),
      rulesMeta: outcome.rulesMeta ?? {},
    };
  };

  // Lint scheduling: documents waiting for a lint, and the one linting.
  const pending = new Set();
  let running;
  let draining = false;
  const lintWaiters = new Set();
  function notifyLintState() {
    for (const waiter of lintWaiters)
      if (waiter.ready()) {
        lintWaiters.delete(waiter);
        waiter.resolve();
      }
  }

  /** Resolves once `doc`'s `version` has a lint, or none is coming. */
  const waitForLint = (doc, version, token) => {
    const ready = () =>
      token?.cancelled === true ||
      shuttingDown ||
      exited ||
      documents.get(doc.uri) !== doc ||
      doc.version !== version ||
      doc.lintedVersion === version ||
      (!pending.has(doc.uri) && running !== doc.uri);
    if (ready()) return Promise.resolve();
    const waiter = { ready, ...Promise.withResolvers() };
    lintWaiters.add(waiter);
    return waiter.promise;
  };

  const lintable = doc => {
    const settings = settingsFor(doc);
    return (
      settings.enable &&
      (doc.languageId === undefined ||
        settings.validate.includes(doc.languageId))
    );
  };

  const publish = (doc, diagnostics, version) => {
    doc.published = diagnostics.length > 0;
    return sendNotification("textDocument/publishDiagnostics", {
      uri: doc.uri,
      ...(Number.isInteger(version) ? { version } : {}),
      diagnostics,
    });
  };

  const lintDocument = async doc => {
    const settings = settingsFor(doc);
    const version = doc.version;
    const text = doc.text;
    const outcome = await exclusive(() => lintText(doc, text, settings));
    if (outcome.cancelled || documents.get(doc.uri) !== doc) return;
    // A newer text is queued; its lint publishes. Linting on save, edits
    // made during the lint queue none, so this saved text's problems are
    // the latest there are and still publish (with their version).
    if (doc.version !== version && pending.has(doc.uri)) return;
    if (doc.version === version) doc.lintedVersion = version;
    if (!outcome.ok) {
      // Keep what was published; offer no fixes for this text.
      doc.lint = {
        version,
        text,
        messages: [],
        diagnostics: [],
        rulesMeta: {},
      };
      showError(outcome.key, outcome.error);
      return;
    }
    const messages = outcome.result?.messages ?? [];
    const rulesMeta = outcome.rulesMeta ?? {};
    const diagnostics = messages.map(message =>
      messageToDiagnostic(message, { text, rulesMeta }),
    );
    doc.lint = { version, text, messages, diagnostics, rulesMeta };
    if (outcome.noConfig && !doc.published) return;
    await publish(doc, diagnostics, version);
  };

  const drain = async () => {
    if (draining) return;
    draining = true;
    try {
      await settingsPull;
      while (!shuttingDown && !exited && pending.size > 0) {
        const uri = pending.values().next().value;
        pending.delete(uri);
        const doc = documents.get(uri);
        if (doc === undefined) continue;
        if (!lintable(doc)) {
          doc.lintedVersion = doc.version;
          doc.lint = undefined;
          if (doc.published) await publish(doc, [], doc.version);
          notifyLintState();
          continue;
        }
        running = uri;
        try {
          await lintDocument(doc);
        } catch (error) {
          writeStderr(`lintrs lsp: ${formatErrorDetails(error)}\n`);
        } finally {
          running = undefined;
          notifyLintState();
        }
      }
    } finally {
      draining = false;
      notifyLintState();
    }
  };

  const schedule = uri => {
    if (shuttingDown || exited || !documents.has(uri)) return;
    pending.add(uri);
    drain().catch(error =>
      writeStderr(`lintrs lsp: ${formatErrorDetails(error)}\n`),
    );
  };
  const relintAll = () => {
    for (const uri of documents.keys()) schedule(uri);
  };

  /**
   * Edits fixing every auto-fixable problem in `doc`: in `problems` mode the
   * fixes of its current problems, otherwise lintrs's `--fix-dry-run`
   * passes on its text. `undefined` when the text changed meanwhile or the
   * lint failed.
   */
  const fixAllEdits = async (doc, mode, token) => {
    const version = doc.version;
    if (mode === "problems") {
      await waitForLint(doc, version, token);
      if (doc.version !== version) return;
      if (doc.lint?.version === version) return problemFixEdits(doc.lint);
    }
    const settings = settingsFor(doc);
    if (!lintable(doc)) return [];
    // No lint of this text to take the problems from (linting on save, the
    // save's fixes are asked for before the save): lint it now.
    const problems = mode === "problems";
    const text = doc.text;
    const outcome = await exclusive(() =>
      lintText(doc, text, settings, problems ? {} : { fixDryRun: true }),
    );
    if (doc.version !== version) return;
    if (!outcome.ok) {
      if (outcome.error !== undefined) showError(outcome.key, outcome.error);
      return;
    }
    if (problems)
      return problemFixEdits({
        text,
        messages: outcome.result?.messages ?? [],
      });
    const output = outcome.result?.output;
    return output === undefined ? [] : minimalEdits(text, output);
  };

  const documentChanges = () =>
    clientCapabilities.workspace?.workspaceEdit?.documentChanges === true;

  // Configs, the package.json files plugins resolve through and tsconfigs
  // are watched by the client when it registers watchers dynamically.
  const registerWatchers = () => {
    if (
      clientCapabilities.workspace?.didChangeWatchedFiles
        ?.dynamicRegistration !== true
    )
      return;
    sendRequest("client/registerCapability", {
      registrations: [
        {
          id: "lintrs-watched-files",
          method: "workspace/didChangeWatchedFiles",
          registerOptions: { watchers: WATCHED_FILES },
        },
      ],
    }).catch(error =>
      writeStderr(
        `lintrs lsp: client/registerCapability failed: ${formatErrorDetails(error)}\n`,
      ),
    );
  };

  /**
   * A watched file changed: lint threads whose config root contains it, or
   * lies under its directory (a tsconfig or package.json above the root),
   * start over on their next lint, and the documents linted in them or
   * under its directory (a config there may now apply) lint again. Without
   * paths every thread starts over.
   */
  const watchedFilesChanged = changes => {
    const paths = Array.isArray(changes)
      ? changes.map(change => uriToFilePath(change?.uri))
      : [];
    if (paths.length === 0 || paths.includes(undefined)) {
      for (const thread of threads.values()) thread.outdated = true;
      relintAll();
      return;
    }
    const affects = (config, root) =>
      paths.some(
        path =>
          path === config ||
          isInside(root, path) ||
          isInside(dirname(path), root),
      );
    for (const [key, thread] of threads) {
      const [config, root] = key.split("\0");
      if (affects(config, root)) thread.outdated = true;
    }
    for (const doc of documents.values()) {
      const target = resolveTarget(doc, settingsFor(doc));
      if (
        (target !== undefined && affects(target.config, target.cwd)) ||
        paths.some(path => isInside(dirname(path), doc.filePath))
      )
        schedule(doc.uri);
    }
  };

  const codeActions = async (params, token) => {
    const uri = params?.textDocument?.uri;
    const doc = documents.get(uri);
    if (doc === undefined || !isObject(params?.range)) return [];
    const version = doc.version;
    const only = params?.context?.only;
    const actions = [];
    if (matchesKind(only, QUICKFIX)) {
      await waitForLint(doc, version, token);
      if (token.cancelled) return actions;
      if (doc.version === version && doc.lint?.version === version)
        actions.push(
          ...computeCodeActions({
            uri,
            version,
            lint: doc.lint,
            range: params.range,
            only,
            languageId: doc.languageId,
            filePath: doc.filePath,
            showDocument:
              clientCapabilities.window?.showDocument?.support === true,
            documentChanges: documentChanges(),
          }),
        );
    }
    // Computed only when asked for by kind (save, a source action menu): it
    // lints again, which the light bulb should not wait for.
    if (
      Array.isArray(only) &&
      only.length > 0 &&
      matchesKind(only, SOURCE_FIX_ALL_LINTRS)
    ) {
      const edits = await fixAllEdits(
        doc,
        settingsFor(doc).codeActionsOnSave.mode,
        token,
      );
      if (edits !== undefined && edits.length > 0)
        actions.push({
          title: "Fix all auto-fixable problems",
          kind: SOURCE_FIX_ALL_LINTRS,
          edit: workspaceEdit(uri, version, edits, documentChanges()),
        });
    }
    return actions;
  };

  const executeCommand = async (params, token) => {
    const args = Array.isArray(params?.arguments) ? params.arguments : [];
    switch (params?.command) {
      case COMMAND_APPLY_ALL_FIXES: {
        const target = args[0];
        const uri = typeof target === "string" ? target : target?.uri;
        const doc = documents.get(uri);
        if (doc === undefined) return null;
        const version = doc.version;
        const edits = await fixAllEdits(doc, "all", token);
        if (edits === undefined || edits.length === 0 || token.cancelled)
          return null;
        const applied = await sendRequest("workspace/applyEdit", {
          label: "Fix all auto-fixable problems",
          edit: workspaceEdit(uri, version, edits, documentChanges()),
        });
        return applied ?? null;
      }
      case COMMAND_SHOW_DOCUMENTATION: {
        const url = args[0];
        if (typeof url !== "string") return null;
        if (clientCapabilities.window?.showDocument?.support === true)
          await sendRequest("window/showDocument", {
            uri: url,
            external: true,
          });
        return null;
      }
      default: {
        const error = new Error(`Unknown command: ${params?.command}`);
        error.code = JSONRPC_INVALID_PARAMS;
        throw error;
      }
    }
  };

  // Requests answered asynchronously, by id, for `$/cancelRequest`.
  const inFlight = new Map();
  const CANCELLED = Symbol("cancelled");
  const respondLater = (id, handler, params) => {
    const token = { cancelled: false, ...Promise.withResolvers() };
    token.cancel = () => {
      token.cancelled = true;
      token.resolve(CANCELLED);
    };
    const key = JSON.stringify(id);
    inFlight.set(key, token);
    // A cancelled request is answered at once; its work finishes unseen.
    Promise.race([Promise.try(() => handler(params, token)), token.promise])
      .then(
        result =>
          token.cancelled
            ? sendError(id, LSP_REQUEST_CANCELLED, "Request cancelled")
            : sendResponse(id, result),
        error => {
          writeStderr(`lintrs lsp: ${formatErrorDetails(error)}\n`);
          return sendError(
            id,
            Number.isInteger(error?.code) ? error.code : JSONRPC_INTERNAL_ERROR,
            formatErrorDetails(error),
          );
        },
      )
      .finally(() => inFlight.delete(key));
  };

  const openDocument = textDocument => {
    const uri = textDocument?.uri;
    const filePath = uriToFilePath(uri);
    if (filePath === undefined || typeof textDocument?.text !== "string")
      return;
    documents.set(uri, {
      uri,
      filePath,
      languageId:
        typeof textDocument.languageId === "string"
          ? textDocument.languageId
          : undefined,
      version: textDocument.version ?? null,
      text: textDocument.text,
      lint: undefined,
      lintedVersion: undefined,
      published: false,
    });
    notifyLintState();
    schedule(uri);
  };

  const setFolders = list => {
    folders = list.filter(folder => folder !== undefined);
  };

  const initialize = params => {
    clientCapabilities = isObject(params?.capabilities)
      ? params.capabilities
      : {};
    if (Array.isArray(params?.workspaceFolders))
      setFolders(
        params.workspaceFolders.map(folder =>
          workspaceFolder(folder?.uri, folder?.name),
        ),
      );
    else if (typeof params?.rootUri === "string")
      setFolders([workspaceFolder(params.rootUri)]);
    else if (typeof params?.rootPath === "string" && params.rootPath !== "") {
      const path = canonicalizePath(params.rootPath);
      setFolders([{ uri: undefined, path, name: basename(path) }]);
    }
    globalSettings = normalizeSettings(
      params?.initializationOptions,
      baseSettings,
    );
    initialized = true;
    return {
      serverInfo: { name: "lintrs", version: serverVersion() },
      capabilities: {
        textDocumentSync: {
          openClose: true,
          change: 2,
          save: { includeText: true },
        },
        codeActionProvider: {
          codeActionKinds: [QUICKFIX, SOURCE_FIX_ALL, SOURCE_FIX_ALL_LINTRS],
        },
        executeCommandProvider: {
          commands: [COMMAND_APPLY_ALL_FIXES, COMMAND_SHOW_DOCUMENTATION],
        },
        workspace: {
          workspaceFolders: { supported: true, changeNotifications: true },
        },
      },
    };
  };

  const handleResponse = message => {
    const reply = outgoing.get(message.id);
    if (reply === undefined) return;
    outgoing.delete(message.id);
    if (Object.hasOwn(message, "error"))
      reply.reject(new Error(message.error?.message ?? "request failed"));
    else reply.resolve(message.result);
  };

  const handleMessage = message => {
    if (!isObject(message)) return;
    if (typeof message.method !== "string") {
      if (
        Object.hasOwn(message, "id") &&
        (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))
      )
        handleResponse(message);
      else if (Object.hasOwn(message, "id"))
        void sendError(message.id, JSONRPC_INVALID_REQUEST, "Invalid Request");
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
        const result = initialize(params);
        if (isRequest) void sendResponse(id, result);
      } else if (isRequest)
        void sendError(
          id,
          LSP_SERVER_NOT_INITIALIZED,
          "Server not initialized",
        );
      return;
    }
    if (shuttingDown) {
      if (isRequest)
        void sendError(id, JSONRPC_INVALID_REQUEST, "Server is shutting down");
      return;
    }

    switch (method) {
      case "initialized":
        registerWatchers();
        pullSettings();
        relintAll();
        return;

      case "shutdown":
        shuttingDown = true;
        pending.clear();
        for (const token of inFlight.values()) token.cancel();
        notifyLintState();
        retireAll();
        if (isRequest) void sendResponse(id, null);
        return;

      case "$/cancelRequest": {
        const token = inFlight.get(JSON.stringify(params?.id));
        if (token !== undefined) {
          token.cancel();
          notifyLintState();
        }
        return;
      }

      case "textDocument/didOpen":
        openDocument(params?.textDocument);
        return;

      case "textDocument/didChange": {
        const doc = documents.get(params?.textDocument?.uri);
        if (doc === undefined) return;
        if (params.textDocument.version !== undefined)
          doc.version = params.textDocument.version;
        if (Array.isArray(params?.contentChanges))
          doc.text = applyContentChanges(doc.text, params.contentChanges);
        notifyLintState();
        if (settingsFor(doc).run === "onType") schedule(doc.uri);
        return;
      }

      case "textDocument/didSave": {
        const doc = documents.get(params?.textDocument?.uri);
        if (doc === undefined) return;
        if (typeof params?.text === "string" && params.text !== doc.text) {
          doc.text = params.text;
          notifyLintState();
        }
        schedule(doc.uri);
        return;
      }

      case "textDocument/didClose": {
        const uri = params?.textDocument?.uri;
        const doc = documents.get(uri);
        if (doc === undefined) return;
        documents.delete(uri);
        pending.delete(uri);
        notifyLintState();
        void sendNotification("textDocument/publishDiagnostics", {
          uri,
          diagnostics: [],
        });
        return;
      }

      case "workspace/didChangeConfiguration": {
        const pushed = params?.settings?.lintrs;
        if (isObject(pushed))
          globalSettings = normalizeSettings(pushed, baseSettings);
        pullSettings();
        relintAll();
        return;
      }

      case "workspace/didChangeWorkspaceFolders": {
        const removed = new Set(
          (params?.event?.removed ?? []).map(folder => folder?.uri),
        );
        setFolders([
          ...folders.filter(folder => !removed.has(folder.uri)),
          ...(params?.event?.added ?? []).map(folder =>
            workspaceFolder(folder?.uri, folder?.name),
          ),
        ]);
        pullSettings();
        relintAll();
        return;
      }

      case "workspace/didChangeWatchedFiles":
        watchedFilesChanged(params?.changes);
        return;

      case "textDocument/codeAction":
        if (isRequest) respondLater(id, codeActions, params);
        return;

      case "workspace/executeCommand":
        if (isRequest) respondLater(id, executeCommand, params);
        return;

      default:
        if (isRequest)
          void sendError(
            id,
            JSONRPC_METHOD_NOT_FOUND,
            `Method not found: ${method}`,
          );
    }
  };

  const parser = new LspMessageParser();
  const onData = chunk => {
    if (exited) return;
    for (const frame of parser.push(chunk)) {
      if (exited) return;
      if (!frame.ok) {
        void sendError(
          null,
          JSONRPC_PARSE_ERROR,
          `Parse error: ${frame.error.message}`,
        );
        continue;
      }
      try {
        handleMessage(frame.value);
      } catch (error) {
        writeStderr(`lintrs lsp: ${formatErrorDetails(error)}\n`);
        const { value } = frame;
        if (isObject(value) && value.id !== undefined && "method" in value)
          void sendError(
            value.id,
            JSONRPC_INTERNAL_ERROR,
            formatErrorDetails(error),
          );
      }
    }
  };
  const onEnd = () => finish(shuttingDown ? 0 : 1);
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
    for (const reply of outgoing.values())
      reply.reject(new Error("the server is exiting"));
    outgoing.clear();
    await writer.flush();
  } finally {
    stdin.off("data", onData);
    stdin.off("end", onEnd);
    stdin.off("error", onError);
    retireAll();
    await Promise.allSettled([...retiring]);
    stdout.off?.("error", onStdoutError);
    if (stdout === process.stdout)
      process.stdout.write = originalProcessStdoutWrite;
    stdin.pause?.();
    try {
      process.chdir(initialCwd);
    } catch {
      // The starting directory may have been removed.
    }
  }
  return exitCode;
}
