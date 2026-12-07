// Runs inside the VS Code extension host (see run.mjs).
const assert = require("node:assert/strict");
const path = require("node:path");
const vscode = require("vscode");

async function waitFor(what, check, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

const codeOf = diagnostic =>
  typeof diagnostic.code === "object" ? diagnostic.code.value : diagnostic.code;

async function open(name, folderIndex = 0) {
  const folder = vscode.workspace.workspaceFolders[folderIndex];
  const document = await vscode.workspace.openTextDocument(
    path.join(folder.uri.fsPath, name),
  );
  await vscode.window.showTextDocument(document);
  return document;
}

const codes = document =>
  waitFor(`diagnostics for ${document.uri.fsPath}`, () => {
    const list = vscode.languages.getDiagnostics(document.uri).map(codeOf);
    return list.length > 0 ? list : undefined;
  });

const tests = {
  // First, so the command runs while the server is still starting.
  async "lintrs.fixAll applies the fixes"() {
    const document = await open("fix.js");
    await vscode.commands.executeCommand("lintrs.fixAll");
    await waitFor(
      "fixed text",
      () =>
        document.getText().startsWith("const fixed = 42;") ||
        document.getText().startsWith("let fixed"),
    );
    assert.match(document.getText(), /^(let|const) fixed = 42;/);
  },

  async "reports diagnostics and quick fixes"() {
    const document = await open("index.js");
    const diagnostics = await waitFor("no-var diagnostics", () => {
      const list = vscode.languages
        .getDiagnostics(document.uri)
        .filter(item => codeOf(item) === "no-var");
      return list.length > 0 ? list : undefined;
    });
    assert.equal(diagnostics[0].range.start.line, 0);
    assert.equal(diagnostics[0].source, "lintrs");
    const actions = await vscode.commands.executeCommand(
      "vscode.executeCodeActionProvider",
      document.uri,
      diagnostics[0].range,
      vscode.CodeActionKind.QuickFix.value,
    );
    assert.ok(
      actions.some(action => /no-var/.test(action.title)),
      JSON.stringify(actions.map(a => a.title)),
    );
  },

  async "source.fixAll.lintrs runs on save"() {
    const document = await open("save.js");
    await waitFor(
      "diagnostics",
      () => vscode.languages.getDiagnostics(document.uri).length > 0,
    );
    const editor = vscode.window.activeTextEditor;
    await editor.edit(builder =>
      builder.insert(new vscode.Position(2, 0), "\n"),
    );
    await document.save();
    assert.match(document.getText(), /^(let|const) saved = 1;/);
  },

  async "each workspace folder and package uses its nearest config"() {
    const first = await open("index.js", 0);
    const second = await open("index.js", 1);
    const nested = await open("packages/pkg/index.js", 0);
    assert.deepEqual(await codes(first), ["no-var"]);
    assert.deepEqual(await codes(second), ["no-var", "eqeqeq"]);
    assert.deepEqual(await codes(nested), ["eqeqeq"]);
  },

  async "quick fixes and lintrs.fixAll work in the second folder"() {
    const document = await open("fix.js", 1);
    const [diagnostic] = await waitFor("no-var in the second folder", () => {
      const list = vscode.languages
        .getDiagnostics(document.uri)
        .filter(item => codeOf(item) === "no-var");
      return list.length > 0 ? list : undefined;
    });
    const actions = await vscode.commands.executeCommand(
      "vscode.executeCodeActionProvider",
      document.uri,
      diagnostic.range,
      vscode.CodeActionKind.QuickFix.value,
    );
    assert.ok(
      actions.some(action => /no-var/.test(action.title)),
      JSON.stringify(actions.map(a => a.title)),
    );
    await vscode.commands.executeCommand("lintrs.fixAll");
    await waitFor("fixed text in the second folder", () =>
      document.getText().startsWith("let other = 1;"),
    );
  },

  async "registers its commands"() {
    const commands = await vscode.commands.getCommands(true);
    // The extension's own, and the server's (registered by the client).
    for (const command of [
      "lintrs.restart",
      "lintrs.showOutputChannel",
      "lintrs.fixAll",
      "lintrs.applyAllFixes",
      "lintrs.showDocumentation",
    ])
      assert.ok(commands.includes(command), command);
    await vscode.commands.executeCommand("lintrs.restart");
    const document = await open("index.js");
    await waitFor(
      "diagnostics after restart",
      () => vscode.languages.getDiagnostics(document.uri).length > 0,
    );
  },
};

exports.run = async function run() {
  let failed = 0;
  for (const [name, test] of Object.entries(tests)) {
    try {
      await test();
      console.log(`ok - ${name}`);
    } catch (error) {
      failed++;
      console.error(`not ok - ${name}\n${error.stack}`);
    }
  }
  if (failed > 0) throw new Error(`${failed} integration test(s) failed`);
};
