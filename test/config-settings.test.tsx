// Page tests for `antigravity.acp` Settings UI: verifies in-app Google sign-in flow and status transitions.

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { constant, BACKGROUND_CONTEXT as context, epochOf, Pi, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { ModelRows } from "@earendil-works/pi-roam/v1/server/providers";
import {
	type PageStandIns,
	pageStandIns,
	standIn,
	standInRows,
	standInValue,
} from "@earendil-works/pi-roam/v1/testing/page";
import { useThing } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { AntigravityGlobalSettings, CONFIG_READ } from "../config-settings.tsx";
import {
	ANTIGRAVITY_PROVIDER_TYPE,
	type AntigravityConfigId,
	AntigravityConfigKind,
	type ConfigSnapshot,
	type UsageSnapshot,
} from "../contract.ts";
import { antigravityAcpPlugin } from "../plugin.ts";
import acpWeb from "../web.tsx";

const PI_ID = "pi" as WorkspaceId;
const CFG_ID = "cfg-1" as AntigravityConfigId;

function sampleConfig(overrides: Partial<ConfigSnapshot> = {}): ConfigSnapshot {
	return {
		authMethod: "oauth-personal",
		profileMode: "isolated",
		proxyUrl: "",
		binaryPath: "",
		sandbox: false,
		showUsage: false,
		defaultModel: "",
		defaultThinking: "",
		defaultMode: "default",
		status: "auth_required",
		statusDetail: "",
		agentVersion: "1.6.3",
		resolvedBinary: "/usr/local/bin/agy",
		profileDir: "/tmp/pi-roam-agy",
		models: [],
		thinkingOptions: [],
		modes: [{ value: "default", name: "Default" }],
		loginPhase: "idle",
		loginUrl: "",
		loginError: "",
		checkedAt: epochOf(1_700_000_000_000),
		...overrides,
	};
}

function sampleUsage(overrides: Partial<UsageSnapshot> = {}): UsageSnapshot {
	return {
		status: "idle",
		planName: "",
		groups: [],
		error: "",
		updatedAt: epochOf(0),
		...overrides,
	};
}

function SettingsHarness() {
	const hold = useThing(AntigravityConfigKind, PI_ID, CFG_ID, CONFIG_READ);
	if (hold.kind !== "ready") return null;
	return (
		<AntigravityGlobalSettings
			held={hold.held}
			kept={null}
			readOnly={false}
			route={{ kind: "thing", workspace: PI_ID, thing: CFG_ID } as never}
			thing={CFG_ID}
			workspace={PI_ID}
		/>
	);
}

describe("antigravity.acp settings page", () => {
	let standIns: PageStandIns | undefined;

	afterEach(async () => {
		await standIns?.close(context);
		standIns = undefined;
	});

	it("starts Google sign-in and submits authorization code from the Settings page", async () => {
		const configValue = standInValue(sampleConfig());
		const usageValue = standInValue(sampleUsage());
		const modelsList = standInRows("antigravity-models", ModelRows, []);
		let started = 0;
		let submittedCode = "";

		const configThing = standIn(AntigravityConfigKind, ({ self }) => ({
			config: () => configValue.watch(self),
			usage: () => usageValue.watch(self),
			devices: () => constant([]),
			modes: constant([
				{ value: "default", name: "Default" },
				{ value: "allow-all", name: "Allow everything (YOLO)" },
			]),
			mode: constant("default"),
			info: constant({
				providerType: ANTIGRAVITY_PROVIDER_TYPE,
				providerName: "Antigravity",
				method: "oauth" as const,
				status: "signInAgain" as const,
				catalog: { kind: "listed" as const },
			}),
			models: modelsList.list(self, "models").value,
			modelsRefreshedAt: constant({ kind: "never" as const }),
			promptCache: constant({ retention: "short" as const, warm: false }),
			startLogin: async () => {
				started += 1;
				configValue.set(
					sampleConfig({
						loginPhase: "waiting_code",
						loginUrl: "https://accounts.google.com/o/oauth2/v2/auth?client_id=test",
					}),
				);
				return null;
			},
			submitLoginCode: async ({ code }) => {
				submittedCode = code;
				configValue.set(
					sampleConfig({
						status: "ready",
						loginPhase: "idle",
						loginUrl: "",
						models: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
					}),
				);
				return null;
			},
			checkConnection: async () => null,
			refreshUsage: async () => null,
			updateSettings: async () => null,
			cancelLogin: async () => null,
			logout: async () => null,
			updateDeviceSettings: async () => null,
			checkDeviceConnection: async () => null,
			refreshDeviceUsage: async () => null,
			startDeviceLogin: async () => null,
			submitDeviceLoginCode: async () => null,
			cancelDeviceLogin: async () => null,
			logoutDevice: async () => null,
			setMode: async () => null,
			learned: async () => null,
			authorize: async () => ({ auth: { apiKey: "none" } }),
			signInAgain: async () => null,
			refreshModels: async () => null,
			setPromptCache: async () => ({ retention: "short" as const, warm: false }),
		}));

		standIns = await pageStandIns(
			{
				facets: [{ name: antigravityAcpPlugin.name, facet: acpWeb }],
				kinds: [AntigravityConfigKind],
				tree: {
					workspace: PI_ID,
					name: "Pi",
					kind: Pi.name,
					things: [
						{
							thing: CFG_ID,
							kind: AntigravityConfigKind.name,
							name: "Antigravity",
							ticks: ["configure"],
						},
					],
				},
				serve: [modelsList, configThing],
			},
			context,
		);

		standIns.render(<SettingsHarness />);

		// Click Sign in with Google
		const signInBtn = await waitFor(() => {
			const el = document.querySelector<HTMLButtonElement>("[data-antigravity-start-login]");
			if (!el) throw new Error("sign-in button not found");
			return el;
		});
		await standIns.user.click(signInBtn);
		assert.equal(started, 1);

		// Paste authorization code and submit
		const codeInput = await waitFor(() => {
			const el = document.querySelector<HTMLInputElement>("[data-antigravity-login-code]");
			if (!el) throw new Error("code input not found");
			return el;
		});
		await standIns.user.type(codeInput, "AUTH_CODE_42");
		const submitBtn = document.querySelector<HTMLButtonElement>("[data-antigravity-submit-login]");
		assert.ok(submitBtn);
		await standIns.user.click(submitBtn);

		assert.equal(submittedCode, "AUTH_CODE_42");
		await waitFor(() => {
			const ready = document.querySelector('[data-antigravity-config-status="ready"]');
			if (!ready) throw new Error("not ready yet");
			return ready;
		});
	});

	it("renders Settings cleanly without a Settings quota card when showUsage is enabled", async () => {
		const configValue = standInValue(sampleConfig({ status: "ready", showUsage: true }));
		const usageValue = standInValue(
			sampleUsage({
				status: "ready",
				planName: "Google AI Pro",
				updatedAt: epochOf(1_700_000_000_000),
				groups: [
					{
						id: "gemini",
						label: "Gemini",
						buckets: [{ id: "5h", label: "5-hour window", window: "5h", remainingFraction: 0.72, resetTime: "" }],
					},
				],
			}),
		);
		const modelsList = standInRows("antigravity-models", ModelRows, []);

		const configThing = standIn(AntigravityConfigKind, ({ self }) => ({
			config: () => configValue.watch(self),
			usage: () => usageValue.watch(self),
			devices: () => constant([]),
			modes: constant([{ value: "default", name: "Default" }]),
			mode: constant("default"),
			info: constant({
				providerType: ANTIGRAVITY_PROVIDER_TYPE,
				providerName: "Antigravity",
				method: "oauth" as const,
				status: "signedIn" as const,
				catalog: { kind: "listed" as const },
			}),
			models: modelsList.list(self, "models").value,
			modelsRefreshedAt: constant({ kind: "never" as const }),
			promptCache: constant({ retention: "short" as const, warm: false }),
			startLogin: async () => null,
			submitLoginCode: async () => null,
			checkConnection: async () => null,
			refreshUsage: async () => null,
			updateSettings: async () => null,
			cancelLogin: async () => null,
			logout: async () => null,
			updateDeviceSettings: async () => null,
			checkDeviceConnection: async () => null,
			refreshDeviceUsage: async () => null,
			startDeviceLogin: async () => null,
			submitDeviceLoginCode: async () => null,
			cancelDeviceLogin: async () => null,
			logoutDevice: async () => null,
			setMode: async () => null,
			learned: async () => null,
			authorize: async () => ({ auth: { apiKey: "none" } }),
			signInAgain: async () => null,
			refreshModels: async () => null,
			setPromptCache: async () => ({ retention: "short" as const, warm: false }),
		}));

		standIns = await pageStandIns(
			{
				facets: [{ name: antigravityAcpPlugin.name, facet: acpWeb }],
				kinds: [AntigravityConfigKind],
				tree: {
					workspace: PI_ID,
					name: "Pi",
					kind: Pi.name,
					things: [
						{
							thing: CFG_ID,
							kind: AntigravityConfigKind.name,
							name: "Antigravity",
							ticks: ["configure"],
						},
					],
				},
				serve: [modelsList, configThing],
			},
			context,
		);

		standIns.render(<SettingsHarness />);

		await waitFor(() => {
			const ready = document.querySelector('[data-antigravity-config-status="ready"]');
			if (!ready) throw new Error("settings page not ready");
			return ready;
		});
		assert.equal(document.querySelector("[data-antigravity-usage-section]"), null);
	});
});
