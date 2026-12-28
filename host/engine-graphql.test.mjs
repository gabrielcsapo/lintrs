import assert from "node:assert/strict";
import { test } from "node:test";

import { fixture, run, oracle } from "./test-support/fixture.mjs";

test("Apollo runs unchanged GraphQL rules with schema services, fixes, and directives", async t => {
  const f = fixture(t, {
    graphql: true,
    rules: {
      "@graphql-eslint/naming-convention": [
        "error",
        { types: "PascalCase", FieldDefinition: "camelCase" },
      ],
      "@graphql-eslint/known-type-names": "error",
      "@graphql-eslint/no-deprecated": "warn",
      "@graphql-eslint/alphabetize": [
        "warn",
        { fields: ["ObjectTypeDefinition"] },
      ],
      "@graphql-eslint/require-description": [
        "warn",
        { types: true, FieldDefinition: true },
      ],
    },
    source: `# eslint-disable-next-line @graphql-eslint/naming-convention -- compatibility
type bad_name {
  zebra: Missing
  Bad_field: String
  apple: String
}
`,
  });
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  const expected = await oracle(f);
  assert.deepEqual(JSON.parse(actual.stdout)[0], expected);
});

test("Apollo preserves operations, fragment type information, and UTF-16 locations", async t => {
  const f = fixture(t, {
    graphql: true,
    rules: {
      "@graphql-eslint/known-argument-names": "error",
      "@graphql-eslint/fields-on-correct-type": "error",
      "@graphql-eslint/no-anonymous-operations": "error",
      "@graphql-eslint/scalar-leafs": "error",
    },
    source: `# emoji 😀\n{ greeting(unexpected: "😀") { missing } unknown }\n`,
  });
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  assert.deepEqual(JSON.parse(actual.stdout)[0], await oracle(f));
});

// Rules may look below the node they visit: ESLint gives every node its
// parent before any rule runs (SourceCode#traverse).
test("no-hashtag-description runs on GraphQL comments as in ESLint", async t => {
  const f = fixture(t, {
    graphql: true,
    rules: { "@graphql-eslint/no-hashtag-description": "error" },
    source: `# This file defines types.
# Represents a user
type User {
  # the id
  id: ID! # trailing
  # eslint-disable-next-line
  name: String
}

# Another
enum Role { ADMIN
  # user role
  USER }

input Filter {
  # the term
  term: String
}
# at the end
`,
  });
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  const expected = await oracle(f);
  assert.ok(expected.messages.length >= 4);
  assert.deepEqual(JSON.parse(actual.stdout)[0], expected);
});

test("every GraphQL node has its parent before rules run, as in ESLint", async t => {
  const f = fixture(t, {
    graphql: true,
    rules: {},
    source: "type Query {\n  greeting: String\n}\n",
    extraConfig: `{ files: ['**/*.graphql'], plugins: { local: { rules: { parents: {
  meta: { type: 'problem', schema: [] },
  create(context) {
    return { Document(node) {
      const below = context.sourceCode.getNodeByRangeIndex(context.sourceCode.text.indexOf('greeting'));
      const names = [];
      for (let current = below; current; current = current.parent) names.push(current.kind ?? current.type);
      context.report({ node, message: names.join(' < ') });
    } };
  } } } } }, rules: { 'local/parents': 'error' } }`,
  });
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  const expected = await oracle(f);
  assert.match(expected.messages[0].message, /Name < FieldDefinition/u);
  assert.deepEqual(JSON.parse(actual.stdout)[0], expected);
});

test("large GraphQL schemas and multi-worker GraphQL work stealing match single-threaded results without JS GraphQL parsing", async t => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } =
    await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const { join } = await import("node:path");
  const { binary, root } = await import("./test-support/fixture.mjs");

  const dir = mkdtempSync(join(root, "host", ".fixture-gql-scale-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');

  // Build an external > 70 KiB schema file to exercise unlocated Apollo schema AST loading.
  const schemaLines = ["type Query {"];
  for (let i = 0; i < 600; i++) {
    schemaLines.push(`  item${i}(limit: Int = 10): Item${i}`);
  }
  schemaLines.push("}");
  for (let i = 0; i < 600; i++) {
    schemaLines.push(
      `"""Description for Item${i}"""\ntype Item${i} {\n  id: ID!\n  label: String\n  count: Int\n}`,
    );
  }
  const schemaText = schemaLines.join("\n") + "\n";
  assert.ok(schemaText.length > 70 * 1024);
  writeFileSync(join(dir, "schema.graphql"), schemaText);

  const opsDir = join(dir, "ops");
  mkdirSync(opsDir, { recursive: true });
  const files = [];
  // > 256 .graphql files exercises multi-worker GraphQL batch stealing (cursor[2]).
  for (let i = 0; i < 270; i++) {
    const rel = `ops/op-${String(i).padStart(3, "0")}.graphql`;
    const body =
      i === 5 || i === 265
        ? `query BadOp${i} {\n  item0 {\n    id\n    missingField\n  }\n}\n`
        : `query GoodOp${i} {\n  item${i % 600} {\n    id\n    label\n  }\n}\n`;
    writeFileSync(join(dir, rel), body);
    files.push(rel);
  }

  writeFileSync(
    join(dir, "guard.mjs"),
    `import { createRequire } from 'node:module';
const Module = createRequire(import.meta.url)('node:module');
const orig = Module._load;
Module._load = function(specifier, ...args) {
  const loaded = orig.call(this, specifier, ...args);
  if (specifier === 'graphql') return new Proxy(loaded, {
    get(target, key) {
      if (['parse', 'parseValue', 'parseType', 'parseConstValue', 'buildSchema', 'Lexer'].includes(key))
        return () => { throw new Error('JavaScript GraphQL parser must not execute: ' + key); };
      return Reflect.get(target, key);
    },
  });
  return loaded;
};
`,
  );

  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import plugin from '@graphql-eslint/eslint-plugin';
export default [{
  files: ['ops/**/*.graphql'],
  plugins: { '@graphql-eslint': plugin },
  languageOptions: {
    parser: plugin.parser,
    parserOptions: { graphQLConfig: { schema: './schema.graphql' } },
  },
  rules: {
    '@graphql-eslint/fields-on-correct-type': 'error',
    '@graphql-eslint/known-type-names': 'error',
  },
}];
`,
  );

  const env = {
    ...process.env,
    NODE_OPTIONS: `--import=${join(dir, "guard.mjs")}`,
  };
  const single = spawnSync(
    binary,
    ["-f", "json", "--concurrency", "off", ...files],
    { cwd: dir, encoding: "utf8", env, maxBuffer: 32 * 1024 * 1024 },
  );
  assert.equal(single.status, 1, single.stderr);
  const parallel = spawnSync(
    binary,
    ["-f", "json", "--concurrency", "2", ...files],
    { cwd: dir, encoding: "utf8", env, maxBuffer: 32 * 1024 * 1024 },
  );
  assert.equal(parallel.status, 1, parallel.stderr);

  const singleResults = JSON.parse(single.stdout);
  const parallelResults = JSON.parse(parallel.stdout);
  assert.equal(singleResults.length, 270);
  assert.deepEqual(parallelResults, singleResults);
  const failing = singleResults.filter(r => r.errorCount > 0);
  assert.equal(failing.length, 2);
});
