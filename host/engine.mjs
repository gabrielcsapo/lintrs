import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { nativeDiagnosticLocation } from "./native/diagnostic.mjs";
import { nativeFixText } from "./native/fix-text.mjs";
import { loadConfig } from "./config.mjs";
import { createNativeRulePreparer } from "./native/config.mjs";
import { createGraphQLHost } from "./graphql.mjs";
import {
  directivePrefixes,
  skippedDirectiveRules,
} from "./directive-options.mjs";
import {
  applyInlineGlobals,
  hasInlineGlobals,
  inlineConfigs,
  inlineGlobalsForConfig,
} from "./inline-config.mjs";
import { profiler } from "./profile.mjs";
import { tracer } from "./trace.mjs";
import { createTypeServices } from "./type-services.mjs";

const require = createRequire(import.meta.url);
const eslintRequire = createRequire(require.resolve("eslint"));
const standardGlobals = eslintRequire("../conf/globals.js");
const configuredGlobals = new WeakMap();
const { SourceCode } = require("eslint");
const registrations = new Map();
const ruleIdentities = new WeakMap();
let nextRuleIdentity = 0;
let activeRules;

export class HostWorkerRecycleRequired extends Error {}

function globalsForConfig(config) {
  if (configuredGlobals.has(config)) return configuredGlobals.get(config);
  const { ecmaVersion, sourceType, globals } = config.languageOptions;
  const version =
    ecmaVersion >= 6 && ecmaVersion < 2015 ? ecmaVersion + 2009 : ecmaVersion;
  const options = JSON.stringify({
    globals: Object.fromEntries(
      Object.entries({
        ...standardGlobals[`es${version}`],
        ...(sourceType === "commonjs" ? standardGlobals.commonjs : {}),
        ...globals,
        ...inlineGlobalsForConfig(config),
      }).map(([name, value]) => [
        name,
        value === true || value === "writeable" || value === "writable"
          ? "writable"
          : value === "off"
            ? "off"
            : "readonly",
      ]),
    ),
    envs: {},
  });
  configuredGlobals.set(config, options);
  return options;
}

function disableDirectivesFor(sourceCode) {
  let directives;
  return () => {
    if (directives === undefined) {
      const compatible = new SourceCode({
        text: sourceCode.text,
        ast: sourceCode.ast,
        scopeManager: sourceCode.scopeManager,
        visitorKeys: sourceCode.visitorKeys,
      });
      directives = compatible.getDisableDirectives();
    }
    return directives;
  };
}

function registrationFor(rules) {
  return JSON.stringify(
    [...rules].map(([id, rule]) => {
      if (!ruleIdentities.has(rule))
        ruleIdentities.set(rule, nextRuleIdentity++);
      return [id, ruleIdentities.get(rule)];
    }),
  );
}

// Where a rule's adapted context keeps its file's and its own values.
const contextState = Symbol("lintrs context state");

function dispatcherFor(name, meta) {
  return {
    meta,
    create(context) {
      const implementation = activeRules?.[name];
      if (implementation === undefined)
        throw new Error(`No active rule for ${name}`);
      return implementation.create(context);
    },
  };
}

function mergeFixes(fixes, text) {
  if (fixes === null || fixes === undefined || fixes.length === 0)
    return undefined;
  const sorted = [...fixes].sort((a, b) => a.start - b.start || a.end - b.end);
  const start = sorted[0].start;
  let end = start;
  let replacement = "";
  for (const fix of sorted) {
    if (fix.start < end) throw new Error("Rule returned overlapping fixes");
    replacement += text.slice(end, fix.start) + fix.text;
    end = fix.end;
  }
  return { range: [start, end], text: replacement };
}

function collectSuggestionData(descriptor, data) {
  if (descriptor.suggest === undefined || descriptor.suggest === null)
    return descriptor;
  return {
    ...descriptor,
    suggest: descriptor.suggest.map(suggestion => {
      if (typeof suggestion.fix !== "function") return suggestion;
      return {
        ...suggestion,
        fix(fixer) {
          const value = suggestion.fix.call(suggestion, fixer);
          if (!value) return value;
          if (Symbol.iterator in value) {
            const fixes = [...value];
            if (fixes.some(Boolean)) data.push(suggestion.data);
            return fixes;
          }
          data.push(suggestion.data);
          return value;
        },
      };
    }),
  };
}

function positions(text) {
  const starts = [0];
  for (const match of text.matchAll(/\r\n|[\n\r\u2028\u2029]/gu)) {
    starts.push(match.index + match[0].length);
  }
  return offset => {
    let lo = 0;
    let hi = starts.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid;
    }
    return { line: lo + 1, column: offset - starts[lo] + 1 };
  };
}

// A position lookup for `text`, built on first use: most files report
// nothing and never need one.
function lazyPositions(text) {
  let lookup;
  return offset => (lookup ??= positions(text))(offset);
}

// Finalizing a file (src/host.rs) reads its comments only for directives,
// inline configuration and `exported`, which all contain one of these words or
// a configured directive prefix, and uses its text as `source` only when it
// has problems. A file with neither is sent without its text.
const directiveWords = /eslint|global|exported/u;
function finalizeText(text, messages, prefixes) {
  return messages.length > 0 ||
    directiveWords.test(text) ||
    prefixes.some(prefix => text.includes(prefix))
    ? text
    : "";
}

function deprecatedRules(config, rules) {
  return Object.entries(config.rules ?? {}).flatMap(([ruleId, setting]) => {
    const meta = rules.get(ruleId)?.meta;
    if (setting[0] === 0 || !meta?.deprecated) return [];
    if (typeof meta.deprecated !== "object")
      return [{ ruleId, replacedBy: meta.replacedBy ?? [] }];
    return [
      {
        ruleId,
        replacedBy: (meta.deprecated.replacedBy ?? []).map(replacement => {
          const plugin = replacement.plugin?.name;
          const prefix =
            plugin === undefined
              ? ""
              : `${plugin.replace(/(^|\/)eslint-plugin-?/u, "$1")}/`;
          return `${prefix}${replacement.rule?.name ?? ""}`;
        }),
        info: meta.deprecated,
      },
    ];
  });
}

// Where oxlint's AST differs from what ESLint's rules and code-path analysis
// expect. Only two places, both checked against oxlint's deserializer
// (dist/lint.js), so most files need no walk, which would also make oxlint
// deserialize every node:
// - `declare module "x";` has no `body` key; the code-path traverser needs
//   absent children to be null. TypeScript only allows these at the top level.
// - typescript-eslint's rules read an enum's `members`, an alias of
//   `body.members` that oxlint does not set. Enums can appear wherever a
//   statement can, so a file that mentions `enum` is walked in full.
function normalizeVisitorFields(sourceCode, text) {
  for (const statement of sourceCode.ast.body)
    if (
      statement.type === "TSModuleDeclaration" &&
      statement.body === undefined
    )
      Object.defineProperty(statement, "body", { value: null });
  if (!/\benum\b/u.test(text)) return;
  const visit = node => {
    if (node.type === "TSEnumDeclaration" && node.members === undefined)
      Object.defineProperty(node, "members", { value: node.body.members });
    // Indexed loops: iterators allocated hundreds of megabytes on a large
    // project.
    const keys = sourceCode.visitorKeys[node.type] ?? [];
    for (let k = 0; k < keys.length; k++) {
      const child = node[keys[k]];
      if (Array.isArray(child)) {
        for (let i = 0; i < child.length; i++)
          if (child[i] != null) visit(child[i]);
      } else if (child != null) visit(child);
    }
  };
  visit(sourceCode.ast);
}

export function discoverFiles(paths, configs) {
  const files = new Set();
  const visit = (path, stat = lstatSync(path)) => {
    if (stat.isSymbolicLink())
      throw new Error(`Symlink discovery is not implemented: ${path}`);
    if (stat.isDirectory()) {
      if (configs.isDirectoryIgnored(path)) return;
      for (const entry of readdirSync(path, { withFileTypes: true })) {
        const child = join(path, entry.name);
        visit(
          child,
          entry.isFile() || entry.isDirectory() || entry.isSymbolicLink()
            ? entry
            : lstatSync(child),
        );
      }
    } else if (/\.(?:[cm]?[jt]sx?|graphql)$/u.test(path)) {
      files.add(path);
    }
  };
  for (const path of paths) visit(resolve(path));
  return [...files].sort();
}

export function selectFiles(paths, configs, { allowEmpty = false } = {}) {
  const files = discoverFiles(paths, configs).filter(
    file => configs.getConfig(file) !== undefined,
  );
  if (!allowEmpty && files.length === 0)
    throw new Error("No configured files selected");
  return files;
}

export async function runHost(options) {
  // oxlint reads its configuration from a file; it lives in a directory of
  // its own for the run and is removed when the run ends, failed or not.
  const directory = mkdtempSync(join(tmpdir(), "lintrs-host-"));
  try {
    return await lint(directory, options);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function lint(
  directory,
  {
    configPath,
    paths,
    quiet = false,
    requireNative = false,
    services,
    loadedConfig,
    inlineOverrides,
  },
) {
  const version = require("oxlint/package.json").version;
  if (version !== "1.96.0") {
    throw new Error(
      `The compatibility adapter supports Oxlint 1.96.0; found ${version}`,
    );
  }
  const profile = profiler();
  const {
    configs: baseConfigs,
    rules,
    knownRules,
    root,
  } = loadedConfig ?? (await loadConfig(configPath));
  let configs = baseConfigs;
  const files =
    profile?.phase("File configuration", () => selectFiles(paths, configs)) ??
    selectFiles(paths, configs);
  const overrides =
    inlineOverrides ??
    profile?.phase("Inline configuration", () =>
      inlineConfigs(files, configs, rules),
    ) ??
    inlineConfigs(files, configs, rules);
  if (overrides.size > 0)
    configs = {
      getConfig: file => overrides.get(file) ?? baseConfigs.getConfig(file),
    };
  if (requireNative) {
    const unsupported = new Set();
    for (const file of files)
      for (const [id, setting] of Object.entries(
        configs.getConfig(file).rules ?? {},
      )) {
        const severity = setting[0] ?? 0;
        if (severity === 0 || (quiet && severity === 1)) continue;
        if (
          file.endsWith(".graphql") ||
          rules.get(id)?.meta?.lintrs?.native !== true
        )
          unsupported.add(id);
      }
    if (unsupported.size > 0)
      throw new Error(
        `--require-native cannot run ${unsupported.size} rule(s):\n${[...unsupported].sort().join("\n")}`,
      );
  }
  const directiveRules = new Set(knownRules);
  const skippedRulesFor = config =>
    skippedDirectiveRules(config, quiet, directiveRules);
  const scriptFiles = files.filter(file => !file.endsWith(".graphql"));
  const graphqlFiles = files.filter(file => file.endsWith(".graphql"));
  const registrationId = registrationFor(rules);
  const configFile = join(directory, "oxlint.json");
  const output = [];
  const failures = [];
  let current;
  // The last linted file's length, for LINTRS_TRACE.
  let lastFileBytes = 0;
  const ruleNames = new Map();
  const registeredIds = new Map();
  const wrappedRules = {};
  const nativeRules = new Map();
  for (const [index, [id, rule]] of [...rules].entries()) {
    if (rule.meta?.lintrs?.native === true) {
      nativeRules.set(id, rule);
      continue;
    }
    const name = `r${index}`;
    ruleNames.set(name, id);
    // ESLint gives each rule a new context for every file. Its constant part
    // lives on a prototype built once per oxlint context (oxlint keeps one per
    // rule for the run); each file's context is a bare object over it, with
    // the file's and the rule's values in one slot the getters read, so a
    // context kept past its file still answers for that file.
    let prototype;
    let prototypeContext;
    wrappedRules[name] = {
      meta: rule.meta,
      create(context) {
        const setting = current.config.rules?.[id];
        const severity = setting?.[0] ?? 0;
        if (severity === 0 || (quiet && severity === 1)) return {};
        if (!current.normalized) {
          // oxlint releases the file's buffer once its rules ran; keep the
          // text it decodes from it rather than reading the file again.
          current.text = context.sourceCode.text;
          normalizeVisitorFields(context.sourceCode, current.text);
          applyInlineGlobals(context.sourceCode, current.config);
          current.normalized = true;
        }
        const sourceCode = (current.sourceCode ??= Object.create(
          context.sourceCode,
          {
            getDisableDirectives: {
              value: disableDirectivesFor(context.sourceCode),
            },
            ...(services === undefined
              ? {}
              : {
                  parserServices: {
                    value: (current.services ??= profile
                      ? profile.phase("Type services setup", () =>
                          services(
                            current.filePath,
                            context.sourceCode,
                            current.config,
                          ),
                        )
                      : services(
                          current.filePath,
                          context.sourceCode,
                          current.config,
                        )),
                  },
                }),
          },
        ));
        if (prototypeContext !== context) {
          prototypeContext = context;
          prototype = Object.create(context, {
            id: { value: id },
            options: {
              get() {
                return this[contextState].options;
              },
            },
            report: {
              get() {
                return this[contextState].report;
              },
            },
            settings: {
              get() {
                return this[contextState].file.settings;
              },
            },
            languageOptions: {
              get() {
                return this[contextState].file.languageOptions;
              },
            },
            parserOptions: {
              get() {
                return this[contextState].file.parserOptions;
              },
            },
            sourceCode: {
              get() {
                return this[contextState].file.sourceCode;
              },
            },
            getSourceCode: {
              get() {
                return this[contextState].file.getSourceCode;
              },
            },
            cwd: { value: root },
            getCwd: { value: () => root },
          });
        }
        const file = (current.contextFile ??= {
          settings: current.config.settings ?? {},
          languageOptions: current.config.languageOptions,
          parserOptions: current.config.languageOptions.parserOptions ?? {},
          sourceCode,
          getSourceCode: () => sourceCode,
        });
        const adapted = Object.create(prototype);
        adapted[contextState] = {
          file,
          options: setting.slice(1),
          report: (descriptor, ...args) => {
            const suggestionData = [];
            context.report(
              collectSuggestionData(descriptor, suggestionData),
              ...args,
            );
            current.reports.push({
              id,
              severity,
              nodeType: descriptor.node?.type ?? descriptor.type ?? null,
              loc: descriptor.loc,
              suggestionData,
            });
          },
        };
        // Listeners run inside the access-plan scope (adaptive facts) and/or
        // a profiler rule frame (TIMING); without either, they run as is.
        const withRule = services?.withRule;
        const within =
          profile === undefined
            ? withRule === undefined
              ? undefined
              : fn => withRule(id, fn)
            : withRule === undefined
              ? fn => profile.rule(id, fn)
              : fn => profile.rule(id, () => withRule(id, fn));
        if (within === undefined) return rule.create(adapted);
        const listeners = within(() => rule.create(adapted));
        return Object.fromEntries(
          Object.entries(listeners).map(([selector, listener]) => [
            selector,
            function (...args) {
              return within(() => listener.apply(this, args));
            },
          ]),
        );
      },
    };
  }
  const pluginName =
    registrations.get(registrationId)?.name ??
    `lintrs_rules_${registrations.size}`;
  writeFileSync(
    configFile,
    JSON.stringify({
      plugins: [],
      categories: { correctness: "off" },
      jsPlugins: [{ name: pluginName, specifier: import.meta.filename }],
      rules: Object.fromEntries(
        [...ruleNames.keys()].map(name => [`${pluginName}/${name}`, "error"]),
      ),
    }),
  );
  const nativeSpecsFor = createNativeRulePreparer(nativeRules, { quiet });
  const nativeMessagesFor = (filePath, config, position, jsSkipped) => {
    const { specs, libraries } = nativeSpecsFor(config);
    if (specs.length === 0) return [];
    if (services?.runNative === undefined)
      throw new Error(
        `Native rules are enabled for ${filePath} but no type-service ` +
          "session can run them (the in-process binding is required)",
      );
    const runNative = () =>
      services.runNative(filePath, {
        libraries,
        rules: specs.map(({ name, id, library, options }) => ({
          name,
          id,
          library,
          options,
        })),
        jsSkipped,
      });
    const diagnostics = profile
      ? profile.phase("Native rules (Rust)", runNative)
      : runNative();
    return (diagnostics ?? []).map(diagnostic => {
      const spec = specs.find(item => item.id === diagnostic.ruleId);
      const location = nativeDiagnosticLocation(diagnostic, position);
      return {
        ruleId: diagnostic.ruleId,
        severity: spec?.severity ?? 2,
        message: diagnostic.message,
        ...location,
        nodeType: diagnostic.nodeType ?? null,
        ...(diagnostic.messageId === undefined
          ? {}
          : { messageId: diagnostic.messageId }),
        ...(diagnostic.fix === undefined || diagnostic.fix === null
          ? {}
          : {
              fix: {
                range: [diagnostic.fix.pos, diagnostic.fix.end],
                text: nativeFixText(diagnostic.fix),
              },
            }),
        ...((diagnostic.suggestions ?? []).length === 0
          ? {}
          : {
              suggestions: diagnostic.suggestions.map(suggestion => ({
                desc: suggestion.desc,
                ...(suggestion.messageId === undefined
                  ? {}
                  : { messageId: suggestion.messageId }),
                ...(suggestion.data === undefined
                  ? {}
                  : { data: suggestion.data }),
                fix: {
                  range: [suggestion.fix.pos, suggestion.fix.end],
                  text: nativeFixText(suggestion.fix),
                },
              })),
            }),
      };
    });
  };
  const hasEnabledJsRules = config =>
    Object.entries(config.rules ?? {}).some(([ruleId, setting]) => {
      if (nativeRules.has(ruleId)) return false;
      const severity = setting[0] ?? 0;
      return severity > 0 && (!quiet || severity === 2);
    });
  // Files whose enabled rules are all native skip the oxlint runtime
  // entirely; they are linted through the native session after it.
  let jsFiles = scriptFiles.filter(file =>
    hasEnabledJsRules(configs.getConfig(file)),
  );
  let nativeOnlyFiles = scriptFiles.filter(
    file => !hasEnabledJsRules(configs.getConfig(file)),
  );
  // Resolve every native rule library now, building local crates, before
  // oxlint allocates its raw-transfer buffers: a build forks cargo, which
  // Linux refuses (ENOMEM) once the host holds those buffers. Resolution is
  // cached, so the per-file lookups during linting reuse these results.
  if (nativeRules.size > 0)
    for (const file of scriptFiles) nativeSpecsFor(configs.getConfig(file));

  if (
    jsFiles.length > 0 &&
    registrations.size > 0 &&
    !registrations.has(registrationId)
  )
    throw new HostWorkerRecycleRequired(
      "A different rule registry requires a fresh worker",
    );
  services ??= await (profile?.phaseAsync("Type service initialization", () =>
    createTypeServices({ configs, files: scriptFiles, root }),
  ) ?? createTypeServices({ configs, files: scriptFiles, root }));
  // Files the project service cannot find get ESLint's fatal parsing error
  // and no rules, as typescript-eslint's parser fails on them.
  const unparsed = new Set();
  for (const filePath of scriptFiles) {
    const message = services.projectServiceError?.(filePath);
    if (message === undefined) continue;
    unparsed.add(filePath);
    const config = configs.getConfig(filePath);
    output.push({
      filePath,
      text: readFileSync(filePath, "utf8").replace(/^\uFEFF/u, ""),
      messages: [
        {
          ruleId: null,
          severity: 2,
          // No line or column, as in ESLint.
          message,
          nodeType: null,
          fatal: true,
        },
      ],
      usedDeprecatedRules: deprecatedRules(config, rules),
      noInlineConfig: false,
      reportUnusedDisableDirectives: 0,
      reportUnusedInlineConfigs: 0,
      skippedRules: [],
      parseFailed: true,
    });
  }
  if (unparsed.size > 0) {
    jsFiles = jsFiles.filter(file => !unparsed.has(file));
    nativeOnlyFiles = nativeOnlyFiles.filter(file => !unparsed.has(file));
  }
  const oxlintRoot = dirname(require.resolve("oxlint/package.json"));
  const bindings = await import(
    pathToFileURL(join(oxlintRoot, "dist/bindings.js")).href
  );
  const host = await import(
    pathToFileURL(join(oxlintRoot, "dist/lint.js")).href
  );
  const workspaces = await import(
    pathToFileURL(join(oxlintRoot, "dist/workspace.js")).href
  );
  const loadPlugin = async (_url, _name, _alias, workspace) => {
    try {
      let registered = registrations.get(registrationId);
      if (registered === undefined) {
        const dispatchers = Object.fromEntries(
          Object.entries(wrappedRules).map(([name, rule]) => [
            name,
            dispatcherFor(name, rule.meta),
          ]),
        );
        registered = host.o(
          { rules: dispatchers },
          pluginName,
          true,
          workspace,
        );
        registrations.set(registrationId, registered);
      }
      for (const [index, name] of registered.ruleNames.entries())
        registeredIds.set(registered.offset + index, ruleNames.get(name));
      return JSON.stringify({ Success: registered });
    } catch (error) {
      failures.push(error);
      return JSON.stringify({ Failure: String(error) });
    }
  };
  const lintFileBody = (
    filePath,
    bufferId,
    buffer,
    ids,
    options,
    settings,
    _globals,
    // lintrs times rules itself (TIMING); oxlint's own timings stay off.
    _collectTimings,
    workspace,
  ) => {
    if (failures.length > 0)
      return JSON.stringify({
        Failure: { message: "Compatibility host already failed" },
      });
    const config = configs.getConfig(filePath);
    if (config === undefined) return null;
    if (config.processor !== undefined) {
      const message = `Processors are not implemented by the compatibility host: ${filePath}`;
      failures.push(new Error(message));
      return JSON.stringify({ Failure: { message } });
    }
    current = { config, filePath, reports: [] };
    const order = new Map(
      Object.keys(config.rules ?? {}).map((id, index) => [id, index]),
    );
    const ordered = [...ids]
      .map((id, index) => ({
        id,
        options: options[index],
        original: registeredIds.get(id),
      }))
      .filter(rule => {
        const severity = config.rules?.[rule.original]?.[0] ?? 0;
        return severity > 0 && (!quiet || severity === 2);
      })
      .sort((a, b) => order.get(a.original) - order.get(b.original));
    const result = host.n(
      filePath,
      bufferId,
      buffer,
      ordered.map(rule => rule.id),
      ordered.map(rule => rule.options),
      JSON.stringify(config.settings ?? {}),
      globalsForConfig(config),
      false,
      workspace,
    );
    if (result !== null) {
      const response = JSON.parse(result);
      if (response.Failure !== undefined)
        failures.push(new Error(`${filePath}: ${response.Failure.message}`));
      else {
        const { diagnostics } = response.Success;
        if (diagnostics.length !== current.reports.length) {
          throw new Error(`Diagnostic count mismatch for ${filePath}`);
        }
        current.diagnostics = diagnostics;
      }
    }
    // The text oxlint decoded for the file's rules, if any ran.
    const text = (current.text ?? readFileSync(filePath, "utf8")).replace(
      /^\uFEFF/u,
      "",
    );
    lastFileBytes = text.length;
    const position = lazyPositions(text);
    const nativeMessages = nativeMessagesFor(filePath, config, position, false);
    const messages = (current.diagnostics ?? []).map((diagnostic, index) => {
      const report = current.reports[index];
      const start =
        report.loc === undefined
          ? position(diagnostic.start)
          : {
              line: (report.loc.start ?? report.loc).line,
              column: (report.loc.start ?? report.loc).column + 1,
            };
      const end =
        report.loc === undefined
          ? diagnostic.end === diagnostic.start
            ? undefined
            : position(diagnostic.end)
          : report.loc.end === undefined
            ? undefined
            : { line: report.loc.end.line, column: report.loc.end.column + 1 };
      const fix = mergeFixes(diagnostic.fixes, text);
      const suggestions = (diagnostic.suggestions ?? []).map(
        (suggestion, index) => ({
          ...(suggestion.messageId === null
            ? {}
            : { messageId: suggestion.messageId }),
          desc: suggestion.message,
          ...(report.suggestionData[index] === undefined
            ? {}
            : { data: report.suggestionData[index] }),
          fix: mergeFixes(suggestion.fixes, text),
        }),
      );
      return {
        ruleId: report.id,
        severity: report.severity,
        message: diagnostic.message,
        line: start.line,
        column: start.column,
        nodeType: report.nodeType,
        ...(diagnostic.messageId === null
          ? {}
          : { messageId: diagnostic.messageId }),
        ...(end === undefined
          ? {}
          : { endLine: end.line, endColumn: end.column }),
        ...(fix === undefined ? {} : { fix }),
        suggestions,
      };
    });
    messages.push(...nativeMessages);
    messages.sort((a, b) => a.line - b.line || a.column - b.column);
    const prefixes = directivePrefixes(config);
    output.push({
      filePath,
      text: finalizeText(text, messages, prefixes),
      messages,
      usedDeprecatedRules: deprecatedRules(config, rules),
      noInlineConfig: config.linterOptions?.noInlineConfig === true,
      handledInlineGlobals: hasInlineGlobals(config),
      reportUnusedDisableDirectives:
        config.linterOptions?.reportUnusedDisableDirectives ?? 1,
      reportUnusedInlineConfigs:
        config.linterOptions?.reportUnusedInlineConfigs ?? 0,
      skippedRules: skippedRulesFor(config),
      directivePrefixes: prefixes,
    });
    services?.finish?.(filePath);
    current = undefined;
    return result !== null && JSON.parse(result).Failure !== undefined
      ? result
      : null;
  };
  // LINTRS_TRACE: one span per file, with each rule's time on it and the
  // process's memory once the file finished.
  const trace = tracer();
  const lintFile =
    trace === undefined
      ? lintFileBody
      : (filePath, ...rest) => {
          const span = trace.start("lintrs.file", {
            "file.path": relative(process.cwd(), filePath),
          });
          const before = profile?.ruleTotals();
          try {
            return lintFileBody(filePath, ...rest);
          } finally {
            const memory = process.memoryUsage();
            const attributes = {
              "memory.rss": memory.rss,
              "memory.heap_used": memory.heapUsed,
            };
            const last = output.at(-1);
            if (last?.filePath === filePath) {
              attributes["file.bytes"] = lastFileBytes;
              attributes["file.messages"] = last.messages.length;
            }
            if (before !== undefined) {
              const rules = {};
              for (const [id, ms] of profile.ruleTotals()) {
                const delta = ms - (before.get(id) ?? 0);
                if (delta >= 0.05) rules[id] = Math.round(delta * 100) / 100;
              }
              attributes["lintrs.rule_ms"] = rules;
            }
            trace.end(span, attributes);
          }
        };
  const parserThreads = process.env.LINTRS_OXLINT_THREADS ?? "1";
  if (!Number.isSafeInteger(Number(parserThreads)) || Number(parserThreads) < 1)
    throw new Error("LINTRS_OXLINT_THREADS must be a positive integer");
  const args = [
    "--threads",
    parserThreads,
    "-c",
    configFile,
    "--silent",
    // stdout carries lintrs' results, so oxlint must print nothing. --silent
    // only drops diagnostics: oxlint's default and GitHub formats still print
    // "Found … / Finished in …", and it picks its format from the
    // environment (agent, GITHUB_ACTIONS, else default). The unix format
    // prints neither a summary nor, with --silent, a problem count.
    "--format",
    "unix",
    "--disable-nested-config",
    "--no-ignore",
    ...jsFiles,
  ];
  let success;
  if (activeRules !== undefined)
    throw new Error("Concurrent host runs require separate workers");
  activeRules = wrappedRules;
  try {
    success =
      jsFiles.length === 0 ||
      (await bindings.r(
        args,
        loadPlugin,
        options => {
          host.u(options);
          return null;
        },
        (...args) => {
          try {
            return lintFile(...args);
          } catch (error) {
            const message = `${args[0]}: ${String(error)}`;
            failures.push(new Error(message, { cause: error }));
            return JSON.stringify({ Failure: { message } });
          }
        },
        async workspace => workspaces.createWorkspace(workspace),
        workspace => workspaces.destroyWorkspace(workspace),
        () => undefined,
      ));
  } finally {
    activeRules = undefined;
  }
  if (failures.length > 0)
    throw new AggregateError(failures, "Compatibility host failed", {
      cause: failures[0],
    });
  for (const filePath of nativeOnlyFiles) {
    const config = configs.getConfig(filePath);
    const text = readFileSync(filePath, "utf8").replace(/^\uFEFF/u, "");
    const messages = nativeMessagesFor(
      filePath,
      config,
      lazyPositions(text),
      true,
    );
    messages.sort((a, b) => a.line - b.line || a.column - b.column);
    const prefixes = directivePrefixes(config);
    output.push({
      filePath,
      text: finalizeText(text, messages, prefixes),
      messages,
      usedDeprecatedRules: deprecatedRules(config, rules),
      noInlineConfig: config.linterOptions?.noInlineConfig === true,
      handledInlineGlobals: hasInlineGlobals(config),
      reportUnusedDisableDirectives:
        config.linterOptions?.reportUnusedDisableDirectives ?? 1,
      reportUnusedInlineConfigs:
        config.linterOptions?.reportUnusedInlineConfigs ?? 0,
      skippedRules: skippedRulesFor(config),
      directivePrefixes: prefixes,
    });
    services?.finish?.(filePath);
  }
  services?.close?.();
  if (graphqlFiles.length > 0) {
    const lintGraphQL = createGraphQLHost(root);
    for (let start = 0; start < graphqlFiles.length; start += 32) {
      const batch = graphqlFiles.slice(start, start + 32).map(filePath => ({
        filePath,
        text: readFileSync(filePath, "utf8").replace(/^\uFEFF/u, ""),
      }));
      lintGraphQL.prepare(batch);
      for (const { filePath, text } of batch) {
        const config = configs.getConfig(filePath);
        if (config.processor !== undefined)
          throw new Error(`GraphQL processors are unsupported: ${filePath}`);
        output.push({
          filePath,
          text,
          messages: lintGraphQL({ filePath, text, config, rules, quiet }),
          usedDeprecatedRules: deprecatedRules(config, rules),
          noInlineConfig: config.linterOptions?.noInlineConfig === true,
          reportUnusedDisableDirectives:
            config.linterOptions?.reportUnusedDisableDirectives ?? 1,
          reportUnusedInlineConfigs:
            config.linterOptions?.reportUnusedInlineConfigs ?? 0,
          skippedRules: skippedRulesFor(config),
        });
      }
    }
  }
  if (!success)
    throw new Error(
      "The Rust parser or host rejected an input; the lint run is incomplete",
    );
  if (output.length !== files.length)
    throw new Error(
      `Incomplete host run: ${output.length} of ${files.length} files`,
    );
  if (output.length === 0)
    throw new Error("The compatibility host did not lint any configured files");
  return {
    files: output.sort((a, b) => {
      if (a.filePath < b.filePath) return -1;
      if (a.filePath > b.filePath) return 1;
      return 0;
    }),
    knownRules,
    engine: "oxlint-js-compat",
    oxlintVersion: version,
    root,
  };
}
