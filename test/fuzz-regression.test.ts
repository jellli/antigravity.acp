// Deterministic fuzzing & regression tests for `antigravity.acp`:
// Covers O(n) JsonRpcSession chunked framing, BOM + sync throw isolation, bounded option recursion,
// chunk-split Google OAuth login URL parsing, strict URL/proxy validation, and broadened secret redaction.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { AgyCodeLoginFlow, prepareAgyEnv, validateGoogleLoginUrl, validateProxyUrl } from "../acp/auth.ts";
import { JsonRpcSession } from "../acp/jsonrpc.ts";
import { parsePermissionRequest, parseSessionSetupConfig, parseSessionUpdate, redactText } from "../acp/protocol.ts";

describe("fuzz & regression suite", () => {
	it("handles 2 MiB chunked JSON-RPC frames linearly (O(n)), strips BOM, and isolates sync notification throws", () => {
		const methods: string[] = [];
		const rpc = new JsonRpcSession({
			send: () => {},
			onNotification: (method) => {
				methods.push(method);
				if (method === "boom") throw new Error("sync notification boom");
			},
			onRequest: async () => ({}),
		});

		const chunk = [
			'\uFEFF{"jsonrpc":"2.0","method":"bom_ok","params":{}}\n',
			'{"jsonrpc":"2.0","method":"utf8_ok","params":{"text":"🔥中文🚀"}}\r\n',
			'{"jsonrpc":"2.0","method":"boom","params":{}}\n',
			'{"jsonrpc":"2.0","method":"after_boom","params":{}}\n',
		].join("");
		rpc.feed(chunk);
		assert.deepEqual(methods, ["bom_ok", "utf8_ok", "boom", "after_boom"]);

		// 2 MiB single frame arriving in 1 KiB chunks must stay fast (O(n), < 100ms).
		let receivedBig = false;
		const rpcBig = new JsonRpcSession({
			send: () => {},
			onNotification: (method) => {
				if (method === "big") receivedBig = true;
			},
			onRequest: async () => ({}),
		});
		const bigFrame = `${JSON.stringify({ jsonrpc: "2.0", method: "big", params: { text: "x".repeat(2 * 1024 * 1024) } })}\n`;
		const t0 = performance.now();
		for (let off = 0; off < bigFrame.length; off += 1024) {
			rpcBig.feed(bigFrame.slice(off, off + 1024));
		}
		const elapsedMs = performance.now() - t0;
		assert.equal(receivedBig, true);
		assert.ok(elapsedMs < 150, `Expected O(n) chunked framing < 150ms, took ${elapsedMs.toFixed(1)}ms`);
	});

	it("bounds option recursion depth in parseSessionSetupConfig without stack overflow", () => {
		let nested: Record<string, unknown> = { value: "leaf", name: "Leaf" };
		for (let i = 0; i < 12_000; i++) {
			nested = { options: [nested] };
		}
		assert.doesNotThrow(() => {
			parseSessionSetupConfig({ configOptions: [{ id: "model", category: "model", options: [nested] }] });
		});

		// Shallow random fuzzing must never throw.
		const edgePayloads: unknown[] = [
			null,
			undefined,
			42,
			"str",
			[],
			{ update: null },
			{ update: { sessionUpdate: "tool_call_update", content: [{ type: "diff", oldText: 123, newText: null }] } },
			{ toolCall: { toolCallId: 999 }, options: [null, { optionId: "", kind: 42 }] },
		];
		for (const p of edgePayloads) {
			assert.doesNotThrow(() => parseSessionUpdate(p));
			assert.doesNotThrow(() => parsePermissionRequest("r1", p));
			assert.doesNotThrow(() => parseSessionSetupConfig(p));
		}
	});

	it("waits for complete newline before parsing split Google OAuth login URLs", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-split-login-"));
		const scriptPath = path.join(tmpDir, "split-agy.mjs");
		const fullState = "full_state_value_987654321";
		const fullUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=test-client&redirect_uri=http://localhost:9999&response_type=code&state=${fullState}&scope=openid`;
		const splitAt = fullUrl.indexOf("state=") + 8;

		fs.writeFileSync(
			scriptPath,
			`#!/usr/bin/env node
const part1 = ${JSON.stringify(`  ${fullUrl.slice(0, splitAt)}`)};
const part2 = ${JSON.stringify(`${fullUrl.slice(splitAt)}\n`)};
process.stdout.write(part1);
setTimeout(() => {
  process.stdout.write(part2);
}, 30);
setTimeout(() => process.exit(0), 5000);
`,
			{ mode: 0o755 },
		);

		const flow = new AgyCodeLoginFlow();
		try {
			const res = await flow.start(
				{ PATH: process.env.PATH, HOME: os.homedir() },
				{
					profileMode: "isolated",
					profileDir: tmpDir,
					proxyUrl: "",
					binaryPath: scriptPath,
				},
			);
			assert.equal(res.url, fullUrl, "must capture full URL across chunk boundary, never truncated state");
		} finally {
			flow.cancel();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("enforces strict Google OAuth URL, proxy URL, and secret redaction rules", () => {
		assert.throws(() =>
			validateGoogleLoginUrl(
				"https://accounts.google.com/evil/o/oauth2?client_id=x&redirect_uri=http://localhost&response_type=code&state=abc",
			),
		);
		assert.throws(() =>
			validateGoogleLoginUrl(
				"https://accounts.google.com/Logout/o/oauth2?continue=https://evil.com&client_id=x&redirect_uri=http://localhost&response_type=code&state=abc",
			),
		);
		assert.throws(() =>
			validateGoogleLoginUrl("https://accounts.google.com/o/oauth2/auth?response_type=code&state=abc"),
		);
		assert.doesNotThrow(() =>
			validateGoogleLoginUrl(
				"https://accounts.google.com/o/oauth2/v2/auth?client_id=x&redirect_uri=http://localhost:9999&response_type=code&state=abc",
			),
		);

		assert.throws(() => validateProxyUrl("http://127.0.0.1:7897\nEVIL=1"));
		assert.throws(() => validateProxyUrl("file:///etc/passwd"));
		assert.equal(validateProxyUrl("  socks5h://127.0.0.1:1080  "), "socks5h://127.0.0.1:1080");

		const tmpProf = fs.mkdtempSync(path.join(os.tmpdir(), "agy-proxy-sanitize-"));
		try {
			const prepared = prepareAgyEnv(
				{ PATH: process.env.PATH, HOME: os.homedir() },
				{
					profileMode: "isolated",
					profileDir: tmpProf,
					proxyUrl: "http://127.0.0.1:7897\nEVIL=1",
					binaryPath: "",
					authMethod: "oauth-personal",
				},
			);
			assert.equal(prepared.env.HTTP_PROXY, undefined);
		} finally {
			fs.rmSync(tmpProf, { recursive: true, force: true });
		}

		const scrubbed = redactText(
			"http://alice:p@ss:word@127.0.0.1:7897 ?access_token=TOK1&refresh_token=REF2&id_token=ID3&api_key=KEY4",
		);
		assert.doesNotMatch(scrubbed, /word/);
		assert.doesNotMatch(scrubbed, /TOK1/);
		assert.doesNotMatch(scrubbed, /REF2/);
		assert.doesNotMatch(scrubbed, /ID3/);
		assert.doesNotMatch(scrubbed, /KEY4/);
	});
});
