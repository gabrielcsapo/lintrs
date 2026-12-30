/** `object` with some properties replaced, leaving lazy getters unevaluated. */
function overriding(object, replacements) {
  const properties = Object.getOwnPropertyDescriptors(object);
  for (const [key, value] of Object.entries(replacements))
    properties[key] = {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    };
  return Object.create(Object.getPrototypeOf(object), properties);
}

/**
 * The same flat config with some of its plugins' rules running in Rust.
 *
 * `replacements` maps a plugin's `meta.name` to a `nativePlugin` whose rules
 * take over the plugin's rules of the same name. Rule IDs, options, schemas and
 * disable comments stay as they are, and so does the original `create`, so
 * ESLint runs the resulting config with the plugin's own rules.
 */
export function withNativeRules(config, replacements) {
  const pending = new Set(Object.keys(replacements));
  // ESLint wants every entry to load the same object under a namespace.
  const replaced = new Map();
  const replacePlugin = plugin => {
    const name = plugin?.meta?.name;
    if (!Object.hasOwn(replacements, name)) return plugin;
    pending.delete(name);
    if (!replaced.has(plugin)) {
      const rules = {};
      for (const [id, native] of Object.entries(replacements[name].rules)) {
        const rule = plugin.rules?.[id];
        if (rule !== undefined)
          rules[id] = overriding(rule, {
            meta: overriding(rule.meta, { lintrs: native.meta.lintrs }),
          });
      }
      replaced.set(
        plugin,
        overriding(plugin, { rules: overriding(plugin.rules ?? {}, rules) }),
      );
    }
    return replaced.get(plugin);
  };
  const replaceEntry = entry => {
    if (Array.isArray(entry)) return entry.map(replaceEntry);
    if (entry?.plugins === undefined) return entry;
    return overriding(entry, {
      plugins: Object.fromEntries(
        Object.entries(entry.plugins).map(([namespace, plugin]) => [
          namespace,
          replacePlugin(plugin),
        ]),
      ),
    });
  };
  const result = replaceEntry(config);
  if (pending.size > 0)
    throw new Error(
      `withNativeRules: no config entry loads ${[...pending].join(" or ")}`,
    );
  return result;
}
