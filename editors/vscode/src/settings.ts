// The `lintrs.*` settings, normalized. Free of the `vscode` module so it can
// be tested with plain node:test; extension.ts supplies the getter.
import { expandPath } from "./resolve.ts";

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
 * flags or document selector): changing one restarts the folder's server.
 * Every other `lintrs.*` change is pushed to the running server.
 */
export const RESTART_SETTINGS = [
  "enable",
  "path",
  "runtime",
  "config",
  "quiet",
  "validate",
] as const;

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
 * The settings object the server receives as `initializationOptions`, in
 * `workspace/didChangeConfiguration` and as the answer to
 * `workspace/configuration` for the `lintrs` section. `config` is resolved
 * to an absolute path so it does not depend on the server's cwd.
 */
export function serverSettings(
  settings: LintrsSettings,
  folder: { name: string; uri: string; fsPath: string },
): Record<string, unknown> {
  return {
    ...settings,
    config:
      settings.config === null
        ? null
        : expandPath(settings.config, folder.fsPath),
    workspaceFolder: { name: folder.name, uri: folder.uri },
  };
}
