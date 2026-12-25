// Unit tests for the native Pi Roam ACP-to-Stream bridge (`provider/bridge-chat.ts` + `provider/stream-response.ts`):
// Verifies explicit model binding (no "plan model not specified"), streaming text/thinking deltas,
// `antigravity_acp_step` tool call handoff, permission approval, and session resume across turns.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { Api, Message, Model } from "@earendil-works/pi-roam/v1/worker";
import { ANTIGRAVITY_ACP_API, ANTIGRAVITY_PROVIDER_TYPE, STEP_TOOL_NAME } from "../contract.ts";
import { BridgeChat, type BridgePipe, type BridgeStep } from "../provider/bridge-chat.ts";
import { streamAcpResponse } from "../provider/stream-response.ts";

const FAKE_AGY = fileURLToPath(new URL("./fake-agy.mjs", import.meta.url));
fs.chmodSync(FAKE_AGY, 0o755);

function openFakePipe(cwd: string): BridgePipe {
	const child = spawn(FAKE_AGY, ["acp"], { cwd, stdio: ["pipe", "pipe", "pipe"] });
	let stderr = "";
	let handler: ((chunk: string) => void) | undefined;
	const buffered: string[] = [];
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		if (handler) handler(chunk);
		else buffered.push(chunk);
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		stderr = (stderr + chunk).slice(-4_096);
	});
	const ended = new Promise<void>((resolve) => {
		child.once("close", () => resolve());
		child.once("error", () => resolve());
	});
	return {
		write: (bytes) => {
			if (child.stdin.writable) child.stdin.write(bytes);
		},
		onStdout: (fn) => {
			handler = fn;
			for (const chunk of buffered.splice(0)) fn(chunk);
		},
		stderr: () => stderr,
		ended,
		close: () => {
			try {
				child.kill("SIGTERM");
			} catch {
				// Already closed.
			}
		},
	};
}

const FAKE_MODEL: Model<Api> = {
	id: "gemini-4-neon",
	name: "Gemini 4 Neon",
	api: ANTIGRAVITY_ACP_API as Api,
	provider: ANTIGRAVITY_PROVIDER_TYPE,
	baseUrl: "http://localhost",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 64_000,
};

describe("native Pi Roam ACP-to-Stream bridge", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bridge-test-"));
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("binds model explicitly, streams thinking/step toolUse/permission, and finishes cleanly on the same warm session", async () => {
		const chat = new BridgeChat({
			open: async () => openFakePipe(tmpDir),
			folder: tmpDir,
			authMethod: "oauth-personal",
		});

		const steps = new Map<string, BridgeStep>();
		let learnedContext = 0;

		try {
			const userMsg: Message = {
				role: "user",
				content: "NEED_PERMISSION run check",
				timestamp: 100,
			};

			// Part 1: starts turn, binds model (fake-agy fails if model wasn't bound!), emits thinking + step toolCall.
			const stream1 = streamAcpResponse(FAKE_MODEL, async () => ({
				chat,
				providerThing: "cfg1",
				choice: { model: "gemini-4-neon", effort: "high", mode: "default" },
				messages: [userMsg],
				signal: undefined,
				onStep: (step) => {
					steps.set(step.id, step);
					return step.id;
				},
				plain: false,
				onContextSize: (size) => {
					learnedContext = size;
				},
			}));

			const msg1 = await stream1.result();
			assert.equal(msg1.stopReason, "toolUse");
			assert.equal(msg1.responseId, "cfg1/fake-session-1");
			const toolCall = msg1.content.find((c) => c.type === "toolCall");
			assert.ok(toolCall && toolCall.type === "toolCall");
			assert.equal(toolCall.name, STEP_TOOL_NAME);

			// Wait for the step to pause on the interactive permission prompt, then approve it.
			const step = steps.get(toolCall.id);
			assert.ok(step);
			await step.settled(undefined);
			assert.ok(step.asks, "expected permission ask on step");
			assert.equal(step.asks.title, "Run shell command");
			step.asks.answer("allow_once");

			// Wait for the step itself to finish.
			await step.settled(undefined);
			assert.equal(step.status, "done");
			assert.match(step.output, /const a = 2/);

			// Part 2: Pi Roam returns toolResult -> bridge resumes the SAME warm turn and yields the final answer!
			const toolResultMsg: Message = {
				role: "toolResult",
				toolCallId: toolCall.id,
				toolName: STEP_TOOL_NAME,
				content: [{ type: "text", text: step.output }],
				isError: false,
				timestamp: 200,
			};

			const stream2 = streamAcpResponse(FAKE_MODEL, async () => ({
				chat,
				providerThing: "cfg1",
				choice: { model: "gemini-4-neon", effort: "high", mode: "default" },
				messages: [userMsg, msg1, toolResultMsg],
				signal: undefined,
				onStep: (s) => {
					steps.set(s.id, s);
					return s.id;
				},
				plain: false,
				onContextSize: (size) => {
					learnedContext = size;
				},
			}));

			const msg2 = await stream2.result();
			assert.equal(msg2.stopReason, "stop");
			assert.equal(msg2.responseId, "cfg1/fake-session-1");
			const finalText = msg2.content
				.filter((c) => c.type === "text")
				.map((c) => c.text)
				.join("");
			assert.match(
				finalText,
				/Turn 1 \(gemini-4-neon\/high\/default\): NEED_PERMISSION run check \[permission:allow_once\]/,
			);
			assert.equal(learnedContext, 1_000_000);
		} finally {
			chat.close();
		}
	});

	it("aborts plain background calls immediately if agy attempts a tool call (P1-4)", async () => {
		const chat = new BridgeChat({
			open: async () => openFakePipe(tmpDir),
			folder: tmpDir,
			authMethod: "oauth-personal",
		});
		let finishCalled = false;
		try {
			const stream = streamAcpResponse(FAKE_MODEL, async () => ({
				chat,
				providerThing: "cfg1",
				choice: { model: "gemini-4-neon", effort: "high", mode: "default" },
				messages: [{ role: "user", content: "Summarize this", timestamp: 100 }],
				signal: undefined,
				onStep: (step) => step.id,
				plain: true,
				onContextSize: () => {},
				onFinish: () => {
					finishCalled = true;
				},
			}));
			const res = await stream.result();
			assert.equal(res.stopReason, "error");
			assert.match(res.errorMessage ?? "", /tool call/i);
			assert.equal(finishCalled, true);
		} finally {
			chat.close();
		}
	});

	it("does not auto-answer interactive questions under allow-all YOLO mode (P2-4)", async () => {
		const chat = new BridgeChat({
			open: async () => openFakePipe(tmpDir),
			folder: tmpDir,
			authMethod: "oauth-personal",
		});
		const steps = new Map<string, BridgeStep>();
		try {
			const userMsg: Message = {
				role: "user",
				content: "NEED_QUESTION deploy",
				timestamp: 100,
			};
			const stream = streamAcpResponse(FAKE_MODEL, async () => ({
				chat,
				providerThing: "cfg1",
				choice: { model: "gemini-4-neon", effort: "high", mode: "allow-all" },
				messages: [userMsg],
				signal: undefined,
				onStep: (step) => {
					steps.set(step.id, step);
					return step.id;
				},
				plain: false,
				onContextSize: () => {},
			}));

			const msg = await stream.result();
			assert.equal(msg.stopReason, "toolUse");
			// Wait for the interactive question step (must NOT be auto-answered by allowAll!).
			let questionStep: BridgeStep | undefined;
			for (let i = 0; i < 40; i++) {
				questionStep = [...steps.values()].find((s) => s.asks !== undefined);
				if (questionStep) break;
				await new Promise((r) => setTimeout(r, 25));
			}
			assert.ok(questionStep?.asks, "expected interactive question to surface instead of auto-answering");
			assert.equal(questionStep.asks.title, "Pick deployment target");
			questionStep.asks.answer("prod");
		} finally {
			chat.close();
		}
	});
});
