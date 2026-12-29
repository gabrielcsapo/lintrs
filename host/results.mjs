import { nativeFixText } from "./native/fix-text.mjs";
import { hostCommand, inProcessBinding } from "./host-command.mjs";

export function formatUnix(results) {
  let total = 0;
  const lines = [];
  for (const result of results) {
    for (const message of result.messages) {
      total++;
      const severity = message.severity === 2 ? "Error" : "Warning";
      const rule =
        message.ruleId === null || message.ruleId === undefined
          ? ""
          : `/${message.ruleId}`;
      lines.push(
        `${result.filePath}:${message.line || 0}:${message.column || 0}: ${message.message} [${severity}${rule}]`,
      );
    }
  }
  let output = lines.join("\n");
  if (total > 0) output += `\n\n${total} problem${total === 1 ? "" : "s"}`;
  return `${output}\n`;
}

function isErrorMessage(message) {
  return message.fatal === true || message.severity === 2;
}

/** ESLint's `ESLint.getErrorResults`: keeps only error-level messages and
 * results that still have at least one error. */
export function getErrorResults(results) {
  const filtered = [];
  for (const result of results) {
    if (result.errorCount === 0) continue;
    if (
      result.warningCount === 0 &&
      (result.suppressedMessages === undefined ||
        result.suppressedMessages.every(isErrorMessage))
    ) {
      filtered.push(result);
      continue;
    }
    const messages = result.messages.filter(isErrorMessage);
    const suppressedMessages = (result.suppressedMessages ?? []).filter(
      isErrorMessage,
    );
    if (messages.length > 0) {
      filtered.push({
        ...result,
        messages,
        suppressedMessages,
        errorCount: messages.length,
        warningCount: 0,
        fixableWarningCount: 0,
      });
    }
  }
  return filtered;
}

export function evaluateMaxWarnings(results, maxWarnings) {
  let errorCount = 0;
  let warningCount = 0;
  for (const result of results) {
    errorCount += result.errorCount;
    warningCount += result.warningCount;
  }
  const exceeded =
    maxWarnings !== undefined && maxWarnings >= 0 && warningCount > maxWarnings;
  return {
    hasErrors: errorCount > 0,
    warningCount,
    tooManyWarnings: exceeded,
    resultsMeta: exceeded
      ? { maxWarningsExceeded: { maxWarnings, foundWarnings: warningCount } }
      : undefined,
  };
}

function toUtf16Fix(fix) {
  return {
    ...fix,
    text: "",
    textUtf16: Array.from({ length: fix.text.length }, (_, index) =>
      fix.text.charCodeAt(index),
    ),
  };
}

function isIllFormedFix(fix) {
  return typeof fix?.text === "string" && !fix.text.isWellFormed();
}

/** Encodes any ill-formed UTF-16 `fix.text` (unpaired surrogates) into
 * `textUtf16` in place so Rust UTF-8 JSON deserialization preserves exact
 * code units. Returns whether any fix needed encoding. */
export function encodeIllFormedFixes(messages) {
  let found = false;
  for (const message of messages) {
    if (isIllFormedFix(message.fix)) {
      message.fix = toUtf16Fix(message.fix);
      found = true;
    }
    if (message.suggestions !== undefined) {
      for (const suggestion of message.suggestions) {
        if (isIllFormedFix(suggestion.fix)) {
          suggestion.fix = toUtf16Fix(suggestion.fix);
          found = true;
        }
      }
    }
  }
  return found;
}

function hasIllFormedFixesInOutput(output) {
  for (const file of output.files ?? []) {
    for (const message of file.messages ?? []) {
      if (isIllFormedFix(message.fix)) return true;
      if (message.suggestions !== undefined) {
        for (const suggestion of message.suggestions)
          if (isIllFormedFix(suggestion.fix)) return true;
      }
    }
  }
  return false;
}

function reviveUtf16Fix(key, value) {
  if (key !== "fix" || value?.textUtf16 === undefined) return value;
  const { text: placeholder, textUtf16, ...rest } = value;
  if (placeholder !== "") throw new TypeError("Invalid UTF-16 fix placeholder");
  return { ...rest, text: nativeFixText({ textUtf16 }) };
}

export function parseFinalizedJson(json, hasIllFormedFix) {
  return hasIllFormedFix ? JSON.parse(json, reviveUtf16Fix) : JSON.parse(json);
}

export function createStreamingFinalizer(
  knownRules,
  keepSource = true,
  dropClean = false,
) {
  const binding = inProcessBinding();
  if (typeof binding?.createFinalizer !== "function") return undefined;
  return binding.createFinalizer(
    JSON.stringify(knownRules),
    keepSource,
    dropClean,
  );
}

export function attachStreamingFinalizer(token) {
  if (token === undefined) return undefined;
  const binding = inProcessBinding();
  if (typeof binding?.attachFinalizer !== "function") return undefined;
  return binding.attachFinalizer(token);
}

export function finalizeHost(output) {
  const illFormed = hasIllFormedFixesInOutput(output);
  const encoded = illFormed
    ? JSON.stringify(output, (key, value) =>
        key === "fix" && isIllFormedFix(value) ? toUtf16Fix(value) : value,
      )
    : JSON.stringify(output);
  return parseFinalizedJson(
    hostCommand("finalize-host", encoded, 256 * 1024 * 1024),
    illFormed,
  );
}
