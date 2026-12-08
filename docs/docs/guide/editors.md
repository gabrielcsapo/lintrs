---
description: Live lintrs diagnostics, quick fixes and fix-on-save in VS Code, Cursor, Neovim, Zed and Helix.
---

# Editor integration

`lintrs --lsp` runs lintrs as a [Language Server Protocol](https://microsoft.github.io/language-server-protocol/)
server over stdio. Editors get the same results as the CLI, for unsaved
buffers too:

- diagnostics as you type, with the rule id as the diagnostic code and a link
  to the rule's documentation
- quick fixes: a problem's autofix and suggestions, disabling a rule for a
  line or a file, and removing unused `eslint-disable` directives
- a `source.fixAll.lintrs` code action, for fix on save, that gives the same
  text as `lintrs --fix`
- a `lintrs.applyAllFixes` command (`workspace/executeCommand` with
  arguments `[{ uri }]`) that fixes a document through `workspace/applyEdit`

Each file uses the nearest `eslint.config.{js,mjs,cjs,ts,mts,cts}` in its
directory or above, as ESLint's config lookup does, and its patterns resolve
from that config's directory. One server handles any number of workspace
folders, monorepo packages with their own configs, and a workspace opened
below its config. The `config` setting (or `--config`) uses one config for
every file instead. See
[Editor integration (`--lsp`)](../reference/cli#editor-integration) in the
CLI reference for the settings the server reads and everything it provides.

Install lintrs in the project first ([Install and run](./getting-started)):

```sh
npm i -D @lintrs/cli
```

## VS Code and Cursor

The lintrs extension lives in
[`editors/vscode`](https://github.com/gabrielcsapo/lintrs/tree/main/editors/vscode).
Each [GitHub release](https://github.com/gabrielcsapo/lintrs/releases)
carries it as `lintrs-vscode.vsix`, with the release's version. Install the
latest:

```sh
curl -fsSLo lintrs-vscode.vsix https://github.com/gabrielcsapo/lintrs/releases/latest/download/lintrs-vscode.vsix
code --install-extension lintrs-vscode.vsix     # VS Code
cursor --install-extension lintrs-vscode.vsix   # Cursor
```

Or run **Extensions: Install from VSIX...** from the command palette. The
extension is not on a marketplace, so it does not update itself: run the same
commands again to update. To build it from a checkout instead:

```sh
cd editors/vscode
npm ci
npm run package          # writes vscode-lintrs-<version>.vsix
code --install-extension vscode-lintrs-*.vsix
```

The extension starts one `lintrs --lsp` for the window once a JavaScript,
TypeScript or GraphQL file is open. It uses `lintrs.path` if set, otherwise
the nearest `node_modules/.bin/lintrs` of the first workspace folder that has
one, otherwise `lintrs` on `PATH`. The status bar item shows whether the
server is running and opens the lintrs output when clicked.

### Fix on save

```jsonc
// .vscode/settings.json
{
  "editor.codeActionsOnSave": {
    "source.fixAll.lintrs": "explicit",
  },
}
```

`lintrs.codeActionsOnSave.mode` picks what is fixed: `"all"` (the result of
`lintrs --fix`) or `"problems"` (the current problems' fixes, applied once).
**lintrs: Fix all auto-fixable Problems** fixes the active file on demand
with `lintrs.applyAllFixes`.

### Settings

| Setting                         | Default                   | Description                                                        |
| ------------------------------- | ------------------------- | ------------------------------------------------------------------ |
| `lintrs.enable`                 | `true`                    | Lint files in this workspace folder.                               |
| `lintrs.path`                   | `null`                    | The `lintrs` executable: a path or a command name on `PATH`.       |
| `lintrs.runtime`                | `null`                    | A Node.js 24+ `node` executable to run lintrs with.                |
| `lintrs.config`                 | `null`                    | One config file for every file instead of lookup, like `--config`. |
| `lintrs.validate`               | JS, JSX, TS, TSX, GraphQL | Language ids lintrs lints.                                         |
| `lintrs.quiet`                  | `false`                   | Report and fix errors only.                                        |
| `lintrs.run`                    | `"onType"`                | `"onType"`, or `"onSave"` to lint when a file is opened or saved.  |
| `lintrs.codeActionsOnSave.mode` | `"all"`                   | What `source.fixAll.lintrs` fixes: `"all"` or `"problems"`.        |
| `lintrs.trace.server`           | `"off"`                   | Log LSP traffic to the lintrs output channel.                      |

Settings other than `path`, `runtime` and `trace.server` can differ per
workspace folder; the server reads them per folder with
`workspace/configuration`.

### Migrating from the ESLint extension

1. Disable the ESLint extension for the workspace: in the Extensions view,
   open ESLint and choose **Disable (Workspace)**. Otherwise every problem is
   reported twice.
2. Rename the settings:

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

3. `eslint.workingDirectories` is not needed: each file already uses its
   nearest config, with that config's directory as the base for its patterns.

Your `eslint.config.*` stays as it is.

## Neovim

Neovim 0.11 or newer can define the server with `vim.lsp.config`, without
plugins. This prefers the project's `node_modules/.bin/lintrs`. The root only
decides which install runs and the workspace folder settings apply to; each
file still uses its nearest config.

```lua
-- ~/.config/nvim/init.lua (or lsp/lintrs.lua, returning the table)
local root_markers = { "package-lock.json", "pnpm-lock.yaml", "yarn.lock", ".git" }

vim.lsp.config("lintrs", {
  cmd = function(dispatchers)
    local root = vim.fs.root(0, root_markers) or vim.fn.getcwd()
    local bin = vim.fs.joinpath(root, "node_modules", ".bin", "lintrs")
    if vim.fn.executable(bin) ~= 1 then bin = "lintrs" end
    return vim.lsp.rpc.start({ bin, "--lsp" }, dispatchers, { cwd = root })
  end,
  filetypes = {
    "javascript", "javascriptreact", "typescript", "typescriptreact", "graphql",
  },
  root_markers = root_markers,
  -- Optional: the server's settings (enable, run, validate, quiet, config,
  -- codeActionsOnSave = { mode }), as the VS Code extension sends them.
  init_options = { run = "onType" },
})
vim.lsp.enable("lintrs")
```

To use one config file for every file, set `config` in `init_options`
(relative to the workspace folder) or add `"--config", "path/to/eslint.config.mjs"` after `"--lsp"`.

With nvim-lspconfig on older Neovim versions, register it as a custom server:

```lua
local lspconfig = require("lspconfig")
local configs = require("lspconfig.configs")

if not configs.lintrs then
  configs.lintrs = {
    default_config = {
      cmd = { "lintrs", "--lsp" },
      filetypes = {
        "javascript", "javascriptreact", "typescript", "typescriptreact", "graphql",
      },
      root_dir = lspconfig.util.root_pattern(
        "package-lock.json", "pnpm-lock.yaml", "yarn.lock", ".git"
      ),
    },
    on_new_config = function(config, root_dir)
      local bin = root_dir .. "/node_modules/.bin/lintrs"
      if vim.fn.executable(bin) == 1 then config.cmd = { bin, "--lsp" } end
      config.cmd_cwd = root_dir
    end,
  }
end
lspconfig.lintrs.setup({})
```

### Fix on save in Neovim

Request the `source.fixAll.lintrs` action before each write and apply it
synchronously (Neovim 0.11+). Its edit gives the same text as
`lintrs --fix`:

```lua
vim.api.nvim_create_autocmd("BufWritePre", {
  callback = function(args)
    local client = vim.lsp.get_clients({ bufnr = args.buf, name = "lintrs" })[1]
    if not client then return end
    local params = {
      textDocument = vim.lsp.util.make_text_document_params(args.buf),
      range = {
        start = { line = 0, character = 0 },
        ["end"] = { line = vim.api.nvim_buf_line_count(args.buf), character = 0 },
      },
      context = { only = { "source.fixAll.lintrs" }, diagnostics = {} },
    }
    local response = client:request_sync("textDocument/codeAction", params, 3000, args.buf)
    for _, action in ipairs(response and response.result or {}) do
      if action.edit then
        vim.lsp.util.apply_workspace_edit(action.edit, client.offset_encoding)
      end
    end
  end,
})
```

To fix the current buffer on demand, run the server's `lintrs.applyAllFixes`
command; the server applies the fixes with `workspace/applyEdit`:

```lua
vim.api.nvim_create_user_command("LintrsFixAll", function()
  local bufnr = vim.api.nvim_get_current_buf()
  local client = vim.lsp.get_clients({ bufnr = bufnr, name = "lintrs" })[1]
  if not client then return end
  client:request("workspace/executeCommand", {
    command = "lintrs.applyAllFixes",
    arguments = { { uri = vim.uri_from_bufnr(bufnr) } },
  }, nil, bufnr)
end, {})
```

## Helix

Add the server to `languages.toml` (`~/.config/helix/languages.toml`, or
`.helix/languages.toml` in the project) and list it for each language next to
the language's usual server. Helix runs `lintrs` from `PATH`, so either install
it globally or point `command` at the project's `node_modules/.bin/lintrs`.
`roots` only picks the workspace root; each file still uses its nearest
config.

```toml
[language-server.lintrs]
command = "lintrs"
args = ["--lsp"]
# The server's settings, sent as initializationOptions.
config = { run = "onType" }

[[language]]
name = "javascript"
roots = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock"]
language-servers = ["typescript-language-server", "lintrs"]

[[language]]
name = "typescript"
roots = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock"]
language-servers = ["typescript-language-server", "lintrs"]

[[language]]
name = "tsx"
roots = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock"]
language-servers = ["typescript-language-server", "lintrs"]

[[language]]
name = "jsx"
roots = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock"]
language-servers = ["typescript-language-server", "lintrs"]
```

Diagnostics and code actions from all servers are merged, so lintrs quick
fixes, including **Fix all auto-fixable problems**, appear in the code action
menu (`space a`). Helix has no setting to run code actions on save, so
`source.fixAll.lintrs` cannot run on save there; fix from the code action
menu, or run `lintrs --fix` before committing. `lintrs.applyAllFixes` needs
the document as its argument (`[{ uri }]`), so it suits editors whose command
invocation can pass one.

## Zed

Zed only starts language servers that a Zed extension registers, and lintrs
does not have a Zed extension yet. Until it does, use the CLI (or a
`--fix` task) in Zed. Language server settings such as
`lsp.<server>.binary`, `initialization_options` and `settings` in Zed's
`settings.json` only configure servers an extension already provides.

## Other editors

Any editor with a generic LSP client can run lintrs: start one `lintrs --lsp`
over stdio, attach it to JavaScript, TypeScript and GraphQL buffers, request
`source.fixAll.lintrs` code actions to fix a whole file (for example before
saving), or run `lintrs.applyAllFixes` with `[{ uri }]`. The
[CLI reference](../reference/cli#editor-integration) lists the settings and
capabilities.
