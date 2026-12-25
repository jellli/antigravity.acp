// Server tests for `antigravity.acp`: verifies unified global config + in-app Google `--login`,
// proxy propagation, live model discovery, native `ModelProvider` contract state & methods,
// logout cleanup, and strict single-owner ToS guardrails.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, type FolderPath } from "@earendil-works/pi-roam/v1";
import { type KindServer, kindServer, refused } from "@earendil-works/pi-roam/v1/testing";
import { prepareAgyEnv } from "../acp/auth.ts";
import { redactText } from "../acp/protocol.ts";
import { buildRemoteEnv, buildRemoteLaunchArgv, remoteProfileDir } from "../acp/remote.ts";
import { parseAgyUsageOutput } from "../acp/usage.ts";
import { AntigravityConfigKind } from "../contract.ts";
import { antigravityAcpPlugin } from "../plugin.ts";
import acpServer from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const FAKE_AGY = fileURLToPath(new URL("./fake-agy.mjs", import.meta.url));

fs.chmodSync(FAKE_AGY, 0o755);

describe("antigravity.acp unified config, login & native ModelProvider", () => {
	let k: KindServer<typeof AntigravityConfigKind>;
	let tempProfileDir: string;
	const savedAgyBin = process.env.AGY_BIN;
	const savedRequireLogin = process.env.FAKE_AGY_REQUIRE_LOGIN_FILE;
	const savedProfileDir = process.env.ANTIGRAVITY_ACP_PROFILE_DIR;
	const savedSkipProbe = process.env.ANTIGRAVITY_ACP_SKIP_STARTUP_PROBE;

	beforeEach(async () => {
		tempProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-cfg-prof-"));
		fs.writeFileSync(path.join(tempProfileDir, "require_login"), "1");
		process.env.AGY_BIN = FAKE_AGY;
		process.env.ANTIGRAVITY_ACP_PROFILE_DIR = tempProfileDir;
		process.env.ANTIGRAVITY_ACP_SKIP_STARTUP_PROBE = "1";
		process.env.FAKE_AGY_REQUIRE_LOGIN_FILE = "1";
		k = await kindServer(
			{ name: antigravityAcpPlugin.name, root: ROOT, server: acpServer },
			AntigravityConfigKind,
			context,
		);
	});

	afterEach(async () => {
		await k?.close();
		if (savedAgyBin === undefined) delete process.env.AGY_BIN;
		else process.env.AGY_BIN = savedAgyBin;
		if (savedRequireLogin === undefined) delete process.env.FAKE_AGY_REQUIRE_LOGIN_FILE;
		else process.env.FAKE_AGY_REQUIRE_LOGIN_FILE = savedRequireLogin;
		if (savedProfileDir === undefined) delete process.env.ANTIGRAVITY_ACP_PROFILE_DIR;
		else process.env.ANTIGRAVITY_ACP_PROFILE_DIR = savedProfileDir;
		if (savedSkipProbe === undefined) delete process.env.ANTIGRAVITY_ACP_SKIP_STARTUP_PROBE;
		else process.env.ANTIGRAVITY_ACP_SKIP_STARTUP_PROBE = savedSkipProbe;
		fs.rmSync(tempProfileDir, { recursive: true, force: true });
	});

	it("completes in-app Google sign-in with proxy propagation, exposes native ModelProvider, enforces owner-only access, and logs out cleanly", async () => {
		const owner = await k.person("Owner");
		await k.things.setOwner({ person: owner.person, owner: true }, context);

		const cfgId = await k.things.make(
			{
				workspace: k.pi,
				kind: AntigravityConfigKind.name,
				name: "Antigravity",
				input: {},
				by: { kind: "person", person: owner.person },
			},
			context,
		);

		await k.holding(owner, k.pi, cfgId, async (ref, ctx) => {
			// Initially unauthenticated before login.
			await ref.checkConnection!(ctx);
			assert.equal(ref.config!.value.status, "auth_required");
			assert.equal(ref.info.value.status, "signInAgain");

			// Configure proxy URL and start in-app login.
			await ref.updateSettings!({ proxyUrl: "http://127.0.0.1:7897", defaultModel: "gemini-4-carbon" }, ctx);
			await ref.startLogin!(ctx);
			assert.equal(ref.config!.value.loginPhase, "waiting_code");
			assert.match(ref.config!.value.loginUrl, /^https:\/\/accounts\.google\.com\//);

			// Submit authorization code -> verifies, probes models, becomes ready!
			await ref.submitLoginCode!({ code: "VALID_CODE_123" }, ctx);
			assert.equal(ref.config!.value.status, "ready");
			assert.equal(ref.config!.value.agentVersion, "1.6.3");
			assert.equal(ref.config!.value.models.length, 2);
			assert.equal(ref.config!.value.defaultModel, "gemini-4-carbon");
			assert.equal(ref.config!.value.proxyUrl, "http://127.0.0.1:7897");

			// Native ModelProvider state & methods work for the owner.
			assert.equal(ref.info.value.status, "signedIn");
			assert.equal(ref.info.value.providerName, "Antigravity");
			assert.equal(ref.mode.value, "default");
			assert.ok(ref.modes.value.some((m) => m.value === "allow-all"));
			// `authorize` is an agent-only tick on ModelProvider; people never hold it directly.
			assert.equal(ref.authorize, undefined);

			await ref.setMode!({ mode: "allow-all" }, ctx);
			assert.equal(ref.mode.value, "allow-all");

			// Verify proxy was passed through to the `--login` process.
			const marker = fs.readFileSync(path.join(tempProfileDir, "antigravity-acp", "logged_in"), "utf8");
			assert.equal(marker.trim(), "ok:http://127.0.0.1:7897");

			// Usage display defaults to disabled and stays idle until opted in.
			assert.equal(ref.config!.value.showUsage, false);
			assert.equal(ref.usage!.value.status, "idle");

			await ref.updateSettings!({ showUsage: true }, ctx);
			assert.equal(ref.config!.value.showUsage, true);
			await ref.refreshUsage!({ force: false }, ctx);
			assert.equal(ref.usage!.value.status, "ready");
			assert.equal(ref.usage!.value.planName, "Google AI Pro");
			assert.equal(ref.usage!.value.groups.length, 1);
			assert.equal(ref.usage!.value.groups[0]?.buckets.length, 2);
			assert.equal(ref.usage!.value.groups[0]?.buckets[0]?.remainingFraction, 0.72);

			// Non-owner cannot reconfigure Antigravity, and sensitive config fields are redacted (P1-1).
			const guest = await k.person("Guest");
			await k.role(k.pi, cfgId, { kind: "person", person: guest.person }, "admin").catch(() => {});
			await k.holding(guest, k.pi, cfgId, async (guestRef, guestCtx) => {
				if (guestRef.config) {
					assert.equal(guestRef.config.value.proxyUrl, "");
					assert.equal(guestRef.config.value.loginUrl, "");
					assert.equal(guestRef.config.value.profileDir, "");
					assert.equal(guestRef.config.value.resolvedBinary, "");
				}
				if (guestRef.usage) {
					assert.equal(guestRef.usage.value.status, "idle");
					assert.equal(guestRef.usage.value.planName, "");
					assert.equal(guestRef.usage.value.groups.length, 0);
				}
				if (guestRef.refreshModels) {
					await refused(guestRef.refreshModels({}, guestCtx), "forbidden", "ownerOnly");
				}
				if (guestRef.learned) {
					await refused(
						guestRef.learned({ model: "gemini-4-neon", size: 64_000 }, guestCtx),
						"forbidden",
						"ownerOnly",
					);
				}
			});

			// Login rejects newline injection and mismatched OAuth state (P2-5).
			await ref.startLogin!(ctx);
			await assert.rejects(() => ref.submitLoginCode!({ code: "VALID_CODE\ninjected" }, ctx), /line breaks/i);
			await ref.startLogin!(ctx);
			await assert.rejects(
				() => ref.submitLoginCode!({ code: "http://localhost:9999?code=VALID_CODE&state=wrong-state" }, ctx),
				/state/i,
			);
			await ref.cancelLogin!(ctx);

			// System profile mode refuses in-app logout rather than deleting isolated credentials (P2-5).
			await ref.updateSettings!({ profileMode: "system" }, ctx);
			await assert.rejects(() => ref.logout!(ctx), /agy logout/);
			await ref.updateSettings!({ profileMode: "isolated" }, ctx);

			// Turning off showUsage clears cached usage snapshot immediately.
			await ref.updateSettings!({ showUsage: false }, ctx);
			assert.equal(ref.usage!.value.status, "idle");
			assert.equal(ref.usage!.value.groups.length, 0);

			// Switching to API key while showUsage is enabled reports unsupported.
			await ref.updateSettings!({ showUsage: true, authMethod: "gemini-api-key" }, ctx);
			assert.equal(ref.usage!.value.status, "unsupported");
			await ref.updateSettings!({ showUsage: false, authMethod: "oauth-personal" }, ctx);

			// Logout clears isolated credentials and sets auth_required.
			await ref.logout!(ctx);
			assert.equal(ref.config!.value.status, "auth_required");
			assert.equal(ref.info.value.status, "signInAgain");
			assert.equal(fs.existsSync(path.join(tempProfileDir, "antigravity-acp", "logged_in")), false);
		});
	});

	it("builds isolated remote launch argv, env, and profile dir without server-local paths", () => {
		const dir = remoteProfileDir({
			platform: "posix",
			home: "/home/alice" as FolderPath,
			uploads: "/home/alice/.local/share/pi-roam/uploads",
		});
		assert.equal(dir, "/home/alice/.local/share/pi-roam/antigravity-acp");

		const argv = buildRemoteLaunchArgv(
			"/home/alice/.local/bin/agy",
			{
				authMethod: "oauth-personal",
				profileMode: "isolated",
				proxyUrl: "http://127.0.0.1:7890",
				binaryPath: "",
				sandbox: true,
			},
			dir,
		);
		assert.deepEqual(argv, [
			"/home/alice/.local/bin/agy",
			"acp",
			"--gemini-dir",
			"/home/alice/.local/share/pi-roam/antigravity-acp",
			"--app-data-dir",
			"antigravity-acp",
			"--sandbox",
		]);

		const env = buildRemoteEnv(
			{
				authMethod: "oauth-personal",
				profileMode: "isolated",
				proxyUrl: "http://127.0.0.1:7890",
				binaryPath: "",
				sandbox: false,
			},
			dir,
		);
		assert.equal(env.GEMINI_HOME, dir);
		assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:7890");
		assert.equal(env.AGY_ACP_FORCE_FILE_STORAGE, "1");
		assert.equal(env.HOME, undefined);
		assert.equal(env.PATH, undefined);
	});

	it("parses agy usage --json payloads defensively", () => {
		const nested = parseAgyUsageOutput(
			JSON.stringify({
				command: {
					data: {
						tier_name: "Google AI Ultra",
						groups: [
							{
								id: "claude",
								display_name: "Claude",
								buckets: [
									{ id: "5h", window: "5h", remaining_fraction: 1.5, reset_time: "2026-12-25T15:00:00Z" },
								],
							},
						],
					},
				},
			}),
		);
		assert.equal(nested.planName, "Google AI Ultra");
		assert.equal(nested.groups[0]?.buckets[0]?.remainingFraction, 1);

		const usedOnly = parseAgyUsageOutput(
			JSON.stringify({
				buckets: [{ id: "daily", label: "Daily", used_fraction: 0.35 }],
			}),
		);
		assert.equal(usedOnly.planName, "");
		assert.equal(usedOnly.groups[0]?.id, "quota");
		assert.equal(usedOnly.groups[0]?.buckets[0]?.remainingFraction, 0.65);

		assert.throws(() => parseAgyUsageOutput("not json"));
		assert.throws(() => parseAgyUsageOutput(""));
	});

	it("scopes env allowlist strictly by authMethod and redacts credentials/tokens (P2-3, P2-6)", () => {
		const baseEnv = {
			PATH: process.env.PATH,
			HOME: os.homedir(),
			GEMINI_API_KEY: "secret-gemini-key",
			GOOGLE_API_KEY: "secret-google-key",
			GOOGLE_APPLICATION_CREDENTIALS: "/tmp/adc.json",
			UNRELATED_SECRET: "should-not-leak",
		};

		const oauthEnv = prepareAgyEnv(baseEnv, {
			profileMode: "isolated",
			profileDir: tempProfileDir,
			proxyUrl: "",
			binaryPath: FAKE_AGY,
			authMethod: "oauth-personal",
		}).env;
		assert.equal(oauthEnv.GEMINI_API_KEY, undefined);
		assert.equal(oauthEnv.GOOGLE_API_KEY, undefined);
		assert.equal(oauthEnv.GOOGLE_APPLICATION_CREDENTIALS, undefined);
		assert.equal(oauthEnv.UNRELATED_SECRET, undefined);
		assert.ok(oauthEnv.SSH_CONNECTION);

		const apiKeyEnv = prepareAgyEnv(baseEnv, {
			profileMode: "isolated",
			profileDir: tempProfileDir,
			proxyUrl: "",
			binaryPath: FAKE_AGY,
			authMethod: "gemini-api-key",
		}).env;
		assert.equal(apiKeyEnv.GEMINI_API_KEY, "secret-gemini-key");
		assert.equal(apiKeyEnv.GOOGLE_API_KEY, undefined);
		assert.equal(apiKeyEnv.SSH_CONNECTION, undefined);

		const scrubbed = redactText(
			"proxy=http://alice:supersecret@127.0.0.1:7897 refresh=1//0gAbCdEfGhIjKlMnOpQrStUvWxYz0123456 url=http://localhost/?code=ABC123&client_secret=XYZ",
		);
		assert.doesNotMatch(scrubbed, /supersecret/);
		assert.doesNotMatch(scrubbed, /0gAbCdEfGhIj/);
		assert.doesNotMatch(scrubbed, /ABC123/);
		assert.doesNotMatch(scrubbed, /XYZ/);
	});
});
