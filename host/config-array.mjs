function internals(eslintRequire) {
  try {
    const { ConfigArray, ConfigArraySymbol } = eslintRequire(
      "@eslint/config-array",
    );
    const { flatConfigSchema } = eslintRequire(
      "./config/flat-config-schema.js",
    );
    if (
      typeof ConfigArray === "function" &&
      typeof ConfigArraySymbol?.schema === "symbol" &&
      typeof ConfigArraySymbol?.finalizeConfig === "symbol" &&
      typeof flatConfigSchema?.rules?.merge === "function"
    )
      return { ConfigArray, ConfigArraySymbol, flatConfigSchema };
  } catch {}
  return undefined;
}

/**
 * ESLint's FlatConfigArray, retaining normalized rule options between config
 * layers instead of deep-copying every accumulated rule at each one. Relies on
 * ESLint internals; when the consumer's ESLint lacks them, returns the stock
 * class unchanged.
 */
export function configArrayClass(eslintRequire) {
  const { FlatConfigArray } = eslintRequire("./config/flat-config-array.js");
  const found = internals(eslintRequire);
  if (found === undefined) return FlatConfigArray;
  const { ConfigArray, ConfigArraySymbol, flatConfigSchema } = found;
  const rulesSchema = flatConfigSchema.rules;

  return class extends FlatConfigArray {
    constructor(...args) {
      super(...args);
      const accumulated = new WeakSet();
      this[ConfigArraySymbol.schema] = new ConfigArray([], {
        schema: {
          ...flatConfigSchema,
          rules: {
            ...rulesSchema,
            merge(first, second) {
              if (second === undefined) return first;
              if (first === undefined && accumulated.has(second)) return second;
              const overlaps = Object.fromEntries(
                Object.keys(first ?? {})
                  .filter(id => id in second)
                  .map(id => [id, first[id]]),
              );
              const incoming = rulesSchema.merge(overlaps, second);
              const result = { ...first, ...incoming };
              accumulated.add(result);
              return result;
            },
          },
        },
      })[ConfigArraySymbol.schema];
    }

    [ConfigArraySymbol.finalizeConfig](config) {
      // ESLint applies default options in place; each final config needs its own copy.
      if (config.rules) config.rules = rulesSchema.merge({}, config.rules);
      return super[ConfigArraySymbol.finalizeConfig](config);
    }
  };
}
