// Long-lived `agy acp` subprocess client speaking official ACP JSON-RPC 2.0 over stdio.

import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AuthMethod } from "../contract.ts";
import { PLUGIN_VERSION } from "../plugin.ts";

export interface AcpImage {
	readonly name: string;
	readonly mimeType: string;
	readonly data: string;
}

import { JsonRpcError, JsonRpcSession } from "./jsonrpc.ts";
import {
	type ParsedSessionConfig,
	type ParsedSessionUpdate,
	parseRetryingNotification,
	parseSessionSetupConfig,
	parseSessionUpdate,
	redactText,
} from "./protocol.ts";

const INIT_TIMEOUT_MS = 30_000;
const SESSION_OP_TIMEOUT_MS = 30_000;
const CANCEL_GRACE_MS = 3_000;
const STDERR_TAIL_CAP = 8_192;

const agySpawnDetached = process.platform !== "win32";

export function killProcessTree(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
	try {
		if (child.pid && process.platform !== "win32") process.kill(-child.pid, signal);
		else child.kill(signal);
	} catch {
		// Process already exited.
	}
}

function isExecutableFile(candidate: string): boolean {
	try {
		fs.accessSync(candidate, fs.constants.X_OK);
		return fs.statSync(candidate).isFile();
	} catch {
		return false;
	}
}

export function resolveAgyBinary(env: Record<string, string | undefined> = process.env): {
	readonly binary?: string;
	readonly error?: string;
} {
	const explicit = env.AGY_BIN?.trim();
	if (explicit) {
		if (!path.isAbsolute(explicit)) {
			return { error: `AGY_BIN must be an absolute path: ${explicit}` };
		}
		if (!isExecutableFile(explicit)) {
			return { error: `AGY_BIN is not an executable file: ${explicit}` };
		}
		return { binary: explicit };
	}

	const names = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy.bat", "agy"] : ["agy"];
	const pathDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
	// Also check Google Antigravity's standard standalone install path when GUI apps have a minimal PATH.
	const home = env.HOME || os.homedir();
	if (home) {
		const fallbackDir =
			process.platform === "win32"
				? path.join(home, "AppData", "Local", "agy", "bin")
				: path.join(home, ".local", "bin");
		if (!pathDirs.includes(fallbackDir)) pathDirs.push(fallbackDir);
	}

	for (const dir of pathDirs) {
		for (const name of names) {
			const candidate = path.join(dir, name);
			if (isExecutableFile(candidate)) return { binary: candidate };
		}
	}
	return { error: "Antigravity CLI (`agy`) was not found on PATH or ~/.local/bin." };
}

export type PermissionOutcome = {
	readonly outcome: { readonly outcome: "selected"; readonly optionId: string } | { readonly outcome: "cancelled" };
};

export type ElicitationOutcome =
	| { readonly action: "accept"; readonly content: Record<string, string | boolean | number> }
	| { readonly action: "decline" }
	| { readonly action: "cancel" };

export interface InitializeInfo {
	readonly protocolVersion: number;
	readonly agentVersion: string;
	readonly authMethodIds: readonly string[];
	readonly supportsResume: boolean;
	readonly supportsLoad: boolean;
	readonly supportsLogout: boolean;
}

export interface SessionInfo {
	readonly sessionId: string;
	readonly config: ParsedSessionConfig;
}

export interface AgyAcpClientOptions {
	readonly binary: string;
	readonly cwd: string;
	readonly sandbox: boolean;
	readonly extraArgs?: readonly string[];
	readonly env?: Record<string, string | undefined>;
	readonly onUpdate: (sessionId: string | null, update: ParsedSessionUpdate) => void;
	readonly onPermissionRequest: (params: unknown) => Promise<PermissionOutcome>;
	readonly onElicitationRequest?: (params: unknown) => Promise<ElicitationOutcome>;
	readonly onExit?: (reason: string) => void;
}

function buildChildEnv(baseEnv: Record<string, string | undefined>): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...baseEnv };
	// Avoid Electron/Crashpad inheritance glitches and prevent background auto-update races.
	delete env.ELECTRON_RUN_AS_NODE;
	delete env.CHROME_CRASHPAD_PIPE_NAME;
	env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
	env.PYTHONUNBUFFERED = "1";
	return env;
}

export class AgyAcpClient {
	readonly #child: ChildProcess;
	readonly #rpc: JsonRpcSession;
	readonly #opts: AgyAcpClientOptions;
	#stderrTail = "";
	#closed = false;
	#exited = false;
	#cancelTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(opts: AgyAcpClientOptions) {
		this.#opts = opts;
		const args = ["acp", ...(opts.extraArgs ?? []), ...(opts.sandbox ? ["--sandbox"] : [])];
		this.#child = spawn(opts.binary, args, {
			cwd: opts.cwd,
			stdio: ["pipe", "pipe", "pipe"],
			env: buildChildEnv(opts.env ?? process.env),
			detached: agySpawnDetached,
			windowsHide: true,
		});

		this.#rpc = new JsonRpcSession({
			send: (line) => {
				if (this.#closed || this.#exited || !this.#child.stdin?.writable) return;
				this.#child.stdin.write(`${line}\n`);
			},
			onNotification: (method, params) => {
				if (method === "_session/retrying") {
					const rec = typeof params === "object" && params !== null ? (params as { sessionId?: unknown }) : {};
					const sessionId = typeof rec.sessionId === "string" ? rec.sessionId : null;
					this.#opts.onUpdate(sessionId, { kind: "retrying", message: parseRetryingNotification(params) });
					return;
				}
				if (method !== "session/update" || typeof params !== "object" || params === null) return;
				const rec = params as { sessionId?: unknown; update?: unknown };
				const sessionId = typeof rec.sessionId === "string" ? rec.sessionId : null;
				const parsed = parseSessionUpdate(rec.update, params);
				if (parsed) this.#opts.onUpdate(sessionId, parsed);
			},
			onRequest: async (method, params) => {
				if (method === "session/request_permission") {
					return this.#opts.onPermissionRequest(params);
				}
				if (method === "elicitation/create") {
					if (this.#opts.onElicitationRequest) {
						return this.#opts.onElicitationRequest(params);
					}
					return { action: "cancel" } satisfies ElicitationOutcome;
				}
				throw new JsonRpcError(-32601, `Unsupported ACP client request: ${method}`);
			},
			onOverflow: () => {
				killProcessTree(this.#child, "SIGKILL");
			},
		});

		this.#child.stdin?.on("error", (err) => {
			this.#exited = true;
			this.#rpc.abortAll(new Error(`agy acp stdin error: ${redactText(err.message)}`));
		});
		this.#child.stdout?.setEncoding("utf8");
		this.#child.stdout?.on("data", (chunk: string) => {
			this.#rpc.feed(chunk);
		});
		this.#child.stderr?.setEncoding("utf8");
		this.#child.stderr?.on("data", (chunk: string) => {
			this.#stderrTail = (this.#stderrTail + chunk).slice(-STDERR_TAIL_CAP);
		});
		this.#child.on("error", (err) => {
			this.#exited = true;
			this.#clearCancelTimer();
			const reason = `agy acp process error: ${redactText(err.message)}`;
			this.#rpc.abortAll(new Error(reason));
			if (!this.#closed) this.#opts.onExit?.(reason);
		});
		this.#child.on("close", (code, signal) => {
			this.#exited = true;
			this.#clearCancelTimer();
			const tail = redactText(this.#stderrTail.trim()).slice(-300);
			const reason = `agy acp exited (code=${code ?? "null"}, signal=${signal ?? "null"})${tail ? `: ${tail}` : ""}`;
			this.#rpc.abortAll(new Error(reason));
			if (!this.#closed) this.#opts.onExit?.(reason);
		});
	}

	get alive(): boolean {
		return !this.#closed && !this.#exited;
	}

	#clearCancelTimer(): void {
		if (!this.#cancelTimer) return;
		clearTimeout(this.#cancelTimer);
		this.#cancelTimer = undefined;
	}

	async initialize(): Promise<InitializeInfo> {
		const raw = await this.#rpc.request<Record<string, unknown>>(
			"initialize",
			{
				protocolVersion: 1,
				clientCapabilities: {
					// Keep agy's native diff edits and native terminal execution (matches T3 Code).
					fs: { readTextFile: false, writeTextFile: false },
					terminal: false,
					elicitation: { form: {} },
				},
				clientInfo: { name: "pi-roam-antigravity-acp", title: "Pi Roam Antigravity ACP", version: PLUGIN_VERSION },
			},
			INIT_TIMEOUT_MS,
		);
		const protocolVersion = typeof raw?.protocolVersion === "number" ? raw.protocolVersion : 1;
		const agentInfo =
			typeof raw?.agentInfo === "object" && raw.agentInfo !== null ? (raw.agentInfo as Record<string, unknown>) : {};
		const agentVersion = typeof agentInfo.version === "string" ? agentInfo.version : "";
		const authMethodIds = Array.isArray(raw?.authMethods)
			? raw.authMethods
					.map((entry) =>
						typeof entry === "object" && entry !== null && typeof (entry as { id?: unknown }).id === "string"
							? (entry as { id: string }).id
							: "",
					)
					.filter(Boolean)
			: [];
		const caps =
			typeof raw?.agentCapabilities === "object" && raw.agentCapabilities !== null
				? (raw.agentCapabilities as Record<string, unknown>)
				: {};
		const sessionCaps =
			typeof caps.sessionCapabilities === "object" && caps.sessionCapabilities !== null
				? (caps.sessionCapabilities as Record<string, unknown>)
				: {};
		const authCaps =
			typeof caps.auth === "object" && caps.auth !== null ? (caps.auth as Record<string, unknown>) : {};
		return {
			protocolVersion,
			agentVersion,
			authMethodIds,
			supportsResume: sessionCaps.resume !== undefined,
			supportsLoad: caps.loadSession === true || sessionCaps.load !== undefined,
			supportsLogout: authCaps.logout !== undefined && authCaps.logout !== null,
		};
	}

	async authenticate(methodId: AuthMethod): Promise<void> {
		await this.#rpc.request("authenticate", { methodId }, INIT_TIMEOUT_MS);
	}

	async logout(protocolVersion = 1): Promise<void> {
		const method = protocolVersion >= 2 ? "auth/logout" : "logout";
		await this.#rpc.request(method, {}, 10_000);
	}

	async newSession(cwd: string): Promise<SessionInfo> {
		const raw = await this.#rpc.request<Record<string, unknown>>(
			"session/new",
			{ cwd, mcpServers: [] },
			SESSION_OP_TIMEOUT_MS,
		);
		const sessionId = typeof raw?.sessionId === "string" ? raw.sessionId : "";
		if (!sessionId) throw new Error("agy acp session/new returned no sessionId");
		return { sessionId, config: parseSessionSetupConfig(raw) };
	}

	async resumeSession(sessionId: string, cwd: string): Promise<SessionInfo> {
		const raw = await this.#rpc.request<Record<string, unknown>>(
			"session/resume",
			{ sessionId, cwd, mcpServers: [] },
			SESSION_OP_TIMEOUT_MS,
		);
		const resolvedId = typeof raw?.sessionId === "string" && raw.sessionId ? raw.sessionId : sessionId;
		return { sessionId: resolvedId, config: parseSessionSetupConfig(raw) };
	}

	async loadSession(sessionId: string, cwd: string): Promise<SessionInfo> {
		const raw = await this.#rpc.request<Record<string, unknown>>(
			"session/load",
			{ sessionId, cwd, mcpServers: [] },
			SESSION_OP_TIMEOUT_MS,
		);
		const resolvedId = typeof raw?.sessionId === "string" && raw.sessionId ? raw.sessionId : sessionId;
		return { sessionId: resolvedId, config: parseSessionSetupConfig(raw) };
	}

	async setConfigOption(sessionId: string, configId: string, value: string): Promise<ParsedSessionConfig> {
		const raw = await this.#rpc.request<Record<string, unknown>>(
			"session/set_config_option",
			{ sessionId, configId, value },
			SESSION_OP_TIMEOUT_MS,
		);
		return parseSessionSetupConfig(raw);
	}

	async setMode(sessionId: string, modeId: string): Promise<void> {
		await this.#rpc.request("session/set_mode", { sessionId, modeId }, SESSION_OP_TIMEOUT_MS);
	}

	async prompt(
		sessionId: string,
		text: string,
		images?: readonly AcpImage[],
	): Promise<{ readonly stopReason: string }> {
		const promptBlocks: Array<Record<string, unknown>> = [{ type: "text", text }];
		if (images && images.length > 0) {
			for (const img of images) {
				if (!img.data || !img.mimeType) continue;
				promptBlocks.push({
					type: "image",
					data: img.data,
					mimeType: img.mimeType,
				});
			}
		}
		try {
			const raw = await this.#rpc.request<Record<string, unknown>>(
				"session/prompt",
				{ sessionId, prompt: promptBlocks },
				0,
			);
			return { stopReason: typeof raw?.stopReason === "string" ? raw.stopReason : "end_turn" };
		} finally {
			this.#clearCancelTimer();
		}
	}

	cancel(sessionId: string): void {
		this.#rpc.notify("session/cancel", { sessionId });
		if (this.#cancelTimer || this.#closed || this.#exited) return;
		this.#cancelTimer = setTimeout(() => {
			if (!this.#exited) killProcessTree(this.#child, "SIGTERM");
		}, CANCEL_GRACE_MS);
	}

	async closeSession(sessionId: string): Promise<void> {
		if (this.#closed || this.#exited) return;
		try {
			await this.#rpc.request("session/close", { sessionId }, 5_000);
		} catch {
			// Optional in ACP; ignore teardown errors.
		}
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		this.#clearCancelTimer();
		this.#rpc.abortAll(new Error("ACP client closed"));
		if (!this.#exited) killProcessTree(this.#child, "SIGTERM");
		await new Promise<void>((resolve) => {
			if (this.#exited) {
				resolve();
				return;
			}
			const timer = setTimeout(() => {
				if (!this.#exited) killProcessTree(this.#child, "SIGKILL");
				resolve();
			}, 2_000);
			this.#child.once("close", () => {
				clearTimeout(timer);
				resolve();
			});
		});
	}
}
