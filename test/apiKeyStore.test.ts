import { test } from "node:test";
import assert = require("node:assert/strict");
import { API_KEY_SECRET_KEY, ApiKeyStore } from "../src/apiKeyStore";

function fixture(secret?: string, user?: string) {
	const state = { secret, user, writes: 0, clears: 0, warnings: 0 };
	const secrets = {
		async get(name: string) {
			assert.equal(name, "infranodus-api-key");
			return state.secret;
		},
		async store(name: string, value: string) {
			assert.equal(name, API_KEY_SECRET_KEY);
			state.writes++;
			state.secret = value;
		},
		async delete(name: string) {
			assert.equal(name, API_KEY_SECRET_KEY);
			state.secret = undefined;
		},
	};
	const legacy = {
		get: () => state.user,
		clear: async () => {
			state.clears++;
			state.user = undefined;
		},
		warn: () => { state.warnings++; },
	};
	return { keys: new ApiKeyStore(secrets, legacy), secrets, state, legacy };
}

for (const input of [undefined, "", "   "]) {
	test("missing or blank setting preserves a secret: " + JSON.stringify(input), async () => {
		const { keys, state } = fixture("alpha", input);
		assert.equal(await keys.get(), "alpha");
		assert.equal(state.secret, "alpha");
		assert.equal(state.writes + state.clears, 0);
	});
}

test("anonymous mode does not write", async () => {
	const { keys, state } = fixture();
	assert.equal(await keys.get(), undefined);
	assert.equal(state.writes + state.clears, 0);
});

test("saving trims the key without writing settings", async () => {
	const { keys, state } = fixture();
	assert.equal(await keys.save("  alpha "), true);
	assert.equal(state.secret, "alpha");
	assert.equal(state.user, undefined);
});

test("parallel reads migrate exactly once", async () => {
	const { keys, state } = fixture(undefined, "  alpha ");
	assert.deepEqual(await Promise.all([keys.get(), keys.get()]), ["alpha", "alpha"]);
	assert.equal(state.secret, "alpha");
	assert.equal(state.writes, 1);
	assert.equal(state.clears, 1);
	assert.equal(state.user, undefined);
});

test("matching copies require no secret rewrite", async () => {
	const { keys, state } = fixture("alpha", "alpha");
	assert.equal(await keys.get(), "alpha");
	assert.equal(state.clears, 1);
	assert.equal(state.writes, 0);
});

test("different values survive and prompt only once", async () => {
	const { keys, state } = fixture("alpha", "beta");
	assert.equal(await keys.get(), "alpha");
	assert.equal(await keys.get(), "alpha");
	assert.equal(state.user, "beta");
	assert.equal(state.warnings, 1);
});

test("failed storage preserves the old setting and allows retry", async () => {
	const { keys, secrets, state } = fixture(undefined, "alpha");
	const store = secrets.store;
	secrets.store = async () => { throw new Error("unavailable"); };
	await assert.rejects(keys.get());
	assert.equal(state.user, "alpha");
	secrets.store = store;
	assert.equal(await keys.get(), "alpha");
});

test("silent failure to persist keeps the original", async () => {
	const { keys, secrets, state } = fixture(undefined, "alpha");
	secrets.store = async () => {};
	await assert.rejects(keys.get(), /verify/);
	assert.equal(state.user, "alpha");
});

test("concurrent edit during migration is preserved", async () => {
	const { keys, secrets, state } = fixture(undefined, "alpha");
	secrets.store = async (_, value) => {
		state.secret = value;
		state.user = "beta";
	};
	assert.equal(await keys.get(), "alpha");
	assert.equal(state.user, "beta");
});

test("read-only cleanup keeps the migrated secret usable", async () => {
	const { keys, legacy, state } = fixture(undefined, "alpha");
	const clear = legacy.clear;
	legacy.clear = async () => { throw new Error("read-only"); };
	assert.equal(await keys.get(), "alpha");
	assert.equal(state.warnings, 1);
	legacy.clear = clear;
	assert.equal(await keys.get(), "alpha");
	assert.equal(state.user, undefined);
});

test("blocked removal cannot silently reactivate a previous key", async () => {
	const { keys, legacy, state } = fixture("alpha", "beta");
	legacy.clear = async () => { throw new Error("read-only"); };
	await assert.rejects(keys.save(""));
	assert.equal(state.secret, "alpha");
});

test("storage read failure cannot overwrite a secret with a legacy value", async () => {
	const { keys, secrets, state } = fixture("alpha", "beta");
	secrets.get = async () => { throw new Error("locked"); };
	await assert.rejects(keys.get());
	assert.equal(state.writes + state.clears, 0);
});

test("replacement preserves a conflicting user setting", async () => {
	const { keys, state } = fixture("alpha", "beta");
	await keys.save("gamma");
	assert.equal(state.user, "beta");
	assert.equal(state.secret, "gamma");
	assert.equal(state.warnings, 1);
});

test("a queued clear stays cleared after restart", async () => {
	const { keys, legacy, secrets } = fixture(undefined, "alpha");
	await Promise.all([keys.get(), keys.save("  ")]);
	assert.equal(await new ApiKeyStore(secrets, legacy).get(), undefined);
});

test("failed deletion reports failure and allows retry", async () => {
	const { keys, secrets, state } = fixture("alpha", "alpha");
	const remove = secrets.delete;
	secrets.delete = async () => { throw new Error("locked"); };
	await assert.rejects(keys.save(""), /locked/);
	assert.equal(state.secret, "alpha");
	secrets.delete = remove;
	assert.equal(await keys.save(""), false);
	assert.equal(await keys.get(), undefined);
});

test("replacement wins over an in-flight migration", async () => {
	const { keys } = fixture(undefined, "alpha");
	await Promise.all([keys.get(), keys.save("beta")]);
	assert.equal(await keys.get(), "beta");
});
