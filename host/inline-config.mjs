import { hostCommand } from "./host-command.mjs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const eslintRequire = createRequire(require.resolve("eslint"));
const { ConfigCommentParser } = eslintRequire("@eslint/plugin-kit");
const { Config } = eslintRequire("./config/config.js");
const { SourceCode } = require("eslint");
const globalConfigs = new WeakMap();

export function hasInlineGlobals(config) {
  return globalConfigs.has(config);
}

export function inlineGlobalsForConfig(config) {
  return globalConfigs.get(config);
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

export function inlineConfigs(files, configs, rules) {
  const overrides = new Map();
  const candidates = files.filter(
    filePath => !configs.getConfig(filePath).linterOptions?.noInlineConfig,
  );
  if (candidates.length === 0) return overrides;
  // Rust reads the files on all cores and returns comments only for those
  // with an inline configuration comment, usually a few.
  const sources = JSON.parse(
    hostCommand(
      "inline-comments",
      JSON.stringify(candidates),
      64 * 1024 * 1024,
    ),
  );
  if (sources.length === 0) return overrides;
  const parser = new ConfigCommentParser();
  const levels = { off: 0, warn: 1, error: 2 };
  for (const source of sources) {
    const base = configs.getConfig(source.filePath);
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
    overrides.set(source.filePath, normalized);
  }
  return overrides;
}
