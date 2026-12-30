import { profiler } from "../profile.mjs";
import { symbolName } from "./state.mjs";
import { displayParts, docTags } from "./wrapping.mjs";

// TIMING labels for property reads, "get <kind>.<property>", built once per
// kind and property (array indices collapse to "[index]").
const readLabels = new Map();
const readLabel = (kind, key) => {
  let labels = readLabels.get(kind);
  if (labels === undefined) {
    labels = new Map();
    readLabels.set(kind, labels);
  }
  let label = labels.get(key);
  if (label === undefined) {
    const name =
      typeof key === "symbol"
        ? `[${key.description}]`
        : kind === "array" && /^\d+$/u.test(key)
          ? "[index]"
          : key;
    label = `get ${kind}.${name}`;
    labels.set(key, label);
  }
  return label;
};
const typeProperties = {
  symbol: "getSymbol",
  aliasSymbol: "getAliasSymbol",
  types: "getTypes",
  target: "getTarget",
  freshType: "getFreshType",
  regularType: "getRegularType",
  typeParameters: "getTypeParameters",
  outerTypeParameters: "getOuterTypeParameters",
  localTypeParameters: "getLocalTypeParameters",
  thisType: "getThisType",
  aliasTypeArguments: "getAliasTypeArguments",
  objectType: "getObjectType",
  indexType: "getIndexType",
  checkType: "getCheckType",
  extendsType: "getExtendsType",
  baseType: "getBaseType",
  constraint: "getConstraint",
  default: "getDefault",
  trueType: "getTrueType",
  falseType: "getFalseType",
  resolvedBaseTypes: "getBaseTypes",
};
const mappedTypeProperties = {
  typeParameter: "getTypeParameterOfMappedType",
  constraintType: "getConstraintTypeOfMappedType",
  nameType: "getNameTypeOfMappedType",
  templateType: "getTemplateTypeOfMappedType",
};
const symbolProperties = {
  parent: "getParent",
  members: "getMembers",
  exports: "getExports",
  exportSymbol: "getExportSymbol",
};
const signatureProperties = {
  parameters: "getParameters",
  typeParameters: "getTypeParameters",
  thisParameter: "getThisParameter",
  target: "getTarget",
};
const typeMethods = {
  isUnion: "isUnionType",
  isIntersection: "isIntersectionType",
  isLiteral: "isLiteralType",
  isStringLiteral: "isStringLiteralType",
  isNumberLiteral: "isNumberLiteralType",
  isTypeParameter: "isTypeParameter",
  isClassOrInterface: "isClassOrInterface",
};

// The `get`/`has` traps of the main wrapper proxy: tsc-compatible property
// access over tsrs nodes, types, symbols, signatures, maps, and arrays.
export function createGetHandler(ctx) {
  const {
    ts,
    sdk,
    project,
    lazy,
    native,
    flags,
    kinds,
    intrinsicTypeNodes,
    symbolFacts,
    symbolDocs,
    signatureDocs,
  } = ctx;
  // Node fields that hold a SyntaxKind rather than a child node need the same
  // translation as `kind`: tsrs numbers several tokens and keywords
  // differently from TypeScript (ExtendsKeyword is 95 in tsrs, 96 in
  // TypeScript, where 95 is ExportKeyword).
  const kindFields = new Map([
    [sdk.ast.SyntaxKind.PrefixUnaryExpression, "operator"],
    [sdk.ast.SyntaxKind.PostfixUnaryExpression, "operator"],
    [sdk.ast.SyntaxKind.TypeOperator, "operator"],
    [sdk.ast.SyntaxKind.HeritageClause, "token"],
    [sdk.ast.SyntaxKind.MetaProperty, "keywordToken"],
    [sdk.ast.SyntaxKind.ImportAttributes, "token"],
  ]);
  // Checker methods whose answers differ from the SDK's. TypeScript's checker
  // methods are closures that work detached and are the same function on
  // every read, so each is built once, on its first read.
  const checkerOverrides = new Map([
    [
      "getTypeArguments",
      checker => type =>
        ctx.unwrap(type).isTypeReference()
          ? ctx.invoke(
              checker,
              "getTypeArguments",
              checker.getTypeArguments,
            )(type)
          : [],
    ],
    [
      "getTypeFromTypeNode",
      checker => node => {
        // TypeScript returns any for these unbound factory nodes.
        if (node?.pos < 0 && intrinsicTypeNodes.has(node.kind))
          return ctx.wrap(checker.getAnyType());
        return ctx.invoke(
          checker,
          "getTypeFromTypeNode",
          checker.getTypeFromTypeNode,
        )(node);
      },
    ],
    [
      "getTypeAtLocation",
      checker => node => {
        if (node !== undefined)
          return ctx.invoke(
            checker,
            "getTypeAtLocation",
            checker.getTypeAtLocation,
          )(node);
        if (ctx.errorType === undefined) {
          const raw = checker.getAnyType();
          ctx.errorType = new Proxy(ctx.wrap(raw), {
            get(type, property) {
              return property === "intrinsicName"
                ? "error"
                : Reflect.get(type, property);
            },
          });
          ctx.originals.set(ctx.errorType, raw);
        }
        return ctx.errorType;
      },
    ],
    [
      "getSymbolAtLocation",
      checker => node => {
        const kind = ctx.unwrap(node)?.kind;
        return kind === sdk.ast.SyntaxKind.ImportKeyword ||
          kind === sdk.ast.SyntaxKind.NewKeyword
          ? undefined
          : ctx.invoke(
              checker,
              "getSymbolAtLocation",
              checker.getSymbolAtLocation,
            )(node);
      },
    ],
    [
      "getShorthandAssignmentValueSymbol",
      checker => node =>
        node == null
          ? undefined
          : ctx.invoke(
              checker,
              "getShorthandAssignmentValueSymbol",
              checker.getShorthandAssignmentValueSymbol,
            )(node),
    ],
  ]);
  const checkerMethods = new Map();
  // Methods of types, symbols and signatures the SDK does not have, or answers
  // differently. Like TypeScript's prototype methods, each is one function
  // shared by every object, which finds its object through `this`.
  const typeShared = {
    isUnionOrIntersection() {
      const target = ctx.unwrap(this);
      return target.isUnionType() || target.isIntersectionType();
    },
    isClass() {
      return !!(ctx.unwrap(this).objectFlags & sdk.api.ObjectFlags.Class);
    },
    getFlags() {
      return flags.type(ctx.unwrap(this).flags);
    },
    getTypeArguments() {
      return ctx.invoke(
        project.checker,
        "getTypeArguments",
        project.checker.getTypeArguments,
      )(ctx.unwrap(this));
    },
  };
  const symbolShared = {
    getName() {
      return symbolName(ctx.unwrap(this).escapedName);
    },
    getEscapedName() {
      return ctx.unwrap(this).escapedName;
    },
    getFlags() {
      return flags.symbol(ctx.unwrap(this).flags);
    },
    getDeclarations() {
      const target = ctx.unwrap(this);
      return target.declarations.length === 0
        ? undefined
        : ctx.wrap(target.declarations);
    },
    getJsDocTags() {
      const target = ctx.unwrap(this);
      if (!symbolDocs.has(target))
        symbolDocs.set(target, docTags(target.getJsDocTags(project.checker)));
      return symbolDocs.get(target);
    },
    getDocumentationComment() {
      return (
        displayParts(
          ctx.unwrap(this).getDocumentationComment(project.checker),
        ) ?? []
      );
    },
  };
  const signatureShared = {
    getJsDocTags() {
      const target = ctx.unwrap(this);
      if (signatureDocs.has(target)) return signatureDocs.get(target);
      const declaration = target.declaration?.resolve();
      if (declaration === undefined) return [];
      const tags = sdk.ast.getJSDocTags(declaration).map(tag => ({
        name: tag.tagName.text,
        text: displayParts(sdk.ast.getTextOfJSDocComment(tag.comment)),
      }));
      signatureDocs.set(target, tags);
      return tags;
    },
    getDeclaration() {
      return ctx.wrap(ctx.unwrap(this).declaration);
    },
  };
  const handlerFor = ({
    isNode,
    isType,
    isSymbol,
    isSignature,
    isHeritageType,
    isHeritageExpression,
  }) => ({
    get(target, key) {
      if (target === project.checker && checkerOverrides.has(key)) {
        let method = checkerMethods.get(key);
        if (method === undefined) {
          method = checkerOverrides.get(key)(target);
          checkerMethods.set(key, method);
        }
        return method;
      }
      if (isNode && key === "kind") {
        if (isHeritageType) return ts.SyntaxKind.ExpressionWithTypeArguments;
        if (isHeritageExpression) return ts.SyntaxKind.PropertyAccessExpression;
        const kind = kinds.get(target.kind);
        if (kind === undefined)
          throw new Error(
            `Unsupported tsrs SyntaxKind: ${sdk.ast.SyntaxKind[target.kind]}`,
          );
        return kind;
      }
      if (isNode && kindFields.get(target.kind) === key) {
        const kind = kinds.get(target[key]);
        if (kind === undefined)
          throw new Error(
            `Unsupported tsrs SyntaxKind in ${sdk.ast.SyntaxKind[target.kind]}.${key}: ${sdk.ast.SyntaxKind[target[key]]}`,
          );
        return kind;
      }
      if (isHeritageType && key === "expression")
        return ctx.wrap(target.typeName);
      if (isHeritageExpression && key === "expression")
        return ctx.wrap(target.left);
      if (isHeritageExpression && key === "name") return ctx.wrap(target.right);
      if (
        isNode &&
        target.kind === sdk.ast.SyntaxKind.TypeParameter &&
        key === "default"
      )
        return ctx.wrap(target.defaultType);
      // TypeScript 6 stores this module marker as a property, outside SymbolFlags.
      if (
        isSymbol &&
        key === "constEnumOnlyModule" &&
        (target.flags & sdk.api.SymbolFlags.ConstEnumOnlyModule) !== 0
      )
        return true;
      if (key === "flags") {
        if (isType) return flags.type(target.flags);
        if (isNode) return flags.node(target.flags);
        if (isSymbol) return flags.symbol(target.flags);
      }
      if (isType) {
        if (
          key === "type" &&
          (target.flags &
            (sdk.api.TypeFlags.Index | sdk.api.TypeFlags.StringMapping)) !==
            0
        )
          return ctx.wrap(target.getTarget());
        if (key === "minLength" && target.fixedLength !== undefined)
          return (target.elementFlags ?? []).filter(
            flag =>
              (flag &
                (sdk.api.ElementFlags.Required |
                  sdk.api.ElementFlags.Variadic)) !==
              0,
          ).length;
        if (
          key === "intrinsicName" &&
          (target.flags & sdk.api.TypeFlags.BooleanLiteral) !== 0 &&
          typeof target.value === "boolean"
        )
          return String(target.value);
        if (
          key === "escapedName" &&
          (target.flags & sdk.api.TypeFlags.UniqueESSymbol) !== 0
        ) {
          const symbol = target.getSymbol();
          if (symbol === undefined)
            throw new Error("A unique symbol type has no symbol");
          return `__@${symbol.escapedName}@${symbol.id}`;
        }
        if (key === "target" && !target.isTypeReference()) return undefined;
        if (key === "objectFlags") return flags.object(target.objectFlags ?? 0);
        if (Object.hasOwn(typeShared, key)) return typeShared[key];
        if (key === "typeArguments" || key === "resolvedTypeArguments")
          return target.isTypeReference()
            ? ctx.invoke(
                project.checker,
                "getTypeArguments",
                project.checker.getTypeArguments,
              )(target)
            : undefined;
        if (
          key === "aliasTypeArguments" &&
          target.aliasTypeArguments.length === 0
        )
          return undefined;
        if (key === "value" && typeof target.value === "bigint")
          return {
            negative: target.value < 0n,
            base10Value: String(
              target.value < 0n ? -target.value : target.value,
            ),
          };
        if (
          mappedTypeProperties[key] !== undefined &&
          (target.objectFlags & sdk.api.ObjectFlags.Mapped) !== 0
        )
          return ctx.wrap(
            target.objectRegistry.fetchOptionalType(
              target,
              mappedTypeProperties[key],
              target[key] ?? false,
            ),
          );
        if (typeProperties[key] !== undefined) {
          const result = target[typeProperties[key]]();
          if (key === "types") ctx.indexUnion(target, result);
          return ctx.wrap(result);
        }
        if (typeMethods[key] !== undefined)
          return ctx.invoke(target, key, target[typeMethods[key]]);
      }
      if (isSymbol) {
        if (key === "declarations" && target.declarations.length === 0)
          return undefined;
        if (key === "name") return symbolName(target.escapedName);
        if (Object.hasOwn(symbolShared, key)) return symbolShared[key];
        const property = Object.hasOwn(symbolProperties, key)
          ? symbolProperties[key]
          : undefined;
        if (property !== undefined) return ctx.wrap(target[property]());
      }
      if (isSignature) {
        if (Object.hasOwn(signatureShared, key)) return signatureShared[key];
        const property = Object.hasOwn(signatureProperties, key)
          ? signatureProperties[key]
          : undefined;
        if (property !== undefined) return ctx.wrap(target[property]());
      }
      // An index signature's value type; the SDK names it `valueType`.
      if (key === "type" && target.keyType !== undefined)
        return ctx.wrap(target.valueType);
      if (target instanceof Map) {
        if (key === "get") return name => ctx.wrap(target.get(name));
        if (key === "values")
          return function* () {
            for (const item of target.values()) yield ctx.wrap(item);
          };
        if (key === Symbol.iterator || key === "entries")
          return function* () {
            for (const [name, item] of target) yield [name, ctx.wrap(item)];
          };
        const item = Reflect.get(target, key, target);
        return typeof item === "function" ? item.bind(target) : item;
      }
      if (Array.isArray(target)) {
        if (
          lazy !== undefined &&
          ["includes", "indexOf", "lastIndexOf"].includes(key)
        )
          return (item, ...rest) =>
            target.map(value => ctx.wrap(value))[key](ctx.wrap(item), ...rest);
        if (key === Symbol.iterator || key === "values")
          return function* () {
            for (const item of target) yield ctx.wrap(item);
          };
        if (key === "entries")
          return function* () {
            for (const [index, item] of target.entries())
              yield [index, ctx.wrap(item)];
          };
      }
      const item = Reflect.get(target, key, target);
      return typeof item === "function"
        ? ctx.invoke(target, key, item)
        : ctx.wrap(item);
    },
    has(target, key) {
      if (
        isType &&
        key === "type" &&
        (target.flags &
          (sdk.api.TypeFlags.Index | sdk.api.TypeFlags.StringMapping)) !==
          0
      )
        return true;
      if (
        isType &&
        key === "typeParameter" &&
        (target.objectFlags & sdk.api.ObjectFlags.Mapped) !== 0
      )
        return true;
      if (isType && target[key] === undefined) return false;
      return Reflect.has(target, key);
    },
  });
  // TIMING: property reads on wrapped types, symbols, signatures and nodes
  // are adapter work, billed to the rule doing the reading.
  const profile = profiler();
  const createHandler = options => {
    const handler = handlerFor(options);
    if (profile === undefined) return handler;
    const { get } = handler;
    const kind = options.isType
      ? "type"
      : options.isSymbol
        ? "symbol"
        : options.isSignature
          ? "signature"
          : options.isNode
            ? "node"
            : undefined;
    handler.get = (target, key) => {
      // Nested inside other adapter work, a read is part of that entry.
      const frame = profile.active("adapter")
        ? undefined
        : profile.enter(
            "adapter",
            readLabel(
              kind ??
                (Array.isArray(target)
                  ? "array"
                  : target instanceof Map
                    ? "map"
                    : "object"),
              key,
            ),
          );
      try {
        return get.call(handler, target, key);
      } finally {
        profile.exit(frame);
      }
    };
    return handler;
  };
  // Handlers capture project context and category flags; object state lives in ctx.
  const handlers = new Map();
  return options => {
    const key =
      (options.isNode ? 1 : 0) |
      (options.isType ? 2 : 0) |
      (options.isSymbol ? 4 : 0) |
      (options.isSignature ? 8 : 0) |
      (options.isHeritageType ? 16 : 0) |
      (options.isHeritageExpression ? 32 : 0);
    let handler = handlers.get(key);
    if (handler === undefined) {
      handler = createHandler(options);
      handlers.set(key, handler);
    }
    return handler;
  };
}
