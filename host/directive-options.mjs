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
