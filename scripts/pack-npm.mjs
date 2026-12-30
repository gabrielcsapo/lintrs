// Stages and packs the lintrs npm packages for the CURRENT platform:
//   dist/npm/lintrs/            the JS host + oxlint's JS plugin runtime +
//                               tsrs SDK + bin/lintrs.js launcher
//   dist/npm/@lintrs/<target>/  the Rust binary, dylibs and .node binding
//   dist/npm/@lintrs/sdk-<target>/  the rule-crate SDK (sdk/deps) for this target
//   dist/npm/@lintrs/sdk/       opt-in SDK installer (optional platform deps)
// Run `npm run build:native` first so target/lintrs-native exists.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

import { emitTsrsSdk } from "../host/type-services/sdk-emit.mjs";

const root = resolve(import.meta.dirname, "..");
const out = join(root, "dist/npm");

function command(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    ...options,
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim());
  return result.stdout;
}

// Locate the tsrs SDK the same way scripts/dist.mjs does: through the Cargo
// metadata of a tsrs git dependency.
const native = join(root, "target/lintrs-native");
const extension = process.platform === "darwin" ? "dylib" : "so";
for (const artifact of [
  join(native, "bin/lintrs"),
  join(native, "lib", `liblintrs.${extension}`),
  join(native, "lib", `liblintrs_rule_api.${extension}`),
  join(native, "lib/liblintrs.node"),
])
  if (!existsSync(artifact))
    throw new Error(`Missing ${artifact}; run npm run build:native first`);

const target = /^host: (.+)$/mu.exec(command("rustc", ["-vV"]))?.[1];
if (target === undefined) throw new Error("Cannot determine Rust host target");
const metadataArgs = [
  "metadata",
  "--filter-platform",
  target,
  "--format-version",
  "1",
  "--manifest-path",
  join(root, "Cargo.toml"),
];
let metadataRaw;
try {
  metadataRaw = command("cargo", [
    "metadata",
    "--offline",
    ...metadataArgs.slice(1),
  ]);
} catch {
  metadataRaw = command("cargo", [
    "metadata",
    "--locked",
    ...metadataArgs.slice(1),
  ]);
}
const metadata = JSON.parse(metadataRaw);
const sibling = metadata.packages.find(
  item =>
    item.name.startsWith("tsrs_") &&
    item.name !== "tsrs_api" &&
    item.source?.startsWith("git+https://github.com/oxc-project/tsrs"),
);
if (sibling === undefined)
  throw new Error("Cannot locate the tsrs checkout through Cargo metadata");
const tsrs = resolve(dirname(sibling.manifest_path), "../..");
const sdk = join(tsrs, "npm/tsrs");
if (!existsSync(join(sdk, "package.json")))
  throw new Error(`The tsrs SDK is missing at ${sdk}`);

const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const version = manifest.version;
const abi = createRequire(import.meta.url)(
  join(native, "lib/liblintrs.node"),
).nativeAbi();
const platformDir =
  { darwin: "@lintrs/darwin-arm64", linux: "@lintrs/linux-x64-gnu" }[
    `${process.platform === "linux" ? "linux" : process.platform}`
  ] ??
  (() => {
    throw new Error(
      `Unsupported platform for npm packing: ${process.platform}`,
    );
  })();

rmSync(out, { recursive: true, force: true });

// ---- Main package: lintrs ----
const main = join(out, "lintrs");
mkdirSync(join(main, "bin"), { recursive: true });
cpSync(join(root, "bin/lintrs.js"), join(main, "bin/lintrs.js"));
chmodSync(join(main, "bin/lintrs.js"), 0o755);
cpSync(join(root, "host"), join(main, "host"), {
  recursive: true,
  filter: source =>
    !source.endsWith(".test.mjs") &&
    !source.includes(`${join("host", "test-support")}`) &&
    !source.includes(`${join("host", ".fixture")}`) &&
    !source.includes(`${join("host", ".workspace")}`),
});
chmodSync(join(main, "host/native/build.mjs"), 0o755);
// oxlint's JS plugin runtime, which host/engine.mjs imports from
// ../vendor/oxlint-runtime; the build inputs stay in the repository.
for (const file of [
  "runtime.js",
  "LICENSE",
  "THIRD-PARTY-LICENSES.md",
  "README.md",
])
  cpSync(
    join(root, "vendor/oxlint-runtime", file),
    join(main, "vendor/oxlint-runtime", file),
  );
emitTsrsSdk(sdk, join(main, "tsrs-sdk"));
cpSync(join(tsrs, "LICENSE"), join(main, "tsrs-sdk/LICENSE"));
for (const file of ["LICENSE", "NOTICE", "README.md"])
  cpSync(join(root, file), join(main, file));
writeFileSync(
  join(main, "package.json"),
  JSON.stringify(
    {
      name: "@lintrs/cli",
      version,
      description: manifest.description,
      license: "MIT",
      type: "module",
      engines: { node: ">=24" },
      repository: {
        type: "git",
        url: "https://github.com/gabrielcsapo/lintrs",
      },
      homepage: "https://gabrielcsapo.github.io/lintrs/",
      bin: {
        lintrs: "bin/lintrs.js",
        "lintrs-native": "host/native/build.mjs",
      },
      exports: {
        "./native": "./host/native/index.mjs",
        "./typescript": "./host/native/typescript.mjs",
        "./package.json": "./package.json",
      },
      files: [
        "bin",
        "host",
        "vendor",
        "tsrs-sdk",
        "LICENSE",
        "NOTICE",
        "README.md",
      ],
      dependencies: {
        eslint: manifest.dependencies.eslint,
        typescript: manifest.dependencies.typescript,
      },
      optionalDependencies: {
        "@lintrs/darwin-arm64": version,
        "@lintrs/linux-x64-gnu": version,
      },
    },
    null,
    2,
  ) + "\n",
);

// ---- Platform package: @lintrs/<platform> ----
const platform = join(out, platformDir);
mkdirSync(join(platform, "bin"), { recursive: true });
mkdirSync(join(platform, "lib"), { recursive: true });
cpSync(join(native, "bin/lintrs"), join(platform, "bin/lintrs"));
chmodSync(join(platform, "bin/lintrs"), 0o755);
cpSync(join(native, "lib"), join(platform, "lib"), { recursive: true });
cpSync(join(native, "rules"), join(platform, "rules"), { recursive: true });
cpSync(join(root, "LICENSE"), join(platform, "LICENSE"));
const platformManifest = {
  name: platformDir,
  version,
  description: `Prebuilt lintrs binary for ${platformDir.split("/")[1]}`,
  license: "MIT",
  repository: { type: "git", url: "https://github.com/gabrielcsapo/lintrs" },
  files: ["bin", "lib", "rules"],
  lintrs: { abi },
};
if (process.platform === "darwin") {
  platformManifest.os = ["darwin"];
  platformManifest.cpu = ["arm64"];
} else {
  platformManifest.os = ["linux"];
  platformManifest.cpu = ["x64"];
  platformManifest.libc = ["glibc"];
}
writeFileSync(
  join(platform, "package.json"),
  JSON.stringify(platformManifest, null, 2) + "\n",
);

// ---- Rule-crate SDK: @lintrs/sdk and @lintrs/sdk-<platform> ----
// Only rule authors compiling crates from source need it, so it is a
// separate, opt-in package. The platform package must match the runtime
// exactly; host/native/home.mjs checks its version.
const sdkPlatformName = `@lintrs/sdk-${platformDir.split("/")[1]}`;
const sdkPlatform = join(out, sdkPlatformName);
mkdirSync(sdkPlatform, { recursive: true });
cpSync(join(native, "sdk/deps"), join(sdkPlatform, "deps"), {
  recursive: true,
});
for (const file of ["LICENSE", "NOTICE"])
  cpSync(join(root, file), join(sdkPlatform, file));
writeFileSync(
  join(sdkPlatform, "package.json"),
  JSON.stringify(
    {
      ...platformManifest,
      name: sdkPlatformName,
      description: `lintrs rule-crate SDK for ${platformDir.split("/")[1]}`,
      files: ["deps", "NOTICE"],
    },
    null,
    2,
  ) + "\n",
);
const sdkMain = join(out, "@lintrs/sdk");
mkdirSync(sdkMain, { recursive: true });
for (const file of ["LICENSE", "NOTICE"])
  cpSync(join(root, file), join(sdkMain, file));
writeFileSync(
  join(sdkMain, "README.md"),
  `# @lintrs/sdk

The SDK for compiling lintrs native rule crates from source. Install it with
the same version as \`@lintrs/cli\`:

\`\`\`sh
npm i -D @lintrs/sdk@${version}
\`\`\`

Prebuilt rule packages do not need it. See
https://gabrielcsapo.github.io/lintrs/guide/packaging.
`,
);
writeFileSync(
  join(sdkMain, "package.json"),
  JSON.stringify(
    {
      name: "@lintrs/sdk",
      version,
      description:
        "lintrs rule-crate SDK (installs the package for this platform)",
      license: "MIT",
      repository: {
        type: "git",
        url: "https://github.com/gabrielcsapo/lintrs",
      },
      homepage: "https://gabrielcsapo.github.io/lintrs/guide/packaging",
      files: ["README.md", "NOTICE"],
      optionalDependencies: {
        "@lintrs/sdk-darwin-arm64": version,
        "@lintrs/sdk-linux-x64-gnu": version,
      },
    },
    null,
    2,
  ) + "\n",
);

for (const directory of [main, platform, sdkPlatform, sdkMain]) {
  const packed = command("npm", ["pack", "--pack-destination", out], {
    cwd: directory,
  }).trim();
  process.stdout.write(`${join(out, packed.split("\n").pop())}\n`);
}
