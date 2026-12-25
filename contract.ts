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

export const SelectOption = obj({
	value: str(),
	name: str(),
});
export type SelectOption = Static<typeof SelectOption>;

export const ConfigSnapshot = obj({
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
export type ConfigSnapshot = Static<typeof ConfigSnapshot>;

export const ConfigSettingsPatch = obj({
	authMethod: opt(AuthMethod),
	profileMode: opt(ProfileMode),
	proxyUrl: opt(str({ max: 1_024 })),
	binaryPath: opt(str({ max: 4_096 })),
	sandbox: opt(bool()),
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
});
export type LaunchPayload = Static<typeof LaunchPayload>;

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
 * Unified global Antigravity configuration, in-app login, AND native Pi Roam `ModelProvider`.
 * Seeded once in Pi so Antigravity models appear natively in Pi Roam's standard Model Picker.
 */
export const AntigravityConfigKind = antigravityAcpPlugin.thing("config", {
	implements: ModelProvider,
	version: 1,
	seed: { name: "Antigravity", input: {} },
	input: obj({}),
	state: {
		config: ConfigSnapshot,
		modes: arr(SelectOption),
		mode: str(),
	},
	methods: {
		updateSettings: method(ConfigSettingsPatch),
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

export type AntigravityConfigId = IdOf<typeof AntigravityConfigKind>;
export const AntigravityConfigId = str<AntigravityConfigId>();
