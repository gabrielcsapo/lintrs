---
description: Live lintrs diagnostics, quick fixes and fix-on-save in VS Code, Cursor, Neovim, Zed and Helix.
---

# Editor integration

`lintrs --lsp` runs lintrs as a [Language Server Protocol](https://microsoft.github.io/language-server-protocol/)
server over stdio. Editors get the same results as the CLI, for unsaved
buffers too:

- diagnostics as you type, with the rule id as the diagnostic code
- quick fixes for autofixable problems and for rule suggestions
- a `source.fixAll.lintrs` code action that applies every autofix in the file

The server lints relative to its workspace folder (the root it is
initialized with) and loads `eslint.config.{mjs,js,cjs}` from it, or the file
given with `--config`. Start one server per project root. It accepts the same
startup flags as the CLI where they make sense: `-c`/`--config`, `--quiet`,
`--require-native` and `--cache-dir`.

Install lintrs in the project first ([Install and run](./getting-started)):

```sh
npm i -D @lintrs/cli
```

## VS Code and Cursor

The lintrs extension lives in
[`editors/vscode`](https://github.com/gabrielcsapo/lintrs/tree/main/editors/vscode).
It is not on a marketplace yet; build and install the `.vsix`:

```sh
git clone https://github.com/gabrielcsapo/lintrs
cd lintrs/editors/vscode
npm ci
npm run package
code --install-extension vscode-lintrs-*.vsix     # VS Code
cursor --install-extension vscode-lintrs-*.vsix   # Cursor
```

The extension starts `lintrs --lsp` for each workspace folder with a
JavaScript, TypeScript or GraphQL file open. It uses `lintrs.path` if set,
otherwise the nearest `node_modules/.bin/lintrs`, otherwise `lintrs` on
`PATH`. The status bar item shows whether the server is running and opens the
lintrs output when clicked.

### Fix on save

```jsonc
// .vscode/settings.json
{
  "editor.codeActionsOnSave": {
    "source.fixAll.lintrs": "explicit",
  },
}
```

**lintrs: Fix all auto-fixable Problems** does the same on demand.

### Settings

| Setting                         | Default                   | Description                                                     |
| ------------------------------- | ------------------------- | --------------------------------------------------------------- |
| `lintrs.enable`                 | `true`                    | Lint files in this workspace folder.                            |
| `lintrs.path`                   | `null`                    | The `lintrs` executable: a path or a command name on `PATH`.    |
| `lintrs.runtime`                | `null`                    | A Node.js 24+ `node` executable to run lintrs with.             |
| `lintrs.config`                 | `null`                    | Config file passed as `--config`.                               |
| `lintrs.validate`               | JS, JSX, TS, TSX, GraphQL | Language ids sent to lintrs.                                    |
| `lintrs.quiet`                  | `false`                   | Report errors only.                                             |
| `lintrs.run`                    | `"onType"`                | `"onType"` or `"onSave"`.                                       |
| `lintrs.codeActionsOnSave.mode` | `"all"`                   | `"all"` or `"problems"` (only the problems currently reported). |
| `lintrs.trace.server`           | `"off"`                   | Log LSP traffic to the lintrs output channel.                   |

The extension passes its settings to the server as `initializationOptions`,
in `workspace/didChangeConfiguration` and in answers to
`workspace/configuration` requests for the `lintrs` section. `lintrs.run` and
`lintrs.codeActionsOnSave.mode` apply once the server supports them.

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

3. `eslint.workingDirectories` has no equivalent. Open each package as a
   workspace folder instead; each folder gets its own server.

Your `eslint.config.*` stays as it is.

## Neovim

Neovim 0.11 or newer can define the server with `vim.lsp.config`, without
plugins. This prefers the project's `node_modules/.bin/lintrs` and runs the
server in the project root:

```lua
-- ~/.config/nvim/init.lua (or lsp/lintrs.lua, returning the table)
local root_markers = {
  "eslint.config.mjs", "eslint.config.js", "eslint.config.cjs",
  "eslint.config.ts", "eslint.config.mts", "eslint.config.cts",
  "package.json", ".git",
}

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
  -- Optional: the same settings object the VS Code extension sends.
  init_options = { quiet = false },
})
vim.lsp.enable("lintrs")
```

To pass a config file, add `"--config", "path/to/eslint.config.mjs"` after
`"--lsp"`.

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
        "eslint.config.mjs", "eslint.config.js", "eslint.config.cjs",
        "eslint.config.ts", "package.json", ".git"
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
synchronously (Neovim 0.11+):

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

## Helix

Add the server to `languages.toml` (`~/.config/helix/languages.toml`, or
`.helix/languages.toml` in the project) and list it for each language next to
the language's usual server. Helix runs `lintrs` from `PATH`, so either install
it globally or point `command` at the project's `node_modules/.bin/lintrs`.

```toml
[language-server.lintrs]
command = "lintrs"
args = ["--lsp"]
# Sent as initializationOptions.
config = { quiet = false }

[[language]]
name = "javascript"
roots = ["eslint.config.mjs", "eslint.config.js", "eslint.config.cjs", "package.json"]
language-servers = ["typescript-language-server", "lintrs"]

[[language]]
name = "typescript"
roots = ["eslint.config.mjs", "eslint.config.js", "eslint.config.cjs", "package.json"]
language-servers = ["typescript-language-server", "lintrs"]

[[language]]
name = "tsx"
roots = ["eslint.config.mjs", "eslint.config.js", "eslint.config.cjs", "package.json"]
language-servers = ["typescript-language-server", "lintrs"]

[[language]]
name = "jsx"
roots = ["eslint.config.mjs", "eslint.config.js", "eslint.config.cjs", "package.json"]
language-servers = ["typescript-language-server", "lintrs"]
```

Diagnostics and code actions from all servers are merged, so lintrs quick
fixes and **Fix all auto-fixable lintrs problems** appear in the code action
menu (`space a`). Helix has no setting to run code actions on save.

## Zed

Zed only starts language servers that a Zed extension registers, and lintrs
does not have a Zed extension yet. Until it does, use the CLI (or a
`--fix` task) in Zed. Language server settings such as
`lsp.<server>.binary`, `initialization_options` and `settings` in Zed's
`settings.json` only configure servers an extension already provides.

## Other editors

Any editor with a generic LSP client can run lintrs: start `lintrs --lsp` over
stdio in the project root, attach it to JavaScript, TypeScript and GraphQL
buffers, and request `source.fixAll.lintrs` code actions to fix a whole file.
