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
