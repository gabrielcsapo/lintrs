#!/usr/bin/env node
// Rebuilds vendor/oxlint-runtime/runtime.js, oxlint's JS plugin runtime,
// from its sources (oxc apps/oxlint/src-js) at the revision pinned in
// vendor/oxlint-runtime/build/upstream.json, then applies lintrs's changes in
// vendor/oxlint-runtime/build/lintrs.patch. See vendor/oxlint-runtime/README.md.
//
// Usage: node scripts/vendor-oxlint-runtime.mjs [--oxc <oxc checkout>] [--update-lock]
//   --oxc          an existing oxc checkout at the pinned commit (otherwise
//                  the tag is cloned into a scratch directory)
//   --update-lock  resolve build/package.json afresh and rewrite
//                  build/package-lock.json (after changing versions there)
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

const root = resolve(import.meta.dirname, "..");
const vendor = join(root, "vendor/oxlint-runtime");
const build = join(vendor, "build");
const upstream = JSON.parse(readFileSync(join(build, "upstream.json"), "utf8"));
const args = process.argv.slice(2);
const option = name => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const updateLock = args.includes("--update-lock");

const run = (command, commandArgs, cwd) =>
  execFileSync(command, commandArgs, {
    cwd,
    stdio: ["ignore", "inherit", "inherit"],
  });

const scratch = mkdtempSync(join(tmpdir(), "lintrs-oxlint-runtime-"));
try {
  let oxc = option("--oxc");
  if (oxc === undefined) {
    oxc = join(scratch, "oxc");
    console.log(`[vendor] cloning ${upstream.repository} ${upstream.tag}`);
    run(
      "git",
      [
        "clone",
        "--quiet",
        "--depth",
        "1",
        "--branch",
        upstream.tag,
        "--filter=blob:none",
        "--sparse",
        upstream.repository,
        oxc,
      ],
      scratch,
    );
    run("git", ["sparse-checkout", "set", "apps/oxlint"], oxc);
  }
  oxc = resolve(oxc);
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: oxc,
    encoding: "utf8",
  }).trim();
  if (head !== upstream.commit)
    throw new Error(
      `${oxc} is at ${head}; build/upstream.json pins ${upstream.commit}`,
    );

  // A scratch copy of apps/oxlint with the layout its tsdown plugins and
  // sources expect (src-js/plugins/cfg.ts imports ../../node_modules/eslint).
  const work = join(scratch, "oxlint");
  const app = join(oxc, "apps/oxlint");
  cpSync(join(app, "src-js"), join(work, "src-js"), { recursive: true });
  cpSync(join(app, "tsdown_plugins"), join(work, "tsdown_plugins"), {
    recursive: true,
  });
  // The sources read the version from apps/oxlint/package.json.
  copyFileSync(join(app, "package.json"), join(work, "package.json"));
  copyFileSync(join(build, "entry.ts"), join(work, "src-js/lintrs.ts"));
  copyFileSync(join(build, "build.mjs"), join(work, "build.mjs"));
  // Dependencies install next to it, then move into its node_modules.
  const deps = join(scratch, "deps");
  mkdirSync(deps);
  copyFileSync(join(build, "package.json"), join(deps, "package.json"));
  const lock = join(build, "package-lock.json");
  if (updateLock || !existsSync(lock)) {
    console.log("[vendor] npm install (resolving build/package-lock.json)");
    run("npm", ["install", "--no-audit", "--no-fund"], deps);
    copyFileSync(join(deps, "package-lock.json"), lock);
  } else {
    copyFileSync(lock, join(deps, "package-lock.json"));
    console.log("[vendor] npm ci");
    run("npm", ["ci", "--no-audit", "--no-fund"], deps);
  }
  renameSync(join(deps, "node_modules"), join(work, "node_modules"));

  console.log("[vendor] bundling src-js/lintrs.ts");
  const bundled = join(work, "runtime.js");
  const modules = join(work, "modules.json");
  run(process.execPath, ["build.mjs", bundled, modules], work);

  const header = [
    "// oxlint's JS plugin runtime, bundled from oxc's apps/oxlint/src-js by",
    "// scripts/vendor-oxlint-runtime.mjs, plus build/lintrs.patch. Do not edit: see README.md.",
    `// Upstream: ${upstream.repository} ${upstream.tag} (${upstream.commit}), MIT (LICENSE).`,
    "// Bundled third-party packages: THIRD-PARTY-LICENSES.md.",
    "",
  ].join("\n");
  const code = readFileSync(bundled, "utf8");
  writeFileSync(
    join(vendor, "runtime.js"),
    header + code + (code.endsWith("\n") ? "" : "\n"),
  );
  // lintrs's changes to the bundle (build/lintrs.patch, listed in README.md).
  // `git apply` fails, writing nothing, if any hunk no longer applies.
  console.log("[vendor] applying build/lintrs.patch");
  run(
    "git",
    ["apply", "--whitespace=nowarn", join(build, "lintrs.patch")],
    root,
  );

  // The packages whose code the bundle contains, with their licenses.
  const packages = new Map();
  for (const id of JSON.parse(readFileSync(modules, "utf8"))) {
    const path = relative(work, id);
    const parts = path.split(sep);
    const at = parts.lastIndexOf("node_modules");
    if (at === -1) continue;
    const name = parts[at + 1].startsWith("@")
      ? `${parts[at + 1]}/${parts[at + 2]}`
      : parts[at + 1];
    const directory = join(work, ...parts.slice(0, at + 1), name);
    if (!packages.has(directory)) packages.set(directory, name);
  }
  let notices =
    "# Third-party code in runtime.js\n\n" +
    "Generated by scripts/vendor-oxlint-runtime.mjs: the packages oxlint's\n" +
    "runtime bundles, at the versions build/package-lock.json pins, with their\n" +
    "license texts.\n";
  for (const [directory, name] of [...packages].sort((a, b) =>
    a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0,
  )) {
    const manifest = JSON.parse(
      readFileSync(join(directory, "package.json"), "utf8"),
    );
    const licenseFile = ["LICENSE", "LICENSE.md", "LICENSE.txt", "license"]
      .map(file => join(directory, file))
      .find(file => existsSync(file));
    notices += `\n## ${name}@${manifest.version} (${manifest.license})\n\n`;
    notices +=
      licenseFile === undefined
        ? "No license file is included in the package.\n"
        : "```text\n" + readFileSync(licenseFile, "utf8").trim() + "\n```\n";
  }
  writeFileSync(join(vendor, "THIRD-PARTY-LICENSES.md"), notices);
  copyFileSync(join(oxc, "LICENSE"), join(vendor, "LICENSE"));
  console.log(
    `[vendor] wrote vendor/oxlint-runtime/runtime.js (${packages.size} bundled packages)`,
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
