import * as vscode from "vscode";
import axios from "axios";
import { jwtDecode, JwtPayload } from "jwt-decode";
import { Subject, Subscription } from "rxjs";
import * as fs from "fs";
import * as path from "path";
import { ApiKeyStore } from "./apiKeyStore";

function createApiKeyStore(secrets: vscode.SecretStorage) {
	const section = "infranodus-graph-view";
	// Earlier versions saved globally. Never promote a workspace override into a shared secret.
	let warnedWorkspace = false;
	const userKey = () => {
		const setting = vscode.workspace.getConfiguration(section).inspect<string>("apiKey");
		if (!warnedWorkspace && (setting?.workspaceValue || vscode.workspace.workspaceFolders?.some(folder =>
			vscode.workspace.getConfiguration(section, folder.uri).inspect<string>("apiKey")?.workspaceFolderValue
		))) {
			warnedWorkspace = true;
			void vscode.window.showWarningMessage(
				"InfraNodus ignores legacy workspace keys. Use InfraNodus Graph: Set API Key for this user and remove workspace copies manually.",
			);
		}
		return setting?.globalValue;
	};
	return new ApiKeyStore(secrets, {
		get: userKey,
		clear: () => vscode.workspace.getConfiguration(section).update(
			"apiKey", undefined, vscode.ConfigurationTarget.Global,
		),
		warn: () => {
			void vscode.window.showWarningMessage(
				"InfraNodus: a different or read-only API key remains in User Settings. Review the deprecated API key setting before removing it.",
			);
		},
	});
}

interface CustomJwtPayload extends JwtPayload {
	user?: {
		id: string;
	};
}

type GraphAiAdviceRequestMode =
	| "question"
	| "develop"
	| "transcend"
	| "summary"
	| "graph summary";

/**
 * Strip a leading "N. " numbering prefix from an AI-generated topic name
 * (e.g. "1. Climate change" → "Climate change"). If the value has no such
 * prefix, return it unchanged. Non-string / empty inputs pass through.
 */
function cleanAiTopicName(name: unknown): string {
	if (typeof name !== "string") return name == null ? "" : String(name);
	return name.replace(/^\s*\d+\.\s+/, "").trim() || name;
}

/**
 * Build an error message for a non-2xx InfraNodus API response that includes
 * the response body (when present) — otherwise the body is silently lost and
 * the user only sees "API request failed: 500".
 */
function formatNon200Error(
	endpoint: string,
	response: { status: number; statusText?: string; data?: unknown },
): string {
	const bodyText =
		typeof response.data === "string"
			? response.data
			: response.data
				? (getResponseErrorMessage(response.data) ??
					JSON.stringify(response.data))
				: "";
	const statusText = response.statusText ? ` ${response.statusText}` : "";
	const suffix = bodyText ? `: ${bodyText}` : "";
	return `InfraNodus API request to ${endpoint} failed with ${response.status}${statusText}${suffix}`;
}

function getResponseErrorMessage(data: unknown): string | undefined {
	if (!data) {
		return undefined;
	}

	if (typeof data === "string") {
		return data;
	}

	if (typeof data !== "object") {
		return String(data);
	}

	const responseData = data as { message?: unknown; error?: unknown };
	if (typeof responseData.message === "string") {
		return responseData.message;
	}

	if (typeof responseData.error === "string") {
		return responseData.error;
	}

	if (responseData.error) {
		try {
			return JSON.stringify(responseData.error);
		} catch {
			return String(responseData.error);
		}
	}

	try {
		return JSON.stringify(data);
	} catch {
		return undefined;
	}
}

/**
 * Detect HTTP / response errors that indicate the user's API key is invalid,
 * missing, or rate-limit / quota related — i.e. anything the user can fix by
 * setting or refreshing their key. Used to swap a generic red error popup
 * for the helpful "Get an API Key / Open Settings" prompt.
 */
function isInfraNodusAuthError(error: unknown): boolean {
	const AUTH_PHRASES = [
		"log in",
		"log-in",
		"login",
		"unauthorized",
		"unauthenticated",
		"invalid token",
		"invalid api key",
		"invalid api-token",
		"invalid authorization",
		"please add your",
		"please, add your",
		"api key",
		"api token",
		"api-token",
		"jwt",
		"quota",
		"rate limit",
		"rate-limit",
		"call limit",
		"allowance",
		"check your api key",
	];
	const hasAuthPhrase = (s: string) => {
		const lower = s.toLowerCase();
		return AUTH_PHRASES.some((phrase) => lower.includes(phrase));
	};

	if (axios.isAxiosError(error)) {
		const status = error.response?.status;
		if (status === 401 || status === 403) return true;

		const responseMessage = getResponseErrorMessage(error.response?.data);
		if (responseMessage && hasAuthPhrase(responseMessage)) return true;

		const statusText = error.response?.statusText;
		if (statusText && hasAuthPhrase(statusText)) return true;
	}

	if (error instanceof Error) {
		return hasAuthPhrase(error.message);
	}

	if (typeof error === "string") {
		return hasAuthPhrase(error);
	}

	return false;
}

function getInfraNodusRequestErrorMessage(error: unknown): string {
	if (!axios.isAxiosError(error)) {
		if (error instanceof Error) {
			return error.message || "Unknown error";
		}

		return String(error ?? "Unknown error");
	}

	const requestUrl = error.config?.url || "the configured InfraNodus API URL";
	const responseMessage = getResponseErrorMessage(error.response?.data);

	if (error.response) {
		const statusText = error.response.statusText
			? ` ${error.response.statusText}`
			: "";
		return [
			`InfraNodus API returned ${error.response.status}${statusText}`,
			responseMessage,
		]
			.filter(Boolean)
			.join(": ");
	}

	if (error.code === "ECONNREFUSED") {
		return `Cannot connect to InfraNodus at ${requestUrl}. Make sure the InfraNodus service is running and the API URL setting is correct.`;
	}

	if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") {
		return `The request to InfraNodus timed out at ${requestUrl}. Make sure the service is running and reachable.`;
	}

	if (error.code === "ENOTFOUND" || error.code === "EAI_AGAIN") {
		return `Cannot resolve the InfraNodus API host for ${requestUrl}. Check the API URL setting and your network connection.`;
	}

	if (error.request) {
		return `Cannot reach InfraNodus at ${requestUrl}: ${error.message}. Make sure the service is running and reachable.`;
	}

	return error.message || "Unknown InfraNodus API error";
}

function logInfraNodusRequestError(error: unknown) {
	if (axios.isAxiosError(error)) {
		console.error("InfraNodus API request failed:", {
			status: error.response?.status,
			statusText: error.response?.statusText,
			code: error.code,
			message: error.message,
			data: error.response?.data,
			config: {
				url: error.config?.url,
				method: error.config?.method,
			},
		});
		return;
	}

	console.error("InfraNodus request failed:", error);
}

/* ------------------------------------------------------------------ *
 * infranodus/manifest.json — the workspace routing table
 *
 * After a successful export we register the graph in
 * <workspaceRoot>/infranodus/manifest.json so that agents working in this
 * workspace (Claude Code / Cursor / anything reading CLAUDE.md) can find
 * the graph and query it via the InfraNodus MCP tools instead of grepping
 * files. Full contract: docs/manifest-contract.md.
 *
 * We never create the manifest: registration only happens when the
 * workspace ALREADY has `infranodus/manifest.json`, i.e. when the user has
 * opted into the knowledge-base workflow by running the infranodus-cli
 * skill there. Without it we export and stay out of the user's repo.
 *
 * The extension is only ONE of several writers of this file (the
 * infranodus-cli skill owns it), so every write is a read–modify–write
 * that touches exactly one entry and preserves everything else. Entries
 * we create are always `policy: "external"` — that tells the skill's
 * tooling the entry is query-only and must never be uploaded to or
 * deleted.
 * ------------------------------------------------------------------ */

interface ManifestScopeEntry {
	graphName: string;
	policy: "external";
	source: "vscode-extension";
	purpose?: string;
	url?: string;
	topics?: string[];
	gaps?: string[];
	hint?: string;
	file?: string;
	statements?: number;
	updated: string;
	[key: string]: unknown;
}

/** Today as ISO `YYYY-MM-DD` in the user's local timezone. */
function isoToday(): string {
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * Render one entry of `extendedGraphSummary.mainTopics` / `.contentGaps`
 * as a single line. The API may return plain strings or objects; we accept
 * both rather than assuming a shape, because metadata must never block an
 * export.
 */
function summaryItemToString(item: unknown): string {
	if (typeof item === "string") return item.trim();
	if (typeof item === "number" || typeof item === "boolean") {
		return String(item);
	}
	if (!item || typeof item !== "object") return "";

	const obj = item as Record<string, unknown>;
	const pickString = (keys: string[]): string => {
		for (const key of keys) {
			const value = obj[key];
			if (typeof value === "string" && value.trim()) return value.trim();
		}
		return "";
	};
	const pickList = (keys: string[]): string => {
		for (const key of keys) {
			const value = obj[key];
			if (Array.isArray(value) && value.length > 0) {
				const parts = value
					.map((v) =>
						typeof v === "string"
							? v.trim()
							: v && typeof v === "object"
								? String(
										(v as Record<string, unknown>).name ??
											(v as Record<string, unknown>).label ??
											"",
									).trim()
								: String(v ?? "").trim(),
					)
					.filter(Boolean);
				if (parts.length > 0) return parts.join(" ");
			}
			if (typeof value === "string" && value.trim()) return value.trim();
		}
		return "";
	};

	const name = pickString(["name", "topic", "label", "title", "cluster", "gap"]);
	const detail = pickList([
		"keywords",
		"concepts",
		"nodes",
		"terms",
		"description",
	]);

	if (name && detail) return `${name}: ${detail}`;
	if (name) return name;
	if (detail) return detail;

	try {
		return JSON.stringify(item);
	} catch {
		return "";
	}
}

/** Normalize a topics/gaps array to at most `limit` non-empty strings. */
function normalizeSummaryList(
	value: unknown,
	limit: number,
): string[] | undefined {
	if (!Array.isArray(value) || value.length === 0) return undefined;
	const out: string[] = [];
	for (const item of value) {
		const line = summaryItemToString(item);
		if (line) out.push(line);
		if (out.length >= limit) break;
	}
	return out.length > 0 ? out : undefined;
}

/** True when this folder already has an `infranodus/manifest.json`. */
async function folderHasManifest(
	folder: vscode.WorkspaceFolder,
): Promise<boolean> {
	try {
		const stat = await vscode.workspace.fs.stat(
			vscode.Uri.joinPath(folder.uri, "infranodus", "manifest.json"),
		);
		return stat.type === vscode.FileType.File;
	} catch {
		return false;
	}
}

/**
 * Locate the analyzed source on disk: which workspace folder holds it and
 * its path relative to that folder (only when it's a file, not a folder).
 *
 * `relativeSource` is whatever ClipboardViewProvider recorded as the
 * analyzed URL: a workspace-relative file or folder path, `"*"` for a
 * whole-repo diff, or empty.
 */
async function locateAnalyzedSource(relativeSource: string): Promise<
	| {
			folder: vscode.WorkspaceFolder;
			sourceFile?: string;
	  }
	| undefined
> {
	const folders = vscode.workspace.workspaceFolders;
	if (!folders || folders.length === 0) return undefined;

	const cleaned = (relativeSource || "").trim();
	if (!cleaned || cleaned === "*") return undefined;

	for (const folder of folders) {
		// In multi-root workspaces asRelativePath prefixes the folder name;
		// try both the raw path and the de-prefixed one.
		const candidates = [cleaned];
		if (cleaned.startsWith(`${folder.name}/`)) {
			candidates.push(cleaned.slice(folder.name.length + 1));
		}
		for (const candidate of candidates) {
			const uri = vscode.Uri.joinPath(folder.uri, candidate);
			try {
				const stat = await vscode.workspace.fs.stat(uri);
				return {
					folder,
					sourceFile:
						stat.type === vscode.FileType.File ? candidate : undefined,
				};
			} catch {
				// not in this folder — keep looking
			}
		}
	}

	return undefined;
}

/**
 * Find the workspace folder whose manifest we should write to — the one
 * holding the analyzed source if it has a manifest, otherwise the first
 * folder that has one.
 *
 * Returns undefined when no workspace folder has `infranodus/manifest.json`:
 * that's the signal to skip registration entirely. We never create the file,
 * so exporting from a repo that doesn't use the knowledge-base workflow
 * leaves nothing behind.
 */
async function resolveManifestTarget(relativeSource: string): Promise<
	| {
			folder: vscode.WorkspaceFolder;
			sourceFile?: string;
	  }
	| undefined
> {
	const folders = vscode.workspace.workspaceFolders;
	if (!folders || folders.length === 0) return undefined;

	const located = await locateAnalyzedSource(relativeSource);
	if (located && (await folderHasManifest(located.folder))) {
		return located;
	}

	for (const folder of folders) {
		if (await folderHasManifest(folder)) {
			// The source lives in a different root, so its path wouldn't be
			// relative to this manifest — drop the `file` provenance field.
			return { folder };
		}
	}

	return undefined;
}

/**
 * Read–modify–write an existing `<root>/infranodus/manifest.json`, upserting
 * a single entry keyed by graph name. Returns false (without writing) if the
 * file is missing — we never create it — or if it exists but isn't
 * parseable: clobbering another writer's entries is worse than skipping
 * registration.
 */
async function upsertManifestEntry(
	folder: vscode.WorkspaceFolder,
	key: string,
	entry: ManifestScopeEntry,
): Promise<boolean> {
	const dirUri = vscode.Uri.joinPath(folder.uri, "infranodus");
	const manifestUri = vscode.Uri.joinPath(dirUri, "manifest.json");

	let manifest: Record<string, any> = { scopes: {} };
	let raw: string;
	try {
		raw = Buffer.from(await vscode.workspace.fs.readFile(manifestUri)).toString(
			"utf8",
		);
	} catch {
		// No manifest in this workspace — the user hasn't opted into the
		// knowledge-base workflow here, so leave their repo alone.
		return false;
	}

	if (raw.trim()) {
		try {
			const parsed = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				throw new Error("manifest root is not an object");
			}
			manifest = parsed;
		} catch (error) {
			vscode.window.showWarningMessage(
				`InfraNodus: could not register "${key}" — infranodus/manifest.json is not valid JSON. Fix or remove it and export again.`,
			);
			console.error("[InfraNodus][ext] manifest parse failed", error);
			return false;
		}
	}

	if (
		!manifest.scopes ||
		typeof manifest.scopes !== "object" ||
		Array.isArray(manifest.scopes)
	) {
		manifest.scopes = {};
	}

	const rawExisting = manifest.scopes[key];
	const existing =
		rawExisting && typeof rawExisting === "object" && !Array.isArray(rawExisting)
			? (rawExisting as Record<string, unknown>)
			: undefined;

	// Only ever update entries this extension created. Anything the skill
	// owns (`policy: "generated"`) or a human hand-wrote stays untouched —
	// re-exporting under the same name must not silently rewrite it.
	if (existing && existing.source !== "vscode-extension") {
		vscode.window.showWarningMessage(
			`InfraNodus: "${key}" already exists in infranodus/manifest.json and is managed elsewhere — not overwriting. Export under a different name to register it.`,
		);
		return false;
	}

	// Merge over our own previous entry so unknown keys survive, but drop
	// metadata fields the current response didn't provide rather than
	// leaving stale topics/gaps from an earlier export behind.
	const merged: Record<string, unknown> = { ...(existing ?? {}), ...entry };
	for (const field of [
		"purpose",
		"url",
		"topics",
		"gaps",
		"hint",
		"file",
		"statements",
	]) {
		if (!(field in entry)) delete merged[field];
	}
	manifest.scopes[key] = merged;

	// No createDirectory: we only get here when manifest.json was read
	// successfully, so infranodus/ is already there.
	await vscode.workspace.fs.writeFile(
		manifestUri,
		Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
	);
	return true;
}

/**
 * Append a dated section to `infranodus/INFRANODUS_REPORT.md`. The file is
 * append-only by contract — existing content is never modified. Only ever
 * called after a successful manifest write, so the folder already exists.
 */
async function appendManifestReport(
	folder: vscode.WorkspaceFolder,
	entry: ManifestScopeEntry,
): Promise<void> {
	const reportUri = vscode.Uri.joinPath(
		folder.uri,
		"infranodus",
		"INFRANODUS_REPORT.md",
	);

	let existing = "";
	try {
		existing = Buffer.from(
			await vscode.workspace.fs.readFile(reportUri),
		).toString("utf8");
	} catch {
		existing = "# InfraNodus build log\n";
	}

	const heading = `## Export ${entry.updated}`;
	const lines: string[] = [];
	if (!existing.includes(heading)) {
		lines.push("", heading);
	}
	lines.push(
		"",
		entry.url
			? `### ${entry.graphName} — ${entry.url}`
			: `### ${entry.graphName}`,
	);
	if (entry.purpose) lines.push(`- purpose: ${entry.purpose}`);
	if (entry.topics?.length) lines.push(`- topics: ${entry.topics.join("; ")}`);
	if (entry.gaps?.length) lines.push(`- gaps: ${entry.gaps.join("; ")}`);

	const body = `${existing.replace(/\s*$/, "")}\n${lines.join("\n")}\n`;
	await vscode.workspace.fs.writeFile(reportUri, Buffer.from(body, "utf8"));
}

export function activate(context: vscode.ExtensionContext) {
	const clipboardProvider = new ClipboardViewProvider(
		context.extensionUri,
		context,
	);
	const apiKeys = createApiKeyStore(context.secrets);
	const provider = new InfraNodusViewProvider(
		context.extensionUri,
		context,
		clipboardProvider,
		apiKeys,
	);

	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(
			"infranodus-graph-view.graphView",
			provider,
		),
		vscode.window.registerWebviewViewProvider(
			"infranodus-graph-view.clipboardView",
			clipboardProvider,
		),
		vscode.commands.registerCommand(
			"infranodus-graph-view.setApiKey",
			async () => {
				const apiKey = await vscode.window.showInputBox({
					prompt: "Enter your InfraNodus API key or leave empty to clear it from SecretStorage and User Settings",
					password: true,
					placeHolder: "Paste your InfraNodus API key here…",
					ignoreFocusOut: true,
				});

				// User pressed Escape — leave existing key untouched.
				if (apiKey === undefined) return;

				try {
					const saved = await apiKeys.save(apiKey);
					void vscode.window.showInformationMessage(
						saved ? "API key saved securely." : "InfraNodus API key cleared. Using the free allowance.",
					);
				} catch {
					void vscode.window.showErrorMessage("InfraNodus could not update the API key. Check SecretStorage and User Settings.");
				}
			},
		),
		vscode.commands.registerCommand(
			"infranodus-graph-view.visualizeAsGraph",
			async (uri?: vscode.Uri) => {
				try {
					// Ensure the webview is focused and initialized first
					await vscode.commands.executeCommand(
						"infranodus-graph-view.graphView.focus",
					);

					// Wait a bit for the webview to be ready
					await new Promise((resolve) => setTimeout(resolve, 500));

					let document: vscode.TextDocument | undefined;
					let folderContent: string | undefined;

					if (uri) {
						const stat = await vscode.workspace.fs.stat(uri);
						if (stat.type === vscode.FileType.Directory) {
							// Handle folder
							// vscode.window.showInformationMessage('Processing folder content...');
							folderContent = await provider.processFolderContent(uri);
							if (!folderContent) {
								vscode.window.showErrorMessage(
									"No content found in the folder",
								);
								return;
							}
						} else {
							// Handle single file
							document = await vscode.workspace.openTextDocument(uri);
						}
					} else {
						// If called from editor context menu
						document = vscode.window.activeTextEditor?.document;
					}

					if (document) {
						await provider.processDocument(document);
					}

					if (!document && !folderContent) {
						vscode.window.showErrorMessage("No document or folder selected");
					}
				} catch (error) {
					vscode.window.showErrorMessage(
						"Error processing content: " + (error as Error).message,
					);
					console.error("Error in visualizeAsGraph:", error);
				}
			},
		),
		vscode.commands.registerCommand(
			"infranodus-graph-view.openClipboard",
			() => {
				vscode.commands.executeCommand(
					"infranodus-graph-view.clipboardView.focus",
				);
			},
		),
		vscode.commands.registerCommand(
			"infranodus-graph-view.getGraph",
			async () => {
				const graphData = context.globalState.get("InfraNodus Graph");
				if (graphData) {
					// Show the graph data in a temporary editor
					const document = await vscode.workspace.openTextDocument({
						content: JSON.stringify(graphData, null, 2),
						language: "json",
					});
					await vscode.window.showTextDocument(document);
				} else {
					vscode.window.showInformationMessage(
						"No InfraNodus Graph data available",
					);
				}
				return graphData;
			},
		),
		vscode.commands.registerCommand(
			"infranodus-graph-view.getSelectedGraph",
			async () => {
				const graphData = context.globalState.get("InfraNodus Selected Graph");
				if (graphData) {
					// Show the graph data in a temporary editor
					const document = await vscode.workspace.openTextDocument({
						content: JSON.stringify(graphData, null, 2),
						language: "json",
					});
					await vscode.window.showTextDocument(document);
				} else {
					vscode.window.showInformationMessage(
						"No InfraNodus Graph data available",
					);
				}
				return graphData;
			},
		),
		vscode.commands.registerCommand(
			"infranodus-graph-view.visualizeDiffAsGraph",
			async (uri?: vscode.Uri) => {
				try {
					// Ensure the webview is focused and initialized first
					await vscode.commands.executeCommand(
						"infranodus-graph-view.graphView.focus",
					);

					// Wait a bit for the webview to be ready
					await new Promise((resolve) => setTimeout(resolve, 500));

					let diffContent: string | undefined;
					let activeDocument: vscode.TextDocument | undefined;

					if (uri) {
						diffContent = await getGitDiffContent(uri);

						if (diffContent)
							clipboardProvider.updateCurrentUrl(
								vscode.workspace.asRelativePath(uri.fsPath),
							);
					} else {
						// If called from editor context menu

						activeDocument = vscode.window.activeTextEditor?.document;
						if (!activeDocument) {
							vscode.window.showErrorMessage("No active document found");
							return;
						}

						diffContent = await getGitDiffContent(activeDocument.uri);

						if (diffContent)
							clipboardProvider.updateCurrentUrl(
								vscode.workspace.asRelativePath(activeDocument.uri.fsPath),
							);

						// console.log('Diff content:', diffContent);
					}

					if (!diffContent) {
						vscode.window.showErrorMessage(
							"No git changes found for this file or folder.",
						);
						return;
					}

					// Process the diff content
					const documentName = activeDocument
						? activeDocument.uri.path.split("/").pop() || "diff"
						: "diff";
					const diffFileName = uri?.path.split("/").pop() || documentName;

					const diffContentToProcess = provider._processTextForAnalysis(
						diffContent,
						diffFileName,
					);
					await provider.processContent(diffContentToProcess, documentName);
				} catch (error) {
					vscode.window.showErrorMessage(
						"Error processing git diff: " + (error as Error).message,
					);
					console.error("Error in visualizeDiffAsGraph:", error);
				}
			},
		),
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration("infranodus-graph-view.theme")) {
				provider.refreshTheme();
			}
			// Re-point the iframe when the graph rendering URL changes so
			// switching the graph site takes effect without a manual reload.
			if (event.affectsConfiguration("infranodus-graph-view.graphUrl")) {
				provider.initializeWebview();
			}
		}),
		vscode.window.onDidChangeActiveColorTheme(() => {
			const setting = vscode.workspace
				.getConfiguration("infranodus-graph-view")
				.get<string>("theme");
			if (!setting || setting === "auto") {
				provider.refreshTheme();
			}
		}),
		vscode.commands.registerCommand(
			"infranodus-graph-view.visualizeRepoDiffAsGraph",
			async (uri?: vscode.Uri) => {
				try {
					// Ensure the webview is focused and initialized first
					await vscode.commands.executeCommand(
						"infranodus-graph-view.graphView.focus",
					);

					// Wait a bit for the webview to be ready
					await new Promise((resolve) => setTimeout(resolve, 500));

					let diffContent: string | undefined;
					let activeDocument: vscode.TextDocument | undefined;

					// If called from editor context menu

					const workspaceRootUri = vscode.workspace.workspaceFolders?.[0]?.uri;

					if (!workspaceRootUri) {
						vscode.window.showErrorMessage("No workspace folder found");
						return;
					}
					// Flag to indicate we're analyzing the whole vault
					const isVaultAnalysis = true;

					diffContent = await getGitDiffContent(
						workspaceRootUri,
						isVaultAnalysis,
					);

					// console.log('Diff content:', diffContent);

					if (!diffContent) {
						vscode.window.showErrorMessage(
							"No git changes found for this repository.",
						);
						return;
					}

					clipboardProvider.updateCurrentUrl("*");
					// Process the diff content
					const documentName = activeDocument
						? activeDocument.uri.path.split("/").pop() || "diff"
						: "diff";

					const diffContentToProcess = provider._processTextForAnalysis(
						diffContent,
						documentName,
					);
					await provider.processContent(diffContentToProcess, documentName);
				} catch (error) {
					vscode.window.showErrorMessage(
						"Error processing git repo diff: " + (error as Error).message,
					);
					console.error("Error in visualizeRepoDiffAsGraph:", error);
				}
			},
		),
	);
}

type CodeGraphMode = "text" | "code";

interface CodeSymbolRecord {
	canonicalName: string;
	kind: vscode.SymbolKind;
	uri: vscode.Uri;
	range: vscode.Range;
}

type CodeSymbolTable = Map<string, CodeSymbolRecord>;

interface CodeGraphBuildResult {
	edges: string[];
	symbolTable: CodeSymbolTable;
	warnings: string[];
}

const CODE_GRAPH_INCLUDED_KINDS = new Set<vscode.SymbolKind>([
	vscode.SymbolKind.Function,
	vscode.SymbolKind.Method,
	vscode.SymbolKind.Constructor,
	vscode.SymbolKind.Class,
	vscode.SymbolKind.Interface,
	vscode.SymbolKind.Enum,
	vscode.SymbolKind.Struct,
	vscode.SymbolKind.Namespace,
	vscode.SymbolKind.Module,
	vscode.SymbolKind.Variable,
	vscode.SymbolKind.Constant,
	vscode.SymbolKind.Property,
	vscode.SymbolKind.Field,
]);

const CODE_GRAPH_MAX_SYMBOLS = 500;
const CODE_GRAPH_MAX_EDGES = 5000;
const CODE_GRAPH_MAX_FOLDER_FILES = 200;

function isCodeGraphSymbolName(name: string): boolean {
	const trimmed = name.trim();
	if (!trimmed) return false;
	// Allow underscores, dots, dollar signs, alphanumerics
	if (!/^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(trimmed)) return false;
	return true;
}

function flattenSymbolTree(
	symbols: vscode.DocumentSymbol[],
	uri: vscode.Uri,
	parent: vscode.DocumentSymbol | undefined,
	out: Array<{
		symbol: vscode.DocumentSymbol;
		uri: vscode.Uri;
		parent?: vscode.DocumentSymbol;
	}>,
) {
	for (const sym of symbols) {
		out.push({ symbol: sym, uri, parent });
		if (sym.children && sym.children.length > 0) {
			flattenSymbolTree(sym.children, uri, sym, out);
		}
	}
}

class CodeGraphBuilder {
	constructor(private readonly _log: (msg: string) => void) {}

	private async _getDocumentSymbolsWithRetry(
		uri: vscode.Uri,
	): Promise<vscode.DocumentSymbol[] | undefined> {
		const first = await vscode.commands.executeCommand<
			vscode.DocumentSymbol[] | vscode.SymbolInformation[] | undefined
		>("vscode.executeDocumentSymbolProvider", uri);
		const firstNormalized = this._normalizeSymbols(first);
		if (firstNormalized && firstNormalized.length > 0) {
			return firstNormalized;
		}
		// Retry once after 500ms — handles LSP cold start (e.g. Pylance still indexing)
		await new Promise((r) => setTimeout(r, 500));
		const second = await vscode.commands.executeCommand<
			vscode.DocumentSymbol[] | vscode.SymbolInformation[] | undefined
		>("vscode.executeDocumentSymbolProvider", uri);
		return this._normalizeSymbols(second);
	}

	private _normalizeSymbols(
		raw: vscode.DocumentSymbol[] | vscode.SymbolInformation[] | undefined,
	): vscode.DocumentSymbol[] | undefined {
		if (!raw || raw.length === 0) return raw as undefined;
		// SymbolInformation has `location`, DocumentSymbol has `range` + `children`
		const first = raw[0] as any;
		if (first && first.location && !first.range) {
			// Flat SymbolInformation list — synthesize DocumentSymbols
			return (raw as vscode.SymbolInformation[]).map((s) => {
				const ds = new vscode.DocumentSymbol(
					s.name,
					"",
					s.kind,
					s.location.range,
					s.location.range,
				);
				return ds;
			});
		}
		return raw as vscode.DocumentSymbol[];
	}

	private _findEnclosingSymbol(
		flat: Array<{
			symbol: vscode.DocumentSymbol;
			uri: vscode.Uri;
			parent?: vscode.DocumentSymbol;
		}>,
		uri: vscode.Uri,
		position: vscode.Position,
	): vscode.DocumentSymbol | undefined {
		let best: vscode.DocumentSymbol | undefined;
		let bestSize = Number.POSITIVE_INFINITY;
		for (const entry of flat) {
			if (entry.uri.toString() !== uri.toString()) continue;
			const r = entry.symbol.range;
			if (!r.contains(position)) continue;
			if (!CODE_GRAPH_INCLUDED_KINDS.has(entry.symbol.kind)) continue;
			// Pick the smallest enclosing range
			const size =
				(r.end.line - r.start.line) * 10000 +
				(r.end.character - r.start.character);
			if (size < bestSize) {
				bestSize = size;
				best = entry.symbol;
			}
		}
		return best;
	}

	private _registerSymbol(
		table: CodeSymbolTable,
		nameToCanonical: Map<vscode.DocumentSymbol, string>,
		sym: vscode.DocumentSymbol,
		uri: vscode.Uri,
		parent: vscode.DocumentSymbol | undefined,
		fileLabel: string,
		warnings: string[],
	): string | undefined {
		if (!isCodeGraphSymbolName(sym.name)) return undefined;
		const baseName = sym.name.trim();
		let candidate = baseName;
		const existing = table.get(candidate.toLowerCase());
		if (existing) {
			if (
				existing.uri.toString() === uri.toString() &&
				existing.range.isEqual(sym.selectionRange)
			) {
				// Same symbol already registered (can happen with overlapping providers)
				nameToCanonical.set(sym, existing.canonicalName);
				return existing.canonicalName;
			}
			// Collision: disambiguate by parent or file label
			const parentLabel = parent
				? parent.name.trim().replace(/[^A-Za-z0-9_$]/g, "")
				: fileLabel.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9_$]/g, "");
			candidate = `${baseName}_${parentLabel || "ctx"}`;
			let suffixN = 2;
			while (table.has(candidate.toLowerCase())) {
				candidate = `${baseName}_${parentLabel || "ctx"}${suffixN++}`;
			}
			warnings.push(
				`Symbol name collision: "${baseName}" → renamed "${candidate}" (in ${fileLabel})`,
			);
		}
		table.set(candidate.toLowerCase(), {
			canonicalName: candidate,
			kind: sym.kind,
			uri,
			range: sym.selectionRange,
		});
		nameToCanonical.set(sym, candidate);
		return candidate;
	}

	private async _collectFileSymbols(uri: vscode.Uri): Promise<
		| {
				symbols: vscode.DocumentSymbol[];
				flat: Array<{
					symbol: vscode.DocumentSymbol;
					uri: vscode.Uri;
					parent?: vscode.DocumentSymbol;
				}>;
		  }
		| undefined
	> {
		const rawSymbols = await this._getDocumentSymbolsWithRetry(uri);
		if (!rawSymbols || rawSymbols.length === 0) {
			return undefined;
		}
		const flat: Array<{
			symbol: vscode.DocumentSymbol;
			uri: vscode.Uri;
			parent?: vscode.DocumentSymbol;
		}> = [];
		flattenSymbolTree(rawSymbols, uri, undefined, flat);
		return { symbols: rawSymbols, flat };
	}

	private _fileLabel(uri: vscode.Uri): string {
		const parts = uri.path.split("/");
		return parts[parts.length - 1] || uri.path;
	}

	public async buildForDocument(
		doc: vscode.TextDocument,
	): Promise<CodeGraphBuildResult | undefined> {
		const warnings: string[] = [];
		const collected = await this._collectFileSymbols(doc.uri);
		if (!collected) {
			return undefined;
		}
		const { flat } = collected;
		const table: CodeSymbolTable = new Map();
		const nameToCanonical = new Map<vscode.DocumentSymbol, string>();
		const fileLabel = this._fileLabel(doc.uri);

		for (const entry of flat) {
			if (table.size >= CODE_GRAPH_MAX_SYMBOLS) break;
			if (!CODE_GRAPH_INCLUDED_KINDS.has(entry.symbol.kind)) continue;
			this._registerSymbol(
				table,
				nameToCanonical,
				entry.symbol,
				entry.uri,
				entry.parent,
				fileLabel,
				warnings,
			);
		}

		const edgeSet = new Set<string>();
		const addEdge = (a: string, b: string) => {
			if (!a || !b || a === b) return;
			if (edgeSet.size >= CODE_GRAPH_MAX_EDGES) return;
			edgeSet.add(`${a} ${b}`);
		};

		// Contains edges
		for (const entry of flat) {
			const childName = nameToCanonical.get(entry.symbol);
			if (!childName) continue;
			if (entry.parent) {
				const parentName = nameToCanonical.get(entry.parent);
				if (parentName) {
					addEdge(parentName, childName);
				}
			}
		}

		// Reference edges
		for (const entry of flat) {
			const sym = entry.symbol;
			const canonical = nameToCanonical.get(sym);
			if (!canonical) continue;
			if (edgeSet.size >= CODE_GRAPH_MAX_EDGES) break;
			let refs: vscode.Location[] | undefined;
			try {
				refs = await vscode.commands.executeCommand<vscode.Location[]>(
					"vscode.executeReferenceProvider",
					entry.uri,
					sym.selectionRange.start,
				);
			} catch (err) {
				continue;
			}
			if (!refs || refs.length === 0) continue;
			for (const ref of refs) {
				if (edgeSet.size >= CODE_GRAPH_MAX_EDGES) break;
				const enclosing = this._findEnclosingSymbol(
					flat,
					ref.uri,
					ref.range.start,
				);
				if (!enclosing) continue;
				if (enclosing === sym) continue; // skip self-reference at definition
				const callerName = nameToCanonical.get(enclosing);
				if (!callerName) continue;
				addEdge(callerName, canonical);
			}
		}

		if (edgeSet.size === 0 && table.size > 0) {
			// No edges resolved but symbols exist — emit a single line per symbol
			// so InfraNodus at least renders them as isolated nodes.
			for (const rec of table.values()) {
				addEdge(rec.canonicalName, fileLabel.replace(/[^A-Za-z0-9_$]/g, "_"));
			}
		}

		if (warnings.length > 0) {
			for (const w of warnings) this._log(w);
		}

		return {
			edges: Array.from(edgeSet),
			symbolTable: table,
			warnings,
		};
	}

	public async buildForFolder(
		folderUri: vscode.Uri,
	): Promise<CodeGraphBuildResult | undefined> {
		const warnings: string[] = [];
		const files = await this._collectFolderFiles(folderUri);
		if (files.length === 0) return undefined;

		const table: CodeSymbolTable = new Map();
		const nameToCanonical = new Map<vscode.DocumentSymbol, string>();
		const allFlat: Array<{
			symbol: vscode.DocumentSymbol;
			uri: vscode.Uri;
			parent?: vscode.DocumentSymbol;
		}> = [];

		for (const uri of files) {
			if (table.size >= CODE_GRAPH_MAX_SYMBOLS) {
				warnings.push(
					`Symbol cap reached (${CODE_GRAPH_MAX_SYMBOLS}). Truncating.`,
				);
				break;
			}
			const collected = await this._collectFileSymbols(uri);
			if (!collected) continue;
			const fileLabel = this._fileLabel(uri);
			for (const entry of collected.flat) {
				if (table.size >= CODE_GRAPH_MAX_SYMBOLS) break;
				if (!CODE_GRAPH_INCLUDED_KINDS.has(entry.symbol.kind)) continue;
				this._registerSymbol(
					table,
					nameToCanonical,
					entry.symbol,
					entry.uri,
					entry.parent,
					fileLabel,
					warnings,
				);
				allFlat.push(entry);
			}
		}

		const edgeSet = new Set<string>();
		const addEdge = (a: string, b: string) => {
			if (!a || !b || a === b) return;
			if (edgeSet.size >= CODE_GRAPH_MAX_EDGES) return;
			edgeSet.add(`${a} ${b}`);
		};

		// Contains edges
		for (const entry of allFlat) {
			const childName = nameToCanonical.get(entry.symbol);
			if (!childName) continue;
			if (entry.parent) {
				const parentName = nameToCanonical.get(entry.parent);
				if (parentName) addEdge(parentName, childName);
			}
		}

		// Reference edges (folder scope: filter cross-file refs by languageId)
		const langIdCache = new Map<string, string>();
		const getLangId = async (uri: vscode.Uri): Promise<string> => {
			const key = uri.toString();
			const cached = langIdCache.get(key);
			if (cached !== undefined) return cached;
			try {
				const d = await vscode.workspace.openTextDocument(uri);
				langIdCache.set(key, d.languageId);
				return d.languageId;
			} catch {
				langIdCache.set(key, "");
				return "";
			}
		};

		for (const entry of allFlat) {
			if (edgeSet.size >= CODE_GRAPH_MAX_EDGES) break;
			const sym = entry.symbol;
			const canonical = nameToCanonical.get(sym);
			if (!canonical) continue;
			let refs: vscode.Location[] | undefined;
			try {
				refs = await vscode.commands.executeCommand<vscode.Location[]>(
					"vscode.executeReferenceProvider",
					entry.uri,
					sym.selectionRange.start,
				);
			} catch {
				continue;
			}
			if (!refs || refs.length === 0) continue;
			const symLang = await getLangId(entry.uri);
			for (const ref of refs) {
				if (edgeSet.size >= CODE_GRAPH_MAX_EDGES) break;
				if (ref.uri.toString() !== entry.uri.toString()) {
					const refLang = await getLangId(ref.uri);
					if (refLang && symLang && refLang !== symLang) continue;
				}
				const enclosing = this._findEnclosingSymbol(
					allFlat,
					ref.uri,
					ref.range.start,
				);
				if (!enclosing || enclosing === sym) continue;
				const callerName = nameToCanonical.get(enclosing);
				if (!callerName) continue;
				addEdge(callerName, canonical);
			}
		}

		if (edgeSet.size >= CODE_GRAPH_MAX_EDGES) {
			warnings.push(`Edge cap reached (${CODE_GRAPH_MAX_EDGES}). Truncating.`);
		}

		if (warnings.length > 0) {
			for (const w of warnings) this._log(w);
		}

		return { edges: Array.from(edgeSet), symbolTable: table, warnings };
	}

	private async _collectFolderFiles(
		folderUri: vscode.Uri,
	): Promise<vscode.Uri[]> {
		const out: vscode.Uri[] = [];
		const walk = async (dir: vscode.Uri, depth: number): Promise<void> => {
			if (depth > 5) return;
			if (out.length >= CODE_GRAPH_MAX_FOLDER_FILES) return;
			let entries: [string, vscode.FileType][];
			try {
				entries = await vscode.workspace.fs.readDirectory(dir);
			} catch {
				return;
			}
			for (const [name, type] of entries) {
				if (out.length >= CODE_GRAPH_MAX_FOLDER_FILES) return;
				if (name.startsWith(".") || name === "node_modules") continue;
				const child = vscode.Uri.joinPath(dir, name);
				if (type === vscode.FileType.Directory) {
					await walk(child, depth + 1);
				} else if (type === vscode.FileType.File) {
					if (
						/\.(ts|tsx|js|jsx|mjs|cjs|py|java|c|cpp|cc|h|hpp|cs|go|rs|swift|kt|scala|rb|php|lua|fs)$/i.test(
							name,
						)
					) {
						out.push(child);
					}
				}
			}
		};
		await walk(folderUri, 0);
		return out;
	}
}

class InfraNodusViewProvider implements vscode.WebviewViewProvider {
	private _view?: vscode.WebviewView;
	private topicsSubject = new Subject<any>();
	private _topicsSubscription?: Subscription;
	private _lastSearchPattern: string = "";
	private _lastFilesToInclude: string = "";
	private _symbolTable: CodeSymbolTable = new Map();
	private _currentMode: CodeGraphMode = "text";
	private _wordsToHide: string[] = [];
	private _lastProcessedKey: string = "";
	private _initialLoadDoneForKey: string | null = null;
	// Set when the iframe was initialized without a readable key, so the next
	// reload can retry once SecretStorage is available again.
	private _keyAccessFailed = false;
	/**
	 * What the currently open export preview holds, when it isn't just the
	 * analyzed document (e.g. an AI advice response). Used for the manifest
	 * `purpose` field; cleared on every preview request and submit.
	 */
	private _pendingExportSourceLabel?: string;
	private _codeGraphBuilder = new CodeGraphBuilder((msg) =>
		console.log("[InfraNodus CodeGraph]", msg),
	);

	constructor(
		private readonly _extensionUri: vscode.Uri,
		private readonly _context: vscode.ExtensionContext,
		private readonly _clipboardProvider: ClipboardViewProvider,
		private readonly apiKeys: ApiKeyStore,
	) {}

	public getInfraNodusStopwords(): string[] {
		const config = vscode.workspace.getConfiguration("infranodus-graph-view");
		return config.get("stopwords") || ["const", "var", "let"];
	}

	public getPartOfSpeechToProcess(): string {
		const config = vscode.workspace.getConfiguration("infranodus-graph-view");
		return config.get("partOfSpeechToProcess") || "HASHTAGS_AND_WORDS";
	}

	public getContentToSend(): string {
		const config = vscode.workspace.getConfiguration("infranodus-graph-view");
		return config.get("contentToSend") || "PARSED_TEXT_ONLY";
	}

	public getModelToUse(): string {
		const config = vscode.workspace.getConfiguration("infranodus-graph-view");
		return config.get("modelToUse") || "gpt-5.4";
	}

	public resolveWebviewView(
		webviewView: vscode.WebviewView,
		context: vscode.WebviewViewResolveContext,
		_token: vscode.CancellationToken,
	) {
		console.log("[InfraNodus][ext] resolveWebviewView called", {
			viewType: webviewView.viewType,
			visible: webviewView.visible,
		});
		this._view = webviewView;

		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [this._extensionUri],
		};

		webviewView.webview.html = this._getHtmlForWebview(webviewView.webview);
		console.log("[InfraNodus][ext] webview HTML set", {
			htmlLength: webviewView.webview.html.length,
			cspSource: webviewView.webview.cspSource,
		});

		// A freshly resolved webview always has a brand-new, empty iframe, even
		// if the underlying document hasn't changed (the view is disposed when
		// hidden — there is no retainContextWhenHidden). Clear the initial-load
		// guard so the next topicsSubject emission sends a full LOAD_JSON rather
		// than a partial RECALCULATION that the empty iframe can't render.
		this._initialLoadDoneForKey = null;

		// Initialize the webview with the iframe URL
		this.initializeWebview();

		// Process the active document immediately when the view is resolved
		this.processDocument();

		// Subscribe to topics updates. The view is re-resolved every time it
		// becomes visible again (no retainContextWhenHidden), so drop the
		// previous subscription first — otherwise they accumulate and each
		// analysis result gets posted several times (the second copy going out
		// as a spurious RECALCULATION).
		this._topicsSubscription?.unsubscribe();
		this._topicsSubscription = this.topicsSubject.subscribe((data) => {
			console.log("[InfraNodus][ext] topicsSubject next → will post LOAD_JSON to webview", {
				hasEntries: !!data?.entriesAndGraphOfContext,
				hasGraph: !!data?.entriesAndGraphOfContext?.graph,
				topClustersCount:
					data?.entriesAndGraphOfContext?.graph?.graphologyGraph?.attributes
						?.top_clusters?.length,
				nodeCount:
					data?.entriesAndGraphOfContext?.graph?.graphologyGraph?.nodes?.length,
			});
			const rawTopClusters: any[] =
				data.entriesAndGraphOfContext?.graph?.graphologyGraph?.attributes
					?.top_clusters;
			// Strip the leading "N. " numbering the AI sometimes prepends to
			// topic names. Mutate in place so the iframe (which reads aiName
			// straight from the forwarded payload) also renders clean labels.
			if (Array.isArray(rawTopClusters)) {
				rawTopClusters.forEach((topic: any) => {
					if (topic && typeof topic.aiName === "string") {
						topic.aiName = cleanAiTopicName(topic.aiName);
					}
				});
			}
			const topicNames = rawTopClusters?.map((topic: any) => {
				if (topic.aiName) {
					return { id: topic.community, name: topic.aiName };
				}
				return {
					id: topic.community,
					name: topic.nodes
						.map((node: any) => node.nodeName)
						.slice(0, 3)
						.join(" "),
				};
			});

			data.topicNames = topicNames || [];
			// If we have a webview, send the data to it

			if (this._view) {
				const isInitialLoad =
					this._initialLoadDoneForKey !== this._lastProcessedKey;
				if (isInitialLoad) {
					console.log(
						"[InfraNodus][ext] webview.postMessage LOAD_JSON (initial load for key)",
						{ key: this._lastProcessedKey },
					);
					this._view.webview.postMessage({
						type: "LOAD_JSON",
						payload: data,
					});
					this._initialLoadDoneForKey = this._lastProcessedKey;
				} else {
					console.log(
						"[InfraNodus][ext] webview.postMessage RECALCULATION (subsequent update)",
						{ key: this._lastProcessedKey, wordsToHide: this._wordsToHide },
					);
					this._view.webview.postMessage({
						type: "RECALCULATION",
						payload: {
							entriesAndGraphOfContext: data.entriesAndGraphOfContext,
						},
					});
				}
			} else {
				console.warn("[InfraNodus][ext] topicsSubject fired but this._view is missing");
			}
		});

		webviewView.webview.onDidReceiveMessage(async (message) => {
			console.log(
				"[InfraNodus][ext] webview → extension message:",
				{
					command: message?.command,
					type: message?.type,
					keys: message ? Object.keys(message) : [],
				},
			);
			switch (message.command) {
				case "showError":
					vscode.window.showErrorMessage(message.error);
					return;
				case "reload":
					if (this._keyAccessFailed) {
						// The iframe navigates again, so it needs a full LOAD_JSON.
						// Not awaited, as in resolveWebviewView, so processDocument
						// still captures the document that is active right now.
						this._initialLoadDoneForKey = null;
						void this.initializeWebview();
					}
					await this.processDocument();
					return;
				case "updateRemovedNodes": {
					const incoming: string[] = Array.isArray(message.payload)
						? message.payload.filter(
								(w: unknown): w is string => typeof w === "string",
							)
						: [];
					const next = Array.from(new Set(incoming));
					const changed =
						next.length !== this._wordsToHide.length ||
						next.some((w) => !this._wordsToHide.includes(w));
					console.log("[InfraNodus][ext] updateRemovedNodes", {
						incoming: next,
						previous: this._wordsToHide,
						changed,
					});
					if (changed) {
						this._wordsToHide = next;
						await this.processDocument();
					}
					return;
				}
				case "setApiKey":
					vscode.commands.executeCommand("infranodus-graph-view.setApiKey");
					return;
				case "openSettings":
					vscode.commands.executeCommand(
						"workbench.action.openSettings",
						"@ext:infranodus.infranodus-graph-view",
					);
					return;
				case "refreshGraphStats":
					this._clipboardProvider.updateSelectedClusters([]);

					this._clipboardProvider.updateSelectedNodes([], []);

					const originalDotGraph = this._clipboardProvider.getOriginalGraph();
					const originalDotGraphByCluster =
						this._clipboardProvider.getOriginalGraphByCluster();

					this._clipboardProvider.updateSelectedDotGraph({
						dotGraph: originalDotGraph,
						dotGraphByCluster: originalDotGraphByCluster,
					});

					return;
				case "forwardToClipboard":
					console.log("Forwarding message to clipboard provider:", message);
					if (message.type == "UPDATE_SELECTED_NODES") {
						this._clipboardProvider.updateSelectedNodes(
							message.payload.selectedNodes,
							message.payload.connectedNodes,
						);
						return;
					} else if (message.type == "UPDATE_GROUPS") {
						this._clipboardProvider.updateSelectedClusters(
							message.payload.selectedClusters,
						);
						return;
					}
				case "processExternalAction":
					// action=search graph events: "click" navigates to the last-clicked
					// concept in the analyzed files, "search" runs Find-in-Files for
					// the full node list (wikilinks unwrapped, all words required).
					// Mirrors infranodus-obsidian-plugin GraphView.tsx behavior.
					// The graph sends two shapes: { payload: { action: { type, nodes } } }
					// (current build) and { payload: { type, nodes } } (newer envelope).
					const rawPayloadAction = message.payload?.action;
					const navPayloadType: string | undefined =
						rawPayloadAction &&
						typeof rawPayloadAction === "object" &&
						typeof rawPayloadAction.type === "string"
							? rawPayloadAction.type
							: typeof message.payload?.type === "string"
								? message.payload.type
								: undefined;
					const navPayloadNodes: unknown =
						rawPayloadAction &&
						typeof rawPayloadAction === "object" &&
						Array.isArray(rawPayloadAction.nodes)
							? rawPayloadAction.nodes
							: Array.isArray(message.payload?.nodes)
								? message.payload.nodes
								: [];

					if (navPayloadType === "click" || navPayloadType === "search") {
						const tokens = (navPayloadNodes as unknown[])
							.map((raw) => {
								const node = String(raw ?? "");
								const wikilink = node.match(/^\[\[(.+)\]\]$/);
								if (wikilink) {
									return wikilink[1].replace(/_/g, " ").trim();
								}
								return node.trim();
							})
							.filter((t) => t.length > 0);

						if (tokens.length === 0) {
							console.log(
								`[InfraNodus] ${navPayloadType} event with no usable nodes`,
							);
							break;
						}

						// Code-mode: jump to symbol definition via the per-graph symbol table.
						if (this._currentMode === "code" && this._symbolTable.size > 0) {
							const lastToken = tokens[tokens.length - 1]
								?.toLowerCase()
								.replace(/\s+/g, "");
							const symbol = lastToken
								? this._symbolTable.get(lastToken)
								: undefined;
							if (symbol) {
								try {
									const doc = await vscode.workspace.openTextDocument(
										symbol.uri,
									);
									const editor = await vscode.window.showTextDocument(doc);
									editor.revealRange(
										symbol.range,
										vscode.TextEditorRevealType.InCenter,
									);
									editor.selection = new vscode.Selection(
										symbol.range.start,
										symbol.range.start,
									);
									console.log(
										`[InfraNodus] ${navPayloadType} → navigate to symbol`,
										{
											canonicalName: symbol.canonicalName,
											uri: symbol.uri.toString(),
										},
									);
									break;
								} catch (err) {
									console.warn(
										"[InfraNodus] failed to navigate to symbol, falling back to find-in-files",
										err,
									);
								}
							}
							// fall through to find-in-files if not resolvable
						}

						const filesToInclude = this.generateCurrentUrl();
						const searchPattern =
							navPayloadType === "click"
								? this.generateSearchPatternFromArray([
										tokens[tokens.length - 1],
									])
								: this.generateAndSearchPatternFromArray(tokens);

						this._lastSearchPattern = searchPattern;
						this._lastFilesToInclude = filesToInclude;
						console.log(`[InfraNodus] ${navPayloadType} → find-in-files`, {
							searchPattern,
							filesToInclude,
							tokens,
						});
						await this.executeFileSearch({
							searchPattern,
							filesToInclude,
							triggerSearch: true,
						});
						break;
					}

					// Dual-shape contract: when the graph emits a v1+ meta envelope,
					// trust meta.action. Selection state was already propagated via
					// UPDATE_SELECTED_NODES / UPDATE_GROUPS before EXTERNAL_ACTION
					// arrived (microtask-sequenced graph-side), so the existing
					// _clipboardProvider getters return the correct values.
					const externalActionMeta = message.payload?.meta;
					const rawActionMessage =
						externalActionMeta && externalActionMeta.version >= 1
							? externalActionMeta.action
							: message.payload?.action;
					const actionMessage =
						rawActionMessage === "summarize" &&
						externalActionMeta?.scope === "graph_topics"
							? "graph summary"
							: rawActionMessage;
					console.log(
						"[InfraNodus] processExternalAction received:",
						actionMessage,
						externalActionMeta ? { meta: externalActionMeta } : "",
					);

					if (
						actionMessage &&
						actionMessage.type == "statement" &&
						actionMessage.nodes
					) {
						const searchPattern = this.generateAndSearchPatternFromArray(
							actionMessage.nodes,
						);

						const filesToInclude = this.generateCurrentUrl();

						await this.executeFileSearch({ searchPattern, filesToInclude });

						break;
					}

					if (
						actionMessage &&
						actionMessage.type == "statement" &&
						(actionMessage.mode == "locate_topics" ||
							actionMessage.mode == "locate_gaps")
					) {
						const selectedTopics = actionMessage.selectedTopics;
						const statements = this._clipboardProvider.getCurrentStatements();

						const filteredContents = this.getTopStatementsOfTopics({
							statements,
							selectedTopics,
						});

						const searchPattern =
							this.generateSearchPatternFromArray(filteredContents);

						const filesToInclude = this.generateCurrentUrl();

						await this.executeFileSearch({ searchPattern, filesToInclude });

						break;
					}

					if (
						actionMessage != "question" &&
						actionMessage != "develop" &&
						actionMessage != "transcend" &&
						actionMessage != "summarize" &&
						actionMessage != "graph summary" &&
						actionMessage != "chat" &&
						actionMessage != "context" &&
						actionMessage != "context_gap"
					)
						break;

					const statements = this._clipboardProvider.getCurrentStatements();
					// Prefer the meta envelope's nodes/topics when present — it
					// reflects the selection (manual or auto) at click time and
					// avoids races with UPDATE_SELECTED_NODES propagation. Fall
					// back to clipboard-provider state for legacy hosts.
					const metaIsV1 =
						externalActionMeta && externalActionMeta.version >= 1;
					const selectedWords: string[] = metaIsV1
						? Array.isArray(externalActionMeta.nodes)
							? externalActionMeta.nodes.map(String)
							: []
						: this._clipboardProvider.getSelectedNodes();
					const selectedClusters: string[] = metaIsV1
						? Array.isArray(externalActionMeta.topics)
							? externalActionMeta.topics.map(String)
							: []
						: this._clipboardProvider.getSelectedClusters();

					const filesToInclude = this.generateCurrentUrl();

					if (actionMessage == "context" || actionMessage == "context_gap") {
						const fullContent = this._clipboardProvider.getCurrentContent();
						const chips = this.buildContextChips();
						const allTopicNames = this._clipboardProvider.getTopicNames();
						const topicNamesById = new Map<string, string>(
							allTopicNames.map((t) => [String(t.id), t.name]),
						);

						// `statementsList` is what the webview renders as cards; when
						// no concept/topic is selected we fall back to a single card
						// holding the full analyzed content so the panel still works.
						let statementsList: string[] = fullContent ? [fullContent] : [];
						let scopeLabel = "All analyzed context";
						let emptyReason = "";

						if (selectedWords.length > 0) {
							// statementHashtags entries may arrive as "concept",
							// "#concept", or "[[concept]]" (with underscores for spaces).
							// Normalize both sides to a bare lowercase token before
							// matching so the form on either side doesn't matter.
							const normalizeConcept = (raw: unknown): string => {
								let s = String(raw ?? "").trim();
								const wiki = s.match(/^\[\[(.+)\]\]$/);
								if (wiki) s = wiki[1];
								s = s.replace(/^#+/, "");
								return s.replace(/_/g, " ").trim().toLowerCase();
							};
							const lowerWords = selectedWords
								.map(normalizeConcept)
								.filter((w: string) => w.length > 0);
							const scored = statements
								.map((s: any) => {
									const content = String(s?.content ?? "");
									const tags: string[] = Array.isArray(
										s?.statementHashtags,
									)
										? s.statementHashtags
												.map(normalizeConcept)
												.filter((t: string) => t.length > 0)
										: [];
									const tagSet = new Set(tags);
									const matches = lowerWords.reduce(
										(n: number, w: string) =>
											tagSet.has(w) ? n + 1 : n,
										0,
									);
									return { content, matches };
								})
								.filter((entry) => entry.matches > 0);

							const bestMatchCount = scored.reduce(
								(max, entry) => (entry.matches > max ? entry.matches : max),
								0,
							);

							statementsList = scored
								.filter((entry) => entry.matches === bestMatchCount)
								.map((entry) => entry.content);

							scopeLabel = `Concepts: ${selectedWords.join(", ")}`;
							if (bestMatchCount > 0 && bestMatchCount < selectedWords.length) {
								scopeLabel += ` (best overlap: ${bestMatchCount}/${selectedWords.length})`;
							}
							if (statementsList.length === 0) {
								emptyReason = "No statements reference the selected concepts.";
							}
						} else if (selectedClusters.length > 0) {
							const topicLabels = selectedClusters.map(
								(id) => topicNamesById.get(String(id)) || `Topic ${id}`,
							);
							if (actionMessage == "context_gap") {
								statementsList = this.getTopStatementsOfTopics({
									statements,
									selectedTopics: selectedClusters,
								}).map(String);
								scopeLabel = `Gap top statements: ${topicLabels.join(", ")}`;
								if (statementsList.length === 0) {
									emptyReason =
										"No top statements found for the selected topics.";
								}
							} else {
								statementsList = this.getAllStatementsOfTopics({
									statements,
									selectedTopics: selectedClusters,
								}).map(String);
								scopeLabel = `Topics: ${topicLabels.join(", ")}`;
								if (statementsList.length === 0) {
									emptyReason = "No statements found in the selected topics.";
								}
							}
						}

						const contextText = statementsList.join("\n\n");

						this._view?.webview.postMessage({
							command: "showAnalyzedContext",
							contextText,
							statements: statementsList,
							chips,
							scopeLabel,
							emptyReason,
						});

						if (!fullContent) {
							vscode.window.showInformationMessage(
								"No analyzed context available yet. Analyze a document first.",
							);
						}

						break;
					}

					let statementsToUse: string[] = [];
					let pendingSearchPattern = "";

					if (selectedWords.length == 0 && selectedClusters.length == 0) {
						// No selection means no targeted file search. Keep the prompt
						// graph-based, but do not create a huge all-statements query.
						statementsToUse = [];
					}

					if (selectedWords.length > 0) {
						pendingSearchPattern =
							this.generateSearchPatternFromArray(selectedWords);

						statementsToUse = statements
							.filter((statement: any) =>
								selectedWords.some((word: string) =>
									statement.content.toLowerCase().includes(word.toLowerCase()),
								),
							)
							.map((statement: any) => statement.content);
					}

					if (selectedClusters.length > 0 && selectedWords.length == 0) {
						statementsToUse =
							actionMessage == "summarize" ||
							actionMessage == "graph summary" ||
							actionMessage == "context" ||
							actionMessage == "develop" ||
							actionMessage == "transcend" ||
							actionMessage == "question"
								? this.getAllStatementsOfTopics({
										statements,
										selectedTopics: selectedClusters,
									})
								: this.getTopStatementsOfTopics({
										statements,
										selectedTopics: selectedClusters,
									});
						pendingSearchPattern =
							this.generateSearchPatternFromArray(statementsToUse);
					}

					this._lastSearchPattern = pendingSearchPattern;
					this._lastFilesToInclude = filesToInclude;
					console.log("[InfraNodus] AI action prepared", {
						action: actionMessage,
						selectedWords: selectedWords.length,
						selectedClusters: selectedClusters.length,
						statementsToUse: statementsToUse.length,
						hasGraph: !!this._clipboardProvider.getCurrentGraph(),
						viewExists: !!this._view,
					});

					setTimeout(() => {
						// Build a selection-scoped DOT graph from the meta-derived
						// selection so the prompt matches what the user has highlighted
						// (concepts subgraph / topic clusters / full graph if nothing).
						// Topic names (AI-generated where available) are passed in so
						// each cluster is rendered as `Topic Name:\n<edge list>`.
						const allTopicNames = this._clipboardProvider.getTopicNames();
						const topicNamesById = new Map<string, string>(
							allTopicNames.map((t) => [String(t.id), t.name]),
						);
						console.log("[InfraNodus] topic-name map", {
							action: actionMessage,
							selectedClusters,
							topicCount: allTopicNames.length,
							sample: allTopicNames.slice(0, 5),
						});
						const graphToUse = this._clipboardProvider.buildScopedDotGraph({
							nodes: selectedWords,
							topics: selectedClusters,
							topicNamesById,
						});
						const contentToUse = statementsToUse.join("\n\n");
						console.log("[InfraNodus] AI action posting prompt", {
							action: actionMessage,
							hasGraph: !!graphToUse,
							viewExists: !!this._view,
						});
						if (graphToUse) {
							const adviceRequestId = `${Date.now()}-${actionMessage}`;
							const prefix = this.generatePrefix(actionMessage);
							// Topic-name labelling: include AI-generated topic names
							// (or fallback) when topics are involved — either an
							// explicit cluster selection, or the whole-graph
							// "graph summary" action which targets all topics.
							let contentWithPrefix = `${prefix}\n\n${graphToUse}`;
							// The backend prompt is graph-only: the underlying statements
							// are shown in the preview/clipboard for transparency but are
							// NOT sent to the AI (kept out of both the prompt and the
							// promptContext field below).
							const contentForBackend = graphToUse;
							if (contentToUse) {
								const contextBlock = `\n\nAnd take this context into account:\n\n${contentToUse}`;
								contentWithPrefix += contextBlock;
							}
							vscode.env.clipboard.writeText(contentWithPrefix);

							this._clipboardProvider.appendPromptLog({
								action: actionMessage,
								prompt: contentWithPrefix,
							});

							this._view?.webview.postMessage({
								command: "showPrompt",
								action: actionMessage,
								label: this.getActionLabel(actionMessage),
								prompt: contentWithPrefix,
								canFindInFiles: !!pendingSearchPattern,
								adviceRequestId,
								isAdviceLoading:
									!!this.getGraphAiAdviceRequestMode(actionMessage),
								modelToUse: this.getModelToUse(),
							});

							vscode.window.showInformationMessage(
								"Copied AI prompt with the graph structure to clipboard. See the InfraNodus Log view for details.",
							);

							const requestMode =
								this.getGraphAiAdviceRequestMode(actionMessage);
							if (requestMode) {
								void this.requestGraphAiAdvice({
									action: actionMessage,
									adviceRequestId,
									requestMode,
									prompt: contentForBackend,
									promptContext: "",
									pinnedNodes: selectedWords,
									topicsToProcess: selectedClusters,
								});
							}
						}
					}, 500);

					break;
				case "findInFiles":
					if (this._lastSearchPattern) {
						await this.executeFileSearch({
							searchPattern: this._lastSearchPattern,
							filesToInclude:
								this._lastFilesToInclude || this.generateCurrentUrl(),
						});
					} else {
						vscode.window.showInformationMessage(
							"Nothing to search for. Trigger an AI action on the graph first.",
						);
					}
					return;
				case "findStatementInContext": {
					const rawStatement = String(message.statement ?? "").trim();
					if (!rawStatement) return;
					await this.executeFileSearch({
						searchPattern: this.generateSearchPatternFromArray([rawStatement]),
						filesToInclude: this.generateCurrentUrl(),
						triggerSearch: true,
					});
					return;
				}
				case "exportAnalyzedContextToInfraNodus":
					if (await this.exportBlockedReason()) {
						return;
					}
					await this.exportAnalyzedContextToInfraNodus();
					return;
				case "requestAiAdviceExportPreview": {
					const blocked = await this.exportBlockedReason();
					if (blocked) {
						this._view?.webview.postMessage({
							command: "exportPreviewUnavailable",
							reason: blocked,
						});
						return;
					}
					const previewText = (message.text || "").toString();
					const adviceKindRaw = (message.adviceKind || "advice").toString();
					if (!previewText.trim()) {
						this._view?.webview.postMessage({
							command: "exportPreviewUnavailable",
							reason: "No AI response available to export yet.",
						});
						vscode.window.showInformationMessage(
							"No AI response available to export yet.",
						);
						return;
					}
					const defaultName = this.getAiAdviceExportGraphName(adviceKindRaw);
					// Remember what the preview holds so the manifest entry
					// written after submit says "AI <kind> response" rather than
					// pointing at the analyzed document.
					this._pendingExportSourceLabel = `AI ${adviceKindRaw} response`;
					this._view?.webview.postMessage({
						command: "showExportPreview",
						defaultName,
						text: previewText,
						manifestAvailable: await this.hasWorkspaceManifest(),
					});
					return;
				}
				case "requestExportPreview": {
					const blocked = await this.exportBlockedReason();
					if (blocked) {
						this._view?.webview.postMessage({
							command: "exportPreviewUnavailable",
							reason: blocked,
						});
						return;
					}
					const previewText = this._clipboardProvider.getCurrentContent() || "";
					const defaultName = this.getDefaultExportGraphName();
					this._pendingExportSourceLabel = undefined;
					if (!previewText) {
						this._view?.webview.postMessage({
							command: "exportPreviewUnavailable",
							reason:
								"No analyzed context available yet. Analyze a document first.",
						});
						vscode.window.showInformationMessage(
							"No analyzed context available yet. Analyze a document first.",
						);
						return;
					}
					this._view?.webview.postMessage({
						command: "showExportPreview",
						defaultName,
						text: previewText,
						manifestAvailable: await this.hasWorkspaceManifest(),
					});
					return;
				}
				case "submitExportToInfraNodus": {
					const blocked = await this.exportBlockedReason();
					if (blocked) {
						this._view?.webview.postMessage({
							command: "exportToInfraNodusResult",
							success: false,
							error: blocked,
						});
						return;
					}
					const submitName = (message.name || "").toString().trim();
					const submitText = (message.text || "").toString();
					if (!submitName) {
						this._view?.webview.postMessage({
							command: "exportToInfraNodusResult",
							success: false,
							error: "Graph name is required",
						});
						return;
					}
					if (!submitText.trim()) {
						this._view?.webview.postMessage({
							command: "exportToInfraNodusResult",
							success: false,
							error: "Cannot export empty content",
						});
						return;
					}
					const sourceLabel = this._pendingExportSourceLabel;
					this._pendingExportSourceLabel = undefined;
					const result = await this.exportTextToInfraNodus({
						name: submitName,
						text: submitText,
						sourceLabel,
						// Absent (older webview state) means "yes" — the checkbox
						// ships ticked.
						saveToManifest: message.saveToManifest !== false,
					});
					this._view?.webview.postMessage({
						command: "exportToInfraNodusResult",
						success: result.success,
						error: result.error,
						graphName: submitName,
					});
					return;
				}
				case "copyGraphToClipboard":
					const graphContent = this._clipboardProvider.getCurrentGraph();
					if (graphContent) {
						const prefix =
							"Use the following knowledge graph data to make your response more precise";
						const contentWithPrefix = `${prefix}\n\n${graphContent}`;
						vscode.env.clipboard.writeText(contentWithPrefix);
						vscode.window.showInformationMessage(
							"Graph data copied to clipboard. You can paste it into an AI chat.",
						);
					}
					break;
				case "copyStatementToClipboard":
					vscode.env.clipboard.writeText(message.text || "");
					break;
			}
		});
	}

	public async executeFileSearch({
		searchPattern,
		filesToInclude,
		triggerSearch = false,
	}: {
		searchPattern: string;
		filesToInclude: string;
		triggerSearch?: boolean;
	}) {
		return await vscode.commands.executeCommand(
			"workbench.action.findInFiles",
			{
				query: searchPattern,
				isRegex: true,
				isCaseSensitive: false,
				matchWholeWord: false,
				triggerSearch,
				filesToInclude: filesToInclude,
			},
		);
	}

	public generateSearchPatternFromArray(array: string[]): string {
		// Escape special regex characters in the node text
		return array
			.map((node: string) =>
				// Escape special regex characters in the node text
				node.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
			)
			.join("|");
	}

	public generateAndSearchPatternFromArray(array: string[]): string {
		return (
			"^" +
			array
				.map(
					(node: string) =>
						// Escape special regex characters and wrap in positive lookahead
						`(?=.*${node.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`,
				)
				.join("") +
			".*$"
		);
	}

	public getTopStatementsOfTopics({
		statements,
		selectedTopics,
	}: {
		statements: any[];
		selectedTopics: string[];
	}) {
		return statements
			.filter((statement) =>
				selectedTopics.includes(statement.topStatementOfCommunity),
			)
			.map((statement) => statement.content);
	}

	public getAllStatementsOfTopics({
		statements,
		selectedTopics,
	}: {
		statements: any[];
		selectedTopics: string[];
	}) {
		return statements
			.filter(
				(statement) =>
					selectedTopics.includes(statement.topStatementCommunity) ||
					selectedTopics.includes(statement.topStatementOfCommunity),
			)
			.map((statement) => statement.content);
	}

	public generateCurrentUrl() {
		return this._clipboardProvider.getCurrentUrl()
			? this._clipboardProvider.getCurrentUrl()
			: vscode.workspace.asRelativePath(
					vscode.window.activeTextEditor?.document.uri.fsPath || "",
				);
	}

	public buildContextChips(): { label: string; tooltip: string }[] {
		const url = this._clipboardProvider.getCurrentUrl();
		if (!url) return [];
		if (url === "*") {
			return [
				{
					label: "Workspace diff",
					tooltip: "Git diff across the repository",
				},
			];
		}
		return url
			.split(",")
			.map((p) => p.trim())
			.filter((p) => p.length > 0)
			.map((p) => {
				const segments = p.split(/[\\/]/).filter(Boolean);
				const label = segments[segments.length - 1] || p;
				return { label, tooltip: p };
			});
	}

	public generatePrefix(action: string): string {
		const config = vscode.workspace.getConfiguration("infranodus-graph-view");
		// Transcend is now emitted directly by the graph. The legacy
		// useTranscendMode setting is no longer surfaced in package.json but is
		// still honored here so existing user settings.json values keep working.
		if (
			action === "transcend" ||
			(action === "develop" && config.get<boolean>("useTranscendMode"))
		) {
			return "Find an idea that transcends the current graph structure and concepts and connects them to something new";
		}
		// The "Develop" and "Chat" prompts are user-configurable via settings.
		const userConfigurable: Record<string, { key: string; fallback: string }> =
			{
				develop: {
					key: "customAIPrompt",
					fallback:
						"Generate an idea that uses the current context and the graph structure below:",
				},
				chat: {
					key: "customAIChatPrompt",
					fallback:
						"Use the graph and context below to start a discussion. Answer follow-up questions referring to the graph structure when relevant.",
				},
			};
		const configurable = userConfigurable[action];
		if (configurable) {
			const fromConfig = config.get<string>(configurable.key);
			return fromConfig || configurable.fallback;
		}
		const builtIn: Record<string, string> = {
			question:
				"Generate a question that uses the current context and the graph structure below:",
			summarize:
				"Summarize the content using the current context and the graph structure below:",
			"graph summary":
				"Summarize the content using the current context and the graph structure below:",
			context:
				"Retrieve the most relevant content from the current context that relates to the graph structure below:",
			context_gap:
				"Find the gap in the current context that would bridge the graph structure below:",
		};
		return builtIn[action] || "";
	}

	public getActionLabel(action: string): string {
		const labelMap: Record<string, string> = {
			question: "Question",
			develop: "Idea",
			transcend: "Transcend",
			summarize: "Summary",
			"graph summary": "Graph Summary",
			chat: "Chat",
			context: "Context",
			context_gap: "Context Gap",
		};
		return labelMap[action] || action;
	}

	private getGraphAiAdviceRequestMode(
		action: string,
	): GraphAiAdviceRequestMode | undefined {
		if (action === "transcend") {
			return "transcend";
		}
		if (action === "develop") {
			// Backward compat: the useTranscendMode setting is no longer
			// declared in package.json but is still honored if present in
			// user settings.json from an earlier version.
			const useTranscend = vscode.workspace
				.getConfiguration("infranodus-graph-view")
				.get<boolean>("useTranscendMode");
			return useTranscend ? "transcend" : "develop";
		}
		const requestModeMap: Record<string, GraphAiAdviceRequestMode> = {
			question: "question",
			summarize: "summary",
			"graph summary": "graph summary",
		};
		return requestModeMap[action];
	}

	private async requestGraphAiAdvice({
		action,
		adviceRequestId,
		requestMode,
		prompt,
		promptContext,
		pinnedNodes,
		topicsToProcess,
	}: {
		action: string;
		adviceRequestId: string;
		requestMode: GraphAiAdviceRequestMode;
		prompt: string;
		promptContext: string;
		pinnedNodes: string[];
		topicsToProcess: string[];
	}) {
		const graph = this._clipboardProvider.getCurrentGraphObject();
		const statements = this._clipboardProvider.getCurrentStatementsObject();

		if (!graph?.nodes || !graph?.edges || !graph?.attributes) {
			this._view?.webview.postMessage({
				command: "showGraphAiAdviceError",
				adviceRequestId,
				error:
					"No Graphology graph is available yet. Analyze a document first.",
			});
			vscode.window.showWarningMessage(
				"InfraNodus could not request AI advice: no Graphology graph is available yet.",
			);
			return;
		}

		try {
			// Inside the try so a SecretStorage failure reaches the webview
			// error path below instead of leaving the panel loading.
			const apiKey = await this.getApiKey();
			if (!apiKey) {
				this.notifyNoApiKey();
			}

			const formattedApiKey = this.formatAuthHeader(apiKey);

			const aiAdviceUrl = `${this.getServerUrl()}/api/v1/graphAiAdvice`;
			console.log("[InfraNodus][ext] POST →", aiAdviceUrl, {
				action,
				requestMode,
				modelToUse: this.getModelToUse(),
				promptLength: prompt?.length || 0,
				pinnedNodesCount: pinnedNodes?.length || 0,
				topicsToProcessCount: topicsToProcess?.length || 0,
				hasAuth: !!formattedApiKey,
			});
			const response = await axios.post(
				aiAdviceUrl,
				{
					prompt,
					userPrompt: prompt ? [{ role: "user", content: prompt }] : [],
					promptContext,
					promptChatContext: [],
					requestMode,
					modelToUse: this.getModelToUse(),
					pinnedNodes,
					topicsToProcess,
					graph,
					statements,
				},
				{
					headers: {
						"Content-Type": "application/json",
						Authorization: formattedApiKey,
					},
				},
			);
			console.log("[InfraNodus][ext] POST ← graphAiAdvice", {
				status: response.status,
				hasError: !!response.data?.error,
				responseKeys: response.data ? Object.keys(response.data) : [],
			});

			if (response.status !== 200) {
				throw new Error(formatNon200Error("graphAiAdvice", response));
			}

			if (response.data?.error) {
				const errorText =
					typeof response.data.error === "string"
						? response.data.error
						: JSON.stringify(response.data.error);
				throw new Error(errorText);
			}

			this._clipboardProvider.updateGraphAiAdvice({
				action,
				requestMode,
				response: response.data,
			});
			this._view?.webview.postMessage({
				command: "showGraphAiAdvice",
				adviceRequestId,
				responses: this.formatGraphAiAdviceResponses(response.data),
			});
		} catch (error) {
			const message = getInfraNodusRequestErrorMessage(error);
			logInfraNodusRequestError(error);
			this._view?.webview.postMessage({
				command: "showGraphAiAdviceError",
				adviceRequestId,
				error: message,
			});
			if (isInfraNodusAuthError(error)) {
				this.notifyApiKeyNeeded(message);
			} else {
				vscode.window.showWarningMessage(
					`Could not generate InfraNodus AI advice: ${message}`,
				);
			}
		}
	}

	private formatGraphAiAdviceResponses(data: any): string[] {
		const aiAdvice = data?.aiAdvice;
		if (Array.isArray(aiAdvice)) {
			const adviceTexts = aiAdvice
				.map((advice) => {
					if (typeof advice === "string") {
						return advice;
					}
					return advice?.text || advice?.content || "";
				})
				.filter(Boolean);

			if (adviceTexts.length > 0) {
				return adviceTexts;
			}
		}

		if (typeof aiAdvice === "string") {
			return [aiAdvice];
		}

		return [JSON.stringify(data, null, 2)];
	}

	public async getApiKey(): Promise<string | undefined> {
		try {
			return await this.apiKeys.get();
		} catch {
			const message = "InfraNodus could not access or verify SecretStorage. Check your system keychain and retry. No legacy key was removed.";
			void vscode.window.showErrorMessage(message);
			throw new Error(message);
		}
	}

	private notifyNoApiKey() {
		const setKey = "Set API Key";
		const getKey = "Get an API Key";
		vscode.window
			.showInformationMessage(
				"InfraNodus is running without an API key — some features may be unavailable or rate-limited. Get a key at https://infranodus.com/api-access and add it with the \"InfraNodus Graph: Set API Key\" command.",
				setKey,
				getKey,
			)
			.then((choice) => {
				if (choice === setKey) {
					vscode.commands.executeCommand(
						"infranodus-graph-view.setApiKey",
					);
				} else if (choice === getKey) {
					vscode.env.openExternal(
						this.withUtm("https://infranodus.com/api-access"),
					);
				}
			});
	}

	/**
	 * The server rejected the request with a "log in" error — either the free
	 * allowance is exhausted, the key is invalid, or it has expired. Show a
	 * popup with quick actions to get/update the key.
	 */
	private notifyApiKeyNeeded(serverMessage?: string) {
		const setKey = "Set API Key";
		const getKey = "Get an API Key";
		const fallback =
			"InfraNodus needs an API key for this request — your free allowance may be exhausted or the existing key is no longer valid. Get a key at https://infranodus.com/api-access and add it with the \"InfraNodus Graph: Set API Key\" command.";
		const message =
			serverMessage && serverMessage.trim().length > 0
				? serverMessage
				: fallback;
		vscode.window
			.showInformationMessage(message, setKey, getKey)
			.then((choice) => {
				if (choice === setKey) {
					vscode.commands.executeCommand(
						"infranodus-graph-view.setApiKey",
					);
				} else if (choice === getKey) {
					vscode.env.openExternal(
						this.withUtm("https://infranodus.com/api-access"),
					);
				}
			});
	}

	/**
	 * Returns undefined when the user has an API key configured (export may
	 * proceed). Otherwise returns the reason export is blocked: no key (an
	 * export-specific popup explains that anonymous requests cannot persist
	 * graphs) or a failed key lookup (already reported by getApiKey).
	 */
	private async exportBlockedReason(): Promise<string | undefined> {
		let apiKey: string | undefined;
		try {
			apiKey = await this.getApiKey();
		} catch (error) {
			// getApiKey already reported the failure. Return its message so
			// every caller can finish its webview response with the real cause.
			return getInfraNodusRequestErrorMessage(error);
		}
		if (apiKey) return undefined;

		const signUp = "Sign Up";
		const setKey = "Set API Key";
		vscode.window
			.showInformationMessage(
				"Exporting to InfraNodus requires a free account. Anonymous requests run the analysis but cannot save graphs. Sign up for a free account at https://infranodus.com to export and save data to graphs, then run the \"InfraNodus Graph: Set API Key\" command.",
				signUp,
				setKey,
			)
			.then((choice) => {
				if (choice === signUp) {
					vscode.env.openExternal(
						this.withUtm("https://infranodus.com/api-access"),
					);
				} else if (choice === setKey) {
					vscode.commands.executeCommand(
						"infranodus-graph-view.setApiKey",
					);
				}
			});
		return "An InfraNodus account is required to export.";
	}

	private formatAuthHeader(apiKey: string | undefined): string {
		if (!apiKey) return "Bearer ";
		return apiKey.startsWith("Bearer ") ? apiKey : `Bearer ${apiKey}`;
	}

	/**
	 * Append `utm_source=vscode_extension` to any URL we open externally from
	 * the extension UI, so traffic originating from VS Code is attributable.
	 * Preserves existing query strings and fragments.
	 */
	private withUtm(rawUrl: string): vscode.Uri {
		const UTM = "utm_source=vscode_extension";
		let url = rawUrl;
		let fragment = "";
		const hashIndex = url.indexOf("#");
		if (hashIndex !== -1) {
			fragment = url.slice(hashIndex);
			url = url.slice(0, hashIndex);
		}
		if (!/[?&]utm_source=/.test(url)) {
			url += url.includes("?") ? `&${UTM}` : `?${UTM}`;
		}
		return vscode.Uri.parse(url + fragment);
	}

	public getDefaultExportGraphName(): string {
		return (
			this._clipboardProvider.getCurrentUrl()?.split(/[\\/]/).pop() ||
			"vscode-context"
		);
	}

	/**
	 * Default graph name for AI-advice exports.
	 * Format: <analyzed-file>-ai-<kind-slug>
	 * Example: extension.ts-ai-idea, README.md-ai-bridge-gap
	 */
	public getAiAdviceExportGraphName(adviceKind: string): string {
		const base = this.getDefaultExportGraphName();
		const slug =
			adviceKind
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-+|-+$/g, "") || "advice";
		return `${base}-ai-${slug}`;
	}

	public async exportTextToInfraNodus({
		name,
		text,
		sourceLabel,
		saveToManifest = true,
	}: {
		name: string;
		text: string;
		/**
		 * What was exported, for the manifest's `purpose` field — e.g.
		 * "AI idea response". Defaults to the analyzed document itself.
		 */
		sourceLabel?: string;
		/**
		 * Whether to register the graph in the workspace's
		 * infranodus/manifest.json. The export preview lets the user untick
		 * this; it has no effect in workspaces without a manifest.
		 */
		saveToManifest?: boolean;
	}): Promise<{ success: boolean; error?: string }> {
		// Anonymous requests cannot persist graphs server-side (the InfraNodus
		// API forces doNotSave=true for the demo apiToken). Block here and
		// show the dedicated sign-up prompt instead of making a request that
		// would silently succeed but save nothing.
		const blocked = await this.exportBlockedReason();
		if (blocked) {
			return { success: false, error: blocked };
		}

		const exportStopwords = Array.from(
			new Set([...this.getInfraNodusStopwords(), ...this._wordsToHide]),
		);
		const exportContextSettings: Record<string, any> = {
			partOfSpeechToProcess: this.getPartOfSpeechToProcess(),
			doubleSquarebracketsProcessing: "PROCESS_AS_HASHTAGS",
			mentionsProcessing: "CONNECT_TO_ALL_CONCEPTS",
		};
		if (exportStopwords.length > 0) {
			exportContextSettings.stopwords = exportStopwords;
			exportContextSettings.lemmatizeHashtags = true;
		}
		const textRequest = {
			name,
			text,
			aiTopics: true,
			contextSettings: exportContextSettings,
		};

		try {
			// Inside the try so a SecretStorage failure returns an export
			// error to the webview instead of rejecting.
			const apiKey = await this.getApiKey();
			const formattedApiKey = this.formatAuthHeader(apiKey);
			this._view?.webview.postMessage({ command: "showLoading" });
			// extendedGraphSummary + includeGraphSummary carry the topics,
			// content gaps and structural overview we record in
			// infranodus/manifest.json — same request, no extra round-trip.
			const exportUrl = `${this.getServerUrl()}/api/v1/graphAndStatements?doNotSave=false&addstats=true&extendedGraphSummary=true&includeGraphSummary=true&contextName=${encodeURIComponent(name)}`;
			console.log("[InfraNodus][ext] POST →", exportUrl, {
				name,
				textLength: text?.length || 0,
				hasAuth: !!formattedApiKey,
			});
			const response = await axios.post(
				exportUrl,
				textRequest,
				{
					headers: {
						"Content-Type": "application/json",
						Authorization: formattedApiKey,
					},
				},
			);
			console.log("[InfraNodus][ext] POST ← graphAndStatements (export)", {
				status: response.status,
				hasError: !!response.data?.error,
			});

			if (response.status !== 200) {
				throw new Error(
					formatNon200Error("graphAndStatements (export)", response),
				);
			}

			if (response.data?.error) {
				const errorText =
					typeof response.data.error === "string"
						? response.data.error
						: JSON.stringify(response.data.error);
				throw new Error(errorText);
			}

			// Best-effort: never let manifest bookkeeping fail an export that
			// already succeeded server-side.
			const registered = saveToManifest
				? await this.registerExportInManifest(name, response.data, sourceLabel)
				: false;

			const openLabel = "Open in InfraNodus";
			vscode.window
				.showInformationMessage(
					registered
						? `Analyzed context exported to InfraNodus graph "${name}" and registered in infranodus/manifest.json.`
						: `Analyzed context exported to InfraNodus graph "${name}".`,
					openLabel,
				)
				.then((choice) => {
					if (choice === openLabel) {
						vscode.env.openExternal(this.withUtm(this.getServerUrl()));
					}
				});
			return { success: true };
		} catch (error) {
			const message = getInfraNodusRequestErrorMessage(error);
			logInfraNodusRequestError(error);
			if (isInfraNodusAuthError(error)) {
				this.notifyApiKeyNeeded(message);
			} else {
				vscode.window.showErrorMessage(
					`Could not export context to InfraNodus: ${message}`,
				);
			}
			return { success: false, error: message };
		} finally {
			this._view?.webview.postMessage({ command: "hideLoading" });
		}
	}

	/**
	 * Whether any open workspace folder already has an
	 * `infranodus/manifest.json`. Drives the "save to manifest" checkbox in
	 * the export preview — without a manifest there is nothing to offer, so
	 * the checkbox stays hidden.
	 */
	private async hasWorkspaceManifest(): Promise<boolean> {
		const folders = vscode.workspace.workspaceFolders;
		if (!folders || folders.length === 0) return false;
		for (const folder of folders) {
			if (await folderHasManifest(folder)) return true;
		}
		return false;
	}

	/**
	 * Register a just-exported graph in `<workspaceRoot>/infranodus/manifest.json`
	 * so agents working in this workspace can route questions to it and query
	 * it over MCP. See docs/manifest-contract.md.
	 *
	 * Entirely best-effort: any failure is logged and swallowed — the export
	 * itself already succeeded, and metadata must never turn that into an
	 * error. Returns true only if the manifest was actually written.
	 */
	private async registerExportInManifest(
		graphName: string,
		responseData: any,
		sourceLabel?: string,
	): Promise<boolean> {
		try {
			const analyzedSource = this._clipboardProvider.getCurrentUrl() || "";
			const target = await resolveManifestTarget(analyzedSource);
			// No workspace open → nothing to register against.
			if (!target) return false;

			// The API nests parts of the payload under
			// `entriesAndGraphOfContext`; look in both places rather than
			// assuming one shape.
			const pick = (key: string): any =>
				responseData?.[key] ??
				responseData?.entriesAndGraphOfContext?.[key] ??
				responseData?.entriesAndGraphOfContext?.graph?.[key];

			const summary = pick("extendedGraphSummary");
			const entry: ManifestScopeEntry = {
				graphName,
				policy: "external",
				source: "vscode-extension",
				updated: isoToday(),
			};

			const origin =
				analyzedSource && analyzedSource !== "*"
					? analyzedSource
					: analyzedSource === "*"
						? "repository diff"
						: "clipboard analysis";
			entry.purpose = sourceLabel
				? `manual export from VSCode — ${sourceLabel} (${origin})`
				: `manual export from VSCode — ${origin}`;

			const graphUrl = pick("graphUrl");
			if (typeof graphUrl === "string" && graphUrl.trim()) {
				entry.url = graphUrl.trim();
			}

			const topics = normalizeSummaryList(
				summary?.mainTopics ?? summary?.mainTopicalClusters,
				10,
			);
			if (topics) entry.topics = topics;

			const gaps = normalizeSummaryList(summary?.contentGaps, 6);
			if (gaps) entry.gaps = gaps;

			const hint = pick("graphSummary");
			if (typeof hint === "string" && hint.trim()) entry.hint = hint.trim();

			if (target.sourceFile) entry.file = target.sourceFile;

			const stats = pick("statistics");
			const statements =
				typeof stats?.statementsCount === "number"
					? stats.statementsCount
					: typeof stats?.statements === "number"
						? stats.statements
						: Array.isArray(responseData?.entriesAndGraphOfContext?.statements)
							? responseData.entriesAndGraphOfContext.statements.length
							: undefined;
			if (typeof statements === "number" && Number.isFinite(statements)) {
				entry.statements = statements;
			}

			const written = await upsertManifestEntry(
				target.folder,
				graphName,
				entry,
			);
			if (!written) return false;

			try {
				await appendManifestReport(target.folder, entry);
			} catch (error) {
				console.error("[InfraNodus][ext] report append failed", error);
			}

			console.log("[InfraNodus][ext] registered graph in manifest", {
				graphName,
				folder: target.folder.name,
				topics: entry.topics?.length || 0,
				gaps: entry.gaps?.length || 0,
			});
			return true;
		} catch (error) {
			console.error("[InfraNodus][ext] manifest registration failed", error);
			return false;
		}
	}

	public async exportAnalyzedContextToInfraNodus() {
		if (await this.exportBlockedReason()) {
			return;
		}

		// This path always exports the analyzed document, so drop any label
		// left over from an AI-advice preview the user opened and abandoned.
		this._pendingExportSourceLabel = undefined;

		const text = this._clipboardProvider.getCurrentContent();
		if (!text) {
			vscode.window.showInformationMessage(
				"No analyzed context available yet. Analyze a document first.",
			);
			return;
		}

		const graphName = await vscode.window.showInputBox({
			prompt: "Enter the InfraNodus graph name to save this context",
			placeHolder: "my-vscode-context",
			value: this.getDefaultExportGraphName(),
			ignoreFocusOut: true,
		});

		if (!graphName) {
			return;
		}

		await this.exportTextToInfraNodus({ name: graphName, text });
	}

	private _getFileExtension(fileName?: string): string {
		if (!fileName) return "";
		const last = fileName.split(/[\\/]/).pop() || fileName;
		const dot = last.lastIndexOf(".");
		if (dot < 0) return "";
		return last.slice(dot + 1).toLowerCase();
	}

	private static readonly _TEXT_EXTENSIONS = new Set([
		"md",
		"mdc",
		"txt",
		"rst",
		"adoc",
		"org",
		"wiki",
		"log",
		"markdown",
		"text",
	]);

	private static readonly _CODE_EXTENSIONS = new Set([
		"ts",
		"tsx",
		"js",
		"jsx",
		"mjs",
		"cjs",
		"py",
		"java",
		"c",
		"cpp",
		"cc",
		"h",
		"hpp",
		"cs",
		"go",
		"rs",
		"swift",
		"kt",
		"scala",
		"rb",
		"php",
		"lua",
		"fs",
		"m",
		"mm",
		"vb",
		"r",
		"dart",
		"groovy",
		"clj",
		"pl",
		"pm",
		"sh",
		"bash",
		"zsh",
	]);

	/**
	 * Resolve the effective content-mode for this invocation.
	 * AUTO inspects the file extension; explicit modes pass through.
	 * `fileName` is omitted in folder scope — AUTO defaults to code there
	 * since the builder gracefully falls back if no symbols are found.
	 */
	private _resolveContentMode(
		fileName?: string,
	): "PARSED_TEXT_ONLY" | "PARSED_CODE" | "FULL_FILE_CONTENTS" {
		const raw = this.getContentToSend();
		if (raw !== "AUTO") {
			if (
				raw === "PARSED_TEXT_ONLY" ||
				raw === "PARSED_CODE" ||
				raw === "FULL_FILE_CONTENTS"
			) {
				return raw;
			}
			return "PARSED_TEXT_ONLY";
		}
		const ext = this._getFileExtension(fileName);
		if (!ext) {
			// Folder scope or extensionless file: try code; builder falls back if empty.
			return "PARSED_CODE";
		}
		if (InfraNodusViewProvider._TEXT_EXTENSIONS.has(ext)) {
			return "PARSED_TEXT_ONLY";
		}
		if (InfraNodusViewProvider._CODE_EXTENSIONS.has(ext)) {
			return "PARSED_CODE";
		}
		// Unknown extension: default to text (safer for non-code data files).
		return "PARSED_TEXT_ONLY";
	}

	private _isCodeMode(fileName?: string): boolean {
		return this._resolveContentMode(fileName) === "PARSED_CODE";
	}

	private _resetCodeGraphState(fileName?: string) {
		this._symbolTable = new Map();
		this._currentMode = this._isCodeMode(fileName) ? "code" : "text";
	}

	private _buildRequestBody(name: string, text: string) {
		const hidden = this._wordsToHide;
		if (this._currentMode === "code") {
			const contextSettings: Record<string, any> = {
				partOfSpeechToProcess: "HASHTAGS_AND_WORDS",
				language: "ZZ",
				doubleSquarebracketsProcessing: "PROCESS_AS_HASHTAGS",
				mentionsProcessing: "CONNECT_TO_ALL_CONCEPTS",
			};
			const codeStopwords = Array.from(new Set(hidden));
			if (codeStopwords.length > 0) {
				contextSettings.stopwords = codeStopwords;
				contextSettings.lemmatizeHashtags = true;
			}
			return {
				name,
				text,
				aiTopics: true,
				contextSettings,
			};
		}
		const merged = Array.from(
			new Set([...this.getInfraNodusStopwords(), ...hidden]),
		);
		const contextSettings: Record<string, any> = {
			partOfSpeechToProcess: this.getPartOfSpeechToProcess(),
			doubleSquarebracketsProcessing: "PROCESS_AS_HASHTAGS",
			mentionsProcessing: "CONNECT_TO_ALL_CONCEPTS",
		};
		if (merged.length > 0) {
			contextSettings.stopwords = merged;
			contextSettings.lemmatizeHashtags = true;
		}
		return {
			name,
			text,
			aiTopics: true,
			contextSettings,
		};
	}

	public async processDocument(document?: vscode.TextDocument) {
		try {
			// Show loading overlay
			this._view?.webview.postMessage({ command: "showLoading" });

			const documentToProcess =
				document || vscode.window.activeTextEditor?.document;
			if (!documentToProcess) {
				vscode.window.showErrorMessage("No document to process");
				return;
			}

			// Reset mode/symbol-table at top so in-flight clicks always match
			// the graph the user is currently looking at. AUTO resolves based on
			// the document's file extension here.
			this._resetCodeGraphState(documentToProcess.fileName);

			const docKey = `doc:${documentToProcess.uri.toString()}`;
			if (docKey !== this._lastProcessedKey) {
				this._wordsToHide = [];
				this._lastProcessedKey = docKey;
				this._initialLoadDoneForKey = null;
			}

			const text = documentToProcess.getText();

			let textToProcess: string;
			if (this._currentMode === "code") {
				const build =
					await this._codeGraphBuilder.buildForDocument(documentToProcess);
				if (!build || build.edges.length === 0) {
					// Only warn the user when they explicitly asked for code mode.
					// Under AUTO, fall back to text silently — that's the contract.
					if (this.getContentToSend() === "PARSED_CODE") {
						vscode.window.showWarningMessage(
							"InfraNodus: no code symbols found in this file. The language server may not be installed or is still indexing.",
						);
					}
					this._currentMode = "text";
					textToProcess = this._processTextForAnalysis(
						text,
						documentToProcess.fileName,
					);
				} else {
					this._symbolTable = build.symbolTable;
					textToProcess = build.edges.join("\n");
				}
			} else {
				textToProcess = this._processTextForAnalysis(
					text,
					documentToProcess.fileName,
				);
			}

			const apiKey = await this.getApiKey();
			if (!apiKey) {
				this.notifyNoApiKey();
			}

			const textRequest = this._buildRequestBody(
				documentToProcess.fileName.split("/").pop() || "untitled",
				textToProcess,
			);

			const formattedApiKey = this.formatAuthHeader(apiKey);

			const processDocUrl = `${this.getServerUrl()}/api/v1/graphAndStatements?donotsave=true&addStats=true&dotGraph=true&optimize=develop`;
			console.log("[InfraNodus][ext] POST → (processDocument)", processDocUrl, {
				fileName: documentToProcess.fileName,
				mode: this._currentMode,
				textToProcessLength: textToProcess?.length || 0,
				hasAuth: !!formattedApiKey,
				wordsToHide: this._wordsToHide,
				stopwordsSent: (textRequest as any)?.contextSettings?.stopwords,
			});
			const response = await axios.post(
				processDocUrl,
				textRequest,
				{
					headers: {
						"Content-Type": "application/json",
						Authorization: formattedApiKey,
					},
				},
			);
			console.log("[InfraNodus][ext] POST ← graphAndStatements (processDocument)", {
				status: response.status,
				hasError: !!response.data?.error,
				hasEntries: !!response.data?.entriesAndGraphOfContext,
				hasGraph: !!response.data?.entriesAndGraphOfContext?.graph,
				responseKeys: response.data ? Object.keys(response.data) : [],
			});

			// A newer analysis was requested while this one was in flight (e.g.
			// the auto-analyze of the still-active editor racing the explicit
			// "Visualize as Graph" on another file). Displaying this response
			// would replace the newer graph with an older one — drop it.
			if (this._lastProcessedKey !== docKey) {
				console.log(
					"[InfraNodus][ext] discarding stale processDocument response",
					{ requestedKey: docKey, currentKey: this._lastProcessedKey },
				);
				return;
			}

			if (response.status !== 200) {
				throw new Error(
					formatNon200Error("graphAndStatements", response),
				);
			}

			if (response.data.error) {
				const errorText =
					typeof response.data.error === "string"
						? response.data.error
						: JSON.stringify(response.data.error);
				if (isInfraNodusAuthError(errorText)) {
					this.notifyApiKeyNeeded(errorText);
					return;
				}
				console.warn(
					"[InfraNodus] API returned an error, keeping previous graph:",
					errorText,
				);
				vscode.window.showWarningMessage(
					`InfraNodus could not refresh the graph: ${errorText}. Using the last successful analysis.`,
				);
				return;
			}

			this._clipboardProvider.updateCurrentContent(text);

			const data = response.data;

			// Log the response data to debug console
			// console.log('InfraNodus API Response from processDocument:', JSON.stringify(data, null, 2));

			if (
				response.data &&
				response.data.entriesAndGraphOfContext &&
				response.data.entriesAndGraphOfContext.graph
			) {
				// In code mode, keep the original source in the clipboard so
				// AI-chat-from-graph sees code, not the edge-list serialization.
				this._clipboardProvider.updateCurrentContent(
					this._currentMode === "code" ? text : textToProcess,
				);

				const graphObject = response.data.entriesAndGraphOfContext.graph;
				const statementsObject =
					response.data.entriesAndGraphOfContext.statements ?? [];
				this._clipboardProvider.updateGraphAndStatements({
					graph: graphObject,
					statements: statementsObject,
				});

				// TODO do we really need this here?
				// Update the webview with new data
				// if (this._view) {
				//     this._view.webview.postMessage({
				//         type: 'LOAD_JSON',
				//         payload: response.data
				//     });
				// }

				// Send dotGraph to clipboard provider
				const dotGraph =
					response.data.entriesAndGraphOfContext.graph.graphologyGraph
						.attributes.dotGraph;
				const dotGraphByCluster =
					response.data.entriesAndGraphOfContext.graph.graphologyGraph
						.attributes.dotGraphByCluster;

				if (dotGraph) {
					this._clipboardProvider.updateDotGraph({
						dotGraph,
						dotGraphByCluster,
					});
				}

				const currentStatements =
					response.data.entriesAndGraphOfContext.statements;
				const topClusters =
					response.data.entriesAndGraphOfContext.graph.graphologyGraph
						.attributes.top_clusters;

				if (currentStatements) {
					this._clipboardProvider.updateCurrentStatements({
						currentStatements,
						topClusters,
					});
				}

				this._clipboardProvider.updateCurrentUrl(
					vscode.workspace.asRelativePath(documentToProcess.uri.fsPath) || "",
				);

				this.topicsSubject.next(response.data);

				this._clipboardProvider.updateSelectedClusters([]);

				this._clipboardProvider.updateSelectedNodes([], []);

				// Notify webview that processing is complete
				if (this._view) {
					this._view.webview.postMessage({ type: "PROCESSING_COMPLETE" });
				}
				// vscode.window.showInformationMessage('Graph visualization complete');
			}
		} catch (error) {
			const message = getInfraNodusRequestErrorMessage(error);
			logInfraNodusRequestError(error);
			if (isInfraNodusAuthError(error)) {
				this.notifyApiKeyNeeded(message);
			} else {
				vscode.window.showErrorMessage(
					`Error processing the document: ${message}`,
				);
			}
		} finally {
			// Hide loading overlay
			this._view?.webview.postMessage({ command: "hideLoading" });
		}
	}

	public async processFolderContent(
		folderUri: vscode.Uri,
	): Promise<string | undefined> {
		try {
			// Reset mode/symbol-table at top so in-flight clicks always match
			// the graph the user is currently looking at.
			this._resetCodeGraphState();

			if (this._currentMode === "code") {
				const build = await this._codeGraphBuilder.buildForFolder(folderUri);
				if (!build || build.edges.length === 0) {
					// Only warn the user when they explicitly asked for code mode.
					// Under AUTO, fall back to text silently — that's the contract
					// (e.g. a folder of only .md files shouldn't produce a warning).
					if (this.getContentToSend() === "PARSED_CODE") {
						vscode.window.showWarningMessage(
							"InfraNodus: no code symbols found in this folder. Falling back to text mode for this run.",
						);
					}
					this._currentMode = "text";
					// fall through to existing text flow
				} else {
					this._symbolTable = build.symbolTable;
					this._clipboardProvider.updateCurrentUrl(
						vscode.workspace.asRelativePath(folderUri.fsPath),
					);
					// Also fill the clipboard with the original (text-extracted) source
					// so AI-chat-from-graph still has something useful to read.
					let sourceForClipboard: string | undefined;
					try {
						sourceForClipboard = await this.processDirectory(folderUri);
					} catch {
						sourceForClipboard = undefined;
					}
					await this.processContent(
						build.edges.join("\n"),
						folderUri.fsPath,
						sourceForClipboard,
					);
					return build.edges.join("\n");
				}
			}

			const content = await this.processDirectory(folderUri);
			if (content) {
				this._clipboardProvider.updateCurrentUrl(
					vscode.workspace.asRelativePath(folderUri.fsPath),
				);
				// Process the content with InfraNodus
				await this.processContent(content, folderUri.fsPath);
				return content;
			}
			return undefined;
		} catch (error) {
			vscode.window.showErrorMessage(
				"Error processing folder: " + (error as Error).message,
			);
			return undefined;
		}
	}

	public async processContent(
		content: string,
		name: string,
		sourceForClipboard?: string,
	) {
		try {
			if (!this._view) {
				throw new Error("Webview not initialized");
			}

			this._view?.webview.postMessage({ command: "showLoading" });

			const apiKey = await this.getApiKey();
			if (!apiKey) {
				this.notifyNoApiKey();
			}

			const contentKey = `content:${name}`;
			if (contentKey !== this._lastProcessedKey) {
				this._wordsToHide = [];
				this._lastProcessedKey = contentKey;
				this._initialLoadDoneForKey = null;
			}

			const textRequest = this._buildRequestBody(name, content);

			const formattedApiKey = this.formatAuthHeader(apiKey);

			// Notify webview that processing is starting
			this._view.webview.postMessage({ type: "PROCESSING_START" });

			const processContentUrl = `${this.getServerUrl()}/api/v1/graphAndStatements?donotsave=true&addStats=true&dotGraph=true&optimize=develop`;
			console.log("[InfraNodus][ext] POST → (processContent)", processContentUrl, {
				name,
				contentLength: content?.length || 0,
				hasAuth: !!formattedApiKey,
				wordsToHide: this._wordsToHide,
				stopwordsSent: (textRequest as any)?.contextSettings?.stopwords,
			});
			const response = await axios.post(
				processContentUrl,
				textRequest,
				{
					headers: {
						"Content-Type": "application/json",
						Authorization: formattedApiKey,
					},
				},
			);
			console.log("[InfraNodus][ext] POST ← graphAndStatements (processContent)", {
				status: response.status,
				hasError: !!response.data?.error,
				hasGraph: !!response.data?.entriesAndGraphOfContext?.graph,
			});

			// Same stale-response guard as processDocument: if another analysis
			// superseded this one while the request was in flight, drop it. No
			// PROCESSING_COMPLETE here — the newer request owns the loading state.
			if (this._lastProcessedKey !== contentKey) {
				console.log(
					"[InfraNodus][ext] discarding stale processContent response",
					{ requestedKey: contentKey, currentKey: this._lastProcessedKey },
				);
				return;
			}

			if (response.status !== 200) {
				throw new Error(
					formatNon200Error("graphAndStatements (process)", response),
				);
			}

			if (response.data.error) {
				const errorText =
					typeof response.data.error === "string"
						? response.data.error
						: JSON.stringify(response.data.error);
				if (isInfraNodusAuthError(errorText)) {
					this.notifyApiKeyNeeded(errorText);
					if (this._view) {
						this._view.webview.postMessage({ type: "PROCESSING_COMPLETE" });
					}
					return;
				}
				console.warn(
					"[InfraNodus] API returned an error, keeping previous graph:",
					errorText,
				);
				vscode.window.showWarningMessage(
					`InfraNodus could not refresh the graph: ${errorText}. Using the last successful analysis.`,
				);
				if (this._view) {
					this._view.webview.postMessage({ type: "PROCESSING_COMPLETE" });
				}
				return;
			}

			if (
				response.data &&
				response.data.entriesAndGraphOfContext &&
				response.data.entriesAndGraphOfContext.graph
			) {
				// In code mode (or when caller passed source), keep the original
				// source text in the clipboard so AI-chat-from-graph sees code,
				// not the edge-list serialization sent to the API.
				this._clipboardProvider.updateCurrentContent(
					sourceForClipboard !== undefined ? sourceForClipboard : content,
				);

				const graphObject = response.data.entriesAndGraphOfContext.graph;
				const statementsObject =
					response.data.entriesAndGraphOfContext.statements ?? [];
				this._clipboardProvider.updateGraphAndStatements({
					graph: graphObject,
					statements: statementsObject,
				});

				// Update the webview with new data
				if (this._view) {
					this._view.webview.postMessage({
						type: "LOAD_JSON",
						payload: response.data,
					});
				}

				// Send dotGraph to clipboard provider
				const dotGraph =
					response.data.entriesAndGraphOfContext.graph.graphologyGraph
						.attributes.dotGraph;
				const dotGraphByCluster =
					response.data.entriesAndGraphOfContext.graph.graphologyGraph
						.attributes.dotGraphByCluster;

				if (dotGraph) {
					this._clipboardProvider.updateDotGraph({
						dotGraph,
						dotGraphByCluster,
					});
				}

				const currentStatements =
					response.data.entriesAndGraphOfContext.statements;
				const topClusters =
					response.data.entriesAndGraphOfContext.graph.graphologyGraph
						.attributes.top_clusters;

				if (currentStatements) {
					this._clipboardProvider.updateCurrentStatements({
						currentStatements,
						topClusters,
					});
				}

				this.topicsSubject.next(response.data);

				// Notify webview that processing is complete
				if (this._view) {
					this._view.webview.postMessage({ type: "PROCESSING_COMPLETE" });
				}
				// vscode.window.showInformationMessage('Graph visualization complete');

				this._clipboardProvider.updateSelectedClusters([]);

				this._clipboardProvider.updateSelectedNodes([], []);
			}
		} catch (error) {
			const message = getInfraNodusRequestErrorMessage(error);
			logInfraNodusRequestError(error);
			if (this._view) {
				this._view.webview.postMessage({
					type: "PROCESSING_ERROR",
					error: message,
				});
			}
			if (isInfraNodusAuthError(error)) {
				this.notifyApiKeyNeeded(message);
			} else {
				vscode.window.showErrorMessage(
					"Error processing content: " + message,
				);
			}
		} finally {
			this._view?.webview.postMessage({ command: "hideLoading" });
		}
	}

	public async processDirectory(
		dirUri: vscode.Uri,
		depth: number = 0,
	): Promise<string> {
		const files = await vscode.workspace.fs.readDirectory(dirUri);
		let allContent = "";

		for (const [name, type] of files) {
			const fullUri = vscode.Uri.joinPath(dirUri, name);

			if (type === vscode.FileType.Directory) {
				// Process subdirectory recursively
				if (depth < 5) {
					// Limit recursion depth to prevent issues with very deep directories
					const subDirContent = await this.processDirectory(fullUri, depth + 1);
					allContent += `\n=== Directory: ${name} ===\n${subDirContent}\n`;
				}
			} else if (type === vscode.FileType.File) {
				// Skip binary files and certain extensions
				if (
					!name.match(
						/\.(txt|md|js|ts|py|java|c|cpp|h|hpp|cs|json|xml|html|css|scss|less|sql|yaml|yml|ini|conf|sh|bash|zsh|ps1|bat|cmd|go|rs|swift|kt|scala|r|m|php|rb|pl|pm|t|pod|lua|tcl|vb|fs|jsx|tsx)$/i,
					)
				) {
					continue;
				}

				try {
					const document = await vscode.workspace.openTextDocument(fullUri);
					const fileContent = this._processTextForAnalysis(
						document.getText(),
						name,
						false,
					);
					if (fileContent.trim()) {
						// Only include non-empty files
						allContent += `\n=== File: ${name} ===\n${fileContent}\n`;
					}
				} catch (error) {
					console.error(`Error reading file ${name}:`, error);
				}
			}
		}

		return allContent;
	}

	private getServerUrl(): string {
		return (
			vscode.workspace
				.getConfiguration("infranodus-graph-view")
				.get("apiUrl") || "http://localhost:3000"
		);
	}

	private getIframeUrl(): string {
		return (
			vscode.workspace
				.getConfiguration("infranodus-graph-view")
				.get("graphUrl") || "https://localhost:5173"
		);
	}

	private getThemeSetting(): "auto" | "dark" | "light" {
		const value = vscode.workspace
			.getConfiguration("infranodus-graph-view")
			.get<string>("theme");
		if (value === "dark" || value === "light" || value === "auto") {
			return value;
		}
		return "auto";
	}

	public getResolvedTheme(): "dark" | "light" {
		const setting = this.getThemeSetting();
		if (setting === "dark" || setting === "light") {
			return setting;
		}
		const kind = vscode.window.activeColorTheme?.kind;
		if (
			kind === vscode.ColorThemeKind.Dark ||
			kind === vscode.ColorThemeKind.HighContrast
		) {
			return "dark";
		}
		return "light";
	}

	public async refreshTheme() {
		await this.initializeWebview();
	}

	private _getHtmlForWebview(webview: vscode.Webview) {
		const htmlPath = path.join(
			this._extensionUri.fsPath,
			"src",
			"webview.html",
		);
		let htmlContent = fs.readFileSync(htmlPath, "utf8");

		// Replace any ${webview.cspSource} in the HTML content if needed
		htmlContent = htmlContent.replace(/#{cspSource}/g, webview.cspSource);

		return htmlContent;
	}

	public _compressCodeBlocks(text: string): string {
		// Split text into lines to process
		const lines = text.split("\n");

		let result: string[] = [];
		let currentBlock: string[] = [];
		let inBlock = false;
		let blockIndentation = 0;
		let isPythonBlock = false;

		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			const trimmedLine = line.trim();
			const indentation = line.search(/\S/);

			// Check for JavaScript/TypeScript blocks
			if (trimmedLine.includes("{")) {
				inBlock = true;
				currentBlock.push(line);
				continue;
			}

			// Check for Python-style blocks (line ending with ':' and next line indented)
			if (trimmedLine.endsWith(":") && i + 1 < lines.length) {
				const nextLineIndent = lines[i + 1].search(/\S/);
				if (nextLineIndent > indentation) {
					inBlock = true;
					isPythonBlock = true;
					blockIndentation = indentation;
					currentBlock.push(line);
					continue;
				}
			}

			if (inBlock) {
				// Check if we're exiting the block
				if (
					(isPythonBlock &&
						(indentation <= blockIndentation || trimmedLine === "")) ||
					(!isPythonBlock && trimmedLine.includes("}"))
				) {
					if (!isPythonBlock && trimmedLine.includes("}")) {
						currentBlock.push(line);
					}

					// Compress the block
					const compressedBlock = currentBlock
						.map((l) => l.trim())
						.join(" ")
						.replace(/\s+/g, " ");

					result.push(compressedBlock);
					currentBlock = [];
					inBlock = false;
					isPythonBlock = false;

					if (isPythonBlock && trimmedLine !== "") {
						result.push(line);
					}
				} else {
					currentBlock.push(line);
				}
			} else {
				// Not in a block, keep original line with its newline
				result.push(line);
			}
		}

		// Handle any remaining block
		if (currentBlock.length > 0) {
			const compressedBlock = currentBlock
				.map((l) => l.trim())
				.join(" ")
				.replace(/\s+/g, " ");
			result.push(compressedBlock);
		}

		const resultToReturn = result.join("\n");

		return resultToReturn;
	}

	public _processTextForAnalysis(
		text: string,
		fileName: string,
		allowRawJson: boolean = true,
	): string {
		// JSON/NDJSON documents must reach the server verbatim —
		// /api/v1/graphAndStatements detects them and processes them itself:
		// NetworkX node-link graphs become edge statements, any other JSON gets
		// its text fields extracted. Any extraction here would corrupt them.
		// Folder analysis passes allowRawJson=false: there files are
		// concatenated into one text, where raw JSON would only add noise.
		if (allowRawJson && this._isStructuredJsonDocument(text, fileName)) {
			return text;
		}
		const effective = this._resolveContentMode(fileName);
		// PARSED_CODE never reaches this method via the main paths — processDocument /
		// processFolderContent dispatch to the code-graph builder. If something does
		// land here in PARSED_CODE mode (e.g. the diff path, which explicitly opts
		// out of code mode), fall back to text extraction.
		if (effective === "PARSED_TEXT_ONLY" || effective === "PARSED_CODE") {
			return this._extractParsedText(text, fileName);
		}
		return this._compressCodeBlocks(text);
	}

	// Mirrors the server-side detection in infranodus-app (parseJsonOrNdjson):
	// a .json/.jsonl/.ndjson file that is a JSON object/array, or an NDJSON
	// stream where every non-empty line parses to an object. Kept strict and
	// aligned so anything sent raw here is guaranteed to be recognized there.
	private _isStructuredJsonDocument(text: string, fileName: string): boolean {
		const ext = this._getFileExtension(fileName);
		if (ext !== "json" && ext !== "jsonl" && ext !== "ndjson") return false;
		const trimmed = text.trim();
		if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
		try {
			const parsed = JSON.parse(trimmed);
			return parsed !== null && typeof parsed === "object";
		} catch {
			// fall through to the NDJSON attempt
		}
		const lines = trimmed.split("\n").filter((line) => line.trim());
		if (lines.length < 2) return false;
		return lines.every((line) => {
			if (!line.trim().startsWith("{")) return false;
			try {
				const record = JSON.parse(line);
				return (
					record !== null &&
					typeof record === "object" &&
					!Array.isArray(record)
				);
			} catch {
				return false;
			}
		});
	}

	public _stripMarkupTags(input: string): string {
		return input
			.replace(/<script[\s\S]*?<\/script>/gi, "")
			.replace(/<style[\s\S]*?<\/style>/gi, "")
			.replace(/<[^>]+>/g, " ")
			.replace(/&[a-z]+;/gi, " ");
	}

	public _looksLikeNonProse(s: string): boolean {
		// CSS class lists: all lowercase alphanumeric + hyphens/underscores/spaces, with hyphens
		if (/^[a-z0-9_\-\s]+$/.test(s) && /-/.test(s) && /\s/.test(s)) return true;
		// CSS color/function values: rgb(...), rgba(...), hsl(...), var(...), calc(...)
		if (
			/^(rgba?|hsla?|var|calc|url|linear-gradient|radial-gradient)\s*\(/i.test(
				s,
			)
		)
			return true;
		// Media queries / CSS sizes: contains px/em/rem/vh/vw with parens or commas, no sentence punctuation
		if (/\b\d+(px|em|rem|vh|vw|%)\b/.test(s) && !/[.!?]/.test(s)) return true;
		return false;
	}

	public _stripJsScaffolding(input: string): string {
		return (
			input
				// import statements
				.replace(/^\s*import\s+[\s\S]+?;?\s*$/gm, "")
				// require declarations
				.replace(
					/^\s*(const|let|var)\s+[\w{},\s]+\s*=\s*require\([^)]+\)\s*;?\s*$/gm,
					"",
				)
				// simple const string/number assignments (likely URLs, constants)
				.replace(
					/^\s*(const|let|var)\s+\w+\s*=\s*['"`][^'"`]*['"`]\s*;?\s*$/gm,
					"",
				)
				// function declarations
				.replace(
					/^\s*(export\s+default\s+)?(async\s+)?function\s+\w+\s*\([^)]*\)\s*\{?\s*$/gm,
					"",
				)
				// arrow function declarations
				.replace(
					/^\s*(export\s+(default\s+)?)?(const|let|var)\s+\w+\s*=\s*(\([^)]*\)|\w+)\s*=>\s*\(?\s*$/gm,
					"",
				)
				// return statements opening
				.replace(/^\s*return\s*\(?\s*$/gm, "")
				// closing scaffolding: ); } });
				.replace(/^\s*\)\s*;?\s*\}?\s*\)?\s*;?\s*$/gm, "")
				.replace(/^\s*\}\s*\)?\s*;?\s*$/gm, "")
				// module.exports
				.replace(/^\s*module\.exports\s*=\s*[\w,\s{}]+\s*;?\s*$/gm, "")
				.replace(/^\s*export\s+(default\s+)?[\w,\s{}]+\s*;?\s*$/gm, "")
				// JSX block comments {/* ... */}
				.replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
		);
	}

	public _extractParsedText(text: string, fileName: string): string {
		const ext = (fileName.split(".").pop() || "").toLowerCase();

		if (["md", "txt", "rst", "adoc", "org", "wiki", "log"].includes(ext)) {
			return this._stripMarkupTags(text);
		}

		const extracted: string[] = [];

		// Multi-line comments (/* */ and /** */)
		const multiLineComments = text.match(/\/\*[\s\S]*?\*\//g) || [];
		for (const c of multiLineComments) {
			const content = c
				.replace(/\/\*\*?\s*/, "")
				.replace(/\s*\*\//, "")
				.replace(/^\s*\*\s?/gm, "")
				.trim();
			if (content) extracted.push(content);
		}

		// HTML comments
		const htmlComments = text.match(/<!--[\s\S]*?-->/g) || [];
		for (const c of htmlComments) {
			const content = c
				.replace(/<!--\s*/, "")
				.replace(/\s*-->/, "")
				.trim();
			if (content) extracted.push(content);
		}

		// Single-line comments (// and #)
		const lines = text.split("\n");
		for (const line of lines) {
			const trimmed = line.trim();

			// Strip URLs before looking for // comments to avoid false matches
			const sanitized = trimmed.replace(/https?:\/\/\S+/g, "");
			const cStyleMatch = sanitized.match(/\/\/\s*(.*)/);
			if (cStyleMatch && cStyleMatch[1].trim()) {
				extracted.push(cStyleMatch[1].trim());
				continue;
			}

			if (
				trimmed.startsWith("#") &&
				!trimmed.startsWith("#!") &&
				!trimmed.startsWith("#include")
			) {
				const comment = trimmed.replace(/^#+\s*/, "").trim();
				if (comment) extracted.push(comment);
			}
		}

		// Python docstrings
		const docstrings = text.match(/"{3}[\s\S]*?"{3}|'{3}[\s\S]*?'{3}/g) || [];
		for (const d of docstrings) {
			const content = d.slice(3, -3).trim();
			if (content) extracted.push(content);
		}

		// HTML-like files: extract visible text content
		if (
			["html", "htm", "xml", "svg", "vue", "svelte", "jsx", "tsx"].includes(ext)
		) {
			let cleaned = text
				.replace(/<script[\s\S]*?<\/script>/gi, "")
				.replace(/<style[\s\S]*?<\/style>/gi, "");
			if (["jsx", "tsx"].includes(ext)) {
				cleaned = this._stripJsScaffolding(cleaned);
			}
			const textContent = cleaned
				.replace(/<[^>]+>/g, " ")
				.replace(/&[a-z]+;/gi, " ")
				.replace(/\s+/g, " ")
				.trim();
			if (textContent) extracted.push(textContent);
		}

		// String literals that look like natural language
		const doubleQuoted = text.match(/"(?:[^"\\]|\\.)*"/g) || [];
		const singleQuoted = text.match(/'(?:[^'\\]|\\.)*'/g) || [];
		for (const s of [...doubleQuoted, ...singleQuoted]) {
			const content = s.slice(1, -1).trim();
			if (
				content.includes(" ") &&
				content.length > 10 &&
				!/^https?:\/\//.test(content) &&
				!this._looksLikeNonProse(content)
			) {
				extracted.push(content);
			}
		}

		// [[wikilinks]]
		const wikilinks = [...new Set(text.match(/\[\[[^\]]+\]\]/g) || [])];
		for (const w of wikilinks) {
			if (!extracted.some((e) => e.includes(w))) {
				extracted.push(w);
			}
		}

		return this._stripMarkupTags(extracted.filter(Boolean).join("\n"));
	}

	public async initializeWebview() {
		if (!this._view) {
			console.warn("[InfraNodus][ext] initializeWebview called but this._view is missing");
			return;
		}

		// A SecretStorage failure must not leave the iframe blank. Load it
		// without the user id; getApiKey has already reported the error.
		let apiKey: string | undefined;
		try {
			apiKey = await this.getApiKey();
			this._keyAccessFailed = false;
		} catch {
			this._keyAccessFailed = true;
		}
		let currentUser = "";

		if (apiKey) {
			try {
				const decodedToken: CustomJwtPayload =
					jwtDecode<CustomJwtPayload>(apiKey);
				currentUser = decodedToken.user?.id || "";
			} catch (error) {
				console.error("[InfraNodus][ext] Error decoding JWT:", error);
			}
		}

		const iframeUrl = this.getIframeUrl();
		const theme = this.getResolvedTheme();
		console.log("[InfraNodus][ext] initializeWebview", {
			iframeUrl,
			serverUrl: this.getServerUrl(),
			hasApiKey: !!apiKey,
			currentUser,
			theme,
		});
		this._context.globalState.update("infraNodusIframeUrl", iframeUrl);
		this._context.globalState.update("infraNodusUserId", currentUser);
		this._context.globalState.update("infraNodusTheme", theme);

		// Send the URL to the webview
		if (this._view) {
			console.log("[InfraNodus][ext] webview.postMessage SET_IFRAME_URL", {
				url: iframeUrl,
				userId: currentUser,
				theme,
			});
			this._view.webview.postMessage({
				type: "SET_IFRAME_URL",
				url: iframeUrl,
				userId: currentUser,
				theme,
			});
		}
	}
}

class ClipboardViewProvider implements vscode.WebviewViewProvider {
	private _view?: vscode.WebviewView;
	private _currentDotGraph: string = "";
	private _currentDotGraphByCluster: Record<string, any> = {};
	private _selectedDotGraph: string = "";
	private _selectedDotGraphByCluster: Record<string, any> = {};
	private _selectedNodes: string[] = [];
	private _connectedNodes: string[] = [];
	private _selectedClusters: string[] = [];
	private _contentAsText: string = "";
	private _currentStatements: any[] = [];
	private _currentGraphObject: any = {};
	private _currentStatementsObject: any[] = [];
	private _currentGraphAiAdvice: any = {};
	private _currentUrl: string = "";

	constructor(
		private readonly _extensionUri: vscode.Uri,
		private readonly _context: vscode.ExtensionContext,
	) {}

	public updateCurrentContent(content: string) {
		this._contentAsText = content;
	}

	public getCurrentContent(): string {
		return this._contentAsText;
	}

	public appendPromptLog({
		action,
		prompt,
	}: {
		action: string;
		prompt: string;
	}) {
		const labelMap: Record<string, string> = {
			question: "Question",
			develop: "Idea",
			transcend: "Transcend",
			summarize: "Summary",
			"graph summary": "Graph Summary",
			context: "Context",
			context_gap: "Context Gap",
		};
		const label = labelMap[action] || action;

		if (this._view) {
			this._view.webview.postMessage({
				type: "addPromptLog",
				action,
				label,
				prompt,
				timestamp: Date.now(),
			});
		}
	}

	public updateDotGraph({
		dotGraph,
		dotGraphByCluster,
	}: {
		dotGraph: string;
		dotGraphByCluster: Record<string, any>;
	}) {
		// console.log('Updating dotGraph:', dotGraph);
		// console.log('Updating dotGraphByCluster:', dotGraphByCluster);
		this._currentDotGraph = dotGraph;
		this._currentDotGraphByCluster = dotGraphByCluster;

		// Store in global state
		this._context.globalState.update("InfraNodus Graph", dotGraphByCluster);

		// Update VS Code context for @ mentions
		vscode.commands.executeCommand(
			"setContext",
			"@InfraNodus Graph",
			dotGraphByCluster,
		);

		if (this._view) {
			this._view.webview.postMessage({
				type: "updateDotGraph",
				dotGraph: dotGraph,
				dotGraphByCluster: dotGraphByCluster,
			});
		}
	}

	public updateSelectedDotGraph({
		dotGraph,
		dotGraphByCluster,
	}: {
		dotGraph: string;
		dotGraphByCluster: Record<string, any>;
	}) {
		// console.log('Updating selected dotGraph:', dotGraph);
		// console.log('Updating selected dotGraphByCluster:', dotGraphByCluster);
		this._selectedDotGraph = dotGraph;
		this._selectedDotGraphByCluster = dotGraphByCluster;

		// Store in global state
		this._context.globalState.update(
			"InfraNodus Selected Graph",
			dotGraphByCluster,
		);

		// Update VS Code context for @ mentions
		vscode.commands.executeCommand(
			"setContext",
			"@InfraNodus Selected Graph",
			dotGraphByCluster,
		);
	}

	public getOriginalGraph(): string {
		return this._currentDotGraph;
	}

	public getOriginalGraphByCluster(): any {
		return this._currentDotGraphByCluster;
	}

	public getCurrentGraph(): string {
		return this._selectedDotGraph || this._currentDotGraph;
	}

	// Pure scoped-DOT builder driven by an explicit selection (e.g. from
	// the EXTERNAL_ACTION meta envelope). Does not mutate state and does
	// not depend on _selectedNodes / _selectedClusters propagation.
	//   - topics-only selection  → keep clusters whose key is in `topics`
	//   - nodes selection        → keep cluster lines mentioning any node
	//   - nothing selected       → full original DOT (all clusters)
	// When topicNamesById is provided, each cluster is prefixed with its
	// topic name as a header line so the AI sees `Topic Name:` before the
	// edge list of that cluster.
	public buildScopedDotGraph({
		nodes,
		topics,
		topicNamesById,
	}: {
		nodes: string[];
		topics: string[];
		topicNamesById?: Map<string, string>;
	}): string {
		const fullDot = this._currentDotGraph;
		if (!this._currentDotGraphByCluster) return fullDot;

		const labelCluster = (key: string, lines: string[]): string => {
			const name = topicNamesById?.get(String(key));
			return name ? `${name}:\n${lines.join("\n")}` : lines.join("\n");
		};

		const allKeys = Object.keys(this._currentDotGraphByCluster);

		if (nodes.length === 0 && topics.length > 0) {
			const topicSet = new Set(topics.map(String));
			const matched = allKeys
				.filter((key) => topicSet.has(String(key)))
				.filter((key) => Array.isArray(this._currentDotGraphByCluster![key]))
				.map((key) =>
					labelCluster(key, this._currentDotGraphByCluster![key] as string[]),
				);
			const dot = matched.join("\n\n");
			return dot || fullDot;
		}

		if (nodes.length > 0) {
			const containsAny = (line: string): boolean =>
				nodes.some((n) => n && line.includes(n));
			const labelledClusters: string[] = [];
			allKeys.forEach((key) => {
				const cluster = this._currentDotGraphByCluster![key];
				if (!Array.isArray(cluster)) return;
				const filtered = (cluster as string[]).filter((line) =>
					containsAny(line),
				);
				if (filtered.length > 0) {
					labelledClusters.push(labelCluster(key, filtered));
				}
			});
			const dot = labelledClusters.join("\n\n");
			return dot || fullDot;
		}

		// No selection → full graph, but still label each cluster so the
		// AI can attribute edges to topics in the prompt.
		const labelledFull = allKeys
			.filter((key) => Array.isArray(this._currentDotGraphByCluster![key]))
			.map((key) =>
				labelCluster(key, this._currentDotGraphByCluster![key] as string[]),
			)
			.join("\n\n");
		return labelledFull || fullDot;
	}

	public updateGraphAndStatements({
		graph,
		statements,
	}: {
		graph: any;
		statements: any[];
	}) {
		const graphObject = graph?.graphologyGraph || graph;

		this._currentGraphObject = graphObject;
		this._currentStatementsObject = statements;

		this._context.globalState.update("InfraNodus Graph Object", graphObject);
		this._context.globalState.update(
			"InfraNodus Statements Object",
			statements,
		);
	}

	public getCurrentGraphObject(): any {
		return this._currentGraphObject;
	}

	// Returns [{ id, name }] for clusters in the current graph, preferring
	// the InfraNodus AI-generated `aiName` and falling back to the top three
	// node names (matches the LOAD_JSON topicNames mapping).
	public getTopicNames(): Array<{ id: string; name: string }> {
		const topClusters =
			this._currentGraphObject?.attributes?.top_clusters || [];
		if (!Array.isArray(topClusters)) return [];
		return topClusters
			.map((topic: any) => {
				if (topic?.aiName) {
					const name = cleanAiTopicName(topic.aiName);
					return { id: String(topic.community), name };
				}
				const fallback = (topic?.nodes || [])
					.map((node: any) => node?.nodeName)
					.filter(Boolean)
					.slice(0, 3)
					.join(" ");
				if (!fallback) return null;
				return { id: String(topic?.community), name: fallback };
			})
			.filter(Boolean) as Array<{ id: string; name: string }>;
	}

	public getCurrentStatementsObject(): any[] {
		return this._currentStatements.length > 0
			? this._currentStatements
			: this._currentStatementsObject;
	}

	public updateGraphAiAdvice({
		action,
		requestMode,
		response,
	}: {
		action: string;
		requestMode: GraphAiAdviceRequestMode;
		response: any;
	}) {
		this._currentGraphAiAdvice = {
			action,
			requestMode,
			response,
		};

		this._context.globalState.update(
			"InfraNodus Graph AI Advice",
			this._currentGraphAiAdvice,
		);
	}

	public updateCurrentStatements({
		currentStatements,
		topClusters,
	}: {
		currentStatements: any[];
		topClusters: any[];
	}) {
		const communityIdToStatementId = Object.fromEntries(
			topClusters.map((cluster) => [
				cluster.community.toString(),
				parseInt(cluster.topStatementId),
			]),
		);

		this._currentStatements = currentStatements.map((statement) => {
			const communityId = Object.entries(communityIdToStatementId).find(
				([_, id]) => id === statement.id,
			)?.[0];
			return communityId
				? { ...statement, topStatementOfCommunity: communityId }
				: statement;
		});
		this._currentStatementsObject = this._currentStatements;

		// Store in global state
		this._context.globalState.update(
			"InfraNodus Statements",
			this._currentStatements,
		);
		this._context.globalState.update(
			"InfraNodus Statements Object",
			this._currentStatementsObject,
		);
	}

	public getCurrentStatements(): any[] {
		return this._currentStatements;
	}

	public updateCurrentUrl(url: string) {
		this._currentUrl = url;

		// Store in global state
		this._context.globalState.update("InfraNodus Analyzed Url", url);
	}

	public getCurrentUrl(): string {
		return this._currentUrl;
	}

	public updateSelectedNodes(
		selectedNodes: string[],
		connectedNodes: string[],
	) {
		this._selectedNodes = selectedNodes;
		this._connectedNodes = connectedNodes;

		// Store in global state
		this._context.globalState.update(
			"InfraNodus Selected Nodes",
			selectedNodes,
		);
		this._context.globalState.update(
			"InfraNodus Connected Nodes",
			connectedNodes,
		);

		// Update the dot graph to only show relevant clusters
		const result =
			selectedNodes.length > 0
				? this.updateFilteredDotGraphBySelectedNodes()
				: {
						filteredDotGraph: this._currentDotGraph,
						filteredDotGraphByCluster: this._currentDotGraphByCluster,
					};
		const filteredDotGraph = result?.filteredDotGraph ?? this._currentDotGraph;
		const filteredDotGraphByCluster =
			result?.filteredDotGraphByCluster ?? this._currentDotGraphByCluster;

		this.updateSelectedDotGraph({
			dotGraph: filteredDotGraph ?? "",
			dotGraphByCluster: filteredDotGraphByCluster ?? {},
		});

		if (this._view) {
			this._view.webview.postMessage({
				type: "updateDotGraph",
				dotGraph: filteredDotGraph,
				dotGraphByCluster: filteredDotGraphByCluster,
			});
		}
	}

	public getSelectedNodes(): string[] {
		return this._selectedNodes;
	}

	public updateSelectedClusters(selectedClusters: string[]) {
		if (this._selectedNodes.length > 0) return;

		this._selectedClusters = selectedClusters;
		// Store in global state
		this._context.globalState.update(
			"InfraNodus Selected Clusters",
			selectedClusters,
		);

		const result =
			selectedClusters.length > 0
				? this.updateFilteredDotGraphBySelectedClusters()
				: {
						filteredDotGraph: this._currentDotGraph,
						filteredDotGraphByCluster: this._currentDotGraphByCluster,
					};

		const filteredDotGraph = result?.filteredDotGraph ?? this._currentDotGraph;
		const filteredDotGraphByCluster =
			result?.filteredDotGraphByCluster ?? this._currentDotGraphByCluster;

		this.updateSelectedDotGraph({
			dotGraph: filteredDotGraph ?? "",
			dotGraphByCluster: filteredDotGraphByCluster ?? {},
		});

		if (this._view) {
			this._view.webview.postMessage({
				type: "updateDotGraph",
				dotGraph: filteredDotGraph,
				dotGraphByCluster: filteredDotGraphByCluster,
			});
		}
	}

	public getSelectedClusters(): string[] {
		return this._selectedClusters;
	}

	private updateFilteredDotGraphBySelectedNodes() {
		if (!this._currentDotGraphByCluster) return;

		console.log("Current dotGraphByCluster:", this._currentDotGraphByCluster);

		// Ensure we have an array to work with
		const clusters = this._currentDotGraphByCluster
			? Object.keys(this._currentDotGraphByCluster).map(
					(key) => this._currentDotGraphByCluster![key],
				)
			: [];

		console.log("Clusters to filter:", clusters);

		const containsRelevantNode = (nodeString: string): boolean => {
			return (
				this._selectedNodes.every((node) => nodeString.includes(node)) &&
				this._connectedNodes.some((node) => nodeString.includes(node))
			);
		};

		const newClusters: any[] = [];
		const filteredClusters = clusters.forEach((cluster, index) => {
			if (!Array.isArray(cluster)) {
				console.log("Invalid cluster format:", cluster);
				return null;
			}

			// Filter out subclusters that don't contain relevant nodes
			const filteredClusterLines = cluster.filter((line) => {
				// Keep lines that contain selected or connected nodes
				return containsRelevantNode(line);
			});

			if (filteredClusterLines.length > 0)
				newClusters.push(filteredClusterLines);
		});

		console.log("Filtered clusters by terms:", newClusters);

		const filteredDotGraph = newClusters
			.map((cluster) => cluster!.join("\n"))
			.join("\n");

		return { filteredDotGraph, filteredDotGraphByCluster: newClusters };
	}

	private updateFilteredDotGraphBySelectedClusters() {
		if (!this._currentDotGraphByCluster) return;

		console.log("Current dotGraphByCluster:", this._currentDotGraphByCluster);

		// Ensure we have an array to work with
		const clusters = Object.keys(this._currentDotGraphByCluster).map((key) =>
			this._currentDotGraphByCluster ? this._currentDotGraphByCluster[key] : [],
		);

		console.log("Clusters to filter:", clusters);

		const filteredClusters: any[] = [];

		clusters.forEach((cluster, id) => {
			if (!Array.isArray(cluster)) {
				console.log("Invalid cluster format:", cluster);
				return null;
			}

			if (this._selectedClusters.includes(id.toString())) {
				filteredClusters.push(cluster);
			}
		});

		console.log("Filtered clusters by ID:", filteredClusters);

		const filteredDotGraph = filteredClusters
			.map((cluster) => cluster!.join("\n"))
			.join("\n");

		return { filteredDotGraph, filteredDotGraphByCluster: filteredClusters };
	}

	public resolveWebviewView(
		webviewView: vscode.WebviewView,
		context: vscode.WebviewViewResolveContext,
		_token: vscode.CancellationToken,
	) {
		this._view = webviewView;

		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [this._extensionUri],
		};

		const clipboardHtmlPath = vscode.Uri.joinPath(
			this._extensionUri,
			"src",
			"clipboardview.html",
		);
		const clipboardHtmlContent = fs.readFileSync(
			clipboardHtmlPath.fsPath,
			"utf8",
		);
		webviewView.webview.html = clipboardHtmlContent;

		// If we have a dotGraph when the view is created, send it
		if (this._currentDotGraph) {
			if (this._view) {
				this._view.webview.postMessage({
					type: "updateDotGraph",
					dotGraph: this._currentDotGraph,
					dotGraphByCluster: this._currentDotGraphByCluster,
				});
			}
		}

		webviewView.webview.onDidReceiveMessage(async (message) => {
			console.log("Extension [ClipboardProviderreceived message:", message);
			switch (message.type) {
				case "UPDATE_SELECTED_NODES":
					this.updateSelectedNodes(
						message.payload.selectedNodes,
						message.payload.connectedNodes,
					);
					break;
				case "sendMessage":
					await webviewView.webview.postMessage({
						type: "receiveMessage",
						content: `Echo: ${message.message}`,
					});
					break;
			}
		});
	}
}

// Get git diff content for a file or folder
async function getGitDiffContent(
	uri: vscode.Uri,
	isVaultAnalysis: boolean = false,
): Promise<string | undefined> {
	try {
		console.log("uri", uri);
		const gitExtension = vscode.extensions.getExtension("vscode.git")?.exports;
		if (!gitExtension) {
			throw new Error("Git extension not found");
		}

		const git = gitExtension.getAPI(1);
		const repository = git.repositories.find((repo: { rootUri: vscode.Uri }) =>
			uri.fsPath.startsWith(repo.rootUri.fsPath),
		);

		if (!repository) {
			throw new Error("No git repository found for this path");
		}

		// Use empty string for vault analysis to get all changes, otherwise use relative path
		const relativePath = isVaultAnalysis
			? ""
			: vscode.workspace.asRelativePath(uri);

		console.log("Getting changes for:", relativePath || "entire repository");

		// Get repository state which contains the working tree changes
		const state = repository.state;

		// Get all changes (including working tree and index)
		const changes = [
			...(state.workingTreeChanges || []),
			...(state.indexChanges || []),
		];

		// Check if we're dealing with a directory
		const stats = await vscode.workspace.fs.stat(uri);
		const isDirectory = stats.type === vscode.FileType.Directory;

		// Filter changes for our specific file/folder
		const relevantChanges = changes.filter((change) => {
			const changePath = vscode.workspace.asRelativePath(change.uri);
			if (isDirectory && !isVaultAnalysis) {
				return changePath.startsWith(relativePath);
			}
			if (isDirectory && isVaultAnalysis) {
				return !changePath.startsWith(".");
			} else {
				return changePath === relativePath;
			}
		});

		console.log("Relevant changes found:", relevantChanges.length);

		if (relevantChanges.length === 0) {
			return undefined; // No changes found is a valid state
		}

		// Combine all relevant diffs
		let diffContent = "";
		for (const change of relevantChanges) {
			try {
				const changePath = vscode.workspace.asRelativePath(change.uri);
				console.log(
					"Processing change for:",
					changePath,
					"Status:",
					change.status,
				);

				let newLines = "";
				let rawDiff = "";
				if (change.status === 1 || change.status === 7) {
					// For new files, get the entire content
					const fileContent = await vscode.workspace.fs.readFile(change.uri);
					newLines = new TextDecoder().decode(fileContent);
				} else {
					// For modified files, get the diff
					rawDiff = await repository.diffWithHEAD(changePath);
				}

				const addedLines = rawDiff
					? rawDiff
							.split("\n")
							.filter(
								(line: any) =>
									line.startsWith("+") &&
									!line.startsWith("+++") &&
									!line.startsWith("@@"),
							)
							.map((line: any) => line.substring(1))
							.join("\n")
					: newLines;

				if (!addedLines || addedLines.trim() === "") continue;

				diffContent += addedLines + "\n\n";

				//  console.log('diffContent', diffContent)
			} catch (error) {
				console.error("Error processing change:", error);
				continue;
			}
		}
		// console.log('diffContent', diffContent)
		return diffContent;
	} catch (error) {
		console.error("Error getting git diff:", error);
		return undefined;
	}
}
