const ESCAPE_REGEX = /[.*+?^${}()|[\]\\]/gu;

/**
 * Expand simple brace alternations like `{ts,tsx}` or `{,lib/,sub/}`.
 * Returns `null` when braces are unbalanced, exceed `maxBranches`, or use
 * syntax outside comma alternation (e.g. `{1..5}` ranges or single-item `{a}`).
 */
export function expandBraces(pattern, maxBranches = 64) {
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

const escapeRegex = text => text.replace(ESCAPE_REGEX, "\\$&");

function compileSimpleBranch(pattern) {
  if (pattern === "" || pattern.startsWith("/") || pattern.includes("//"))
    return null;
  if (/[!\\[\]()+@|{}]/u.test(pattern)) return null;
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

  const compileSegment = segment => {
    if (segment === "*") return "[^/]+";
    let result = "";
    for (let i = 0; i < segment.length; i++) {
      const ch = segment[i];
      if (ch === "*") result += "[^/]*";
      else if (ch === "?") result += "[^/]";
      else result += escapeRegex(ch);
    }
    return result;
  };

  let body = "";
  for (let i = 0; i < collapsed.length; i++) {
    const segment = collapsed[i];
    if (segment === "**") {
      if (i === 0) body += "(?:.+/)?";
      else if (i === collapsed.length - 1)
        body += trailingSlash ? "(?:/.*)?/" : "/.*";
      else body += "/(?:.+/)?";
    } else {
      if (i > 0 && collapsed[i - 1] !== "**") body += "/";
      body += compileSegment(segment);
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
 * into a direct RegExp when it only uses literals, `*`, `?`, `**`, and simple
 * brace alternations. Returns `null` for any exotic syntax so callers fall back
 * to `Minimatch`.
 */
export function compileFastGlob(pattern) {
  // A leading `#` makes the pattern a minimatch comment, matching nothing.
  if (
    typeof pattern !== "string" ||
    pattern.startsWith("!") ||
    pattern.startsWith("#") ||
    pattern.includes("\\")
  )
    return null;
  if (/[[\]()+@|]/u.test(pattern)) return null;
  const branches = pattern.includes("{") ? expandBraces(pattern) : [pattern];
  if (branches === null) return null;
  const bodies = [];
  for (const branch of branches) {
    const body = compileSimpleBranch(branch);
    if (body === null) return null;
    bodies.push(body);
  }
  // Non-Unicode `s` flag matches UTF-16 code units (including `\n`), matching minimatch.
  return new RegExp(`^(?:${bodies.join("|")})$`, "s");
}
