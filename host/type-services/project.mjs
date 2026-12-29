import { existsSync, globSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const metadataKeys = new WeakMap();
// Explicit projects can list thousands of roots; scanning `fileNames` or
// hundreds of `lintrsProjects` entries for every linted file is quadratic,
// so each project list indexes its first matching project per root file once.
const rootSets = new WeakMap();
const projectListMaps = new WeakMap();
// Per run (its `nativeProjects`), so a later run in the same process sees
// tsconfig files added or removed since.
const resolvedGlobProjects = new WeakMap();

function hasRoot(project, file) {
  let roots = rootSets.get(project);
  if (roots === undefined) {
    roots = new Set(project.fileNames);
    rootSets.set(project, roots);
  }
  return roots.has(file);
}

function findProjectInList(list, file) {
  if (!Array.isArray(list)) return undefined;
  let byFile = projectListMaps.get(list);
  if (byFile === undefined) {
    byFile = new Map();
    let indexable = true;
    for (let i = 0; i < list.length; i++) {
      const project = list[i];
      if (!Array.isArray(project?.fileNames)) {
        indexable = false;
        break;
      }
      const names = project.fileNames;
      for (let j = 0; j < names.length; j++) {
        const f = names[j];
        if (!byFile.has(f)) byFile.set(f, project);
      }
    }
    projectListMaps.set(list, indexable ? byFile : null);
    if (!indexable) byFile = null;
  }
  if (byFile !== null) return byFile.get(file);
  for (const project of list) {
    if (hasRoot(project, file)) return project;
  }
  return undefined;
}

export function projectForFile(file, options, root, nativeProjects) {
  if (options.lintrsProjects !== undefined) {
    const project = findProjectInList(options.lintrsProjects, file);
    if (project !== undefined) {
      if (nativeProjects === undefined) return project;
      if (!metadataKeys.has(project))
        metadataKeys.set(project, JSON.stringify(projectConfig(project)));
      const key = metadataKeys.get(project);
      if (!nativeProjects.has(key)) nativeProjects.set(key, project);
      return nativeProjects.get(key);
    }
    throw new Error(`File is outside the provided native projects: ${file}`);
  }
  if (options.programs !== undefined) {
    for (const program of options.programs) {
      if (program.getSourceFile(file) !== undefined) return program;
    }
    throw new Error(
      `File is outside the provided TypeScript programs: ${file}`,
    );
  }
  if (options.projectService || options.project === true) {
    let directory = dirname(file);
    for (;;) {
      const path = join(directory, "tsconfig.json");
      if (existsSync(path)) return path;
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
    throw new Error(`No tsconfig.json found for ${file}`);
  }
  if (options.project) {
    const patterns = Array.isArray(options.project)
      ? options.project
      : [options.project];
    const cwd = options.tsconfigRootDir ?? root;
    const canCache =
      nativeProjects !== undefined &&
      patterns.every(p => typeof p === "string");
    const cacheKey = canCache ? `${cwd}\0${patterns.join("\0")}` : "";
    let resolved;
    if (canCache) {
      resolved = resolvedGlobProjects.get(nativeProjects);
      if (resolved === undefined) {
        resolved = new Map();
        resolvedGlobProjects.set(nativeProjects, resolved);
      }
    }
    let projects = resolved?.get(cacheKey);
    if (projects === undefined) {
      projects = globSync(patterns, { cwd });
      resolved?.set(cacheKey, projects);
    }
    if (projects.length !== 1)
      throw new Error(
        `Expected one TypeScript project for ${file}, found ${projects.length}`,
      );
    return resolve(cwd, projects[0]);
  }
  return undefined;
}

export function projectName(project) {
  return typeof project === "string"
    ? project
    : (("fileNames" in project ? project.options : project.getCompilerOptions())
        .configFilePath ??
        project.name ??
        "<provided program>");
}

export function projectConfig(project, api) {
  if (typeof project !== "string") {
    const metadata = "fileNames" in project;
    const { configFile, ...options } = metadata
      ? project.options
      : project.getCompilerOptions();
    return {
      fileNames: metadata ? project.fileNames : project.getRootFileNames(),
      options,
      projectReferences: metadata
        ? project.projectReferences
        : project.getProjectReferences(),
    };
  }
  const config = api.readConfigFile(project);
  if (config.error !== undefined)
    throw new Error(`Cannot read ${project}: ${JSON.stringify(config.error)}`);
  const parsed = api.parseJsonConfigFileContent(config.config, {
    configFileName: project,
  });
  if (parsed.errors.length > 0)
    throw new Error(
      `Cannot parse ${project}: ${JSON.stringify(parsed.errors)}`,
    );
  return parsed;
}
