// Persistent worker mode for lintrs (`--worker` and `--persistent_worker`).
// This process stays warm (native binding, V8 compile cache) and answers
// sequential requests from stdin. A long-lived lint thread (lint-thread.mjs)
// loads configs and lints. Node cannot unload ES modules, so the thread
// reports every input of its config loads (modules, files read or probed)
// and is replaced, with a fresh module cache, when one of them changes, when
// a request's environment differs from the thread's, or after a failure that
// may have left it broken.
import { lstatSync, readFileSync, statSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";

import {
  parseCacheStrategyArg,
  parseConcurrencyArg,
  parseFixTypeArgs,
  parseMaxWarningsArg,
  parsePositiveInteger,
  validateFixOptions,
} from "./cli-args.mjs";

export function formatErrorDetails(error) {
  return error instanceof AggregateError
    ? error.errors.map(item => String(item)).join("\n")
    : String(error);
}

/**
 * What a path is now, to tell when it changes: `mtimeMs:size:ino` of the
 * file (`stat`) or of the link itself (`lstat`), or `absent`. The lint
 * thread passes the stat functions it had before watching `fs`.
 */
export function inputSignature(kind, path, stat = statSync, lstat = lstatSync) {
  let info;
  try {
    info = (kind === "lstat" ? lstat : stat)(path, { throwIfNoEntry: false });
  } catch (error) {
    return `error:${error.code}`;
  }
  return info === undefined
    ? "absent"
    : `${info.mtimeMs}:${info.size}:${info.ino}`;
}

/**
 * Expands Bazel `@flagfile` arguments relative to `cwd`. Flagfiles use
 * Bazel's `multiline` format: one argument per line, verbatim (empty lines
 * are empty arguments; nothing is unquoted or expanded again). `@@x` passes
 * a literal `@x`.
 */
export function expandFlagFiles(args, cwd) {
  const expanded = [];
  for (const arg of args) {
    if (arg.startsWith("@@")) {
      expanded.push(arg.slice(1));
    } else if (arg.length > 1 && arg.startsWith("@")) {
      const lines = readFileSync(resolve(cwd, arg.slice(1)), "utf8").split(
        /\r?\n/u,
      );
      // The final line break ends the last argument; it adds none.
      if (lines.at(-1) === "") lines.pop();
      expanded.push(...lines);
    } else {
      expanded.push(arg);
    }
  }
  return expanded;
}

/**
 * Parses one request's CLI arguments. Startup flags are defaults that each
 * request may override; `--no-quiet` and `--no-require-native` turn off a
 * startup boolean. A request `env` setting `LINTRS_MAX_CONCURRENCY` applies
 * as it would to a one-shot run (`--max-concurrency` wins).
 */
export function parseRequestArgs(args, defaults = {}, env = {}) {
  const normalizedArgs = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") {
      normalizedArgs.push(...args.slice(index));
      break;
    }
    if (arg === "--max-warnings" && index + 1 < args.length) {
      normalizedArgs.push(`--max-warnings=${args[++index]}`);
    } else {
      normalizedArgs.push(arg);
    }
  }
  const { values, positionals, tokens } = parseArgs({
    args: normalizedArgs,
    allowPositionals: true,
    strict: true,
    tokens: true,
    options: {
      config: { type: "string", short: "c" },
      format: { type: "string", short: "f" },
      "output-file": { type: "string", short: "o" },
      quiet: { type: "boolean" },
      "no-quiet": { type: "boolean" },
      "max-warnings": { type: "string" },
      "require-native": { type: "boolean" },
      "no-require-native": { type: "boolean" },
      "warn-ignored": { type: "boolean" },
      "no-warn-ignored": { type: "boolean" },
      "error-on-unmatched-pattern": { type: "boolean" },
      "no-error-on-unmatched-pattern": { type: "boolean" },
      "inline-config": { type: "boolean" },
      "no-inline-config": { type: "boolean" },
      cache: { type: "boolean" },
      "no-cache": { type: "boolean" },
      "cache-location": { type: "string" },
      "cache-strategy": { type: "string" },
      fix: { type: "boolean" },
      "no-fix": { type: "boolean" },
      "fix-dry-run": { type: "boolean" },
      "no-fix-dry-run": { type: "boolean" },
      "fix-type": { type: "string", multiple: true },
      "no-fix-type": { type: "boolean" },
      "files-report": { type: "string" },
      concurrency: { type: "string" },
      "max-concurrency": { type: "string" },
      "print-config": { type: "string" },
      "no-config-lookup": { type: "boolean" },
    },
  });
  const format = values.format ?? defaults.format ?? "unix";
  if (format.length === 0) {
    throw new Error("--format expects a non-empty formatter name or path");
  }
  const outputFile = values["output-file"];
  if (outputFile !== undefined && outputFile.length === 0) {
    throw new Error("--output-file expects a non-empty file path");
  }
  parseCacheStrategyArg(values["cache-strategy"]);
  const maxWarnings =
    values["max-warnings"] !== undefined
      ? parseMaxWarningsArg(values["max-warnings"])
      : defaults.maxWarnings;
  // The last of a flag and its negation wins.
  let quiet = defaults.quiet ?? false;
  let requireNative = defaults.requireNative ?? false;
  let noWarnIgnored = defaults.noWarnIgnored ?? false;
  let noErrorOnUnmatchedPattern = defaults.noErrorOnUnmatchedPattern ?? false;
  let noInlineConfig = defaults.noInlineConfig ?? false;
  let fix = defaults.fix ?? false;
  let fixDryRun = defaults.fixDryRun ?? false;
  let fixType = defaults.fixType;
  let sawFixTypeToken = false;
  const collectedFixTypes = [];
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (token.name === "quiet" || token.name === "no-quiet")
      quiet = token.name === "quiet";
    else if (
      token.name === "require-native" ||
      token.name === "no-require-native"
    )
      requireNative = token.name === "require-native";
    else if (token.name === "warn-ignored" || token.name === "no-warn-ignored")
      noWarnIgnored = token.name === "no-warn-ignored";
    else if (
      token.name === "error-on-unmatched-pattern" ||
      token.name === "no-error-on-unmatched-pattern"
    )
      noErrorOnUnmatchedPattern =
        token.name === "no-error-on-unmatched-pattern";
    else if (
      token.name === "inline-config" ||
      token.name === "no-inline-config"
    )
      noInlineConfig = token.name === "no-inline-config";
    else if (token.name === "fix" || token.name === "no-fix")
      fix = token.name === "fix";
    else if (token.name === "fix-dry-run" || token.name === "no-fix-dry-run")
      fixDryRun = token.name === "fix-dry-run";
    else if (token.name === "no-fix-type") {
      sawFixTypeToken = true;
      collectedFixTypes.length = 0;
    } else if (token.name === "fix-type") {
      sawFixTypeToken = true;
      collectedFixTypes.push(token.value);
    }
  }
  if (sawFixTypeToken) {
    fixType =
      collectedFixTypes.length > 0
        ? parseFixTypeArgs(collectedFixTypes)
        : undefined;
  } else if (fix || fixDryRun) {
    fixType = parseFixTypeArgs(fixType);
  } else {
    // Startup fix types apply only to requests that fix: one turning fixing
    // off (`--no-fix`) drops them instead of failing validation.
    fixType = undefined;
  }
  validateFixOptions({
    fix,
    fixDryRun,
    fixType,
    printConfig: values["print-config"],
  });
  // As the one-shot CLI parses them (host/cli.mjs, src/main.rs).
  const concurrency =
    values.concurrency === undefined
      ? (defaults.concurrency ?? "off")
      : parseConcurrencyArg(values.concurrency);
  let maxConcurrency = defaults.maxConcurrency;
  if (values["max-concurrency"] !== undefined) {
    maxConcurrency = parsePositiveInteger(values["max-concurrency"]);
    if (maxConcurrency === undefined)
      throw new Error(
        `--max-concurrency expects a positive integer; found ${JSON.stringify(values["max-concurrency"])}`,
      );
  } else if (Object.hasOwn(env, "LINTRS_MAX_CONCURRENCY")) {
    const value = env.LINTRS_MAX_CONCURRENCY;
    maxConcurrency =
      value === null || value === "" ? undefined : parsePositiveInteger(value);
    if (maxConcurrency === undefined && value !== null && value !== "")
      throw new Error(
        `LINTRS_MAX_CONCURRENCY: expected a positive integer, found \`${value}\``,
      );
  }
  return {
    config: values.config ?? defaults.config ?? "eslint.config.mjs",
    format,
    outputFile,
    quiet,
    maxWarnings,
    requireNative,
    noWarnIgnored,
    noErrorOnUnmatchedPattern,
    noInlineConfig,
    fix,
    fixDryRun,
    fixType,
    filesReport: values["files-report"],
    concurrency,
    maxConcurrency,
    printConfig: values["print-config"],
    paths: positionals,
  };
}

function parseFrame(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, error };
  }
}

/** `--worker` framing: one JSON value per non-empty line. */
class NdjsonFrames {
  text = "";

  push(chunk) {
    this.text += chunk;
    const frames = [];
    let newline;
    while ((newline = this.text.indexOf("\n")) !== -1) {
      const line = this.text.slice(0, newline);
      this.text = this.text.slice(newline + 1);
      if (line.trim().length > 0) frames.push(parseFrame(line));
    }
    return frames;
  }

  end() {
    const line = this.text;
    this.text = "";
    return line.trim().length > 0 ? [parseFrame(line)] : [];
  }
}

/**
 * `--persistent_worker` framing: JSON objects, one per line, pretty-printed
 * over several lines, or concatenated, as Bazel may send them.
 */
class JsonObjectFrames {
  buffer = "";
  scan = 0;
  start = -1;
  depth = 0;
  inString = false;
  escaped = false;

  push(chunk) {
    this.buffer += chunk;
    const frames = [];
    while (this.scan < this.buffer.length) {
      const ch = this.buffer.charCodeAt(this.scan);
      if (this.start === -1) {
        if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
          this.scan++;
          continue;
        }
        if (ch === 123) {
          this.start = this.scan++;
          this.depth = 1;
          this.inString = false;
          this.escaped = false;
          continue;
        }
        const newline = this.buffer.indexOf("\n", this.scan);
        if (newline === -1) break;
        const bad = this.buffer.slice(this.scan, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        this.scan = 0;
        if (bad.length > 0)
          frames.push({
            ok: false,
            error: new SyntaxError(`Expected JSON object, found ${bad}`),
          });
        continue;
      }
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (ch === 92) this.escaped = true;
        else if (ch === 34) this.inString = false;
      } else if (ch === 34) {
        this.inString = true;
      } else if (ch === 123) {
        this.depth++;
      } else if (ch === 125 && --this.depth === 0) {
        frames.push(parseFrame(this.buffer.slice(this.start, this.scan + 1)));
        this.buffer = this.buffer.slice(this.scan + 1);
        this.start = -1;
        this.scan = 0;
        continue;
      }
      this.scan++;
    }
    if (this.start === -1 && this.scan > 0) {
      this.buffer = this.buffer.slice(this.scan);
      this.scan = 0;
    }
    return frames;
  }

  end() {
    if (this.start !== -1)
      return [
        { ok: false, error: new SyntaxError("Unexpected end of JSON input") },
      ];
    const trailing = this.buffer.slice(this.scan).trim();
    return trailing.length > 0
      ? [
          {
            ok: false,
            error: new SyntaxError(`Expected JSON object, found ${trailing}`),
          },
        ]
      : [];
  }
}

/** Pulls frames from a stream, and tells which have already arrived. */
class FrameReader {
  queue = [];
  ended = false;
  flushed = false;
  error = undefined;
  wake = undefined;

  constructor(stream, frames) {
    this.stream = stream;
    this.frames = frames;
    this.decoder = new StringDecoder("utf8");
    const wake = () => {
      const resolveWake = this.wake;
      this.wake = undefined;
      resolveWake?.();
    };
    stream.on("readable", wake);
    stream.on("end", () => {
      this.ended = true;
      wake();
    });
    stream.on("error", error => {
      this.error = error;
      this.ended = true;
      wake();
    });
  }

  pull() {
    let chunk;
    while ((chunk = this.stream.read()) !== null)
      this.queue.push(
        ...this.frames.push(
          typeof chunk === "string" ? chunk : this.decoder.write(chunk),
        ),
      );
    if (this.ended && !this.flushed) {
      this.flushed = true;
      this.queue.push(
        ...this.frames.push(this.decoder.end()),
        ...this.frames.end(),
      );
    }
  }

  async next() {
    for (;;) {
      this.pull();
      if (this.queue.length > 0) return this.queue.shift();
      if (this.ended) {
        if (this.error !== undefined) throw this.error;
        return undefined;
      }
      await new Promise(resolveWake => {
        this.wake = resolveWake;
      });
    }
  }

  /** The frames already received, without waiting for more input. */
  received() {
    this.pull();
    return this.queue.splice(0);
  }
}

async function* readFrames(stream, frames) {
  const reader = new FrameReader(stream, frames);
  for (let frame; (frame = await reader.next()) !== undefined;) yield frame;
}

/** `{ ok: true, value }` or `{ ok: false, error }` per NDJSON line. */
export function readNdjsonLines(stream) {
  return readFrames(stream, new NdjsonFrames());
}

/** `{ ok: true, value }` or `{ ok: false, error }` per Bazel JSON object. */
export function readJsonObjects(stream) {
  return readFrames(stream, new JsonObjectFrames());
}

/**
 * The lint thread's environment for a request: the worker's own environment
 * with the request's `env` applied. `key` names the effective changes, so
 * requests that change nothing share a thread.
 */
function threadEnv(baseEnv, overrides = {}) {
  const env = { ...baseEnv };
  const changes = [];
  for (const key of Object.keys(overrides).sort()) {
    const value = overrides[key];
    if (value === null) {
      if (!Object.hasOwn(env, key)) continue;
      delete env[key];
    } else if (env[key] === value) continue;
    else env[key] = value;
    changes.push([key, value]);
  }
  return { key: JSON.stringify(changes), env };
}

class LintThread {
  constructor({ key, env }, writeStray) {
    this.envKey = key;
    // Every input of the thread's config loads, with its signature then.
    this.inputs = new Map();
    this.exited = false;
    this.pending = undefined;
    this.worker = new Worker(new URL("./lint-thread.mjs", import.meta.url), {
      env,
      // Its stdout outside a request (plugin timers, late promises, its own
      // --concurrency threads) must never reach the protocol stream.
      stdout: true,
    });
    this.worker.stdout.on("data", chunk => writeStray(chunk));
    this.worker.on("message", message => {
      for (const [kind, path, signature] of message.inputs)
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
        writeStray(
          `lintrs: lint thread stopped: ${formatErrorDetails(error)}\n`,
        );
    };
    this.worker.on("error", stop);
    this.worker.on("exit", code => {
      if (!this.exited) stop(new Error(`lint thread exited with code ${code}`));
    });
  }

  /** Whether an input of the thread's config loads has changed since. */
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

function validateStringArray(value, label) {
  if (!Array.isArray(value) || value.some(item => typeof item !== "string")) {
    throw new Error(`${label} must be an array of strings`);
  }
}

function validateEnvMap(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.values(value).some(item => item !== null && typeof item !== "string")
  ) {
    throw new Error("env must be an object mapping names to strings or null");
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function combineOutput(stdout, stderr) {
  if (stdout.length === 0) return stderr;
  if (stderr.length === 0) return stdout;
  return stdout.endsWith("\n") ? `${stdout}${stderr}` : `${stdout}\n${stderr}`;
}

function failure(error) {
  return {
    exitCode: 2,
    stdout: "",
    stderr: `lintrs: ${formatErrorDetails(error)}\n`,
  };
}

/** Writes a protocol frame: to the protocol descriptor when there is one. */
function protocolWriter(stdout, fd) {
  if (fd === undefined)
    return value =>
      new Promise((resolveWrite, rejectWrite) => {
        stdout.write(`${JSON.stringify(value)}\n`, error => {
          if (error) rejectWrite(error);
          else resolveWrite();
        });
      });
  return async value => {
    const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
    for (let offset = 0; offset < bytes.length;) {
      try {
        offset += writeSync(fd, bytes, offset);
      } catch (error) {
        if (error.code !== "EAGAIN") throw error;
        await new Promise(resolveRetry => setTimeout(resolveRetry, 1));
      }
    }
  };
}

/**
 * Runs the persistent worker request loop until stdin EOF, or until RSS
 * exceeds `--worker-max-rss` after a response.
 */
export async function runPersistentWorker({
  mode,
  defaults = {},
  maxRssMb,
  stdin = process.stdin,
  stdout = process.stdout,
}) {
  const initialCwd = process.cwd();
  // The lintrs binary hands the protocol its own descriptor (src/host.rs), so
  // whatever reaches fd 1 (child processes, native code) goes to stderr.
  const protocolFd =
    stdout === process.stdout && process.env.LINTRS_WORKER_PROTOCOL_FD
      ? Number(process.env.LINTRS_WORKER_PROTOCOL_FD)
      : undefined;
  delete process.env.LINTRS_WORKER_PROTOCOL_FD;
  // Node dlcloses an addon when the last environment that loaded it exits.
  // Were the lint thread the only one, retiring it would unmap the native
  // binding under the threads it started (SIGSEGV on Linux), so this thread
  // loads it first and keeps it for the life of the process.
  if (process.env.LINTRS_IN_PROCESS_BINDING !== undefined) {
    try {
      createRequire(import.meta.url)(process.env.LINTRS_IN_PROCESS_BINDING);
    } catch {
      // The lint thread reports a binding that cannot load where it needs it.
    }
  }
  const baseEnv = { ...process.env };
  const maxRssBytes =
    maxRssMb !== undefined ? maxRssMb * 1024 * 1024 : undefined;
  const writeProtocol = protocolWriter(stdout, protocolFd);
  const writeStderr = process.stderr.write.bind(process.stderr);
  const originalStdoutWrite = process.stdout.write;
  // Only protocol frames may reach stdout; anything else goes to stderr.
  if (stdout === process.stdout) {
    process.stdout.write = (chunk, encoding, callback) =>
      writeStderr(chunk, encoding, callback);
  }

  let thread;
  const retireThread = async () => {
    const retired = thread;
    thread = undefined;
    await retired?.terminate();
  };

  const execute = async ({ args, cwd, env, expandFlags }) => {
    let parsed;
    try {
      parsed = parseRequestArgs(
        expandFlags ? expandFlagFiles(args, cwd) : args,
        defaults,
        env,
      );
    } catch (error) {
      return failure(error);
    }
    const environment = threadEnv(baseEnv, env);
    if (
      thread !== undefined &&
      (thread.exited || thread.envKey !== environment.key || thread.stale())
    )
      await retireThread();
    let realCwd;
    try {
      // The thread shares this process's working directory. Paths resolve
      // from its real path, as for a one-shot run started there.
      process.chdir(cwd);
      realCwd = process.cwd();
    } catch (error) {
      return failure(error);
    }
    try {
      thread ??= new LintThread(environment, writeStderr);
      const outcome = await thread.run({
        ...parsed,
        // A relative --config (startup or request) is the request's.
        config: resolve(realCwd, parsed.config),
        cwd: realCwd,
      });
      // A failure that may have left the thread broken (a config that
      // failed to load stays failed in the module cache) retires it.
      if (outcome.retire) await retireThread();
      return outcome;
    } catch (error) {
      await retireThread();
      return failure(error);
    } finally {
      try {
        process.chdir(initialCwd);
      } catch {
        // The starting directory was removed; the next request sets its own.
      }
    }
  };

  const handleNdjson = async frame => {
    if (!frame.ok) {
      await writeProtocol({
        exitCode: 2,
        stdout: "",
        stderr: `lintrs: invalid request JSON: ${formatErrorDetails(frame.error)}\n`,
      });
      return;
    }
    const request = frame.value;
    const id = isObject(request) ? request.id : undefined;
    let outcome;
    try {
      if (!isObject(request))
        throw new Error("worker request must be a JSON object");
      validateStringArray(request.args, "args");
      if (request.cwd !== undefined && typeof request.cwd !== "string")
        throw new Error("cwd must be a string");
      if (request.env !== undefined) validateEnvMap(request.env);
      outcome = await execute({
        args: request.args,
        cwd: resolve(initialCwd, request.cwd ?? "."),
        env: request.env,
        expandFlags: false,
      });
    } catch (error) {
      outcome = failure(error);
    }
    await writeProtocol({
      ...(id !== undefined ? { id } : {}),
      exitCode: outcome.exitCode,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
    });
  };

  // Bazel's JSON worker protocol.
  const handleBazel = async frame => {
    if (!frame.ok) {
      await writeProtocol({
        exitCode: 2,
        output: `lintrs: invalid WorkRequest JSON: ${formatErrorDetails(frame.error)}\n`,
      });
      return;
    }
    const request = frame.value;
    // lintrs does not support cancellation, so a cancel is ignored and gets
    // no response; the request it names gets its one normal response,
    // whether already sent or (multiplexed) still queued.
    if (isObject(request) && request.cancel === true) return;
    const requestId = isObject(request) ? request.requestId : undefined;
    let outcome;
    try {
      if (!isObject(request))
        throw new Error("WorkRequest must be a JSON object");
      const args = request.arguments ?? [];
      validateStringArray(args, "arguments");
      if (
        request.sandboxDir !== undefined &&
        typeof request.sandboxDir !== "string"
      )
        throw new Error("sandboxDir must be a string");
      outcome = await execute({
        args,
        cwd: resolve(initialCwd, request.sandboxDir ?? ""),
        env: undefined,
        expandFlags: true,
      });
    } catch (error) {
      outcome = failure(error);
    }
    await writeProtocol({
      exitCode: outcome.exitCode,
      output: combineOutput(outcome.stdout, outcome.stderr),
      ...(requestId !== undefined ? { requestId } : {}),
    });
  };

  const handle = mode === "bazel" ? handleBazel : handleNdjson;
  const reader = new FrameReader(
    stdin,
    mode === "bazel" ? new JsonObjectFrames() : new NdjsonFrames(),
  );
  let recycled = false;
  try {
    for (let frame; (frame = await reader.next()) !== undefined;) {
      await handle(frame);
      // RSS covers every thread. Retiring the lint thread does not reliably
      // return its memory to the OS, so exceeding the limit ends the
      // process, once every request already received has its response.
      if (
        maxRssBytes !== undefined &&
        process.memoryUsage().rss > maxRssBytes
      ) {
        for (const received of reader.received()) await handle(received);
        recycled = true;
        break;
      }
    }
  } finally {
    await retireThread();
    if (stdout === process.stdout) process.stdout.write = originalStdoutWrite;
    if (recycled) {
      stdin.pause?.();
      stdin.destroy?.();
    }
  }
}
