// Argument parsing shared by the one-shot CLI and persistent worker
// requests, so both accept exactly the same values.

// ESLint's --concurrency values: "off", "auto", or a positive integer
// (optionator also accepts a leading "+").
export function parsePositiveInteger(value) {
  if (!/^\+?\d+$/u.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function parseSafeInteger(value) {
  if (!/^[+-]?\d+$/u.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export function parseMaxWarningsArg(value) {
  if (value === undefined || value === null) return undefined;
  const count = parseSafeInteger(String(value));
  if (count !== undefined) return count;
  throw new Error(
    `--max-warnings expects an integer; found ${JSON.stringify(value)}`,
  );
}

export function parseCacheStrategyArg(value) {
  if (value === undefined || value === null) return undefined;
  if (value === "metadata" || value === "content") return value;
  throw new Error(
    `--cache-strategy expects "metadata" or "content"; found ${JSON.stringify(value)}`,
  );
}

export function parseConcurrencyArg(value) {
  if (value === "off" || value === "auto") return value;
  const count = parsePositiveInteger(value);
  if (count !== undefined) return count;
  throw new Error(
    `--concurrency expects a positive integer, "auto", or "off"; found ${JSON.stringify(value)}`,
  );
}

export const VALID_FIX_TYPES = new Set([
  "directive",
  "problem",
  "suggestion",
  "layout",
]);

/**
 * Parses one or more `--fix-type` flag values (each possibly comma-separated)
 * into a deduplicated array of validated fix types, or `undefined` when unset.
 */
export function parseFixTypeArgs(values) {
  if (values === undefined || values === null) return undefined;
  const list = Array.isArray(values) ? values : [values];
  if (list.length === 0) return undefined;
  const parsed = [];
  for (const raw of list) {
    if (typeof raw !== "string" || raw.length === 0) {
      throw new Error(
        `--fix-type expects one or more of "directive", "problem", "suggestion", "layout"; found ${JSON.stringify(raw)}`,
      );
    }
    for (const item of raw.split(",")) {
      if (!VALID_FIX_TYPES.has(item)) {
        throw new Error(
          `--fix-type expects one or more of "directive", "problem", "suggestion", "layout"; found ${JSON.stringify(item)}`,
        );
      }
      if (!parsed.includes(item)) parsed.push(item);
    }
  }
  return parsed;
}

export function validateFixOptions({
  fix = false,
  fixDryRun = false,
  fixType,
  printConfig,
  warmCache = false,
}) {
  // ESLint (lib/cli.js) prints the config before it looks at the fix
  // options, so --print-config ignores them.
  if (printConfig !== undefined) return;
  const hasFixType = Array.isArray(fixType) && fixType.length > 0;
  if (warmCache && (fix || fixDryRun || hasFixType)) {
    throw new Error(
      "The --warm-cache option cannot be used with --fix, --fix-dry-run, or --fix-type.",
    );
  }
  if (fix && fixDryRun) {
    throw new Error(
      "The --fix option and the --fix-dry-run option cannot be used together.",
    );
  }
  if (hasFixType && !fix && !fixDryRun) {
    throw new Error(
      "The --fix-type option requires either --fix or --fix-dry-run.",
    );
  }
}
