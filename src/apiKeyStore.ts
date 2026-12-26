export const API_KEY_SECRET_KEY = "infranodus-api-key";

/** Subset of vscode.SecretStorage that this module needs. */
export interface SecretStore {
	get(key: string): PromiseLike<string | undefined>;
	store(key: string, value: string): PromiseLike<void>;
	delete(key: string): PromiseLike<void>;
}

export interface LegacyApiKeySetting {
	get(): string | undefined;
	clear(): PromiseLike<void>;
	warn(): void;
}

function normalizeKey(value: unknown): string | undefined {
	return typeof value === "string" ? value.trim() || undefined : undefined;
}

// Serialize migration and command updates so a late migration cannot undo a clear.
export class ApiKeyStore {
	private pending = Promise.resolve();
	private warned = false;

	constructor(
		private readonly secrets: SecretStore,
		private readonly legacy: LegacyApiKeySetting,
	) {}

	private enqueue<Result>(operation: () => Promise<Result>): Promise<Result> {
		const result = this.pending.then(operation);
		this.pending = result.then(() => undefined, () => undefined);
		return result;
	}

	private warnOnce() {
		if (!this.warned) {
			this.warned = true;
			this.legacy.warn();
		}
	}

	private async storeAndVerify(key: string) {
		await this.secrets.store(API_KEY_SECRET_KEY, key);
		if (await this.secrets.get(API_KEY_SECRET_KEY) !== key) {
			throw new Error("InfraNodus could not verify the saved key. User settings were preserved.");
		}
	}

	private async removeMatchingCopy(key: string) {
		try {
			if (normalizeKey(this.legacy.get()) === key) await this.legacy.clear();
			if (normalizeKey(this.legacy.get())) this.warnOnce();
		} catch {
			this.warnOnce();
		}
	}

	get(): Promise<string | undefined> {
		return this.enqueue(async () => {
			const stored = normalizeKey(await this.secrets.get(API_KEY_SECRET_KEY));
			const previous = normalizeKey(this.legacy.get());
			if (!previous) return stored;
			if (stored && stored !== previous) {
				this.warnOnce();
				return stored;
			}

			if (!stored) {
				await this.storeAndVerify(previous);
			}
			await this.removeMatchingCopy(previous);
			return previous;
		});
	}

	save(input: string): Promise<boolean> {
		return this.enqueue(async () => {
			const key = normalizeKey(input);
			const previous = normalizeKey(this.legacy.get());
			if (!key) {
				// Explicit clear must not leave a user setting that restores the key on restart.
				if (previous) {
					await this.legacy.clear();
					if (normalizeKey(this.legacy.get())) throw new Error("The previous user setting remains.");
				}
				await this.secrets.delete(API_KEY_SECRET_KEY);
				return false;
			}
			await this.storeAndVerify(key);
			if (previous === key) await this.removeMatchingCopy(key);
			else if (previous) this.warnOnce();
			return true;
		});
	}
}
