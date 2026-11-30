import assert from "node:assert/strict";
import { test } from "node:test";
import { skippedDirectiveRules } from "./directive-options.mjs";

const known = new Set(["curly", "no-debugger", "no-console"]);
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
  assert.deepEqual(skippedDirectiveRules(config, true, known), [
    "curly",
    "no-debugger",
  ]);
  assert.deepEqual(skippedDirectiveRules(config, false, known), []);
  assert.equal(config.rules.curly[0], 2);
});

test("default warning handling and restored per-file settings remain strict", () => {
  assert.deepEqual(skippedDirectiveRules({ rules }, true, known), [
    "no-debugger",
  ]);
  assert.deepEqual(
    skippedDirectiveRules(
      {
        rules,
        settings: { lintrs: { quietUnusedDisableDirectives: { curly: true } } },
      },
      true,
      known,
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
          known,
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
        known,
      ),
    /Unknown unused-directive rule: missing\/rule/,
  );
});
