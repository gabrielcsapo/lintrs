// Argument parsing shared by the one-shot CLI and persistent worker
// requests, so both accept exactly the same values.

// ESLint's --concurrency values: "off", "auto", or a positive integer
// (optionator also accepts a leading "+").
export function parsePositiveInteger(value) {
  if (!/^\+?\d+$/u.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function parseConcurrencyArg(value) {
  if (value === "off" || value === "auto") return value;
  const count = parsePositiveInteger(value);
  if (count !== undefined) return count;
  throw new Error(
    `--concurrency expects a positive integer, "auto", or "off"; found ${JSON.stringify(value)}`,
  );
}
