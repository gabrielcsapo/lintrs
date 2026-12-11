import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import {
  AllFilesIgnoredError,
  NoFilesFoundError,
  createIgnoreResult,
  findFiles,
  selectFiles,
} from "./engine.mjs";

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), "lintrs-engine-discovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of files) {
    const file = join(root, name);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "");
  }
  return root;
}

// A config array stand-in: `ignored` directories and files are ignored,
// `unconfigured` files have no config, paths outside `root` are external,
// and everything else is configured.
function configsFor(root, { ignored = [], unconfigured = [] } = {}) {
  const ignoredPaths = ignored.map(name => join(root, name));
  const unconfiguredPaths = new Set(unconfigured.map(name => join(root, name)));
  const status = file =>
    !file.startsWith(`${root}/`)
      ? "external"
      : ignoredPaths.some(path => file === path || file.startsWith(`${path}/`))
        ? "ignored"
        : unconfiguredPaths.has(file)
          ? "unconfigured"
          : "matched";
  return {
    isDirectoryIgnored: path => status(path) === "ignored",
    getConfig: file => (status(file) === "matched" ? {} : undefined),
    getConfigStatus: status,
  };
}

const byPath = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0);

const noFiles = pattern => ({
  name: "Error",
  message: `No files matching the pattern "${pattern}" were found.\nPlease check for typing mistakes in the pattern.`,
});

const allIgnored = pattern => error =>
  error instanceof AllFilesIgnoredError &&
  error.message.startsWith(
    `You are linting "${pattern}", but all of the files matching the glob pattern "${pattern}" are ignored.\n\n`,
  ) &&
  error.message.endsWith(
    "change the location of your config file to be in a parent directory.",
  );

test("directory discovery keeps lintable extensions, ordering, ignores, and overlapping inputs", t => {
  const names = [
    "nested/z.ts",
    "nested/a.jsx",
    "nested/b.cts",
    "nested/c.mjs",
    ".hidden/d.tsx",
    "schema.graphql",
    "data.json",
    "ignored/skipped.ts",
  ];
  const root = fixture(t, names);
  const configs = configsFor(root, {
    ignored: ["ignored"],
    unconfigured: ["nested/a.jsx"],
  });
  const paths = [join(root, "nested/z.ts"), root, join(root, "nested")];
  const expected = names
    .filter(
      name =>
        name !== "data.json" &&
        name !== "nested/a.jsx" &&
        !name.startsWith("ignored/"),
    )
    .map(name => join(root, name))
    .sort();
  // Found in a directory, a file no config applies to is left for the host
  // to skip; given explicitly, it would get an ignore result.
  assert.deepEqual(findFiles(paths, configs, { cwd: root }), {
    files: [...expected, join(root, "nested/a.jsx")].sort(),
    ignored: [],
  });
  assert.deepEqual(selectFiles(paths, configs), expected);
});

test("explicit files that are not linted get ESLint's ignore results, in path order", t => {
  const root = fixture(t, [
    "src/a.js",
    "ignored/b.js",
    "node_modules/pkg/c.js",
    "notes.txt",
    "types.ts",
  ]);
  const outside = join(fixture(t, ["outside.js"]), "outside.js");
  const configs = configsFor(root, {
    ignored: ["ignored", "node_modules"],
    unconfigured: ["notes.txt", "types.ts"],
  });
  const paths = [
    "types.ts",
    "notes.txt",
    "ignored/b.js",
    outside,
    "node_modules/pkg/c.js",
    "src/a.js",
    "notes.txt",
  ];
  const { files, ignored } = findFiles(paths, configs, { cwd: root });
  assert.deepEqual(files, [join(root, "src/a.js")]);
  const expected = [
    [join(root, "ignored/b.js"), "ignored"],
    [join(root, "node_modules/pkg/c.js"), "ignored"],
    [join(root, "notes.txt"), "unconfigured"],
    [join(root, "types.ts"), "unconfigured"],
    [outside, "external"],
  ].sort(byPath);
  assert.deepEqual(
    ignored,
    expected.map(([file, status]) => createIgnoreResult(file, root, status)),
  );
  const messages = {
    ignored:
      'File ignored because of a matching ignore pattern. Use "--no-ignore" to disable file ignore settings or use "--no-warn-ignored" to suppress this warning.',
    unconfigured:
      "File ignored because no matching configuration was supplied.",
    external: "File ignored because outside of base path.",
  };
  for (const [index, [file, status]] of expected.entries())
    assert.deepEqual(ignored[index], {
      filePath: file,
      messages: [
        {
          ruleId: null,
          fatal: false,
          severity: 1,
          message: file.includes("node_modules")
            ? 'File ignored by default because it is located under the node_modules directory. Use ignore pattern "!**/node_modules/" to disable file ignore settings or use "--no-warn-ignored" to suppress this warning.'
            : messages[status],
          nodeType: null,
        },
      ],
      suppressedMessages: [],
      errorCount: 0,
      warningCount: 1,
      fatalErrorCount: 0,
      fixableErrorCount: 0,
      fixableWarningCount: 0,
      usedDeprecatedRules: [],
    });
  // warnIgnored: false drops them, leaving the lintable ones for the host
  // to skip, and changes nothing else.
  assert.deepEqual(
    findFiles(paths, configs, { cwd: root, warnIgnored: false }),
    {
      files: [
        join(root, "ignored/b.js"),
        join(root, "node_modules/pkg/c.js"),
        join(root, "src/a.js"),
        join(root, "types.ts"),
        outside,
      ].sort(),
      ignored: [],
    },
  );
  // A host run given its paths directly never reports ignore results.
  assert.deepEqual(
    selectFiles(
      paths.map(path => resolve(root, path)),
      configs,
    ),
    files,
  );
});

test("unmatched patterns fail as ESLint's do unless errorOnUnmatchedPattern is off", t => {
  const root = fixture(t, [
    "src/a.js",
    "ignored/b.js",
    "text/notes.txt",
    "empty-tree/nested/x.js",
  ]);
  rmSync(join(root, "empty-tree/nested/x.js"));
  mkdirSync(join(root, "empty"));
  const configs = configsFor(root, { ignored: ["ignored"] });
  const find = (paths, options) =>
    findFiles(paths, configs, { cwd: root, ...options });

  assert.throws(() => find(["missing.js"]), noFiles("missing.js"));
  assert.throws(() => find(["missing.js"]), NoFilesFoundError);
  // A directory with no files at any depth.
  assert.throws(() => find(["empty"]), noFiles("empty"));
  assert.throws(() => find(["empty-tree/"]), noFiles("empty-tree/"));
  // A directory whose files are all ignored, unconfigured or not lintable.
  assert.throws(() => find(["ignored"]), allIgnored("ignored"));
  assert.throws(() => find(["text"]), allIgnored("text"));
  // Missing paths are reported before any directory is searched.
  assert.throws(() => find(["ignored", "missing.js"]), noFiles("missing.js"));
  // Directories fail in the order given.
  assert.throws(() => find(["ignored", "empty"]), allIgnored("ignored"));
  assert.throws(() => find(["empty", "ignored"]), noFiles("empty"));
  // An ignored explicit file is a warning, never an unmatched pattern.
  assert.equal(find(["ignored/b.js"]).ignored.length, 1);
  assert.deepEqual(find(["ignored/b.js"], { warnIgnored: false }).ignored, []);
  assert.deepEqual(
    selectFiles([join(root, "ignored/b.js")], configs, { allowEmpty: true }),
    [],
  );

  const paths = ["missing.js", "empty", "ignored", "text", "src"];
  assert.deepEqual(find(paths, { errorOnUnmatchedPattern: false }), {
    files: [join(root, "src/a.js")],
    ignored: [],
  });
  const empty = join(root, "empty");
  assert.deepEqual(selectFiles([empty], configs, { allowEmpty: true }), []);
  assert.throws(() => selectFiles([empty], configs), noFiles(empty));
});

test("a path with override text is a file even when it is not on disk", t => {
  const root = fixture(t, []);
  const configs = configsFor(root, { unconfigured: ["notes.txt"] });
  const buffer = join(root, "unsaved.ts");
  const notes = join(root, "notes.txt");
  const textOverrides = new Map([
    [buffer, "export {};\n"],
    [notes, "text"],
  ]);
  assert.deepEqual(
    findFiles([buffer, notes], configs, { cwd: root, textOverrides }),
    {
      files: [buffer],
      ignored: [createIgnoreResult(notes, root, "unconfigured")],
    },
  );
  assert.deepEqual(
    findFiles([buffer, notes], configs, {
      cwd: root,
      textOverrides,
      warnIgnored: false,
    }),
    { files: [buffer], ignored: [] },
  );
});

test("discovery rejects explicit and nested symlinks, including unsupported extensions", t => {
  const root = fixture(t, ["source.ts", "data.json"]);
  const configs = configsFor(root);
  for (const target of ["source.ts", "data.json"]) {
    const link = join(root, `linked-${target}`);
    symlinkSync(join(root, target), link);
    for (const options of [{}, { errorOnUnmatchedPattern: false }])
      assert.throws(
        () => findFiles([link], configs, options),
        /Symlink discovery is not implemented/,
      );
    assert.throws(
      () => findFiles([root], configs),
      /Symlink discovery is not implemented/,
    );
    rmSync(link);
  }
  const directory = join(root, "linked-directory");
  symlinkSync(root, directory, "dir");
  assert.throws(
    () => findFiles([root], configs),
    /Symlink discovery is not implemented/,
  );
});

test("ignored directories remain unvisited", t => {
  const root = fixture(t, ["ignored/source.ts", "kept.ts"]);
  symlinkSync(join(root, "missing"), join(root, "ignored/broken-link"));
  const configs = configsFor(root, { ignored: ["ignored"] });
  assert.deepEqual(findFiles([root], configs), {
    files: [join(root, "kept.ts")],
    ignored: [],
  });
});
