import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

import { binary } from "./test-support/fixture.mjs";
import { createFlags, translateFlags } from "./type-services/flags.mjs";

const require = createRequire(import.meta.url);
const ts = require("typescript");

test("importing the type adapter does not load the fallback compiler", () => {
  const adapter = new URL("./type-services/adapter.mjs", import.meta.url);
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      import assert from "node:assert/strict";
      import { createRequire } from "node:module";
      const require = createRequire(process.argv[1]);
      await import(process.argv[1]);
      assert.equal(require.cache[require.resolve("typescript")] === undefined, true);
    `,
      adapter.href,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});

test(
  "typed native-only lint does not load typescript.js",
  { skip: !existsSync(binary) && "lintrs binary missing" },
  () => {
    const typeServices = new URL("./type-services.mjs", import.meta.url);
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import assert from "node:assert/strict";
      import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
      import { createRequire } from "node:module";
      import { tmpdir } from "node:os";
      import { join } from "node:path";
      const require = createRequire(process.argv[1]);
      const dir = mkdtempSync(join(tmpdir(), "lintrs-lazy-ts-"));
      try {
        const file = join(dir, "sample.ts");
        writeFileSync(file, "export const x: number = 1;\\n");
        writeFileSync(
          join(dir, "tsconfig.json"),
          JSON.stringify({ compilerOptions: { strict: true }, include: ["*.ts"] }),
        );
        const { createTypeServices } = await import(process.argv[1]);
        const services = await createTypeServices({
          configs: {
            getConfig: () => ({
              languageOptions: { parserOptions: { projectService: true } },
            }),
          },
          files: [file],
          root: process.cwd(),
        });
        try {
          // Simulates projectServiceError + finish without any JS typed rule.
          assert.equal(services.projectServiceError(file), undefined);
          services.finish(file);
          assert.equal(
            require.cache[require.resolve("typescript")],
            undefined,
          );
        } finally {
          services.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    `,
        typeServices.href,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          LINTRS_BINARY: binary,
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
  },
);

test("createFlags uses the consumer TypeScript flag layout", () => {
  const source = {
    api: {
      TypeFlags: { Null: 1, Object: 2 },
      ObjectFlags: {},
      SymbolFlags: {},
    },
    ast: { NodeFlags: {}, SyntaxKind: { EndOfFile: 0 } },
  };
  const consumer = {
    TypeFlags: { Null: 8, Object: 1048576 },
    ObjectFlags: {},
    SymbolFlags: {},
    NodeFlags: {},
    SyntaxKind: { EndOfFileToken: 1 },
  };
  const { flags } = createFlags(source, consumer);
  assert.equal(flags.type(1), 8);
  assert.equal(flags.type(2), 1048576);
  assert.equal(flags.type(3), 1048584);
});

test("translateFlags masks ignored bits and still rejects unknown bits", () => {
  const source = { A: 1, B: 2 };
  const target = { A: 16, B: 32 };
  const translate = translateFlags(source, target, "Test", [], 0xc0000000);
  assert.equal(translate(0), 0);
  assert.equal(translate(1), 16);
  assert.equal(translate(1 | 0x40000000), 16);
  assert.equal(translate(2 | 0x80000000), 32);
  assert.equal(translate(0xc0000000), 0);
  // Bits outside the ignored mask still fail loudly.
  assert.throws(() => translate(1 | 0x20000000), /Unsupported tsrs Test bits/u);
  assert.throws(() => translate(4), /Unsupported tsrs Test bits/u);
});

test("ObjectFlags translation accepts tsrs-only memo bits 30-31", () => {
  // The real tsrs SDK sets unnamed cache bits 30-31 on ObjectFlags; the
  // translator must mask them while still rejecting genuinely unknown bits.
  const sdk = {
    api: {
      TypeFlags: ts.TypeFlags,
      ObjectFlags: ts.ObjectFlags,
      SymbolFlags: ts.SymbolFlags,
    },
    ast: {
      NodeFlags: ts.NodeFlags,
      SyntaxKind: { ...ts.SyntaxKind, EndOfFile: ts.SyntaxKind.EndOfFileToken },
    },
  };
  const { flags } = createFlags(sdk);
  const reference = ts.ObjectFlags.Reference;
  assert.equal(flags.object(reference | 0x40000000), reference);
  assert.equal(flags.object(reference | 0x80000000), reference);
  assert.equal(flags.object(reference | 0xc0000000), reference);
  assert.equal(flags.object(0xc0000000), 0);
  assert.throws(
    () => flags.object(reference | 0x20000000),
    /Unsupported tsrs ObjectFlags bits/u,
  );
});

test("SymbolFlags translation drops tsrs's ReplaceableByMethod", () => {
  // tsrs's binder sets it on every JS \`this.x = …\` property; wrapping such a
  // symbol (e.g. for unbound-method) must not throw.
  const replaceableByMethod = 1 << 29;
  const sdk = {
    api: {
      TypeFlags: ts.TypeFlags,
      ObjectFlags: ts.ObjectFlags,
      SymbolFlags: {
        ...ts.SymbolFlags,
        ReplaceableByMethod: replaceableByMethod,
      },
    },
    ast: {
      NodeFlags: ts.NodeFlags,
      SyntaxKind: { ...ts.SyntaxKind, EndOfFile: ts.SyntaxKind.EndOfFileToken },
    },
  };
  const { flags } = createFlags(sdk);
  const property = ts.SymbolFlags.Property;
  assert.equal(flags.symbol(property | replaceableByMethod), property);
});
