import { loadSourceCode } from "./eslint-internals.mjs";
import { hostCommand } from "./host-command.mjs";
import { profiler } from "./profile.mjs";
import { existsSync, globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

const hostRequire = createRequire(import.meta.url);

const ARRAY_KEYS = new Set([
  "definitions",
  "selections",
  "values",
  "types",
  "operationTypes",
  "locations",
  "fields",
  "arguments",
  "directives",
  "interfaces",
  "variableDefinitions",
]);
const VALUE_TEXT_KINDS = new Set([
  "Name",
  "IntValue",
  "FloatValue",
  "EnumValue",
  "StringValue",
]);
const GLOB_META_RE = /[*?[{!+@]/u;

export function createGraphQLHost(root) {
  const require = createRequire(join(root, "eslint.config.mjs"));
  let eslintPath;
  try {
    eslintPath = require.resolve("eslint");
  } catch {
    eslintPath = hostRequire.resolve("eslint");
  }
  const eslintRequire = createRequire(eslintPath);
  const SourceCode = loadSourceCode(eslintRequire, require);
  const { FileReport } = eslintRequire("./linter/file-report.js");
  const selectors = eslintRequire("./linter/esquery.js");
  const pluginPath = dirname(require.resolve("@graphql-eslint/eslint-plugin"));
  const graphqlRequire = createRequire(join(pluginPath, "index.js"));
  const gql = graphqlRequire("graphql");
  const { QueryDocumentKeys } = graphqlRequire("graphql/language/ast.js");
  const { convertToESTree, convertToken, extractComments } = require(
    join(pluginPath, "estree-converter/index.js"),
  );
  const { getSiblings } = require(join(pluginPath, "siblings.js"));
  const schemas = new Map();
  const siblings = new Map();
  const selectorCache = new Map();
  const visitorKeys = Object.fromEntries(
    Object.entries(QueryDocumentKeys).map(([kind, keys]) => [
      kind,
      keys.map(key => (key === "type" ? "gqlType" : key)),
    ]),
  );
  visitorKeys.Program = ["body"];

  const pending = new Map();
  const parsedByLocation = new Map();
  const astOnlyByLocation = new Map();
  const parseManyUncached = (sources, { includeTokens = true } = {}) => {
    if (sources.length === 0) return [];
    const payload = includeTokens
      ? sources.map(source => source.text)
      : sources.map(source => ({ text: source.text, tokens: false }));
    const parsed = hostCommand(
      "parse-graphql",
      JSON.stringify(payload),
      512 * 1024 * 1024,
    );
    return JSON.parse(parsed).map((wire, sourceIndex) => {
      const { text, filePath } = sources[sourceIndex];
      let tokens;
      let nodes;
      if (wire.tokens !== undefined) {
        const source = new gql.Source(text, filePath);
        tokens = wire.tokens.map(
          token =>
            new gql.Token(
              token.kind,
              token.start,
              token.end,
              token.line,
              token.column,
              token.value ?? undefined,
            ),
        );
        for (let index = 0; index < tokens.length; index++) {
          tokens[index].prev = index > 0 ? tokens[index - 1] : null;
          tokens[index].next =
            index + 1 < tokens.length ? tokens[index + 1] : null;
        }
        nodes = wire.nodes.map(node => ({
          kind: node.kind,
          loc: new gql.Location(
            tokens[node.startToken],
            tokens[node.endToken],
            source,
          ),
        }));
      } else {
        tokens = [];
        nodes = wire.nodes.map(node => ({ kind: node.kind }));
      }
      for (let index = 0; index < wire.nodes.length; index++) {
        const wireNode = wire.nodes[index];
        const node = nodes[index];
        const wireFields = wireNode.fields;
        for (const key of QueryDocumentKeys[node.kind]) {
          const value = wireFields?.[key];
          if (Array.isArray(value)) node[key] = value.map(id => nodes[id]);
          else if (value !== undefined) node[key] = nodes[value];
          else if (ARRAY_KEYS.has(key)) node[key] = [];
        }
        if (VALUE_TEXT_KINDS.has(node.kind)) node.value = wireNode.text ?? "";
        if (node.kind === "BooleanValue") node.value = wireNode.text === "true";
        if (node.kind === "StringValue") node.block = wireNode.block === true;
        if (node.kind === "DirectiveDefinition")
          node.repeatable = wireNode.repeatable === true;
        if (wireNode.operation !== undefined && wireNode.operation !== null)
          node.operation = wireNode.operation;
      }
      return { text, document: nodes[0], tokens };
    });
  };
  // `retain` keeps the parsed documents for the run: only `documents`, which
  // every file's rules read, not each linted file.
  const parseMany = (sources, { retain = false } = {}) => {
    if (sources.length === 0) return [];
    const results = new Array(sources.length);
    const misses = [];
    const missIndices = [];
    for (let i = 0; i < sources.length; i++) {
      const { filePath, text } = sources[i];
      const cached = parsedByLocation.get(filePath);
      if (cached !== undefined && cached.text === text) {
        results[i] = cached;
      } else {
        misses.push(sources[i]);
        missIndices.push(i);
      }
    }
    if (misses.length > 0) {
      const freshlyParsed = parseManyUncached(misses);
      for (let j = 0; j < freshlyParsed.length; j++) {
        const idx = missIndices[j];
        const entry = freshlyParsed[j];
        const filePath = misses[j].filePath;
        if (retain && filePath !== "inline.graphql") {
          parsedByLocation.set(filePath, entry);
        }
        results[idx] = entry;
      }
    }
    return results;
  };
  const parse = (text, filePath) => {
    const cached = pending.get(filePath);
    if (cached !== undefined) {
      pending.delete(filePath);
      if (cached.text === text) return cached;
    }
    return parseMany([{ text, filePath }])[0];
  };
  const loadDocuments = (pointer, cwd, { includeTokens = true } = {}) => {
    if (!pointer) return [];
    const patterns = typeof pointer === "string" ? [pointer] : pointer;
    if (
      !Array.isArray(patterns) ||
      patterns.some(value => typeof value !== "string")
    )
      throw new Error(
        "GraphQL schema and document pointers must be paths or SDL strings",
      );
    const sources = [];
    for (const pattern of patterns) {
      if (!GLOB_META_RE.test(pattern) && !/\s/u.test(pattern)) {
        const direct = resolve(cwd, pattern);
        if (existsSync(direct)) {
          const cached = parsedByLocation.get(direct);
          sources.push({
            filePath: direct,
            text:
              cached !== undefined ? cached.text : readFileSync(direct, "utf8"),
          });
          continue;
        }
      }
      const paths = globSync(pattern, { cwd });
      if (paths.length === 0) {
        if (/\s/u.test(pattern)) {
          sources.push({ filePath: "inline.graphql", text: pattern });
          continue;
        }
        throw new Error(`GraphQL pointer did not match any files: ${pattern}`);
      }
      for (const path of paths) {
        const location = resolve(cwd, path);
        const cached = parsedByLocation.get(location);
        sources.push({
          filePath: location,
          text:
            cached !== undefined ? cached.text : readFileSync(location, "utf8"),
        });
      }
    }
    const results = new Array(sources.length);
    const batchSources = [];
    const batchIndices = [];
    for (let i = 0; i < sources.length; i++) {
      const src = sources[i];
      const existing = includeTokens
        ? parsedByLocation.get(src.filePath)
        : (parsedByLocation.get(src.filePath) ??
          astOnlyByLocation.get(src.filePath));
      if (existing !== undefined && existing.text === src.text) {
        results[i] = existing;
      } else {
        batchSources.push(src);
        batchIndices.push(i);
      }
    }
    if (batchSources.length > 0) {
      const batchParsed = includeTokens
        ? parseMany(batchSources, { retain: true })
        : parseManyUncached(batchSources, { includeTokens: false });
      for (let j = 0; j < batchParsed.length; j++) {
        const entry = batchParsed[j];
        const filePath = batchSources[j].filePath;
        if (!includeTokens && filePath !== "inline.graphql") {
          astOnlyByLocation.set(filePath, entry);
        }
        results[batchIndices[j]] = entry;
      }
    }
    return results.map((doc, idx) => ({
      location: sources[idx].filePath,
      document: doc.document,
      tokens: doc.tokens,
    }));
  };
  const services = (options, filePath) => {
    const profile = profiler();
    const config = options.graphQLConfig ?? {};
    if (config.projects !== undefined)
      throw new Error(`GraphQL project selection is unsupported: ${filePath}`);
    const pointer = options.schemaSdl ?? config.schema;
    const schemaKey = JSON.stringify(pointer);
    if (!schemas.has(schemaKey)) {
      const buildSchema = () => {
        const documents = loadDocuments(pointer, root, {
          includeTokens: false,
        });
        const definitions = documents.flatMap(
          source => source.document.definitions,
        );
        return definitions.length === 0
          ? null
          : gql.buildASTSchema(
              { kind: "Document", definitions },
              { assumeValidSDL: true },
            );
      };
      schemas.set(
        schemaKey,
        profile?.phase("GraphQL schema", buildSchema) ?? buildSchema(),
      );
    }
    const documentKey = JSON.stringify(config.documents);
    if (!siblings.has(documentKey)) {
      const buildSiblings = () =>
        getSiblings(loadDocuments(config.documents, root));
      siblings.set(
        documentKey,
        profile?.phase("GraphQL schema", buildSiblings) ?? buildSiblings(),
      );
    }
    return {
      schema: schemas.get(schemaKey),
      siblingOperations: siblings.get(documentKey),
    };
  };

  const lint = ({ filePath, text, config, rules }) => {
    const parsed = parse(text, filePath);
    const activeEntries = [];
    for (const [id, setting] of Object.entries(config.rules ?? {})) {
      if (setting[0] !== 0) activeEntries.push([id, setting]);
    }
    if (activeEntries.length === 0) return [];
    const parserServices = services(
      config.languageOptions.parserOptions ?? {},
      filePath,
    );
    const tree = convertToESTree(parsed.document, parserServices.schema);
    const ast = {
      type: "Program",
      sourceType: "script",
      body: [tree],
      range: tree.range,
      loc: tree.loc,
      comments: extractComments(parsed.document.loc),
      tokens: parsed.tokens
        .filter(token => !["<SOF>", "<EOF>", "Comment"].includes(token.kind))
        .map(token => convertToken(token, token.kind)),
    };
    const sourceCode = new SourceCode({
      text,
      ast,
      visitorKeys,
      parserServices,
    });
    // As ESLint's SourceCode#traverse, which walks the whole tree before any
    // rule is created: every node has its parent, so a rule may look below
    // the node it is visiting (getNodeByRangeIndex, then `parent`).
    const setParents = (node, parent) => {
      Object.defineProperty(node, "parent", {
        value: parent,
        writable: true,
        configurable: true,
      });
      const keys = visitorKeys[node.type];
      if (keys === undefined) return;
      for (let i = 0; i < keys.length; i++) {
        const child = node[keys[i]];
        if (child == null) continue;
        if (Array.isArray(child)) {
          for (let j = 0; j < child.length; j++) {
            const elem = child[j];
            if (elem != null) setParents(elem, node);
          }
        } else {
          setParents(child, node);
        }
      }
    };
    setParents(ast, null);
    const report = new FileReport({
      ruleMapper: id => rules.get(id),
      sourceCode,
      language: { lineStart: 1, columnStart: 0 },
    });
    const profile = profiler();
    const listeners = new Map();
    for (const [id, setting] of activeEntries) {
      const rule = rules.get(id);
      if (rule === undefined)
        throw new Error(`No implementation for GraphQL rule ${id}`);
      const context = {
        id,
        options: setting.slice(1),
        settings: config.settings ?? {},
        languageOptions: config.languageOptions,
        parserOptions: config.languageOptions.parserOptions ?? {},
        parserServices,
        sourceCode,
        filename: filePath,
        physicalFilename: filePath,
        cwd: root,
        getFilename: () => filePath,
        getPhysicalFilename: () => filePath,
        getSourceCode: () => sourceCode,
        getCwd: () => root,
        report: (...args) => report.addRuleMessage(id, setting[0], ...args),
      };
      const created =
        profile !== undefined
          ? profile.rule(id, () => rule.create(context))
          : rule.create(context);
      for (const [selector, listener] of Object.entries(created)) {
        let entry = listeners.get(selector);
        if (entry === undefined) {
          let parsedSelector = selectorCache.get(selector);
          if (parsedSelector === undefined) {
            parsedSelector = selectors.parse(selector);
            selectorCache.set(selector, parsedSelector);
          }
          entry = {
            selector: parsedSelector,
            simpleType:
              parsedSelector.root.type === "identifier"
                ? parsedSelector.root.value
                : null,
            callbacks: [],
          };
          listeners.set(selector, entry);
        }
        entry.callbacks.push(
          profile !== undefined
            ? node => profile.rule(id, () => listener(node))
            : listener,
        );
      }
    }
    const ordered = [...listeners.values()].sort((a, b) =>
      a.selector.compare(b.selector),
    );
    let hasComplex = false;
    for (let i = 0; i < ordered.length; i++) {
      if (ordered[i].simpleType === null) {
        hasComplex = true;
        break;
      }
    }
    if (!hasComplex) {
      const enterByType = new Map();
      const exitByType = new Map();
      for (let i = 0; i < ordered.length; i++) {
        const { selector, simpleType, callbacks } = ordered[i];
        const target = selector.isExit ? exitByType : enterByType;
        let list = target.get(simpleType);
        if (list === undefined) {
          list = [];
          target.set(simpleType, list);
        }
        for (let j = 0; j < callbacks.length; j++) list.push(callbacks[j]);
      }
      const hasExit = exitByType.size > 0;
      const visitFast = node => {
        const type = node.type;
        const enterFns = enterByType.get(type);
        if (enterFns !== undefined) {
          for (let i = 0; i < enterFns.length; i++) enterFns[i](node);
        }
        const keys = visitorKeys[type];
        if (keys !== undefined) {
          for (let i = 0; i < keys.length; i++) {
            const child = node[keys[i]];
            if (child == null) continue;
            if (Array.isArray(child)) {
              for (let j = 0; j < child.length; j++) {
                const elem = child[j];
                if (elem != null) visitFast(elem);
              }
            } else {
              visitFast(child);
            }
          }
        }
        if (hasExit) {
          const exitFns = exitByType.get(type);
          if (exitFns !== undefined) {
            for (let i = 0; i < exitFns.length; i++) exitFns[i](node);
          }
        }
      };
      visitFast(ast);
      return report.messages;
    }
    const enter = ordered.filter(entry => !entry.selector.isExit);
    const exit = ordered.filter(entry => entry.selector.isExit);
    const ancestors = [];
    const fallback = () => [];
    const matchOptions = { visitorKeys, fallback };
    const dispatch = (node, entries) => {
      const type = node.type;
      for (let i = 0; i < entries.length; i++) {
        const { selector, simpleType, callbacks } = entries[i];
        if (simpleType !== null) {
          if (simpleType !== type) continue;
        } else {
          if (selector.nodeTypes !== null && !selector.nodeTypes.includes(type))
            continue;
          if (!selectors.matches(node, selector.root, ancestors, matchOptions))
            continue;
        }
        for (let j = 0; j < callbacks.length; j++) callbacks[j](node);
      }
    };
    const visit = node => {
      dispatch(node, enter);
      const keys = visitorKeys[node.type];
      if (keys !== undefined) {
        ancestors.unshift(node);
        for (let i = 0; i < keys.length; i++) {
          const child = node[keys[i]];
          if (child == null) continue;
          if (Array.isArray(child)) {
            for (let j = 0; j < child.length; j++) {
              const elem = child[j];
              if (elem != null) visit(elem);
            }
          } else {
            visit(child);
          }
        }
        ancestors.shift();
      }
      dispatch(node, exit);
    };
    visit(ast);
    return report.messages;
  };
  lint.prepare = sources => {
    const parsed = parseMany(sources);
    for (const [index, source] of sources.entries())
      pending.set(source.filePath, parsed[index]);
  };
  return lint;
}
