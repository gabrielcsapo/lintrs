import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { nativeDiagnosticLocation } from "./native/diagnostic.mjs";
import { nativeFixText } from "./native/fix-text.mjs";
import { nativeBinding } from "./native/home.mjs";
import { prematchFiles, setLazySelectRule } from "./config-array.mjs";
import { loadConfig, resolveRules } from "./config.mjs";
import { loadSourceCode } from "./eslint-internals.mjs";
import { createConfigFilter, ruleFilterFor } from "./rule-filter.mjs";
import { createNativeRulePreparer } from "./native/config.mjs";
import { createNativeLibraryResolver } from "./native/resolve.mjs";
import { createGraphQLHost } from "./graphql.mjs";
import {
  directivePrefixes,
  directiveRuleIds,
  skippedDirectiveRules,
} from "./directive-options.mjs";
import {
  applyInlineGlobals,
  collectInlineRuleIds,
  hasInlineGlobals,
  inlineConfigFromSource,
  inlineConfigs,
  inlineProblemsForConfig,
  inlineGlobalsForConfig,
  mayHaveInlineConfig,
  scanInlineComments,
} from "./inline-config.mjs";
import { profiler } from "./profile.mjs";
import { buildLintResult, createFixPredicate, runAutofixLoop } from "./fix.mjs";
import { encodeIllFormedFixes, finalizeHost } from "./results.mjs";
import { hostCommand, useEngineBinding } from "./host-command.mjs";
import { tracer } from "./trace.mjs";
import {
  createTypeServices,
  hasFallbackNativeProjects,
  isTypedConfig,
} from "./type-services.mjs";

// An autofix pass whose rules failed: the failure is already recorded.
const PASS_FAILED = Symbol("lintrs autofix pass failed");

const NativeWeakMap = WeakMap;
const require = createRequire(import.meta.url);
const eslintRequire = createRequire(require.resolve("eslint"));
const standardGlobals = eslintRequire("../conf/globals.js");
const configuredGlobals = new NativeWeakMap();
const SourceCode = loadSourceCode(eslintRequire, require);
// One registration of each rule registry with the runtime, per thread.
// When `allowMultipleRegistrations` is enabled (persistent worker mode),
// individual `(ruleId, rule)` slots are registered incrementally so distinct
// configs and rule subsets share the same runtime without recycling. Slots
// are never released: the persistent worker retires the thread instead.
const registrations = new Set();
const ruleSlots = new Map();
let nextSlotIndex = 0;
let nextPluginBatch = 0;
const ruleIdentities = new NativeWeakMap();
let nextRuleIdentity = 0;
let activeRules;

export class HostWorkerRecycleRequired extends Error {}

// A file's inline configuration problems are its messages, as in ESLint.
function addInlineProblems(config, messages) {
  for (const problem of inlineProblemsForConfig(config))
    messages.push({ ...problem });
}

/** Rule slots registered with this thread's runtime so far. */
export function registeredRuleSlots() {
  return ruleSlots.size;
}

function globalsForConfig(config) {
  if (configuredGlobals.has(config)) return configuredGlobals.get(config);
  const { ecmaVersion, sourceType, globals } = config.languageOptions;
  const version =
    ecmaVersion >= 6 && ecmaVersion < 2015 ? ecmaVersion + 2009 : ecmaVersion;
  const options = JSON.stringify({
    globals: Object.fromEntries(
      Object.entries({
        ...standardGlobals[`es${version}`],
        ...(sourceType === "commonjs" ? standardGlobals.commonjs : {}),
        ...globals,
        ...inlineGlobalsForConfig(config),
      }).map(([name, value]) => [
        name,
        value === true || value === "writeable" || value === "writable"
          ? "writable"
          : value === "off"
            ? "off"
            : "readonly",
      ]),
    ),
    envs: {},
  });
  configuredGlobals.set(config, options);
  return options;
}

function disableDirectivesFor(sourceCode) {
  let directives;
  return () => {
    if (directives === undefined) {
      const compatible = new SourceCode({
        text: sourceCode.text,
        ast: sourceCode.ast,
        scopeManager: sourceCode.scopeManager,
        visitorKeys: sourceCode.visitorKeys,
      });
      directives = compatible.getDisableDirectives();
    }
    return directives;
  };
}

function registrationFor(rules) {
  return JSON.stringify(
    [...rules].map(([id, rule]) => {
      if (!ruleIdentities.has(rule))
        ruleIdentities.set(rule, nextRuleIdentity++);
      return [id, ruleIdentities.get(rule)];
    }),
  );
}

// Where a rule's adapted context and per-file sourceCode keep their values.
const S_FILE = Symbol("lintrs context file");
const S_OPTIONS = Symbol("lintrs context options");
const S_REPORT = Symbol("lintrs context report");
const SC_BASE = Symbol("lintrs sourceCode base");
const SC_SERVICES = Symbol("lintrs sourceCode services");
const SC_DIRECTIVES = Symbol("lintrs sourceCode directives");

function dispatcherFor(index, meta) {
  return {
    meta,
    create(context) {
      const createRule = activeRules?.[index];
      if (createRule === undefined)
        throw new Error(`No active rule for r${index}`);
      return createRule(context);
    },
  };
}

function compareMessages(a, b) {
  return a.line - b.line || a.column - b.column;
}

function mergeFixes(fixes, text) {
  if (fixes === null || fixes === undefined || fixes.length === 0)
    return undefined;
  const sorted = [...fixes].sort((a, b) => a.start - b.start || a.end - b.end);
  const start = sorted[0].start;
  let end = start;
  let replacement = "";
  for (const fix of sorted) {
    if (fix.start < end) throw new Error("Rule returned overlapping fixes");
    replacement += text.slice(end, fix.start) + fix.text;
    end = fix.end;
  }
  return { range: [start, end], text: replacement };
}

function collectSuggestionData(descriptor, data) {
  if (descriptor.suggest === undefined || descriptor.suggest === null)
    return descriptor;
  return {
    ...descriptor,
    suggest: descriptor.suggest.map(suggestion => {
      if (typeof suggestion.fix !== "function") return suggestion;
      return {
        ...suggestion,
        fix(fixer) {
          const value = suggestion.fix.call(suggestion, fixer);
          if (!value) return value;
          if (Symbol.iterator in value) {
            const fixes = [...value];
            if (fixes.some(Boolean)) data.push(suggestion.data);
            return fixes;
          }
          data.push(suggestion.data);
          return value;
        },
      };
    }),
  };
}

function positions(text) {
  const starts = [0];
  if (
    text.indexOf("\r") === -1 &&
    text.indexOf("\u2028") === -1 &&
    text.indexOf("\u2029") === -1
  ) {
    let pos = 0;
    while ((pos = text.indexOf("\n", pos)) !== -1) {
      starts.push(++pos);
    }
  } else {
    const len = text.length;
    for (let i = 0; i < len; i++) {
      const ch = text.charCodeAt(i);
      if (ch === 10) {
        starts.push(i + 1);
      } else if (ch === 13) {
        if (i + 1 < len && text.charCodeAt(i + 1) === 10) i++;
        starts.push(i + 1);
      } else if (ch === 0x2028 || ch === 0x2029) {
        starts.push(i + 1);
      }
    }
  }
  return offset => {
    let lo = 0;
    let hi = starts.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid;
    }
    return { line: lo + 1, column: offset - starts[lo] + 1 };
  };
}

// A position lookup for `text`, built on first use: most files report
// nothing and never need one.
function lazyPositions(text) {
  let lookup;
  return offset => (lookup ??= positions(text))(offset);
}

// Finalizing a file (src/host.rs) reads its comments only for directives,
// inline configuration and `exported`, which all contain one of these words or
// a configured directive prefix, and uses its text as `source` only when it
// has problems (and `keepSource` is enabled). A file with neither is sent
// without its text.
const directiveWords = /eslint|global|exported/u;
function textMayHaveDirectives(text, prefixes) {
  if (directiveWords.test(text)) return true;
  for (let i = 0; i < prefixes.length; i++)
    if (text.includes(prefixes[i])) return true;
  return false;
}
function commentsMayHaveDirectives(comments, prefixes) {
  for (let i = 0; i < comments.length; i++) {
    const value = comments[i].value;
    if (directiveWords.test(value)) return true;
    for (let j = 0; j < prefixes.length; j++)
      if (value.includes(prefixes[j])) return true;
  }
  return false;
}
function finalizeText(text, messages, prefixes, keepSource = true) {
  return (keepSource && messages.length > 0) ||
    textMayHaveDirectives(text, prefixes)
    ? text
    : "";
}

// ESLint's getShorthandName (lib/shared/naming.js) for the
// `eslint-plugin` prefix, which names a rule's replacement plugin in
// usedDeprecatedRules: `@scope/eslint-plugin` is `@scope`,
// `@scope/eslint-plugin-x` is `@scope/x` and `eslint-plugin-x` is `x`.
function pluginShorthand(name) {
  if (name[0] === "@") {
    const match =
      /^(@[^/]+)\/eslint-plugin$/u.exec(name) ??
      /^(@[^/]+)\/eslint-plugin-(.+)$/u.exec(name);
    if (match !== null)
      return match[2] === undefined ? match[1] : `${match[1]}/${match[2]}`;
  } else if (name.startsWith("eslint-plugin-")) {
    return name.slice("eslint-plugin-".length);
  }
  return name;
}

function deprecatedRules(config, rules) {
  return Object.entries(config.rules ?? {}).flatMap(([ruleId, setting]) => {
    const meta = rules.get(ruleId)?.meta;
    if (setting[0] === 0 || !meta?.deprecated) return [];
    if (typeof meta.deprecated !== "object")
      return [{ ruleId, replacedBy: meta.replacedBy ?? [] }];
    return [
      {
        ruleId,
        replacedBy: (meta.deprecated.replacedBy ?? []).map(replacement => {
          const plugin = replacement.plugin?.name;
          const prefix =
            plugin === undefined ? "" : `${pluginShorthand(plugin)}/`;
          return `${prefix}${replacement.rule?.name ?? ""}`;
        }),
        info: meta.deprecated,
      },
    ];
  });
}

// oxlint's JS plugin runtime (vendor/oxlint-runtime) and lintrs's binding,
// whose Rust parses files into the raw-transfer buffers the runtime reads
// (src/raw_transfer.rs). Loaded on first use, once per thread, and checked to
// agree on the memory layout: the runtime is built for one oxc release, and
// the binding must lay the AST out as that release does.
let jsRuntime;
async function loadJsRuntime() {
  if (jsRuntime !== undefined) return jsRuntime;
  const missing = reason =>
    new Error(
      `JavaScript rules need lintrs's native binding (lib/liblintrs.node), ` +
        `which npm installs and release archives include; in a checkout, ` +
        `run npm run build:native. ${reason}`,
    );
  let path = process.env.LINTRS_IN_PROCESS_BINDING;
  if (path === undefined)
    try {
      path = nativeBinding();
    } catch (cause) {
      throw missing(cause.message);
    }
  if (!isAbsolute(path))
    throw new Error(
      "LINTRS_IN_PROCESS_BINDING must name an absolute .node file",
    );
  if (!existsSync(path)) throw missing(`${path} does not exist.`);
  const binding = require(path);
  if (typeof binding.rawParse !== "function")
    throw new Error(
      `${path} cannot parse for JavaScript rules; rebuild it with npm run build:native`,
    );
  const runtime = await import("../vendor/oxlint-runtime/runtime.js");
  const { oxc, constants, parserBuffers, sharedEnvPool } = JSON.parse(
    binding.rawTransferLayout(),
  );
  const mismatched = Object.entries(constants)
    .filter(([name, value]) => runtime[name] !== value)
    .map(([name, value]) => `${name} ${value} != ${runtime[name]}`);
  if (mismatched.length > 0)
    throw new Error(
      `${path} (oxc ${oxc}) lays out ASTs differently than the vendored ` +
        `oxlint runtime reads them: ${mismatched.join(", ")}`,
    );
  // Helper modes (finalizing, inline comments) then run in this process
  // too: forking once a parser holds raw-transfer buffers fails on Linux.
  useEngineBinding(binding);
  jsRuntime = {
    binding,
    runtime,
    parserBuffers,
    sharedEnvPool: sharedEnvPool === true,
  };
  return jsRuntime;
}

// JavaScript parsers (espree, ESLint's default, and the parsers built on it
// or on Babel's) reject a file with an early error, such as a redeclared
// `let` or `break` outside a loop, so ESLint reports a parsing error for it.
// typescript-eslint's parser leaves them to TypeScript's checker and to
// rules, so ESLint lints such a file.
function reportsEarlyErrors(config) {
  const name = config.languageOptions?.parser?.meta?.name;
  return (
    name !== "typescript-eslint/parser" && name !== "@typescript-eslint/parser"
  );
}

function withoutBOM(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// ESLint's result for a file its parser rejects: the fatal parsing error and
// nothing else, since no rule or directive applies. `text` is the file's.
function parseFailure(filePath, text, config, rules, message, location = {}) {
  return {
    filePath,
    text: withoutBOM(text),
    hasBOM: text.charCodeAt(0) === 0xfeff,
    messages: [
      {
        ruleId: null,
        severity: 2,
        message,
        ...location,
        nodeType: null,
        fatal: true,
      },
    ],
    usedDeprecatedRules: deprecatedRules(config, rules),
    noInlineConfig: false,
    reportUnusedDisableDirectives: 0,
    reportUnusedInlineConfigs: 0,
    skippedRules: [],
    parseFailed: true,
  };
}

/** The files lintrs lints: JavaScript, TypeScript and GraphQL sources. */
const LINTABLE_FILE = /\.(?:[cm]?[jt]sx?|graphql)$/u;

const symlinkError = path =>
  new Error(`Symlink discovery is not implemented: ${path}`);

/** ESLint's NoFilesFoundError, with the text its CLI prints for it
 * (messages/file-not-found.js). */
export class NoFilesFoundError extends Error {
  constructor(pattern) {
    super(
      `No files matching the pattern "${pattern}" were found.\nPlease check for typing mistakes in the pattern.`,
    );
    this.messageTemplate = "file-not-found";
    this.messageData = { pattern, globDisabled: false };
  }
}

/** ESLint's AllFilesIgnoredError, with the text its CLI prints for it
 * (messages/all-matched-files-ignored.js). */
export class AllFilesIgnoredError extends Error {
  constructor(pattern) {
    super(
      `You are linting "${pattern}", but all of the files matching the glob pattern "${pattern}" are ignored.

If you don't want to lint these files, remove the pattern "${pattern}" from the list of arguments passed to ESLint.

If you do want to lint these files, explicitly list one or more of the files from this glob that you'd like to lint to see more details about why they are ignored.

  * If the file is ignored because of a matching ignore pattern, check global ignores in your config file.
    https://eslint.org/docs/latest/use/configure/ignore

  * If the file is ignored because no matching configuration was supplied, check file patterns in your config file.
    https://eslint.org/docs/latest/use/configure/configuration-files#specifying-files-with-arbitrary-extensions

  * If the file is ignored because it is located outside of the base path, change the location of your config file to be in a parent directory.`,
    );
    this.messageTemplate = "all-matched-files-ignored";
    this.messageData = { pattern };
  }
}

const ignoreResults = new WeakSet();

/** Whether `result` is an ignore result (`createIgnoreResult`): a file that
 * was not linted, so `--files-report` leaves it out. */
export function isIgnoreResult(result) {
  return ignoreResults.has(result);
}

/** ESLint's `createIgnoreResult` (eslint-helpers.js): the one-warning result
 * for an explicitly given file that is not linted, by `configStatus`
 * ("ignored", "external" or "unconfigured"). */
export function createIgnoreResult(filePath, cwd, configStatus) {
  let message;
  if (configStatus === "external")
    message = "File ignored because outside of base path.";
  else if (configStatus === "unconfigured")
    message = "File ignored because no matching configuration was supplied.";
  else if (dirname(relative(cwd, filePath)).split(sep).includes("node_modules"))
    message =
      'File ignored by default because it is located under the node_modules directory. Use ignore pattern "!**/node_modules/" to disable file ignore settings or use "--no-warn-ignored" to suppress this warning.';
  else
    message =
      'File ignored because of a matching ignore pattern. Use "--no-ignore" to disable file ignore settings or use "--no-warn-ignored" to suppress this warning.';
  const result = {
    filePath,
    messages: [
      { ruleId: null, fatal: false, severity: 1, message, nodeType: null },
    ],
    suppressedMessages: [],
    errorCount: 0,
    warningCount: 1,
    fatalErrorCount: 0,
    fixableErrorCount: 0,
    fixableWarningCount: 0,
    usedDeprecatedRules: [],
  };
  ignoreResults.add(result);
  return result;
}

/** Whether `directory` holds anything but directories, at any depth,
 * ignores aside: ESLint's `globMatch`, which tells an all-ignored directory
 * from one with no files. */
function containsFile(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) return true;
    if (containsFile(join(directory, entry.name))) return true;
  }
  return false;
}

/**
 * ESLint's file selection (eslint-helpers.js `findFiles` and the ignore
 * results of `lintFile`), for paths relative to `cwd`:
 *
 * - an existing file is linted when a config applies to it; otherwise,
 *   with `warnIgnored`, it gets an ignore result (`ignored`);
 * - a directory yields the lintable files under it, outside ignored
 *   directories; with `errorOnUnmatchedPattern`, one where no config applies
 *   to any of them fails with AllFilesIgnoredError when it holds any file,
 *   or NoFilesFoundError when it holds none;
 * - a missing path fails with NoFilesFoundError under
 *   `errorOnUnmatchedPattern`, before any directory is searched.
 *
 * `files` are sorted candidates: files found in directories, and explicit
 * files without `warnIgnored`, are not all configured. The host skips those
 * (`selectFiles`), so that work is not done serially here. A path
 * `textOverrides` has text for is a file even when it is not on disk (an
 * unsaved buffer). Symlinks are not followed: one fails the run. `ignored`
 * holds the ignore results, in path order.
 */
export function findFiles(
  paths,
  configs,
  {
    cwd = process.cwd(),
    textOverrides,
    warnIgnored = true,
    errorOnUnmatchedPattern = true,
  } = {},
) {
  const explicit = [];
  const missing = [];
  // Directories to search with the patterns naming them, the working
  // directory first as in ESLint, which reports its failures in this order.
  const searches = new Map([[resolve(cwd), []]]);
  for (const pattern of paths) {
    const filePath = resolve(cwd, pattern);
    if (textOverrides?.has(filePath)) {
      explicit.push(filePath);
      continue;
    }
    let stat;
    try {
      stat = lstatSync(filePath);
    } catch {
      missing.push(pattern.replace(/\\/gu, "/"));
      continue;
    }
    if (stat.isSymbolicLink()) throw symlinkError(filePath);
    if (stat.isFile()) explicit.push(filePath);
    else if (stat.isDirectory()) {
      const patterns = searches.get(filePath);
      if (patterns === undefined)
        searches.set(filePath, [pattern.replace(/\\/gu, "/")]);
      else patterns.push(pattern.replace(/\\/gu, "/"));
    }
  }
  if (errorOnUnmatchedPattern && missing.length > 0)
    throw new NoFilesFoundError(missing[0]);

  const files = new Set();
  // Whether a config applies to any file found so far in this search; only
  // looked for until one does, and only to tell an unmatched pattern.
  let matched;
  const visit = path => {
    if (configs.isDirectoryIgnored(path)) return;
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      const stat =
        entry.isFile() || entry.isDirectory() || entry.isSymbolicLink()
          ? entry
          : lstatSync(child);
      if (stat.isSymbolicLink()) throw symlinkError(child);
      if (stat.isDirectory()) visit(child);
      else if (stat.isFile() && LINTABLE_FILE.test(child)) {
        files.add(child);
        matched ||=
          typeof configs.getConfigStatus === "function"
            ? configs.getConfigStatus(child) === "matched"
            : configs.getConfig(child) !== undefined;
      }
    }
  };
  for (const [directory, patterns] of searches) {
    if (patterns.length === 0) continue;
    matched = !errorOnUnmatchedPattern;
    visit(directory);
    if (!matched)
      throw containsFile(directory)
        ? new AllFilesIgnoredError(patterns[0])
        : new NoFilesFoundError(patterns[0]);
  }

  if (warnIgnored && explicit.length > 0) prematchFiles(configs, explicit);
  const ignored = new Map();
  for (const filePath of explicit) {
    if (!warnIgnored) {
      if (LINTABLE_FILE.test(filePath)) files.add(filePath);
      continue;
    }
    const status =
      typeof configs.getConfigStatus === "function"
        ? configs.getConfigStatus(filePath)
        : configs.getConfig(filePath) === undefined
          ? "unconfigured"
          : "matched";
    if (status !== "matched") {
      if (!ignored.has(filePath))
        ignored.set(filePath, createIgnoreResult(filePath, cwd, status));
    } else if (LINTABLE_FILE.test(filePath)) {
      files.add(filePath);
    } else {
      configs.getConfig(filePath);
    }
  }
  return {
    files: [...files].sort(),
    ignored: [...ignored.keys()].sort().map(file => ignored.get(file)),
  };
}

/**
 * Discovers files like `findFiles`, scoping `loadedConfig` to the candidate
 * file set BEFORE running `warnIgnored` / directory-match checks whenever at
 * most one directory search is active. Returns `{ files, ignored, scopedConfig }`,
 * where `scopedConfig` is non-undefined when `files` equals the exact candidate
 * set already passed to `scopeFn` (so callers can reuse `scopedConfig` and its
 * recorded file matches without scoping or matching a second time).
 */
export async function discoverFilesForLint(
  paths,
  loadedConfig,
  scopeFn,
  {
    cwd = process.cwd(),
    textOverrides,
    warnIgnored = true,
    errorOnUnmatchedPattern = true,
    profile,
  } = {},
) {
  const { configs } = loadedConfig;
  const phase = (name, fn) => (profile ? profile.phase(name, fn) : fn());
  const scan = () => {
    const explicit = [];
    const missing = [];
    const searches = new Map([[resolve(cwd), []]]);
    for (const pattern of paths) {
      const filePath = resolve(cwd, pattern);
      if (textOverrides?.has(filePath)) {
        explicit.push(filePath);
        continue;
      }
      let stat;
      try {
        stat = lstatSync(filePath);
      } catch {
        missing.push(pattern.replace(/\\/gu, "/"));
        continue;
      }
      if (stat.isSymbolicLink()) throw symlinkError(filePath);
      if (stat.isFile()) explicit.push(filePath);
      else if (stat.isDirectory()) {
        const patterns = searches.get(filePath);
        if (patterns === undefined)
          searches.set(filePath, [pattern.replace(/\\/gu, "/")]);
        else patterns.push(pattern.replace(/\\/gu, "/"));
      }
    }
    const activeSearches = [...searches.entries()].filter(
      ([, patterns]) => patterns.length > 0,
    );
    if (activeSearches.length > 1) {
      return { fallback: true };
    }
    if (errorOnUnmatchedPattern && missing.length > 0)
      throw new NoFilesFoundError(missing[0]);

    const dirCandidates = [];
    if (activeSearches.length === 1) {
      const [directory] = activeSearches[0];
      const visit = dirPath => {
        if (configs.isDirectoryIgnored(dirPath)) return;
        for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
          const child = join(dirPath, entry.name);
          const stat =
            entry.isFile() || entry.isDirectory() || entry.isSymbolicLink()
              ? entry
              : lstatSync(child);
          if (stat.isSymbolicLink()) throw symlinkError(child);
          if (stat.isDirectory()) visit(child);
          else if (stat.isFile() && LINTABLE_FILE.test(child)) {
            dirCandidates.push(child);
          }
        }
      };
      visit(directory);
    }
    const uniqueCandidates = new Set(dirCandidates);
    for (const filePath of explicit) uniqueCandidates.add(filePath);
    return {
      fallback: false,
      explicit,
      activeSearches,
      dirCandidates,
      allCandidates: [...uniqueCandidates],
    };
  };

  const scanned = phase("File discovery", scan);
  if (scanned.fallback) {
    const result = phase("File discovery", () =>
      findFiles(paths, configs, {
        cwd,
        textOverrides,
        warnIgnored,
        errorOnUnmatchedPattern,
      }),
    );
    return { ...result, scopedConfig: undefined };
  }
  if (
    !warnIgnored &&
    (scanned.activeSearches.length === 0 || !errorOnUnmatchedPattern)
  ) {
    return {
      files: scanned.allCandidates
        .filter(filePath => LINTABLE_FILE.test(filePath))
        .sort(),
      ignored: [],
      candidateScopedConfig: undefined,
      scopedConfig: undefined,
    };
  }

  const scopedConfig =
    scanned.allCandidates.length > 0
      ? await (profile?.phaseAsync("Configuration scoping", () =>
          scopeFn(loadedConfig, scanned.allCandidates),
        ) ?? scopeFn(loadedConfig, scanned.allCandidates))
      : undefined;
  const activeConfigs = (scopedConfig ?? loadedConfig).configs;

  const finish = () => {
    if (warnIgnored && scanned.explicit.length > 0) {
      prematchFiles(activeConfigs, scanned.explicit);
    }
    const files = new Set();
    if (scanned.activeSearches.length === 1) {
      const [directory, patterns] = scanned.activeSearches[0];
      let matched = !errorOnUnmatchedPattern;
      for (const child of scanned.dirCandidates) {
        files.add(child);
        matched ||=
          typeof activeConfigs.getConfigStatus === "function"
            ? activeConfigs.getConfigStatus(child) === "matched"
            : activeConfigs.getConfig(child) !== undefined;
      }
      if (!matched)
        throw containsFile(directory)
          ? new AllFilesIgnoredError(patterns[0])
          : new NoFilesFoundError(patterns[0]);
    }

    const ignored = new Map();
    for (const filePath of scanned.explicit) {
      if (!warnIgnored) {
        if (LINTABLE_FILE.test(filePath)) files.add(filePath);
        continue;
      }
      const status =
        typeof activeConfigs.getConfigStatus === "function"
          ? activeConfigs.getConfigStatus(filePath)
          : activeConfigs.getConfig(filePath) === undefined
            ? "unconfigured"
            : "matched";
      if (status !== "matched") {
        if (!ignored.has(filePath))
          ignored.set(filePath, createIgnoreResult(filePath, cwd, status));
      } else if (LINTABLE_FILE.test(filePath)) {
        files.add(filePath);
      } else {
        activeConfigs.getConfig(filePath);
      }
    }
    return {
      files: [...files].sort(),
      ignored: [...ignored.keys()].sort().map(file => ignored.get(file)),
    };
  };

  const { files, ignored } = phase("File discovery", finish);
  return {
    files,
    ignored,
    candidateScopedConfig: scopedConfig,
    scopedConfig:
      scopedConfig !== undefined &&
      files.length === scanned.allCandidates.length
        ? scopedConfig
        : undefined,
  };
}

/** The configured lintable files under `paths`, for a host run given its
 * paths directly: as `findFiles`, without ignore results, and with an empty
 * selection an error unless `allowEmpty`. */
export function selectFiles(
  paths,
  configs,
  { allowEmpty = false, textOverrides, prevalidated = false } = {},
) {
  const candidates = prevalidated
    ? paths
    : findFiles(paths, configs, {
        textOverrides,
        warnIgnored: false,
        errorOnUnmatchedPattern: !allowEmpty,
      }).files;
  prematchFiles(configs, candidates);
  const hasFastStatus = typeof configs.getConfigStatus === "function";
  const files = candidates.filter(file =>
    hasFastStatus
      ? configs.getConfigStatus(file) === "matched"
      : configs.getConfig(file) !== undefined,
  );
  if (!allowEmpty && files.length === 0)
    throw new Error("No configured files selected");
  return files;
}

// ESLint's code-path events (onCodePathStart, onCodePathSegmentLoop,
// onUnreachableCodePathSegmentStart, ...) pass more than a node, so their
// wrappers forward every argument; no AST selector starts with on + capital.
const CODE_PATH_EVENT = /^on[A-Z]/u;

// Native-only files a work-stealing thread may hold claimed but unlinted
// before it claims more.
const NATIVE_BACKLOG = 32;

/** `--require-native`: the enabled rules of `entries` (`[file, config]`,
 * configs after inline settings and rule filtering) that native code cannot
 * run, across every file, as one error; GraphQL files run no native rules. */
export function checkRequireNative(entries, rules) {
  const unsupported = new Set();
  for (const [file, config] of entries)
    for (const [id, setting] of Object.entries(config?.rules ?? {})) {
      if ((setting[0] ?? 0) === 0) continue;
      if (
        file.endsWith(".graphql") ||
        rules.get(id)?.meta?.lintrs?.native !== true
      )
        unsupported.add(id);
    }
  if (unsupported.size > 0)
    throw new Error(
      `--require-native cannot run ${unsupported.size} rule(s):\n${[...unsupported].sort().join("\n")}`,
    );
}

export async function runHost({
  configPath,
  paths,
  nextBatch,
  quiet = false,
  fixQuiet = quiet,
  requireNative = false,
  noInlineConfig = false,
  fix = false,
  fixDryRun = false,
  fixType,
  services,
  loadedConfig,
  inlineOverrides,
  inlineSources,
  finalizer,
  keepSource = true,
  isAborted,
  // With `nextBatch`: called after each claimed file is linted.
  afterFile,
  sharedProjects,
  resolvedNativeLibraries,
  allowMultipleRegistrations = false,
  textOverrides,
  allowEmpty = false,
  prevalidatedPaths = false,
}) {
  const isFixing = Boolean(fix || fixDryRun);
  // The text of every file the caller holds in memory (an editor's unsaved
  // buffer), by absolute path: it is linted instead of the file on disk, by
  // the parser, inline configuration, type information and every other
  // reader of the file. An autofix pass sets its file's text here too.
  const sources =
    isFixing || textOverrides?.size > 0 ? new Map(textOverrides) : undefined;
  // A file's text as linted, with any BOM.
  const readSource = filePath =>
    sources?.get(filePath) ?? readFileSync(filePath, "utf8");
  const profile = profiler();
  const loaded = loadedConfig ?? (await loadConfig(configPath));
  const {
    configs: baseConfigs,
    ruleFilter,
    rules,
    knownRules,
    root,
    lookupRule,
    isKnownRule,
    needsLookup,
  } = loaded;
  // The rules this run owns: --quiet and the config's ruleFilter, applied
  // after inline configuration. Skipped rules are off in every config the
  // run sees, so nothing below checks --quiet for rule selection.
  const selectRule = ruleFilterFor({ quiet, ruleFilter });
  const filter = createConfigFilter(rules, selectRule, lookupRule);
  const dynamic = nextBatch !== undefined;
  let configs = baseConfigs;
  let files = [];
  let inlineSourcesMap;
  if (dynamic) {
    inlineSourcesMap = new Map(
      (inlineSources ?? []).map(source => [source.filePath, source]),
    );
    const inlineRuleIds =
      inlineSourcesMap.size > 0
        ? new Set(collectInlineRuleIds(inlineSources))
        : undefined;
    setLazySelectRule(baseConfigs, selectRule, inlineRuleIds);
    // A thread cannot know which files it will claim, so it registers the
    // rules of every config entry that may apply to the run's files, without
    // evaluating other threads' file configs.
    resolveRules(loaded, baseConfigs, {
      entries: true,
      selectRule,
      inlineRuleIds,
    });
    if (inlineRuleIds !== undefined && lookupRule !== undefined) {
      for (const id of inlineRuleIds) {
        if (rules.has(id)) continue;
        const rule = lookupRule(id);
        if (rule !== undefined && typeof rule.create === "function")
          rules.set(id, rule);
      }
    }
  } else {
    setLazySelectRule(configs, selectRule);
    const select = () =>
      selectFiles(paths, configs, {
        allowEmpty,
        textOverrides: sources,
        prevalidated: prevalidatedPaths,
      });
    files = profile?.phase("File configuration", select) ?? select();
    // `allowEmpty`: an ignored file (an editor's) lints to no results.
    if (files.length === 0)
      return finalizer === undefined
        ? { files: [], selectedCount: 0, knownRules, root }
        : {
            finalized: true,
            hasIllFormedFix: false,
            count: 0,
            selectedCount: 0,
            knownRules,
            root,
          };
    resolveRules(
      loaded,
      files.map(file => configs.getConfig(file)),
      { selectRule },
    );
    const overrides = noInlineConfig
      ? new Map()
      : (inlineOverrides ??
        profile?.phase("Inline configuration", () =>
          inlineConfigs(files, configs, rules, undefined, sources),
        ) ??
        inlineConfigs(files, configs, rules, undefined, sources));
    if (overrides.size > 0)
      configs = {
        getConfig: file => overrides.get(file) ?? baseConfigs.getConfig(file),
      };
    if (selectRule !== undefined) {
      const original = configs;
      configs = { getConfig: file => filter(original.getConfig(file)) };
    }
    if (requireNative)
      checkRequireNative(
        files.map(file => [file, configs.getConfig(file)]),
        rules,
      );
  }
  // The finalizer knows the core rules. A plugin rule is looked up only when
  // a directive comment names it, in the file's own plugins, as ESLint's
  // `ruleMapper` does; the file's known ones go with it.
  const coreRules = new Set(knownRules);
  const isDirectiveRule = id =>
    coreRules.has(id) || (isKnownRule?.(id) ?? false);
  const directiveRulesFor = (entry, config) => {
    if (entry.skipComments || isKnownRule === undefined) return;
    // A cheap scan of the text finds every ID a directive may name, and IDs
    // inside strings too; when one would need a plugin's rules read, the IDs
    // come from the parsed comments instead, so only real directives load a
    // plugin.
    let ids = [...directiveRuleIds(entry.text)].filter(
      id => !coreRules.has(id),
    );
    if (ids.length === 0) return;
    if (ids.some(id => needsLookup(id, config)))
      ids = JSON.parse(
        hostCommand(
          "directive-rule-ids",
          JSON.stringify({ filePath: entry.filePath, text: entry.text }),
          16 * 1024 * 1024,
        ),
      );
    const known = ids.filter(
      id => !coreRules.has(id) && isKnownRule(id, config),
    );
    if (known.length > 0) entry.knownRules = known;
  };
  const scriptFiles = dynamic
    ? []
    : files.filter(file => !file.endsWith(".graphql"));
  const graphqlFiles = dynamic
    ? []
    : files.filter(file => file.endsWith(".graphql"));
  const registrationId = registrationFor(rules);
  const output = [];
  const failures = [];
  let current;
  let lintedCount = 0;
  let hasIllFormedFix = false;
  // The last linted file's stats, for LINTRS_TRACE.
  const trace = tracer();
  let lastFileBytes = 0;
  let lastFilePath;
  let lastFileMessages = 0;
  const finalizerDropsClean =
    finalizer !== undefined &&
    typeof finalizer.dropsClean === "function" &&
    finalizer.dropsClean() === true;
  const finalizerSupportsCleanBatch =
    finalizer !== undefined && typeof finalizer.pushCleanBatch === "function";
  const cleanPathBatch = [];
  const flushCleanPaths = () => {
    if (cleanPathBatch.length === 0) return;
    finalizer.pushCleanBatch(cleanPathBatch);
    cleanPathBatch.length = 0;
  };
  const finalizerBatch = [];
  let finalizerBatchBytes = 0;
  const flushFinalizer = () => {
    flushCleanPaths();
    if (finalizerBatch.length === 0) return;
    finalizer.pushBatch(JSON.stringify(finalizerBatch));
    finalizerBatch.length = 0;
    finalizerBatchBytes = 0;
  };
  const shouldFix = isFixing
    ? createFixPredicate({
        quiet: fixQuiet,
        fixTypes: fixType,
        getRule: id => rules.get(id) ?? lookupRule?.(id),
      })
    : false;
  // A file's result as finalizing it in Rust gives, for an autofix pass:
  // directives applied, messages in ESLint's order. Without directive
  // comments it is built here, sorted as `finalize_file` sorts.
  const finalizeOne = (config, entry) => {
    if (noInlineConfig) entry.skipComments = true;
    if (entry.messages.length > 1) entry.messages.sort(compareMessages);
    const prefixes = entry.filePath.endsWith(".graphql")
      ? []
      : (entry.directivePrefixes ?? []);
    if (
      entry.parseFailed ||
      entry.skipComments === true ||
      !textMayHaveDirectives(entry.text, prefixes)
    ) {
      const suppressedMessages = entry.messages.filter(
        message => message.suppressions !== undefined,
      );
      return buildLintResult({
        filePath: entry.filePath,
        text: entry.text,
        hasBOM: entry.hasBOM === true,
        messages:
          suppressedMessages.length === 0
            ? entry.messages
            : entry.messages.filter(
                message => message.suppressions === undefined,
              ),
        suppressedMessages,
        usedDeprecatedRules: entry.usedDeprecatedRules,
        keepSource,
      });
    }
    directiveRulesFor(entry, config);
    // In process (see loadJsRuntime): a parser may hold its buffers.
    return finalizeHost({ files: [entry], knownRules, root })[0];
  };
  const emitFor = (config, entry) => {
    directiveRulesFor(entry, config);
    emit(entry);
  };
  const emit = entry => {
    lintedCount++;
    lastFilePath = entry.filePath;
    lastFileMessages = entry.messages.length;
    if (finalizer !== undefined) {
      if (
        entry.messages.length === 0 &&
        entry.skipComments === true &&
        !entry.parseFailed &&
        entry.usedDeprecatedRules.length === 0
      ) {
        if (finalizerDropsClean) return;
        if (finalizerSupportsCleanBatch) {
          cleanPathBatch.push(entry.filePath);
          if (cleanPathBatch.length >= 128) flushCleanPaths();
          return;
        }
      }
      if (entry.messages.length > 0 && encodeIllFormedFixes(entry.messages))
        hasIllFormedFix = true;
      finalizerBatch.push(entry);
      finalizerBatchBytes += entry.text.length;
      if (finalizerBatch.length >= 32 || finalizerBatchBytes >= 256 * 1024)
        flushFinalizer();
    } else {
      output.push(entry);
    }
  };
  const registeredIds = new Map();
  const wrappedRules = new Array(rules.size);
  const slotWrappedRules = [];
  const jsRuleEntries = [];
  const jsRuleSlots = [];
  const nativeRules = new Map();
  const getCwd = () => root;
  let FileSourceCode;
  let fileSourceCodeBase;
  const buildSourceCode = base => {
    if (fileSourceCodeBase !== base) {
      fileSourceCodeBase = base;
      const proto = Object.create(base, {
        getDisableDirectives: {
          get() {
            let fn = this[SC_DIRECTIVES];
            if (fn === undefined) {
              fn = disableDirectivesFor(this[SC_BASE]);
              this[SC_DIRECTIVES] = fn;
            }
            return fn;
          },
        },
        ...(services === undefined
          ? {}
          : {
              parserServices: {
                get() {
                  return this[SC_SERVICES];
                },
              },
            }),
      });
      FileSourceCode = function FileSourceCode(rawBase, parserServices) {
        this[SC_BASE] = rawBase;
        this[SC_SERVICES] = parserServices;
        this[SC_DIRECTIVES] = undefined;
      };
      FileSourceCode.prototype = proto;
    }
    const parserServices =
      services === undefined
        ? undefined
        : (current.services ??= profile
            ? profile.phase("Type services setup", () =>
                services(current.filePath, base, current.config),
              )
            : services(current.filePath, base, current.config));
    return new FileSourceCode(base, parserServices);
  };
  // Sets up `rule` as `id`, at `index` of `wrappedRules`: a native rule, or
  // a JavaScript rule with its runtime slot and adapted context.
  const addRule = (index, id, rule) => {
    if (rule.meta?.lintrs?.native === true) {
      nativeRules.set(id, rule);
      return;
    }
    if (!ruleIdentities.has(rule)) ruleIdentities.set(rule, nextRuleIdentity++);
    const slotKey = `${id}\0${ruleIdentities.get(rule)}`;
    jsRuleEntries.push([index, id]);
    jsRuleSlots.push([index, id, rule, slotKey]);
    // ESLint gives each rule a new context for every file. Its constant part
    // lives on a prototype built once per runtime context (the runtime keeps
    // one per rule); each file's context is an instance over it with inline
    // symbol slots so a context kept past its file still answers for that file.
    let AdaptedContext;
    let prototypeContext;
    let reportWarn;
    let reportError;
    let within;
    let enterRule;
    let exitRule;
    let withinServices;
    let withinReady = false;
    wrappedRules[index] = function create(context) {
      const ruleSetting = current.cached.ruleSettings[index];
      if (ruleSetting === undefined) return {};
      const { severity, options } = ruleSetting;
      if (!current.normalized) {
        if (
          // `linterOptions.noInlineConfig` still reads the comments: each
          // one gets a warning that it has no effect.
          noInlineConfig &&
          !current.cached.handledInlineGlobals &&
          !isFixing &&
          !keepSource &&
          trace === undefined
        ) {
          current.deferredSourceCode = context.sourceCode;
          current.hasDirectiveComments = false;
        } else {
          // The file's buffer is reused once its rules ran; keep the text
          // the runtime decodes from it rather than reading the file again.
          const text = context.sourceCode.text;
          current.text = text;
          current.hasBOM = context.sourceCode.hasBOM === true;
          const prefixes = current.cached.prefixes;
          current.hasDirectiveComments =
            !noInlineConfig && textMayHaveDirectives(text, prefixes)
              ? commentsMayHaveDirectives(
                  context.sourceCode.getAllComments(),
                  prefixes,
                )
              : false;
          if (current.cached.handledInlineGlobals)
            applyInlineGlobals(context.sourceCode, current.config);
        }
        current.normalized = true;
      }
      const sourceCode = (current.sourceCode ??= buildSourceCode(
        context.sourceCode,
      ));
      if (prototypeContext !== context) {
        prototypeContext = context;
        const prototype = Object.create(context, {
          id: { value: id },
          options: {
            get() {
              return this[S_OPTIONS];
            },
          },
          report: {
            get() {
              return this[S_REPORT];
            },
          },
          settings: {
            get() {
              return this[S_FILE].settings;
            },
          },
          languageOptions: {
            get() {
              return this[S_FILE].languageOptions;
            },
          },
          parserOptions: {
            get() {
              return this[S_FILE].parserOptions;
            },
          },
          sourceCode: {
            get() {
              return this[S_FILE].sourceCode;
            },
          },
          getSourceCode: {
            get() {
              return this[S_FILE].getSourceCode;
            },
          },
          cwd: { value: root },
          getCwd: { value: getCwd },
        });
        AdaptedContext = function AdaptedContext(file, ruleOptions, report) {
          this[S_FILE] = file;
          this[S_OPTIONS] = ruleOptions;
          this[S_REPORT] = report;
        };
        AdaptedContext.prototype = prototype;
        const isValidLocPoint = pt =>
          pt !== null &&
          typeof pt === "object" &&
          Number.isInteger(pt.line) &&
          Number.isInteger(pt.column);
        const canReplaceRuntimeLoc = loc => {
          if (loc == null || typeof loc !== "object") return false;
          if (Object.hasOwn(loc, "start")) {
            return (
              isValidLocPoint(loc.start) &&
              (loc.end == null || isValidLocPoint(loc.end))
            );
          }
          return isValidLocPoint(loc);
        };
        const SAFE_RUNTIME_LOC = Object.freeze({ line: 1, column: 0 });
        const makeReport =
          level =>
          (descriptor, ...args) => {
            if (
              current.text === undefined &&
              current.deferredSourceCode !== undefined
            ) {
              current.text = current.deferredSourceCode.text;
              current.hasBOM = current.deferredSourceCode.hasBOM === true;
            }
            const suggestionData = [];
            let rawLoc;
            let runtimeDescriptor = collectSuggestionData(
              descriptor,
              suggestionData,
            );
            let runtimeArgs = args;
            if (args.length === 0) {
              if (
                runtimeDescriptor !== null &&
                typeof runtimeDescriptor === "object" &&
                Object.hasOwn(runtimeDescriptor, "loc") &&
                runtimeDescriptor.loc != null
              ) {
                rawLoc = runtimeDescriptor.loc;
                if (canReplaceRuntimeLoc(rawLoc)) {
                  runtimeDescriptor = {
                    ...runtimeDescriptor,
                    loc: SAFE_RUNTIME_LOC,
                  };
                }
              }
            } else if (typeof args[0] !== "string" && args[0] != null) {
              rawLoc = args[0];
              if (canReplaceRuntimeLoc(rawLoc)) {
                runtimeArgs = [SAFE_RUNTIME_LOC, ...args.slice(1)];
              }
            }
            context.report(runtimeDescriptor, ...runtimeArgs);
            current.reports.push({
              id,
              severity: level,
              nodeType: descriptor?.node?.type ?? descriptor?.type ?? null,
              loc: rawLoc,
              suggestionData,
            });
          };
        reportWarn = makeReport(1);
        reportError = makeReport(2);
      }
      const file = (current.contextFile ??= {
        settings: current.cached.settings,
        languageOptions: current.config.languageOptions,
        parserOptions: current.cached.parserOptions,
        sourceCode,
        getSourceCode: () => sourceCode,
      });
      const adapted = new AdaptedContext(
        file,
        // A fresh array for every file, as ESLint's Linter gives: a rule
        // that edits its options in place must not change later files'.
        options.slice(),
        severity === 2 ? reportError : reportWarn,
      );
      // Listeners run inside the access-plan scope (adaptive facts) and/or
      // a profiler rule frame (TIMING); without either, they run as is.
      // Services can be replaced during a run (typed ones created after
      // untyped ones), so `within` follows the services in use.
      if (!withinReady || withinServices !== services) {
        withinReady = true;
        withinServices = services;
        const withRule = services?.withRule;
        if (
          profile === undefined &&
          typeof services?.enterRule === "function" &&
          typeof services?.exitRule === "function"
        ) {
          enterRule = services.enterRule;
          exitRule = services.exitRule;
          within = undefined;
        } else {
          enterRule = undefined;
          exitRule = undefined;
          within =
            profile === undefined
              ? withRule === undefined
                ? undefined
                : fn => withRule(id, fn)
              : withRule === undefined
                ? fn => profile.rule(id, fn)
                : fn => profile.rule(id, () => withRule(id, fn));
        }
      }
      if (enterRule !== undefined) {
        let listeners;
        const prev = enterRule(id);
        try {
          listeners = rule.create(adapted);
        } finally {
          exitRule(prev);
        }
        const keys = Object.keys(listeners);
        if (keys.length === 0) return listeners;
        const wrapped = {};
        for (let k = 0; k < keys.length; k++) {
          const selector = keys[k];
          const listener = listeners[selector];
          if (typeof listener !== "function") {
            wrapped[selector] = listener;
            continue;
          }
          const isCodePath = CODE_PATH_EVENT.test(selector);
          wrapped[selector] = isCodePath
            ? function (...args) {
                const previous = enterRule(id);
                try {
                  return listener.apply(this, args);
                } finally {
                  exitRule(previous);
                }
              }
            : function (node) {
                const previous = enterRule(id);
                try {
                  return listener.call(this, node);
                } finally {
                  exitRule(previous);
                }
              };
        }
        return wrapped;
      }
      if (within === undefined) return rule.create(adapted);
      const listeners = within(() => rule.create(adapted));
      const keys = Object.keys(listeners);
      if (keys.length === 0) return listeners;
      const wrapped = {};
      for (let k = 0; k < keys.length; k++) {
        const selector = keys[k];
        const listener = listeners[selector];
        if (typeof listener !== "function") {
          wrapped[selector] = listener;
          continue;
        }
        const isCodePath = CODE_PATH_EVENT.test(selector);
        wrapped[selector] = isCodePath
          ? function (...args) {
              return within(() => listener.apply(this, args));
            }
          : function (node) {
              return within(() => listener.call(this, node));
            };
      }
      return wrapped;
    };
  };
  // The IDs of the rules set up so far: `rules` gains the rules a file's
  // inline configuration turns on as it is read.
  const addedIds = new Set();
  for (const [index, [id, rule]] of [...rules].entries()) {
    addedIds.add(id);
    addRule(index, id, rule);
  }
  const nativeSpecsFor = createNativeRulePreparer(
    nativeRules,
    resolvedNativeLibraries === undefined
      ? undefined
      : {
          resolveLibrary: createNativeLibraryResolver(
            undefined,
            resolvedNativeLibraries,
          ),
        },
  );
  const nativePayloads = new WeakMap();
  const nativeMessagesFor = (filePath, config, position, jsSkipped) => {
    const { specs, libraries } = nativeSpecsFor(config);
    if (specs.length === 0) return [];
    if (services?.runNative === undefined)
      throw new Error(
        `Native rules are enabled for ${filePath} but no type-service ` +
          "session can run them (the in-process binding is required)",
      );
    let payload = nativePayloads.get(specs);
    if (payload === undefined) {
      const severityById = new Map();
      const rules = specs.map(({ name, id, library, options, severity }) => {
        severityById.set(id, severity);
        return { name, id, library, options };
      });
      // A native rule reads types through its context, which nothing here can
      // see, so it is taken to need them unless its `meta` says otherwise.
      const typedRules = specs
        .map(({ id }) => id)
        .filter(
          id => nativeRules.get(id)?.meta?.docs?.requiresTypeChecking !== false,
        );
      payload = { rules, severityById, typedRules };
      nativePayloads.set(specs, payload);
    }
    const runNative = () =>
      services.runNative(filePath, {
        libraries,
        rules: payload.rules,
        typedRules: payload.typedRules,
        jsSkipped,
      });
    const diagnostics = profile
      ? profile.phase("Native rules (Rust)", runNative)
      : runNative();
    if (
      diagnostics === undefined ||
      diagnostics === null ||
      diagnostics.length === 0
    )
      return [];
    return diagnostics.map(diagnostic => {
      const location = nativeDiagnosticLocation(diagnostic, position);
      return {
        ruleId: diagnostic.ruleId,
        severity: payload.severityById.get(diagnostic.ruleId) ?? 2,
        message: diagnostic.message,
        ...location,
        nodeType: diagnostic.nodeType ?? null,
        ...(diagnostic.messageId === undefined
          ? {}
          : { messageId: diagnostic.messageId }),
        ...(diagnostic.fix === undefined || diagnostic.fix === null
          ? {}
          : {
              fix: {
                range: [diagnostic.fix.pos, diagnostic.fix.end],
                text: nativeFixText(diagnostic.fix),
              },
            }),
        ...((diagnostic.suggestions ?? []).length === 0
          ? {}
          : {
              suggestions: diagnostic.suggestions.map(suggestion => ({
                desc: suggestion.desc,
                ...(suggestion.messageId === undefined
                  ? {}
                  : { messageId: suggestion.messageId }),
                ...(suggestion.data === undefined
                  ? {}
                  : { data: suggestion.data }),
                fix: {
                  range: [suggestion.fix.pos, suggestion.fix.end],
                  text: nativeFixText(suggestion.fix),
                },
              })),
            }),
      };
    });
  };
  const configCache = new NativeWeakMap();
  const cachedConfig = config => {
    let entry = configCache.get(config);
    if (entry !== undefined) return entry;
    const ruleEntries = Object.entries(config.rules ?? {});
    const hasJsRules = ruleEntries.some(([ruleId, setting]) => {
      if (nativeRules.has(ruleId)) return false;
      return (setting[0] ?? 0) > 0;
    });
    entry = {
      hasJsRules,
      enabled: undefined,
      optionsIds: undefined,
      ruleSettings: undefined,
      settings: config.settings ?? {},
      parserOptions: config.languageOptions?.parserOptions ?? {},
      settingsJSON: undefined,
      globalsJSON: undefined,
      usedDeprecatedRules: undefined,
      prefixes: undefined,
      skippedRules: undefined,
      noInlineConfig: config.linterOptions?.noInlineConfig === true,
      handledInlineGlobals: hasInlineGlobals(config),
      reportUnusedDisableDirectives:
        config.linterOptions?.reportUnusedDisableDirectives ?? 1,
      reportUnusedInlineConfigs:
        config.linterOptions?.reportUnusedInlineConfigs ?? 0,
      sourceType: config.languageOptions?.sourceType ?? null,
      earlyErrors: reportsEarlyErrors(config),
    };
    configCache.set(config, entry);
    return entry;
  };
  const fileConfigs = new Map();
  let jsFiles = [];
  let nativeOnlyFiles = [];
  let binding;
  let runtime;
  let runtimeIds = [];
  let runtimeReady = false;
  let typedServicesReady = !dynamic || services !== undefined;
  let selectedCount = dynamic ? 0 : files.length;

  let servicesClosed = false;
  const closeServices = () => {
    if (!servicesClosed) {
      servicesClosed = true;
      services?.close?.();
    }
  };

  // Registers `slots` (of `jsRuleSlots`) with the runtime, each rule once
  // per thread, and makes them this run's.
  const registerSlots = slots => {
    const toRegister = [];
    for (const [, , rule, slotKey] of slots) {
      if (ruleSlots.has(slotKey)) continue;
      const slotIndex = nextSlotIndex++;
      toRegister.push([`r${slotIndex}`, slotIndex, rule.meta, slotKey]);
    }
    if (toRegister.length > 0) {
      const dispatchers = Object.fromEntries(
        toRegister.map(([name, slotIndex, meta]) => [
          name,
          dispatcherFor(slotIndex, meta),
        ]),
      );
      const registered = runtime.registerPlugin(
        { rules: dispatchers },
        `lintrs_rules_${nextPluginBatch++}`,
        true,
        null,
      );
      for (let i = 0; i < toRegister.length; i++) {
        const [, slotIndex, , slotKey] = toRegister[i];
        ruleSlots.set(slotKey, {
          slotIndex,
          runtimeId: registered.offset + i,
        });
      }
    }
    for (const [index, id, , slotKey] of slots) {
      const slot = ruleSlots.get(slotKey);
      registeredIds.set(slot.runtimeId, id);
      slotWrappedRules[slot.slotIndex] = wrappedRules[index];
    }
    runtimeIds = [...registeredIds.keys()];
  };
  const startJsRuntime = loadedRuntime => {
    ({ binding, runtime } = loadedRuntime);
    registerSlots(jsRuleSlots);
    registrations.add(registrationId);
    // Rules read their options from lintrs's context (`setting.slice(1)`),
    // so the runtime's options table holds only its default entry.
    runtime.setOptions(
      JSON.stringify({
        options: [[]],
        ruleIds: [0],
        cwd: process.cwd(),
        workspaceUri: null,
      }),
    );
    runtimeReady = true;
  };
  const initJsRuntime = async () => {
    if (runtimeReady) return;
    if (
      !allowMultipleRegistrations &&
      registrations.size > 0 &&
      !registrations.has(registrationId)
    )
      throw new HostWorkerRecycleRequired(
        "A different rule registry requires a fresh worker",
      );
    startJsRuntime(await loadJsRuntime());
  };
  // Sets up the rules `rules` gained since the run started, as an autofix
  // pass's inline configuration turns on rules no file's configuration had
  // (ESLint reads each pass's configuration again, with its rules). Their
  // slots are registered with the runtime now, starting it if no JavaScript
  // rule needed it before (fixing loads it).
  const addNewRules = () => {
    if (addedIds.size === rules.size) return;
    const added = jsRuleSlots.length;
    for (const [id, rule] of rules) {
      if (addedIds.has(id)) continue;
      addedIds.add(id);
      const index = wrappedRules.length;
      wrappedRules.length = index + 1;
      addRule(index, id, rule);
    }
    if (jsRuleSlots.length === added) return;
    if (runtimeReady) registerSlots(jsRuleSlots.slice(added));
    else if (jsRuntime !== undefined) startJsRuntime(jsRuntime);
  };

  try {
    if (dynamic) {
      if (services === undefined) {
        // Lightweight untyped services until a claimed file actually needs TS.
        services = await createTypeServices({
          configs: baseConfigs,
          files: [],
          root,
        });
      }
      if (isFixing && jsRuleSlots.length > 0) await initJsRuntime();
    } else {
      // Files whose enabled rules are all native skip the JS plugin runtime
      // entirely; they are linted through the native session after it.
      for (const file of scriptFiles) {
        const config = configs.getConfig(file);
        fileConfigs.set(file, config);
        if (cachedConfig(config).hasJsRules) jsFiles.push(file);
        else nativeOnlyFiles.push(file);
      }
      // Resolve every native rule library now, building local crates, before
      // the parser allocates its raw-transfer buffers: a build forks cargo,
      // which Linux refuses (ENOMEM) while the host holds those buffers.
      // Resolution is cached, so the per-file lookups during linting reuse these
      // results.
      if (nativeRules.size > 0)
        for (const file of scriptFiles) nativeSpecsFor(fileConfigs.get(file));

      const typeServices = () =>
        createTypeServices({
          configs,
          files: scriptFiles,
          root,
          textOverrides,
          nativeRules: nativeRules.size > 0,
        });
      services ??= await (profile?.phaseAsync(
        "Type service initialization",
        typeServices,
      ) ?? typeServices());
      // Files the project service cannot find get ESLint's fatal parsing error
      // and no rules, as typescript-eslint's parser fails on them.
      const unparsed = new Set();
      for (const filePath of scriptFiles) {
        const message = services.projectServiceError?.(filePath);
        if (message === undefined) continue;
        unparsed.add(filePath);
        // No line or column, as in ESLint.
        const fileConfig = fileConfigs.get(filePath);
        const failure = parseFailure(
          filePath,
          readSource(filePath),
          fileConfig,
          rules,
          message,
        );
        emit(isFixing ? finalizeOne(fileConfig, failure) : failure);
      }
      if (unparsed.size > 0) {
        jsFiles = jsFiles.filter(file => !unparsed.has(file));
        nativeOnlyFiles = nativeOnlyFiles.filter(file => !unparsed.has(file));
      }
      // JavaScript rules run in oxlint's JS plugin runtime, on ASTs that lintrs's
      // Rust parses into the runtime's raw-transfer buffers. An autofix pass
      // may enable them (inline configuration) on any file.
      if (jsFiles.length > 0 || (isFixing && jsRuleSlots.length > 0))
        await initJsRuntime();
    }
    // Autofix passes finalize as they go: through the binding, in process.
    if (isFixing && !runtimeReady) await loadJsRuntime().catch(() => {});
  } catch (error) {
    closeServices();
    throw error;
  }
  // GraphQL files take no directive prefixes (Rust ignores them there), so
  // they don't compute or validate `settings.lintrs.directivePrefixes`.
  const reportConfigFor = config => {
    const entry = cachedConfig(config);
    if (entry.usedDeprecatedRules === undefined) {
      entry.usedDeprecatedRules = deprecatedRules(config, rules);
      entry.skippedRules = skippedDirectiveRules(
        config,
        quiet,
        isDirectiveRule,
      );
    }
    return entry;
  };
  const finalizeConfigFor = config => {
    const entry = reportConfigFor(config);
    entry.prefixes ??= directivePrefixes(config);
    return entry;
  };
  const runtimeConfigFor = config => {
    const entry = finalizeConfigFor(config);
    if (entry.enabled === undefined) {
      const order = new Map(
        Object.keys(config.rules ?? {}).map((id, index) => [id, index]),
      );
      entry.enabled = runtimeIds
        .filter(id => {
          return (config.rules?.[registeredIds.get(id)]?.[0] ?? 0) > 0;
        })
        .sort(
          (a, b) =>
            order.get(registeredIds.get(a)) - order.get(registeredIds.get(b)),
        );
      entry.optionsIds = entry.enabled.map(() => 0);
      const ruleSettings = new Array(wrappedRules.length);
      const configRules = config.rules;
      if (configRules !== undefined) {
        for (let i = 0; i < jsRuleEntries.length; i++) {
          const [index, id] = jsRuleEntries[i];
          const setting = configRules[id];
          const severity = setting?.[0] ?? 0;
          if (severity > 0) {
            ruleSettings[index] = {
              severity,
              options: setting.slice(1),
            };
          }
        }
      }
      entry.ruleSettings = ruleSettings;
      entry.settingsJSON = JSON.stringify(config.settings ?? {});
      entry.globalsJSON = globalsForConfig(config);
    }
    return entry;
  };
  // Whether the text `lintJsPass` last linted started with a BOM.
  let lastHasBOM = false;
  // Lints one parsed file with its JavaScript (and native) rules; returns
  // its entry for finalizing, with the whole text, or `undefined` after
  // recording a rule failure. `parsed` is `[bufferId, buffer]`, or the
  // file's parsing error as JSON; `bufferIdOffset` keeps the autofix
  // parser's buffers apart from the pipeline's in the runtime's cache.
  const lintJsPass = (filePath, config, parsed, bufferIdOffset = 0) => {
    const cached = runtimeConfigFor(config);
    if (typeof parsed === "string") {
      // ESLint reports a file its parser rejects and lints the rest.
      const { message, line, column } = JSON.parse(parsed);
      const rawText = readSource(filePath);
      lastHasBOM = rawText.charCodeAt(0) === 0xfeff;
      return parseFailure(
        filePath,
        rawText,
        config,
        rules,
        `Parsing error: ${message}`,
        { line, column },
      );
    }
    const [bufferId, buffer] = parsed;
    const actualBufferId = bufferId + bufferIdOffset;
    const runtimeBuffer =
      buffer !== null && runtime.buffers[actualBufferId] === buffer
        ? null
        : buffer;
    current = { config, cached, filePath, reports: [] };
    try {
      const result = runtime.lintFile(
        filePath,
        actualBufferId,
        runtimeBuffer,
        cached.enabled,
        cached.optionsIds,
        cached.settingsJSON,
        cached.globalsJSON,
        // lintrs times rules itself (TIMING); the runtime's timings stay off.
        false,
        null,
      );
      if (result !== null) {
        const response = JSON.parse(result);
        if (response.Failure !== undefined) {
          failures.push(new Error(`${filePath}: ${response.Failure.message}`));
          return undefined;
        }
        const { diagnostics } = response.Success;
        if (diagnostics.length !== current.reports.length) {
          throw new Error(`Diagnostic count mismatch for ${filePath}`);
        }
        current.diagnostics = diagnostics;
      }
      // The text the runtime decoded for the file's rules (without its
      // BOM), if any ran.
      let text = current.text;
      let ensureText;
      if (text === undefined) {
        if (
          current.deferredSourceCode !== undefined &&
          (current.diagnostics?.length ?? 0) === 0
        ) {
          text = "";
          lastHasBOM = false;
          ensureText = () => {
            if (text === "") {
              const raw = readSource(filePath);
              lastHasBOM = raw.charCodeAt(0) === 0xfeff;
              text = lastHasBOM ? raw.slice(1) : raw;
            }
            return text;
          };
        } else {
          text = readSource(filePath);
          lastHasBOM = text.charCodeAt(0) === 0xfeff;
          if (lastHasBOM) text = text.slice(1);
        }
      } else lastHasBOM = current.hasBOM;
      let lazyPos;
      const position =
        ensureText === undefined
          ? lazyPositions(text)
          : offset => {
              lazyPos ??= lazyPositions(ensureText());
              return lazyPos(offset);
            };
      const nativeMessages =
        nativeRules.size === 0
          ? undefined
          : nativeMessagesFor(filePath, config, position, false);
      const messages = (current.diagnostics ?? []).map((diagnostic, index) => {
        const report = current.reports[index];
        const start =
          report.loc === undefined
            ? position(diagnostic.start)
            : {
                line: (report.loc.start ?? report.loc).line,
                column: (report.loc.start ?? report.loc).column + 1,
              };
        const end =
          report.loc === undefined
            ? diagnostic.end === diagnostic.start
              ? undefined
              : position(diagnostic.end)
            : report.loc.end == null
              ? undefined
              : {
                  line: report.loc.end.line,
                  column: report.loc.end.column + 1,
                };
        const fix = mergeFixes(diagnostic.fixes, text);
        const suggestions = (diagnostic.suggestions ?? []).map(
          (suggestion, index) => ({
            ...(suggestion.messageId === null
              ? {}
              : { messageId: suggestion.messageId }),
            desc: suggestion.message,
            ...(report.suggestionData[index] === undefined
              ? {}
              : { data: report.suggestionData[index] }),
            fix: mergeFixes(suggestion.fixes, text),
          }),
        );
        return {
          ruleId: report.id,
          severity: report.severity,
          message: diagnostic.message,
          line: start.line,
          column: start.column,
          nodeType: report.nodeType,
          ...(diagnostic.messageId === null
            ? {}
            : { messageId: diagnostic.messageId }),
          ...(end === undefined
            ? {}
            : { endLine: end.line, endColumn: end.column }),
          ...(fix === undefined ? {} : { fix }),
          suggestions,
        };
      });
      if (nativeMessages !== undefined && nativeMessages.length > 0)
        messages.push(...nativeMessages);
      addInlineProblems(config, messages);
      if (messages.length > 1) messages.sort(compareMessages);
      return {
        filePath,
        text,
        messages,
        usedDeprecatedRules: cached.usedDeprecatedRules,
        noInlineConfig: !noInlineConfig && cached.noInlineConfig,
        handledInlineGlobals: cached.handledInlineGlobals,
        reportUnusedDisableDirectives: noInlineConfig
          ? 0
          : cached.reportUnusedDisableDirectives,
        reportUnusedInlineConfigs: noInlineConfig
          ? 0
          : cached.reportUnusedInlineConfigs,
        skippedRules: cached.skippedRules,
        directivePrefixes: cached.prefixes,
        ...(noInlineConfig || current.hasDirectiveComments === false
          ? { skipComments: true }
          : {}),
      };
    } finally {
      current = undefined;
    }
  };
  // Lints a file none of whose enabled rules needs the JavaScript runtime.
  const nativeOnlyEntry = (filePath, config, text) => {
    const cached = finalizeConfigFor(config);
    const messages = nativeMessagesFor(
      filePath,
      config,
      lazyPositions(text),
      true,
    );
    addInlineProblems(config, messages);
    if (messages.length > 1) messages.sort(compareMessages);
    return {
      filePath,
      text,
      messages,
      usedDeprecatedRules: cached.usedDeprecatedRules,
      noInlineConfig: !noInlineConfig && cached.noInlineConfig,
      handledInlineGlobals: cached.handledInlineGlobals,
      reportUnusedDisableDirectives: noInlineConfig
        ? 0
        : cached.reportUnusedDisableDirectives,
      reportUnusedInlineConfigs: noInlineConfig
        ? 0
        : cached.reportUnusedInlineConfigs,
      skippedRules: cached.skippedRules,
      directivePrefixes: cached.prefixes,
      ...(noInlineConfig ? { skipComments: true } : {}),
    };
  };
  let graphQLHost;
  const lintGraphQL = () => (graphQLHost ??= createGraphQLHost(root));
  const graphQLEntry = (filePath, config, text) => {
    if (config.processor !== undefined)
      throw new Error(`GraphQL processors are unsupported: ${filePath}`);
    const cached = reportConfigFor(config);
    return {
      filePath,
      text,
      messages: lintGraphQL()({ filePath, text, config, rules }),
      usedDeprecatedRules: cached.usedDeprecatedRules,
      noInlineConfig: !noInlineConfig && cached.noInlineConfig,
      reportUnusedDisableDirectives: noInlineConfig
        ? 0
        : cached.reportUnusedDisableDirectives,
      reportUnusedInlineConfigs: noInlineConfig
        ? 0
        : cached.reportUnusedInlineConfigs,
      skippedRules: cached.skippedRules,
      ...(noInlineConfig ? { skipComments: true } : {}),
    };
  };
  // Sends a linted entry to finalizing with only the text finalizing reads
  // (src/host.rs): its comments for directives, and `source` when kept.
  const emitLinted = (config, entry) => {
    if (noInlineConfig) entry.skipComments = true;
    entry.text = entry.skipComments
      ? keepSource && entry.messages.length > 0
        ? entry.text
        : ""
      : finalizeText(
          entry.text,
          entry.messages,
          entry.directivePrefixes,
          keepSource,
        );
    emitFor(config, entry);
  };

  // Autofix (--fix, --fix-dry-run). Each later pass parses its text with a
  // parser of its own, so the pipeline's parser keeps the files it parsed
  // ahead. That parser's buffer ids also start at 0; the runtime caches
  // buffers by id, so its ids are offset past every id a pipeline parser's
  // pool can hand out (src/raw_transfer.rs PARSER_BUFFERS).
  let fixParser;
  const parseSource = (filePath, cached) => {
    const { parserBuffers, sharedEnvPool } = jsRuntime;
    if (!Number.isSafeInteger(parserBuffers) || parserBuffers < 1)
      throw new Error(
        "The native binding does not report its parser buffers; rebuild it with npm run build:native",
      );
    const job = JSON.stringify([
      {
        path: filePath,
        text: readSource(filePath),
        sourceType: cached.sourceType,
        earlyErrors: cached.earlyErrors,
      },
    ]);
    let parsed;
    if (typeof binding.rawParseStream === "function") {
      fixParser ??= binding.rawParseStream(true);
      fixParser.push(job);
      parsed = fixParser.next();
    } else {
      const oneShot = binding.rawParse(job);
      try {
        parsed = oneShot.next();
      } finally {
        oneShot.close();
      }
    }
    if (
      typeof parsed !== "string" &&
      (!Number.isSafeInteger(parsed[0]) ||
        parsed[0] < 0 ||
        (!sharedEnvPool && parsed[0] >= parserBuffers))
    )
      throw new Error(`Parser buffer ${parsed[0]} is out of range`);
    return { parsed, offset: sharedEnvPool ? 0 : parserBuffers };
  };
  // A file's config for text it holds now: its base config with the inline
  // configuration this text has, as ESLint reads it again on every pass,
  // with any rule it turns on that the run had not set up.
  const configForText = (filePath, text) => {
    const base = baseConfigs.getConfig(filePath);
    let config = base;
    if (
      !noInlineConfig &&
      !base.linterOptions?.noInlineConfig &&
      mayHaveInlineConfig(text)
    ) {
      const [source] = scanInlineComments([filePath], sources);
      if (source !== undefined) {
        config = inlineConfigFromSource(source, base, rules) ?? base;
        addNewRules();
      }
    }
    return filter(config);
  };
  // Lints `filePath` again with `rawText` (BOM included) as its text, for
  // an autofix pass after the first: everything that reads the file reads
  // this text, and its result comes back finalized.
  const lintAgain = (filePath, rawText) => {
    sources.set(filePath, rawText);
    const config = configForText(filePath, rawText);
    const hasBOM = rawText.charCodeAt(0) === 0xfeff;
    const finalize = entry => {
      entry.hasBOM = hasBOM;
      return finalizeOne(config, entry);
    };
    if (filePath.endsWith(".graphql")) {
      const text = withoutBOM(rawText);
      lintGraphQL().prepare([{ filePath, text }]);
      return finalize(graphQLEntry(filePath, config, text));
    }
    if (config.processor !== undefined)
      throw new Error(
        `Processors are not implemented by the compatibility host: ${filePath}`,
      );
    services?.updateFile?.(filePath, rawText, config);
    const cached = cachedConfig(config);
    if (!cached.hasJsRules || !runtimeReady)
      return finalize(nativeOnlyEntry(filePath, config, withoutBOM(rawText)));
    const { parsed, offset } = parseSource(filePath, cached);
    const entry = lintJsPass(filePath, config, parsed, offset);
    if (entry === undefined) throw PASS_FAILED;
    return finalize(entry);
  };
  // ESLint's verifyAndFix (lib/linter/linter.js) for one file whose first
  // pass the pipeline linted from `rawText` (`first`, finalized): each later
  // pass lints the previous pass's output as the file's text, until no fix
  // applies, the text cycles, or ten passes ran. The result carries the
  // fixed text as `output` when any fix applied.
  const autofix = (filePath, rawText, first) => {
    const saved = sources.get(filePath);
    try {
      return runAutofixLoop({
        initialText: rawText,
        shouldFix,
        keepSource,
        lintPass: (text, pass) =>
          pass === 1 ? first : lintAgain(filePath, text),
      });
    } finally {
      if (saved === undefined) sources.delete(filePath);
      else sources.set(filePath, saved);
    }
  };
  // Emits a file's result, after the autofix passes when fixing; returns
  // false when a rule failed (and the failure is recorded).
  const emitResult = (filePath, config, entry, hasBOM, plain) => {
    // ESLint's `source` is the file's text as read, BOM included; rules and
    // directives see it without (src/host.rs puts it back).
    entry.hasBOM = hasBOM;
    if (!isFixing) {
      plain(config, entry);
      return true;
    }
    try {
      emit(
        autofix(
          filePath,
          hasBOM ? `\uFEFF${entry.text}` : entry.text,
          finalizeOne(config, entry),
        ),
      );
      return true;
    } catch (error) {
      if (error === PASS_FAILED) return false;
      throw error;
    }
  };
  // `parsed` is `[bufferId, buffer]`, or the file's parsing error as JSON.
  const lintFileBody = (filePath, parsed, releaseParserBeforeFix = false) => {
    const config = fileConfigs.get(filePath) ?? configs.getConfig(filePath);
    if (config.processor !== undefined)
      throw new Error(
        `Processors are not implemented by the compatibility host: ${filePath}`,
      );
    try {
      const entry = lintJsPass(filePath, config, parsed);
      if (releaseParserBeforeFix) {
        parser?.close();
        parser = undefined;
      }
      if (entry === undefined) return;
      lastFileBytes = entry.text.length;
      emitResult(
        filePath,
        config,
        entry,
        lastHasBOM,
        entry.parseFailed === true ? (_, failure) => emit(failure) : emitLinted,
      );
    } finally {
      services?.finish?.(filePath, config);
    }
  };
  // LINTRS_TRACE: one span per file, with each rule's time on it and the
  // process's memory once the file finished.
  const lintFile =
    trace === undefined
      ? lintFileBody
      : (filePath, ...rest) => {
          const span = trace.start("lintrs.file", {
            "file.path": relative(process.cwd(), filePath),
          });
          const before = profile?.ruleTotals();
          try {
            return lintFileBody(filePath, ...rest);
          } finally {
            const memory = process.memoryUsage();
            const attributes = {
              "memory.rss": memory.rss,
              "memory.heap_used": memory.heapUsed,
            };
            if (lastFilePath === filePath) {
              attributes["file.bytes"] = lastFileBytes;
              attributes["file.messages"] = lastFileMessages;
            }
            if (before !== undefined) {
              const rules = {};
              for (const [id, ms] of profile.ruleTotals()) {
                const delta = ms - (before.get(id) ?? 0);
                if (delta >= 0.05) rules[id] = Math.round(delta * 100) / 100;
              }
              attributes["lintrs.rule_ms"] = rules;
            }
            trace.end(span, attributes);
          }
        };
  if (activeRules !== undefined)
    throw new Error("Concurrent host runs require separate workers");
  activeRules = slotWrappedRules;
  let parser;
  let aborted = false;
  const lintNativeOnly = filePath => {
    const config = fileConfigs.get(filePath) ?? configs.getConfig(filePath);
    try {
      const rawText = readSource(filePath);
      const hasBOM = rawText.charCodeAt(0) === 0xfeff;
      emitResult(
        filePath,
        config,
        nativeOnlyEntry(filePath, config, hasBOM ? rawText.slice(1) : rawText),
        hasBOM,
        emitLinted,
      );
    } finally {
      services?.finish?.(filePath, config);
      if (dynamic) fileConfigs.delete(filePath);
    }
  };
  const lintGraphqlSlice = slice => {
    const batch = slice.map(filePath => {
      const rawText = readSource(filePath);
      const hasBOM = rawText.charCodeAt(0) === 0xfeff;
      return {
        filePath,
        hasBOM,
        text: hasBOM ? rawText.slice(1) : rawText,
      };
    });
    lintGraphQL().prepare(batch);
    for (const { filePath, hasBOM, text } of batch) {
      const config = fileConfigs.get(filePath) ?? configs.getConfig(filePath);
      emitResult(
        filePath,
        config,
        graphQLEntry(filePath, config, text),
        hasBOM,
        emitFor,
      );
      if (dynamic) fileConfigs.delete(filePath);
      afterFile?.();
    }
  };
  try {
    if (dynamic) {
      const ensureTypedServices = async () => {
        if (typedServicesReady) return;
        typedServicesReady = true;
        const typeServices = () =>
          createTypeServices({
            configs: baseConfigs,
            root,
            dynamic: true,
            sharedProjects,
            nativeRules: nativeRules.size > 0,
            textOverrides,
          });
        services = await (profile?.phaseAsync(
          "Type service initialization",
          typeServices,
        ) ?? typeServices());
      };
      // Decide before the first file is parsed: creating type services can
      // fork (emitting the tsrs SDK, or a type server without the in-process
      // binding), which Linux refuses (ENOMEM) once the parser holds its
      // raw-transfer buffers. Claimed files only ever use these configs.
      for (const config of baseConfigs)
        if (
          isTypedConfig(config) ||
          (nativeRules.size > 0 && hasFallbackNativeProjects(config))
        ) {
          await ensureTypedServices();
          break;
        }
      const pendingJs = [];
      let pendingHead = 0;
      let pendingNativeHead = 0;
      let pendingGraphqlHead = 0;
      let streamingParser = false;
      let exhausted = false;
      const claimBatch = async () => {
        const rawBatch = nextBatch();
        if (rawBatch === undefined || rawBatch.length === 0) return false;
        const selected = [];
        const selectBatch = () => {
          for (const file of rawBatch) {
            const base = baseConfigs.getConfig(file);
            if (base === undefined) continue;
            selected.push([file, base]);
          }
        };
        if (profile !== undefined)
          profile.phase("File configuration", selectBatch);
        else selectBatch();
        if (selected.length === 0) return true;
        selectedCount += selected.length;
        const batchJs = [];
        let needsTyped = false;
        for (const [file, base] of selected) {
          let config = base;
          const inlineSource = inlineSourcesMap.get(file);
          if (inlineSource !== undefined) {
            const overridden = inlineConfigFromSource(
              inlineSource,
              base,
              rules,
            );
            if (overridden !== undefined) config = overridden;
          }
          config = filter(config);
          // The main thread checked every file before posting work (see
          // lint() in parallel.mjs); this only guards direct dynamic callers.
          if (requireNative) checkRequireNative([[file, config]], rules);
          fileConfigs.set(file, config);
          if (file.endsWith(".graphql")) {
            graphqlFiles.push(file);
            continue;
          }
          if (
            !typedServicesReady &&
            (isTypedConfig(config) ||
              (nativeRules.size > 0 && hasFallbackNativeProjects(config)))
          )
            needsTyped = true;
          batchJs.push([file, config]);
        }
        if (needsTyped) await ensureTypedServices();
        const parseJobs = [];
        for (const [file, config] of batchJs) {
          const message = services.projectServiceError?.(file, config);
          if (message !== undefined) {
            const failure = parseFailure(
              file,
              readSource(file),
              config,
              rules,
              message,
            );
            emit(isFixing ? finalizeOne(config, failure) : failure);
            fileConfigs.delete(file);
            // Counted in its project's files left, so release it here too.
            services?.finish?.(file, config);
            continue;
          }
          const cached = cachedConfig(config);
          if (cached.hasJsRules) {
            const text = sources?.get(file);
            parseJobs.push({
              path: file,
              ...(text === undefined ? {} : { text }),
              sourceType: cached.sourceType,
              earlyErrors: cached.earlyErrors,
            });
            pendingJs.push(file);
          } else {
            nativeOnlyFiles.push(file);
          }
        }
        if (parseJobs.length > 0) {
          if (!runtimeReady) await initJsRuntime();
          if (parser === undefined) {
            if (typeof binding.rawParseStream === "function") {
              parser = binding.rawParseStream();
              streamingParser = true;
            }
          }
          if (streamingParser) {
            parser.push(JSON.stringify(parseJobs));
          } else {
            // Fallback for older bindings without `rawParseStream`.
            const chunkParser = binding.rawParse(JSON.stringify(parseJobs));
            try {
              while (pendingHead < pendingJs.length) {
                const filePath = pendingJs[pendingHead++];
                const parsed = chunkParser.next();
                try {
                  lintFile(filePath, parsed);
                } catch (error) {
                  failures.push(
                    new Error(`${filePath}: ${String(error)}`, {
                      cause: error,
                    }),
                  );
                } finally {
                  fileConfigs.delete(filePath);
                }
                afterFile?.();
                if (failures.length > 0 || isAborted?.()) break;
              }
            } finally {
              chunkParser.close();
              pendingJs.length = 0;
              pendingHead = 0;
            }
          }
        }
        return true;
      };

      for (;;) {
        if (isAborted?.()) {
          aborted = true;
          break;
        }
        // Keep the streaming parser fed while native-only files are linted,
        // but bound their backlog so claimed files are not left waiting.
        while (
          pendingJs.length - pendingHead <= 1 &&
          nativeOnlyFiles.length - pendingNativeHead <= NATIVE_BACKLOG &&
          graphqlFiles.length === pendingGraphqlHead &&
          !exhausted
        ) {
          const got = await claimBatch();
          if (!got) {
            exhausted = true;
            if (streamingParser) parser?.end();
            break;
          }
          if (failures.length > 0 || isAborted?.()) break;
        }
        if (failures.length > 0) break;
        if (isAborted?.()) {
          aborted = true;
          break;
        }
        if (pendingHead < pendingJs.length) {
          const filePath = pendingJs[pendingHead++];
          if (pendingHead === pendingJs.length) {
            pendingJs.length = 0;
            pendingHead = 0;
          }
          const parsed = parser.next();
          try {
            lintFile(filePath, parsed);
          } catch (error) {
            failures.push(
              new Error(`${filePath}: ${String(error)}`, { cause: error }),
            );
          } finally {
            fileConfigs.delete(filePath);
          }
          afterFile?.();
          if (failures.length > 0) break;
        } else if (pendingNativeHead < nativeOnlyFiles.length) {
          const filePath = nativeOnlyFiles[pendingNativeHead++];
          if (pendingNativeHead === nativeOnlyFiles.length) {
            nativeOnlyFiles.length = 0;
            pendingNativeHead = 0;
          }
          try {
            lintNativeOnly(filePath);
          } catch (error) {
            failures.push(
              new Error(`${filePath}: ${String(error)}`, { cause: error }),
            );
          } finally {
            fileConfigs.delete(filePath);
          }
          afterFile?.();
          if (failures.length > 0) break;
        } else if (pendingGraphqlHead < graphqlFiles.length) {
          const slice = graphqlFiles.slice(
            pendingGraphqlHead,
            pendingGraphqlHead + 256,
          );
          pendingGraphqlHead += slice.length;
          if (pendingGraphqlHead === graphqlFiles.length) {
            graphqlFiles.length = 0;
            pendingGraphqlHead = 0;
          }
          try {
            lintGraphqlSlice(slice);
          } catch (error) {
            failures.push(error);
          }
          if (afterFile !== undefined) {
            for (let i = 0; i < slice.length; i++) afterFile();
          }
          if (failures.length > 0) break;
        } else {
          break;
        }
      }
    } else if (jsFiles.length > 0) {
      // Parsing starts at once, on a background thread, in this order; each
      // file's buffer is reused once the next one is taken.
      // Each file parses as a module or a script as its configured
      // `sourceType` says, as in ESLint.
      parser = binding.rawParse(
        JSON.stringify(
          jsFiles.map(path => {
            const cached = cachedConfig(
              fileConfigs.get(path) ?? configs.getConfig(path),
            );
            const text = sources?.get(path);
            return {
              path,
              ...(text === undefined ? {} : { text }),
              sourceType: cached.sourceType,
              earlyErrors: cached.earlyErrors,
            };
          }),
        ),
      );
      for (let index = 0; index < jsFiles.length; index++) {
        const filePath = jsFiles[index];
        const parsed = parser.next();
        const releaseParserBeforeFix = isFixing && index === jsFiles.length - 1;
        try {
          lintFile(filePath, parsed, releaseParserBeforeFix);
        } catch (error) {
          failures.push(
            new Error(`${filePath}: ${String(error)}`, { cause: error }),
          );
        }
        // A failed file fails the run: lint no further.
        if (failures.length > 0) break;
      }
    }
  } catch (error) {
    closeServices();
    throw error;
  } finally {
    activeRules = undefined;
    // Stops the parser threads and frees the buffers the runtime no longer
    // holds, failed run or not; it holds every buffer it was sent until
    // told otherwise.
    parser?.close();
    fixParser?.close();
    fixParser = undefined;
    if (runtime !== undefined) runtime.buffers.length = 0;
  }
  if (failures.length > 0) {
    closeServices();
    throw new AggregateError(failures, "Compatibility host failed", {
      cause: failures[0],
    });
  }
  if (aborted) {
    closeServices();
    return {
      aborted: true,
      finalized: finalizer !== undefined,
      hasIllFormedFix,
      count: lintedCount,
      selectedCount,
      files: [],
      knownRules,
      root,
    };
  }
  // An autofix pass of a native-only file may turn JavaScript rules on.
  if (isFixing) activeRules = slotWrappedRules;
  try {
    for (const filePath of nativeOnlyFiles) {
      lintNativeOnly(filePath);
    }
  } finally {
    closeServices();
    if (isFixing) {
      activeRules = undefined;
      fixParser?.close();
      if (runtime !== undefined) runtime.buffers.length = 0;
    }
  }
  if (!dynamic && graphqlFiles.length > 0) {
    for (let start = 0; start < graphqlFiles.length; start += 256) {
      lintGraphqlSlice(graphqlFiles.slice(start, start + 256));
    }
  }
  if (failures.length > 0)
    throw new AggregateError(failures, "Compatibility host failed", {
      cause: failures[0],
    });
  if (lintedCount !== selectedCount)
    throw new Error(
      `Incomplete host run: ${lintedCount} of ${selectedCount} files`,
    );
  if (!dynamic && !allowEmpty && lintedCount === 0)
    throw new Error("The compatibility host did not lint any configured files");
  if (finalizer !== undefined) {
    flushFinalizer();
    return {
      finalized: true,
      hasIllFormedFix,
      count: lintedCount,
      selectedCount,
      knownRules,
      root,
    };
  }
  return {
    files: output.sort((a, b) => {
      if (a.filePath < b.filePath) return -1;
      if (a.filePath > b.filePath) return 1;
      return 0;
    }),
    alreadyFinalized: isFixing,
    selectedCount,
    knownRules,
    root,
  };
}
