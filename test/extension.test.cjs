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
	host.exports.activate({ extensionUri: {}, subscriptions: [], secrets });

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
	secrets.store = async () => { throw new Error("locked"); };
	await assert.rejects(graph.getApiKey(), /SecretStorage/);
	assert.equal(errors, 1);
	assert.equal(user, "example-retry");
	assert.equal(warnings, 1);
});
