const ESCAPE_REGEX = /[.*+?^${}()|[\]\\]/gu;
const SAFE_ALT_PART = /^[A-Za-z0-9_.*?-]+$/u;
const SAFE_AT_EXTGLOB_BODY = /^[A-Za-z0-9_.*?-]+(?:\|[A-Za-z0-9_.*?-]*)*$/u;

/**
 * Expand simple brace alternations like `{ts,tsx}` or `{,lib/,sub/}`.
 * Returns `null` when braces are unbalanced, exceed `maxBranches`, or use
 * syntax outside comma alternation (e.g. `{1..5}` ranges or single-item `{a}`).
 */
export function expandBraces(pattern, maxBranches = 256) {
  // minimatch's brace expansion leaves `${...}` literal; don't expand it.
  if (pattern.includes("${")) return null;
  let depth = 0;
  let start = -1;
  let end = -1;
  let partStart = -1;
  const parts = [];
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "{") {
      if (depth === 0) {
        start = i;
        partStart = i + 1;
      }
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth < 0) return null;
      if (depth === 0) {
        end = i;
        parts.push(pattern.slice(partStart, i));
        break;
      }
    } else if (ch === "," && depth === 1) {
      parts.push(pattern.slice(partStart, i));
      partStart = i + 1;
    }
  }
  if (depth !== 0) return null;
  if (start === -1) return [pattern];
  if (parts.length < 2) return null;
  const prefix = pattern.slice(0, start);
  const suffix = pattern.slice(end + 1);
  const out = [];
  for (const part of parts) {
    const expanded = expandBraces(
      prefix + part + suffix,
      maxBranches - out.length,
    );
    if (expanded === null) return null;
    for (const branch of expanded) {
      out.push(branch);
      if (out.length > maxBranches) return null;
    }
  }
  return out;
}

function expandAtExtglobOne(pattern, maxBranches) {
  const open = pattern.indexOf("@(");
  if (open === -1) return [pattern];
  const close = pattern.indexOf(")", open + 2);
  if (close === -1) return null;
  const inner = pattern.slice(open + 2, close);
  if (!SAFE_AT_EXTGLOB_BODY.test(inner)) return null;
  const prefix = pattern.slice(0, open);
  const suffix = pattern.slice(close + 1);
  const parts = inner.split("|");
  const out = [];
  for (const part of parts) {
    const expanded = expandAtExtglobOne(
      prefix + part + suffix,
      maxBranches - out.length,
    );
    if (expanded === null) return null;
    for (const branch of expanded) {
      out.push(branch);
      if (out.length > maxBranches) return null;
    }
  }
  return out;
}

// Expand both simple `{a,b}` brace alternations and single-segment `@(a|b)`
// extglobs (such as `**/*.stories.@(ts|tsx|js|jsx|mjs|cjs)`). Returns `null`
// for any unsupported syntax or if total branches exceed `maxBranches`.
export function expandAlternations(pattern, maxBranches = 256) {
  const braceExpanded = pattern.includes("{")
    ? expandBraces(pattern, maxBranches)
    : [pattern];
  if (braceExpanded === null) return null;
  if (!pattern.includes("@(")) return braceExpanded;
  const out = [];
  for (const item of braceExpanded) {
    const expanded = item.includes("@(")
      ? expandAtExtglobOne(item, maxBranches - out.length)
      : [item];
    if (expanded === null) return null;
    for (const branch of expanded) {
      out.push(branch);
      if (out.length > maxBranches) return null;
    }
  }
  return out;
}

const escapeRegex = text => text.replace(ESCAPE_REGEX, "\\$&");

function compileWildcardChunk(chunk) {
  let result = "";
  for (let i = 0; i < chunk.length; i++) {
    const ch = chunk[i];
    if (ch === "*") result += "[^/]*";
    else if (ch === "?") result += "[^/]";
    else result += escapeRegex(ch);
  }
  return result;
}

function compileInlineSegment(segment) {
  if (!segment.includes("{") && !segment.includes("@(")) {
    if (segment === "" || segment === "." || segment === "..") return null;
    if (segment.includes("**")) return null;
    if (/[!\\[\]()+@|{}]/u.test(segment)) return null;
    if (segment === "*") return "[^/]+";
    return compileWildcardChunk(segment);
  }
  if (segment.includes("${") || segment.includes("**")) return null;

  const tokens = [];
  let cursor = 0;
  let totalStars = 0;
  let groupHasStar = false;
  while (cursor < segment.length) {
    const nextBrace = segment.indexOf("{", cursor);
    const nextAt = segment.indexOf("@(", cursor);
    let open = -1;
    let isBrace = false;
    if (nextBrace !== -1 && (nextAt === -1 || nextBrace < nextAt)) {
      open = nextBrace;
      isBrace = true;
    } else if (nextAt !== -1) {
      open = nextAt;
    }
    if (open === -1) {
      const tail = segment.slice(cursor);
      if (/[!\\[\]()+@|{}]/u.test(tail)) return null;
      if (tail.includes("*")) totalStars++;
      tokens.push({ kind: "chunk", value: tail });
      break;
    }
    if (open > cursor) {
      const chunk = segment.slice(cursor, open);
      if (/[!\\[\]()+@|{}]/u.test(chunk)) return null;
      if (chunk.includes("*")) totalStars++;
      tokens.push({ kind: "chunk", value: chunk });
    }
    if (isBrace) {
      const close = segment.indexOf("}", open + 1);
      if (close === -1) return null;
      const body = segment.slice(open + 1, close);
      const parts = body.split(",");
      if (parts.length < 2) return null;
      for (const part of parts) {
        if (!SAFE_ALT_PART.test(part) || part.includes("**")) return null;
        if (part.includes("*")) {
          groupHasStar = true;
          totalStars++;
        }
      }
      tokens.push({ kind: "group", parts });
      cursor = close + 1;
    } else {
      const close = segment.indexOf(")", open + 2);
      if (close === -1) return null;
      const body = segment.slice(open + 2, close);
      const parts = body.split("|");
      for (const part of parts) {
        if (!SAFE_ALT_PART.test(part) || part.includes("**")) return null;
        if (part.includes("*")) {
          groupHasStar = true;
          totalStars++;
        }
      }
      tokens.push({ kind: "group", parts });
      cursor = close + 1;
    }
  }

  // Avoid `*` across group boundaries combining into `**`.
  if (groupHasStar && totalStars > 1) return null;

  // Guard against any branch becoming standalone `*`, `.`, or `..`.
  if (tokens.length === 1) {
    const { parts } = tokens[0];
    if (parts.some(p => p === "*" || p === "." || p === "..")) return null;
  } else if (
    tokens.every(t =>
      t.kind === "chunk"
        ? /^\.+$/u.test(t.value)
        : t.parts.some(p => /^\.+$/u.test(p)),
    )
  ) {
    return null;
  }

  let out = "";
  for (const token of tokens) {
    if (token.kind === "chunk") {
      out += compileWildcardChunk(token.value);
    } else {
      out += `(?:${token.parts.map(compileWildcardChunk).join("|")})`;
    }
  }
  return out;
}

// Compile a single-branch (or segment-local `{a,b}` / `@(a|b)`) glob into a
// linear regex body without Cartesian branch duplication. Returns `null` when
// braces/extglobs span `/` or use edge-case forms better handled via expansion.
function compileInlinePattern(pattern) {
  if (pattern === "" || pattern.startsWith("/") || pattern.includes("//"))
    return null;
  const trailingSlash = pattern.endsWith("/");
  const trimmed = trailingSlash ? pattern.slice(0, -1) : pattern;
  if (trimmed === "") return null;
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") return null;
    if (segment.includes("**") && segment !== "**") return null;
  }
  const collapsed = [];
  for (const segment of segments) {
    if (segment === "**" && collapsed[collapsed.length - 1] === "**") continue;
    collapsed.push(segment);
  }
  // Standalone `**` / `**/` has empty-string edge cases; let minimatch handle it.
  if (collapsed.length === 1 && collapsed[0] === "**") return null;

  let body = "";
  for (let i = 0; i < collapsed.length; i++) {
    const segment = collapsed[i];
    if (segment === "**") {
      if (i === 0) body += "(?:.+/)?";
      else if (i === collapsed.length - 1)
        body += trailingSlash ? "(?:/.*)?/" : "/.*";
      else body += "/(?:.+/)?";
    } else {
      const compiled = compileInlineSegment(segment);
      if (compiled === null) return null;
      if (i > 0 && collapsed[i - 1] !== "**") body += "/";
      body += compiled;
    }
  }
  if (trailingSlash) {
    if (collapsed[collapsed.length - 1] !== "**") body += "/";
  } else if (collapsed[collapsed.length - 1] !== "**") {
    body += "/?";
  }
  return body;
}

/**
 * Compile a positive minimatch glob (with `{ dot: true, allowWindowsEscape: true }`)
 * into a linear regex source string (`^(?:...)$`) when it only uses literals,
 * `*`, `?`, `**`, simple brace alternations, and safe `@(a|b)` extglobs.
 * Returns `null` for any exotic syntax so callers fall back to `Minimatch`.
 */
export function compileFastGlobSource(pattern) {
  // A leading `#` makes the pattern a minimatch comment, matching nothing.
  if (
    typeof pattern !== "string" ||
    pattern.startsWith("!") ||
    pattern.startsWith("#") ||
    pattern.includes("\\")
  )
    return null;
  if (/[[\]+]/u.test(pattern)) return null;
  // Prefer a single linear regex when `{a,b}` / `@(a|b)` alternations stay
  // within path segments, avoiding exponential backtracking across `**`.
  const inlineBody = compileInlinePattern(pattern);
  if (inlineBody !== null) {
    return `^(?:${inlineBody})$`;
  }
  const branches =
    pattern.includes("{") || pattern.includes("@(")
      ? expandAlternations(pattern)
      : null;
  if (branches === null) return null;
  const bodies = [];
  for (const branch of branches) {
    const body = compileInlinePattern(branch);
    if (body === null) return null;
    bodies.push(body);
  }
  return `^(?:${bodies.join("|")})$`;
}

/**
 * Compile a positive minimatch glob (with `{ dot: true, allowWindowsEscape: true }`)
 * into a direct RegExp when supported by `compileFastGlobSource`.
 */
export function compileFastGlob(pattern) {
  const source = compileFastGlobSource(pattern);
  // Non-Unicode `s` flag matches UTF-16 code units (including `\n`), matching minimatch.
  return source === null ? null : new RegExp(source, "s");
}
