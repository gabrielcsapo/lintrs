# lintrs for VS Code and Cursor

Shows [lintrs](https://gabrielcsapo.github.io/lintrs/) problems in the editor
as you type, with quick fixes, suggestions and fix-all on save. lintrs runs the
rules in your existing `eslint.config.*`, so this extension replaces the ESLint
extension for projects linted with lintrs.

The extension starts one `lintrs --lsp`, the language server built into the
lintrs CLI, for the whole window. Each file uses the nearest
`eslint.config.*` in its directory or above, as ESLint's config lookup does,
so monorepo packages and multi-root workspaces need no setup. See
[Editor integration (`--lsp`)](https://gabrielcsapo.github.io/lintrs/reference/cli#editor-integration)
for what the server does.

## Requirements

- lintrs with `--lsp` support, installed in the project:

  ```sh
  npm i -D @lintrs/cli
  ```

  or on `PATH`, or configured with `lintrs.path`.

- Node.js 24 or newer on `PATH` (or set `lintrs.runtime`).

## Install

Each [GitHub release](https://github.com/gabrielcsapo/lintrs/releases)
carries the extension as `lintrs-vscode.vsix`. Install the latest:

```sh
curl -fsSLo lintrs-vscode.vsix https://github.com/gabrielcsapo/lintrs/releases/latest/download/lintrs-vscode.vsix
code --install-extension lintrs-vscode.vsix
# Cursor: cursor --install-extension lintrs-vscode.vsix
```

It is not on a marketplace, so it does not update itself: run the same
commands again to update. To build it from a checkout of the lintrs
repository instead:

```sh
cd editors/vscode
npm ci
npm run package          # writes vscode-lintrs-<version>.vsix
code --install-extension vscode-lintrs-*.vsix
```

Or run **Extensions: Install from VSIX...** from the command palette.

## Finding lintrs

The extension starts the first of these it finds, looking at each workspace
folder in order (or, in a window without folders, at the opened file's
directory):

1. `lintrs.path`, if set: an absolute path, a path relative to the workspace
   folder, or a command name looked up on `PATH`. If it does not resolve, the
   extension reports that and does not fall back.
2. `node_modules/.bin/lintrs` in the folder or the nearest parent folder that
   has one (the `@lintrs/cli` launcher).
3. `lintrs` on `PATH`.

One server lints every folder. When folders resolve different lintrs
installs, the first one is used and the others are logged to the lintrs
output.

If none exists, the status bar item turns yellow and a notification links to
the install instructions. Installing `@lintrs/cli` (which changes
`package.json`) or running **lintrs: Restart Language Server** retries.

## Fix on save

Add this to your settings (user, workspace or `.vscode/settings.json`):

```jsonc
{
  "editor.codeActionsOnSave": {
    "source.fixAll.lintrs": "explicit",
  },
}
```

`"source.fixAll": "explicit"` also runs lintrs's fixes, together with every
other extension's fix-all action. `lintrs.codeActionsOnSave.mode` picks what
gets fixed.

## Settings

| Setting                         | Default                   | Description                                                                                                     |
| ------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `lintrs.enable`                 | `true`                    | Lint files in this workspace folder.                                                                            |
| `lintrs.path`                   | `null`                    | The `lintrs` executable (see [Finding lintrs](#finding-lintrs)).                                                |
| `lintrs.runtime`                | `null`                    | A `node` executable (Node.js 24+); its directory is put first on the server's `PATH`.                           |
| `lintrs.config`                 | `null`                    | A config file for every file instead of lookup, relative to the file's workspace folder (like `--config`).      |
| `lintrs.validate`               | JS, JSX, TS, TSX, GraphQL | Language ids lintrs lints (`javascript`, `javascriptreact`, `typescript`, `typescriptreact`, `graphql`).        |
| `lintrs.quiet`                  | `false`                   | Report and fix errors only (`--quiet`).                                                                         |
| `lintrs.run`                    | `"onType"`                | `"onType"`, or `"onSave"` to lint when a file is opened or saved.                                               |
| `lintrs.codeActionsOnSave.mode` | `"all"`                   | `"all"` gives the result of `lintrs --fix`; `"problems"` applies the current problems' fixes once, as ESLint's. |
| `lintrs.trace.server`           | `"off"`                   | `"messages"` or `"verbose"` logs the LSP traffic to the lintrs output channel.                                  |

Every setting except `path`, `runtime` and `trace.server` can differ per
workspace folder. Changing `path`, `runtime` or `validate` restarts the
server; every other change applies to the running server.

The server receives the settings as `initializationOptions` (the global
`lintrs` settings), in `workspace/didChangeConfiguration` (`settings.lintrs`)
and as the answer to `workspace/configuration` requests for the `lintrs`
section, globally and per workspace folder.

## Commands

- **lintrs: Fix all auto-fixable Problems** (`lintrs.fixAll`): fixes the
  active file with the server's `lintrs.applyAllFixes` command, the same
  result as `lintrs --fix`.
- **lintrs: Restart Language Server** (`lintrs.restart`): restarts the server
  and looks for the executable again.
- **lintrs: Show Output Channel** (`lintrs.showOutputChannel`): server logs,
  config errors and (with `lintrs.trace.server`) LSP traffic. Clicking the
  status bar item does the same.

Quick fixes also offer **Disable _rule_ for this line / the entire file** and
**Show documentation for _rule_**.

## Multi-root workspaces

One server lints every workspace folder, started when the first file it lints
is opened. Workspace folders added or removed later are passed on to it. Each
file uses its nearest config, and its folder's `lintrs.*` settings.

## Migrating from the ESLint extension

Disable the ESLint extension for the workspace (**Extensions** view, ESLint,
**Disable (Workspace)**) so problems are not reported twice, then map its
settings:

| ESLint extension                                       | lintrs                          |
| ------------------------------------------------------ | ------------------------------- |
| `eslint.enable`                                        | `lintrs.enable`                 |
| `eslint.validate`                                      | `lintrs.validate`               |
| `eslint.run`                                           | `lintrs.run`                    |
| `eslint.quiet`                                         | `lintrs.quiet`                  |
| `eslint.options.overrideConfigFile`                    | `lintrs.config`                 |
| `eslint.runtime`                                       | `lintrs.runtime`                |
| `eslint.codeActionsOnSave.mode`                        | `lintrs.codeActionsOnSave.mode` |
| `eslint.trace.server`                                  | `lintrs.trace.server`           |
| `"source.fixAll.eslint"` in `editor.codeActionsOnSave` | `"source.fixAll.lintrs"`        |

`eslint.workingDirectories` is not needed: each file already uses the nearest
`eslint.config.*` in its directory or above, with that config's directory as
the base for its patterns.

## Workspace trust

The extension runs the workspace's own `lintrs` and `eslint.config.*`, so it is
disabled in untrusted (Restricted Mode) workspaces.

## Development

```sh
npm ci
npm run build        # bundle to out/extension.js (esbuild)
npm run typecheck
npm test             # unit tests, a bundle smoke test, and an end-to-end
                     # test against target/lintrs-native/bin/lintrs if built
npm run package      # typecheck, production bundle, vsce package

# Runs test/integration/suite.cjs in a real VS Code (downloaded, or
# VSCODE_EXECUTABLE) against a multi-root fixture; needs a display.
VSCODE_EXECUTABLE="/Applications/Visual Studio Code.app/Contents/MacOS/Code" \
  npm run test:integration
```

Press F5 with `editors/vscode` open in VS Code to start an Extension
Development Host.
