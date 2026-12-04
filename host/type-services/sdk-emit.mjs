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
  for (const file of [
    "package.json",
    "UPSTREAM.json",
    "LICENSE",
    "NOTICE.txt",
  ]) {
    const candidate = join(source, file);
    if (existsSync(candidate)) cpSync(candidate, join(destination, file));
  }
  const libDir = join(source, "lib");
  if (existsSync(libDir))
    cpSync(libDir, join(destination, "lib"), { recursive: true });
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
