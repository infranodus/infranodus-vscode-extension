const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { runInThisContext } = require("node:vm");
const { dirname } = require("node:path");

test("compiled extension migrates only user settings and handles cancel, save and clear", async () => {
	const commands = new Map();
	let graph;
	let user = "example-user";
	let stored;
	let input;
	let edits = 0;
	let warnings = 0;
	let errors = 0;
	const configuration = {
		get() {},
		inspect(name) {
			assert.equal(name, "apiKey");
			return { globalValue: user, workspaceValue: "example-workspace" };
		},
		async update(name, value, target) {
			assert.equal(name, "apiKey");
			assert.equal(value, undefined);
			assert.equal(target, 1);
			user = undefined;
			edits++;
		},
	};
	const vscode = {
		ConfigurationTarget: { Global: 1 },
		SymbolKind: {},
		ColorThemeKind: {},
		workspace: {
			workspaceFolders: [{ uri: "one" }, { uri: "two" }],
			getConfiguration(section, resource) {
				assert.equal(section, "infranodus-graph-view");
				assert.equal(resource, undefined);
				return configuration;
			},
			onDidChangeConfiguration() {},
		},
		window: {
			registerWebviewViewProvider(name, provider) {
				if (name.endsWith(".graphView")) graph = provider;
			},
			onDidChangeActiveColorTheme() {},
			showInputBox(options) {
				assert.equal(options.password, true);
				assert.equal(options.value, undefined);
				return input;
			},
			showInformationMessage() {},
			showWarningMessage() { warnings++; },
			showErrorMessage() { errors++; },
		},
		commands: {
			registerCommand(name, callback) { commands.set(name, callback); },
		},
	};
	const secrets = {
		async get() { return stored; },
		async store(_, value) { stored = value; },
		async delete() { stored = undefined; },
	};

	// Load the actual compiled entry point with a local vscode stub, without patching Node's module loader.
	const path = require.resolve("../out/extension.js");
	const code = readFileSync(path, "utf8");
	const load = runInThisContext("(function(module, exports, require, __dirname, __filename) {" + code + "\n})");
	const host = { exports: {} };
	load(host, host.exports, name => name === "vscode" ? vscode : require(name), dirname(path), path);
	host.exports.activate({ extensionUri: { fsPath: dirname(__dirname) }, subscriptions: [], secrets, globalState: { update() {} } });

	const setKey = commands.get("infranodus-graph-view.setApiKey");
	await setKey();
	assert.equal(edits, 0);
	assert.equal(stored, undefined);
	assert.equal(await graph.getApiKey(), "example-user");
	assert.equal(user, undefined);
	assert.equal(stored, "example-user");
	await setKey();
	assert.equal(stored, "example-user");
	input = " example-replacement ";
	await setKey();
	assert.equal(await graph.getApiKey(), "example-replacement");
	input = "";
	await setKey();
	assert.equal(await graph.getApiKey(), undefined);
	assert.equal(edits, 1);
	assert.equal(warnings, 1);
	user = "example-retry";
	const store = secrets.store;
	secrets.store = async () => { throw new Error("locked"); };
	await assert.rejects(graph.getApiKey(), /SecretStorage/);
	assert.equal(errors, 1);
	assert.equal(user, "example-retry");
	assert.equal(warnings, 1);

	// A storage failure still completes the webview paths so the user can retry.
	assert.match(await graph.exportBlockedReason(), /SecretStorage/);
	assert.equal(errors, 2);

	// Opening the view during the failure still loads the graph frame, and
	// Reload retries it once storage works again.
	const posted = [];
	let receive;
	const settled = async () => {
		await graph.getApiKey().catch(() => {});
		await new Promise(resolve => setImmediate(resolve));
	};
	const frames = () => posted.filter(message => message.type === "SET_IFRAME_URL");
	graph.resolveWebviewView({
		webview: {
			postMessage(message) { posted.push(message); },
			onDidReceiveMessage(callback) { receive = callback; },
		},
		onDidChangeVisibility() {},
		onDidDispose() {},
	});
	await settled();
	assert.equal(frames().length, 1);
	assert.equal(frames()[0].userId, "");
	// Reload analyzes the document that is active when it is pressed, even if
	// the key lookup is still pending and the editor changes meanwhile.
	const editor = name => ({ document: {
		fileName: name + ".md",
		uri: { toString: () => name },
		getText() { throw new Error("stop before any request"); },
	} });
	const get = secrets.get;
	let release;
	const gate = new Promise(resolve => { release = resolve; });
	secrets.get = async () => { await gate; return get(); };
	vscode.window.activeTextEditor = editor("first");
	const reloading = receive({ command: "reload" });
	vscode.window.activeTextEditor = editor("second");
	release();
	secrets.get = get;
	await reloading;
	await settled();
	vscode.window.activeTextEditor = undefined;
	assert.equal(graph._lastProcessedKey, "doc:first");
	assert.equal(frames().length, 2);
	secrets.store = store;
	await receive({ command: "reload" });
	await settled();
	assert.equal(frames().length, 3);
	assert.equal(stored, "example-retry");
	assert.equal(user, undefined);
	await receive({ command: "reload" });
	await settled();
	assert.equal(frames().length, 3);
});
