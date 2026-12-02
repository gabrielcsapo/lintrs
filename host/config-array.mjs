export function configArrayClass(eslintRequire) {
  const { FlatConfigArray } = eslintRequire("./config/flat-config-array.js");
  const { ConfigArray, ConfigArraySymbol } = eslintRequire(
    "@eslint/config-array",
  );
  const { flatConfigSchema } = eslintRequire("./config/flat-config-schema.js");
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
