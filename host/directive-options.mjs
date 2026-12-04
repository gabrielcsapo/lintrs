import { skippedRuleIds } from "./rule-filter.mjs";

export function skippedDirectiveRules(config, quiet, knownRules) {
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
  for (const id of Object.keys(overrides))
    if (!knownRules.has(id))
      throw new Error(`Unknown unused-directive rule: ${id}`);
  const skipped = config[skippedRuleIds] ?? [];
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
