// How the extension starts `lintrs --lsp` for a workspace folder. Free of the
// `vscode` module so tests can launch the real server with the same logic.
import { existsSync } from "node:fs";
import { delimiter, dirname } from "node:path";

import { envKey, expandPath } from "./resolve.ts";
import type { LintrsSettings } from "./settings.ts";

export interface LaunchSpec {
  command: string;
  args: string[];
  options: { cwd: string; env: NodeJS.ProcessEnv; shell: boolean };
}

export type LaunchResult =
  { ok: true; launch: LaunchSpec } | { ok: false; reason: string };

/**
 * `lintrs --lsp [--config <file>] [--quiet]`, started in the workspace folder
 * (the server lints relative to its first workspace folder and finds
 * `eslint.config.*` there). `lintrs.runtime` puts that node first on PATH, which
 * both the npm launcher's `#!/usr/bin/env node` and the native binary's
 * `node` lookup honor.
 */
export function buildLaunch(
  command: string,
  settings: Pick<LintrsSettings, "config" | "quiet" | "runtime">,
  folder: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): LaunchResult {
  const args = ["--lsp"];
  if (settings.config !== null)
    args.push("--config", expandPath(settings.config, folder));
  if (settings.quiet) args.push("--quiet");

  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (settings.runtime !== null) {
    const runtime = expandPath(settings.runtime, folder);
    if (!existsSync(runtime))
      return {
        ok: false,
        reason: `"lintrs.runtime" is set to "${settings.runtime}", which does not exist.`,
      };
    const pathKey = envKey(env, "PATH", platform);
    const separator = platform === "win32" ? ";" : delimiter;
    env[pathKey] = [dirname(runtime), env[pathKey]]
      .filter(Boolean)
      .join(separator);
  }

  // npm's Windows shims are batch files, which only start through a shell.
  const shell = platform === "win32" && /\.(cmd|bat)$/iu.test(command);
  return {
    ok: true,
    launch: {
      command: shell && command.includes(" ") ? `"${command}"` : command,
      args: shell
        ? args.map(arg => (arg.includes(" ") ? `"${arg}"` : arg))
        : args,
      options: { cwd: folder, env, shell },
    },
  };
}
