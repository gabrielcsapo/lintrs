import {
  getSourceMapsSupport,
  registerHooks,
  setSourceMapsSupport,
  stripTypeScriptTypes,
} from "node:module";

const TS_FORMATS = new Set([
  "module-typescript",
  "commonjs-typescript",
  "typescript",
]);

let installed = false;

function hasNodeFlag(flag) {
  if (process.execArgv.includes(flag)) return true;
  const options = process.env.NODE_OPTIONS;
  return options !== undefined && options.split(/\s+/u).includes(flag);
}

function hasSourceCondition() {
  return (
    hasNodeFlag("--conditions=@typescript/source") ||
    hasNodeFlag("-C=@typescript/source")
  );
}

function hasTransformTypes() {
  return hasNodeFlag("--experimental-transform-types");
}

/**
 * Ensures user configs and local TypeScript plugins work identically whether
 * the host was spawned by the Rust binary (with `--conditions=@typescript/source`
 * and `--experimental-transform-types`) or launched directly in-process from
 * `bin/lintrs.js`.
 */
export function ensureTypeScriptLoader() {
  if (installed) return;
  installed = true;
  const needCondition = !hasSourceCondition();
  const needTransform = !hasTransformTypes();
  if (!needCondition && !needTransform) return;

  const hooks = {};
  if (needCondition) {
    hooks.resolve = (specifier, context, nextResolve) => {
      const conditions = context.conditions.includes("@typescript/source")
        ? context.conditions
        : ["@typescript/source", ...context.conditions];
      return nextResolve(specifier, { ...context, conditions });
    };
  }
  if (needTransform) {
    // As the flag does (it implies --enable-source-maps).
    if (!getSourceMapsSupport().enabled) setSourceMapsSupport(true);
    hooks.load = (url, context, nextLoad) => {
      // Node refuses TypeScript under node_modules
      // (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING); leave it to Node so
      // this matches the flag.
      if (
        !/\.[cm]?ts(?:$|\?)/u.test(url) ||
        /[/\\]node_modules[/\\]/u.test(url)
      )
        return nextLoad(url, context);
      const result = nextLoad(url, context);
      if (TS_FORMATS.has(result.format) && result.source !== undefined) {
        const text =
          typeof result.source === "string"
            ? result.source
            : Buffer.from(result.source).toString("utf8");
        const originalEmitWarning = process.emitWarning;
        process.emitWarning = (warning, ...rest) => {
          if (
            typeof warning === "string" &&
            warning.includes("stripTypeScriptTypes")
          )
            return;
          return originalEmitWarning.call(process, warning, ...rest);
        };
        let transformed;
        try {
          transformed = stripTypeScriptTypes(text, {
            mode: "transform",
            sourceMap: true,
            sourceUrl: url,
          });
        } finally {
          process.emitWarning = originalEmitWarning;
        }
        return {
          ...result,
          format:
            result.format === "module-typescript"
              ? "module"
              : result.format === "commonjs-typescript"
                ? "commonjs"
                : undefined,
          source: transformed,
        };
      }
      return result;
    };
  }
  registerHooks(hooks);
}

/**
 * `execArgv` for worker threads: `undefined` (inherit) when the process has
 * the TypeScript flags, else just those flags. Not the parent's `execArgv`:
 * Worker rejects V8 and process-wide flags such as `--max-old-space-size`
 * (ERR_WORKER_INVALID_EXEC_ARGV).
 */
export function workerExecArgv() {
  if (hasSourceCondition() && hasTransformTypes()) return undefined;
  return ["--conditions=@typescript/source", "--experimental-transform-types"];
}
