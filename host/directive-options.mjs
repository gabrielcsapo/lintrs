import { hasLazyPluginGetter } from "./config-array.mjs";
import { skippedRuleIds } from "./rule-filter.mjs";

export function skippedDirectiveRules(config, quiet, isKnownRule) {
  const configured = config.settings?.lintrs?.quietUnusedDisableDirectives;
  const overrides = configured === undefined ? {} : configured;
  if (
    typeof overrides !== "object" ||
    overrides === null ||
    Array.isArray(overrides) ||
    Object.values(overrides).some(value => typeof value !== "boolean")
  )
    throw new Error(
      "settings.lintrs.quietUnusedDisableDirectives must map rule IDs to booleans",
    );
  const skipped = config[skippedRuleIds] ?? [];
  const overrideIds = Object.keys(overrides);
  if (overrideIds.length > 0) {
    const skippedSet = skipped.length > 0 ? new Set(skipped) : undefined;
    for (const id of overrideIds) {
      if (skippedSet?.has(id) && hasLazyPluginGetter(id, config.plugins))
        continue;
      if (!isKnownRule(id))
        throw new Error(`Unknown unused-directive rule: ${id}`);
    }
  }
  if (!quiet) return skipped;
  return [
    ...skipped,
    ...Object.entries(config.rules ?? {})
      .filter(
        ([id, setting]) =>
          setting[0] === 1 || (setting[0] > 0 && overrides[id] === false),
      )
      .map(([id]) => id),
  ];
}

const PREFIX = /^[a-z]+(?:-[a-z]+)*$/u;

/**
 * Extra comment prefixes that use ESLint's directive grammar
 * (`<prefix>-disable`, `-enable`, `-disable-line`, `-disable-next-line`),
 * from `settings.lintrs.directivePrefixes`. None by default, so only
 * `eslint-*` comments suppress diagnostics, as in ESLint.
 * `noInlineConfig` disables these extra prefixes after validating them.
 */
export function directivePrefixes(config) {
  const configured = config.settings?.lintrs?.directivePrefixes;
  if (configured === undefined) return [];
  if (
    !Array.isArray(configured) ||
    configured.some(
      prefix => typeof prefix !== "string" || !PREFIX.test(prefix),
    )
  )
    throw new Error(
      'settings.lintrs.directivePrefixes must be an array of lowercase prefixes such as "oxlint"',
    );
  if (configured.includes("eslint"))
    throw new Error(
      'settings.lintrs.directivePrefixes must not include "eslint"; eslint-* directives are always honored',
    );
  return config.linterOptions?.noInlineConfig === true
    ? []
    : [...new Set(configured)];
}

// Rust's `\s` and `str::trim` (Unicode White_Space), as src/directives.rs
// parses directive comments.
const WS =
  "[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
const DISABLE_DIRECTIVE = new RegExp(
  `(//|/\\*|#)${WS}*eslint-(?:disable(?:-next-line|-line)?|enable)(?=${WS}|\\*/|$)`,
  "gu",
);
const SEPARATOR = new RegExp(`${WS}-{2,}${WS}`, "u");
const TRIM = new RegExp(`^${WS}+|${WS}+$`, "gu");
const LINE_END = /[\n\r\u2028\u2029]/gu;

/**
 * Every rule ID an `eslint-disable*` or `eslint-enable` comment in `text` may
 * name, parsed as src/directives.rs does. Comments are found by their opener
 * in the text, so this never misses an ID but may include IDs from strings:
 * a cheap filter before the parsed comments are consulted.
 */
export function directiveRuleIds(text) {
  const ids = new Set();
  if (!text.includes("eslint-")) return ids;
  for (const match of text.matchAll(DISABLE_DIRECTIVE)) {
    const start = match.index + match[0].length;
    let end;
    if (match[1] === "/*") {
      end = text.indexOf("*/", start);
      if (end === -1) continue;
    } else {
      LINE_END.lastIndex = start;
      end = LINE_END.exec(text)?.index ?? text.length;
    }
    let value = text.slice(start, end);
    const separator = SEPARATOR.exec(value);
    if (separator !== null) value = value.slice(0, separator.index);
    for (const part of value.split(",")) {
      let id = part.replace(TRIM, "");
      if (
        id.length >= 2 &&
        (id[0] === "'" || id[0] === '"') &&
        id.at(-1) === id[0]
      )
        id = id.slice(1, -1);
      if (id.length > 0) ids.add(id);
    }
  }
  return ids;
}
