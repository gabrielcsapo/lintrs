import assert from "node:assert/strict";
import { test } from "node:test";

import { nodeMaps } from "./type-services/node-maps.mjs";

const SyntaxKind = {
  SourceFile: 0,
  Identifier: 1,
  NumericLiteral: 2,
  ExportKeyword: 3,
  DefaultKeyword: 4,
  Decorator: 5,
};

function node(kind, start, end, children = []) {
  return {
    kind: SyntaxKind[kind],
    pos: start,
    end,
    getStart: () => start,
    forEachChild: visit => children.forEach(visit),
  };
}

function fixture(
  children,
  { start = 0, end = 100, syntaxKind = SyntaxKind } = {},
) {
  const rawFile = node("SourceFile", start, end, children);
  rawFile.text = " ".repeat(end);
  let kinds;
  const maps = nodeMaps(
    { text: rawFile.text, visitorKeys: {} },
    rawFile,
    {
      ts: { skipTrivia: (_text, position) => position },
      wrap: value => value,
      prepareFile: value => (kinds = value),
    },
    { ast: { SyntaxKind: syntaxKind } },
  );
  return { ...maps, rawFile, kinds };
}

test("range indexes distinguish colliding node kinds and preserve identities", () => {
  const identifier = node("Identifier", 4, 9);
  const literal = node("NumericLiteral", 4, 9);
  const { esTreeNodeToTSNodeMap: forward, tsNodeToESTreeNodeMap: reverse } =
    fixture([identifier, literal]);
  const estreeIdentifier = { type: "Identifier", range: [4, 9] };
  const estreeLiteral = { type: "Literal", range: [4, 9] };
  assert.equal(forward.get(estreeIdentifier), identifier);
  assert.equal(forward.get(estreeLiteral), literal);
  assert.equal(forward.get(estreeIdentifier), identifier);
  assert.equal(reverse.get(identifier), estreeIdentifier);
  assert.equal(reverse.get(literal), estreeLiteral);
});

test("multiple same-kind candidates still reject ambiguous mappings", () => {
  const { esTreeNodeToTSNodeMap: forward } = fixture([
    node("Identifier", 4, 9),
    node("NumericLiteral", 4, 9),
    node("Identifier", 4, 9),
  ]);
  assert.throws(
    () => forward.get({ type: "Identifier", range: [4, 9] }),
    /Cannot map Identifier.*\(2 matches\)/u,
  );
});

test("zero-width ranges and both source-file starts remain addressable", () => {
  const empty = node("Identifier", 8, 8);
  const { esTreeNodeToTSNodeMap: forward, rawFile } = fixture([empty], {
    start: 3,
  });
  assert.equal(forward.get({ type: "Identifier", range: [8, 8] }), empty);
  assert.equal(forward.get({ type: "Program", range: [0, 100] }), rawFile);
  assert.equal(forward.get({ type: "Program", range: [3, 100] }), rawFile);
});

test("duplicate range starts do not create ambiguous entries", () => {
  const exported = node("Identifier", 0, 9);
  exported.modifiers = [
    { kind: SyntaxKind.ExportKeyword, end: 0 },
    { kind: SyntaxKind.DefaultKeyword, end: 0 },
  ];
  const { esTreeNodeToTSNodeMap: forward, rawFile } = fixture([exported]);
  assert.equal(forward.get({ type: "Identifier", range: [0, 9] }), exported);
  assert.equal(forward.get({ type: "Program", range: [0, 100] }), rawFile);
});

test("modifier aliases skip decorators and stop at other modifiers", () => {
  const exported = node("Identifier", 2, 19);
  exported.modifiers = [
    { kind: SyntaxKind.Decorator, end: 4 },
    { kind: SyntaxKind.ExportKeyword, end: 7 },
    { kind: SyntaxKind.DefaultKeyword, end: 11 },
    { kind: SyntaxKind.Identifier, end: 13 },
    { kind: SyntaxKind.ExportKeyword, end: 15 },
  ];
  const { esTreeNodeToTSNodeMap: forward } = fixture([exported]);
  for (const start of [2, 7, 11])
    assert.equal(
      forward.get({ type: "Identifier", range: [start, 19] }),
      exported,
    );
  for (const start of [4, 13, 15])
    assert.equal(
      forward.has({ type: "Identifier", range: [start, 19] }),
      false,
    );
});

test("node-kind indexes keep traversal order and missing lookups stay optional", () => {
  const first = node("Identifier", 2, 4);
  const middle = node("NumericLiteral", 5, 6);
  const last = node("Identifier", 8, 10);
  const { esTreeNodeToTSNodeMap: forward, kinds } = fixture([
    first,
    middle,
    last,
  ]);
  assert.deepEqual([...kinds.get(SyntaxKind.Identifier)], [first, last]);
  assert.equal(forward.has({ type: "Identifier", range: [5, 6] }), false);
  assert.equal(forward.has({ type: "Identifier", range: [50, 60] }), false);
  assert.throws(
    () => forward.get({ type: "Identifier", range: [50, 60] }),
    /\(0 matches\)/u,
  );
});

test("shared starts retain distinct ends and large offsets", () => {
  const short = node("Identifier", 4, 9);
  const long = node("Identifier", 4, 19);
  const boundary = node("Identifier", 4, 2 ** 26 + 9);
  const adjacent = node("Identifier", 5, 9);
  const large = node("Identifier", 2 ** 32 + 4, 2 ** 32 + 9);
  const { esTreeNodeToTSNodeMap: forward } = fixture([
    short,
    long,
    boundary,
    adjacent,
    large,
  ]);
  assert.equal(forward.get({ type: "Identifier", range: [4, 9] }), short);
  assert.equal(forward.get({ type: "Identifier", range: [4, 19] }), long);
  assert.equal(
    forward.get({ type: "Identifier", range: [4, 2 ** 26 + 9] }),
    boundary,
  );
  assert.equal(forward.get({ type: "Identifier", range: [5, 9] }), adjacent);
  assert.equal(
    forward.get({ type: "Identifier", range: [2 ** 32 + 4, 2 ** 32 + 9] }),
    large,
  );
  assert.equal(forward.has({ type: "Identifier", range: [4, 29] }), false);
  assert.equal(
    forward.has({ type: "Identifier", range: [3.5, 2 ** 25 + 9] }),
    false,
  );
});

test("node-kind lookup caches remain scoped to their SDK enum", () => {
  const first = node("Identifier", 4, 9);
  const alternate = { ...SyntaxKind, Identifier: 42 };
  const second = { ...node("Identifier", 4, 9), kind: alternate.Identifier };
  const a = fixture([first]);
  const b = fixture([second], { syntaxKind: alternate });
  const c = fixture([first]);
  for (const [maps, expected] of [
    [a, first],
    [b, second],
    [c, first],
  ])
    assert.equal(
      maps.esTreeNodeToTSNodeMap.get({ type: "Identifier", range: [4, 9] }),
      expected,
    );
});

test("small range keys keep stride-boundary and unusual offsets distinct", () => {
  const short = node("Identifier", 4, 9);
  const boundary = node("Identifier", 4, 2 ** 15 + 9);
  const adjacent = node("Identifier", 5, 9);
  const fractional = node("Identifier", 3.5, 2 ** 14 + 9);
  const negative = node("Identifier", -1, 9);
  const { esTreeNodeToTSNodeMap: forward } = fixture([
    short,
    boundary,
    adjacent,
    fractional,
    negative,
  ]);
  for (const candidate of [short, boundary, adjacent, fractional, negative])
    assert.equal(
      forward.get({
        type: "Identifier",
        range: [candidate.pos, candidate.end],
      }),
      candidate,
    );
});

test("files at and above the small-key boundary retain wide numeric ranges", () => {
  for (const end of [2 ** 15 - 1, 2 ** 15, 2 ** 15 + 1]) {
    const identifier = node("Identifier", end - 3, end);
    const { esTreeNodeToTSNodeMap: forward, rawFile } = fixture([identifier], {
      end,
    });
    assert.equal(forward.get({ type: "Program", range: [0, end] }), rawFile);
    assert.equal(
      forward.get({ type: "Identifier", range: [end - 3, end] }),
      identifier,
    );
  }
});
