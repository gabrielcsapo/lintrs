// How the extension starts `lintrs --lsp`. Free of the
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
 * `lintrs --lsp`, started in `cwd` (the first workspace folder; the server
 * finds each document's config itself and takes `config` and `quiet` as
 * settings, per workspace folder, rather than flags). `lintrs.runtime` puts
 * that node first on PATH, which both the npm launcher's
 * `#!/usr/bin/env node` and the native binary's `node` lookup honor.
 */
export function buildLaunch(
  command: string,
  settings: Pick<LintrsSettings, "runtime">,
  cwd: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): LaunchResult {
  const args = ["--lsp"];

  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (settings.runtime !== null) {
    const runtime = expandPath(settings.runtime, cwd);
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
      options: { cwd, env, shell },
    },
  };
}
