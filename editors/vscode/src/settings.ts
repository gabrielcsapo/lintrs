// The `lintrs.*` settings, normalized. Free of the `vscode` module so it can
// be tested with plain node:test; extension.ts supplies the getter.
export const DEFAULT_VALIDATE = [
  "javascript",
  "javascriptreact",
  "typescript",
  "typescriptreact",
  "graphql",
];

export interface LintrsSettings {
  enable: boolean;
  path: string | null;
  runtime: string | null;
  config: string | null;
  run: "onType" | "onSave";
  validate: string[];
  quiet: boolean;
  codeActionsOnSave: { mode: "all" | "problems" };
}

/**
 * Settings that change how the server process is started (its executable,
 * its node, or the client's document selector): changing one restarts the
 * server. Every other `lintrs.*` change is pushed to the running server,
 * which applies it per workspace folder.
 */
export const RESTART_SETTINGS = ["path", "runtime", "validate"] as const;

export type SettingGetter = (key: string) => unknown;

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

export function normalizeSettings(get: SettingGetter): LintrsSettings {
  const validate = get("validate");
  return {
    enable: get("enable") !== false,
    path: nonEmptyString(get("path")),
    runtime: nonEmptyString(get("runtime")),
    config: nonEmptyString(get("config")),
    run: get("run") === "onSave" ? "onSave" : "onType",
    validate: Array.isArray(validate)
      ? validate.filter((item): item is string => typeof item === "string")
      : [...DEFAULT_VALIDATE],
    quiet: get("quiet") === true,
    codeActionsOnSave: {
      mode: get("codeActionsOnSave.mode") === "problems" ? "problems" : "all",
    },
  };
}

/**
 * The `lintrs` settings object the server reads: as `initializationOptions`
 * (global), as `settings.lintrs` in `workspace/didChangeConfiguration`
 * (global) and as the answer to `workspace/configuration` for the `lintrs`
 * section (global, or per workspace folder with `scopeUri`). `config` stays
 * as written: the server resolves it from the document's workspace folder.
 * `path` and `runtime` only concern the client and are left out.
 */
export function serverSettings({
  enable,
  run,
  validate,
  quiet,
  config,
  codeActionsOnSave,
}: LintrsSettings): Record<string, unknown> {
  return { enable, run, validate, quiet, config, codeActionsOnSave };
}
