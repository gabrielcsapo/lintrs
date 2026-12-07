# lintrs for VS Code and Cursor

Shows [lintrs](https://gabrielcsapo.github.io/lintrs/) problems in the editor
as you type, with quick fixes, suggestions and fix-all on save. lintrs runs the
rules in your existing `eslint.config.*`, so this extension replaces the ESLint
extension for projects linted with lintrs.

The extension starts `lintrs --lsp`, the language server built into the
lintrs CLI, once per workspace folder.

## Requirements

- lintrs with `--lsp` support, installed in the project:

  ```sh
  npm i -D @lintrs/cli
  ```

  or on `PATH`, or configured with `lintrs.path`.

- Node.js 24 or newer on `PATH` (or set `lintrs.runtime`).

## Install

The extension is not on a marketplace yet. Build the `.vsix` from a checkout
of the lintrs repository and install it:

```sh
cd editors/vscode
npm ci
npm run package          # writes vscode-lintrs-<version>.vsix
code --install-extension vscode-lintrs-*.vsix
# Cursor: cursor --install-extension vscode-lintrs-*.vsix
```

Or run **Extensions: Install from VSIX...** from the command palette.

## Finding lintrs

For each workspace folder the extension uses the first of:

1. `lintrs.path`, if set: an absolute path, a path relative to the workspace
   folder, or a command name looked up on `PATH`. If it does not resolve, the
   extension reports that and does not fall back.
2. `node_modules/.bin/lintrs` in the workspace folder or the nearest parent
   folder that has one (the `@lintrs/cli` launcher).
3. `lintrs` on `PATH`.

If none exists, the status bar item turns yellow and a notification links to
the install instructions. Installing `@lintrs/cli` (which changes
`package.json`) or running **lintrs: Restart Language Server** retries.

The server runs with the workspace folder as its working directory and finds
`eslint.config.{mjs,js,cjs}` there, unless `lintrs.config` is set.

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
other extension's fix-all action.

## Settings

| Setting                         | Default                                                                         | Description                                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `lintrs.enable`                 | `true`                                                                          | Lint files in this workspace folder.                                                                              |
| `lintrs.path`                   | `null`                                                                          | The `lintrs` executable (see [Finding lintrs](#finding-lintrs)).                                                  |
| `lintrs.runtime`                | `null`                                                                          | A `node` executable (Node.js 24+); its directory is put first on the server's `PATH`.                             |
| `lintrs.config`                 | `null`                                                                          | Config file, passed as `--config`. Relative paths resolve against the workspace folder.                           |
| `lintrs.validate`               | `["javascript", "javascriptreact", "typescript", "typescriptreact", "graphql"]` | Language ids sent to lintrs. Files must also match your config.                                                   |
| `lintrs.quiet`                  | `false`                                                                         | Report errors only (`--quiet`).                                                                                   |
| `lintrs.run`                    | `"onType"`                                                                      | `"onType"` or `"onSave"`. Forwarded to the server.                                                                |
| `lintrs.codeActionsOnSave.mode` | `"all"`                                                                         | `"all"` fixes every auto-fixable problem; `"problems"` only the ones currently reported. Forwarded to the server. |
| `lintrs.trace.server`           | `"off"`                                                                         | `"messages"` or `"verbose"` logs the LSP traffic to the lintrs output channel.                                    |

Changing `enable`, `path`, `runtime`, `config`, `quiet` or `validate` restarts
the folder's server. Every other change is sent to the running server.

The server receives the settings in three ways, so it can use whichever it
supports: as `initializationOptions`, in `workspace/didChangeConfiguration`
notifications (`{ settings: {...} }`), and as the answer to
`workspace/configuration` requests for the `lintrs` section. All three carry
the same object: the settings above, with `config` resolved to an absolute
path, plus `workspaceFolder: { name, uri }`. `run` and
`codeActionsOnSave.mode` only take effect once the server implements them.

## Commands

- **lintrs: Fix all auto-fixable Problems** (`lintrs.fixAll`): applies the
  `source.fixAll.lintrs` action to the active file.
- **lintrs: Restart Language Server** (`lintrs.restart`): restarts every
  folder's server and looks for the executable again.
- **lintrs: Show Output Channel** (`lintrs.showOutputChannel`): server logs,
  config errors and (with `lintrs.trace.server`) LSP traffic. Clicking the
  status bar item does the same.

## Multi-root workspaces

Each workspace folder gets its own `lintrs --lsp` process, started when the
first file it lints is opened. The server lints relative to one root folder,
the one it is initialized with, so every folder gets its own executable,
config and settings. When folders are nested, a file belongs to the innermost
folder.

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

`eslint.workingDirectories` has no equivalent: add each package as a workspace
folder instead.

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
