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
  if (!quiet) return [];
  return Object.entries(config.rules ?? {})
    .filter(
      ([id, setting]) =>
        setting[0] === 1 || (setting[0] > 0 && overrides[id] === false),
    )
    .map(([id]) => id);
}

const PREFIX = /^[a-z]+(?:-[a-z]+)*$/u;

// Oxlint anchors this rule at the index signature, while typescript-eslint
// reports the enclosing declaration. Keep the diagnostic and fix unchanged.
export function oxlintReportLocation(id, descriptor) {
  if (
    id !== "@typescript-eslint/consistent-indexed-object-style" ||
    descriptor.messageId !== "preferRecord" ||
    descriptor.loc !== undefined ||
    descriptor.node?.type !== "TSInterfaceDeclaration" ||
    descriptor.node.body.body.length !== 1 ||
    descriptor.node.body.body[0].type !== "TSIndexSignature"
  )
    return undefined;
  const { line, column } = descriptor.node.body.body[0].loc.start;
  return { line, column: column + 1 };
}

/**
 * Extra comment prefixes that use ESLint's directive grammar
 * (`<prefix>-disable`, `-enable`, `-disable-line`, `-disable-next-line`),
 * from `settings.lintrs.directivePrefixes`. None by default, so only
 * `eslint-*` comments suppress diagnostics, as in ESLint.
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
  return [...new Set(configured)];
}
