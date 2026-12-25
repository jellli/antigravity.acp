// Persistent ACP chat session bridge for Pi Roam's native Session worker.
// Speaks official JSON-RPC 2.0 ACP over Pi Roam's `MachineProcesses` pipe using our
// zero-dependency `JsonRpcSession`, and always binds the selected model explicitly so
// `agy 1.6.3` never hits "plan model not specified".

import { JsonRpcError, JsonRpcSession } from "../acp/jsonrpc.ts";
import {
	isRateLimitError,
	isSessionNotFoundError,
	isSupportedAgyVersion,
	type ParsedSessionConfig,
	type ParsedSessionUpdate,
	parsePermissionRequest,
	parseSessionSetupConfig,
	parseSessionUpdate,
	redactText,
	resolveAuthMethodToUse,
} from "../acp/protocol.ts";
import { ALLOW_ALL_MODE, type AuthMethod, type StepToolKind } from "../contract.ts";
import { PLUGIN_VERSION } from "../plugin.ts";

const INIT_TIMEOUT_MS = 30_000;
const SESSION_OP_TIMEOUT_MS = 30_000;
const STOP_GRACE_MS = 3_000;

export interface BridgePipe {
	write(bytes: Uint8Array): void;
	onStdout(handler: (chunk: string) => void): void;
	stderr(): string;
	readonly ended: Promise<unknown>;
	close(): void;
}

export type PromptBlock =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "image"; readonly data: string; readonly mimeType: string };

export interface BridgePermissionAnswer {
	readonly id: string;
	readonly name: string;
	readonly allows: boolean;
	readonly warning?: string;
}

export interface BridgePermissionAsk {
	readonly title: string;
	readonly detail: string;
	readonly answers: readonly BridgePermissionAnswer[];
	readonly answer: (optionId: string | undefined) => void;
}

export class BridgeStep {
	readonly id: string;
	title = "";
	kind: StepToolKind = "other";
	input = "";
	output = "";
	status: "running" | "done" | "failed" = "running";
	asks: BridgePermissionAsk | undefined;
	readonly stop: () => Promise<void>;
	readonly #watchers = new Set<() => void>();

	constructor(id: string, stop: () => Promise<void>) {
		this.id = id;
		this.stop = stop;
	}

	changed(): void {
		for (const fn of this.#watchers) fn();
	}

	subscribe(fn: () => void): () => void {
		this.#watchers.add(fn);
		return () => {
			this.#watchers.delete(fn);
		};
	}

	settled(signal: AbortSignal | undefined): Promise<void> {
		return new Promise((resolve, reject) => {
			const cleanup = () => {
				this.#watchers.delete(check);
				signal?.removeEventListener("abort", onAbort);
			};
			const check = () => {
				if (this.status === "running" && this.asks === undefined) return;
				cleanup();
				resolve();
			};
			const onAbort = () => {
				cleanup();
				reject(signal?.reason ?? new Error("Aborted"));
			};
			if (signal?.aborted) {
				reject(signal.reason ?? new Error("Aborted"));
				return;
			}
			this.#watchers.add(check);
			signal?.addEventListener("abort", onAbort, { once: true });
			check();
		});
	}
}

export type BridgeTurnEvent =
	| { readonly kind: "text" | "thought"; readonly text: string }
	| { readonly kind: "step"; readonly step: BridgeStep }
	| { readonly kind: "end"; readonly error: string | undefined; readonly aborted: boolean };

export interface BridgeChoice {
	readonly model: string;
	readonly effort: string | undefined;
	readonly mode: string;
}

export interface BridgeUsage {
	inputTokens: number;
	outputTokens: number;
	cachedTokens: number;
	contextUsed: number;
	contextSize: number;
	costUsd: number;
}

function normalizeStepKind(raw: string | undefined): StepToolKind {
	switch (raw) {
		case "read":
			return "read";
		case "edit":
		case "write":
		case "delete":
		case "move":
			return "edit";
		case "execute":
		case "run":
			return "run";
		case "search":
		case "fetch":
			return "search";
		default:
			return "other";
	}
}

const encoder = new TextEncoder();

export class BridgeChat {
	readonly #open: () => Promise<BridgePipe>;
	readonly #folder: string;
	readonly #authMethod: AuthMethod;
	#resume: string | undefined;
	#pipe: BridgePipe | undefined;
	#rpc: JsonRpcSession | undefined;
	#starting: Promise<void> | undefined;
	#config: ParsedSessionConfig = {};
	#boundModel = "";
	#boundEffort = "";
	#boundMode = "";
	#steps = new Map<string, BridgeStep>();
	#events: BridgeTurnEvent[] = [];
	#waiters: Array<() => void> = [];
	#turn: Promise<void> | undefined;

	session = "";
	heard = 0;
	waiting: PromptBlock[] = [];
	allowAll = false;
	rejectAll = false;
	toldCost = 0;
	readonly usage: BridgeUsage = {
		inputTokens: 0,
		outputTokens: 0,
		cachedTokens: 0,
		contextUsed: 0,
		contextSize: 0,
		costUsd: 0,
	};

	constructor(opts: {
		readonly open: () => Promise<BridgePipe>;
		readonly folder: string;
		readonly authMethod: AuthMethod;
		readonly resume?: string | undefined;
	}) {
		this.#open = opts.open;
		this.#folder = opts.folder;
		this.#authMethod = opts.authMethod;
		this.#resume = opts.resume;
	}

	get working(): boolean {
		return this.#turn !== undefined;
	}

	async start(): Promise<void> {
		if (this.#rpc && this.session) return;
		if (this.#starting) return this.#starting;
		const work = this.#connect();
		this.#starting = work.finally(() => {
			this.#starting = undefined;
		});
		return this.#starting;
	}

	async #connect(): Promise<void> {
		this.close();
		const pipe = await this.#open();
		this.#pipe = pipe;
		const rpc = new JsonRpcSession({
			send: (line) => {
				if (this.#pipe !== pipe) return;
				pipe.write(encoder.encode(`${line}\n`));
			},
			onNotification: (method, params) => {
				if (method !== "session/update" || typeof params !== "object" || params === null) return;
				const rec = params as { update?: unknown };
				const parsed = parseSessionUpdate(rec.update, params);
				if (parsed) this.#handleUpdate(parsed);
			},
			onRequest: async (method, params) => {
				if (method === "session/request_permission") {
					return this.#handlePermissionRequest(params);
				}
				if (method === "elicitation/create") {
					return { action: "cancel" };
				}
				throw new JsonRpcError(-32601, `Unsupported ACP client request: ${method}`);
			},
			onOverflow: () => {
				pipe.close();
			},
		});
		this.#rpc = rpc;
		pipe.onStdout((chunk) => rpc.feed(chunk));
		void pipe.ended.then(() => {
			if (this.#pipe !== pipe) return;
			const tail = redactText(pipe.stderr().trim()).slice(-300);
			const reason = `Antigravity ACP exited${tail ? `: ${tail}` : ""}`;
			rpc.abortAll(new Error(reason));
			this.#pipe = undefined;
			this.#rpc = undefined;
		});

		try {
			const initRaw = await rpc.request<Record<string, unknown>>(
				"initialize",
				{
					protocolVersion: 1,
					clientCapabilities: {
						fs: { readTextFile: false, writeTextFile: false },
						terminal: false,
					},
					clientInfo: {
						name: "pi-roam-antigravity-acp",
						title: "Pi Roam Antigravity ACP",
						version: PLUGIN_VERSION,
					},
				},
				INIT_TIMEOUT_MS,
			);
			const agentInfo =
				typeof initRaw?.agentInfo === "object" && initRaw.agentInfo !== null
					? (initRaw.agentInfo as Record<string, unknown>)
					: {};
			const agentVersion = typeof agentInfo.version === "string" ? agentInfo.version : "";
			if (agentVersion && !isSupportedAgyVersion(agentVersion)) {
				throw new Error(`agy ${agentVersion} is too old; please upgrade to agy 1.5.1 or newer.`);
			}
			const authMethodIds = Array.isArray(initRaw?.authMethods)
				? initRaw.authMethods
						.map((entry) =>
							typeof entry === "object" && entry !== null && typeof (entry as { id?: unknown }).id === "string"
								? (entry as { id: string }).id
								: "",
						)
						.filter(Boolean)
				: [];
			const methodToUse = resolveAuthMethodToUse(this.#authMethod, authMethodIds);
			await rpc.request("authenticate", { methodId: methodToUse }, INIT_TIMEOUT_MS);

			const caps =
				typeof initRaw?.agentCapabilities === "object" && initRaw.agentCapabilities !== null
					? (initRaw.agentCapabilities as Record<string, unknown>)
					: {};
			const sessionCaps =
				typeof caps.sessionCapabilities === "object" && caps.sessionCapabilities !== null
					? (caps.sessionCapabilities as Record<string, unknown>)
					: {};
			const supportsResume = sessionCaps.resume !== undefined;
			const supportsLoad = caps.loadSession === true || sessionCaps.load !== undefined;

			let sessionRaw: Record<string, unknown>;
			if (this.#resume) {
				try {
					sessionRaw = supportsResume
						? await rpc.request<Record<string, unknown>>(
								"session/resume",
								{ sessionId: this.#resume, cwd: this.#folder, mcpServers: [] },
								SESSION_OP_TIMEOUT_MS,
							)
						: supportsLoad
							? await rpc.request<Record<string, unknown>>(
									"session/load",
									{ sessionId: this.#resume, cwd: this.#folder, mcpServers: [] },
									SESSION_OP_TIMEOUT_MS,
								)
							: await rpc.request<Record<string, unknown>>(
									"session/new",
									{ cwd: this.#folder, mcpServers: [] },
									SESSION_OP_TIMEOUT_MS,
								);
				} catch (error) {
					if (!isSessionNotFoundError(error)) throw error;
					this.#resume = undefined;
					sessionRaw = await rpc.request<Record<string, unknown>>(
						"session/new",
						{ cwd: this.#folder, mcpServers: [] },
						SESSION_OP_TIMEOUT_MS,
					);
				}
			} else {
				sessionRaw = await rpc.request<Record<string, unknown>>(
					"session/new",
					{ cwd: this.#folder, mcpServers: [] },
					SESSION_OP_TIMEOUT_MS,
				);
			}

			const sessionId = typeof sessionRaw?.sessionId === "string" ? sessionRaw.sessionId : "";
			if (!sessionId) throw new Error("agy acp returned no sessionId");
			this.session = sessionId;
			this.#resume = sessionId;
			this.#config = parseSessionSetupConfig(sessionRaw);
			this.#boundModel = "";
			this.#boundEffort = "";
			this.#boundMode = "";
		} catch (error) {
			this.close();
			throw error;
		}
	}

	async choose({ model, effort, mode }: BridgeChoice): Promise<void> {
		const rpc = this.#rpc;
		if (!rpc || !this.session) throw new Error("Antigravity ACP session is not connected.");

		// ALWAYS explicitly bind the model on first turn (or on change): `agy 1.6.3` advertises a
		// currentModel it has not bound internally yet, causing "plan model not specified" if skipped!
		const targetModel = model || this.#config.currentModel || this.#config.models?.[0]?.value || "";
		if (targetModel && targetModel !== this.#boundModel) {
			try {
				const raw = await rpc.request<Record<string, unknown>>(
					"session/set_config_option",
					{ sessionId: this.session, configId: "model", value: targetModel },
					SESSION_OP_TIMEOUT_MS,
				);
				this.#config = { ...this.#config, ...parseSessionSetupConfig(raw) };
				this.#boundModel = targetModel;
			} catch {
				const fallback = this.#config.models?.[0]?.value;
				if (fallback && fallback !== targetModel) {
					const raw = await rpc.request<Record<string, unknown>>(
						"session/set_config_option",
						{ sessionId: this.session, configId: "model", value: fallback },
						SESSION_OP_TIMEOUT_MS,
					);
					this.#config = { ...this.#config, ...parseSessionSetupConfig(raw) };
					this.#boundModel = fallback;
				}
			}
		}

		if (effort && effort !== this.#boundEffort) {
			const available = this.#config.thinkingOptions ?? [];
			if (available.length === 0 || available.some((o) => o.value === effort)) {
				try {
					const raw = await rpc.request<Record<string, unknown>>(
						"session/set_config_option",
						{ sessionId: this.session, configId: "thought_level", value: effort },
						SESSION_OP_TIMEOUT_MS,
					);
					this.#config = { ...this.#config, ...parseSessionSetupConfig(raw) };
					this.#boundEffort = effort;
				} catch {
					// Ignore unsupported effort level for current model.
				}
			}
		}

		const targetMode =
			mode === ALLOW_ALL_MODE
				? (this.#config.modes?.find((m) => m.value === "auto")?.value ?? "default")
				: mode || "";
		if (targetMode && targetMode !== this.#boundMode) {
			try {
				const raw = await rpc.request<Record<string, unknown>>(
					"session/set_config_option",
					{ sessionId: this.session, configId: "mode", value: targetMode },
					SESSION_OP_TIMEOUT_MS,
				);
				this.#config = { ...this.#config, ...parseSessionSetupConfig(raw) };
				this.#boundMode = targetMode;
			} catch {
				try {
					await rpc.request(
						"session/set_mode",
						{ sessionId: this.session, modeId: targetMode },
						SESSION_OP_TIMEOUT_MS,
					);
					this.#boundMode = targetMode;
				} catch {
					// Ignore unsupported mode.
				}
			}
		}
	}

	prompt(blocks: readonly PromptBlock[]): void {
		const rpc = this.#rpc;
		if (!rpc || !this.session || this.#turn !== undefined) {
			throw new Error("Antigravity ACP session is not ready.");
		}
		const promptBlocks = blocks.map((b) =>
			b.type === "text" ? { type: "text", text: b.text } : { type: "image", data: b.data, mimeType: b.mimeType },
		);
		this.#turn = (async () => {
			let error: string | undefined;
			let aborted = false;
			try {
				const raw = await rpc.request<Record<string, unknown>>(
					"session/prompt",
					{ sessionId: this.session, prompt: promptBlocks },
					0,
				);
				aborted = raw?.stopReason === "cancelled";
			} catch (caught) {
				const rawMsg = redactText(caught instanceof Error ? caught.message : String(caught));
				error = isRateLimitError(caught) ? `Rate limited (-31001): ${rawMsg}` : rawMsg;
			}
			for (const step of this.#steps.values()) {
				step.asks?.answer(undefined);
				if (step.status === "running") step.status = "done";
				step.changed();
			}
			this.#steps.clear();
			this.#turn = undefined;
			this.#push({ kind: "end", error, aborted });
		})();
	}

	async next(): Promise<BridgeTurnEvent | undefined> {
		if (this.#events.length === 0) {
			await new Promise<void>((resolve) => {
				this.#waiters.push(resolve);
			});
		}
		return this.#events.shift();
	}

	peek(): BridgeTurnEvent | undefined {
		return this.#events[0];
	}

	async stop(): Promise<void> {
		const turn = this.#turn;
		this.waiting = [];
		if (turn !== undefined) {
			for (const step of this.#steps.values()) step.asks?.answer(undefined);
			if (this.#rpc && this.session) {
				this.#rpc.notify("session/cancel", { sessionId: this.session });
			}
			let timer: ReturnType<typeof setTimeout> | undefined;
			const late = new Promise<"late">((resolve) => {
				timer = setTimeout(() => resolve("late"), STOP_GRACE_MS);
			});
			const winner = await Promise.race([turn, late]);
			if (timer) clearTimeout(timer);
			if (winner === "late") {
				this.close();
				await turn;
			}
		}
		this.#events = [];
	}

	close(): void {
		const rpc = this.#rpc;
		const pipe = this.#pipe;
		this.#rpc = undefined;
		this.#pipe = undefined;
		this.#boundModel = "";
		this.#boundEffort = "";
		this.#boundMode = "";
		rpc?.abortAll(new Error("Antigravity ACP closed"));
		pipe?.close();
	}

	#push(event: BridgeTurnEvent): void {
		this.#events.push(event);
		const waiters = this.#waiters.splice(0);
		for (const wake of waiters) wake();
	}

	#handleUpdate(update: ParsedSessionUpdate): void {
		switch (update.kind) {
			case "message_chunk":
				this.#push({ kind: "text", text: update.text });
				break;
			case "thought_chunk":
				this.#push({ kind: "thought", text: update.text });
				break;
			case "tool_call": {
				let step = this.#steps.get(update.id);
				const isNew = !step;
				if (!step) {
					step = new BridgeStep(update.id, () => this.stop());
					this.#steps.set(update.id, step);
				}
				if (update.title) step.title = update.title;
				if (update.toolKind) step.kind = normalizeStepKind(update.toolKind);
				if (update.input) step.input = update.input;
				if (update.output) step.output = update.output;
				if (update.status === "completed") step.status = "done";
				else if (update.status === "failed") step.status = "failed";
				if (isNew) {
					this.#push({ kind: "step", step });
				}
				step.changed();
				break;
			}
			case "config":
				this.#config = { ...this.#config, ...update.config };
				break;
			case "usage":
				if (update.usage.inputTokens !== undefined) this.usage.inputTokens = update.usage.inputTokens;
				if (update.usage.outputTokens !== undefined) this.usage.outputTokens = update.usage.outputTokens;
				if (update.usage.cachedTokens !== undefined) this.usage.cachedTokens = update.usage.cachedTokens;
				if (update.usage.contextUsed !== undefined) this.usage.contextUsed = update.usage.contextUsed;
				if (update.usage.contextSize !== undefined) this.usage.contextSize = update.usage.contextSize;
				if (update.usage.costUsd !== undefined) this.usage.costUsd = update.usage.costUsd;
				break;
			default:
				break;
		}
	}

	#handlePermissionRequest(params: unknown): Promise<{
		readonly outcome: { readonly outcome: "selected"; readonly optionId: string } | { readonly outcome: "cancelled" };
	}> {
		const parsed = parsePermissionRequest(`perm-${Date.now()}`, params);
		if (this.rejectAll) {
			return Promise.resolve({ outcome: { outcome: "cancelled" } });
		}
		if (this.allowAll && !parsed.isQuestion) {
			const allowOpt =
				parsed.options.find((o) => o.kind === "allow_once") ??
				parsed.options.find((o) => o.kind === "allow_always") ??
				parsed.options.find((o) => !o.kind.startsWith("reject") && !o.warning);
			return Promise.resolve(
				allowOpt
					? { outcome: { outcome: "selected", optionId: allowOpt.optionId } }
					: { outcome: { outcome: "cancelled" } },
			);
		}

		// Attach permission ask to its active tool step (or synthesize a step so Pi Roam surfaces it cleanly).
		let step = this.#steps.get(parsed.toolCallId);
		const isNew = !step;
		if (!step) {
			step = new BridgeStep(parsed.toolCallId, () => this.stop());
			step.title = parsed.title;
			step.kind = normalizeStepKind(parsed.kind);
			this.#steps.set(parsed.toolCallId, step);
		} else if (!step.title) {
			step.title = parsed.title;
		}

		return new Promise((resolve) => {
			let settled = false;
			const answer = (optionId: string | undefined) => {
				if (settled) return;
				settled = true;
				if (step) {
					step.asks = undefined;
					step.changed();
				}
				resolve(optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } });
			};
			step.asks = {
				title: parsed.title,
				detail: parsed.detail,
				answers: parsed.options.map((o) => ({
					id: o.optionId,
					name: o.name,
					allows: !o.kind.startsWith("reject"),
					...(o.warning ? { warning: o.warning } : {}),
				})),
				answer,
			};
			if (isNew) {
				this.#push({ kind: "step", step });
			}
			step.changed();
		});
	}
}
