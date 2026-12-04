import { copyInlineGlobals } from "./inline-config.mjs";

export const skippedRuleIds = Symbol.for("lintrs.skippedRuleIds");

export function filterConfigRules(config, rules, ruleFilter) {
  if (ruleFilter === undefined || config === undefined) return config;
  const skipped = [];
  const filtered = Object.fromEntries(
    Object.entries(config.rules ?? {}).map(([ruleId, setting]) => {
      const severity = setting[0];
      if (
        severity > 0 &&
        !ruleFilter({ ruleId, severity, rule: rules.get(ruleId) })
      ) {
        skipped.push(ruleId);
        return [ruleId, [0, ...setting.slice(1)]];
      }
      return [ruleId, setting];
    }),
  );
  if (skipped.length === 0) return config;
  return copyInlineGlobals(config, {
    ...config,
    rules: filtered,
    [skippedRuleIds]: skipped,
  });
}
