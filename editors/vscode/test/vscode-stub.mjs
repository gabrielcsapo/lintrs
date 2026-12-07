// A minimal stand-in for the `vscode` module: enough of the API for
// out/extension.js (and vscode-languageclient) to load and activate.
// Every call is recorded on `calls` so tests can assert on behavior.
import { EventEmitter } from "node:events";
import { pathToFileURL } from "node:url";

export function createVscodeStub({
  folders = [],
  documents = [],
  settings = {},
  activeDocument,
} = {}) {
  const calls = {
    commands: new Map(),
    executed: [],
    warnings: [],
    appliedEdits: [],
    statusBar: { visible: false, text: "" },
    log: [],
  };
  const events = new EventEmitter();
  const event = name => listener => {
    events.on(name, listener);
    return { dispose: () => events.off(name, listener) };
  };
  const disposable = () => ({ dispose() {} });

  class Uri {
    constructor(fsPath) {
      this.scheme = "file";
      this.fsPath = fsPath;
    }
    static file(fsPath) {
      return new Uri(fsPath);
    }
    static parse(value) {
      return value.startsWith("file:")
        ? new Uri(new URL(value).pathname)
        : Object.assign(new Uri(value), { scheme: "https" });
    }
    toString() {
      return pathToFileURL(this.fsPath).href;
    }
  }

  class CodeActionKind {
    constructor(value) {
      this.value = value;
    }
    append(part) {
      return new CodeActionKind(`${this.value}.${part}`);
    }
    contains(other) {
      return (
        other.value === this.value || other.value.startsWith(`${this.value}.`)
      );
    }
    static Empty = new CodeActionKind("");
    static QuickFix = new CodeActionKind("quickfix");
    static Source = new CodeActionKind("source");
    static SourceFixAll = new CodeActionKind("source.fixAll");
  }

  class CodeAction {
    constructor(title, kind) {
      this.title = title;
      this.kind = kind;
    }
  }

  class Range {
    constructor(startLine, startCharacter, endLine, endCharacter) {
      Object.assign(this, { startLine, startCharacter, endLine, endCharacter });
    }
  }

  const workspaceFolders = folders.map((path, index) => ({
    uri: Uri.file(path),
    name: path.split("/").at(-1),
    index,
  }));
  const makeDocument = ({ path, languageId }) => ({
    uri: Uri.file(path),
    languageId,
    validateRange: range => range,
  });
  const textDocuments = documents.map(makeDocument);

  const api = {
    Uri,
    CodeActionKind,
    CodeAction,
    Range,
    ThemeColor: class ThemeColor {
      constructor(id) {
        this.id = id;
      }
    },
    RelativePattern: class RelativePattern {
      constructor(base, pattern) {
        Object.assign(this, { base, pattern });
      }
    },
    StatusBarAlignment: { Left: 1, Right: 2 },
    EventEmitter: class {
      event = () => disposable();
      fire() {}
      dispose() {}
    },
    Disposable: class {
      static from() {
        return disposable();
      }
      constructor(callback) {
        this.dispose = callback;
      }
    },
    env: { openExternal: async () => true },
    window: {
      activeTextEditor: activeDocument
        ? { document: makeDocument(activeDocument) }
        : undefined,
      createOutputChannel: () => ({
        info: message => calls.log.push(message),
        appendLine: message => calls.log.push(message),
        show() {},
        dispose() {},
      }),
      createStatusBarItem: () => ({
        show() {
          calls.statusBar.visible = true;
        },
        hide() {
          calls.statusBar.visible = false;
        },
        set text(value) {
          calls.statusBar.text = value;
        },
        dispose() {},
      }),
      showWarningMessage: async (...args) => {
        calls.warnings.push(args);
        return undefined;
      },
      setStatusBarMessage: () => disposable(),
      onDidChangeActiveTextEditor: event("activeEditor"),
    },
    workspace: {
      workspaceFolders,
      textDocuments,
      getWorkspaceFolder: uri =>
        workspaceFolders
          .filter(
            folder =>
              uri.fsPath === folder.uri.fsPath ||
              uri.fsPath.startsWith(`${folder.uri.fsPath}/`),
          )
          .sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length)[0],
      getConfiguration: () => ({ get: key => settings[key] }),
      createFileSystemWatcher: () => ({
        onDidCreate: disposable,
        onDidChange: disposable,
        onDidDelete: disposable,
        dispose() {},
      }),
      onDidOpenTextDocument: event("open"),
      onDidChangeConfiguration: event("configuration"),
      onDidChangeWorkspaceFolders: event("folders"),
      applyEdit: async edit => {
        calls.appliedEdits.push(edit);
        return true;
      },
    },
    commands: {
      registerCommand: (id, callback) => {
        calls.commands.set(id, callback);
        return disposable();
      },
      executeCommand: async (id, ...args) => {
        calls.executed.push([id, ...args]);
        return api.executeCommandResult?.(id, ...args);
      },
    },
  };

  // Anything else vscode-languageclient reads at load time.
  const vscode = new Proxy(api, {
    get(target, key) {
      if (key in target) return target[key];
      if (typeof key === "symbol" || key === "then") return undefined;
      return new Proxy(class {}, {
        get: (cls, inner) => (inner in cls ? cls[inner] : inner),
      });
    },
  });
  return { vscode, api, calls, events };
}
