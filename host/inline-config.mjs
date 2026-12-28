import { hasLazyRuleGetter } from "./config-array.mjs";
import { loadSourceCode } from "./eslint-internals.mjs";
import { hostCommand } from "./host-command.mjs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const eslintRequire = createRequire(require.resolve("eslint"));
const { ConfigCommentParser } = eslintRequire("@eslint/plugin-kit");
const { Config } = eslintRequire("./config/config.js");
const { deepMergeArrays } = eslintRequire("./shared/deep-merge-arrays.js");
const { assertIsRuleSeverity } = eslintRequire(
  "./config/flat-config-schema.js",
);
const ruleReplacements = eslintRequire("../conf/replacements.json");
const SourceCode = loadSourceCode(eslintRequire, require);
const globalConfigs = new WeakMap();
// The problems a file's inline configuration has (ESLint reports them as
// lint messages), by the config built from it.
const problemConfigs = new WeakMap();

/** The messages for `config`'s inline configuration problems. */
export function inlineProblemsForConfig(config) {
  return problemConfigs.get(config) ?? [];
}

export function hasInlineGlobals(config) {
  return globalConfigs.has(config);
}

export function inlineGlobalsForConfig(config) {
  return globalConfigs.get(config);
}

export function copyInlineGlobals(from, to) {
  if (globalConfigs.has(from)) globalConfigs.set(to, globalConfigs.get(from));
  if (problemConfigs.has(from))
    problemConfigs.set(to, problemConfigs.get(from));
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
  // Its problems are the file's messages (`inlineConfigFromSource`).
  scoped.applyInlineConfig();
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
const INLINE_CONFIG = /(?:\/\*|#)\s*(?:eslint|globals?|exported)\s/u;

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

// A lint message for an inline configuration problem at `comment`, as
// ESLint's `FileReport` creates it (ESLint columns are 1-based).
function inlineProblem(comment, { ruleId = null, message, fatal = false }) {
  const { start, end } = comment.loc;
  return {
    ruleId,
    message,
    line: start.line,
    column: start.column + 1,
    endLine: end.line,
    endColumn: end.column + 1,
    severity: 2,
    nodeType: null,
    ...(fatal ? { fatal: true } : {}),
  };
}

const missingRuleMessage = ruleId =>
  Object.hasOwn(ruleReplacements.rules, ruleId)
    ? `Rule '${ruleId}' was removed and replaced by: ${ruleReplacements.rules[ruleId].join(", ")}`
    : `Definition for rule '${ruleId}' was not found.`;

/** Applies one pre-scanned inline comment record to `base` (updating `rules`
 * with any inline-enabled rules). Returns `undefined` if `noInlineConfig` is
 * set on `base`. As ESLint's linter does, a comment that does not parse, an
 * unknown rule, an invalid rule configuration or global, or a rule already
 * configured by an earlier comment is reported as a message (see
 * `inlineProblemsForConfig`) and the rest of the configuration applies. */
export function inlineConfigFromSource(source, base, rules) {
  if (base.linterOptions?.noInlineConfig) return undefined;
  const parser = getCommentParser();
  const merged = { ...base.rules };
  const inline = new Set();
  const problems = [];
  let globals;
  for (const comment of source.comments) {
    if (comment.type !== "Block") continue;
    const directive = parser.parseDirective(comment.value);
    // `exported` marks variables used when ESLint's SourceCode applies the
    // inline configuration, as it does for globals (`applyInlineGlobals`).
    if (directive?.label === "exported") {
      globals ??= Object.create(null);
      continue;
    }
    if (directive?.label === "global" || directive?.label === "globals") {
      globals ??= Object.create(null);
      for (const [id, value] of Object.entries(
        parser.parseStringConfig(directive.value),
      )) {
        try {
          globals[id] = normalizeGlobal(value);
        } catch (error) {
          problems.push(
            inlineProblem(comment, { message: error.message, fatal: true }),
          );
        }
      }
      continue;
    }
    if (directive?.label !== "eslint") continue;
    const parsed = parser.parseJSONLikeConfig(directive.value);
    if (!parsed.ok) {
      problems.push(
        inlineProblem(comment, {
          message: parsed.error.message,
          fatal: true,
        }),
      );
      continue;
    }
    for (const [id, value] of Object.entries(parsed.config)) {
      const rule = base.getRuleDefinition(id);
      if (rule === undefined) {
        problems.push(
          inlineProblem(comment, {
            ruleId: id,
            message: missingRuleMessage(id),
          }),
        );
        continue;
      }
      if (inline.has(id)) {
        problems.push(
          inlineProblem(comment, {
            message: `Rule "${id}" is already configured by another configuration comment in the preceding code. This configuration is ignored.`,
          }),
        );
        continue;
      }
      try {
        const setting = Array.isArray(value) ? [...value] : [value];
        assertIsRuleSeverity(id, setting[0]);
        setting[0] =
          typeof setting[0] === "number" ? setting[0] : levels[setting[0]];
        let validate = true;
        if (setting.length === 1 && Object.hasOwn(base.rules ?? {}, id)) {
          const wasDeferred =
            base.rules[id][0] === 0 ||
            base[Symbol.for("lintrs.deferredRuleIds")]?.has(id) === true;
          const baseOptions = base.rules[id].slice(1);
          const mergedOptions = wasDeferred
            ? deepMergeArrays(rule.meta?.defaultOptions, baseOptions)
            : baseOptions;
          if (mergedOptions.length > 0) setting.push(...mergedOptions);
          // An enabled non-deferred rule's options were validated with its config.
          if (!wasDeferred) validate = false;
        } else {
          const mergedOptions = deepMergeArrays(
            rule.meta?.defaultOptions,
            setting.slice(1),
          );
          if (mergedOptions.length > 0) {
            setting.length = 1;
            setting.push(...mergedOptions);
          }
        }
        if (validate) base.validateRulesConfig({ [id]: setting });
        rules.set(id, rule);
        merged[id] = setting;
        inline.add(id);
      } catch (error) {
        // A rule whose own schema is invalid fails the run, as in ESLint.
        if (error.code === "ESLINT_INVALID_RULE_OPTIONS_SCHEMA") throw error;
        let message = error.message
          .slice(
            error.message.startsWith('Key "rules":')
              ? error.message.indexOf(":", 12) + 1
              : error.message.indexOf(":") + 1,
          )
          .trim();
        if (error.messageTemplate) message += ` You passed "${value}".`;
        problems.push(
          inlineProblem(comment, {
            ruleId: id,
            message: `Inline configuration for rule "${id}" is invalid:\n\t${message}\n`,
          }),
        );
      }
    }
  }
  const baseDeferred = base[Symbol.for("lintrs.deferredRuleIds")];
  let deferredOff;
  let deferredSet;
  for (const [ruleId, rawSetting] of Object.entries(merged)) {
    if (inline.has(ruleId)) continue;
    const severity = Array.isArray(rawSetting) ? rawSetting[0] : rawSetting;
    if (
      (severity === 0 || severity === "off") &&
      hasLazyRuleGetter(ruleId, base.plugins)
    ) {
      deferredOff ??= Object.create(null);
      deferredOff[ruleId] = Array.isArray(rawSetting)
        ? [0, ...rawSetting.slice(1)]
        : [0];
      delete merged[ruleId];
    } else if (baseDeferred?.has(ruleId) === true) {
      deferredOff ??= Object.create(null);
      deferredOff[ruleId] = rawSetting;
      deferredSet ??= new Set();
      deferredSet.add(ruleId);
      delete merged[ruleId];
    }
  }
  const normalized = new Config({ ...base, language: "@/js", rules: merged });
  if (deferredOff !== undefined) {
    Object.assign(normalized.rules, deferredOff);
  }
  if (deferredSet !== undefined) {
    Object.defineProperty(normalized, Symbol.for("lintrs.deferredRuleIds"), {
      value: deferredSet,
      enumerable: false,
      configurable: true,
    });
  }
  if (globals !== undefined) globalConfigs.set(normalized, globals);
  if (problems.length > 0) problemConfigs.set(normalized, problems);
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
