import { createRequire } from "node:module";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const source = new URL(import.meta.url).searchParams.get("sdk");
if (source === null)
  throw new Error("The in-process client requires the pinned SDK path");
const { combineTimingInfo, disabledTimingInfo, TimingCollector } = await import(
  pathToFileURL(join(source, "api/timing.js")).href
);
const bindingPath = process.env.LINTRS_IN_PROCESS_BINDING;
if (bindingPath === undefined || !isAbsolute(bindingPath))
  throw new Error("LINTRS_IN_PROCESS_BINDING must name an absolute .node file");
const binding = createRequire(import.meta.url)(bindingPath);
if (typeof binding.createSession !== "function")
  throw new Error("The native binding does not export createSession");

// This preserves the pinned SDK's client contract while replacing its child-process transport.
export class Client {
  constructor(options) {
    if (options.fs !== undefined || "pipe" in options)
      throw new Error(
        "The in-process bridge supports native filesystem sessions only",
      );
    if (
      options.useCaseSensitiveFileNames !== undefined ||
      options.runExternalCode
    )
      throw new Error(
        "Case-sensitivity overrides and external content mappers are unsupported by the in-process bridge",
      );
    this.session =
      process.env.LINTRS_SHARED_SESSION === undefined
        ? binding.createSession(resolve(options.cwd ?? process.cwd()))
        : binding.attachSession(process.env.LINTRS_SHARED_SESSION);
    // Repeated types arrive as {id} only: this client's registry receives
    // every type response, unless lazy objects build their own. An attached
    // worker session qualifies on a checker lane of its own, whose Rust
    // registry records only what this client was sent; without lanes
    // (LINTRS_CHECKER_LANES=0) it keeps full responses.
    // LINTRS_COMPACT_TYPES=0 sends every type in full, for comparisons.
    // A compact answer the registry no longer holds (a released file's
    // symbols) is fetched again with lintrsGetTypeById, lintrsGetSymbolByRef
    // or lintrsGetSignatureById, which only the typed native binding answers.
    if (
      process.env.LINTRS_TYPED_NATIVE === "1" &&
      (process.env.LINTRS_SHARED_SESSION === undefined ||
        process.env.LINTRS_CHECKER_LANES !== "0") &&
      process.env.LINTRS_LAZY_OBJECTS !== "1" &&
      process.env.LINTRS_COMPACT_TYPES !== "0"
    )
      this.session.setCompactKnownTypes?.(true);
    this.nativeMethods =
      process.env.LINTRS_TYPED_NATIVE === "1"
        ? new Set(this.session.typedMethods())
        : undefined;
    this.hasFastPaths =
      this.nativeMethods !== undefined &&
      typeof this.session.fastLocations === "function";
    this.hasFastNativeRules =
      this.nativeMethods?.has("lintrsRunNativeRules") === true &&
      typeof this.session.registerNativeRuleSet === "function" &&
      typeof this.session.fastRunNativeRules === "function";
    this.timing = options.collectTiming ? new TimingCollector() : undefined;
    this.nativeStats = options.collectTiming ? {} : undefined;
    this.maxResponseBytesPerPage = options.maxResponseBytesPerPage;
  }

  request(method, params) {
    const payload = JSON.stringify(params) ?? "";
    const start = performance.now();
    const result = this.session.request(method, payload);
    this.timing?.record({
      method,
      roundTripMs: performance.now() - start,
      bytesSent: Buffer.byteLength(payload),
      bytesReceived:
        typeof result === "string" ? Buffer.byteLength(result) : result.length,
    });
    return result;
  }

  dispatchNative(method, params) {
    if (
      this.hasFastPaths &&
      params !== null &&
      typeof params === "object" &&
      typeof params.snapshot === "number" &&
      typeof params.project === "string"
    ) {
      const session = this.session;
      const snapshot = params.snapshot;
      const project = params.project;
      switch (method) {
        case "getTypeAtLocations":
          if (Array.isArray(params.locations))
            return session.fastLocations(
              0,
              snapshot,
              project,
              params.locations,
            );
          break;
        case "lintrsGetContextualTypes":
          if (Array.isArray(params.locations))
            return session.fastLocations(
              1,
              snapshot,
              project,
              params.locations,
            );
          break;
        case "getSymbolsAtLocations":
          if (Array.isArray(params.locations))
            return session.fastLocations(
              2,
              snapshot,
              project,
              params.locations,
            );
          break;
        case "getTypeOfSymbolAtLocation": {
          const sym = params.symbol;
          if (
            sym !== null &&
            typeof sym === "object" &&
            typeof sym.kind === "number" &&
            typeof sym.id === "number" &&
            typeof params.location === "string"
          ) {
            if (
              sym.kind === 1 &&
              typeof sym.snapshot === "number" &&
              typeof sym.project === "string" &&
              sym.file === undefined
            )
              return session.fastTypeOfSymbolAtLocation(
                snapshot,
                project,
                1,
                sym.id,
                sym.snapshot,
                sym.project,
                "",
                "",
                "",
                "",
                0,
                "",
                params.location,
              );
            if (
              sym.kind === 0 &&
              sym.file !== null &&
              typeof sym.file === "object" &&
              sym.snapshot === undefined &&
              sym.project === undefined
            ) {
              const f = sym.file;
              if (
                typeof f.path === "string" &&
                typeof f.fileName === "string" &&
                typeof f.contentHash === "string" &&
                typeof f.parseOptionsKey === "string" &&
                typeof f.scriptKind === "number" &&
                typeof f.nodeId === "string"
              )
                return session.fastTypeOfSymbolAtLocation(
                  snapshot,
                  project,
                  0,
                  sym.id,
                  0,
                  "",
                  f.path,
                  f.fileName,
                  f.contentHash,
                  f.parseOptionsKey,
                  f.scriptKind,
                  f.nodeId,
                  params.location,
                );
            }
          }
          break;
        }
        case "getPropertyOfType":
          if (
            typeof params.type === "number" &&
            typeof params.name === "string"
          )
            return session.fastPropertyOfType(
              snapshot,
              project,
              params.type,
              params.name,
            );
          break;
        case "getPropertiesOfType":
          if (typeof params.type === "number")
            return session.fastType(1, snapshot, project, params.type, 0, "");
          break;
        case "getSignaturesOfType":
          if (
            typeof params.type === "number" &&
            typeof params.kind === "number"
          )
            return session.fastSignaturesOfType(
              snapshot,
              project,
              params.type,
              params.kind,
            );
          break;
        case "getApparentType":
          if (typeof params.objectId === "number")
            return session.fastType(
              3,
              snapshot,
              project,
              params.objectId,
              0,
              "",
            );
          break;
        case "getNonNullableType":
          if (typeof params.objectId === "number")
            return session.fastType(
              4,
              snapshot,
              project,
              params.objectId,
              0,
              "",
            );
          break;
        case "getBaseConstraintOfType":
          if (typeof params.type === "number")
            return session.fastType(5, snapshot, project, params.type, 0, "");
          break;
        case "getAwaitedType":
          if (typeof params.type === "number")
            return session.fastType(6, snapshot, project, params.type, 0, "");
          break;
        case "isTypeAssignableTo":
          if (
            typeof params.source === "number" &&
            typeof params.target === "number"
          )
            return session.fastType(
              7,
              snapshot,
              project,
              params.source,
              params.target,
              "",
            );
          break;
        case "getTypeArguments":
          if (typeof params.type === "number")
            return session.fastType(8, snapshot, project, params.type, 0, "");
          break;
        case "getIndexInfosOfType":
          if (typeof params.type === "number")
            return session.fastType(9, snapshot, project, params.type, 0, "");
          break;
        case "getBaseTypes":
          if (typeof params.type === "number")
            return session.fastType(10, snapshot, project, params.type, 0, "");
          break;
        case "getTypesOfType":
          if (typeof params.objectId === "number")
            return session.fastType(
              11,
              snapshot,
              project,
              params.objectId,
              0,
              "",
            );
          break;
        case "getSymbolOfType":
          if (typeof params.objectId === "number")
            return session.fastType(
              12,
              snapshot,
              project,
              params.objectId,
              0,
              "",
            );
          break;
        case "isArrayType":
          if (typeof params.type === "number")
            return session.fastType(13, snapshot, project, params.type, 0, "");
          break;
        case "getBaseTypeOfLiteralType":
          if (typeof params.type === "number")
            return session.fastType(14, snapshot, project, params.type, 0, "");
          break;
        case "isArrayLikeType":
          if (typeof params.type === "number")
            return session.fastType(15, snapshot, project, params.type, 0, "");
          break;
        case "getWidenedType":
          if (typeof params.type === "number")
            return session.fastType(16, snapshot, project, params.type, 0, "");
          break;
        case "getTypeAtLocation":
          if (typeof params.location === "string")
            return session.fastNode(0, snapshot, project, params.location, 0);
          break;
        case "getSymbolAtLocation":
          if (typeof params.location === "string")
            return session.fastNode(1, snapshot, project, params.location, 0);
          break;
        case "getResolvedSignature":
          if (typeof params.location === "string")
            return session.fastNode(2, snapshot, project, params.location, 0);
          break;
        case "getContextualTypeForArgument":
          if (
            typeof params.location === "string" &&
            typeof params.index === "number"
          )
            return session.fastNode(
              3,
              snapshot,
              project,
              params.location,
              params.index,
            );
          break;
        case "getContextualType":
          if (typeof params.location === "string")
            return session.fastNode(4, snapshot, project, params.location, 0);
          break;
        case "getTypeFromTypeNode":
          if (typeof params.location === "string")
            return session.fastNode(5, snapshot, project, params.location, 0);
          break;
        case "getParametersOfSignature":
          if (typeof params.objectId === "number")
            return session.fastSignature(0, snapshot, project, params.objectId);
          break;
        case "getReturnTypeOfSignature":
          if (typeof params.objectId === "number")
            return session.fastSignature(1, snapshot, project, params.objectId);
          break;
      }
    }
    return this.session.requestValue(method, params);
  }

  apiRequest(method, params) {
    if (this.nativeMethods?.has(method)) {
      if (this.timing === undefined && this.nativeStats === undefined)
        return this.dispatchNative(method, params);
      return this.direct(method, () => this.dispatchNative(method, params));
    }
    const result = this.request(method, params);
    if (typeof result !== "string")
      throw new Error(`Unexpected binary response for ${method}`);
    return result.length > 0 ? JSON.parse(result) : undefined;
  }

  direct(method, action) {
    const start = performance.now();
    const result = action();
    if (this.nativeStats !== undefined)
      this.nativeStats[method] = (this.nativeStats[method] ?? 0) + 1;
    this.timing?.record({
      method,
      roundTripMs: performance.now() - start,
      bytesSent: 0,
      bytesReceived: 0,
    });
    return result;
  }

  nodeFacts(snapshot, project, file, indices, mask, fields = []) {
    if (fields.length > 0)
      return this.direct("lintrsNodeFactsPlanned", () =>
        this.session.nodeFactsPlanned(
          snapshot,
          project,
          file,
          indices,
          mask,
          fields,
        ),
      );
    return this.direct("lintrsNodeFacts", () =>
      this.session.nodeFacts(snapshot, project, file, indices, mask),
    );
  }

  objectProperty(snapshot, project, kind, handle, property) {
    return this.direct(`lintrsProperty:${kind}:${property}`, () =>
      this.session.objectProperty(snapshot, project, kind, handle, property),
    );
  }

  fastNodeIndices(method, op, snapshot, project, filePath, indices) {
    if (this.timing === undefined && this.nativeStats === undefined)
      return this.session.fastNodeIndices(
        op,
        snapshot,
        project,
        filePath,
        indices,
      );
    return this.direct(method, () =>
      this.session.fastNodeIndices(op, snapshot, project, filePath, indices),
    );
  }

  fastPropertyOfType(snapshot, project, typeId, name) {
    if (this.timing === undefined && this.nativeStats === undefined)
      return this.session.fastPropertyOfType(snapshot, project, typeId, name);
    return this.direct("getPropertyOfType", () =>
      this.session.fastPropertyOfType(snapshot, project, typeId, name),
    );
  }

  fastContextualTypeForArgument(snapshot, project, filePath, nodeIndex, index) {
    if (this.timing === undefined && this.nativeStats === undefined)
      return this.session.fastContextualTypeForArgument(
        snapshot,
        project,
        filePath,
        nodeIndex,
        index,
      );
    return this.direct("getContextualTypeForArgument", () =>
      this.session.fastContextualTypeForArgument(
        snapshot,
        project,
        filePath,
        nodeIndex,
        index,
      ),
    );
  }

  fastSignaturesOfType(snapshot, project, typeId, kind) {
    if (this.timing === undefined && this.nativeStats === undefined)
      return this.session.fastSignaturesOfType(snapshot, project, typeId, kind);
    return this.direct("getSignaturesOfType", () =>
      this.session.fastSignaturesOfType(snapshot, project, typeId, kind),
    );
  }

  registerNativeRuleSet(libraries, rules) {
    return this.session.registerNativeRuleSet(libraries, rules);
  }

  fastRunNativeRules(snapshot, project, file, ruleSetId) {
    if (this.timing === undefined && this.nativeStats === undefined)
      return this.session.fastRunNativeRules(
        snapshot,
        project,
        file,
        ruleSetId,
      );
    return this.direct("lintrsRunNativeRules", () =>
      this.session.fastRunNativeRules(snapshot, project, file, ruleSetId),
    );
  }

  apiRequestBinary(method, params) {
    const result = this.request(method, params);
    if (!Buffer.isBuffer(result))
      throw new Error(`Unexpected JSON response for ${method}`);
    return result.length > 0 ? result : undefined;
  }

  batchRequests(requests) {
    const params = { requests };
    if (this.maxResponseBytesPerPage !== undefined)
      params.maxResponseBytesPerPage = this.maxResponseBytesPerPage;
    const first = this.apiRequest("batchRequests", params);
    let responses = first.responses;
    let continuationToken = first.continuationToken;
    while (continuationToken) {
      const pageParams = { requests: [], continuationToken };
      if (this.maxResponseBytesPerPage !== undefined)
        pageParams.maxResponseBytesPerPage = this.maxResponseBytesPerPage;
      const page = this.apiRequest("batchRequests", pageParams);
      responses = responses.concat(page.responses);
      continuationToken = page.continuationToken;
    }
    return { responses };
  }

  registerCallback() {
    throw new Error(
      "JavaScript callbacks are unsupported by the in-process bridge",
    );
  }

  echo() {
    throw new Error("Transport echo is unavailable for in-process sessions");
  }

  echoBinary() {
    throw new Error("Transport echo is unavailable for in-process sessions");
  }

  getTimingInfo() {
    if (this.timing === undefined) return disabledTimingInfo();
    return combineTimingInfo(
      this.timing.getInfo(),
      JSON.parse(this.session.timing()),
    );
  }

  resetTimingInfo() {
    this.timing?.reset();
    this.session.resetTiming();
  }

  getTimingCollector() {
    return this.timing;
  }

  close() {
    this.session.close();
  }
}
