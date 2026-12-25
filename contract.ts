// Contracts for `antigravity.acp`:
// - `AntigravityConfigKind`: seeded singleton `ModelProvider` + unified global settings & in-app Google login
// - `AntigravityPermissionRequest`: native Pi Roam request raised in chat & Inbox when `agy acp` asks for approval

import {
	admin,
	arr,
	bool,
	EpochMs,
	type IdOf,
	method,
	nul,
	num,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { ModelProvider, type ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";
import { messages } from "./messages.ts";
import { antigravityAcpPlugin } from "./plugin.ts";

export const AuthMethod = oneOf("oauth-personal", "gemini-api-key", "agent-platform");
export type AuthMethod = Static<typeof AuthMethod>;

export const ProfileMode = oneOf("isolated", "system");
export type ProfileMode = Static<typeof ProfileMode>;

export const ConfigStatus = oneOf("unknown", "checking", "ready", "auth_required", "missing", "error");
export type ConfigStatus = Static<typeof ConfigStatus>;

export const LoginPhase = oneOf("idle", "starting", "waiting_code", "verifying", "error");
export type LoginPhase = Static<typeof LoginPhase>;

export const UsageStatus = oneOf("idle", "loading", "ready", "unsupported", "error");
export type UsageStatus = Static<typeof UsageStatus>;

export const UsageBucket = obj({
	id: str(),
	label: str(),
	window: str(),
	remainingFraction: num(),
	resetTime: str(),
});
export type UsageBucket = Static<typeof UsageBucket>;

export const UsageGroup = obj({
	id: str(),
	label: str(),
	buckets: arr(UsageBucket),
});
export type UsageGroup = Static<typeof UsageGroup>;

export const UsageSnapshot = obj({
	status: UsageStatus,
	planName: str(),
	groups: arr(UsageGroup),
	error: str(),
	updatedAt: EpochMs,
});
export type UsageSnapshot = Static<typeof UsageSnapshot>;

export const SelectOption = obj({
	value: str(),
	name: str(),
});
export type SelectOption = Static<typeof SelectOption>;

/** Version 1 config snapshot (kept so older holders of `antigravity.acp.config` v1 keep binding). */
const ConfigSnapshotV1 = obj({
	authMethod: AuthMethod,
	profileMode: ProfileMode,
	proxyUrl: str(),
	binaryPath: str(),
	sandbox: bool(),
	defaultModel: str(),
	defaultThinking: str(),
	defaultMode: str(),
	status: ConfigStatus,
	statusDetail: str(),
	agentVersion: str(),
	resolvedBinary: str(),
	profileDir: str(),
	models: arr(SelectOption),
	thinkingOptions: arr(SelectOption),
	modes: arr(SelectOption),
	loginPhase: LoginPhase,
	loginUrl: str(),
	loginError: str(),
	checkedAt: EpochMs,
});

export const ConfigSnapshot = obj({
	authMethod: AuthMethod,
	profileMode: ProfileMode,
	proxyUrl: str(),
	binaryPath: str(),
	sandbox: bool(),
	showUsage: bool(),
	defaultModel: str(),
	defaultThinking: str(),
	defaultMode: str(),
	status: ConfigStatus,
	statusDetail: str(),
	agentVersion: str(),
	resolvedBinary: str(),
	profileDir: str(),
	models: arr(SelectOption),
	thinkingOptions: arr(SelectOption),
	modes: arr(SelectOption),
	loginPhase: LoginPhase,
	loginUrl: str(),
	loginError: str(),
	checkedAt: EpochMs,
});
export type ConfigSnapshot = Static<typeof ConfigSnapshot>;

export const DeviceSnapshot = obj({
	machine: str(),
	authMethod: AuthMethod,
	profileMode: ProfileMode,
	proxyUrl: str(),
	binaryPath: str(),
	sandbox: bool(),
	status: ConfigStatus,
	statusDetail: str(),
	agentVersion: str(),
	resolvedBinary: str(),
	profileDir: str(),
	models: arr(SelectOption),
	thinkingOptions: arr(SelectOption),
	modes: arr(SelectOption),
	loginPhase: LoginPhase,
	loginUrl: str(),
	loginError: str(),
	checkedAt: EpochMs,
	usage: UsageSnapshot,
});
export type DeviceSnapshot = Static<typeof DeviceSnapshot>;

/** Version 1 settings patch (kept so older holders of `antigravity.acp.config` v1 keep binding). */
const ConfigSettingsPatchV1 = obj({
	authMethod: opt(AuthMethod),
	profileMode: opt(ProfileMode),
	proxyUrl: opt(str({ max: 1_024 })),
	binaryPath: opt(str({ max: 4_096 })),
	sandbox: opt(bool()),
	defaultModel: opt(str({ max: 256 })),
	defaultThinking: opt(str({ max: 64 })),
	defaultMode: opt(str({ max: 64 })),
});

export const ConfigSettingsPatch = obj({
	authMethod: opt(AuthMethod),
	profileMode: opt(ProfileMode),
	proxyUrl: opt(str({ max: 1_024 })),
	binaryPath: opt(str({ max: 4_096 })),
	sandbox: opt(bool()),
	showUsage: opt(bool()),
	defaultModel: opt(str({ max: 256 })),
	defaultThinking: opt(str({ max: 64 })),
	defaultMode: opt(str({ max: 64 })),
});
export type ConfigSettingsPatch = Static<typeof ConfigSettingsPatch>;

// --- Native Pi Roam Chat ACP Bridge constants & schemas ---

export const ANTIGRAVITY_ACP_API = "antigravity-acp";
export const ANTIGRAVITY_PROVIDER_TYPE = "acp-antigravity" as ProviderTypeId;
export const ALLOW_ALL_MODE = "allow-all";
export const ACP_LAUNCH_ENV = "ANTIGRAVITY_ACP_LAUNCH";

export const LaunchPayload = obj({
	thing: str(),
	argv: arr(str()),
	env: str(),
	authMethod: AuthMethod,
	mode: str(),
	/** JSON-encoded map of `MachineId` -> `DeviceLaunchEntry` for multi-device launches. */
	devices: opt(str()),
});
export type LaunchPayload = Static<typeof LaunchPayload>;

export interface DeviceLaunchEntry {
	readonly argv: readonly string[];
	readonly env: Readonly<Record<string, string>>;
	readonly authMethod: AuthMethod;
	readonly mode: string;
	readonly isLocal: boolean;
}

export const StepToolKind = oneOf("read", "edit", "run", "search", "other");
export type StepToolKind = Static<typeof StepToolKind>;

export const STEP_TOOL_NAME = "antigravity_acp_step";
export const StepArgs = obj({
	step: str(),
	title: str(),
	kind: StepToolKind,
});
export type StepArgs = Static<typeof StepArgs>;

export const StepDetails = obj({
	output: str(),
});
export type StepDetails = Static<typeof StepDetails>;

/** Native Pi Roam request raised in chat & Inbox when `agy acp` requests permission approval. */
export const AntigravityPermissionRequest = antigravityAcpPlugin.request("permission", {
	version: 1,
	input: obj({
		title: str({ max: 2_000 }),
		detail: str({ max: 20_000 }),
		answers: arr(obj({ id: str(), name: str(), allows: bool(), warning: opt(str()) })),
	}),
	answer: obj({ choice: str({ max: 256 }) }),
	answeredBy: { atLeast: admin },
	raisedBy: "agents",
	workerRaise: true,
	notice: false,
	title: messages.message("permRequestTitle"),
	describe: ({ title }) => title,
});

/**
 * Version 1 of the unified global Antigravity configuration kind (kept as the history base so existing
 * holders built against v1 keep binding after version 2 adds usage display).
 */
export const AntigravityConfigKindV1 = antigravityAcpPlugin.thing("config", {
	implements: ModelProvider,
	version: 1,
	seed: { name: "Antigravity", input: {} },
	input: obj({}),
	state: {
		config: ConfigSnapshotV1,
		modes: arr(SelectOption),
		mode: str(),
	},
	methods: {
		updateSettings: method(ConfigSettingsPatchV1),
		checkConnection: method(),
		startLogin: method(),
		submitLoginCode: method(obj({ code: str({ min: 1, max: 4_096 }) })),
		cancelLogin: method(),
		logout: method(),
		setMode: method(obj({ mode: str({ max: 128 }) })),
		learned: method(obj({ model: str({ max: 500 }), size: num() })),
	},
	ticks: {
		configure: {
			label: messages.message("tickManage"),
			for: "people",
			gives: [
				"config",
				"updateSettings",
				"checkConnection",
				"startLogin",
				"submitLoginCode",
				"cancelLogin",
				"logout",
				"setMode",
			],
			atLeast: admin,
		},
		report: {
			label: messages.message("tickReport"),
			for: "agents",
			gives: ["learned"],
			atLeast: viewer,
		},
	},
});

/**
 * Unified global Antigravity configuration, in-app login, AND native Pi Roam `ModelProvider`.
 * Seeded once in Pi so Antigravity models appear natively in Pi Roam's standard Model Picker.
 * Version 2 adds `showUsage` on the config snapshot, the `usage` state and `refreshUsage`.
 */
const AntigravityConfigKindV2 = AntigravityConfigKindV1.evolve((e) =>
	e
		.state("config", ConfigSnapshot)
		.addState("usage", UsageSnapshot)
		.args("updateSettings", ConfigSettingsPatch)
		.addMethod("refreshUsage", obj({ force: bool() }), nul())
		.changeTick("configure", {
			gives: [
				"config",
				"usage",
				"updateSettings",
				"checkConnection",
				"refreshUsage",
				"startLogin",
				"submitLoginCode",
				"cancelLogin",
				"logout",
				"setMode",
			],
		}),
);

/**
 * Version 3 adds per-device configuration, login, probing, and usage state (`devices` and `*Device*` methods)
 * so each Pi Roam machine can sign in to its own independent Antigravity CLI installation and profile.
 */
export const AntigravityConfigKind = AntigravityConfigKindV2.evolve((e) =>
	e
		.addState("devices", arr(DeviceSnapshot))
		.addMethod("updateDeviceSettings", obj({ machine: str({ min: 1, max: 256 }), patch: ConfigSettingsPatch }), nul())
		.addMethod("checkDeviceConnection", obj({ machine: str({ min: 1, max: 256 }) }), nul())
		.addMethod("refreshDeviceUsage", obj({ machine: str({ min: 1, max: 256 }), force: bool() }), nul())
		.addMethod("startDeviceLogin", obj({ machine: str({ min: 1, max: 256 }) }), nul())
		.addMethod(
			"submitDeviceLoginCode",
			obj({ machine: str({ min: 1, max: 256 }), code: str({ min: 1, max: 4_096 }) }),
			nul(),
		)
		.addMethod("cancelDeviceLogin", obj({ machine: str({ min: 1, max: 256 }) }), nul())
		.addMethod("logoutDevice", obj({ machine: str({ min: 1, max: 256 }) }), nul())
		.changeTick("configure", {
			gives: [
				"config",
				"usage",
				"devices",
				"updateSettings",
				"checkConnection",
				"refreshUsage",
				"startLogin",
				"submitLoginCode",
				"cancelLogin",
				"logout",
				"updateDeviceSettings",
				"checkDeviceConnection",
				"refreshDeviceUsage",
				"startDeviceLogin",
				"submitDeviceLoginCode",
				"cancelDeviceLogin",
				"logoutDevice",
				"setMode",
			],
		}),
);

export type AntigravityConfigId = IdOf<typeof AntigravityConfigKind>;
export const AntigravityConfigId = str<AntigravityConfigId>();
