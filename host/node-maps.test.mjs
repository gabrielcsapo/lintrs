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

const BinarySyntaxKind = {
  EndOfFile: 1,
  Identifier: 80,
  NumericLiteral: 9,
  ExportKeyword: 95,
  DefaultKeyword: 90,
  AsyncKeyword: 134,
  Decorator: 169,
  FunctionDeclaration: 262,
  JsxSelfClosingElement: 285,
  SourceFile: 308,
  FirstJSDocNode: 315,
  JSDoc: 325,
  JSDocTag: 330,
  LastJSDocNode: 350,
  JsxText: 11,
};

function binarySkipTrivia(text, pos) {
  let p = pos;
  while (p < text.length) {
    const ch = text.charCodeAt(p);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      p++;
      continue;
    }
    if (ch === 47 && text.charCodeAt(p + 1) === 42) {
      p += 2;
      while (
        p < text.length &&
        !(text.charCodeAt(p) === 42 && text.charCodeAt(p + 1) === 47)
      )
        p++;
      p = Math.min(p + 2, text.length);
      continue;
    }
    break;
  }
  return p;
}

function encodeBinaryFixture(text, tree, { protocolVersion = 9 } = {}) {
  const HEADER_SIZE = 64;
  const NODE_LEN = 28;
  const KIND_NODE_LIST = 0xffffffff;
  const records = [[0, 0, 0, 0, 0, 0, 0]]; // nil sentinel at index 0

  const emit = (spec, parentIndex, prevIndex) => {
    const index = records.length;
    if (prevIndex !== 0) records[prevIndex][3] = index;
    if (spec.list) {
      records.push([
        KIND_NODE_LIST,
        spec.pos ?? 0,
        spec.end ?? 0,
        0,
        parentIndex,
        spec.items.length,
        0,
      ]);
      let prev = 0;
      for (const item of spec.items) prev = emit(item, index, prev);
      return index;
    }
    const kind =
      typeof spec.kind === "number" ? spec.kind : BinarySyntaxKind[spec.kind];
    records.push([
      kind,
      spec.pos ?? 0,
      spec.end ?? 0,
      0,
      parentIndex,
      spec.data ?? 0,
      spec.flags ?? 0,
    ]);
    let prev = 0;
    for (const child of spec.children ?? []) prev = emit(child, index, prev);
    return index;
  };
  emit(tree, 0, 0);

  const bytes = new Uint8Array(HEADER_SIZE + records.length * NODE_LEN);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, (protocolVersion << 24) >>> 0, true);
  view.setUint32(40, HEADER_SIZE, true);
  for (let i = 0; i < records.length; i++) {
    const base = HEADER_SIZE + i * NODE_LEN;
    const [kind, pos, end, next, parent, data, flags] = records[i];
    view.setUint32(base, kind >>> 0, true);
    view.setInt32(base + 4, pos, true);
    view.setInt32(base + 8, end, true);
    view.setUint32(base + 12, next >>> 0, true);
    view.setUint32(base + 16, parent >>> 0, true);
    view.setUint32(base + 20, data >>> 0, true);
    view.setUint32(base + 24, flags >>> 0, true);
  }

  const materialized = [];
  const rawFile = {
    kind: BinarySyntaxKind.SourceFile,
    pos: 0,
    end: text.length,
    text,
    fileName: "/virtual/test.ts",
    path: "/virtual/test.ts",
    view,
    _offsetNodes: HEADER_SIZE,
    nodes: new Array(records.length),
    getStart: () => binarySkipTrivia(text, 0),
    forEachChild() {
      throw new Error("Binary path must not invoke forEachChild");
    },
    getOrCreateNodeAtIndex(index) {
      let node = this.nodes[index];
      if (node === undefined) {
        const base = HEADER_SIZE + index * NODE_LEN;
        const kind = view.getUint32(base, true);
        const pos = view.getInt32(base + 4, true);
        const end = view.getInt32(base + 8, true);
        let parentIndex = view.getUint32(base + 16, true);
        while (
          parentIndex !== index &&
          view.getUint32(HEADER_SIZE + parentIndex * NODE_LEN, true) ===
            KIND_NODE_LIST
        ) {
          parentIndex = view.getUint32(
            HEADER_SIZE + parentIndex * NODE_LEN + 16,
            true,
          );
        }
        const parent =
          parentIndex === index
            ? this
            : this.getOrCreateNodeAtIndex(parentIndex);
        node = {
          index,
          kind,
          pos,
          end,
          parent,
          _sourceFile: this,
          getStart: () => binarySkipTrivia(text, pos),
        };
        this.nodes[index] = node;
        materialized.push(index);
      }
      return node;
    },
  };
  rawFile._sourceFile = rawFile;
  rawFile.index = 1;
  rawFile.nodes[1] = rawFile;
  return { rawFile, materialized };
}

test("binary buffer nodeMaps builds lazily without materializing RemoteNodes and skips JSDoc subtrees", () => {
  //        0         1         2         3         4         5
  //        0123456789012345678901234567890123456789012345678901234567
  const text = "/* doc */ @d export default async function foo() {} /* eof */";
  // FunctionDeclaration spans [0, 51], start after /* doc */ is 10 (@d...)
  // Decorator @d: [10, 12], ExportKeyword: [12, 19], DefaultKeyword: [19, 27], AsyncKeyword: [27, 33]
  // Identifier foo: [42, 46] -> start 43, end 46
  // JSDoc attached to FunctionDeclaration contains a nested Identifier at [43, 46] which MUST be skipped!
  const { rawFile, materialized } = encodeBinaryFixture(text, {
    kind: "SourceFile",
    pos: 0,
    end: text.length,
    children: [
      {
        list: true,
        pos: 0,
        end: 51,
        items: [
          {
            kind: "FunctionDeclaration",
            pos: 0,
            end: 51,
            data: 1, // NODE_DATA_TYPE_CHILDREN | bit 0 (modifiers)
            children: [
              {
                list: true,
                pos: 10,
                end: 33,
                items: [
                  {
                    kind: "Decorator",
                    pos: 10,
                    end: 12,
                    children: [{ kind: "Identifier", pos: 11, end: 12 }],
                  },
                  { kind: "ExportKeyword", pos: 12, end: 19 },
                  { kind: "DefaultKeyword", pos: 19, end: 27 },
                  { kind: "AsyncKeyword", pos: 27, end: 33 },
                ],
              },
              { kind: "Identifier", pos: 42, end: 46 },
              {
                kind: "JSDoc",
                pos: 0,
                end: 9,
                children: [
                  {
                    kind: "JSDocTag",
                    pos: 3,
                    end: 6,
                    // Same range [43, 46] as `foo` to prove JSDoc subtrees are skipped!
                    children: [{ kind: "Identifier", pos: 43, end: 46 }],
                  },
                ],
              },
            ],
          },
          { kind: "NumericLiteral", pos: 48, end: 50 },
        ],
      },
      { kind: "EndOfFile", pos: 51, end: text.length },
    ],
  });

  let kinds;
  const estreeFoo = { type: "Identifier", range: [43, 46] };
  const estreeFn = { type: "FunctionDeclaration", range: [28, 51] };
  const estreeAst = {
    type: "Program",
    range: [0, text.length],
    body: [estreeFn],
  };
  estreeFn.id = estreeFoo;

  const { esTreeNodeToTSNodeMap: forward, tsNodeToESTreeNodeMap: reverse } =
    nodeMaps(
      {
        text,
        ast: estreeAst,
        visitorKeys: { Program: ["body"], FunctionDeclaration: ["id"] },
      },
      rawFile,
      {
        ts: {
          skipTrivia: binarySkipTrivia,
          SyntaxKind: { SourceFile: BinarySyntaxKind.SourceFile },
        },
        wrap: value => value,
        unwrap: value => value,
        prepareFile: value => (kinds = value),
      },
      {
        ast: {
          SyntaxKind: BinarySyntaxKind,
          NodeFlags: { JSDoc: 1 << 22 },
          skipTrivia: binarySkipTrivia,
        },
      },
    );

  // Zero RemoteNodes materialized during nodeMaps construction!
  assert.deepEqual(materialized, []);
  // JSDoc and its nested Identifier must NOT be indexed in byKind.
  assert.equal(kinds.has(BinarySyntaxKind.JSDoc), false);
  assert.equal(kinds.has(BinarySyntaxKind.JSDocTag), false);
  // Only 2 Identifiers exist outside JSDoc: `d` (decorator expr) and `foo`.
  assert.equal(kinds.get(BinarySyntaxKind.Identifier).size, 2);

  // Export/default modifier aliases work without materializing modifier nodes.
  const fnNode = forward.get(estreeFn);
  assert.equal(fnNode.kind, BinarySyntaxKind.FunctionDeclaration);
  assert.equal(
    forward.get({ type: "FunctionDeclaration", range: [20, 51] }),
    fnNode,
  );
  assert.equal(
    forward.get({ type: "FunctionDeclaration", range: [10, 51] }),
    fnNode,
  );
  // Decorator alias and post-async alias must NOT match.
  assert.equal(
    forward.has({ type: "FunctionDeclaration", range: [12, 51] }),
    false,
  );
  assert.equal(
    forward.has({ type: "FunctionDeclaration", range: [34, 51] }),
    false,
  );
  // Only FunctionDeclaration itself was materialized so far!
  assert.deepEqual(materialized, [fnNode.index]);

  // LazyKindNodes.has works without materializing siblings.
  assert.equal(
    kinds.get(BinarySyntaxKind.FunctionDeclaration).has(fnNode),
    true,
  );
  assert.equal(kinds.get(BinarySyntaxKind.Identifier).has(fnNode), false);
  assert.equal(
    kinds
      .get(BinarySyntaxKind.FunctionDeclaration)
      .has({ ...fnNode, _sourceFile: {} }),
    false,
  );
  assert.deepEqual(materialized, [fnNode.index]);

  // Materializing foo resolves cleanly (no collision with skipped JSDoc Identifier).
  const fooNode = forward.get(estreeFoo);
  assert.equal(fooNode.kind, BinarySyntaxKind.Identifier);
  assert.equal(reverse.get(fooNode), estreeFoo);

  // NumericLiteral was never queried and remains unmaterialized.
  const litNodes = kinds.get(BinarySyntaxKind.NumericLiteral);
  assert.equal(litNodes.size, 1);
  assert.equal(materialized.length, 2);

  // Iterating LazyKindNodes materializes on demand in preorder.
  const allIdents = [...kinds.get(BinarySyntaxKind.Identifier)];
  assert.equal(allIdents.length, 2);
  assert.equal(allIdents[1], fooNode);
});

test("binary buffer tsNodeToESTreeNodeMap resolves lazily without materializing unrelated nodes", () => {
  const text = "<Foo /> 42";
  const { rawFile, materialized } = encodeBinaryFixture(text, {
    kind: "SourceFile",
    pos: 0,
    end: text.length,
    children: [
      { kind: "JsxSelfClosingElement", pos: 0, end: 7 },
      { kind: "NumericLiteral", pos: 8, end: 10 },
    ],
  });

  const jsxOpening = { type: "JSXOpeningElement", range: [0, 7] };
  const jsxElement = {
    type: "JSXElement",
    range: [0, 7],
    openingElement: jsxOpening,
  };
  const literal = { type: "Literal", range: [8, 10] };
  const ast = {
    type: "Program",
    range: [0, text.length],
    body: [jsxElement, literal],
  };

  const { tsNodeToESTreeNodeMap: reverse } = nodeMaps(
    {
      text,
      ast,
      visitorKeys: {
        Program: ["body"],
        JSXElement: ["openingElement"],
      },
    },
    rawFile,
    {
      ts: {
        skipTrivia: binarySkipTrivia,
        SyntaxKind: { SourceFile: BinarySyntaxKind.SourceFile },
      },
      wrap: value => value,
      unwrap: value => value,
      prepareFile: () => {},
    },
    {
      ast: {
        SyntaxKind: BinarySyntaxKind,
        NodeFlags: { JSDoc: 1 << 22 },
        skipTrivia: binarySkipTrivia,
      },
    },
  );

  // Materialize only the JsxSelfClosingElement externally (as a checker declaration would).
  const jsxTsNode = rawFile.getOrCreateNodeAtIndex(2);
  assert.deepEqual(materialized, [2]);
  // Reverse lookup must match JSXOpeningElement (exact visit order parity)
  // WITHOUT materializing the sibling NumericLiteral (index 3)!
  assert.equal(reverse.get(jsxTsNode), jsxOpening);
  assert.equal(reverse.has(jsxTsNode), true);
  assert.deepEqual(materialized, [2]);
  // SourceFile maps back to Program, and another file's SourceFile proxy does not match.
  assert.equal(reverse.get(rawFile), ast);
  assert.equal(
    reverse.has({
      kind: BinarySyntaxKind.SourceFile,
      fileName: "/virtual/other.ts",
    }),
    false,
  );
});
