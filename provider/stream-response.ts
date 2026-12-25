// Bridges a persistent `BridgeChat` (`agy acp`) turn into Pi Roam's native `AssistantMessageEventStream`.
// Tool calls emitted by `agy acp` are surfaced as synthetic `antigravity_acp_step` tool calls so Pi Roam
// renders native tool cards and native Inbox/chat permission approvals without running Pi's own tool loop.

import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	type Message,
	type Model,
} from "@earendil-works/pi-roam/v1/worker";
import { ALLOW_ALL_MODE, STEP_TOOL_NAME, type StepArgs } from "../contract.ts";
import type { BridgeChat, BridgeChoice, BridgeStep, BridgeTurnEvent, PromptBlock } from "./bridge-chat.ts";

export interface BridgeTurn {
	readonly chat: BridgeChat;
	readonly providerThing: string;
	readonly choice: BridgeChoice;
	readonly messages: readonly Message[];
	readonly signal: AbortSignal | undefined;
	readonly onStep: (step: BridgeStep) => string;
	readonly plain: boolean;
	readonly onContextSize: (size: number) => void;
	readonly onFinish?: () => Promise<void> | void;
}

const STEP_COALESCE_MS = 350;
const HISTORY_MAX_CHARS = 180_000;

export function streamAcpResponse(model: Model<Api>, begin: () => Promise<BridgeTurn>): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	const message: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};

	const fail = (reason: "aborted" | "error", text: string) => {
		stream.push({ type: "error", reason, error: { ...message, stopReason: reason, errorMessage: text } });
		stream.end();
	};

	void (async () => {
		let turn: BridgeTurn | undefined;
		try {
			turn = await begin();
			turn.signal?.throwIfAborted();
			await runTurn(turn, message, stream);
		} catch (error) {
			if (turn?.signal?.aborted) {
				await turn.chat.stop();
				fail("aborted", "Stopped");
			} else {
				fail("error", error instanceof Error ? error.message : String(error));
			}
		} finally {
			if (turn?.plain) turn.chat.close();
			await turn?.onFinish?.();
		}
	})();

	return stream;
}

async function runTurn(
	turn: BridgeTurn,
	message: AssistantMessage,
	stream: AssistantMessageEventStream,
): Promise<void> {
	const { chat, signal } = turn;
	let onAbort: (() => void) | undefined;
	const stopped = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(signal?.reason ?? new Error("Aborted"));
		signal?.addEventListener("abort", onAbort, { once: true });
	});
	stopped.catch(() => {});

	try {
		const handing = handPrompt(turn);
		handing.catch(() => {});
		await Promise.race([handing, stopped]);

		message.responseId = `${turn.providerThing}/${chat.session}`;
		stream.push({ type: "start", partial: message });
		const emitter = createPartEmitter(message, stream);

		for (;;) {
			const event: BridgeTurnEvent | undefined = await Promise.race([chat.next(), stopped]);
			if (!event) continue;

			if (event.kind === "text" || event.kind === "thought") {
				emitter.write(event.kind, event.text);
				continue;
			}

			if (event.kind === "step") {
				if (turn.plain) {
					event.step.asks?.answer(undefined);
					await chat.stop();
					throw new Error("Antigravity attempted a tool call during a plain background request.");
				}
				const batch = [event.step];
				for (;;) {
					if (chat.peek() === undefined) await Promise.race([waitForStepTitles(batch), stopped]);
					if (chat.peek()?.kind !== "step") break;
					const next = await chat.next();
					if (next?.kind === "step") batch.push(next.step);
				}
				for (const step of batch) {
					const key = turn.onStep(step);
					emitter.toolCall(step, key);
				}
				emitter.close();
				applyUsage(message, chat);
				message.stopReason = "toolUse";
				stream.push({ type: "done", reason: "toolUse", message });
				stream.end();
				return;
			}

			if (event.kind !== "end") continue;
			if (event.error !== undefined) throw new Error(event.error);
			if (event.aborted) {
				emitter.close();
				applyUsage(message, chat);
				if (turn.plain) chat.close();
				message.stopReason = "aborted";
				stream.push({ type: "error", reason: "aborted", error: { ...message, errorMessage: "Stopped" } });
				stream.end();
				return;
			}

			if (chat.waiting.length > 0) {
				chat.prompt(chat.waiting.splice(0));
				emitter.write("text", "\n\n");
				continue;
			}

			emitter.close();
			applyUsage(message, chat);
			if (chat.usage.contextSize > 0) turn.onContextSize(chat.usage.contextSize);
			if (turn.plain) chat.close();
			stream.push({ type: "done", reason: "stop", message });
			stream.end();
			return;
		}
	} finally {
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	}
}

async function handPrompt(turn: BridgeTurn): Promise<void> {
	const { chat, choice, messages, plain, signal } = turn;
	chat.rejectAll = plain;
	chat.allowAll = choice.mode === ALLOW_ALL_MODE && !plain;

	const continuingTurn = chat.working && !plain && isResumingFromStepTool(messages);
	if (chat.working && !continuingTurn) {
		await chat.stop();
	}
	signal?.throwIfAborted();

	if (!continuingTurn) {
		await chat.start();
		signal?.throwIfAborted();
		await chat.choose(choice);
		signal?.throwIfAborted();
	}

	const ownPrefix = `${turn.providerThing}/${chat.session}`;
	const fresh = messages.filter((m) => m.timestamp > chat.heard);
	const userMessages = fresh.filter((m) => m.role === "user");
	const blocks = continuingTurn
		? userMessages.flatMap(blocksFromMessage)
		: buildPromptBlocks(fresh, messages, ownPrefix);

	for (const m of messages) {
		if (m.timestamp > chat.heard) chat.heard = m.timestamp;
	}

	if (continuingTurn) {
		if (blocks.length > 0) chat.waiting.push(...blocks);
	} else {
		chat.prompt(blocks);
	}
}

function isResumingFromStepTool(messages: readonly Message[]): boolean {
	const lastNonUser = messages.findLast((m) => m.role !== "user" && m.role !== "system");
	return lastNonUser?.role === "toolResult" && lastNonUser.toolName === STEP_TOOL_NAME;
}

function buildPromptBlocks(fresh: readonly Message[], all: readonly Message[], ownResponseId: string): PromptBlock[] {
	const lastNonUserIdx = fresh.findLastIndex((m) => m.role === "assistant" || m.role === "toolResult") + 1;
	const priorTranscript = fresh
		.slice(0, lastNonUserIdx)
		.flatMap((msg) => {
			if (msg.role === "assistant" && msg.responseId === ownResponseId) return [];
			const text = extractText(msg);
			if (!text || (msg.role !== "user" && msg.role !== "assistant")) return [];
			return [`${msg.role === "user" ? "User" : "Assistant"}: ${text}`];
		})
		.join("\n\n");

	const trailingUsers = fresh.slice(lastNonUserIdx).filter((m) => m.role === "user");
	const blocks = trailingUsers.flatMap(blocksFromMessage);
	if (blocks.length === 0) {
		const fallbackUser = all.findLast((m) => m.role === "user");
		if (!fallbackUser || all.at(-1)?.role === "toolResult") {
			blocks.push({ type: "text", text: "Continue from where you left off." });
		} else {
			blocks.push(...blocksFromMessage(fallbackUser));
		}
	}

	if (!priorTranscript) return blocks;
	const trimmed =
		priorTranscript.length > HISTORY_MAX_CHARS ? `…\n${priorTranscript.slice(-HISTORY_MAX_CHARS)}` : priorTranscript;
	return [{ type: "text", text: `<conversation_so_far>\n${trimmed}\n</conversation_so_far>` }, ...blocks];
}

function extractText(msg: Message): string {
	if (msg.role === "system") return "";
	const raw =
		typeof msg.content === "string"
			? msg.content
			: msg.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
	return raw.replace(/^<sender\b[^>]*?(?:\/>|>[\s\S]*?<\/sender>)\s*/, "");
}

function blocksFromMessage(msg: Message): PromptBlock[] {
	const text = extractText(msg);
	const images: PromptBlock[] =
		msg.role !== "user" || typeof msg.content === "string"
			? []
			: msg.content.flatMap((p) =>
					p.type === "image" ? [{ type: "image" as const, data: p.data, mimeType: p.mimeType }] : [],
				);
	return [...(text ? [{ type: "text" as const, text }] : []), ...images];
}

function waitForStepTitles(steps: readonly BridgeStep[]): Promise<void> {
	const ready = () => steps.every((s) => s.status !== "running" || s.asks !== undefined);
	if (ready()) return Promise.resolve();
	return new Promise((resolve) => {
		const unsubs: (() => void)[] = [];
		const done = () => {
			clearTimeout(timer);
			for (const unsub of unsubs) unsub();
			resolve();
		};
		const timer = setTimeout(done, STEP_COALESCE_MS);
		timer.unref?.();
		const check = () => {
			if (ready()) done();
		};
		for (const step of steps) {
			unsubs.push(step.subscribe(check));
		}
		check();
	});
}

function applyUsage(message: AssistantMessage, chat: BridgeChat): void {
	message.usage.input = chat.usage.inputTokens;
	message.usage.output = chat.usage.outputTokens;
	message.usage.cacheRead = chat.usage.cachedTokens;
	message.usage.totalTokens =
		chat.usage.contextUsed > 0 ? chat.usage.contextUsed : chat.usage.inputTokens + chat.usage.outputTokens;
	const deltaCost = Math.max(chat.usage.costUsd - chat.toldCost, 0);
	message.usage.cost.total = deltaCost;
	chat.toldCost = chat.usage.costUsd;
}

function createPartEmitter(message: AssistantMessage, stream: AssistantMessageEventStream) {
	let active: { readonly kind: "text" | "thought"; readonly index: number } | undefined;

	const close = () => {
		if (!active) return;
		const block = message.content[active.index];
		if (active.kind === "text" && block?.type === "text") {
			stream.push({ type: "text_end", contentIndex: active.index, content: block.text, partial: message });
		} else if (active.kind === "thought" && block?.type === "thinking") {
			stream.push({ type: "thinking_end", contentIndex: active.index, content: block.thinking, partial: message });
		}
		active = undefined;
	};

	const write = (kind: "text" | "thought", delta: string) => {
		if (!delta) return;
		if (active?.kind !== kind) {
			close();
			const index = message.content.length;
			if (kind === "text") {
				message.content.push({ type: "text", text: "" });
				stream.push({ type: "text_start", contentIndex: index, partial: message });
			} else {
				message.content.push({ type: "thinking", thinking: "" });
				stream.push({ type: "thinking_start", contentIndex: index, partial: message });
			}
			active = { kind, index };
		}
		const block = message.content[active.index];
		if (kind === "text" && block?.type === "text") {
			block.text += delta;
			stream.push({ type: "text_delta", contentIndex: active.index, delta, partial: message });
		} else if (kind === "thought" && block?.type === "thinking") {
			block.thinking += delta;
			stream.push({ type: "thinking_delta", contentIndex: active.index, delta, partial: message });
		}
	};

	const toolCall = (step: BridgeStep, key: string) => {
		close();
		const index = message.content.length;
		const args: StepArgs = {
			step: key,
			title: step.title || "Antigravity step",
			kind: step.kind,
		};
		const call = {
			type: "toolCall" as const,
			id: key,
			name: STEP_TOOL_NAME,
			arguments: args,
		};
		message.content.push(call);
		stream.push({ type: "toolcall_start", contentIndex: index, partial: message });
		stream.push({ type: "toolcall_end", contentIndex: index, toolCall: call, partial: message });
	};

	return { write, toolCall, close };
}
