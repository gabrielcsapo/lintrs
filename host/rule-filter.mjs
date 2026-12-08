import { copyInlineGlobals } from "./inline-config.mjs";

export const skippedRuleIds = Symbol.for("lintrs.skippedRuleIds");

/** ESLint's `--quiet` filter (shared/translate-cli-options.js): only rules
 * set to "error" run. */
function quietRuleFilter({ severity }) {
  return severity === 2;
}

/**
 * The rules this run owns, as ESLint's `ruleFilter` option: called with
 * `{ ruleId, severity, rule }` for each enabled rule, a falsy result skips
 * it. `--quiet` is ESLint's own filter, combined with the config module's
 * `ruleFilter` export. Undefined when every enabled rule runs.
 */
export function ruleFilterFor({ quiet = false, ruleFilter } = {}) {
  if (!quiet) return ruleFilter;
  if (ruleFilter === undefined) return quietRuleFilter;
  return entry => quietRuleFilter(entry) && ruleFilter(entry);
}

/**
 * `config` with the rules `selectRule` skips turned off, after inline
 * configuration. Skipped rule IDs are recorded under `skippedRuleIds`, so
 * their disable directives are not reported as unused, as in ESLint.
 */
export function filterConfigRules(config, rulesOrLookup, selectRule) {
  if (selectRule === undefined || config === undefined) return config;
  if (Object.hasOwn(config, skippedRuleIds)) return config;
  const getRule =
    typeof rulesOrLookup === "function"
      ? rulesOrLookup
      : id => rulesOrLookup.get(id);
  const skipped = [];
  const filtered = {};
  for (const [ruleId, setting] of Object.entries(config.rules ?? {})) {
    const severity = setting[0];
    if (
      severity > 0 &&
      !selectRule({
        ruleId,
        severity,
        get rule() {
          return getRule(ruleId);
        },
      })
    ) {
      skipped.push(ruleId);
      filtered[ruleId] = [0, ...setting.slice(1)];
    } else filtered[ruleId] = setting;
  }
  if (skipped.length === 0) return config;
  return copyInlineGlobals(config, {
    ...config,
    rules: filtered,
    [skippedRuleIds]: skipped,
  });
}

/** `filterConfigRules` once per config object: files share configs. */
export function createConfigFilter(rulesOrLookup, selectRule) {
  if (selectRule === undefined) return config => config;
  const filtered = new WeakMap();
  return config => {
    if (config === undefined) return config;
    if (Object.hasOwn(config, skippedRuleIds)) return config;
    let result = filtered.get(config);
    if (result === undefined) {
      result = filterConfigRules(config, rulesOrLookup, selectRule);
      filtered.set(config, result);
    }
    return result;
  };
}
