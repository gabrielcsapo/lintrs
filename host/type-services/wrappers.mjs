import { profiler } from "../profile.mjs";
import { IdentityMap } from "./state.mjs";
import { displayParts, docTags } from "./wrapping.mjs";

export const RAW = Symbol("lintrs.raw");
const UNSET = Symbol("lintrs.unset");
export const MISSING = Symbol("lintrs.missing");

// Prototype-based wrappers for tsrs Type, Symbol, Signature, RemoteNode, Map,
// and plain Array/Checker objects. Eliminates V8 Proxy slow paths on hot
// property reads (type.flags, node.kind, symbol.valueDeclaration,
// type.getCallSignatures(), array iteration) and replaces generic multi-level
// memoization on hot checker queries with direct WeakMap/Map caches.
export function createWrappers(ctx) {
  const WRAPPER = (ctx.WRAPPER = Symbol("lintrs.wrapper"));
  const TYPE_SLOT = (ctx.TYPE_SLOT = Symbol("lintrs.typeSlot"));
  const CTX_TYPE_SLOT = (ctx.CTX_TYPE_SLOT = Symbol("lintrs.ctxTypeSlot"));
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
    cache,
    originals,
  } = ctx;

  const profile = profiler();
  const resume = profile === undefined ? fn => fn() : profile.resume;
  const wrapCallback = argument =>
    function (...items) {
      for (let index = 0; index < items.length; index++)
        items[index] = ctx.wrap(items[index]);
      return ctx.unwrap(resume(() => argument(...items)));
    };

  const TypeFlags = sdk.api.TypeFlags;
  const ObjectFlags = sdk.api.ObjectFlags;
  const ElementFlags = sdk.api.ElementFlags;
  const SymbolFlags = sdk.api.SymbolFlags;
  const SyntaxKind = sdk.ast.SyntaxKind;

  const rawProjectChecker = project.checker;
  const fastClient =
    lazy === undefined &&
    process.env.LINTRS_TYPED_NATIVE === "1" &&
    rawProjectChecker?.objectRegistry !== undefined &&
    rawProjectChecker?.project !== undefined &&
    typeof rawProjectChecker?.client?.fastPropertyOfType === "function" &&
    typeof rawProjectChecker?.client?.session?.fastPropertyOfType === "function"
      ? rawProjectChecker.client
      : undefined;
  const fastRegistry = fastClient
    ? rawProjectChecker.objectRegistry
    : undefined;
  const fastSnapshotId = fastClient ? rawProjectChecker.snapshotId : 0;
  const fastProjectId = fastClient ? rawProjectChecker.project.id : "";

  const OPERAND_TYPE_FLAGS = TypeFlags.Index | TypeFlags.StringMapping;
  const BOOLEAN_LITERAL_FLAG = TypeFlags.BooleanLiteral;
  const UNIQUE_ES_SYMBOL_FLAG = TypeFlags.UniqueESSymbol;
  const MAPPED_OBJECT_FLAG = ObjectFlags.Mapped;
  const CLASS_OBJECT_FLAG = ObjectFlags.Class;
  const CONST_ENUM_ONLY_MODULE_FLAG = SymbolFlags.ConstEnumOnlyModule;
  const REQUIRED_OR_VARIADIC_ELEMENT =
    ElementFlags.Required | ElementFlags.Variadic;

  const translateKind = (rawKind, context) => {
    const kind = kinds.get(rawKind);
    if (kind === undefined)
      throw new Error(
        context === undefined
          ? `Unsupported tsrs SyntaxKind: ${SyntaxKind[rawKind]}`
          : `Unsupported tsrs SyntaxKind in ${context}: ${SyntaxKind[rawKind]}`,
      );
    return kind;
  };

  // ── Arrays & Maps ──────────────────────────────────────────────────────────

  class WrappedMap {
    constructor(raw) {
      this[RAW] = raw;
    }

    get size() {
      return this[RAW].size;
    }

    has(name) {
      return this[RAW].has(name);
    }

    get(name) {
      const value = this[RAW].get(name);
      return value === undefined ? undefined : ctx.wrap(value);
    }

    keys() {
      return this[RAW].keys();
    }

    *values() {
      for (const item of this[RAW].values()) yield ctx.wrap(item);
    }

    *entries() {
      for (const [name, item] of this[RAW]) yield [name, ctx.wrap(item)];
    }

    [Symbol.iterator]() {
      return this.entries();
    }

    forEach(fn, thisArg) {
      for (const [name, item] of this[RAW])
        fn.call(thisArg, ctx.wrap(item), name, this);
    }
  }

  const wrapMap = raw => {
    if (raw === undefined) return undefined;
    let wrapped = lazy === undefined ? raw[WRAPPER] : cache.get(raw);
    if (wrapped === undefined) {
      wrapped = new WrappedMap(raw);
      if (lazy === undefined) raw[WRAPPER] = wrapped;
      else {
        cache.set(raw, wrapped);
        originals.set(wrapped, raw);
      }
    }
    return wrapped;
  };

  // Plain JS arrays and small RemoteNodeLists materialize once into a dense
  // V8 array of wrapped items so .some/.every/.map/[i]/for-of run at native
  // V8 speed with zero Proxy traps or callback wrapper allocations.
  const wrapArray = raw => {
    if (raw === undefined) return undefined;
    let wrapped = lazy === undefined ? raw[WRAPPER] : cache.get(raw);
    if (wrapped !== undefined) return wrapped;
    const isNodeList =
      typeof raw.pos === "number" && typeof raw.end === "number";
    if (isNodeList && raw.length > 32) return undefined;
    const len = raw.length;
    wrapped = new Array(len);
    for (let i = 0; i < len; i++) {
      const item = raw[i];
      if (item === null || typeof item !== "object") wrapped[i] = item;
      else {
        const w = lazy === undefined ? item[WRAPPER] : undefined;
        wrapped[i] = w !== undefined ? w : ctx.wrap(item);
      }
    }
    if (isNodeList) {
      wrapped.pos = raw.pos;
      wrapped.end = raw.end;
      if (raw.hasTrailingComma !== undefined)
        wrapped.hasTrailingComma = raw.hasTrailingComma;
    }
    if (lazy === undefined) raw[WRAPPER] = wrapped;
    else cache.set(raw, wrapped);
    originals.set(wrapped, raw);
    return wrapped;
  };

  // ── TypeWrapper ────────────────────────────────────────────────────────────

  class TypeWrapper {
    constructor(raw) {
      this[RAW] = raw;
      this.id = raw.id;
      this.flags = flags.type(raw.flags);
      this.objectFlags =
        raw.objectFlags !== undefined ? flags.object(raw.objectFlags) : 0;

      if (raw.intrinsicName !== undefined) {
        this.intrinsicName = raw.intrinsicName;
      } else if (
        (raw.flags & BOOLEAN_LITERAL_FLAG) !== 0 &&
        typeof raw.value === "boolean"
      ) {
        this.intrinsicName = String(raw.value);
      }
      if (raw.value !== undefined) {
        this.value =
          typeof raw.value === "bigint"
            ? {
                negative: raw.value < 0n,
                base10Value: String(raw.value < 0n ? -raw.value : raw.value),
              }
            : raw.value;
      }
      if (raw.fixedLength !== undefined) {
        const elementFlags = raw.elementFlags ?? [];
        this.fixedLength = raw.fixedLength;
        this.elementFlags = elementFlags;
        let min = 0;
        for (let i = 0; i < elementFlags.length; i++)
          if ((elementFlags[i] & REQUIRED_OR_VARIADIC_ELEMENT) !== 0) min++;
        this.minLength = min;
      }
      if (raw.readonly !== undefined) this.readonly = raw.readonly;
      if (raw.isThisType !== undefined) this.isThisType = raw.isThisType;
      if (raw.texts !== undefined) this.texts = raw.texts;

      this._symbol = UNSET;
      this._types = UNSET;
      this._callSigs = UNSET;
      this._constructSigs = UNSET;
      this._props = UNSET;
      this._typeArgs = UNSET;
      this._propMap = undefined;
    }

    // ── Properties ──

    get symbol() {
      let v = this._symbol;
      if (v === UNSET) this._symbol = v = ctx.wrap(this[RAW].getSymbol());
      return v;
    }

    get aliasSymbol() {
      return ctx.wrap(this[RAW].getAliasSymbol());
    }

    get types() {
      let v = this._types;
      if (v === UNSET) {
        const raw = this[RAW];
        const result = raw.getTypes();
        ctx.indexUnion(raw, result);
        this._types = v = wrapArray(result) ?? ctx.wrap(result);
      }
      return v;
    }

    get target() {
      const raw = this[RAW];
      return raw.isTypeReference() ? ctx.wrap(raw.getTarget()) : undefined;
    }

    get freshType() {
      return ctx.wrap(this[RAW].getFreshType());
    }

    get regularType() {
      return ctx.wrap(this[RAW].getRegularType());
    }

    get typeParameters() {
      return ctx.wrap(this[RAW].getTypeParameters());
    }

    get outerTypeParameters() {
      return ctx.wrap(this[RAW].getOuterTypeParameters());
    }

    get localTypeParameters() {
      return ctx.wrap(this[RAW].getLocalTypeParameters());
    }

    get thisType() {
      return ctx.wrap(this[RAW].getThisType());
    }

    get aliasTypeArguments() {
      const raw = this[RAW];
      return raw.aliasTypeArguments.length === 0
        ? undefined
        : ctx.wrap(raw.getAliasTypeArguments());
    }

    get objectType() {
      return ctx.wrap(this[RAW].getObjectType());
    }

    get indexType() {
      return ctx.wrap(this[RAW].getIndexType());
    }

    get checkType() {
      return ctx.wrap(this[RAW].getCheckType());
    }

    get extendsType() {
      return ctx.wrap(this[RAW].getExtendsType());
    }

    get baseType() {
      return ctx.wrap(this[RAW].getBaseType());
    }

    get constraint() {
      return ctx.wrap(this[RAW].getConstraint());
    }

    get default() {
      return ctx.wrap(this[RAW].getDefault());
    }

    get trueType() {
      return ctx.wrap(this[RAW].getTrueType());
    }

    get falseType() {
      return ctx.wrap(this[RAW].getFalseType());
    }

    get resolvedBaseTypes() {
      return this.getBaseTypes();
    }

    get typeArguments() {
      let v = this._typeArgs;
      if (v === UNSET) {
        const raw = this[RAW];
        this._typeArgs = v = raw.isTypeReference()
          ? ctx.checker.getTypeArguments(this)
          : undefined;
      }
      return v;
    }

    get resolvedTypeArguments() {
      return this.typeArguments;
    }

    get escapedName() {
      const raw = this[RAW];
      if ((raw.flags & UNIQUE_ES_SYMBOL_FLAG) !== 0) {
        const symbol = raw.getSymbol();
        if (symbol === undefined)
          throw new Error("A unique symbol type has no symbol");
        return `__@${symbol.escapedName}@${symbol.id}`;
      }
      return undefined;
    }

    get labeledElementDeclarations() {
      const raw = this[RAW].labeledElementDeclarations;
      return raw === undefined ? undefined : ctx.wrap(raw);
    }

    // ── Methods ──

    getFlags() {
      return this.flags;
    }

    getSymbol() {
      return this.symbol;
    }

    getAliasSymbol() {
      return this.aliasSymbol;
    }

    getProperties() {
      let v = this._props;
      if (v === UNSET) {
        const raw = this[RAW].getProperties();
        this._props = v = wrapArray(raw) ?? ctx.wrap(raw);
      }
      return v;
    }

    getProperty(name) {
      let map = this._propMap;
      if (map === undefined) {
        map = new Map();
        this._propMap = map;
      }
      const hit = map.get(name);
      if (hit !== undefined) return hit === MISSING ? undefined : hit;
      const rawType = this[RAW];
      let rawProp;
      if (
        fastClient !== undefined &&
        typeof name === "string" &&
        typeof rawType.id === "number" &&
        rawType.objectRegistry === fastRegistry
      ) {
        const data = fastClient.fastPropertyOfType(
          fastSnapshotId,
          fastProjectId,
          rawType.id,
          name,
        );
        rawProp = data ? fastRegistry.getOrCreateSymbol(data) : undefined;
      } else {
        rawProp = rawType.getProperty(name);
      }
      const value = ctx.wrap(rawProp);
      map.set(name, value === undefined ? MISSING : value);
      return value;
    }

    getApparentProperties() {
      const raw = this[RAW].getApparentProperties();
      return wrapArray(raw) ?? ctx.wrap(raw);
    }

    getCallSignatures() {
      let v = this._callSigs;
      if (v === UNSET) {
        const rawType = this[RAW];
        let raw;
        if (
          fastClient !== undefined &&
          typeof rawType.id === "number" &&
          rawType.objectRegistry === fastRegistry
        ) {
          if (rawType.callSignatures === false) {
            const data = fastClient.fastSignaturesOfType(
              fastSnapshotId,
              fastProjectId,
              rawType.id,
              0,
            );
            const sigs = new Array(data.length);
            for (let i = 0; i < data.length; i++)
              sigs[i] = fastRegistry.getOrCreateSignature(data[i]);
            rawType.callSignatures = sigs;
          }
          raw = rawType.callSignatures;
        } else {
          raw = rawType.getCallSignatures();
        }
        this._callSigs = v = wrapArray(raw) ?? ctx.wrap(raw);
      }
      return v;
    }

    getConstructSignatures() {
      let v = this._constructSigs;
      if (v === UNSET) {
        const rawType = this[RAW];
        let raw;
        if (
          fastClient !== undefined &&
          typeof rawType.id === "number" &&
          rawType.objectRegistry === fastRegistry
        ) {
          if (rawType.constructSignatures === false) {
            const data = fastClient.fastSignaturesOfType(
              fastSnapshotId,
              fastProjectId,
              rawType.id,
              1,
            );
            const sigs = new Array(data.length);
            for (let i = 0; i < data.length; i++)
              sigs[i] = fastRegistry.getOrCreateSignature(data[i]);
            rawType.constructSignatures = sigs;
          }
          raw = rawType.constructSignatures;
        } else {
          raw = rawType.getConstructSignatures();
        }
        this._constructSigs = v = wrapArray(raw) ?? ctx.wrap(raw);
      }
      return v;
    }

    getNonNullableType() {
      return ctx.wrap(this[RAW].getNonNullableType());
    }

    getApparentType() {
      return ctx.wrap(this[RAW].getApparentType());
    }

    getReducedType() {
      return ctx.wrap(this[RAW].getReducedType());
    }

    getStringIndexType() {
      return ctx.wrap(this[RAW].getStringIndexType());
    }

    getNumberIndexType() {
      return ctx.wrap(this[RAW].getNumberIndexType());
    }

    getIndexInfos() {
      const raw = this[RAW].getIndexInfos();
      return wrapArray(raw) ?? ctx.wrap(raw);
    }

    getBaseTypes() {
      const raw = this[RAW].getBaseTypes();
      return raw === undefined ? undefined : (wrapArray(raw) ?? ctx.wrap(raw));
    }

    getTypeArguments() {
      const raw = this[RAW];
      return raw.isTypeReference()
        ? ctx.checker.getTypeArguments(this)
        : ctx.wrap(project.checker.getTypeArguments(raw));
    }

    getTarget() {
      return ctx.wrap(this[RAW].getTarget());
    }

    getFreshType() {
      return ctx.wrap(this[RAW].getFreshType());
    }

    getRegularType() {
      return ctx.wrap(this[RAW].getRegularType());
    }

    getTypes() {
      return this.types;
    }

    getTypeParameters() {
      return ctx.wrap(this[RAW].getTypeParameters());
    }

    getOuterTypeParameters() {
      return ctx.wrap(this[RAW].getOuterTypeParameters());
    }

    getLocalTypeParameters() {
      return ctx.wrap(this[RAW].getLocalTypeParameters());
    }

    getThisType() {
      return ctx.wrap(this[RAW].getThisType());
    }

    getAliasTypeArguments() {
      return ctx.wrap(this[RAW].getAliasTypeArguments());
    }

    getObjectType() {
      return ctx.wrap(this[RAW].getObjectType());
    }

    getIndexType() {
      return ctx.wrap(this[RAW].getIndexType());
    }

    getCheckType() {
      return ctx.wrap(this[RAW].getCheckType());
    }

    getExtendsType() {
      return ctx.wrap(this[RAW].getExtendsType());
    }

    getBaseType() {
      return ctx.wrap(this[RAW].getBaseType());
    }

    getConstraint() {
      return ctx.wrap(this[RAW].getConstraint());
    }

    getDefault() {
      return ctx.wrap(this[RAW].getDefault());
    }

    getTrueType() {
      return ctx.wrap(this[RAW].getTrueType());
    }

    getFalseType() {
      return ctx.wrap(this[RAW].getFalseType());
    }

    // ── Type predicates ──

    isUnion() {
      return this[RAW].isUnionType();
    }

    isUnionType() {
      return this[RAW].isUnionType();
    }

    isIntersection() {
      return this[RAW].isIntersectionType();
    }

    isIntersectionType() {
      return this[RAW].isIntersectionType();
    }

    isUnionOrIntersection() {
      const raw = this[RAW];
      return raw.isUnionType() || raw.isIntersectionType();
    }

    isLiteral() {
      return this[RAW].isLiteralType();
    }

    isLiteralType() {
      return this[RAW].isLiteralType();
    }

    isStringLiteral() {
      return this[RAW].isStringLiteralType();
    }

    isStringLiteralType() {
      return this[RAW].isStringLiteralType();
    }

    isNumberLiteral() {
      return this[RAW].isNumberLiteralType();
    }

    isNumberLiteralType() {
      return this[RAW].isNumberLiteralType();
    }

    isBigIntLiteralType() {
      return this[RAW].isBigIntLiteralType();
    }

    isBooleanLiteralType() {
      return this[RAW].isBooleanLiteralType();
    }

    isTypeParameter() {
      return this[RAW].isTypeParameter();
    }

    isClassOrInterface() {
      return this[RAW].isClassOrInterface();
    }

    isClass() {
      return (this[RAW].objectFlags & CLASS_OBJECT_FLAG) !== 0;
    }

    isObjectType() {
      return this[RAW].isObjectType();
    }

    isIntrinsicType() {
      return this[RAW].isIntrinsicType();
    }

    isErrorType() {
      return this[RAW].isErrorType();
    }

    isTypeReference() {
      return this[RAW].isTypeReference();
    }

    isTupleType() {
      return this[RAW].isTupleType();
    }

    isTupleTypeTarget() {
      return this[RAW].isTupleTypeTarget();
    }

    isIndexType() {
      return this[RAW].isIndexType();
    }

    isIndexedAccessType() {
      return this[RAW].isIndexedAccessType();
    }

    isConditionalType() {
      return this[RAW].isConditionalType();
    }

    isSubstitutionType() {
      return this[RAW].isSubstitutionType();
    }

    isTemplateLiteralType() {
      return this[RAW].isTemplateLiteralType();
    }

    isStringMappingType() {
      return this[RAW].isStringMappingType();
    }

    isMappedType() {
      return this[RAW].isMappedType();
    }
  }

  // Only Index and StringMapping types expose `"type" in type === true`.
  class OperandTypeWrapper extends TypeWrapper {
    get type() {
      return ctx.wrap(this[RAW].getTarget());
    }
  }

  // Only Mapped object types expose `"typeParameter" in type === true`.
  class MappedTypeWrapper extends TypeWrapper {
    get typeParameter() {
      const raw = this[RAW];
      return ctx.wrap(
        raw.objectRegistry.fetchOptionalType(
          raw,
          "getTypeParameterOfMappedType",
          raw.typeParameter ?? false,
        ),
      );
    }

    get constraintType() {
      const raw = this[RAW];
      return ctx.wrap(
        raw.objectRegistry.fetchOptionalType(
          raw,
          "getConstraintTypeOfMappedType",
          raw.constraintType ?? false,
        ),
      );
    }

    get nameType() {
      const raw = this[RAW];
      return ctx.wrap(
        raw.objectRegistry.fetchOptionalType(
          raw,
          "getNameTypeOfMappedType",
          raw.nameType ?? false,
        ),
      );
    }

    get templateType() {
      const raw = this[RAW];
      return ctx.wrap(
        raw.objectRegistry.fetchOptionalType(
          raw,
          "getTemplateTypeOfMappedType",
          raw.templateType ?? false,
        ),
      );
    }

    getTypeParameter() {
      return this.typeParameter;
    }

    getConstraintType() {
      return this.constraintType;
    }

    getNameType() {
      return this.nameType;
    }

    getTemplateType() {
      return this.templateType;
    }
  }

  const wrapType = raw => {
    let wrapped = lazy === undefined ? raw[WRAPPER] : cache.get(raw);
    if (wrapped !== undefined) return wrapped;
    if ((raw.flags & OPERAND_TYPE_FLAGS) !== 0) {
      wrapped = new OperandTypeWrapper(raw);
    } else if ((raw.objectFlags & MAPPED_OBJECT_FLAG) !== 0) {
      wrapped = new MappedTypeWrapper(raw);
    } else {
      wrapped = new TypeWrapper(raw);
    }
    if (lazy === undefined) raw[WRAPPER] = wrapped;
    else {
      cache.set(raw, wrapped);
      originals.set(wrapped, raw);
    }
    return wrapped;
  };

  // ── SymbolWrapper ──────────────────────────────────────────────────────────

  class SymbolWrapper {
    constructor(raw) {
      this[RAW] = raw;
      this.id = raw.id;
      this.name = raw.name;
      this.escapedName = raw.escapedName;
      this.flags = flags.symbol(raw.flags);
      this.checkFlags = raw.checkFlags;
      if ((raw.flags & CONST_ENUM_ONLY_MODULE_FLAG) !== 0)
        this.constEnumOnlyModule = true;
      this._valueDecl = UNSET;
      this._decls = UNSET;
      this._members = UNSET;
      this._exports = UNSET;
      this._parent = UNSET;
      this._exportSym = UNSET;
    }

    get valueDeclaration() {
      let v = this._valueDecl;
      if (v === UNSET)
        this._valueDecl = v = ctx.wrap(this[RAW].valueDeclaration);
      return v;
    }

    get declarations() {
      let v = this._decls;
      if (v === UNSET) {
        const decls = this[RAW].declarations;
        this._decls = v =
          decls.length === 0
            ? undefined
            : (wrapArray(decls) ?? ctx.wrap(decls));
      }
      return v;
    }

    get parent() {
      let v = this._parent;
      if (v === UNSET) this._parent = v = ctx.wrap(this[RAW].getParent());
      return v;
    }

    get members() {
      let v = this._members;
      if (v === UNSET) this._members = v = wrapMap(this[RAW].getMembers());
      return v;
    }

    get exports() {
      let v = this._exports;
      if (v === UNSET) this._exports = v = wrapMap(this[RAW].getExports());
      return v;
    }

    get exportSymbol() {
      let v = this._exportSym;
      if (v === UNSET)
        this._exportSym = v = ctx.wrap(this[RAW].getExportSymbol());
      return v;
    }

    getName() {
      return this.name;
    }

    getEscapedName() {
      return this.escapedName;
    }

    getFlags() {
      return this.flags;
    }

    getDeclarations() {
      return this.declarations;
    }

    getParent() {
      return this.parent;
    }

    getMembers() {
      return this.members;
    }

    getExports() {
      return this.exports;
    }

    getExportSymbol() {
      return this.exportSymbol;
    }

    getJsDocTags() {
      const raw = this[RAW];
      let tags = symbolDocs.get(raw);
      if (tags === undefined) {
        tags = docTags(raw.getJsDocTags(project.checker));
        symbolDocs.set(raw, tags);
      }
      return tags;
    }

    getDocumentationComment() {
      return (
        displayParts(this[RAW].getDocumentationComment(project.checker)) ?? []
      );
    }
  }

  const wrapSymbol = raw => {
    let wrapped = lazy === undefined ? raw[WRAPPER] : cache.get(raw);
    if (wrapped !== undefined) return wrapped;
    wrapped = new SymbolWrapper(raw);
    if (lazy === undefined) raw[WRAPPER] = wrapped;
    else {
      cache.set(raw, wrapped);
      originals.set(wrapped, raw);
    }
    return wrapped;
  };

  // ── SignatureWrapper ───────────────────────────────────────────────────────

  class SignatureWrapper {
    constructor(raw) {
      this[RAW] = raw;
      this.id = raw.id;
      this._decl = UNSET;
      this._params = UNSET;
      this._typeParams = UNSET;
      this._thisParam = UNSET;
      this._target = UNSET;
      this._returnType = UNSET;
    }

    get declaration() {
      let v = this._decl;
      if (v === UNSET) this._decl = v = ctx.wrap(this[RAW].declaration);
      return v;
    }

    get parameters() {
      let v = this._params;
      if (v === UNSET) {
        const raw = this[RAW].getParameters();
        this._params = v = wrapArray(raw) ?? ctx.wrap(raw);
      }
      return v;
    }

    get typeParameters() {
      let v = this._typeParams;
      if (v === UNSET) {
        const raw = this[RAW].getTypeParameters();
        this._typeParams = v = wrapArray(raw) ?? ctx.wrap(raw);
      }
      return v;
    }

    get thisParameter() {
      let v = this._thisParam;
      if (v === UNSET)
        this._thisParam = v = ctx.wrap(this[RAW].getThisParameter());
      return v;
    }

    get target() {
      let v = this._target;
      if (v === UNSET) this._target = v = ctx.wrap(this[RAW].getTarget());
      return v;
    }

    get hasRestParameter() {
      return this[RAW].hasRestParameter;
    }

    get isConstruct() {
      return this[RAW].isConstruct;
    }

    get isAbstract() {
      return this[RAW].isAbstract;
    }

    getDeclaration() {
      return this.declaration;
    }

    getParameters() {
      return this.parameters;
    }

    getTypeParameters() {
      return this.typeParameters;
    }

    getThisParameter() {
      return this.thisParameter;
    }

    getTarget() {
      return this.target;
    }

    getReturnType() {
      let v = this._returnType;
      if (v === UNSET)
        this._returnType = v = ctx.wrap(this[RAW].getReturnType());
      return v;
    }

    getTypeParameterAtPosition(pos) {
      return ctx.wrap(this[RAW].getTypeParameterAtPosition(pos));
    }

    getJsDocTags() {
      const raw = this[RAW];
      let tags = signatureDocs.get(raw);
      if (tags !== undefined) return tags;
      const declaration = raw.declaration?.resolve();
      if (declaration === undefined) return [];
      tags = sdk.ast.getJSDocTags(declaration).map(tag => ({
        name: tag.tagName.text,
        text: displayParts(sdk.ast.getTextOfJSDocComment(tag.comment)),
      }));
      signatureDocs.set(raw, tags);
      return tags;
    }
  }

  const wrapSignature = raw => {
    let wrapped = lazy === undefined ? raw[WRAPPER] : cache.get(raw);
    if (wrapped !== undefined) return wrapped;
    wrapped = new SignatureWrapper(raw);
    if (lazy === undefined) raw[WRAPPER] = wrapped;
    else {
      cache.set(raw, wrapped);
      originals.set(wrapped, raw);
    }
    return wrapped;
  };

  // ── NodeWrapper (built dynamically from RemoteNode.prototype) ──────────────

  const kindFields = new Map([
    [SyntaxKind.PrefixUnaryExpression, "operator"],
    [SyntaxKind.PostfixUnaryExpression, "operator"],
    [SyntaxKind.TypeOperator, "operator"],
    [SyntaxKind.HeritageClause, "token"],
    [SyntaxKind.MetaProperty, "keywordToken"],
    [SyntaxKind.ImportAttributes, "token"],
  ]);

  class NodeWrapper {
    // `translatedKind` is given for the kinds a wrapper stands in for (source
    // files, heritage clauses); other nodes translate theirs when it is read,
    // so wrapping a node whose kind has no TypeScript counterpart (such as
    // JSDocUnknownTag, in a declarations array) does not throw.
    constructor(raw, translatedKind) {
      this[RAW] = raw;
      this._kind = translatedKind;
      this._type = undefined;
      this._ctxType = undefined;
      this._sym = undefined;
      this._symTypes = undefined;
      this._argCtxTypes = undefined;
    }

    get kind() {
      let kind = this._kind;
      if (kind === undefined) kind = this._kind = translateKind(this[RAW].kind);
      return kind;
    }

    get parent() {
      const v = this[RAW].parent;
      if (v === null || typeof v !== "object") return v;
      if (lazy === undefined) {
        const w = v[WRAPPER];
        if (w !== undefined) return w;
      }
      return ctx.wrap(v);
    }

    get flags() {
      return flags.node(this[RAW].flags);
    }

    getSourceFile() {
      const sf = this[RAW].getSourceFile();
      return sf === undefined ? undefined : ctx.sourceFile(sf.fileName, sf);
    }

    forEachChild(visitNode, visitList) {
      const cbNode =
        typeof visitNode === "function" ? wrapCallback(visitNode) : visitNode;
      const cbList =
        typeof visitList === "function" ? wrapCallback(visitList) : visitList;
      const result = this[RAW].forEachChild(cbNode, cbList);
      return result === null || typeof result !== "object"
        ? result
        : ctx.wrap(result);
    }
  }

  class HeritageTypeNodeWrapper extends NodeWrapper {
    get expression() {
      return ctx.wrap(this[RAW].typeName);
    }
  }

  class HeritageExprNodeWrapper extends NodeWrapper {
    get expression() {
      return ctx.wrap(this[RAW].left);
    }

    get name() {
      return ctx.wrap(this[RAW].right);
    }
  }

  class TypeParamNodeWrapper extends NodeWrapper {
    get default() {
      return ctx.wrap(this[RAW].defaultType);
    }
  }

  class SourceFileNodeWrapper extends NodeWrapper {}

  const skippedNodeProps = new Set([
    "constructor",
    "kind",
    "flags",
    "parent",
    "getSourceFile",
    "forEachChild",
    "_sourceFile",
    "sourceFile",
    "view",
    "parentIndex",
    "data",
    "dataType",
    "childMask",
    "getString",
    "getFileText",
    "getOrCreateChildAtNodeIndex",
    "hasChildren",
    "getNamedChild",
    "getChildAtOrder",
    "extendedDataOffset",
    "readFileReferences",
    "readNodeIndexArray",
    "readStringArray",
    "getOrCreateNodeAtIndex",
  ]);
  const kindFieldNames = new Set(["operator", "token", "keywordToken"]);

  let remoteNodeProto;
  let remoteSourceFileProto;

  const installProtoDescriptors = (targetProto, sourceProto) => {
    for (const [key, desc] of Object.entries(
      Object.getOwnPropertyDescriptors(sourceProto),
    )) {
      if (skippedNodeProps.has(key) || Object.hasOwn(targetProto, key))
        continue;
      if (desc.get !== undefined) {
        const getter = desc.get;
        if (kindFieldNames.has(key)) {
          Object.defineProperty(targetProto, key, {
            enumerable: false,
            configurable: true,
            get() {
              const raw = this[RAW];
              const v = getter.call(raw);
              if (kindFields.get(raw.kind) === key) {
                return translateKind(v, `${SyntaxKind[raw.kind]}.${key}`);
              }
              return v === null || typeof v !== "object" ? v : ctx.wrap(v);
            },
          });
        } else {
          Object.defineProperty(targetProto, key, {
            enumerable: false,
            configurable: true,
            get() {
              const v = getter.call(this[RAW]);
              if (v === null || typeof v !== "object") return v;
              if (lazy === undefined) {
                const w = v[WRAPPER];
                if (w !== undefined) return w;
              }
              return ctx.wrap(v);
            },
          });
        }
      } else if (typeof desc.value === "function") {
        const fn = desc.value;
        targetProto[key] = function (...args) {
          for (let i = 0; i < args.length; i++) {
            const arg = args[i];
            if (arg !== null && typeof arg === "object")
              args[i] = ctx.unwrap(arg);
          }
          const result = fn.apply(this[RAW], args);
          return result === null || typeof result !== "object"
            ? result
            : ctx.wrap(result);
        };
      }
    }
  };

  const ensureNodeProtos = raw => {
    const proto = Object.getPrototypeOf(raw);
    if (proto === null || proto === Object.prototype) return false;
    // Detect RemoteNode vs RemoteSourceFile via its prototype chain:
    // RemoteNode -> RemoteNodeBase -> Object.prototype
    // RemoteSourceFile -> RemoteNode -> RemoteNodeBase -> Object.prototype
    if (remoteNodeProto === undefined) {
      const parentProto = Object.getPrototypeOf(proto);
      const grandProto =
        parentProto === null ? null : Object.getPrototypeOf(parentProto);
      if (
        typeof raw.view === "object" &&
        raw.view instanceof DataView &&
        typeof raw._byteIndex === "number"
      ) {
        if (grandProto === Object.prototype) {
          // proto is RemoteNode.prototype, parentProto is RemoteNodeBase.prototype
          remoteNodeProto = proto;
          installProtoDescriptors(NodeWrapper.prototype, proto);
          installProtoDescriptors(NodeWrapper.prototype, parentProto);
        } else if (
          grandProto !== null &&
          Object.getPrototypeOf(grandProto) === Object.prototype &&
          raw.kind === SyntaxKind.SourceFile
        ) {
          // proto is RemoteSourceFile.prototype
          remoteSourceFileProto = proto;
          remoteNodeProto = parentProto;
          installProtoDescriptors(NodeWrapper.prototype, parentProto);
          installProtoDescriptors(NodeWrapper.prototype, grandProto);
          installProtoDescriptors(SourceFileNodeWrapper.prototype, proto);
        } else {
          return false;
        }
      } else {
        return false;
      }
    }
    if (proto === remoteNodeProto) return "node";
    if (proto === remoteSourceFileProto) return "sourceFile";
    if (
      Object.getPrototypeOf(proto) === remoteNodeProto &&
      raw.kind === SyntaxKind.SourceFile
    ) {
      remoteSourceFileProto = proto;
      installProtoDescriptors(SourceFileNodeWrapper.prototype, proto);
      return "sourceFile";
    }
    return false;
  };

  const wrapNode = (raw, isHeritageType, isHeritageExpression) => {
    const kind = ensureNodeProtos(raw);
    if (kind === false) return undefined;
    if (kind === "sourceFile") {
      return new SourceFileNodeWrapper(raw, ts.SyntaxKind.SourceFile);
    }
    if (isHeritageType) {
      return new HeritageTypeNodeWrapper(
        raw,
        ts.SyntaxKind.ExpressionWithTypeArguments,
      );
    }
    if (isHeritageExpression) {
      return new HeritageExprNodeWrapper(
        raw,
        ts.SyntaxKind.PropertyAccessExpression,
      );
    }
    if (raw.kind === SyntaxKind.TypeParameter) {
      return new TypeParamNodeWrapper(raw, undefined);
    }
    return new NodeWrapper(raw, undefined);
  };

  // ── Fast Plain Checker Object ──────────────────────────────────────────────

  const createChecker = () => {
    const rawChecker = project.checker;
    // A plain object, like the checker it stands in for: String(checker) and
    // checker.hasOwnProperty still work.
    const checker = {};
    checker[RAW] = rawChecker;

    const unwrapFast = value => {
      if (value === null || typeof value !== "object") return value;
      // A lazy handle would hydrate on a RAW read; unwrap knows it.
      if (lazy !== undefined) return ctx.unwrap(value);
      const raw = value[RAW];
      return raw !== undefined ? raw : ctx.unwrap(value);
    };

    const withProfile = (name, fn) => {
      if (profile === undefined) return fn;
      const label = `checker.${name}`;
      return function (...args) {
        return profile.active("adapter")
          ? fn.apply(this, args)
          : profile.charge("adapter", label, () => fn.apply(this, args));
      };
    };

    let errorType;
    const getErrorType = () => {
      if (errorType === undefined) {
        const raw = rawChecker.getAnyType();
        errorType = new TypeWrapper(raw);
        errorType.intrinsicName = "error";
        originals.set(errorType, raw);
      }
      return errorType;
    };

    // Specialized 1-arg object-keyed memo (hits on wrapped key directly in 1 WeakMap.get).
    const fastUnaryObj = (name, fn, canBeUndefined = true) => {
      const wrappedCache = new IdentityMap();
      const rawCache = new IdentityMap();
      const fallback = ctx.invoke(rawChecker, name, fn);
      return withProfile(name, function (arg) {
        if (arguments.length !== 1 || arg === null || typeof arg !== "object")
          return fallback.apply(undefined, arguments);
        const hit = wrappedCache.get(arg);
        if (hit !== undefined) return hit === MISSING ? undefined : hit;
        const raw = unwrapFast(arg);
        let res = rawCache.get(raw);
        if (res === undefined) {
          const computed = ctx.wrap(
            ctx.query(rawChecker, name, fn, [raw], undefined),
          );
          res = canBeUndefined && computed === undefined ? MISSING : computed;
          rawCache.set(raw, res);
        }
        wrappedCache.set(arg, res);
        return res === MISSING ? undefined : res;
      });
    };

    // Specialized 2-arg (object, primitive) memo.
    const fastObjPrim = (name, fn) => {
      const wrappedCache = new IdentityMap();
      const rawCache = new IdentityMap();
      const fallback = ctx.invoke(rawChecker, name, fn);
      return withProfile(name, function (arg0, arg1) {
        if (
          arguments.length !== 2 ||
          arg0 === null ||
          typeof arg0 !== "object" ||
          (arg1 !== null && typeof arg1 === "object")
        )
          return fallback.apply(undefined, arguments);
        let inner = wrappedCache.get(arg0);
        if (inner !== undefined) {
          const hit = inner.get(arg1);
          if (hit !== undefined) return hit === MISSING ? undefined : hit;
        }
        const raw0 = unwrapFast(arg0);
        let rawInner = rawCache.get(raw0);
        if (rawInner === undefined) {
          rawInner = new Map();
          rawCache.set(raw0, rawInner);
        }
        let res = rawInner.get(arg1);
        if (res === undefined) {
          const computed = ctx.wrap(fn.call(rawChecker, raw0, arg1));
          res = computed === undefined ? MISSING : computed;
          rawInner.set(arg1, res);
        }
        if (inner === undefined) {
          inner = new Map();
          wrappedCache.set(arg0, inner);
        }
        inner.set(arg1, res);
        return res === MISSING ? undefined : res;
      });
    };

    // Install every method from RemoteTypeChecker.prototype onto plain checker.
    const proto = Object.getPrototypeOf(rawChecker);
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (key === "constructor") continue;
      const value = rawChecker[key];
      if (typeof value === "function") {
        checker[key] = ctx.invoke(rawChecker, key, value);
      }
    }

    // Install specialized fast paths for hot checker methods.
    const rawGetTypeAtLocation = rawChecker.getTypeAtLocation;
    {
      const wrappedCache = new IdentityMap();
      const rawCache = new IdentityMap();
      checker.getTypeAtLocation = withProfile(
        "getTypeAtLocation",
        function (node) {
          if (node === undefined) return getErrorType();
          if (node !== null && typeof node === "object") {
            const direct = node._type;
            if (direct !== undefined) return direct;
            const rawDirect = node[RAW];
            if (rawDirect !== undefined && node instanceof NodeWrapper) {
              let rawType = rawDirect[TYPE_SLOT];
              if (rawType === undefined) {
                rawType = ctx.query(
                  rawChecker,
                  "getTypeAtLocation",
                  rawGetTypeAtLocation,
                  [rawDirect],
                  undefined,
                );
                rawDirect[TYPE_SLOT] = rawType;
              }
              const res =
                lazy === undefined &&
                rawType !== null &&
                typeof rawType === "object"
                  ? (rawType[WRAPPER] ?? wrapType(rawType))
                  : ctx.wrap(rawType);
              node._type = res;
              return res;
            }
            const hit = wrappedCache.get(node);
            if (hit !== undefined) return hit;
            const raw = unwrapFast(node);
            let res = rawCache.get(raw);
            if (res === undefined) {
              res = ctx.wrap(
                ctx.query(
                  rawChecker,
                  "getTypeAtLocation",
                  rawGetTypeAtLocation,
                  [raw],
                  undefined,
                ),
              );
              rawCache.set(raw, res);
            }
            wrappedCache.set(node, res);
            return res;
          }
          return ctx.wrap(rawGetTypeAtLocation.call(rawChecker, node));
        },
      );
    }

    const rawGetContextualType = rawChecker.getContextualType;
    {
      const wrappedCache = new IdentityMap();
      const rawCache = new IdentityMap();
      const fallback = ctx.invoke(
        rawChecker,
        "getContextualType",
        rawGetContextualType,
      );
      checker.getContextualType = withProfile(
        "getContextualType",
        function (node) {
          if (
            arguments.length !== 1 ||
            node === null ||
            typeof node !== "object"
          )
            return fallback.apply(undefined, arguments);
          const direct = node._ctxType;
          if (direct !== undefined)
            return direct === MISSING ? undefined : direct;
          const rawDirect = node[RAW];
          if (rawDirect !== undefined && node instanceof NodeWrapper) {
            let rawType = rawDirect[CTX_TYPE_SLOT];
            if (rawType === undefined) {
              const computed = ctx.query(
                rawChecker,
                "getContextualType",
                rawGetContextualType,
                [rawDirect],
                undefined,
              );
              rawType = computed === undefined ? MISSING : computed;
              rawDirect[CTX_TYPE_SLOT] = rawType;
            }
            const res =
              rawType === MISSING
                ? MISSING
                : lazy === undefined &&
                    rawType !== null &&
                    typeof rawType === "object"
                  ? (rawType[WRAPPER] ?? wrapType(rawType))
                  : ctx.wrap(rawType);
            node._ctxType = res;
            return res === MISSING ? undefined : res;
          }
          const hit = wrappedCache.get(node);
          if (hit !== undefined) return hit === MISSING ? undefined : hit;
          const raw = unwrapFast(node);
          let res = rawCache.get(raw);
          if (res === undefined) {
            const computed = ctx.wrap(
              ctx.query(
                rawChecker,
                "getContextualType",
                rawGetContextualType,
                [raw],
                undefined,
              ),
            );
            res = computed === undefined ? MISSING : computed;
            rawCache.set(raw, res);
          }
          wrappedCache.set(node, res);
          return res === MISSING ? undefined : res;
        },
      );
    }

    const rawGetSymbolAtLocation = rawChecker.getSymbolAtLocation;
    {
      const wrappedCache = new IdentityMap();
      const rawCache = new IdentityMap();
      checker.getSymbolAtLocation = withProfile(
        "getSymbolAtLocation",
        function (node) {
          if (node === null || typeof node !== "object") return undefined;
          const direct = node._sym;
          if (direct !== undefined) {
            const val = direct === MISSING ? undefined : direct;
            if (native?.plans !== undefined)
              native.plans.observe(val, "getSymbolAtLocation", node[RAW]?.kind);
            return val;
          }
          const hit = wrappedCache.get(node);
          if (hit !== undefined) {
            const val = hit === MISSING ? undefined : hit;
            if (native?.plans !== undefined)
              native.plans.observe(
                val,
                "getSymbolAtLocation",
                unwrapFast(node)?.kind,
              );
            return val;
          }
          const raw = unwrapFast(node);
          const kind = raw?.kind;
          if (
            kind === SyntaxKind.ImportKeyword ||
            kind === SyntaxKind.NewKeyword
          ) {
            if (node instanceof NodeWrapper) node._sym = MISSING;
            else wrappedCache.set(node, MISSING);
            return undefined;
          }
          let res = rawCache.get(raw);
          if (res === undefined) {
            const computed = ctx.wrap(
              ctx.query(
                rawChecker,
                "getSymbolAtLocation",
                rawGetSymbolAtLocation,
                [raw],
                undefined,
              ),
            );
            res = computed === undefined ? MISSING : computed;
            rawCache.set(raw, res);
          }
          if (node instanceof NodeWrapper) node._sym = res;
          else wrappedCache.set(node, res);
          const val = res === MISSING ? undefined : res;
          if (native?.plans !== undefined)
            native.plans.observe(val, "getSymbolAtLocation", kind);
          return val;
        },
      );
    }

    const rawGetTypeFromTypeNode = rawChecker.getTypeFromTypeNode;
    {
      const inner = fastUnaryObj(
        "getTypeFromTypeNode",
        rawGetTypeFromTypeNode,
        false,
      );
      checker.getTypeFromTypeNode = node => {
        if (node?.pos < 0 && intrinsicTypeNodes.has(node.kind))
          return ctx.wrap(rawChecker.getAnyType());
        return inner(node);
      };
    }

    const rawGetTypeArguments = rawChecker.getTypeArguments;
    {
      const inner = fastUnaryObj(
        "getTypeArguments",
        rawGetTypeArguments,
        false,
      );
      checker.getTypeArguments = type =>
        unwrapFast(type).isTypeReference() ? inner(type) : [];
    }

    const rawGetShorthand = rawChecker.getShorthandAssignmentValueSymbol;
    {
      const fallback = ctx.invoke(
        rawChecker,
        "getShorthandAssignmentValueSymbol",
        rawGetShorthand,
      );
      checker.getShorthandAssignmentValueSymbol = node =>
        node == null ? undefined : fallback(node);
    }

    // Remaining fast unary cached queries
    for (const name of [
      "getResolvedSignature",
      "getBaseConstraintOfType",
      "getTypeOfSymbol",
      "getDeclaredTypeOfSymbol",
      "getAliasedSymbol",
      "getImmediateAliasedSymbol",
      "getApparentType",
      "getNonNullableType",
      "getBaseTypes",
      "getBaseTypeOfLiteralType",
      "getWidenedType",
      "getAwaitedType",
      "getPromisedTypeOfPromise",
      "getReturnTypeOfSignature",
      "getTypePredicateOfSignature",
      "getExportsOfModule",
      "getPropertiesOfType",
      "isArrayType",
      "isArrayLikeType",
      "isTupleType",
    ]) {
      const fn = rawChecker[name];
      if (typeof fn === "function")
        checker[name] = fastUnaryObj(name, fn, true);
    }

    // Fast 2-arg cached queries
    // Key getTypeOfSymbolAtLocation by per-file `node` (directly on NodeWrapper
    // via `_symTypes`, or via node-keyed IdentityMap) rather than immortal `symbol`,
    // so all per-file memos are reclaimed immediately when the file's nodes are GC'd.
    if (typeof rawChecker.getTypeOfSymbolAtLocation === "function") {
      const fn = rawChecker.getTypeOfSymbolAtLocation;
      const wrappedCache = new IdentityMap();
      const rawCache = new IdentityMap();
      const fallback = ctx.invoke(rawChecker, "getTypeOfSymbolAtLocation", fn);
      checker.getTypeOfSymbolAtLocation = withProfile(
        "getTypeOfSymbolAtLocation",
        function (symbol, node) {
          if (
            arguments.length !== 2 ||
            symbol === null ||
            typeof symbol !== "object" ||
            node === null ||
            typeof node !== "object"
          )
            return fallback.apply(undefined, arguments);
          const isWrapper = node instanceof NodeWrapper;
          let inner = isWrapper ? node._symTypes : wrappedCache.get(node);
          if (inner !== undefined) {
            const hit = inner.get(symbol);
            if (hit !== undefined) return hit === MISSING ? undefined : hit;
          }
          const raw0 = unwrapFast(symbol);
          const raw1 = isWrapper ? node[RAW] : unwrapFast(node);
          let rawInner = rawCache.get(raw1);
          if (rawInner === undefined) {
            rawInner = new Map();
            rawCache.set(raw1, rawInner);
          }
          let res = rawInner.get(raw0);
          if (res === undefined) {
            const computed = ctx.wrap(fn.call(rawChecker, raw0, raw1));
            res = computed === undefined ? MISSING : computed;
            rawInner.set(raw0, res);
          }
          if (inner === undefined) {
            inner = new Map();
            if (isWrapper) node._symTypes = inner;
            else wrappedCache.set(node, inner);
          }
          inner.set(symbol, res);
          return res === MISSING ? undefined : res;
        },
      );
    }
    if (typeof rawChecker.getContextualTypeForArgumentAtIndex === "function") {
      const fn = rawChecker.getContextualTypeForArgumentAtIndex;
      const wrappedCache = new IdentityMap();
      const rawCache = new IdentityMap();
      const fallback = ctx.invoke(
        rawChecker,
        "getContextualTypeForArgumentAtIndex",
        fn,
      );
      checker.getContextualTypeForArgumentAtIndex = withProfile(
        "getContextualTypeForArgumentAtIndex",
        function (node, index) {
          if (
            arguments.length !== 2 ||
            node === null ||
            typeof node !== "object" ||
            (index !== null && typeof index === "object")
          )
            return fallback.apply(undefined, arguments);
          const isWrapper = node instanceof NodeWrapper;
          let inner = isWrapper ? node._argCtxTypes : wrappedCache.get(node);
          if (inner !== undefined) {
            const hit = inner.get(index);
            if (hit !== undefined) return hit === MISSING ? undefined : hit;
          }
          const raw0 = isWrapper ? node[RAW] : unwrapFast(node);
          let rawInner = rawCache.get(raw0);
          if (rawInner === undefined) {
            rawInner = new Map();
            rawCache.set(raw0, rawInner);
          }
          let res = rawInner.get(index);
          if (res === undefined) {
            let rawResult;
            if (
              fastClient !== undefined &&
              typeof index === "number" &&
              raw0._sourceFile !== undefined &&
              typeof raw0.index === "number" &&
              raw0.index >= 1
            ) {
              const data = fastClient.fastContextualTypeForArgument(
                fastSnapshotId,
                fastProjectId,
                raw0._sourceFile.path,
                raw0.index,
                index,
              );
              rawResult =
                data == null ? undefined : fastRegistry.getOrCreateType(data);
            } else {
              rawResult = fn.call(rawChecker, raw0, index);
            }
            const computed = ctx.wrap(rawResult);
            res = computed === undefined ? MISSING : computed;
            rawInner.set(index, res);
          }
          if (inner === undefined) {
            inner = new Map();
            if (isWrapper) node._argCtxTypes = inner;
            else wrappedCache.set(node, inner);
          }
          inner.set(index, res);
          return res === MISSING ? undefined : res;
        },
      );
    }
    if (typeof rawChecker.getPropertyOfType === "function") {
      const fn = rawChecker.getPropertyOfType;
      checker.getPropertyOfType = fastObjPrim(
        "getPropertyOfType",
        fastClient !== undefined
          ? function (rawType, name) {
              if (
                typeof name === "string" &&
                typeof rawType.id === "number" &&
                rawType.objectRegistry === fastRegistry
              ) {
                const data = fastClient.fastPropertyOfType(
                  fastSnapshotId,
                  fastProjectId,
                  rawType.id,
                  name,
                );
                return data ? fastRegistry.getOrCreateSymbol(data) : undefined;
              }
              return fn.call(rawChecker, rawType, name);
            }
          : fn,
      );
    }
    if (typeof rawChecker.getTypeOfPropertyOfType === "function") {
      checker.getTypeOfPropertyOfType = fastObjPrim(
        "getTypeOfPropertyOfType",
        rawChecker.getTypeOfPropertyOfType,
      );
    }
    if (typeof rawChecker.getSignaturesOfType === "function") {
      const fn = rawChecker.getSignaturesOfType;
      checker.getSignaturesOfType = fastObjPrim(
        "getSignaturesOfType",
        fastClient !== undefined
          ? function (rawType, kind) {
              if (
                (kind === 0 || kind === 1) &&
                typeof rawType.id === "number" &&
                rawType.objectRegistry === fastRegistry
              ) {
                if (kind === 0) {
                  if (rawType.callSignatures === false) {
                    const data = fastClient.fastSignaturesOfType(
                      fastSnapshotId,
                      fastProjectId,
                      rawType.id,
                      0,
                    );
                    const sigs = new Array(data.length);
                    for (let i = 0; i < data.length; i++)
                      sigs[i] = fastRegistry.getOrCreateSignature(data[i]);
                    rawType.callSignatures = sigs;
                  }
                  return rawType.callSignatures;
                }
                if (rawType.constructSignatures === false) {
                  const data = fastClient.fastSignaturesOfType(
                    fastSnapshotId,
                    fastProjectId,
                    rawType.id,
                    1,
                  );
                  const sigs = new Array(data.length);
                  for (let i = 0; i < data.length; i++)
                    sigs[i] = fastRegistry.getOrCreateSignature(data[i]);
                  rawType.constructSignatures = sigs;
                }
                return rawType.constructSignatures;
              }
              return fn.call(rawChecker, rawType, kind);
            }
          : fn,
      );
    }

    // isTypeAssignableTo preserves literalGroups batching inside ctx.query!
    if (typeof rawChecker.isTypeAssignableTo === "function") {
      const fn = rawChecker.isTypeAssignableTo;
      const wrappedCache = new IdentityMap();
      const rawCache = new IdentityMap();
      const fallback = ctx.invoke(rawChecker, "isTypeAssignableTo", fn);
      checker.isTypeAssignableTo = withProfile(
        "isTypeAssignableTo",
        function (source, target) {
          if (
            arguments.length !== 2 ||
            source === null ||
            typeof source !== "object" ||
            target === null ||
            typeof target !== "object"
          )
            return fallback.apply(undefined, arguments);
          let inner = wrappedCache.get(source);
          if (inner !== undefined) {
            const hit = inner.get(target);
            if (hit !== undefined) return hit;
          }
          const raw0 = unwrapFast(source);
          const raw1 = unwrapFast(target);
          let rawInner = rawCache.get(raw0);
          if (rawInner === undefined) {
            rawInner = new IdentityMap();
            rawCache.set(raw0, rawInner);
          }
          let res = rawInner.get(raw1);
          if (res === undefined) {
            res = ctx.query(
              rawChecker,
              "isTypeAssignableTo",
              fn,
              [raw0, raw1],
              rawInner,
            );
            rawInner.set(raw1, res);
          }
          if (inner === undefined) {
            inner = new IdentityMap();
            wrappedCache.set(source, inner);
          }
          inner.set(target, res);
          return res;
        },
      );
    }

    originals.set(checker, rawChecker);
    cache.set(rawChecker, checker);
    return checker;
  };

  return {
    wrapType,
    wrapSymbol,
    wrapSignature,
    wrapNode,
    wrapMap,
    wrapArray,
    createChecker,
  };
}
