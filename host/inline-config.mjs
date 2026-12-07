import { loadSourceCode } from "./eslint-internals.mjs";
import { hostCommand } from "./host-command.mjs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const eslintRequire = createRequire(require.resolve("eslint"));
const { ConfigCommentParser } = eslintRequire("@eslint/plugin-kit");
const { Config } = eslintRequire("./config/config.js");
const SourceCode = loadSourceCode(eslintRequire, require);
const globalConfigs = new WeakMap();

export function hasInlineGlobals(config) {
  return globalConfigs.has(config);
}

export function inlineGlobalsForConfig(config) {
  return globalConfigs.get(config);
}

export function copyInlineGlobals(from, to) {
  if (globalConfigs.has(from)) globalConfigs.set(to, globalConfigs.get(from));
  return to;
}

export function applyInlineGlobals(sourceCode, config) {
  if (!hasInlineGlobals(config)) return;
  const scoped = new SourceCode({
    text: sourceCode.text,
    ast: sourceCode.ast,
    scopeManager: sourceCode.scopeManager,
    visitorKeys: sourceCode.visitorKeys,
  });
  scoped.applyLanguageOptions(config.languageOptions);
  const { problems } = scoped.applyInlineConfig();
  if (problems.length > 0)
    throw new Error(problems.map(problem => problem.message).join("\n"));
  scoped.finalize();
}

function normalizeGlobal(value) {
  if (
    ![
      null,
      false,
      true,
      "false",
      "true",
      "readable",
      "readonly",
      "writeable",
      "writable",
      "off",
    ].includes(value)
  )
    throw new Error(
      `'${value}' is not a valid configuration for a global (use 'readonly', 'writable', or 'off')`,
    );
  if ([true, "true", "writeable", "writable"].includes(value))
    return "writable";
  return value === "off" ? "off" : "readonly";
}

const levels = { off: 0, warn: 1, error: 2 };
let commentParser;
function getCommentParser() {
  return (commentParser ??= new ConfigCommentParser());
}

// What `inline_comments_json` (src/host.rs) looks for before parsing a file.
const INLINE_CONFIG = /(?:\/\*|#)\s*(?:eslint|globals?)\s/u;

/** Whether `text` may have an inline configuration comment. */
export function mayHaveInlineConfig(text) {
  return INLINE_CONFIG.test(text);
}

/** Scans `files` in Rust across all cores and returns only those containing
 * inline configuration comments (`[{ filePath, comments }, ...]`). A file
 * `textOverrides` has text for is scanned from that text, not from disk. */
export function scanInlineComments(files, textOverrides) {
  if (files.length === 0) return [];
  const targets =
    textOverrides === undefined || textOverrides.size === 0
      ? files
      : files.map(filePath => {
          const text = textOverrides.get(filePath);
          return text === undefined ? filePath : { filePath, text };
        });
  return JSON.parse(
    hostCommand("inline-comments", JSON.stringify(targets), 64 * 1024 * 1024),
  );
}

/** Collects rule IDs mentioned in pre-scanned `/* eslint ... *\/` comments so
 * dynamic workers can pre-register inline-enabled rules before starting the
 * runtime; syntax or unknown-rule errors are still validated per selected file
 * in `inlineConfigFromSource`. */
export function collectInlineRuleIds(sources) {
  const ids = new Set();
  if (sources === undefined || sources.length === 0) return ids;
  const parser = getCommentParser();
  for (const source of sources) {
    for (const comment of source.comments) {
      if (comment.type !== "Block") continue;
      const directive = parser.parseDirective(comment.value);
      if (directive?.label !== "eslint") continue;
      const parsed = parser.parseJSONLikeConfig(directive.value);
      if (!parsed.ok) continue;
      for (const id of Object.keys(parsed.config)) ids.add(id);
    }
  }
  return ids;
}

/** Applies one pre-scanned inline comment record to `base` (updating `rules`
 * with any inline-enabled rules). Returns `undefined` if `noInlineConfig` is
 * set on `base`. */
export function inlineConfigFromSource(source, base, rules) {
  if (base.linterOptions?.noInlineConfig) return undefined;
  const parser = getCommentParser();
  const merged = { ...base.rules };
  let globals;
  for (const comment of source.comments) {
    if (comment.type !== "Block") continue;
    const directive = parser.parseDirective(comment.value);
    if (directive?.label === "global" || directive?.label === "globals") {
      globals ??= Object.create(null);
      for (const [id, value] of Object.entries(
        parser.parseStringConfig(directive.value),
      ))
        globals[id] = normalizeGlobal(value);
      continue;
    }
    if (directive?.label !== "eslint") continue;
    const parsed = parser.parseJSONLikeConfig(directive.value);
    if (!parsed.ok)
      throw new Error(`${source.filePath}: ${parsed.error.message}`);
    for (const [id, value] of Object.entries(parsed.config)) {
      const rule = base.getRuleDefinition(id);
      if (rule === undefined)
        throw new Error(`Inline configuration refers to unknown rule ${id}`);
      rules.set(id, rule);
      const setting = Array.isArray(value) ? [...value] : [value];
      setting[0] =
        typeof setting[0] === "number" ? setting[0] : levels[setting[0]];
      if (setting.length === 1)
        setting.push(...(base.rules[id]?.slice(1) ?? []));
      merged[id] = setting;
    }
  }
  const normalized = new Config({ ...base, language: "@/js", rules: merged });
  if (globals !== undefined) globalConfigs.set(normalized, globals);
  return normalized;
}

export function inlineConfigs(
  files,
  configs,
  rules,
  preScanned,
  textOverrides,
) {
  const overrides = new Map();
  let sources;
  if (preScanned !== undefined) {
    if (preScanned.size === 0) return overrides;
    sources = [];
    for (const filePath of files) {
      const source = preScanned.get(filePath);
      if (
        source !== undefined &&
        !configs.getConfig(filePath).linterOptions?.noInlineConfig
      )
        sources.push(source);
    }
  } else {
    const candidates = files.filter(
      filePath => !configs.getConfig(filePath).linterOptions?.noInlineConfig,
    );
    if (candidates.length === 0) return overrides;
    // Rust reads the files on all cores and returns comments only for those
    // with an inline configuration comment, usually a few.
    sources = scanInlineComments(candidates, textOverrides);
  }
  if (sources.length === 0) return overrides;
  for (const source of sources) {
    const base = configs.getConfig(source.filePath);
    const normalized = inlineConfigFromSource(source, base, rules);
    if (normalized !== undefined) overrides.set(source.filePath, normalized);
  }
  return overrides;
}
