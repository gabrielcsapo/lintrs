// Finds the `lintrs` executable for a workspace folder, in the order
// vscode-eslint finds eslint: an explicit setting, the project's own install,
// then a global one. Kept free of the `vscode` module so it can be tested
// with plain node:test.
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type ExecutableSource = "setting" | "local" | "path";

export type ResolveResult =
  | { found: true; command: string; source: ExecutableSource }
  | { found: false; reason: string; searched: string[] };

export interface ResolveOptions {
  /** Absolute path of the workspace folder. */
  folder: string;
  /** The `lintrs.path` setting, if set. */
  setting?: string | null;
  /** Environment providing `PATH` (and `PATHEXT` on Windows). */
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

/** Expands `~` and `${workspaceFolder}` and resolves `value` against `folder`. */
export function expandPath(value: string, folder: string): string {
  let expanded = value.replaceAll("${workspaceFolder}", folder);
  if (expanded === "~" || expanded.startsWith("~/"))
    expanded = join(homedir(), expanded.slice(1));
  return resolve(folder, expanded);
}

/** Reads an environment variable case-insensitively on Windows (`Path`). */
export function envKey(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string {
  if (platform !== "win32") return name;
  return (
    Object.keys(env).find(key => key.toUpperCase() === name.toUpperCase()) ??
    name
  );
}

function isExecutable(file: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (platform !== "win32") accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function executableNames(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] {
  if (platform !== "win32") return [name];
  const extensions = (
    env[envKey(env, "PATHEXT", platform)] ?? ".COM;.EXE;.BAT;.CMD"
  )
    .split(";")
    .filter(Boolean);
  return [name, ...extensions.map(extension => name + extension.toLowerCase())];
}

function searchPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  searched: string[],
): string | undefined {
  const delimiter = platform === "win32" ? ";" : ":";
  const directories = (env[envKey(env, "PATH", platform)] ?? "")
    .split(delimiter)
    .filter(Boolean);
  for (const directory of directories) {
    for (const candidate of executableNames(name, env, platform)) {
      const full = join(directory, candidate);
      searched.push(full);
      if (isExecutable(full, platform)) return full;
    }
  }
  return undefined;
}

/**
 * The `node_modules/.bin/lintrs` shims at `folder` and each ancestor, nearest
 * first: a folder inside a monorepo package still finds the root install.
 */
export function localCandidates(
  folder: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const names =
    platform === "win32" ? ["lintrs.cmd", "lintrs.exe"] : ["lintrs"];
  const candidates: string[] = [];
  for (let directory = resolve(folder); ; directory = dirname(directory)) {
    for (const name of names)
      candidates.push(join(directory, "node_modules", ".bin", name));
    if (dirname(directory) === directory) break;
  }
  return candidates;
}

/**
 * Resolves the executable: `lintrs.path` (a path, or a bare command name
 * looked up on PATH), else the nearest `node_modules/.bin/lintrs`, else
 * `lintrs` on PATH. An explicit setting that does not resolve is reported
 * rather than silently falling back.
 */
export function resolveExecutable({
  folder,
  setting,
  env = process.env,
  platform = process.platform,
}: ResolveOptions): ResolveResult {
  const searched: string[] = [];
  const configured = setting?.trim();
  if (configured) {
    const bareName = !/[\\/]/u.test(configured) && !configured.startsWith("~");
    if (bareName) {
      const onPath = searchPath(configured, env, platform, searched);
      if (onPath !== undefined)
        return { found: true, command: onPath, source: "setting" };
    } else {
      const full = expandPath(configured, folder);
      searched.push(full);
      if (isExecutable(full, platform))
        return { found: true, command: full, source: "setting" };
    }
    return {
      found: false,
      reason: `"lintrs.path" is set to "${configured}", which is not an executable file.`,
      searched,
    };
  }

  for (const candidate of localCandidates(folder, platform)) {
    searched.push(candidate);
    if (isExecutable(candidate, platform))
      return { found: true, command: candidate, source: "local" };
  }

  const onPath = searchPath("lintrs", env, platform, searched);
  if (onPath !== undefined)
    return { found: true, command: onPath, source: "path" };

  return {
    found: false,
    reason:
      'No lintrs executable found in node_modules/.bin or on PATH. Install @lintrs/cli in the project or set "lintrs.path".',
    searched,
  };
}

export interface WorkspaceResolution {
  /** The executable to start, from the first folder that has one. */
  result: ResolveResult;
  /** The folder `result` was resolved for. */
  folder: string | undefined;
  /** Other folders that resolve a different executable (not used). */
  differing: Array<{ folder: string; command: string }>;
}

/**
 * Resolves one executable for the whole workspace: the first folder's (the
 * server handles every folder), or the first folder that has one. Folders
 * resolving to a different install are reported so the caller can log them.
 * `setting` is `lintrs.path` for each folder, in the same order.
 */
export function resolveForWorkspace(
  folders: string[],
  settings: Array<string | null | undefined>,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): WorkspaceResolution {
  const results = folders.map((folder, index) => ({
    folder,
    result: resolveExecutable({
      folder,
      setting: settings[index],
      env,
      platform,
    }),
  }));
  const chosen = results.find(entry => entry.result.found) ?? results[0];
  if (chosen === undefined)
    return {
      result: resolveExecutable({ folder: process.cwd(), env, platform }),
      folder: undefined,
      differing: [],
    };
  const command = chosen.result.found ? chosen.result.command : undefined;
  const differing = results.flatMap(entry =>
    entry.result.found && entry.result.command !== command
      ? [{ folder: entry.folder, command: entry.result.command }]
      : [],
  );
  return { result: chosen.result, folder: chosen.folder, differing };
}
