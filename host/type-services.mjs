import { realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { createAccessPlans } from "./access-plans.mjs";
import { profiler } from "./profile.mjs";
import { compatibility } from "./type-services/adapter.mjs";
import { nodeMaps } from "./type-services/node-maps.mjs";
import {
  projectConfig,
  projectForFile,
  projectName,
} from "./type-services/project.mjs";
import { loadSdk } from "./type-services/sdk.mjs";

// Each linted file's syntax tree stays in the SDK's source-file cache until
// its snapshot is released, which for one large project means the whole run.
// Release a finished file early; reaching it again, such as through another
// file's declarations, fetches it anew. Relies on the pinned SDK's cache
// internals, and keeps everything when they are absent.
function releaseSourceFile(api, snapshotId, projectId, path) {
  const cache = api.sourceFileCache;
  if (typeof cache?.releaseRef !== "function") return;
  cache.releaseRef(path, `snapshot:${snapshotId}:${projectId}`);
  cache.snapshotProjectPaths?.get(snapshotId)?.get(projectId)?.delete(path);
}

// With compact known types (see in-process-client.mjs), a type or signature
// this registry already holds arrives as its bare integer id (or legacy {id}),
// and getOrCreateType / getOrCreateSignature returns the held object directly.
// Should one arrive for an id the registry lacks, fetch it in full instead.
function fetchCompactTypes(api, snapshot, project) {
  const registry = project.checker.objectRegistry;
  const getOrCreateType = registry.getOrCreateType;
  if (typeof getOrCreateType === "function") {
    registry.getOrCreateType = function (data) {
      if (typeof data === "number") {
        const existing = this.getType(data);
        if (existing !== undefined) return existing;
        data = api.client.apiRequest("lintrsGetTypeById", {
          snapshot: snapshot.id,
          project: project.id,
          id: data,
        });
      } else if (
        data !== null &&
        typeof data === "object" &&
        data.flags === undefined &&
        this.getType(data.id) === undefined
      ) {
        data = api.client.apiRequest("lintrsGetTypeById", {
          snapshot: snapshot.id,
          project: project.id,
          id: data.id,
        });
      }
      return getOrCreateType.call(this, data);
    };
  }
  const getOrCreateSignature = registry.getOrCreateSignature;
  if (typeof getOrCreateSignature === "function") {
    registry.getOrCreateSignature = function (data) {
      if (typeof data === "number") {
        const existing = this.getSignature(data);
        if (existing !== undefined) return existing;
        data = api.client.apiRequest("lintrsGetSignatureById", {
          snapshot: snapshot.id,
          project: project.id,
          id: data,
        });
      }
      return getOrCreateSignature.call(this, data);
    };
  }
  const getOrCreateSymbol = registry.getOrCreateSymbol;
  if (typeof getOrCreateSymbol === "function") {
    registry.getOrCreateSymbol = function (data) {
      if (typeof data === "number") {
        const existing = this.snapshotRegistry?.getSymbol(data);
        if (existing !== undefined) return existing;
        data = api.client.apiRequest("lintrsGetSymbolByRef", {
          snapshot: snapshot.id,
          project: project.id,
          id: data,
        });
      } else if (Array.isArray(data)) {
        const record = this.sourceFileCache?.findRecord(data[0]);
        const existing = record?.symbols.get(data[1]);
        if (record && existing !== undefined) {
          this.sourceFileCache.retainRecord(record, snapshot.id, project.id);
          return existing;
        }
        data = api.client.apiRequest("lintrsGetSymbolByRef", {
          snapshot: snapshot.id,
          project: project.id,
          file: data[0],
          id: data[1],
        });
      }
      return getOrCreateSymbol.call(this, data);
    };
  }
}

/**
 * The number of `files` in each tsconfig project, keyed by project name, as
 * the files' type services resolve them. Files with untyped configs, or
 * whose project cannot be resolved, are not counted. Work-stealing threads
 * share these counts to release a project once none of its files are left.
 */
const SYNTAX_ONLY_COMPILER_OPTIONS = Object.freeze({
  allowJs: true,
  jsx: 4,
  module: 99,
  noLib: true,
  noResolve: true,
  skipLibCheck: true,
  target: 99,
  types: [],
});

function createSyntaxOnlyNativeProject(file, nativeProjects) {
  const name = `<syntax-only:${file}>`;
  if (nativeProjects !== undefined && nativeProjects.has(name)) {
    return nativeProjects.get(name);
  }
  const project = {
    name,
    transientSyntaxOnly: true,
    fileNames: [file],
    options: SYNTAX_ONLY_COMPILER_OPTIONS,
  };
  nativeProjects?.set(name, project);
  return project;
}

function resolveDisabledNativeProject(file, rawOptions, root, nativeProjects) {
  const disabledProjects =
    rawOptions?.[Symbol.for("lintrs.disabledLintrsProjects")];
  if (Array.isArray(disabledProjects)) {
    try {
      const project = projectForFile(
        file,
        { ...rawOptions, lintrsProjects: disabledProjects },
        root,
        nativeProjects,
      );
      if (project !== undefined) return project;
    } catch {
      // Fall through to syntax-only project when `disableTypeChecked` was
      // applied to a file excluded from the explicit project list.
    }
  }
  if (rawOptions?.[Symbol.for("lintrs.disabledTypeChecking")] === true) {
    return createSyntaxOnlyNativeProject(file, nativeProjects);
  }
  return undefined;
}

export function countProjectFilesWithMap(
  files,
  configs,
  root,
  { nativeRules = false } = {},
) {
  const counts = new Map();
  const fileProjects = new Map();
  const nativeProjects = new Map();
  // A project-service project depends only on the file's directory.
  const byDirectory = new Map();
  for (const file of files) {
    const config = configs.getConfig(file);
    const typed = isTypedConfig(config);
    if (!typed && !(nativeRules && hasFallbackNativeProjects(config))) continue;
    const rawOptions = config?.languageOptions?.parserOptions ?? {};
    const directoryKey =
      typed && (rawOptions.projectService || rawOptions.project === true)
        ? dirname(file)
        : undefined;
    let key =
      directoryKey === undefined ? undefined : byDirectory.get(directoryKey);
    if (key === undefined) {
      try {
        const project = typed
          ? projectForFile(file, rawOptions, root, nativeProjects)
          : resolveDisabledNativeProject(
              file,
              rawOptions,
              root,
              nativeProjects,
            );
        if (project === undefined) continue;
        key = projectName(project);
      } catch {
        continue;
      }
      if (directoryKey !== undefined) byDirectory.set(directoryKey, key);
    }
    counts.set(key, (counts.get(key) ?? 0) + 1);
    fileProjects.set(file, key);
  }
  return { counts, fileProjects };
}

export function countProjectFiles(files, configs, root, options) {
  return countProjectFilesWithMap(files, configs, root, options).counts;
}

export function isTypedConfig(config) {
  const options = config?.languageOptions?.parserOptions;
  return Boolean(
    options?.projectService ||
    options?.project ||
    options?.programs ||
    options?.lintrsProjects,
  );
}

export function hasFallbackNativeProjects(config) {
  const options = config?.languageOptions?.parserOptions;
  return (
    Array.isArray(options?.[Symbol.for("lintrs.disabledLintrsProjects")]) ||
    options?.[Symbol.for("lintrs.disabledTypeChecking")] === true
  );
}

export async function createTypeServices({
  configs,
  files = [],
  root,
  dynamic = false,
  sharedProjects,
  textOverrides,
  // Whether native rules run: only they use a project that
  // `disableTypeChecked` turned off, so without them it is never loaded.
  nativeRules = false,
}) {
  const projects = new Map();
  // Work-stealing threads: each project's count of files left in the whole
  // run (see countProjectFiles), by project name.
  const shared =
    sharedProjects === undefined
      ? undefined
      : {
          slots: new Map(sharedProjects.keys.map((key, index) => [key, index])),
          remaining: new Int32Array(sharedProjects.buffer),
        };
  const nativeProjects = new Map();
  const fallbackProjects = new Map();
  const resolveProject = (file, config = configs.getConfig(file)) => {
    if (projects.has(file)) return projects.get(file);
    const options = config.languageOptions.parserOptions ?? {};
    const project = projectForFile(file, options, root, nativeProjects);
    projects.set(file, project);
    return project;
  };
  const resolveFallbackNativeProject = (
    file,
    config = configs.getConfig(file),
  ) => {
    if (!nativeRules) return undefined;
    if (fallbackProjects.has(file)) return fallbackProjects.get(file);
    const options = config?.languageOptions?.parserOptions;
    const project = resolveDisabledNativeProject(
      file,
      options,
      root,
      nativeProjects,
    );
    fallbackProjects.set(file, project);
    return project;
  };
  let anyFallbackProjects = false;
  if (!dynamic) {
    for (const file of files) {
      const cfg = configs.getConfig(file);
      const primary = resolveProject(file, cfg);
      if (
        primary === undefined &&
        nativeRules &&
        hasFallbackNativeProjects(cfg)
      ) {
        if (resolveFallbackNativeProject(file, cfg) !== undefined)
          anyFallbackProjects = true;
      }
    }
  }
  const untyped = (file, _sourceCode, config) => {
    const options =
      (config ?? configs.getConfig(file)).languageOptions.parserOptions ?? {};
    const unavailableMap = {
      get() {
        throw new Error(
          `Syntax-only TypeScript node maps are unsupported: ${file}`,
        );
      },
      has() {
        throw new Error(
          `Syntax-only TypeScript node maps are unsupported: ${file}`,
        );
      },
    };
    return {
      program: null,
      esTreeNodeToTSNodeMap: unavailableMap,
      tsNodeToESTreeNodeMap: unavailableMap,
      emitDecoratorMetadata: !!options.emitDecoratorMetadata,
      experimentalDecorators: !!options.experimentalDecorators,
      isolatedDeclarations: !!options.isolatedDeclarations,
    };
  };
  untyped.runNative = file => {
    throw new Error(
      `Native rules require ${file} to be included in a tsconfig project`,
    );
  };
  untyped.updateFile = () => {};
  if (!dynamic && ![...projects.values()].some(Boolean) && !anyFallbackProjects)
    return untyped;
  // Load the consumer's TypeScript lazily: native-only and syntax-only runs
  // never touch the JS compatibility adapter or need the 10 MB compiler.
  let targetTypeScriptLoaded = false;
  let targetTypeScript;
  const loadTargetTypeScript = () => {
    if (targetTypeScriptLoaded) return targetTypeScript;
    const consumerRequire = createRequire(join(root, "package.json"));
    let targetTypeScriptPath;
    try {
      targetTypeScriptPath = consumerRequire.resolve("typescript");
    } catch (error) {
      if (error.code !== "MODULE_NOT_FOUND") throw error;
    }
    // A failed load throws here, and again on the next call: no adapter is
    // built without the consumer's TypeScript once loading it has failed.
    if (targetTypeScriptPath !== undefined)
      targetTypeScript = consumerRequire(targetTypeScriptPath);
    targetTypeScriptLoaded = true;
    return targetTypeScript;
  };
  if (process.env.LINTRS_BINARY === undefined)
    throw new Error("The Rust type server binary is missing");
  const sdk = await loadSdk(root);
  const lazyObjects = process.env.LINTRS_LAZY_OBJECTS === "1";
  const contextualBatch = process.env.LINTRS_CONTEXTUAL_BATCH === "1";
  const compactDeclarations = process.env.LINTRS_COMPACT_DECLARATIONS === "1";
  const fusedSymbols = process.env.LINTRS_FUSED_SYMBOLS === "1";
  if (
    (compactDeclarations || fusedSymbols) &&
    (process.env.LINTRS_TYPED_NATIVE !== "1" || lazyObjects)
  )
    throw new Error(
      "Compact declaration and fused symbol access require the eager typed native binding",
    );
  if (
    contextualBatch &&
    (process.env.LINTRS_TYPED_NATIVE !== "1" ||
      process.env.LINTRS_TRUE_BULK !== "1")
  )
    throw new Error("Contextual type batching requires the typed bulk binding");
  const adaptive = process.env.LINTRS_ADAPTIVE_FACTS === "1";
  if (adaptive && !lazyObjects)
    throw new Error("Adaptive node facts require lazy objects");
  const plans = adaptive ? createAccessPlans() : undefined;
  if (lazyObjects && process.env.LINTRS_TYPED_NATIVE !== "1")
    throw new Error("Lazy objects require the typed native binding");
  const profilePath = process.env.LINTRS_TYPE_PROFILE || undefined;
  const projectTimings = [];
  const lazyStats = [];
  const symbolStats = [];
  const api = new sdk.api.API({
    tsserverPath: process.env.LINTRS_BINARY,
    cwd: root,
    collectTiming: profilePath !== undefined,
  });
  const profile = profiler();
  if (profile !== undefined) {
    // Every checker round trip goes through these client methods, for both
    // the in-process binding and the child-process transport. Wrapping the
    // instance bills each call to the rule (or phase) that made it.
    const fastLabels = {
      fastPropertyOfType: "getPropertyOfType",
      fastContextualTypeForArgument: "getContextualTypeForArgument",
      fastSignaturesOfType: "getSignaturesOfType",
      fastRunNativeRules: "lintrsRunNativeRules",
    };
    for (const name of [
      "request",
      "apiRequest",
      "apiRequestBinary",
      "batchRequests",
      "direct",
      "nodeFacts",
      "objectProperty",
      "fastNodeIndices",
      "fastPropertyOfType",
      "fastContextualTypeForArgument",
      "fastSignaturesOfType",
      "fastRunNativeRules",
    ]) {
      const method = api.client[name];
      if (typeof method !== "function") continue;
      const fixedLabel = fastLabels[name];
      api.client[name] = function (first, ...rest) {
        const label =
          fixedLabel ??
          (typeof first === "string" && name !== "nodeFacts" ? first : name);
        return profile.charge("checker", label, () =>
          method.call(this, first, ...rest),
        );
      };
    }
  }
  // In-process sessions publish Rust's compute time into this buffer after
  // each request (see src/in_process.rs), splitting checker calls into Rust
  // work and the JS/Rust crossing. The child-process transport has none.
  const session = api.client.session;
  if (profile !== undefined && typeof session?.profileClock === "function") {
    // [0] compute, [1] requests, [2] whole native callback (older bindings
    // leave it at zero, which only drops the conversion split).
    const clock = new Float64Array(3);
    session.profileClock(clock);
    profile.setComputeClock(
      () => clock[0],
      () => clock[2],
    );
  }
  const profiledMap = map => {
    if (profile === undefined) return map;
    const wrapped = { ...map };
    for (const name of ["get", "has"])
      if (typeof map[name] === "function")
        wrapped[name] = (...args) =>
          profile.charge("nodeMaps", name, () => map[name](...args));
    return wrapped;
  };
  const snapshots = new Map();
  const fileOverlays = new Map();
  const remaining = new Map();
  if (!dynamic) {
    for (const file of files) {
      const project = projects.get(file) ?? fallbackProjects.get(file);
      if (project !== undefined)
        remaining.set(project, (remaining.get(project) ?? 0) + 1);
    }
  }
  const nativeRuns = [];
  const ensureEntry = projectPath => {
    let entry = snapshots.get(projectPath);
    if (entry === undefined && profile !== undefined)
      return profile.phase("Project build", () => createEntry(projectPath));
    if (entry === undefined) entry = createEntry(projectPath);
    return entry;
  };
  const buildEntry = (projectPath, parsed, snapshot, project) => {
    fetchCompactTypes(api, snapshot, project);
    const canFastIndices =
      process.env.LINTRS_TYPED_NATIVE === "1" &&
      typeof api.client.fastNodeIndices === "function" &&
      typeof api.client.session?.fastNodeIndices === "function";
    const batchIndices = canFastIndices ? new Uint32Array(256) : undefined;
    const runFastTypeBatch = (method, op, nodes) => {
      if (!canFastIndices || nodes.length === 0 || nodes.length > 256)
        return undefined;
      const sf = nodes[0]._sourceFile;
      if (sf === undefined) return undefined;
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (n._sourceFile !== sf || typeof n.index !== "number" || n.index < 1)
          return undefined;
        batchIndices[i] = n.index;
      }
      const raw = api.client.fastNodeIndices(
        method,
        op,
        snapshot.id,
        project.id,
        sf.path,
        batchIndices.subarray(0, nodes.length),
      );
      const registry = project.checker.objectRegistry;
      for (let i = 0; i < raw.length; i++) {
        const d = raw[i];
        raw[i] = d == null ? undefined : registry.getOrCreateType(d);
      }
      return raw;
    };
    let adapter;
    const getAdapter = () =>
      (adapter ??= compatibility(
        sdk,
        project,
        (source, targets) =>
          api.client.apiRequest("lintrsIsTypeAssignableToMany", {
            snapshot: snapshot.id,
            project: project.id,
            source: source.id,
            targets: targets.map(target => target.id),
          }),
        lazyObjects
          ? {
              plans,
              property: (kind, handle, property) =>
                api.client.objectProperty(
                  snapshot.id,
                  project.id,
                  kind,
                  handle,
                  property,
                ),
              nodes: (nodes, mask, fields) => {
                const file = nodes[0].getSourceFile();
                if (!nodes.every(node => node.getSourceFile() === file))
                  throw new Error(
                    "Native node facts require one source file per batch",
                  );
                const indices = Uint32Array.from(nodes, node => {
                  const index = Number(node.id.slice(0, node.id.indexOf(".")));
                  if (!Number.isSafeInteger(index) || index < 1)
                    throw new Error("Invalid remote node index");
                  return index;
                });
                return api.client.nodeFacts(
                  snapshot.id,
                  project.id,
                  file.fileName,
                  indices,
                  mask,
                  fields,
                );
              },
            }
          : undefined,
        contextualBatch
          ? nodes => {
              const fast = runFastTypeBatch(
                "lintrsGetContextualTypes",
                1,
                nodes,
              );
              if (fast !== undefined) return fast;
              return api.client
                .apiRequest("lintrsGetContextualTypes", {
                  snapshot: snapshot.id,
                  project: project.id,
                  locations: nodes.map(node => node.id),
                })
                .map(data =>
                  data == null
                    ? undefined
                    : project.checker.objectRegistry.getOrCreateType(data),
                );
            }
          : undefined,
        compactDeclarations || fusedSymbols
          ? {
              compact: compactDeclarations,
              locations: nodes =>
                api.client.apiRequest("lintrsGetSymbolFacts", {
                  snapshot: snapshot.id,
                  project: project.id,
                  locations: nodes.map(node => node.id),
                  resolveAliases: fusedSymbols,
                  includeDeclarations: compactDeclarations,
                }),
              alias: symbol =>
                api.client.apiRequest("lintrsGetAliasedSymbolFacts", {
                  snapshot: snapshot.id,
                  project: project.id,
                  symbol: symbol.reference,
                  includeDeclarations: compactDeclarations,
                }),
            }
          : undefined,
        loadTargetTypeScript(),
        typeof projectPath === "string" ? undefined : parsed.options,
        canFastIndices
          ? nodes => runFastTypeBatch("getTypeAtLocations", 0, nodes)
          : undefined,
      ));
    return {
      parsed,
      project,
      snapshot,
      // SDK paths of linted files whose syntax tree was materialized.
      paths: new Map(),
      // Lazily created on first JS type-service access so native-only runs
      // skip adapter setup and loading TypeScript.
      get adapter() {
        return getAdapter();
      },
      hasAdapter: () => adapter !== undefined,
    };
  };
  const createEntry = projectPath => {
    const start = performance.now();
    const parsed = projectConfig(projectPath, api);
    const snapshot = api.createSnapshot({
      createPrograms: [
        {
          rootFiles: parsed.fileNames,
          compilerOptions: {
            ...parsed.options,
            // TypeScript programs use filenames; tsrs recognizes library aliases.
            lib: parsed.options.lib?.map(name =>
              name.replace(/^lib\.(.+)\.d\.ts$/u, "$1"),
            ),
            disableSourceOfProjectReferenceRedirect: true,
          },
          options: { projectReferences: parsed.projectReferences },
        },
      ],
    });
    projectTimings.push({
      path: projectName(projectPath),
      durationMs: performance.now() - start,
    });
    let overridden;
    let project;
    try {
      const program = snapshot.operation.createdPrograms[0];
      project =
        program === undefined ? undefined : snapshot.getProject(program.id);
      if (project === undefined)
        throw new Error(`tsrs did not open ${projectName(projectPath)}`);
      overridden = withOverrides(projectPath, snapshot, project);
    } catch (error) {
      // Not stored anywhere yet: a warm thread would keep it forever.
      snapshot.dispose();
      throw error;
    }
    const entry =
      overridden === undefined
        ? buildEntry(projectPath, parsed, snapshot, project)
        : buildEntry(
            projectPath,
            parsed,
            overridden.snapshot,
            overridden.project,
          );
    // The snapshot built from disk, which the overridden one was built on.
    if (overridden !== undefined) entry.base = snapshot;
    snapshots.set(projectPath, entry);
    return entry;
  };
  // Files the caller holds in memory (`textOverrides`) replace their disk
  // text in every program that has them: one update layered on the snapshot
  // built from disk (shared by every thread), so each file sees the others'
  // in-memory text. Undefined when no override is in the project.
  const withOverrides = (projectPath, snapshot, project) => {
    if (textOverrides === undefined || textOverrides.size === 0) return;
    const names = new Set(project.program.getSourceFileNames());
    const files = {};
    let any = false;
    for (const [file, text] of textOverrides)
      if (names.has(file)) {
        files[file] = text;
        any = true;
      }
    if (!any) return;
    const updated = snapshot.update({
      ensurePrograms: [project.id],
      fileSystem: { kind: "layer", files },
    });
    const updatedProject = updated.getProject(project.id);
    if (updatedProject === undefined) {
      // The caller disposes `snapshot`.
      updated.dispose();
      throw new Error(
        `tsrs did not apply in-memory text to ${projectName(projectPath)}`,
      );
    }
    return { snapshot: updated, project: updatedProject };
  };
  const disposeOverlay = file => {
    const overlay = fileOverlays.get(file);
    if (overlay === undefined) return;
    fileOverlays.delete(file);
    const path = overlay.paths.get(file);
    if (path !== undefined) {
      overlay.paths.delete(file);
      if (overlay.hasAdapter()) overlay.adapter.releaseFile(file, path);
      releaseSourceFile(api, overlay.snapshot.id, overlay.project.id, path);
    }
    overlay.snapshot.dispose();
  };
  const disposeProject = (project, releaseShared = false) => {
    const entry = snapshots.get(project);
    if (entry === undefined) return;
    const stats = entry.hasAdapter() ? entry.adapter.lazyStats() : undefined;
    if (stats !== undefined)
      lazyStats.push({ path: projectName(project), ...stats });
    const symbols = entry.hasAdapter()
      ? entry.adapter.symbolStats()
      : undefined;
    if (symbols !== undefined)
      symbolStats.push({ path: projectName(project), ...symbols });
    const sharedSnapshotId = (entry.base ?? entry.snapshot)?.id;
    const dispose = () => {
      entry.snapshot?.dispose();
      entry.base?.dispose();
      if (releaseShared && sharedSnapshotId !== undefined)
        api.client.session?.releaseSharedSnapshot?.(sharedSnapshotId);
    };
    if (profile === undefined) dispose();
    else profile.phase("Project release", dispose);
    snapshots.delete(project);
  };
  const services = (file, sourceCode, config) => {
    const projectPath = dynamic
      ? resolveProject(file, config)
      : projects.get(file);
    if (projectPath === undefined) return untyped(file, sourceCode, config);
    const entry = fileOverlays.get(file) ?? ensureEntry(projectPath);
    entry.files ??= new Set(entry.project.program.getSourceFileNames());
    if (!entry.files.has(file))
      throw new Error(`File is outside its tsrs project: ${file}`);
    let built;
    const getMaps = () => {
      if (built !== undefined) return built;
      const rawFile = entry.project.program.getSourceFile(file);
      if (rawFile === undefined)
        throw new Error(`File is outside its tsrs project: ${file}`);
      if (rawFile.text.replace(/^\uFEFF/u, "") !== sourceCode.text)
        throw new Error(
          `Rust type snapshot differs from linted source: ${file}`,
        );
      built = nodeMaps(sourceCode, rawFile, entry.adapter, sdk);
      entry.paths.set(file, rawFile.path);
      return built;
    };
    const lazyMap = key => ({
      get: node => getMaps()[key].get(node),
      has: node => getMaps()[key].has(node),
    });
    const maps = {
      esTreeNodeToTSNodeMap: profiledMap(lazyMap("esTreeNodeToTSNodeMap")),
      tsNodeToESTreeNodeMap: profiledMap(lazyMap("tsNodeToESTreeNodeMap")),
    };
    return {
      ...maps,
      get program() {
        return entry.adapter.program;
      },
      emitDecoratorMetadata:
        !!entry.project.parsedCommandLine.options.emitDecoratorMetadata,
      experimentalDecorators:
        !!entry.project.parsedCommandLine.options.experimentalDecorators,
      isolatedDeclarations:
        !!entry.project.parsedCommandLine.options.isolatedDeclarations,
      getTypeAtLocation: node =>
        entry.adapter.checker.getTypeAtLocation(
          maps.esTreeNodeToTSNodeMap.get(node),
        ),
      getSymbolAtLocation: node =>
        entry.adapter.checker.getSymbolAtLocation(
          maps.esTreeNodeToTSNodeMap.get(node),
        ),
      getContextualType: node =>
        entry.adapter.checker.getContextualType(
          maps.esTreeNodeToTSNodeMap.get(node),
        ),
      getResolvedSignature: node =>
        entry.adapter.checker.getResolvedSignature(
          maps.esTreeNodeToTSNodeMap.get(node),
        ),
      getTypeFromTypeNode: node =>
        entry.adapter.checker.getTypeFromTypeNode(
          maps.esTreeNodeToTSNodeMap.get(node),
        ),
      getTypeOfSymbolAtLocation: (symbol, node) =>
        entry.adapter.checker.getTypeOfSymbolAtLocation(
          symbol,
          maps.esTreeNodeToTSNodeMap.get(node),
        ),
    };
  };
  if (plans !== undefined) {
    services.withRule = plans.withRule;
    services.enterRule = plans.enterRule;
    services.exitRule = plans.exitRule;
  }
  services.updateFile = (file, text, config) => {
    const projectPath =
      (dynamic ? resolveProject(file, config) : projects.get(file)) ??
      resolveFallbackNativeProject(file, config);
    if (projectPath === undefined) return;
    const baseEntry = ensureEntry(projectPath);
    disposeOverlay(file);
    const overlaySnapshot = baseEntry.snapshot.update({
      ensurePrograms: [baseEntry.project.id],
      fileSystem: {
        kind: "layer",
        files: { [file]: text },
      },
    });
    if (overlaySnapshot === baseEntry.snapshot) return;
    const overlayProject = overlaySnapshot.getProject(baseEntry.project.id);
    if (overlayProject === undefined) {
      overlaySnapshot.dispose();
      throw new Error(
        `tsrs did not update ${projectName(projectPath)} for ${file}`,
      );
    }
    fileOverlays.set(
      file,
      buildEntry(
        projectPath,
        baseEntry.parsed,
        overlaySnapshot,
        overlayProject,
      ),
    );
  };
  services.finish = (file, config) => {
    plans?.finishFile();
    disposeOverlay(file);
    let project;
    if (dynamic) {
      try {
        project = projects.has(file)
          ? projects.get(file)
          : resolveProject(file, config);
      } catch {
        project = undefined;
      }
      if (project === undefined) {
        try {
          project = fallbackProjects.has(file)
            ? fallbackProjects.get(file)
            : resolveFallbackNativeProject(file, config);
        } catch {
          project = undefined;
        }
      }
      projects.delete(file);
      fallbackProjects.delete(file);
    } else {
      project = projects.get(file) ?? fallbackProjects.get(file);
    }
    if (project === undefined) return;
    const finished = snapshots.get(project);
    const path = finished?.paths.get(file);
    if (path !== undefined) {
      finished.paths.delete(file);
      if (finished.hasAdapter()) finished.adapter.releaseFile(file, path);
      releaseSourceFile(api, finished.snapshot.id, finished.project.id, path);
    }
    if (dynamic) {
      if (shared === undefined) {
        if (project.transientSyntaxOnly === true) disposeProject(project, true);
        return;
      }
      // This file is done: release every project this thread holds that no
      // thread has files left in. A file whose project the counts do not
      // know leaves its project open until close().
      const slot = shared.slots.get(projectName(project));
      if (slot !== undefined) Atomics.sub(shared.remaining, slot, 1);
      else if (project.transientSyntaxOnly === true)
        disposeProject(project, true);
      for (const open of [...snapshots.keys()]) {
        const openSlot = shared.slots.get(projectName(open));
        if (
          openSlot !== undefined &&
          Atomics.load(shared.remaining, openSlot) <= 0
        )
          disposeProject(open, true);
      }
      return;
    }
    const count = remaining.get(project) - 1;
    remaining.set(project, count);
    if (count === 0) disposeProject(project);
  };
  const nativeRuleSetByRef = new WeakMap();
  const nativeRuleSetByKey = new Map();
  const resolveNativeRuleSetId = (libraries, rules) => {
    let id = nativeRuleSetByRef.get(rules);
    if (id !== undefined) return id;
    const key = JSON.stringify([libraries, rules]);
    id = nativeRuleSetByKey.get(key);
    if (id === undefined) {
      id = api.client.registerNativeRuleSet(libraries, rules);
      nativeRuleSetByKey.set(key, id);
    }
    nativeRuleSetByRef.set(rules, id);
    return id;
  };
  services.runNative = (
    file,
    { libraries, rules, jsSkipped, config, typedRules = [] },
  ) => {
    const projectPath =
      (dynamic ? resolveProject(file, config) : projects.get(file)) ??
      resolveFallbackNativeProject(file, config);
    if (projectPath === undefined)
      throw new Error(
        `Native rules require ${file} to be included in a tsconfig project`,
      );
    // The single-file fallback resolves no imports and has no lib, so a rule
    // that reads types would silently miss problems there.
    if (projectPath.transientSyntaxOnly === true && typedRules.length > 0)
      throw new Error(
        `Native rule ${typedRules[0]} needs type information, but type checking is turned off for ${file}. Turn the rule off there, or set \`docs: { requiresTypeChecking: false }\` in its meta if it reads no types`,
      );
    if (api.client.nativeMethods?.has("lintrsRunNativeRules") !== true)
      throw new Error(
        "Native rules require the in-process binding " +
          "(LINTRS_IN_PROCESS_BINDING) built with the typed-native feature",
      );
    const entry = fileOverlays.get(file) ?? ensureEntry(projectPath);
    if (process.env.LINTRS_NATIVE_DEBUG === "1")
      console.error("runNative", {
        projectPath: projectName(projectPath),
        file,
        names: entry.project.program.getSourceFileNames?.(),
      });
    const start = profilePath !== undefined ? performance.now() : 0;
    const diagnostics = api.client.hasFastNativeRules
      ? (api.client.fastRunNativeRules(
          entry.snapshot.id,
          entry.project.id,
          file,
          resolveNativeRuleSetId(libraries, rules),
        ) ?? [])
      : api.client.apiRequest("lintrsRunNativeRules", {
          snapshot: entry.snapshot.id,
          project: entry.project.id,
          file,
          libraries,
          rules,
        });
    if (profilePath !== undefined)
      nativeRuns.push({
        file,
        rules: rules.length,
        jsSkipped: jsSkipped === true,
        durationMs: performance.now() - start,
      });
    return diagnostics;
  };
  // typescript-eslint fails to parse a project-service file that its tsconfig
  // does not include; ESLint reports that per file and lints the rest.
  services.projectServiceError = (file, config) => {
    const resolvedConfig = config ?? configs.getConfig(file);
    const options = resolvedConfig.languageOptions.parserOptions ?? {};
    const projectPath = dynamic
      ? resolveProject(file, resolvedConfig)
      : projects.get(file);
    if (!options.projectService || typeof projectPath !== "string") return;
    if (options.projectService.allowDefaultProject !== undefined) return;
    const entry = ensureEntry(projectPath);
    entry.files ??= new Set(entry.project.program.getSourceFileNames());
    if (entry.files.has(file)) return;
    return `Parsing error: ${file} was not found by the project service. Consider either including it in the tsconfig.json or including it in allowDefaultProject.`;
  };
  services.close = () => {
    for (const file of [...fileOverlays.keys()]) disposeOverlay(file);
    for (const project of [...snapshots.keys()]) {
      const openSlot = shared?.slots.get(projectName(project));
      disposeProject(
        project,
        openSlot !== undefined && Atomics.load(shared.remaining, openSlot) <= 0,
      );
    }
    if (
      profile !== undefined &&
      typeof session?.nativeRuleTiming === "function"
    )
      profile.addNative(JSON.parse(session.nativeRuleTiming()));
    try {
      if (profilePath !== undefined)
        writeFileSync(
          profilePath,
          JSON.stringify(
            {
              projects: projectTimings,
              api: api.getTimingInfo(),
              // The in-process binding's own totals, including the split of
              // typed calls into argument decoding and result encoding, which
              // the SDK's combined timing does not carry.
              ...(typeof session?.timing === "function"
                ? { binding: JSON.parse(session.timing()).totals }
                : {}),
              ...(api.client.nativeStats === undefined
                ? {}
                : { native: api.client.nativeStats }),
              ...(lazyObjects ? { lazy: lazyStats } : {}),
              ...(compactDeclarations || fusedSymbols
                ? { symbolFacts: symbolStats }
                : {}),
              ...(plans === undefined ? {} : { accessPlans: plans.stats }),
              ...(nativeRuns.length === 0 ? {} : { nativeRules: nativeRuns }),
            },
            null,
            2,
          ),
        );
    } finally {
      api.close();
      projects.clear();
      remaining.clear();
      nativeProjects.clear();
      nativeRuleSetByKey.clear();
    }
  };
  return services;
}
