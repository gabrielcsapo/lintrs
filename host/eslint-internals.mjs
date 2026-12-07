/**
 * Loads ESLint's lazy built-in rule map directly without evaluating
 * `eslint/use-at-your-own-risk` (which eagerly loads `ESLint`, `LegacyESLint`,
 * `Linter`, and `FileEnumerator`). Falls back to `eslint/use-at-your-own-risk`
 * when ESLint's internal layout differs.
 */
export function loadBuiltinRules(eslintRequire, projectRequire) {
  try {
    const rules = eslintRequire("./rules");
    if (typeof rules?.get === "function" && typeof rules?.keys === "function") {
      return rules;
    }
  } catch {}
  return projectRequire("eslint/use-at-your-own-risk").builtinRules;
}

/**
 * Loads ESLint's `SourceCode` constructor directly without evaluating
 * `eslint`'s main entry point (`lib/api.js`), which eagerly loads `ESLint`,
 * `LegacyESLint`, `Linter`, and `RuleTester`. Falls back to
 * `require("eslint").SourceCode` when ESLint's internal layout differs.
 */
export function loadSourceCode(eslintRequire, projectRequire) {
  for (const subpath of ["./languages/js/source-code", "./source-code"]) {
    try {
      const mod = eslintRequire(subpath);
      if (typeof mod?.SourceCode === "function") return mod.SourceCode;
    } catch {}
  }
  return projectRequire("eslint").SourceCode;
}
