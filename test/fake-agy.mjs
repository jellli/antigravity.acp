#!/usr/bin/env node
// Mock `agy acp` binary for offline deterministic testing of persistent ACP sessions, streaming, and approvals.

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "--version") {
	process.stdout.write("1.6.3\n");
	process.exit(0);
}
if (args[0] === "usage") {
	const homeDir = process.env.HOME || "";
	const marker = homeDir ? path.join(homeDir, ".gemini", "antigravity-cli", "logged_in") : "";
	if (!marker || !fs.existsSync(marker)) {
		process.stderr.write("Error: Please sign in to view account usage.\n");
		process.exit(1);
	}
	process.stdout.write(
		JSON.stringify({
			command: {
				data: {
					plan: "Google AI Pro",
					groups: [
						{
							id: "gemini",
							label: "Gemini",
							buckets: [
								{
									id: "5h",
									label: "5-hour window",
									window: "5h",
									remaining_fraction: 0.72,
									reset_time: new Date(Date.now() + 90 * 60_000).toISOString(),
								},
								{
									id: "weekly",
									label: "Weekly window",
									window: "weekly",
									remaining_fraction: 0.2,
									reset_time: new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString(),
								},
							],
						},
					],
				},
			},
		}),
	);
	process.exit(0);
}
if (args[0] !== "acp") {
	process.stderr.write(`Unexpected args: ${args.join(" ")}\n`);
	process.exit(1);
}

const geminiDirIdx = args.indexOf("--gemini-dir");
const geminiDir = geminiDirIdx !== -1 ? args[geminiDirIdx + 1] : process.env.GEMINI_HOME || "";
const appDataIdx = args.indexOf("--app-data-dir");
const appDataDir = appDataIdx !== -1 ? args[appDataIdx + 1] : "antigravity-acp";
const loginMarkerPath = geminiDir ? path.join(geminiDir, appDataDir, "logged_in") : "";

if (args.includes("--login")) {
	process.stdout.write(
		"Open this link in a browser to log in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?client_id=fake-agy&redirect_uri=http://localhost:9999&response_type=code&state=fake-state-xyz\n\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\n",
	);
	const loginRl = readline.createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
	loginRl.once("line", (line) => {
		loginRl.close();
		if (line.trim().includes("VALID_CODE")) {
			if (loginMarkerPath) {
				fs.mkdirSync(path.dirname(loginMarkerPath), { recursive: true });
				fs.writeFileSync(loginMarkerPath, `ok:${process.env.HTTPS_PROXY ?? ""}\n`);
			}
			process.exit(0);
		} else {
			process.stderr.write("Invalid authorization code\n");
			process.exit(1);
		}
	});
	// Keep process alive until stdin line arrives.
	await new Promise(() => {});
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
let sessionCounter = 0;
let currentModel = "gemini-4-neon";
let currentThinking = "high";
let currentMode = "default";
let modelExplicitlyBound = false;
let turnCount = 0;
const pendingClientRequests = new Map();
let nextServerReqId = 1000;
const activeCancel = null;

function send(obj) {
	process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function currentConfigOptions() {
	return [
		{
			id: "model",
			category: "model",
			type: "select",
			currentValue: currentModel,
			options: [
				{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
				{ value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
			],
		},
		{
			id: "thought_level",
			category: "thought_level",
			type: "select",
			currentValue: currentThinking,
			options: [
				{ value: "low", name: "Low" },
				{ value: "high", name: "High" },
			],
		},
		{
			id: "mode",
			category: "mode",
			type: "select",
			currentValue: currentMode,
			options: [
				{ value: "default", name: "Default" },
				{ value: "accept-edits", name: "Accept edits" },
				{ value: "auto", name: "Auto" },
			],
		},
	];
}

function requestClient(method, params) {
	const id = nextServerReqId++;
	return new Promise((resolve, reject) => {
		pendingClientRequests.set(id, { resolve, reject });
		send({ jsonrpc: "2.0", id, method, params });
	});
}

rl.on("line", async (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	let msg;
	try {
		msg = JSON.parse(trimmed);
	} catch {
		return;
	}

	// Response to a server->client request (e.g. session/request_permission).
	if (msg.method === undefined && typeof msg.id === "number") {
		const pending = pendingClientRequests.get(msg.id);
		if (!pending) return;
		pendingClientRequests.delete(msg.id);
		if (msg.error) pending.reject(new Error(msg.error.message || "client error"));
		else pending.resolve(msg.result);
		return;
	}

	if (msg.method === "session/cancel") {
		if (activeCancel) activeCancel();
		return;
	}

	const { id, method, params } = msg;
	if (method === "initialize") {
		send({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: 1,
				agentInfo: { name: "Fake Antigravity ACP", version: "1.6.3" },
				agentCapabilities: {
					loadSession: true,
					sessionCapabilities: { resume: {}, close: {}, load: {} },
				},
				authMethods: [
					{ id: "oauth-personal", name: "Google" },
					{ id: "gemini-api-key", name: "API Key" },
				],
			},
		});
		return;
	}

	if (method === "authenticate") {
		if (process.env.FAKE_AGY_AUTH_FAIL === "1") {
			send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } });
			return;
		}
		const requireLogin =
			process.env.FAKE_AGY_REQUIRE_LOGIN_FILE === "1" ||
			Boolean(geminiDir && fs.existsSync(path.join(geminiDir, "require_login")));
		if (requireLogin && (!loginMarkerPath || !fs.existsSync(loginMarkerPath))) {
			send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } });
			return;
		}
		send({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/new") {
		sessionCounter += 1;
		const sessionId = `fake-session-${sessionCounter}`;
		send({
			jsonrpc: "2.0",
			id,
			result: { sessionId, configOptions: currentConfigOptions() },
		});
		return;
	}

	if (method === "session/resume" || method === "session/load") {
		send({
			jsonrpc: "2.0",
			id,
			result: { sessionId: params.sessionId, configOptions: currentConfigOptions() },
		});
		return;
	}

	if (method === "session/set_config_option") {
		if (params.configId === "model") {
			currentModel = params.value;
			modelExplicitlyBound = true;
		}
		if (params.configId === "thought_level") currentThinking = params.value;
		if (params.configId === "mode") currentMode = params.value;
		send({
			jsonrpc: "2.0",
			id,
			result: { configOptions: currentConfigOptions() },
		});
		return;
	}

	if (method === "session/close") {
		send({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/prompt") {
		if (!modelExplicitlyBound) {
			send({
				jsonrpc: "2.0",
				id,
				error: {
					code: -32603,
					message: "failed to construct executor: plan model not specified; you must specify a valid model",
				},
			});
			return;
		}
		turnCount += 1;
		const sessionId = params.sessionId;
		const promptText = params.prompt?.[0]?.text ?? "";

		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId,
				update: {
					sessionUpdate: "plan",
					entries: [
						{ content: "Inspect workspace", status: "completed", priority: "high" },
						{ content: "Apply requested change", status: "in_progress", priority: "high" },
					],
				},
			},
		});

		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId,
				update: {
					sessionUpdate: "agent_thought_chunk",
					content: { type: "text", text: `Thinking about: ${promptText}` },
				},
			},
		});

		const toolId = `tool-${turnCount}`;
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId,
				update: {
					sessionUpdate: "tool_call",
					toolCallId: toolId,
					title: "Edit demo.ts",
					kind: "edit",
					status: "in_progress",
					rawInput: { Path: "demo.ts" },
				},
			},
		});

		let approvalNote = "";
		if (promptText.includes("NEED_PERMISSION")) {
			const decision = await requestClient("session/request_permission", {
				sessionId,
				toolCall: {
					toolCallId: toolId,
					title: "Run shell command",
					kind: "execute",
					rawInput: { CommandLine: "echo approved" },
				},
				options: [
					{ optionId: "allow_once", name: "Allow once", kind: "allow_once" },
					{ optionId: "reject_once", name: "Deny", kind: "reject_once" },
				],
			});
			approvalNote =
				decision?.outcome?.outcome === "selected"
					? ` [permission:${decision.outcome.optionId}]`
					: " [permission:cancelled]";
		}

		if (promptText.includes("NEED_QUESTION")) {
			const decision = await requestClient("session/request_permission", {
				sessionId,
				toolCall: {
					toolCallId: `interaction_q-${turnCount}`,
					title: "Pick deployment target",
					kind: "question",
				},
				options: [
					{ optionId: "staging", name: "Staging", kind: "allow_once" },
					{ optionId: "prod", name: "Production", kind: "allow_once" },
				],
			});
			approvalNote +=
				decision?.outcome?.outcome === "selected"
					? ` [question:${decision.outcome.optionId}]`
					: " [question:cancelled]";
		}

		if (promptText.includes("NEED_ELICITATION")) {
			const decision = await requestClient("elicitation/create", {
				sessionId,
				message: "Choose target runtime",
				requestedSchema: {
					type: "object",
					properties: {
						q1: { type: "string", title: "Runtime", enum: ["node", "bun"] },
						q1_other: { type: "string", title: "Other" },
					},
					required: ["q1"],
				},
			});
			approvalNote +=
				decision?.action === "accept"
					? ` [elicit:${String(decision.content?.q1 ?? "")}]`
					: ` [elicit:${String(decision?.action ?? "cancel")}]`;
		}

		const imageCount = Array.isArray(params.prompt) ? params.prompt.filter((b) => b && b.type === "image").length : 0;
		if (imageCount > 0) {
			approvalNote += ` [images:${imageCount}]`;
		}

		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId,
				update: {
					sessionUpdate: "usage_update",
					used: 1200,
					size: 1000000,
					_meta: { inputTokens: 800, outputTokens: 400, cachedTokens: 200 },
				},
			},
		});

		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId,
				update: {
					sessionUpdate: "tool_call_update",
					toolCallId: toolId,
					status: "completed",
					content: [{ type: "diff", path: "demo.ts", oldText: "const a = 1;", newText: "const a = 2;" }],
				},
			},
		});

		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: {
						type: "text",
						text: `Turn ${turnCount} (${currentModel}/${currentThinking}/${currentMode}): ${promptText}${approvalNote}`,
					},
				},
			},
		});

		send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}

	send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
});
