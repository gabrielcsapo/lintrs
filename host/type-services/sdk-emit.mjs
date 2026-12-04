import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SDK_EMIT_FORMAT_VERSION = 1;

function rewriteRelativeTsImports(code) {
  return code
    .replace(/(\bfrom\s*["'])(\.[^"']+)\.ts(["'])/gu, "$1$2.js$3")
    .replace(/(\bimport\s*["'])(\.[^"']+)\.ts(["'])/gu, "$1$2.js$3")
    .replace(/(\bimport\s*\(\s*["'])(\.[^"']+)\.ts(["']\s*\))/gu, "$1$2.js$3");
}

function withoutSourceCondition(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return value;
  const result = {};
  for (const [key, entry] of Object.entries(value))
    if (key !== "@typescript/source")
      result[key] = withoutSourceCondition(entry);
  return result;
}

function emitDirectory(sourceRoot, sourceDir, outDir) {
  mkdirSync(outDir, { recursive: true });
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const sourcePath = join(sourceDir, entry.name);
    const outPath = join(outDir, entry.name);
    if (entry.isDirectory()) {
      emitDirectory(sourceRoot, sourcePath, outPath);
    } else if (
      entry.name.endsWith(".d.ts") ||
      entry.name.endsWith(".enum.ts")
    ) {
      continue;
    } else if (entry.name.endsWith(".ts")) {
      const code = readFileSync(sourcePath, "utf8");
      const stripped = stripTypeScriptTypes(code, {
        mode: "transform",
        sourceUrl: relative(sourceRoot, sourcePath),
      });
      writeFileSync(
        `${outPath.slice(0, -3)}.js`,
        rewriteRelativeTsImports(stripped),
      );
    } else {
      cpSync(sourcePath, outPath);
    }
  }
}

/**
 * Pre-emits a raw tsrs `npm/tsrs` SDK checkout (containing `src/*.ts`) into a
 * self-contained plain ESM package in `outDir` (with `dist/*.js`, matching
 * `package.json`'s default `exports` and `#enums/*` `imports`).
 */
export function emitTsrsSdk(sourceRoot, outDir) {
  const source = resolve(sourceRoot);
  const destination = resolve(outDir);
  mkdirSync(destination, { recursive: true });
  for (const file of ["UPSTREAM.json", "LICENSE", "NOTICE.txt"]) {
    const candidate = join(source, file);
    if (existsSync(candidate)) cpSync(candidate, join(destination, file));
  }
  // The emitted package ships dist/ only, so its exports and imports drop
  // the `@typescript/source` condition, which points into src/: the host
  // runs with --conditions=@typescript/source for user code.
  const manifest = JSON.parse(
    readFileSync(join(source, "package.json"), "utf8"),
  );
  for (const field of ["exports", "imports"])
    if (manifest[field] !== undefined)
      manifest[field] = withoutSourceCondition(manifest[field]);
  writeFileSync(
    join(destination, "package.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  // lib/ holds the bundled libraries; vendor/ the code package.json's
  // `imports` map points at (#vscode-jsonrpc/node, for the async client).
  for (const directory of ["lib", "vendor"]) {
    const candidate = join(source, directory);
    if (existsSync(candidate))
      cpSync(candidate, join(destination, directory), { recursive: true });
  }
  emitDirectory(source, join(source, "src"), join(destination, "dist"));
  return destination;
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [sourceRoot, outDir] = process.argv.slice(2);
  if (sourceRoot === undefined || outDir === undefined)
    throw new Error("Usage: sdk-emit.mjs <sourceRoot> <outDir>");
  emitTsrsSdk(sourceRoot, outDir);
}
