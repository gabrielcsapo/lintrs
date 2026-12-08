import { writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";

const BOM = "\uFEFF";

export const MAX_AUTOFIX_PASSES = 10;

function compareMessagesByFixRange(a, b) {
  return a.fix.range[0] - b.fix.range[0] || a.fix.range[1] - b.fix.range[1];
}

function compareMessagesByLocation(a, b) {
  return a.line - b.line || a.column - b.column;
}

/**
 * Applies non-overlapping fixes from `messages` to `sourceText` in a single
 * pass, matching ESLint's `SourceCodeFixer.applyFixes`.
 */
export function applyFixes(sourceText, messages, shouldFix = true) {
  if (shouldFix === false) {
    return {
      fixed: false,
      messages,
      output: sourceText,
    };
  }

  const remainingMessages = [];
  const fixes = [];
  const bom = sourceText.startsWith(BOM) ? BOM : "";
  const text = bom ? sourceText.slice(1) : sourceText;
  let lastPos = Number.NEGATIVE_INFINITY;
  let output = bom;

  function attemptFix(problem) {
    const { fix } = problem;
    const start = fix.range[0];
    const end = fix.range[1];

    // Leave overlapped or negative-range fixes as remaining messages.
    if (lastPos >= start || start > end) {
      remainingMessages.push(problem);
      return false;
    }

    // Remove BOM if a fix explicitly overwrites it.
    if ((start < 0 && end >= 0) || (start === 0 && fix.text.startsWith(BOM))) {
      output = "";
    }

    output += text.slice(Math.max(0, lastPos), Math.max(0, start));
    output += fix.text;
    lastPos = end;
    return true;
  }

  for (const problem of messages) {
    if (Object.hasOwn(problem, "fix") && problem.fix) {
      fixes.push(problem);
    } else {
      remainingMessages.push(problem);
    }
  }

  if (fixes.length > 0) {
    let fixesWereApplied = false;

    for (const problem of fixes.sort(compareMessagesByFixRange)) {
      if (typeof shouldFix !== "function" || shouldFix(problem)) {
        if (attemptFix(problem)) {
          fixesWereApplied = true;
        }
      } else {
        remainingMessages.push(problem);
      }
    }
    output += text.slice(Math.max(0, lastPos));

    return {
      fixed: fixesWereApplied,
      messages: remainingMessages.sort(compareMessagesByLocation),
      output,
    };
  }

  return {
    fixed: false,
    messages,
    output: bom + text,
  };
}

/**
 * Builds the `shouldFix` predicate for `--quiet` and `--fix-type`, matching
 * ESLint's `quietFixPredicate` and `shouldMessageBeFixed`.
 */
export function createFixPredicate({ quiet = false, fixTypes, getRule }) {
  const fixTypesSet =
    fixTypes === undefined || fixTypes === null || fixTypes.length === 0
      ? null
      : fixTypes instanceof Set
        ? fixTypes
        : new Set(fixTypes);
  if (!quiet && fixTypesSet === null) return true;
  return message => {
    if (quiet && message.severity !== 2) return false;
    if (fixTypesSet === null) return true;
    if (!message.ruleId) return fixTypesSet.has("directive");
    const rule = getRule?.(message.ruleId);
    return Boolean(rule?.meta && fixTypesSet.has(rule.meta.type));
  };
}

export function calculateStats(messages) {
  let errorCount = 0;
  let fatalErrorCount = 0;
  let warningCount = 0;
  let fixableErrorCount = 0;
  let fixableWarningCount = 0;

  for (const message of messages) {
    const fixable = message.fix !== undefined && message.fix !== null ? 1 : 0;
    if (message.fatal || message.severity === 2) {
      errorCount++;
      if (message.fatal) fatalErrorCount++;
      fixableErrorCount += fixable;
    } else {
      warningCount++;
      fixableWarningCount += fixable;
    }
  }

  return {
    errorCount,
    fatalErrorCount,
    warningCount,
    fixableErrorCount,
    fixableWarningCount,
  };
}

function normalizeMessage(message) {
  if (Array.isArray(message.suggestions) && message.suggestions.length === 0) {
    const { suggestions: _empty, ...rest } = message;
    return rest;
  }
  return message;
}

/**
 * Builds a finalized `LintResult` object in JS for files without directive
 * comments (matching Rust's `LintResult` serialization).
 */
export function buildLintResult({
  filePath,
  text,
  hasBOM = false,
  messages,
  suppressedMessages = [],
  usedDeprecatedRules = [],
  keepSource = true,
  output,
}) {
  const normalizedMessages = messages.map(normalizeMessage);
  const normalizedSuppressed = suppressedMessages.map(normalizeMessage);
  const stats = calculateStats(normalizedMessages);
  const result = {
    filePath,
    messages: normalizedMessages,
    suppressedMessages: normalizedSuppressed,
    ...stats,
    usedDeprecatedRules,
  };
  if (typeof output === "string") {
    result.output = output;
  } else if (keepSource && stats.errorCount + stats.warningCount > 0) {
    result.source = hasBOM ? `\uFEFF${text}` : text;
  }
  return result;
}

/**
 * Runs ESLint's multi-pass autofix loop (up to `MAX_AUTOFIX_PASSES` passes,
 * stopping early when no fixes apply, on fatal parse errors, or on circular
 * fixes, with a final verification pass if the last pass applied fixes).
 */
export function runAutofixLoop({
  initialText,
  lintPass,
  shouldFix,
  keepSource = true,
}) {
  let currentText = initialText;
  let previousText;
  let secondPreviousText;
  let fixed = false;
  let passNumber = 0;
  let lastResult;
  let lastFixResult;

  do {
    passNumber++;
    lastResult = lintPass(currentText, passNumber);
    lastFixResult = applyFixes(currentText, lastResult.messages, shouldFix);

    if (lastResult.messages.length === 1 && lastResult.messages[0].fatal) {
      break;
    }

    fixed = fixed || lastFixResult.fixed;

    secondPreviousText = previousText;
    previousText = currentText;
    currentText = lastFixResult.output;

    if (
      passNumber > 1 &&
      currentText.length === secondPreviousText.length &&
      currentText === secondPreviousText
    ) {
      break;
    }
  } while (lastFixResult.fixed && passNumber < MAX_AUTOFIX_PASSES);

  if (lastFixResult.fixed) {
    lastResult = lintPass(currentText, passNumber + 1);
  } else if (lastFixResult.messages !== lastResult.messages) {
    // As ESLint's verifyAndFix: the last pass's messages as applying fixes
    // left them, so fixes `shouldFix` declined follow the other messages at
    // their location, in fix order.
    lastResult = { ...lastResult, messages: lastFixResult.messages };
  }

  if (fixed) {
    const { source: _omitted, ...rest } = lastResult;
    return { ...rest, output: currentText };
  }

  if (!keepSource && Object.hasOwn(lastResult, "source")) {
    const { source: _omitted, ...rest } = lastResult;
    return rest;
  }

  return lastResult;
}

/**
 * Writes fixed file contents back to disk for every result carrying `output`,
 * matching `ESLint.outputFixes`.
 */
export function outputFixes(results) {
  for (const result of results) {
    if (typeof result.output === "string" && isAbsolute(result.filePath)) {
      writeFileSync(result.filePath, result.output);
    }
  }
}
