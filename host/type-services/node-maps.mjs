import { IdentityMap } from "./state.mjs";
import { RAW } from "./wrappers.mjs";

const PROTOCOL_VERSION = 9;
const NODE_LEN = 28;
const NODE_OFFSET_KIND = 0;
const NODE_OFFSET_POS = 4;
const NODE_OFFSET_END = 8;
const NODE_OFFSET_NEXT = 12;
const NODE_OFFSET_PARENT = 16;
const NODE_OFFSET_DATA = 20;
const NODE_OFFSET_FLAGS = 24;
const KIND_NODE_LIST = 0xffffffff;
const NODE_DATA_TYPE_MASK = 0xc0000000;
const NODE_DATA_TYPE_CHILDREN = 0x00000000;

// SyntaxKinds whose childProperties[kind][0] is "modifiers" in tsrs protocol v9.
const MODIFIER_KIND_NAMES = [
  "VariableStatement",
  "Parameter",
  "MissingDeclaration",
  "FunctionDeclaration",
  "ClassDeclaration",
  "ClassExpression",
  "InterfaceDeclaration",
  "TypeAliasDeclaration",
  "JSTypeAliasDeclaration",
  "EnumDeclaration",
  "ImportDeclaration",
  "JSImportDeclaration",
  "ExportAssignment",
  "NamespaceExportDeclaration",
  "Constructor",
  "GetAccessor",
  "SetAccessor",
  "IndexSignature",
  "MethodSignature",
  "MethodDeclaration",
  "PropertySignature",
  "PropertyDeclaration",
  "ClassStaticBlockDeclaration",
  "BinaryExpression",
  "ArrowFunction",
  "FunctionExpression",
  "PropertyAssignment",
  "ShorthandPropertyAssignment",
  "ConstructorType",
  "ModuleDeclaration",
  "ImportEqualsDeclaration",
  "ExportDeclaration",
  "TypeParameter",
];

const sdkMetaCache = new IdentityMap();

function getSdkMeta(sdk) {
  const SyntaxKind = sdk.ast.SyntaxKind;
  let meta = sdkMetaCache.get(SyntaxKind);
  if (meta !== undefined) return meta;
  let maxModifierKind = 0;
  const modifierKinds = [];
  for (const name of MODIFIER_KIND_NAMES) {
    const value = SyntaxKind[name];
    if (typeof value === "number") {
      modifierKinds.push(value);
      if (value > maxModifierKind) maxModifierKind = value;
    }
  }
  const hasModifiers = new Uint8Array(maxModifierKind + 1);
  for (const kind of modifierKinds) hasModifiers[kind] = 1;
  meta = {
    kindsForType: new Map(),
    hasModifiers,
    SourceFile: SyntaxKind.SourceFile,
    EndOfFile: SyntaxKind.EndOfFile,
    JSDoc: SyntaxKind.JSDoc,
    FirstJSDocNode: SyntaxKind.FirstJSDocNode,
    LastJSDocNode: SyntaxKind.LastJSDocNode,
    JsxText: SyntaxKind.JsxText,
    Decorator: SyntaxKind.Decorator,
    ExportKeyword: SyntaxKind.ExportKeyword,
    DefaultKeyword: SyntaxKind.DefaultKeyword,
    JSDocFlag: sdk.ast.NodeFlags?.JSDoc ?? 0,
  };
  sdkMetaCache.set(SyntaxKind, meta);
  return meta;
}

function parentKindAt(view, offsetNodes, index) {
  let parentIndex = view.getUint32(
    offsetNodes + index * NODE_LEN + NODE_OFFSET_PARENT,
    true,
  );
  if (parentIndex === 0 || parentIndex === index) return 0;
  let parentKind = view.getUint32(
    offsetNodes + parentIndex * NODE_LEN + NODE_OFFSET_KIND,
    true,
  );
  while (parentKind === KIND_NODE_LIST) {
    const nextParent = view.getUint32(
      offsetNodes + parentIndex * NODE_LEN + NODE_OFFSET_PARENT,
      true,
    );
    if (nextParent === 0 || nextParent === parentIndex) return 0;
    parentIndex = nextParent;
    parentKind = view.getUint32(
      offsetNodes + parentIndex * NODE_LEN + NODE_OFFSET_KIND,
      true,
    );
  }
  return parentKind;
}

class LazyKindNodes {
  constructor(rawFile, kind, visitedBits) {
    this._rawFile = rawFile;
    this._kind = kind;
    this._visitedBits = visitedBits;
    this._indices = [];
    this._nodes = undefined;
    this._byParentKind = undefined;
  }

  get size() {
    return this._indices.length;
  }

  parentKindOfIndex(index) {
    return parentKindAt(this._rawFile.view, this._rawFile._offsetNodes, index);
  }

  indicesForParentKind(parentKind) {
    let map = this._byParentKind;
    if (map === undefined) {
      map = new Map();
      const view = this._rawFile.view;
      const offsetNodes = this._rawFile._offsetNodes;
      const indices = this._indices;
      for (let i = 0; i < indices.length; i++) {
        const idx = indices[i];
        const pKind = parentKindAt(view, offsetNodes, idx);
        let bucket = map.get(pKind);
        if (bucket === undefined) {
          bucket = [idx];
          map.set(pKind, bucket);
        } else {
          bucket.push(idx);
        }
      }
      this._byParentKind = map;
    }
    return map.get(parentKind) ?? [];
  }

  has(node) {
    if (node == null || typeof node !== "object") return false;
    const index = node === this._rawFile ? 1 : node.index;
    if (index !== 1 && node._sourceFile !== this._rawFile) return false;
    if (
      index === undefined ||
      this._rawFile.nodes[index] !== node ||
      node.kind !== this._kind
    )
      return false;
    return (this._visitedBits[index >>> 5] & (1 << (index & 31))) !== 0;
  }

  _materialize() {
    let nodes = this._nodes;
    if (nodes === undefined) {
      const rawFile = this._rawFile;
      const indices = this._indices;
      const len = indices.length;
      nodes = new Array(len);
      for (let i = 0; i < len; i++) {
        nodes[i] = rawFile.getOrCreateNodeAtIndex(indices[i]);
      }
      this._nodes = nodes;
    }
    return nodes;
  }

  values() {
    return this._materialize()[Symbol.iterator]();
  }

  [Symbol.iterator]() {
    return this._materialize()[Symbol.iterator]();
  }

  forEach(callback, thisArg) {
    const nodes = this._materialize();
    for (let i = 0; i < nodes.length; i++) {
      callback.call(thisArg, nodes[i], nodes[i], this);
    }
  }
}

function canScanBinary(rawFile, sdk) {
  const view = rawFile?.view;
  if (!(view instanceof DataView)) return false;
  const offsetNodes = rawFile._offsetNodes;
  if (typeof offsetNodes !== "number" || offsetNodes < 64) return false;
  if (view.byteLength < offsetNodes + NODE_LEN * 2) return false;
  if ((view.byteLength - offsetNodes) % NODE_LEN !== 0) return false;
  if (view.getUint32(0, true) >>> 24 !== PROTOCOL_VERSION) return false;
  if (!Array.isArray(rawFile.nodes)) return false;
  if (rawFile.nodes.length !== (view.byteLength - offsetNodes) / NODE_LEN)
    return false;
  if (rawFile.nodes[1] !== rawFile) return false;
  if (typeof rawFile.getOrCreateNodeAtIndex !== "function") return false;
  if (typeof rawFile.text !== "string") return false;
  if (typeof sdk?.ast?.skipTrivia !== "function") return false;
  return true;
}

function isDelegatedOrIgnored(node) {
  const type = node.type;
  if (type === "TSTypeAnnotation" || type === "TSTypeParameterDeclaration")
    return true;
  if (type === "ChainExpression" || type === "TSTypeParameterInstantiation")
    return true;
  if (
    type === "AssignmentPattern" &&
    node.parent?.type === "TSParameterProperty"
  )
    return true;
  if (
    type === "TSImportType" &&
    node.parent?.type === "TSTypeQuery" &&
    node.parent.exprName === node
  )
    return true;
  if (
    (type === "ExportNamedDeclaration" ||
      type === "ExportDefaultDeclaration") &&
    node.declaration != null
  )
    return true;
  if (
    type === "Identifier" &&
    node.parent?.type === "MethodDefinition" &&
    node.parent.kind === "constructor" &&
    node.parent.key === node
  )
    return true;
  if (
    (type === "FunctionExpression" ||
      type === "TSEmptyBodyFunctionExpression") &&
    (node.parent?.type === "MethodDefinition" ||
      node.parent?.type === "TSAbstractMethodDefinition" ||
      node.parent?.method === true ||
      (node.parent?.type === "Property" &&
        (node.parent.kind === "get" || node.parent.kind === "set")))
  )
    return true;
  return false;
}

const nodeKinds = {
  Program: ["SourceFile"],
  Literal: [
    "StringLiteral",
    "NumericLiteral",
    "BigIntLiteral",
    "TrueKeyword",
    "FalseKeyword",
    "NullKeyword",
    "RegularExpressionLiteral",
  ],
  BinaryExpression: ["BinaryExpression"],
  SequenceExpression: ["BinaryExpression"],
  ImportExpression: ["CallExpression"],
  ExportAllDeclaration: ["ExportDeclaration"],
  ExportNamedDeclaration: ["ExportDeclaration"],
  TSDeclareFunction: ["FunctionDeclaration"],
  LogicalExpression: ["BinaryExpression"],
  AssignmentExpression: ["BinaryExpression"],
  UnaryExpression: [
    "PrefixUnaryExpression",
    "TypeOfExpression",
    "VoidExpression",
    "DeleteExpression",
  ],
  UpdateExpression: ["PrefixUnaryExpression", "PostfixUnaryExpression"],
  MemberExpression: [
    "PropertyAccessExpression",
    "ElementAccessExpression",
    "QualifiedName",
  ],
  ArrayExpression: ["ArrayLiteralExpression"],
  ObjectExpression: ["ObjectLiteralExpression"],
  ArrayPattern: ["ArrayBindingPattern", "ArrayLiteralExpression"],
  ObjectPattern: ["ObjectBindingPattern", "ObjectLiteralExpression"],
  Property: [
    "PropertyAssignment",
    "ShorthandPropertyAssignment",
    "BindingElement",
    "MethodDeclaration",
    "GetAccessor",
    "SetAccessor",
  ],
  VariableDeclaration: ["VariableStatement", "VariableDeclarationList"],
  VariableDeclarator: ["VariableDeclaration"],
  FunctionExpression: [
    "FunctionExpression",
    "MethodDeclaration",
    "GetAccessor",
    "SetAccessor",
  ],
  ArrowFunctionExpression: ["ArrowFunction"],
  BlockStatement: ["Block", "ModuleBlock"],
  ConditionalExpression: ["ConditionalExpression"],
  ChainExpression: [
    "CallExpression",
    "PropertyAccessExpression",
    "ElementAccessExpression",
  ],
  // tsrs parses `this` in a type query (`typeof this.run`) as an identifier.
  ThisExpression: ["ThisKeyword", "Identifier"],
  // `typeof import("x").y` is one ImportType with isTypeOf, not a TypeQuery.
  TSTypeQuery: ["TypeQuery", "ImportType"],
  Super: ["SuperKeyword"],
  SpreadElement: ["SpreadElement", "SpreadAssignment"],
  RestElement: ["Parameter", "BindingElement"],
  AssignmentPattern: ["Parameter", "BindingElement"],
  MethodDefinition: [
    "MethodDeclaration",
    "GetAccessor",
    "SetAccessor",
    "Constructor",
  ],
  PropertyDefinition: ["PropertyDeclaration"],
  TemplateLiteral: ["TemplateExpression", "NoSubstitutionTemplateLiteral"],
  TaggedTemplateExpression: ["TaggedTemplateExpression"],
  TSTypeAnnotation: [],
  TSTypeParameter: ["TypeParameter"],
  TSTypeReference: ["TypeReference"],
  TSQualifiedName: ["QualifiedName"],
  TSInterfaceBody: ["InterfaceDeclaration"],
  TSInterfaceHeritage: ["ExpressionWithTypeArguments", "TypeReference"],
  TSClassImplements: ["ExpressionWithTypeArguments", "TypeReference"],
  TSInstantiationExpression: ["ExpressionWithTypeArguments"],
  TSCallSignatureDeclaration: ["CallSignature"],
  TSConstructSignatureDeclaration: ["ConstructSignature"],
  TSParameterProperty: ["Parameter"],
  TSExpressionWithTypeArguments: ["ExpressionWithTypeArguments"],
  TSAbstractMethodDefinition: ["MethodDeclaration"],
  TSAbstractPropertyDefinition: ["PropertyDeclaration"],
  JSXIdentifier: ["Identifier", "ThisKeyword"],
  JSXMemberExpression: ["PropertyAccessExpression"],
  JSXElement: ["JsxElement", "JsxSelfClosingElement"],
  JSXOpeningElement: ["JsxOpeningElement", "JsxSelfClosingElement"],
  JSXClosingElement: ["JsxClosingElement"],
  JSXFragment: ["JsxFragment"],
  JSXOpeningFragment: ["JsxOpeningFragment"],
  JSXClosingFragment: ["JsxClosingFragment"],
  JSXExpressionContainer: ["JsxExpression"],
  JSXText: ["JsxText"],
  JSXAttribute: ["JsxAttribute"],
  JSXSpreadAttribute: ["JsxSpreadAttribute"],
  JSXNamespacedName: ["JsxNamespacedName"],
};

// Small files use 30-bit keys that V8 can store as immediate integers.
// Wider keys remain exact; offsets outside the stride retain string keys.
const rangeKey = (start, end, stride) =>
  Number.isInteger(start) &&
  Number.isInteger(end) &&
  start >= 0 &&
  start < stride &&
  end >= 0 &&
  end < stride
    ? start * stride + end
    : `${start}:${end}`;

export function nodeMaps(sourceCode, rawFile, adapter, sdk) {
  const { ts } = adapter;
  const stride = rawFile.end < 2 ** 15 ? 2 ** 15 : 2 ** 26;
  const meta = getSdkMeta(sdk);
  const { kindsForType } = meta;
  const binary = canScanBinary(rawFile, sdk);
  const byRange = new Map();
  const byKind = new Map();
  let view;
  let offsetNodes = 0;

  if (binary) {
    view = rawFile.view;
    offsetNodes = rawFile._offsetNodes;
    const nodeCount = rawFile.nodes.length;
    const text = rawFile.text;
    const textLen = text.length;
    const visitedBits = new Uint32Array((nodeCount + 31) >>> 5);
    const sdkSkipTrivia = sdk.ast.skipTrivia;
    const {
      SourceFile: SourceFileKind,
      EndOfFile: EndOfFileKind,
      JSDoc: JSDocKind,
      FirstJSDocNode: FirstJSDocNodeKind,
      LastJSDocNode: LastJSDocNodeKind,
      JsxText: JsxTextKind,
      Decorator: DecoratorKind,
      ExportKeyword: ExportKeywordKind,
      DefaultKeyword: DefaultKeywordKind,
      JSDocFlag,
      hasModifiers,
    } = meta;

    const addRangeIndex = (start, end, index) => {
      const key =
        start >= 0 && start < stride && end >= 0 && end < stride
          ? start * stride + end
          : `${start}:${end}`;
      const matches = byRange.get(key);
      if (matches === undefined) byRange.set(key, index);
      else if (Array.isArray(matches)) matches.push(index);
      else byRange.set(key, [matches, index]);
    };

    let lastSkipPos = -1;
    let lastSkipStart = -1;

    for (let index = 1; index < nodeCount;) {
      const base = offsetNodes + index * NODE_LEN;
      const kind = view.getUint32(base + NODE_OFFSET_KIND, true);

      if (kind === KIND_NODE_LIST) {
        index++;
        continue;
      }

      if (kind === JSDocKind) {
        // Skip this JSDoc node and its entire subtree, matching RemoteNode.forEachChild.
        let next = view.getUint32(base + NODE_OFFSET_NEXT, true);
        if (next !== 0) {
          index = next;
          continue;
        }
        let parent = view.getUint32(base + NODE_OFFSET_PARENT, true);
        while (parent > 1) {
          const pBase = offsetNodes + parent * NODE_LEN;
          next = view.getUint32(pBase + NODE_OFFSET_NEXT, true);
          if (next !== 0) break;
          parent = view.getUint32(pBase + NODE_OFFSET_PARENT, true);
        }
        if (next !== 0) {
          index = next;
          continue;
        }
        break;
      }

      visitedBits[index >>> 5] |= 1 << (index & 31);

      let kindNodes = byKind.get(kind);
      if (kindNodes === undefined) {
        kindNodes = new LazyKindNodes(rawFile, kind, visitedBits);
        byKind.set(kind, kindNodes);
      }
      kindNodes._indices.push(index);

      const pos = view.getInt32(base + NODE_OFFSET_POS, true);
      const end = view.getInt32(base + NODE_OFFSET_END, true);
      const flags = view.getUint32(base + NODE_OFFSET_FLAGS, true);

      // Compute getTokenPosOfNode(node, rawFile, false) without allocating a RemoteNode.
      let start;
      if (pos === end && pos >= 0 && kind !== EndOfFileKind) {
        start = pos;
      } else if (
        (kind >= FirstJSDocNodeKind && kind <= LastJSDocNodeKind) ||
        kind === JsxTextKind
      ) {
        start = sdkSkipTrivia(text, pos, false, true);
      } else if ((flags & JSDocFlag) !== 0) {
        start = sdkSkipTrivia(text, pos, false, false, true);
      } else if (pos < 0) {
        start = pos;
      } else if (pos === lastSkipPos) {
        start = lastSkipStart;
      } else {
        let p = pos;
        while (p < textLen) {
          const ch = text.charCodeAt(p);
          if (ch === 32 || ch === 10 || ch === 13 || ch === 9) {
            p++;
            continue;
          }
          if (
            ch > 32 &&
            ch <= 126 &&
            ch !== 47 &&
            ch !== 60 &&
            ch !== 124 &&
            ch !== 61 &&
            ch !== 62 &&
            (ch !== 35 || p !== 0)
          ) {
            start = p;
          } else {
            start = sdkSkipTrivia(text, p, false, false, false);
          }
          break;
        }
        if (p >= textLen) start = p;
        lastSkipPos = pos;
        lastSkipStart = start;
      }

      addRangeIndex(start, end, index);

      if (kind === SourceFileKind && start !== 0) {
        addRangeIndex(0, end, index);
      }

      // Check modifiers (always child property order 0 when present).
      if (kind < hasModifiers.length && hasModifiers[kind] === 1) {
        const data = view.getUint32(base + NODE_OFFSET_DATA, true);
        if (
          (data & NODE_DATA_TYPE_MASK) === NODE_DATA_TYPE_CHILDREN &&
          (data & 1) !== 0 &&
          index + 1 < nodeCount
        ) {
          const listBase = base + NODE_LEN;
          if (
            view.getUint32(listBase + NODE_OFFSET_PARENT, true) === index &&
            view.getUint32(listBase + NODE_OFFSET_KIND, true) === KIND_NODE_LIST
          ) {
            const listLen = view.getUint32(listBase + NODE_OFFSET_DATA, true);
            if (listLen > 0) {
              let alias1;
              let starts;
              let modIdx = index + 2;
              while (modIdx !== 0) {
                const modBase = offsetNodes + modIdx * NODE_LEN;
                const modKind = view.getUint32(
                  modBase + NODE_OFFSET_KIND,
                  true,
                );
                if (modKind !== DecoratorKind) {
                  if (
                    modKind !== ExportKeywordKind &&
                    modKind !== DefaultKeywordKind
                  )
                    break;
                  const modEnd = view.getInt32(modBase + NODE_OFFSET_END, true);
                  const alias = ts.skipTrivia(text, modEnd);
                  if (alias !== start && alias !== alias1) {
                    if (alias1 === undefined) {
                      alias1 = alias;
                      addRangeIndex(alias, end, index);
                    } else {
                      if (starts === undefined)
                        starts = new Set([start, alias1]);
                      if (!starts.has(alias)) {
                        starts.add(alias);
                        addRangeIndex(alias, end, index);
                      }
                    }
                  }
                }
                modIdx = view.getUint32(modBase + NODE_OFFSET_NEXT, true);
              }
            }
          }
        }
      }

      index++;
    }
  } else {
    const addRange = (start, node) => {
      const key = rangeKey(start, node.end, stride);
      const matches = byRange.get(key);
      if (matches === undefined) byRange.set(key, node);
      else if (Array.isArray(matches)) matches.push(node);
      else byRange.set(key, [matches, node]);
    };
    const visit = node => {
      let nodes = byKind.get(node.kind);
      if (nodes === undefined) {
        nodes = new Set();
        byKind.set(node.kind, nodes);
      }
      nodes.add(node);
      const start = node.getStart();
      addRange(start, node);
      const modifiers = node.modifiers;
      const starts = modifiers?.length ? new Set([start]) : undefined;
      if (node.kind === sdk.ast.SyntaxKind.SourceFile && start !== 0) {
        addRange(0, node);
        starts?.add(0);
      }
      for (const modifier of modifiers ?? []) {
        if (modifier.kind === sdk.ast.SyntaxKind.Decorator) continue;
        if (
          modifier.kind !== sdk.ast.SyntaxKind.ExportKeyword &&
          modifier.kind !== sdk.ast.SyntaxKind.DefaultKeyword
        )
          break;
        const alias = ts.skipTrivia(rawFile.text, modifier.end);
        if (starts.has(alias)) continue;
        starts.add(alias);
        addRange(alias, node);
      }
      node.forEachChild(visit);
    };
    visit(rawFile);
  }

  adapter.prepareFile(byKind);
  const forward = new IdentityMap();
  const reverse = new IdentityMap();
  let reverseByIndex;
  let reverseIndexed = false;

  const getKindsForType = type => {
    let kinds = kindsForType.get(type);
    if (kinds === undefined) {
      const names = nodeKinds[type] ?? [type.replace(/^TS/u, "")];
      kinds = names.map(name => sdk.ast.SyntaxKind[name]);
      kindsForType.set(type, kinds);
    }
    return kinds;
  };

  const getAdjustedRange = node => {
    const type = node.type;
    if (type === "Identifier" && (node.typeAnnotation != null || node.optional))
      return sourceCode.getFirstToken(node).range;
    if (
      (type === "ObjectPattern" || type === "ArrayPattern") &&
      node.typeAnnotation != null
    )
      return [
        node.range[0],
        sourceCode.getTokenBefore(node.typeAnnotation).range[1],
      ];
    return node.range;
  };

  const lookupBinaryIndex = (node, required) => {
    const kinds = getKindsForType(node.type);
    const range = getAdjustedRange(node);
    const candidates = byRange.get(rangeKey(range[0], range[1], stride));
    let matchIndex = -1;
    let count = 0;
    if (typeof candidates === "number") {
      const candidateKind = view.getUint32(
        offsetNodes + candidates * NODE_LEN + NODE_OFFSET_KIND,
        true,
      );
      if (
        kinds.length === 1
          ? candidateKind === kinds[0]
          : kinds.includes(candidateKind)
      ) {
        matchIndex = candidates;
        count = 1;
      }
    } else if (candidates !== undefined) {
      for (let i = 0; i < candidates.length; i++) {
        const candidateIndex = candidates[i];
        const candidateKind = view.getUint32(
          offsetNodes + candidateIndex * NODE_LEN + NODE_OFFSET_KIND,
          true,
        );
        if (
          kinds.length === 1
            ? candidateKind === kinds[0]
            : kinds.includes(candidateKind)
        ) {
          matchIndex = candidateIndex;
          count++;
        }
      }
    }
    if (count === 0 && !required) return -1;
    if (count !== 1)
      throw new Error(
        `Cannot map ${node.type} at ${node.range.join(":")} to one tsrs node (${count} matches)`,
      );
    return matchIndex;
  };

  const get = (node, required = true) => {
    const existing = forward.get(node);
    if (existing !== undefined) return existing;
    if (
      node.type === "AssignmentPattern" &&
      node.parent?.type === "TSParameterProperty"
    ) {
      const mapped = get(node.parent, required);
      if (mapped !== undefined) forward.set(node, mapped);
      return mapped;
    }
    // typescript-estree maps both the TSTypeQuery of `typeof import("x")` and
    // its TSImportType, which starts after `typeof`, to the one ImportType.
    if (
      node.type === "TSImportType" &&
      node.parent?.type === "TSTypeQuery" &&
      node.parent.exprName === node
    ) {
      const mapped = get(node.parent, required);
      if (mapped !== undefined) forward.set(node, mapped);
      return mapped;
    }
    if (node.type === "ChainExpression") {
      const mapped = get(node.expression, required);
      if (mapped !== undefined) forward.set(node, mapped);
      return mapped;
    }
    if (
      (node.type === "ExportNamedDeclaration" ||
        node.type === "ExportDefaultDeclaration") &&
      node.declaration != null
    ) {
      const mapped = get(node.declaration, required);
      if (mapped !== undefined) forward.set(node, mapped);
      return mapped;
    }
    if (
      node.type === "Identifier" &&
      node.parent?.type === "MethodDefinition" &&
      node.parent.kind === "constructor" &&
      node.parent.key === node
    ) {
      const mapped = get(node.parent, required);
      if (mapped !== undefined) forward.set(node, mapped);
      return mapped;
    }
    if (
      node.type === "Identifier" &&
      node.parent?.type === "MetaProperty" &&
      node.parent.meta === node
    ) {
      const mapped = get(node.parent, required)?.getFirstToken();
      if (mapped !== undefined) {
        forward.set(node, mapped);
        if (!reverseIndexed) reverse.set(mapped, node);
      }
      return mapped;
    }
    if (
      node.type === "TSTypeAnnotation" ||
      node.type === "TSTypeParameterDeclaration"
    )
      return undefined;
    if (node.type === "TSTypeParameterInstantiation") {
      const mapped = get(node.parent, required);
      if (mapped !== undefined) forward.set(node, mapped);
      return mapped;
    }
    if (
      (node.type === "FunctionExpression" ||
        node.type === "TSEmptyBodyFunctionExpression") &&
      (node.parent?.type === "MethodDefinition" ||
        node.parent?.type === "TSAbstractMethodDefinition" ||
        node.parent?.method === true ||
        (node.parent?.type === "Property" &&
          (node.parent.kind === "get" || node.parent.kind === "set")))
    ) {
      const mapped = get(node.parent, required);
      if (mapped !== undefined) forward.set(node, mapped);
      return mapped;
    }

    let match;
    let matchIndex = -1;
    if (binary) {
      matchIndex = lookupBinaryIndex(node, required);
      if (matchIndex === -1) return undefined;
      match = rawFile.getOrCreateNodeAtIndex(matchIndex);
    } else {
      const kinds = getKindsForType(node.type);
      const range = getAdjustedRange(node);
      const candidates = byRange.get(rangeKey(range[0], range[1], stride));
      let count = 0;
      if (Array.isArray(candidates)) {
        for (const candidate of candidates)
          if (kinds.includes(candidate.kind)) {
            match = candidate;
            count++;
          }
      } else if (candidates !== undefined && kinds.includes(candidates.kind)) {
        match = candidates;
        count = 1;
      }
      if (count === 0 && !required) return undefined;
      if (count !== 1)
        throw new Error(
          `Cannot map ${node.type} at ${node.range.join(":")} to one tsrs node (${count} matches)`,
        );
    }
    const mapped = adapter.wrap(match);
    forward.set(node, mapped);
    // Once the reverse index is built it keeps its answers, as when indexing
    // filled `forward` for every node: a later forward lookup of another
    // ESTree node on the same tsrs node (JSXElement and its opening element)
    // must not change what the reverse map returns.
    if (!reverseIndexed) reverse.set(mapped, node);
    return mapped;
  };

  const rawIndexOf = node => {
    if (node == null || typeof node !== "object") return -1;
    if (node === rawFile) return 1;
    const compactId = adapter.compactId?.(node);
    if (compactId !== undefined) {
      const kind = compactId.indexOf(".");
      const path = compactId.indexOf(".", kind + 1);
      return compactId.slice(path + 1) === rawFile.path
        ? Number(compactId.slice(0, kind))
        : -1;
    }
    // fileName first: reading `kind` translates it, which throws for kinds
    // TypeScript lacks (e.g. JSDocUnknownTag), where `has` must answer false.
    if (
      typeof node.fileName === "string" &&
      ts.SyntaxKind !== undefined &&
      node.kind === ts.SyntaxKind.SourceFile
    ) {
      return node.fileName === rawFile.fileName ? 1 : -1;
    }
    const raw = node[RAW] ?? adapter.unwrap?.(node) ?? node;
    if (raw?._sourceFile !== rawFile) return -1;
    const index = raw.index;
    return typeof index === "number" && rawFile.nodes[index] === raw
      ? index
      : -1;
  };

  const indexReverse = () => {
    if (binary) {
      reverseByIndex = new Map();
      const visitEstree = current => {
        if (!forward.has(current)) {
          if (
            current.type === "Identifier" &&
            current.parent?.type === "MetaProperty" &&
            current.parent.meta === current
          ) {
            get(current, false);
          } else if (!isDelegatedOrIgnored(current)) {
            const matchIndex = lookupBinaryIndex(current, false);
            if (matchIndex !== -1) reverseByIndex.set(matchIndex, current);
          }
        }
        const keys = sourceCode.visitorKeys[current.type];
        if (keys !== undefined) {
          for (let i = 0; i < keys.length; i++) {
            const value = current[keys[i]];
            if (Array.isArray(value)) {
              for (let j = 0; j < value.length; j++) {
                const child = value[j];
                if (child !== null) visitEstree(child);
              }
            } else if (value !== null && value !== undefined) {
              visitEstree(value);
            }
          }
        }
      };
      visitEstree(sourceCode.ast);
    } else {
      const visitEstree = current => {
        get(current, false);
        for (const key of sourceCode.visitorKeys[current.type] ?? []) {
          const value = current[key];
          if (Array.isArray(value)) {
            for (const child of value) if (child !== null) visitEstree(child);
          } else if (value !== null && value !== undefined) visitEstree(value);
        }
      };
      visitEstree(sourceCode.ast);
    }
    reverseIndexed = true;
  };

  return {
    esTreeNodeToTSNodeMap: { get, has: node => get(node, false) !== undefined },
    tsNodeToESTreeNodeMap: {
      get(node) {
        if (!reverseIndexed) {
          const hit = reverse.get(node);
          if (hit !== undefined) return hit;
          indexReverse();
        }
        if (reverseByIndex !== undefined) {
          const idx = rawIndexOf(node);
          if (idx !== -1) {
            const byIdx = reverseByIndex.get(idx);
            if (byIdx !== undefined) return byIdx;
          }
        }
        const result = reverse.get(node);
        if (result === undefined)
          throw new Error(
            `Cannot map tsrs node back to ESTree at ${node.pos}:${node.end}`,
          );
        return result;
      },
      has(node) {
        if (reverse.has(node)) return true;
        if (reverseByIndex !== undefined) {
          const idx = rawIndexOf(node);
          return idx !== -1 && reverseByIndex.has(idx);
        }
        return false;
      },
    },
  };
}
