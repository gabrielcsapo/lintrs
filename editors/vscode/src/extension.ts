// lintrs for VS Code and Cursor: starts `lintrs --lsp` once per workspace
// folder, because the server resolves eslint.config.* and lints relative to a
// single root (the first workspace folder it is initialized with).
import * as vscode from "vscode";
import {
  DidChangeConfigurationNotification,
  LanguageClient,
  RevealOutputChannelOn,
  State,
  type LanguageClientOptions,
  type ServerOptions,
} from "vscode-languageclient/node";

import { resolveExecutable } from "./resolve.ts";
import { buildLaunch } from "./server.ts";
import {
  normalizeSettings,
  RESTART_SETTINGS,
  serverSettings,
  type LintrsSettings,
} from "./settings.ts";

const FIX_ALL_KIND = vscode.CodeActionKind.SourceFixAll.append("lintrs");
const INSTALL_URL =
  "https://gabrielcsapo.github.io/lintrs/guide/getting-started";
const HIDE_NOT_FOUND_KEY = "lintrs.hideNotFoundWarning";

// Files whose changes can change lint results without the linted file
// changing; the server reloads its config on workspace/didChangeWatchedFiles.
const WATCHED_FILES =
  "**/{eslint.config.{js,mjs,cjs,ts,mts,cts},package.json,tsconfig*.json,jsconfig*.json,.gitignore,.eslintignore}";

type Status = "starting" | "running" | "error" | "notFound";

function readSettings(folder: vscode.WorkspaceFolder): LintrsSettings {
  const configuration = vscode.workspace.getConfiguration("lintrs", folder.uri);
  return normalizeSettings(key => configuration.get(key));
}

function folderSettings(folder: vscode.WorkspaceFolder) {
  return serverSettings(readSettings(folder), {
    name: folder.name,
    uri: folder.uri.toString(),
    fsPath: folder.uri.fsPath,
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One `lintrs --lsp` process and its client, for one workspace folder. */
class FolderServer {
  status: Status = "starting";
  /** Settles once the server is running or has failed to start. */
  started: Promise<void> = Promise.resolve();
  detail = "Starting the lintrs language server.";
  client: LanguageClient | undefined;
  private stopping = false;
  private readonly disposables: vscode.Disposable[] = [];

  readonly folder: vscode.WorkspaceFolder;
  private readonly host: Lintrs;

  constructor(folder: vscode.WorkspaceFolder, host: Lintrs) {
    this.folder = folder;
    this.host = host;
  }

  get key(): string {
    return this.folder.uri.toString();
  }

  /** True when `document` belongs to this folder and not a nested one. */
  owns(document: vscode.TextDocument): boolean {
    return (
      vscode.workspace.getWorkspaceFolder(document.uri)?.uri.toString() ===
      this.key
    );
  }

  private setStatus(status: Status, detail: string): void {
    this.status = status;
    this.detail = detail;
    this.host.updateStatusBar();
  }

  async start(): Promise<void> {
    const folderPath = this.folder.uri.fsPath;
    const settings = readSettings(this.folder);
    const resolved = resolveExecutable({
      folder: folderPath,
      setting: settings.path,
    });
    if (!resolved.found) {
      this.host.log(`[${this.folder.name}] ${resolved.reason}`);
      this.host.log(`  searched: ${resolved.searched.join(", ")}`);
      this.setStatus("notFound", resolved.reason);
      this.host.warnNotFound(this.folder, resolved.reason);
      return;
    }
    const launch = buildLaunch(resolved.command, settings, folderPath);
    if (!launch.ok) {
      this.host.log(`[${this.folder.name}] ${launch.reason}`);
      this.setStatus("error", launch.reason);
      return;
    }
    const { command, args, options } = launch.launch;
    this.host.log(
      `[${this.folder.name}] starting ${command} ${args.join(" ")} (from ${resolved.source}, cwd ${folderPath})`,
    );

    const watchers = [
      vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(this.folder, WATCHED_FILES),
      ),
    ];
    this.disposables.push(...watchers);

    const serverOptions: ServerOptions = { command, args, options };
    // A string pattern rather than a RelativePattern: the client converts
    // selectors to LSP filters, which only carry string globs.
    const pattern = `${folderPath.replaceAll("\\", "/")}/**/*`;
    const clientOptions: LanguageClientOptions = {
      documentSelector: settings.validate.map(language => ({
        scheme: "file",
        language,
        pattern,
      })),
      // Initializes the server with this folder only (rootUri and
      // workspaceFolders), which is the root it lints relative to.
      workspaceFolder: this.folder,
      diagnosticCollectionName: "lintrs",
      outputChannel: this.host.output,
      traceOutputChannel: this.host.output,
      revealOutputChannelOn: RevealOutputChannelOn.Never,
      initializationOptions: () => folderSettings(this.folder),
      synchronize: { fileEvents: watchers },
      initializationFailedHandler: error => {
        this.setStatus(
          "error",
          `The lintrs language server failed to initialize: ${errorMessage(error)}`,
        );
        return false;
      },
      middleware: {
        // A nested workspace folder's documents also match this folder's
        // glob; leave them to the nested folder's server.
        didOpen: (document, next) =>
          this.owns(document) ? next(document) : Promise.resolve(),
        workspace: {
          // Answer `workspace/configuration` for the `lintrs` section with
          // the same normalized object the server got at initialize.
          configuration: async (params, token, next) => {
            const result = await next(params, token);
            if (!Array.isArray(result)) return result;
            return params.items.map((item, index) => {
              if (item.section !== "lintrs") return result[index];
              const scope =
                item.scopeUri === undefined
                  ? undefined
                  : vscode.workspace.getWorkspaceFolder(
                      vscode.Uri.parse(item.scopeUri),
                    );
              return folderSettings(scope ?? this.folder);
            });
          },
        },
      },
    };

    const multiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
    const client = new LanguageClient(
      "lintrs",
      multiRoot ? `lintrs (${this.folder.name})` : "lintrs",
      serverOptions,
      clientOptions,
    );
    this.client = client;
    this.disposables.push(
      client.onDidChangeState(({ newState }) => {
        if (newState === State.Running) {
          const version = client.initializeResult?.serverInfo?.version;
          this.setStatus(
            "running",
            `lintrs${version ? ` ${version}` : ""} is linting ${this.folder.name} (${command}).`,
          );
        } else if (newState === State.Starting) {
          this.setStatus("starting", "Starting the lintrs language server.");
        } else if (!this.stopping) {
          this.setStatus(
            "error",
            "The lintrs language server stopped. See the lintrs output for details.",
          );
        }
      }),
    );
    try {
      await client.start();
    } catch (error) {
      this.host.log(`[${this.folder.name}] ${errorMessage(error)}`);
      if (!this.stopping)
        this.setStatus(
          "error",
          `The lintrs language server could not start: ${errorMessage(error)}`,
        );
    }
  }

  /** Pushes changed settings to the running server (push and pull models). */
  pushSettings(): void {
    if (this.client?.state !== State.Running) return;
    void this.client
      .sendNotification(DidChangeConfigurationNotification.type, {
        settings: folderSettings(this.folder),
      })
      .catch(error => this.host.log(errorMessage(error)));
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
    const client = this.client;
    this.client = undefined;
    if (client === undefined) return;
    try {
      await client.dispose(2000);
    } catch (error) {
      this.host.log(
        `[${this.folder.name}] stopping the server: ${errorMessage(error)}`,
      );
    }
  }
}

class Lintrs implements vscode.Disposable {
  readonly output = vscode.window.createOutputChannel("lintrs", {
    log: true,
  });
  private readonly statusBar = vscode.window.createStatusBarItem(
    "lintrs.status",
    vscode.StatusBarAlignment.Right,
    0,
  );
  private readonly servers = new Map<string, FolderServer>();
  private readonly disposables: vscode.Disposable[] = [];
  private warnedNotFound = false;
  private readonly context: vscode.ExtensionContext;

  constructor(context: vscode.ExtensionContext) {
    this.context = context;
    this.statusBar.name = "lintrs";
    this.statusBar.command = "lintrs.showOutputChannel";
    const packageJsonWatcher = vscode.workspace.createFileSystemWatcher(
      "**/package.json",
      false,
      false,
      true,
    );
    this.disposables.push(
      this.output,
      this.statusBar,
      packageJsonWatcher,
      vscode.commands.registerCommand("lintrs.restart", () => this.restart()),
      vscode.commands.registerCommand("lintrs.showOutputChannel", () =>
        this.output.show(),
      ),
      vscode.commands.registerCommand("lintrs.fixAll", () => this.fixAll()),
      vscode.workspace.onDidOpenTextDocument(document =>
        this.startFor(document),
      ),
      vscode.window.onDidChangeActiveTextEditor(() => this.updateStatusBar()),
      vscode.workspace.onDidChangeConfiguration(event =>
        this.onDidChangeConfiguration(event),
      ),
      vscode.workspace.onDidChangeWorkspaceFolders(event =>
        this.onDidChangeWorkspaceFolders(event),
      ),
      // Installing @lintrs/cli touches package.json: retry folders whose
      // executable was missing.
      packageJsonWatcher.onDidCreate(() => this.retryNotFound()),
      packageJsonWatcher.onDidChange(() => this.retryNotFound()),
    );
  }

  log(message: string): void {
    this.output.info(message);
  }

  /** Starts servers for the documents that are already open. */
  scan(): void {
    for (const document of vscode.workspace.textDocuments)
      this.startFor(document);
    this.updateStatusBar();
  }

  /** The workspace folder whose server should lint `document`, if any. */
  private folderFor(
    document: vscode.TextDocument,
  ): vscode.WorkspaceFolder | undefined {
    if (document.uri.scheme !== "file") return undefined;
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    if (folder === undefined) return undefined;
    const settings = readSettings(folder);
    if (!settings.enable || !settings.validate.includes(document.languageId))
      return undefined;
    return folder;
  }

  private startFor(document: vscode.TextDocument): void {
    const folder = this.folderFor(document);
    if (folder === undefined) return;
    const key = folder.uri.toString();
    if (this.servers.has(key)) return;
    const server = new FolderServer(folder, this);
    this.servers.set(key, server);
    this.updateStatusBar();
    server.started = server.start();
  }

  private async stopFolders(keys: string[]): Promise<void> {
    const stopping = keys.flatMap(key => {
      const server = this.servers.get(key);
      this.servers.delete(key);
      return server === undefined ? [] : [server.stop()];
    });
    await Promise.all(stopping);
  }

  async restart(): Promise<void> {
    this.warnedNotFound = false;
    await this.stopFolders([...this.servers.keys()]);
    this.log("restarting");
    this.scan();
  }

  private async retryNotFound(): Promise<void> {
    const keys = [...this.servers.values()]
      .filter(server => server.status === "notFound")
      .map(server => server.key);
    if (keys.length === 0) return;
    await this.stopFolders(keys);
    this.scan();
  }

  private async onDidChangeConfiguration(
    event: vscode.ConfigurationChangeEvent,
  ): Promise<void> {
    if (!event.affectsConfiguration("lintrs")) return;
    const restart: string[] = [];
    for (const server of this.servers.values()) {
      const scope = server.folder.uri;
      if (
        RESTART_SETTINGS.some(name =>
          event.affectsConfiguration(`lintrs.${name}`, scope),
        )
      )
        restart.push(server.key);
      else if (event.affectsConfiguration("lintrs", scope))
        server.pushSettings();
    }
    await this.stopFolders(restart);
    // `enable` or `validate` may now cover documents in other folders.
    this.scan();
  }

  private async onDidChangeWorkspaceFolders(
    event: vscode.WorkspaceFoldersChangeEvent,
  ): Promise<void> {
    await this.stopFolders(event.removed.map(folder => folder.uri.toString()));
    this.scan();
  }

  warnNotFound(folder: vscode.WorkspaceFolder, reason: string): void {
    if (
      this.warnedNotFound ||
      this.context.workspaceState.get(HIDE_NOT_FOUND_KEY) === true
    )
      return;
    this.warnedNotFound = true;
    const install = "Install @lintrs/cli";
    const settings = "Open Settings";
    const hide = "Don't Show Again";
    void vscode.window
      .showWarningMessage(
        `lintrs is not linting "${folder.name}": ${reason}`,
        install,
        settings,
        hide,
      )
      .then(choice => {
        if (choice === install)
          void vscode.env.openExternal(vscode.Uri.parse(INSTALL_URL));
        else if (choice === settings)
          void vscode.commands.executeCommand(
            "workbench.action.openSettings",
            "lintrs.path",
          );
        else if (choice === hide)
          void this.context.workspaceState.update(HIDE_NOT_FOUND_KEY, true);
      });
  }

  updateStatusBar(): void {
    const document = vscode.window.activeTextEditor?.document;
    const folder = document && this.folderFor(document);
    const server = folder && this.servers.get(folder.uri.toString());
    if (server === undefined) {
      this.statusBar.hide();
      return;
    }
    const icon = {
      starting: "$(sync~spin)",
      running: "$(check)",
      error: "$(error)",
      notFound: "$(warning)",
    }[server.status];
    this.statusBar.text = `${icon} lintrs`;
    this.statusBar.tooltip = `${server.detail}\nClick to show the lintrs output.`;
    this.statusBar.backgroundColor =
      server.status === "error"
        ? new vscode.ThemeColor("statusBarItem.errorBackground")
        : server.status === "notFound"
          ? new vscode.ThemeColor("statusBarItem.warningBackground")
          : undefined;
    this.statusBar.show();
  }

  /** Waits for the server of `document`'s folder to finish starting. */
  private async whenStarted(document: vscode.TextDocument): Promise<void> {
    const folder = this.folderFor(document);
    if (folder === undefined) return;
    this.startFor(document);
    await this.servers.get(folder.uri.toString())?.started;
  }

  private async fixAll(): Promise<void> {
    const document = vscode.window.activeTextEditor?.document;
    if (document === undefined) return;
    // The server's code action provider is only registered once it runs.
    await this.whenStarted(document);
    await fixAll(document);
  }

  async stopAll(): Promise<void> {
    await this.stopFolders([...this.servers.keys()]);
  }

  dispose(): void {
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
  }
}

function isCancellation(error: unknown): boolean {
  return error instanceof Error && error.name === "Canceled";
}

/**
 * The `source.fixAll.lintrs` actions for `range`. The editor cancels a code
 * action computation when it is superseded (for example while the window is
 * still restoring); the command was asked for explicitly, so compute again.
 */
async function requestCodeActions(
  uri: vscode.Uri,
  range: vscode.Range,
): Promise<Array<vscode.CodeAction | vscode.Command> | undefined> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await vscode.commands.executeCommand<
        Array<vscode.CodeAction | vscode.Command> | undefined
      >("vscode.executeCodeActionProvider", uri, range, FIX_ALL_KIND.value);
    } catch (error) {
      if (attempt >= 3 || !isCancellation(error)) throw error;
    }
  }
}

/** Runs the server's `source.fixAll.lintrs` action on `document`. */
async function fixAll(document: vscode.TextDocument): Promise<void> {
  const range = document.validateRange(
    new vscode.Range(0, 0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
  );
  const actions = await requestCodeActions(document.uri, range);
  // Commands (no `kind`) and other providers' actions are skipped; with
  // nested workspace folders only the owning server returns an action.
  const fix = actions?.find(
    (candidate): candidate is vscode.CodeAction =>
      "kind" in candidate &&
      candidate.kind !== undefined &&
      FIX_ALL_KIND.contains(candidate.kind),
  );
  if (fix === undefined) {
    void vscode.window.setStatusBarMessage(
      "lintrs: no auto-fixable problems",
      3000,
    );
    return;
  }
  if (fix.edit !== undefined) await vscode.workspace.applyEdit(fix.edit);
  if (fix.command !== undefined)
    await vscode.commands.executeCommand(
      fix.command.command,
      ...(fix.command.arguments ?? []),
    );
}

let extension: Lintrs | undefined;

export function activate(context: vscode.ExtensionContext): void {
  extension = new Lintrs(context);
  context.subscriptions.push(extension);
  extension.scan();
}

export async function deactivate(): Promise<void> {
  await extension?.stopAll();
  extension = undefined;
}
