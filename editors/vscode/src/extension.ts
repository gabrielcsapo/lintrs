// lintrs for VS Code and Cursor: one `lintrs --lsp` for the whole window, as
// vscode-eslint runs one server. The server handles every workspace folder
// (and didChangeWorkspaceFolders) itself, finds each document's nearest
// eslint.config.*, and reads its settings per workspace folder.
import { dirname } from "node:path";

import * as vscode from "vscode";
import {
  DidChangeConfigurationNotification,
  LanguageClient,
  RevealOutputChannelOn,
  State,
  type LanguageClientOptions,
  type ServerOptions,
} from "vscode-languageclient/node";

import { resolveForWorkspace } from "./resolve.ts";
import { buildLaunch } from "./server.ts";
import {
  DEFAULT_VALIDATE,
  normalizeSettings,
  RESTART_SETTINGS,
  serverSettings,
  type LintrsSettings,
} from "./settings.ts";

const FIX_ALL_KIND = vscode.CodeActionKind.SourceFixAll.append("lintrs");
const APPLY_ALL_FIXES = "lintrs.applyAllFixes";
const INSTALL_URL =
  "https://gabrielcsapo.github.io/lintrs/guide/getting-started";
const HIDE_NOT_FOUND_KEY = "lintrs.hideNotFoundWarning";

// Files whose changes can change lint results without the linted file
// changing; the server reloads configs on workspace/didChangeWatchedFiles.
const WATCHED_FILES =
  "**/{eslint.config.{js,mjs,cjs,ts,mts,cts},package.json,tsconfig*.json,jsconfig*.json,.gitignore,.eslintignore}";

type Status = "stopped" | "starting" | "running" | "error" | "notFound";

function readSettings(scope?: vscode.Uri): LintrsSettings {
  const configuration = vscode.workspace.getConfiguration("lintrs", scope);
  return normalizeSettings(key => configuration.get(key));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isCancellation(error: unknown): boolean {
  return error instanceof Error && error.name === "Canceled";
}

/**
 * Where to look for the executable: the workspace folders in order, or the
 * directory of `document` in a window without folders.
 */
function resolutionRoots(document: vscode.TextDocument): {
  paths: string[];
  scopes: Array<vscode.Uri | undefined>;
} {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length > 0)
    return {
      paths: folders.map(folder => folder.uri.fsPath),
      scopes: folders.map(folder => folder.uri),
    };
  return { paths: [dirname(document.uri.fsPath)], scopes: [undefined] };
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
  private readonly disposables: vscode.Disposable[] = [];
  private readonly context: vscode.ExtensionContext;
  private client: LanguageClient | undefined;
  private readonly clientDisposables: vscode.Disposable[] = [];
  private status: Status = "stopped";
  private detail = "";
  /** Settles once the server is running or has failed to start. */
  private started: Promise<void> | undefined;
  private stopping = false;
  private warnedNotFound = false;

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
      // The client forwards folder changes to the server; a new folder may
      // hold the first document lintrs lints.
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.scan()),
      // Installing @lintrs/cli touches package.json: try again.
      packageJsonWatcher.onDidCreate(() => this.retryNotFound()),
      packageJsonWatcher.onDidChange(() => this.retryNotFound()),
    );
  }

  log(message: string): void {
    this.output.info(message);
  }

  /** Starts the server if an open document needs it. */
  scan(): void {
    for (const document of vscode.workspace.textDocuments)
      this.startFor(document);
    this.updateStatusBar();
  }

  /** Whether lintrs lints `document`, by its folder's (or global) settings. */
  private lints(document: vscode.TextDocument): boolean {
    if (document.uri.scheme !== "file") return false;
    const settings = readSettings(
      vscode.workspace.getWorkspaceFolder(document.uri)?.uri,
    );
    return settings.enable && settings.validate.includes(document.languageId);
  }

  /**
   * Every language any folder validates: the client's document selector.
   * The server applies each folder's `enable` and `validate` itself.
   */
  private selectorLanguages(): string[] {
    const languages = new Set(readSettings().validate);
    for (const folder of vscode.workspace.workspaceFolders ?? [])
      for (const language of readSettings(folder.uri).validate)
        languages.add(language);
    return languages.size > 0 ? [...languages] : [...DEFAULT_VALIDATE];
  }

  private startFor(document: vscode.TextDocument): void {
    if (this.status !== "stopped" || !this.lints(document)) return;
    this.started = this.start(document);
  }

  private setStatus(status: Status, detail: string): void {
    this.status = status;
    this.detail = detail;
    this.updateStatusBar();
  }

  private async start(document: vscode.TextDocument): Promise<void> {
    this.stopping = false;
    this.setStatus("starting", "Starting the lintrs language server.");
    const roots = resolutionRoots(document);
    const { result, folder, differing } = resolveForWorkspace(
      roots.paths,
      roots.scopes.map(scope => readSettings(scope).path),
    );
    if (!result.found) {
      this.log(result.reason);
      this.log(`  searched: ${result.searched.join(", ")}`);
      this.setStatus("notFound", result.reason);
      this.warnNotFound(result.reason);
      return;
    }
    for (const other of differing)
      this.log(
        `${other.folder} resolves ${other.command}; using ${result.command} (from ${folder}) for every folder.`,
      );
    // The server does not depend on its cwd; the first folder is a stable
    // base for a relative lintrs.runtime.
    const cwd = roots.paths[0];
    const scope =
      roots.scopes[folder === undefined ? 0 : roots.paths.indexOf(folder)];
    const launch = buildLaunch(result.command, readSettings(scope), cwd);
    if (!launch.ok) {
      this.log(launch.reason);
      this.setStatus("error", launch.reason);
      return;
    }
    const { command, args, options } = launch.launch;
    this.log(
      `starting ${command} ${args.join(" ")} (from ${result.source}, cwd ${cwd})`,
    );

    const watcher = vscode.workspace.createFileSystemWatcher(WATCHED_FILES);
    this.clientDisposables.push(watcher);
    const serverOptions: ServerOptions = { command, args, options };
    const clientOptions: LanguageClientOptions = {
      documentSelector: this.selectorLanguages().map(language => ({
        scheme: "file",
        language,
      })),
      diagnosticCollectionName: "lintrs",
      outputChannel: this.output,
      traceOutputChannel: this.output,
      revealOutputChannelOn: RevealOutputChannelOn.Never,
      initializationOptions: () => serverSettings(readSettings()),
      synchronize: { fileEvents: watcher },
      initializationFailedHandler: error => {
        this.setStatus(
          "error",
          `The lintrs language server failed to initialize: ${errorMessage(error)}`,
        );
        return false;
      },
      middleware: {
        workspace: {
          // Answer `workspace/configuration` for the `lintrs` section with
          // the normalized settings of the requested folder (or the global
          // ones without `scopeUri`).
          configuration: async (params, token, next) => {
            const result = await next(params, token);
            if (!Array.isArray(result)) return result;
            return params.items.map((item, index) =>
              item.section === "lintrs"
                ? serverSettings(
                    readSettings(
                      item.scopeUri === undefined
                        ? undefined
                        : vscode.Uri.parse(item.scopeUri),
                    ),
                  )
                : result[index],
            );
          },
        },
      },
    };

    const client = new LanguageClient(
      "lintrs",
      "lintrs",
      serverOptions,
      clientOptions,
    );
    this.client = client;
    this.clientDisposables.push(
      client.onDidChangeState(({ newState }) => {
        if (newState === State.Running) {
          const version = client.initializeResult?.serverInfo?.version;
          this.setStatus(
            "running",
            `lintrs${version ? ` ${version}` : ""} is running (${command}).`,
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
      this.log(errorMessage(error));
      if (!this.stopping)
        this.setStatus(
          "error",
          `The lintrs language server could not start: ${errorMessage(error)}`,
        );
    }
  }

  /** Pushes changed settings; the server then pulls each folder's. */
  private pushSettings(): void {
    if (this.client?.state !== State.Running) return;
    void this.client
      .sendNotification(DidChangeConfigurationNotification.type, {
        settings: { lintrs: serverSettings(readSettings()) },
      })
      .catch(error => this.log(errorMessage(error)));
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const disposable of this.clientDisposables.splice(0))
      disposable.dispose();
    const client = this.client;
    this.client = undefined;
    this.started = undefined;
    this.setStatus("stopped", "");
    if (client === undefined) return;
    try {
      await client.dispose(2000);
    } catch (error) {
      this.log(`stopping the server: ${errorMessage(error)}`);
    }
  }

  async restart(): Promise<void> {
    this.warnedNotFound = false;
    await this.stop();
    this.log("restarting");
    this.scan();
  }

  private async retryNotFound(): Promise<void> {
    if (this.status !== "notFound") return;
    await this.stop();
    this.scan();
  }

  private async onDidChangeConfiguration(
    event: vscode.ConfigurationChangeEvent,
  ): Promise<void> {
    if (!event.affectsConfiguration("lintrs")) return;
    if (
      this.status !== "stopped" &&
      RESTART_SETTINGS.some(name =>
        event.affectsConfiguration(`lintrs.${name}`),
      )
    ) {
      await this.restart();
      return;
    }
    this.pushSettings();
    // `enable` or `validate` may now cover an open document.
    this.scan();
  }

  private warnNotFound(reason: string): void {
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
        `lintrs is not linting: ${reason}`,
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
    if (
      this.status === "stopped" ||
      document === undefined ||
      !this.lints(document)
    ) {
      this.statusBar.hide();
      return;
    }
    const icon = {
      starting: "$(sync~spin)",
      running: "$(check)",
      error: "$(error)",
      notFound: "$(warning)",
    }[this.status];
    this.statusBar.text = `${icon} lintrs`;
    this.statusBar.tooltip = `${this.detail}\nClick to show the lintrs output.`;
    this.statusBar.backgroundColor =
      this.status === "error"
        ? new vscode.ThemeColor("statusBarItem.errorBackground")
        : this.status === "notFound"
          ? new vscode.ThemeColor("statusBarItem.warningBackground")
          : undefined;
    this.statusBar.show();
  }

  /**
   * Fixes the active document with the server's `lintrs.applyAllFixes`
   * command (the fix passes of `--fix`), or its `source.fixAll.lintrs` code
   * action when the server has no such command.
   */
  private async fixAll(): Promise<void> {
    const document = vscode.window.activeTextEditor?.document;
    if (document === undefined) return;
    this.startFor(document);
    // The server's commands and code actions exist only once it runs.
    await this.started;
    const commands =
      this.client?.initializeResult?.capabilities.executeCommandProvider
        ?.commands ?? [];
    if (
      this.client?.state === State.Running &&
      commands.includes(APPLY_ALL_FIXES)
    ) {
      const applied = await vscode.commands.executeCommand(APPLY_ALL_FIXES, {
        uri: document.uri.toString(),
        version: document.version,
      });
      if (applied === null || applied === undefined) noFixes();
      return;
    }
    await applyFixAllAction(document);
  }

  dispose(): void {
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
  }
}

function noFixes(): void {
  void vscode.window.setStatusBarMessage(
    "lintrs: no auto-fixable problems",
    3000,
  );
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

/** Applies the `source.fixAll.lintrs` code action to `document`. */
async function applyFixAllAction(document: vscode.TextDocument): Promise<void> {
  const range = document.validateRange(
    new vscode.Range(0, 0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
  );
  const actions = await requestCodeActions(document.uri, range);
  const fix = actions?.find(
    (candidate): candidate is vscode.CodeAction =>
      "kind" in candidate &&
      candidate.kind !== undefined &&
      FIX_ALL_KIND.contains(candidate.kind),
  );
  if (fix === undefined) {
    noFixes();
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
  await extension?.stop();
  extension = undefined;
}
