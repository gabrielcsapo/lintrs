import { profiler } from "../profile.mjs";
import { IdentityMap } from "./state.mjs";
import { MISSING } from "./wrappers.mjs";

// Checker-query routing: memoization, per-kind batching, native node-fact
// batches, the assignability bulk extension, and fused symbol reads.
// One level of the checker query memo. Object arguments, mostly nodes, are
// held weakly, so answers for a released file's nodes go with them.
class MemoLevel {
  objects = new IdentityMap();
  primitives = new Map();

  #of(key) {
    return key !== null &&
      (typeof key === "object" || typeof key === "function")
      ? this.objects
      : this.primitives;
  }

  has(key) {
    return this.#of(key).has(key);
  }

  get(key) {
    return this.#of(key).get(key);
  }

  set(key, value) {
    this.#of(key).set(key, value);
    return this;
  }
}

export function createQueries(ctx) {
  const {
    sdk,
    project,
    lazy,
    native,
    contextualTypes,
    symbolFacts,
    methods,
    aliasedSymbols,
    symbolStats,
    seedDeclarations,
    readSymbols,
    unwrap,
  } = ctx;
  const cachedQueries = new Set([
    "getTypeAtLocation",
    "getSymbolAtLocation",
    "getTypeFromTypeNode",
    "getContextualType",
    // no-misused-promises asks for the same (call, index) once per signature
    // parameter it visits; 44% of these requests were exact repeats.
    "getContextualTypeForArgumentAtIndex",
    "getResolvedSignature",
    "getBaseConstraintOfType",
    "getTypeOfSymbolAtLocation",
    "getTypeOfSymbol",
    "getDeclaredTypeOfSymbol",
    "getTypeArguments",
    "typeToString",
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
    "getSignaturesOfType",
    "getTypePredicateOfSignature",
    "getExportsOfModule",
    "getPropertiesOfType",
    "getPropertyOfType",
    "getTypeOfPropertyOfType",
    "isTypeAssignableTo",
    "isArrayType",
    "isArrayLikeType",
    "isTupleType",
  ]);
  const literalGroups = new IdentityMap();
  const indexedUnions = new WeakSet();
  const indexUnion = (type, members) => {
    if (lazy !== undefined) {
      type = unwrap(ctx.wrap(type));
      members = members?.map(member => unwrap(ctx.wrap(member)));
    }
    if (!type.isUnionType() || indexedUnions.has(type)) return;
    indexedUnions.add(type);
    if (
      members === undefined ||
      members.length < 16 ||
      !members.every(
        member => (member.flags & sdk.api.TypeFlags.StringLiteral) !== 0,
      )
    )
      return;
    for (let start = 0; start < members.length; start += 64) {
      const group = members.slice(start, start + 64);
      for (const member of group)
        if (!literalGroups.has(member)) literalGroups.set(member, group);
    }
  };
  let batches = new Map();
  let indexBatches = new Map();
  let nodesByKind = new Map();
  // Adaptive prefetch: for these queries, the first questions about a node
  // kind in a file are answered one at a time; only once a file shows it is
  // asked about that kind a lot does the rest of the kind get fetched in
  // bulk. On recommendedTypeChecked, unbound-method asks for under one symbol
  // per file, and prefetching every identifier for it doubled its time.
  // getTypeAtLocation stays on full prefetch by default: stock typed rules ask
  // about types densely, and adaptive prefetch measured slower at every
  // threshold (2, 4, 16). LINTRS_ADAPTIVE_TYPE_QUERIES=1 opts in for sparse
  // workloads, such as the JavaScript rules left after moving the expensive
  // ones to Rust.
  const adaptiveQueries = new Set([
    "getSymbolAtLocation",
    ...(process.env.LINTRS_ADAPTIVE_TYPE_QUERIES === "1"
      ? ["getTypeAtLocation"]
      : []),
  ]);
  const ADAPTIVE_THRESHOLD = 16;
  const singleIndexBuf = new Uint32Array(1);
  const batchIndexBuf = new Uint32Array(256);
  const checker = project.checker;
  const canApiBatch =
    typeof checker?.client?.apiRequest === "function" &&
    checker?.objectRegistry !== undefined &&
    checker?.project !== undefined;
  const canFastIndices =
    process.env.LINTRS_TYPED_NATIVE === "1" &&
    checker?.objectRegistry !== undefined &&
    checker?.project !== undefined &&
    typeof checker?.client?.fastNodeIndices === "function" &&
    typeof checker?.client?.session?.fastNodeIndices === "function";
  const runSingle = (owner, key, fn, args, node) => {
    if (symbolFacts !== undefined && key === "getSymbolAtLocation")
      return readSymbols([node])[0];
    if (
      canFastIndices &&
      node != null &&
      node._sourceFile !== undefined &&
      typeof node.index === "number" &&
      node.index >= 1
    ) {
      singleIndexBuf[0] = node.index;
      if (key === "getSymbolAtLocation") {
        const data = owner.client.fastNodeIndices(
          "getSymbolAtLocation",
          2,
          owner.snapshotId,
          owner.project.id,
          node._sourceFile.path,
          singleIndexBuf,
        );
        return data[0]
          ? owner.objectRegistry.getOrCreateSymbol(data[0])
          : undefined;
      }
      if (key === "getTypeAtLocation") {
        const data = owner.client.fastNodeIndices(
          "getTypeAtLocation",
          0,
          owner.snapshotId,
          owner.project.id,
          node._sourceFile.path,
          singleIndexBuf,
        );
        return owner.objectRegistry.getOrCreateType(data[0]);
      }
      if (key === "getContextualType") {
        const data = owner.client.fastNodeIndices(
          "getContextualType",
          1,
          owner.snapshotId,
          owner.project.id,
          node._sourceFile.path,
          singleIndexBuf,
        );
        return data[0] == null
          ? undefined
          : owner.objectRegistry.getOrCreateType(data[0]);
      }
    }
    return fn.apply(owner, args);
  };
  let asked = new Map();
  const prepareFile = nodes => {
    nodesByKind = nodes;
    batches = new Map();
    indexBatches = new Map();
    asked = new Map();
  };
  const batchedQueries = new Set([
    "getTypeAtLocation",
    "getSymbolAtLocation",
    ...(contextualTypes === undefined ? [] : ["getContextualType"]),
  ]);
  const nativeQueries = {
    getTypeAtLocation: { mask: 1, column: "types", convert: lazy?.type },
    getSymbolAtLocation: { mask: 2, column: "symbols", convert: lazy?.symbol },
    getContextualType: {
      mask: 4,
      column: "contextualTypes",
      convert: lazy?.type,
    },
  };
  const prefetchNative = process.env.LINTRS_LAZY_PREFETCH === "1";
  const query = (owner, key, fn, args, memo) => {
    if (
      symbolFacts !== undefined &&
      owner === project.checker &&
      key === "getAliasedSymbol" &&
      args.length === 1
    ) {
      const symbol = args[0];
      if (!aliasedSymbols.has(symbol)) {
        const response = symbolFacts.alias(symbol);
        seedDeclarations(response.declarations);
        aliasedSymbols.set(
          symbol,
          project.checker.objectRegistry.getOrCreateSymbol(response.symbol),
        );
      } else symbolStats.aliasHits++;
      return aliasedSymbols.get(symbol);
    }
    const operation = nativeQueries[key];
    if (
      native !== undefined &&
      owner === project.checker &&
      operation !== undefined &&
      args.length === 1 &&
      !Array.isArray(args[0])
    ) {
      const node = args[0];
      let results = batches.get(key);
      if (results === undefined) {
        results = new IdentityMap();
        batches.set(key, results);
      }
      if (!results.has(node)) {
        const candidates = nodesByKind.get(node?.kind);
        const nodes =
          prefetchNative && candidates?.has(node) ? [...candidates] : [node];
        for (let start = 0; start < nodes.length; start += 256) {
          const group = nodes.slice(start, start + 256);
          const fields =
            key === "getSymbolAtLocation"
              ? (native.plans?.fields(key, node.kind) ?? [])
              : [];
          const values = native.nodes(group, operation.mask, fields)[
            operation.column
          ];
          if (fields.length > 0) {
            native.plans.stats.fusedQueries++;
            native.plans.stats.fusedFields += fields.length * group.length;
          }
          if (!Array.isArray(values) || values.length !== group.length)
            throw new Error("Invalid native node-fact response");
          for (const [index, candidate] of group.entries())
            results.set(
              candidate,
              values[index] == null
                ? undefined
                : operation.convert(values[index], undefined, fields),
            );
        }
      }
      return results.get(node);
    }
    if (
      owner === project.checker &&
      key === "isTypeAssignableTo" &&
      args.length === 2 &&
      (args[0]?.flags & sdk.api.TypeFlags.StringLiteral) !== 0 &&
      (args[1]?.flags & sdk.api.TypeFlags.StringLiteral) !== 0
    ) {
      const group = literalGroups.get(args[1]);
      if (group !== undefined) {
        const missing = group.filter(target => !memo.has(target));
        if (missing.length > 0) {
          const values = ctx.compareTargets(args[0], missing);
          if (
            !Array.isArray(values) ||
            values.length !== missing.length ||
            !values.every(value => typeof value === "boolean")
          )
            throw new Error("Invalid Rust assignability batch response");
          for (const [index, target] of missing.entries())
            memo.set(target, values[index]);
        }
        return memo.get(args[1]);
      }
    }
    if (
      owner !== project.checker ||
      !batchedQueries.has(key) ||
      args.length !== 1
    )
      return fn.apply(owner, args);
    const node = args[0];
    const candidates = nodesByKind.get(node?.kind);
    if (candidates === undefined || !candidates.has(node))
      return runSingle(owner, key, fn, args, node);
    const isSymbolQuery = key === "getSymbolAtLocation";
    if (candidates._indices !== undefined && canApiBatch) {
      const rawFile = candidates._rawFile;
      let indexResults = indexBatches.get(key);
      if (indexResults === undefined) {
        indexResults = new Array(rawFile.nodes.length);
        indexBatches.set(key, indexResults);
      }
      const nodeIndex = node.index;
      const hit = indexResults[nodeIndex];
      if (hit !== undefined) return hit === MISSING ? undefined : hit;
      const parentKind = isSymbolQuery
        ? candidates.parentKindOfIndex(nodeIndex)
        : undefined;
      if (adaptiveQueries.has(key)) {
        let byKind = asked.get(key);
        if (byKind === undefined) {
          byKind = new Map();
          asked.set(key, byKind);
        }
        const scopeKey = isSymbolQuery
          ? parentKind < 65536
            ? node.kind * 65536 + parentKind
            : `${node.kind}:${parentKind}`
          : node.kind;
        const count = (byKind.get(scopeKey) ?? 0) + 1;
        byKind.set(scopeKey, count);
        if (count <= ADAPTIVE_THRESHOLD) {
          const value = runSingle(owner, key, fn, args, node);
          indexResults[nodeIndex] = value === undefined ? MISSING : value;
          return value;
        }
      }
      const indices = isSymbolQuery
        ? candidates.indicesForParentKind(parentKind)
        : candidates._indices;
      const pending = [];
      for (let i = 0; i < indices.length; i++) {
        const idx = indices[i];
        if (indexResults[idx] === undefined) pending.push(idx);
      }
      const rawNodes = rawFile.nodes;
      const suffix = canFastIndices
        ? undefined
        : `.${candidates._kind}.${rawFile.path}`;
      const fastBuf = canFastIndices ? batchIndexBuf : undefined;
      for (let start = 0; start < pending.length; start += 256) {
        const end = Math.min(start + 256, pending.length);
        const len = end - start;
        let values;
        if (key === "getContextualType") {
          if (canFastIndices) {
            for (let i = 0; i < len; i++) fastBuf[i] = pending[start + i];
            const data = owner.client.fastNodeIndices(
              "lintrsGetContextualTypes",
              1,
              owner.snapshotId,
              owner.project.id,
              rawFile.path,
              fastBuf.subarray(0, len),
            );
            if (!Array.isArray(data) || data.length !== len)
              throw new Error("Invalid batched checker response");
            const registry = owner.objectRegistry;
            for (let i = 0; i < len; i++)
              data[i] =
                data[i] == null ? undefined : registry.getOrCreateType(data[i]);
            values = data;
          } else {
            const stubs = new Array(len);
            for (let i = 0; i < len; i++)
              stubs[i] = { id: `${pending[start + i]}${suffix}` };
            values = contextualTypes(stubs);
          }
        } else if (symbolFacts !== undefined && key === "getSymbolAtLocation") {
          const symSuffix = suffix ?? `.${candidates._kind}.${rawFile.path}`;
          const stubs = new Array(len);
          for (let i = 0; i < len; i++)
            stubs[i] = { id: `${pending[start + i]}${symSuffix}` };
          values = readSymbols(stubs);
        } else if (key === "getTypeAtLocation") {
          let data;
          if (canFastIndices) {
            for (let i = 0; i < len; i++) fastBuf[i] = pending[start + i];
            data = owner.client.fastNodeIndices(
              "getTypeAtLocations",
              0,
              owner.snapshotId,
              owner.project.id,
              rawFile.path,
              fastBuf.subarray(0, len),
            );
          } else {
            const locations = new Array(len);
            for (let i = 0; i < len; i++)
              locations[i] = `${pending[start + i]}${suffix}`;
            data = owner.client.apiRequest("getTypeAtLocations", {
              snapshot: owner.snapshotId,
              project: owner.project.id,
              locations,
            });
          }
          if (!Array.isArray(data) || data.length !== len)
            throw new Error("Invalid batched checker response");
          const registry = owner.objectRegistry;
          for (let i = 0; i < len; i++)
            data[i] =
              data[i] == null ? undefined : registry.getOrCreateType(data[i]);
          values = data;
        } else {
          let data;
          if (canFastIndices) {
            for (let i = 0; i < len; i++) fastBuf[i] = pending[start + i];
            data = owner.client.fastNodeIndices(
              "getSymbolsAtLocations",
              2,
              owner.snapshotId,
              owner.project.id,
              rawFile.path,
              fastBuf.subarray(0, len),
            );
          } else {
            const locations = new Array(len);
            for (let i = 0; i < len; i++)
              locations[i] = `${pending[start + i]}${suffix}`;
            data = owner.client.apiRequest("getSymbolsAtLocations", {
              snapshot: owner.snapshotId,
              project: owner.project.id,
              locations,
            });
          }
          if (!Array.isArray(data) || data.length !== len)
            throw new Error("Invalid batched checker response");
          const registry = owner.objectRegistry;
          for (let i = 0; i < len; i++)
            data[i] = data[i] ? registry.getOrCreateSymbol(data[i]) : undefined;
          values = data;
        }
        if (!Array.isArray(values) || values.length !== len)
          throw new Error("Invalid batched checker response");
        for (let i = 0; i < len; i++) {
          const idx = pending[start + i];
          const value = values[i];
          const stored = value === undefined ? MISSING : value;
          indexResults[idx] = stored;
          const existing = rawNodes[idx];
          if (existing !== undefined) {
            if (key === "getTypeAtLocation") existing[ctx.TYPE_SLOT] = value;
            else if (key === "getContextualType")
              existing[ctx.CTX_TYPE_SLOT] = stored;
          }
        }
      }
      const result = indexResults[nodeIndex];
      return result === MISSING ? undefined : result;
    }
    let results = batches.get(key);
    if (results === undefined) {
      results = new IdentityMap();
      batches.set(key, results);
    }
    const parentKind = isSymbolQuery ? (node.parent?.kind ?? 0) : undefined;
    if (!results.has(node) && adaptiveQueries.has(key)) {
      let byKind = asked.get(key);
      if (byKind === undefined) {
        byKind = new Map();
        asked.set(key, byKind);
      }
      const scopeKey = isSymbolQuery
        ? parentKind < 65536
          ? node.kind * 65536 + parentKind
          : `${node.kind}:${parentKind}`
        : node.kind;
      const count = (byKind.get(scopeKey) ?? 0) + 1;
      byKind.set(scopeKey, count);
      if (count <= ADAPTIVE_THRESHOLD) {
        const value = runSingle(owner, key, fn, args, node);
        results.set(node, value);
        return value;
      }
    }
    if (!results.has(node)) {
      // Nodes already answered keep their answers (and identities).
      const nodes = [...candidates].filter(
        candidate =>
          !results.has(candidate) &&
          (!isSymbolQuery || (candidate.parent?.kind ?? 0) === parentKind),
      );
      for (let start = 0; start < nodes.length; start += 256) {
        const group = nodes.slice(start, start + 256);
        const values =
          key === "getContextualType"
            ? contextualTypes(group)
            : key === "getTypeAtLocation" && ctx.typesAtNodes !== undefined
              ? (ctx.typesAtNodes(group) ?? fn.call(owner, group))
              : symbolFacts !== undefined && key === "getSymbolAtLocation"
                ? readSymbols(group)
                : fn.call(owner, group);
        if (!Array.isArray(values) || values.length !== group.length)
          throw new Error("Invalid batched checker response");
        for (let index = 0; index < group.length; index++) {
          const candidate = group[index];
          const value = values[index];
          results.set(candidate, value);
          if (key === "getTypeAtLocation") candidate[ctx.TYPE_SLOT] = value;
          else if (key === "getContextualType")
            candidate[ctx.CTX_TYPE_SLOT] =
              value === undefined ? MISSING : value;
        }
      }
    }
    return results.get(node);
  };
  const profile = profiler();
  // A rule callback the adapter calls (a checker method taking a function)
  // is the rule's own code again, not adapter work.
  const resume = profile === undefined ? fn => fn() : profile.resume;
  const ownerKind = owner =>
    owner === project.checker
      ? "checker"
      : owner === project.program
        ? "program"
        : typeof owner.isUnionType === "function"
          ? "type"
          : owner instanceof sdk.api.Symbol
            ? "symbol"
            : owner instanceof sdk.api.Signature
              ? "signature"
              : typeof owner.kind === "number" && typeof owner.pos === "number"
                ? "node"
                : "object";
  // A rule callback the adapter calls back into is the rule's own code; its
  // arguments are wrapped and its result unwrapped.
  const callback = argument =>
    function (...items) {
      for (let index = 0; index < items.length; index++)
        items[index] = ctx.wrap(items[index]);
      return unwrap(resume(() => argument(...items)));
    };
  // One call of a wrapped method: unwrap the arguments, answer from the memo
  // or the SDK, and wrap the result.
  const callMethod = (owner, key, fn, memo, args) => {
    const rawArgs = new Array(args.length);
    for (let index = 0; index < args.length; index++) {
      const argument = args[index];
      rawArgs[index] =
        typeof argument === "function" ? callback(argument) : unwrap(argument);
    }
    let entry;
    if (memo !== undefined) {
      entry = memo.get(rawArgs.length);
      if (entry === undefined) {
        entry = new MemoLevel();
        memo.set(rawArgs.length, entry);
      }
      for (let index = 0; index < rawArgs.length - 1; index++) {
        const argument = rawArgs[index];
        if (!entry.has(argument)) entry.set(argument, new MemoLevel());
        entry = entry.get(argument);
      }
    }
    const last = rawArgs.at(-1);
    let result;
    if (entry?.has(last)) result = entry.get(last);
    else {
      result = ctx.wrap(query(owner, key, fn, rawArgs, entry));
      entry?.set(last, result);
    }
    if (owner === project.checker && key === "getSymbolAtLocation")
      native?.plans?.observe(result, key, rawArgs[0]?.kind);
    return result;
  };
  // TIMING: the bound method's own work (unwrapping, memo lookups, building
  // and wrapping results) is adapter work; its checker requests still bill as
  // checker time. Labelled "<owner>.<method>".
  const labels = new Map();
  const label = (owner, key) => {
    const kind = ownerKind(owner);
    let byKey = labels.get(kind);
    if (byKey === undefined) {
      byKey = new Map();
      labels.set(kind, byKey);
    }
    let text = byKey.get(key);
    if (text === undefined) {
      text = `${kind}.${String(key)}`;
      byKey.set(key, text);
    }
    return text;
  };
  const charged = (owner, key, call) =>
    profile.active("adapter")
      ? call()
      : profile.charge("adapter", label(owner, key), call);
  // The checker and the program hand out methods that work detached, as
  // TypeScript's closures do, so each keeps one bound function per method.
  // Every other owner (types, symbols, signatures, nodes) shares one function
  // per method across all its instances, which finds its owner through
  // `this`, as TypeScript's prototype methods do: no allocation per object.
  const shared = new WeakMap();
  const invoke = (owner, key, fn) => {
    const memo =
      (owner === project.checker && cachedQueries.has(key)) ||
      (typeof owner.isUnionType === "function" && key === "getProperty")
        ? true
        : undefined;
    if (
      memo === undefined &&
      owner !== project.checker &&
      owner !== project.program
    ) {
      let byKey = shared.get(fn);
      if (byKey === undefined) {
        byKey = new Map();
        shared.set(fn, byKey);
      }
      let method = byKey.get(key);
      if (method === undefined) {
        method =
          profile === undefined
            ? function (...args) {
                return callMethod(unwrap(this), key, fn, undefined, args);
              }
            : function (...args) {
                const target = unwrap(this);
                return charged(target, key, () =>
                  callMethod(target, key, fn, undefined, args),
                );
              };
        byKey.set(key, method);
      }
      return method;
    }
    let bound = methods.get(owner);
    if (bound === undefined) {
      bound = new Map();
      methods.set(owner, bound);
    }
    let method = bound.get(key);
    if (method === undefined) {
      const levels = memo === undefined ? undefined : new Map();
      method =
        profile === undefined
          ? (...args) => callMethod(owner, key, fn, levels, args)
          : (...args) =>
              charged(owner, key, () =>
                callMethod(owner, key, fn, levels, args),
              );
      bound.set(key, method);
    }
    return method;
  };
  return { indexUnion, prepareFile, query, invoke };
}
