import assert from "node:assert/strict";
import { test } from "node:test";
import {
  directiveRuleIds,
  skippedDirectiveRules,
} from "./directive-options.mjs";

const known = new Set(["curly", "no-debugger", "no-console"]);
const isKnown = id => known.has(id);
const rules = { curly: [2], "no-debugger": [1], "no-console": [0] };

test("quiet directive exceptions leave enabled rule severities unchanged", () => {
  const config = {
    rules,
    settings: {
      lintrs: {
        quietUnusedDisableDirectives: { curly: false, "no-console": false },
      },
    },
  };
  assert.deepEqual(skippedDirectiveRules(config, true, isKnown), [
    "curly",
    "no-debugger",
  ]);
  assert.deepEqual(skippedDirectiveRules(config, false, isKnown), []);
  assert.equal(config.rules.curly[0], 2);
});

test("default warning handling and restored per-file settings remain strict", () => {
  assert.deepEqual(skippedDirectiveRules({ rules }, true, isKnown), [
    "no-debugger",
  ]);
  assert.deepEqual(
    skippedDirectiveRules(
      {
        rules,
        settings: { lintrs: { quietUnusedDisableDirectives: { curly: true } } },
      },
      true,
      isKnown,
    ),
    ["no-debugger"],
  );
});

for (const value of [null, false, [], { curly: "off" }]) {
  test(`rejects invalid directive settings ${JSON.stringify(value)}`, () => {
    assert.throws(
      () =>
        skippedDirectiveRules(
          { settings: { lintrs: { quietUnusedDisableDirectives: value } } },
          true,
          isKnown,
        ),
      /must map rule IDs to booleans/,
    );
  });
}

test("unknown rule IDs fail configuration instead of hiding a typo", () => {
  assert.throws(
    () =>
      skippedDirectiveRules(
        {
          settings: {
            lintrs: { quietUnusedDisableDirectives: { "missing/rule": false } },
          },
        },
        true,
        isKnown,
      ),
    /Unknown unused-directive rule: missing\/rule/,
  );
});

test("directive rule IDs cover every rule a disable or enable comment names", () => {
  const text = `// eslint-disable-next-line a/one, 'b/two' -- why, c/no
x; // eslint-disable-line  "c/three"
/* eslint-disable
   d/four,
   e/five -- reason */
/* eslint-enable f/six*/
/* eslint g/seven: "off" */
// oxlint-disable-next-line h/eight
// eslint-disable-line-not i/nine
/** eslint-disable j/ten */
`;
  assert.deepEqual([...directiveRuleIds(text)].sort(), [
    "a/one",
    "b/two",
    "c/three",
    "d/four",
    "e/five",
    "f/six",
  ]);
  assert.deepEqual([...directiveRuleIds("const eslint = 1;\n")], []);
});
