// Public `@lintrs/cli/config` surface: opt-in deferred config and plugin
// helpers so large flat configs skip importing plugins that match no files.

export const LAZY_CONFIG = Symbol.for("lintrs.lazyConfig");
export const LAZY_PLUGIN = Symbol.for("lintrs.lazyPlugin");

const ALLOWED_LAZY_CONFIG_KEYS = new Set([
  "basePath",
  "files",
  "ignores",
  "load",
  "name",
  "rules",
]);

const ALLOWED_LAZY_PLUGIN_KEYS = new Set(["rules"]);

export function isLazyConfig(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    value[LAZY_CONFIG] === true &&
    typeof value.load === "function"
  );
}

export function isLazyPlugin(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof value[LAZY_PLUGIN] === "function"
  );
}

/**
 * Declares a file-scoped deferred flat config block. `load()` is only invoked
 * when at least one non-ignored discovered file matches `files` / `ignores`
 * (or when `files` is omitted and any non-ignored file survives `ignores`).
 * Materialized entries are spliced in-place at this position and scoped to
 * `files`, `ignores`, and `basePath`.
 */
export function lazyConfig(options) {
  if (typeof options !== "object" || options === null || Array.isArray(options))
    throw new TypeError("lazyConfig requires an options object");
  for (const key of Object.keys(options)) {
    if (!ALLOWED_LAZY_CONFIG_KEYS.has(key))
      throw new TypeError(
        `Unknown lazyConfig option "${key}"; return flat config properties from load()`,
      );
  }
  const { name, basePath, files, ignores, rules, load } = options;
  if (typeof load !== "function")
    throw new TypeError("lazyConfig requires a load function");
  if (name !== undefined && typeof name !== "string")
    throw new TypeError("lazyConfig name must be a string");
  if (basePath !== undefined && typeof basePath !== "string")
    throw new TypeError("lazyConfig basePath must be a string");
  if (files !== undefined && !Array.isArray(files))
    throw new TypeError("lazyConfig files must be an array");
  if (ignores !== undefined && !Array.isArray(ignores))
    throw new TypeError("lazyConfig ignores must be an array");
  if (
    rules !== undefined &&
    (!Array.isArray(rules) || rules.some(rule => typeof rule !== "string"))
  )
    throw new TypeError("lazyConfig rules must be an array of rule ID strings");
  return Object.freeze({
    [LAZY_CONFIG]: true,
    ...(name !== undefined ? { name } : {}),
    ...(basePath !== undefined ? { basePath } : {}),
    ...(files !== undefined ? { files: [...files] } : {}),
    ...(ignores !== undefined ? { ignores: [...ignores] } : {}),
    ...(rules !== undefined ? { rules: [...rules] } : {}),
    load,
  });
}

/**
 * Declares a deferred ESLint plugin entry for a flat config `plugins` map.
 * `loader()` is only invoked when at least one matched file actually needs
 * this plugin (an enabled rule, processor, or language in its namespace, or
 * `--print-config`). Optional `rules` names let lintrs recognize disable
 * directives for rules of this plugin even while it stays unloaded.
 */
export function lazyPlugin(loader, options = {}) {
  if (typeof loader !== "function")
    throw new TypeError("lazyPlugin requires a loader function");
  if (typeof options !== "object" || options === null || Array.isArray(options))
    throw new TypeError("lazyPlugin options must be an object");
  for (const key of Object.keys(options)) {
    if (!ALLOWED_LAZY_PLUGIN_KEYS.has(key))
      throw new TypeError(`Unknown lazyPlugin option "${key}"`);
  }
  const { rules } = options;
  if (
    rules !== undefined &&
    (!Array.isArray(rules) || rules.some(rule => typeof rule !== "string"))
  )
    throw new TypeError(
      "lazyPlugin rules must be an array of rule name strings",
    );
  return Object.freeze({
    [LAZY_PLUGIN]: loader,
    ...(rules !== undefined ? { rules: [...rules] } : {}),
  });
}
