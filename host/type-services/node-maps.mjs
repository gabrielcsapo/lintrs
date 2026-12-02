import { IdentityMap } from "./state.mjs";

const kindIndexes = new IdentityMap();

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
  const byRange = new Map();
  const byKind = new Map();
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
  adapter.prepareFile(byKind);
  const forward = new IdentityMap();
  const reverse = new IdentityMap();
  let reverseIndexed = false;
  let kindsForType = kindIndexes.get(sdk.ast.SyntaxKind);
  if (kindsForType === undefined) {
    kindsForType = new Map();
    kindIndexes.set(sdk.ast.SyntaxKind, kindsForType);
  }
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
      ["ExportNamedDeclaration", "ExportDefaultDeclaration"].includes(
        node.type,
      ) &&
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
        reverse.set(mapped, node);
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
      ["FunctionExpression", "TSEmptyBodyFunctionExpression"].includes(
        node.type,
      ) &&
      (["MethodDefinition", "TSAbstractMethodDefinition"].includes(
        node.parent?.type,
      ) ||
        node.parent?.method === true ||
        (node.parent?.type === "Property" &&
          ["get", "set"].includes(node.parent.kind)))
    ) {
      const mapped = get(node.parent, required);
      if (mapped !== undefined) forward.set(node, mapped);
      return mapped;
    }
    let kinds = kindsForType.get(node.type);
    if (kinds === undefined) {
      const names = nodeKinds[node.type] ?? [node.type.replace(/^TS/u, "")];
      kinds = names.map(name => sdk.ast.SyntaxKind[name]);
      kindsForType.set(node.type, kinds);
    }
    let range = node.range;
    if (
      node.type === "Identifier" &&
      (node.typeAnnotation != null || node.optional)
    )
      range = sourceCode.getFirstToken(node).range;
    else if (
      (node.type === "ObjectPattern" || node.type === "ArrayPattern") &&
      node.typeAnnotation != null
    )
      range = [
        node.range[0],
        sourceCode.getTokenBefore(node.typeAnnotation).range[1],
      ];
    const candidates = byRange.get(rangeKey(range[0], range[1], stride));
    let match;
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
    const mapped = adapter.wrap(match);
    forward.set(node, mapped);
    reverse.set(mapped, node);
    return mapped;
  };
  return {
    esTreeNodeToTSNodeMap: { get, has: node => get(node, false) !== undefined },
    tsNodeToESTreeNodeMap: {
      get(node) {
        if (!reverse.has(node) && !reverseIndexed) {
          const visitEstree = current => {
            get(current, false);
            for (const key of sourceCode.visitorKeys[current.type] ?? []) {
              const value = current[key];
              if (Array.isArray(value)) {
                for (const child of value)
                  if (child !== null) visitEstree(child);
              } else if (value !== null && value !== undefined)
                visitEstree(value);
            }
          };
          visitEstree(sourceCode.ast);
          reverseIndexed = true;
        }
        const result = reverse.get(node);
        if (result === undefined)
          throw new Error(
            `Cannot map tsrs node back to ESTree at ${node.pos}:${node.end}`,
          );
        return result;
      },
      has: node => reverse.has(node),
    },
  };
}
