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
 * Wraps a lazy rule loader in a Proxy so `ruleFilter({ ruleId, rule })`
 * parameter destructuring does not trigger plugin/rule `require()` getters
 * unless the filter actually inspects a property on `rule`.
 */
export function lazyRuleProxy(load) {
  let resolved = false;
  let target;
  const getTarget = () => {
    if (!resolved) {
      resolved = true;
      target = load();
    }
    return target;
  };
  return new Proxy(Object.create(null), {
    get(_, prop) {
      const rule = getTarget();
      const value = rule?.[prop];
      return typeof value === "function" ? value.bind(rule) : value;
    },
    has(_, prop) {
      const rule = getTarget();
      return rule != null && prop in rule;
    },
    ownKeys() {
      const rule = getTarget();
      return rule != null ? Reflect.ownKeys(rule) : [];
    },
    getOwnPropertyDescriptor(_, prop) {
      const rule = getTarget();
      const descriptor =
        rule != null ? Object.getOwnPropertyDescriptor(rule, prop) : undefined;
      // A proxy may not report a property its target lacks as non-configurable,
      // as a frozen rule's are.
      return descriptor && { ...descriptor, configurable: true };
    },
  });
}

/**
 * `config` with the rules `selectRule` skips turned off, after inline
 * configuration. Skipped rule IDs are recorded under `skippedRuleIds`, so
 * their disable directives are not reported as unused, as in ESLint.
 */
export function filterConfigRules(config, rules, selectRule, lookupRule) {
  if (selectRule === undefined || config === undefined) return config;
  const skipped = [];
  const filtered = {};
  for (const [ruleId, setting] of Object.entries(config.rules ?? {})) {
    const severity = setting[0];
    if (severity > 0) {
      const existing = rules.get(ruleId);
      const rule =
        existing !== undefined
          ? existing
          : lookupRule !== undefined
            ? lazyRuleProxy(() => lookupRule(ruleId))
            : lazyRuleProxy(() => config.getRuleDefinition?.(ruleId));
      if (!selectRule({ ruleId, severity, rule })) {
        skipped.push(ruleId);
        filtered[ruleId] = [0, ...setting.slice(1)];
        continue;
      }
    }
    filtered[ruleId] = setting;
  }
  if (skipped.length === 0) return config;
  return copyInlineGlobals(config, {
    ...config,
    rules: filtered,
    [skippedRuleIds]: skipped,
  });
}

/** `filterConfigRules` once per config object: files share configs. */
export function createConfigFilter(rules, selectRule, lookupRule) {
  if (selectRule === undefined) return config => config;
  const filtered = new WeakMap();
  return config => {
    if (config === undefined) return config;
    let result = filtered.get(config);
    if (result === undefined) {
      result = filterConfigRules(config, rules, selectRule, lookupRule);
      filtered.set(config, result);
    }
    return result;
  };
}
