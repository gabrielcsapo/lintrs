import { profiler } from "../profile.mjs";
import { createGetHandler } from "./proxy-get.mjs";
import { RAW } from "./wrappers.mjs";

const SF_PATH = Symbol("lintrs.sfPath");
const SF_FILENAME = Symbol("lintrs.sfFileName");
const PATCHED_SF_PROTOS = new WeakSet();

function patchRemoteSourceFileProto(sf) {
  const proto = Object.getPrototypeOf(sf);
  if (proto === null || PATCHED_SF_PROTOS.has(proto)) return;
  PATCHED_SF_PROTOS.add(proto);
  const pathDesc = Object.getOwnPropertyDescriptor(proto, "path");
  if (pathDesc?.get && pathDesc.configurable) {
    const origPath = pathDesc.get;
    Object.defineProperty(proto, "path", {
      configurable: true,
      enumerable: pathDesc.enumerable,
      get() {
        let p = this[SF_PATH];
        if (p === undefined) {
          p = origPath.call(this);
          this[SF_PATH] = p;
        }
        return p;
      },
    });
  }
  const fileNameDesc = Object.getOwnPropertyDescriptor(proto, "fileName");
  if (fileNameDesc?.get && fileNameDesc.configurable) {
    const origFileName = fileNameDesc.get;
    Object.defineProperty(proto, "fileName", {
      configurable: true,
      enumerable: fileNameDesc.enumerable,
      get() {
        let f = this[SF_FILENAME];
        if (f === undefined) {
          f = origFileName.call(this);
          this[SF_FILENAME] = f;
        }
        return f;
      },
    });
  }
}

// `wrap` is the identity-preserving front door to the tsc-compatible wrappers:
// prototype wrappers handle hot SDK objects (Type, Symbol, Signature,
// RemoteNode, Array, Map) without V8 Proxy overhead, falling back to Proxy
// only for rare/dynamic objects (Program, synthetic tokens, large NodeLists).
export function createWrap(ctx) {
  const {
    sdk,
    project,
    lazy,
    symbolFacts,
    cache,
    originals,
    nodeProxies,
    compactOriginals,
    declarationHeaders,
    sourceFileResolvers,
    sourceFile,
    handleId,
    compactDeclaration,
    wrappers,
    WRAPPER,
  } = ctx;
  const handlerFor = createGetHandler(ctx);
  const profile = profiler();
  const SyntaxKind = sdk.ast.SyntaxKind;
  const SourceFileKind = SyntaxKind.SourceFile;
  const TypeReferenceKind = SyntaxKind.TypeReference;
  const QualifiedNameKind = SyntaxKind.QualifiedName;
  const HeritageClauseKind = SyntaxKind.HeritageClause;
  const SymbolClass = sdk.api.Symbol;
  const SignatureClass = sdk.api.Signature;
  const NodeHandleClass = sdk.api.NodeHandle;
  const compact = symbolFacts?.compact === true;
  // Whether a raw node keeps its wrapper in its WRAPPER slot. Not with lazy
  // objects, nor with compact declarations: there a node has two wrappers
  // (its compact declaration and the full node the declaration falls back
  // to), which identity tracks through nodeProxies and the cache instead.
  const nodeSlots = lazy === undefined && !compact;

  // TIMING: wrapping SDK objects into compatible wrappers is adapter work.
  // Recursive calls inside run under the outer charge.
  if (profile !== undefined)
    return (...args) =>
      profile.active("adapter")
        ? wrap(...args)
        : profile.charge("adapter", "wrap", () => wrap(...args));
  return wrap;

  function heritageExpression(node) {
    let parent = node.parent;
    while (parent?.kind === QualifiedNameKind) parent = parent.parent;
    return (
      parent?.kind === TypeReferenceKind &&
      parent.parent?.kind === HeritageClauseKind
    );
  }

  function wrap(
    value,
    legacy = false,
    resolvedCompact = false,
    sourceFileBody = false,
  ) {
    if (value === null || typeof value !== "object") return value;
    // Proxies that resolve unknown keys (lazy handles, source files, compact
    // declarations) are recognized by identity first: reading RAW from one
    // would hydrate it.
    if (lazy !== undefined && !legacy && lazy.originals.has(value))
      return value;
    if (sourceFileResolvers.has(value)) return value;
    if (compact && compactOriginals.has(value)) return value;
    if (value[RAW] !== undefined) return value;
    if (lazy === undefined && !sourceFileBody && !resolvedCompact) {
      const fast = value[WRAPPER];
      if (fast !== undefined) return fast;
    }
    if (originals.has(value)) return value;

    // Fast paths for Type, Symbol, Signature, Array, Map (never Nodes).
    if (typeof value.isUnionType === "function") {
      if (lazy !== undefined && !legacy) {
        if (lazy.originals.has(value)) return value;
        return lazy.type({ id: value.id, flags: value.flags }, value);
      }
      return wrappers.wrapType(value);
    }
    if (value instanceof SymbolClass) {
      if (lazy !== undefined && !legacy) {
        if (lazy.originals.has(value)) return value;
        return lazy.symbol(
          { reference: value.reference, flags: value.flags },
          value,
        );
      }
      return wrappers.wrapSymbol(value);
    }
    if (value instanceof SignatureClass) {
      return wrappers.wrapSignature(value);
    }
    if (value instanceof NodeHandleClass)
      return compact && declarationHeaders.has(handleId(value))
        ? compactDeclaration(value)
        : wrap(value.resolve());

    if (Array.isArray(value)) {
      const wrapped = wrappers.wrapArray(value);
      if (wrapped !== undefined) return wrapped;
    } else if (value instanceof Map) {
      return wrappers.wrapMap(value);
    }

    if (
      !sourceFileBody &&
      value.kind === SourceFileKind &&
      typeof value.fileName === "string"
    )
      return sourceFile(value.fileName, value);
    if (!compact) {
      const cached = cache.get(value);
      if (cached !== undefined) return cached;
    }

    const isNode =
      typeof value.kind === "number" && typeof value.pos === "number";
    // Node identity by (file path, index); see NodeProxies. The id string is
    // only built when needed (no path/index, or compact declarations).
    const tracked = isNode && value.pos >= 0 && !resolvedCompact;
    let path;
    let index;
    if (tracked) {
      const sf = value.sourceFile;
      if (sf !== undefined) {
        path = sf[SF_PATH];
        if (path === undefined) {
          patchRemoteSourceFileProto(sf);
          path = sf.path;
          sf[SF_PATH] = path;
        }
      }
      index = value.index;
    }
    const id = () => value.id;
    if (tracked) {
      const existing = nodeProxies.get(path, index, id);
      if (existing !== undefined) {
        if (nodeSlots && !sourceFileBody) value[WRAPPER] = existing;
        return existing;
      }
      if (compact) {
        const full = id();
        if (declarationHeaders.has(full)) {
          const decl = compactDeclaration(new NodeHandleClass(full, project));
          return decl;
        }
      }
    }
    const cached = cache.get(value);
    if (cached !== undefined) return cached;

    if (isNode) {
      const rawKind = value.kind;
      const isHeritageType =
        rawKind === TypeReferenceKind &&
        value.parent?.kind === HeritageClauseKind;
      const isHeritageExpression =
        rawKind === QualifiedNameKind && heritageExpression(value);
      const wrapped = wrappers.wrapNode(
        value,
        isHeritageType,
        isHeritageExpression,
      );
      if (wrapped !== undefined) {
        if (nodeSlots && !sourceFileBody) {
          value[WRAPPER] = wrapped;
        } else {
          cache.set(value, wrapped);
          originals.set(wrapped, value);
        }
        if (tracked) nodeProxies.set(path, index, id, wrapped);
        return wrapped;
      }
      const proxy = new Proxy(
        value,
        handlerFor({
          isNode: true,
          isType: false,
          isSymbol: false,
          isSignature: false,
          isHeritageType,
          isHeritageExpression,
        }),
      );
      if (nodeSlots && !sourceFileBody) value[WRAPPER] = proxy;
      cache.set(value, proxy);
      originals.set(proxy, value);
      if (tracked) nodeProxies.set(path, index, id, proxy);
      return proxy;
    }

    const proxy = new Proxy(
      value,
      handlerFor({
        isNode: false,
        isType: false,
        isSymbol: false,
        isSignature: false,
        isHeritageType: false,
        isHeritageExpression: false,
      }),
    );
    cache.set(value, proxy);
    originals.set(proxy, value);
    return proxy;
  }
}
