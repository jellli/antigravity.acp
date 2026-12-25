// Server facet for `antigravity.acp`:
// - Persists unified global settings (`GlobalSettingsDoc` v2) & runs in-app Google sign-in (`agy acp --login`)
// - Probes live `agy` capabilities (models, thinking levels, modes) and exposes them as a native Pi Roam `ModelProvider`
// - Enforces strict single-owner access (`OwnerAccess` + `ShareList`) for Google Antigravity ToS compliance

import os from "node:os";
import path from "node:path";
import {
	bool,
	type Ctx,
	callerKeyOf,
	checkValue,
	constant,
	defineFacet,
	type EpochMs,
	epochNow,
	epochOf,
	type FacetHost,
	forbidden,
	invalid,
	map,
	method,
	NO_THING,
	num,
	obj,
	opt,
	type PiRoamPrincipal,
	type Reference,
	type SessionId,
	SessionId as SessionIdSchema,
	ShareList,
	type Static,
	str,
	untilAborted,
} from "@earendil-works/pi-roam/v1";
import type { ModelId, ModelInfo, ModelsRefreshedAt } from "@earendil-works/pi-roam/v1/providers";
import { OwnerAccess, ServerRuntime, serveRequestTypes, thingServer } from "@earendil-works/pi-roam/v1/server";
import { ModelDefinitions, ModelRows, modelRows } from "@earendil-works/pi-roam/v1/server/providers";
import { ShellVariableFollowers } from "@earendil-works/pi-roam/v1/server/shell-env";
import {
	AgyCodeLoginFlow,
	clearIsolatedCredentials,
	logoutAgyBestEffort,
	prepareAgyEnv,
	probeAgyConnection,
	validateProxyUrl,
} from "./acp/auth.ts";
import { redactText } from "./acp/protocol.ts";
import { fetchAgyUsage } from "./acp/usage.ts";
import {
	ACP_LAUNCH_ENV,
	ALLOW_ALL_MODE,
	ANTIGRAVITY_ACP_API,
	ANTIGRAVITY_PROVIDER_TYPE,
	AntigravityConfigId,
	AntigravityConfigKind,
	AntigravityPermissionRequest,
	AuthMethod,
	ConfigSettingsPatch,
	type ConfigSnapshot,
	ConfigSnapshot as ConfigSnapshotSchema,
	LaunchPayload,
	ProfileMode,
	type SelectOption,
	type UsageSnapshot,
	UsageSnapshot as UsageSnapshotSchema,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { antigravityAcpPlugin } from "./plugin.ts";

const SHELL_VARIABLES: string[] = [
	"PATH",
	"AGY_BIN",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"GOOGLE_CLOUD_PROJECT",
	"GOOGLE_CLOUD_LOCATION",
	"GOOGLE_APPLICATION_CREDENTIALS",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"NO_PROXY",
	"http_proxy",
	"https_proxy",
	"all_proxy",
	"no_proxy",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
];

const StoredGlobalSettings = obj({
	authMethod: AuthMethod,
	profileMode: ProfileMode,
	proxyUrl: str(),
	binaryPath: str(),
	sandbox: bool(),
	showUsage: opt(bool()),
	defaultModel: str(),
	defaultThinking: str(),
	defaultMode: str(),
});
type StoredGlobalSettings = Static<typeof StoredGlobalSettings>;

const GlobalSettingsDoc = antigravityAcpPlugin.document("global-settings", {
	schema: StoredGlobalSettings,
	version: 2,
	initial: (): StoredGlobalSettings => ({
		authMethod: "oauth-personal",
		profileMode: "isolated",
		proxyUrl: "",
		binaryPath: "",
		sandbox: false,
		showUsage: false,
		defaultModel: "",
		defaultThinking: "",
		defaultMode: "",
	}),
	migrate: (old: Record<string, unknown>, from: number): StoredGlobalSettings => {
		if (from !== 1) {
			throw new Error(`antigravity.acp.global-settings: no migration from version ${from}`);
		}
		const authMethod = old.authMethod;
		const profileMode = old.profileMode;
		return {
			authMethod:
				authMethod === "oauth-personal" || authMethod === "gemini-api-key" || authMethod === "agent-platform"
					? authMethod
					: "oauth-personal",
			profileMode: profileMode === "isolated" || profileMode === "system" ? profileMode : "isolated",
			proxyUrl: typeof old.proxyUrl === "string" ? old.proxyUrl : "",
			binaryPath: typeof old.binaryPath === "string" ? old.binaryPath : "",
			sandbox: old.sandbox === true,
			showUsage: old.showUsage === true,
			defaultModel: typeof old.defaultModel === "string" ? old.defaultModel : "",
			defaultThinking: typeof old.defaultThinking === "string" ? old.defaultThinking : "",
			defaultMode: typeof old.defaultMode === "string" ? old.defaultMode : "",
		};
	},
});

const USAGE_CACHE_TTL_MS = 60_000;

const INITIAL_USAGE_SNAPSHOT: UsageSnapshot = {
	status: "idle",
	planName: "",
	groups: [],
	error: "",
	updatedAt: epochOf(0),
};

interface RuntimeStatusState {
	readonly status: ConfigSnapshot["status"];
	readonly statusDetail: string;
	readonly agentVersion: string;
	readonly resolvedBinary: string;
	readonly models: readonly SelectOption[];
	readonly thinkingOptions: readonly SelectOption[];
	readonly modes: readonly SelectOption[];
	readonly loginPhase: ConfigSnapshot["loginPhase"];
	readonly loginUrl: string;
	readonly loginError: string;
	readonly checkedAt: EpochMs;
}

const INITIAL_RUNTIME_STATUS: RuntimeStatusState = {
	status: "unknown",
	statusDetail: "",
	agentVersion: "",
	resolvedBinary: "",
	models: [],
	thinkingOptions: [],
	modes: [],
	loginPhase: "idle",
	loginUrl: "",
	loginError: "",
	checkedAt: epochOf(0),
};

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const DEFAULT_CONTEXT_WINDOW = 1_000_000;
const MIN_CONTEXT_WINDOW = 4_096;
const MAX_CONTEXT_WINDOW = 10_000_000;
const FREE_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const AntigravityModels = antigravityAcpPlugin.local("provider-models", {
	version: 1,
	params: {},
	members: { rows: ModelRows },
});

const AcpRuntime = antigravityAcpPlugin.local("runtime", {
	version: 2,
	params: {},
	members: {
		config: ConfigSnapshotSchema,
		usage: UsageSnapshotSchema,
		modelSizes: map(num()),
		updateSettings: method(ConfigSettingsPatch),
		checkConnection: method(),
		refreshUsage: method(obj({ force: bool() })),
		startLogin: method(),
		submitLoginCode: method(obj({ code: str() })),
		cancelLogin: method(),
		logout: method(),
		recordModelSize: method(obj({ model: str(), size: num() })),
		buildLaunch: method(obj({ thing: str() }), LaunchPayload),
		assertExclusiveOwnerSession: method(obj({ session: SessionIdSchema })),
	},
});

function refuseNotOwner(): never {
	throw forbidden("antigravity.acp: only this Pi's owner may operate Antigravity ACP", {
		message: messages.message("ownerOnly"),
	});
}

/**
 * Verifies that `sessionId` is an exclusive single-owner Pi session:
 * - Fail-closed: every ShareList row must be either a `person` or the session's own `agent` (zero groups,
 *   zero external-session agents, zero unknown party kinds).
 * - Exactly one `person` across direct and inherited roles, holding `rowHere`, `owner`, and Pi `OwnerAccess`.
 */
async function isExclusiveOwnerSession(sessionId: SessionId, ctx: Ctx<PiRoamPrincipal>): Promise<boolean> {
	let shareList: Reference<typeof ShareList> | undefined;
	let access: Reference<typeof OwnerAccess> | undefined;
	try {
		shareList = await ctx.get(ShareList, { workspace: sessionId, thing: NO_THING });
		const watch = await shareList.list.watch(ctx);
		try {
			const rows = shareList.list.value.rows;
			for (const row of rows) {
				if (row.party.kind === "person") continue;
				if (row.party.kind === "agent" && row.party.session === sessionId) continue;
				return false;
			}
			const people = rows.filter((row) => row.party.kind === "person");
			if (people.length !== 1) return false;
			const sole = people[0];
			if (!sole || !sole.rowHere || sole.party.kind !== "person") return false;
			if (!sole.owner) return false;
			access = await ctx.get(OwnerAccess, {
				callerKey: callerKeyOf({ kind: "person", person: sole.party.person }),
			});
			return access.owner.value === true;
		} finally {
			await watch.stop();
		}
	} catch {
		return false;
	} finally {
		access?.release();
		shareList?.release();
	}
}

function redactConfigForNonOwner(cfg: ConfigSnapshot): ConfigSnapshot {
	return {
		...cfg,
		proxyUrl: "",
		binaryPath: "",
		profileDir: "",
		resolvedBinary: "",
		statusDetail: "",
		loginUrl: "",
		loginError: "",
	};
}

function redactUsageForNonOwner(): UsageSnapshot {
	return INITIAL_USAGE_SNAPSHOT;
}

function resolveProfileDir(serverDataDir: string | undefined): string {
	const override = process.env.ANTIGRAVITY_ACP_PROFILE_DIR?.trim();
	if (override) return override;
	if (serverDataDir) return path.join(serverDataDir, "antigravity-acp");
	return path.join(os.homedir(), ".pi-roam-antigravity-acp");
}

function buildConfigSnapshot(
	settings: StoredGlobalSettings,
	runtimeStatus: RuntimeStatusState,
	profileDir: string,
): ConfigSnapshot {
	return {
		authMethod: settings.authMethod,
		profileMode: settings.profileMode,
		proxyUrl: settings.proxyUrl,
		binaryPath: settings.binaryPath,
		sandbox: settings.sandbox,
		showUsage: settings.showUsage === true,
		defaultModel: settings.defaultModel,
		defaultThinking: settings.defaultThinking,
		defaultMode: settings.defaultMode,
		status: runtimeStatus.status,
		statusDetail: runtimeStatus.statusDetail,
		agentVersion: runtimeStatus.agentVersion,
		resolvedBinary: runtimeStatus.resolvedBinary,
		profileDir,
		models: [...runtimeStatus.models],
		thinkingOptions: [...runtimeStatus.thinkingOptions],
		modes: [...runtimeStatus.modes],
		loginPhase: runtimeStatus.loginPhase,
		loginUrl: runtimeStatus.loginUrl,
		loginError: runtimeStatus.loginError,
		checkedAt: runtimeStatus.checkedAt,
	};
}

function serveRuntime(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(AcpRuntime, (_params, self) => {
		const shellEnv: Record<string, string | undefined> = {};
		let loginFlow: AgyCodeLoginFlow | undefined;
		let probeInFlight: Promise<void> | undefined;
		let probeAbort: AbortController | undefined;
		let usageInFlight: Promise<void> | undefined;
		let usageAbort: AbortController | undefined;

		let serverDataDir: string | undefined;
		try {
			serverDataDir = self.registry(ServerRuntime)?.value?.dataDir;
		} catch {
			serverDataDir = undefined;
		}
		const profileDir = resolveProfileDir(serverDataDir);

		const settingsDoc = self.document(GlobalSettingsDoc);
		const runtimeStatus = self.writable<RuntimeStatusState>(INITIAL_RUNTIME_STATUS);
		const usageState = self.writable<UsageSnapshot>(INITIAL_USAGE_SNAPSHOT);
		const modelSizes = self.writable<Record<string, number>>({});

		const config = self.derive([settingsDoc, runtimeStatus], ([settings, status]) =>
			buildConfigSnapshot(settings, status, profileDir),
		);

		const patchStatus = (patch: Partial<RuntimeStatusState>): void => {
			runtimeStatus.set({ ...runtimeStatus.value, ...patch });
		};

		const currentBaseEnv = (): Record<string, string | undefined> => ({
			...process.env,
			...shellEnv,
		});

		const runProbe = async (): Promise<void> => {
			if (probeInFlight) return probeInFlight;
			const controller = new AbortController();
			probeAbort = controller;
			const work = (async () => {
				patchStatus({ status: "checking", statusDetail: "" });
				const s = settingsDoc.value;
				const result = await probeAgyConnection(currentBaseEnv(), {
					profileMode: s.profileMode,
					profileDir,
					proxyUrl: s.proxyUrl,
					binaryPath: s.binaryPath,
					authMethod: s.authMethod,
					sandbox: s.sandbox,
					signal: controller.signal,
				});
				if (controller.signal.aborted) return;
				patchStatus({
					status: result.status,
					statusDetail: result.statusDetail,
					agentVersion: result.agentVersion,
					resolvedBinary: result.resolvedBinary,
					models: result.models,
					thinkingOptions: result.thinkingOptions,
					modes: result.modes,
					checkedAt: epochNow(),
				});
			})();
			probeInFlight = work.finally(() => {
				if (probeAbort === controller) probeAbort = undefined;
				probeInFlight = undefined;
			});
			return probeInFlight;
		};

		const runUsageRefresh = async (force: boolean): Promise<void> => {
			if (usageInFlight) return usageInFlight;
			const s = settingsDoc.value;
			if (s.showUsage !== true) {
				usageState.set(INITIAL_USAGE_SNAPSHOT);
				return;
			}
			if (s.authMethod !== "oauth-personal") {
				usageState.set({
					status: "unsupported",
					planName: "",
					groups: [],
					error: "",
					updatedAt: epochNow(),
				});
				return;
			}
			const current = usageState.value;
			if (
				!force &&
				current.status === "ready" &&
				current.updatedAt > 0 &&
				Date.now() - current.updatedAt < USAGE_CACHE_TTL_MS
			) {
				return;
			}
			const controller = new AbortController();
			usageAbort = controller;
			const prev = usageState.value;
			usageState.set({ ...prev, status: "loading", error: "" });
			const work = (async () => {
				const result = await fetchAgyUsage(currentBaseEnv(), {
					profileMode: s.profileMode,
					profileDir,
					proxyUrl: s.proxyUrl,
					binaryPath: s.binaryPath,
					authMethod: s.authMethod,
					signal: controller.signal,
				});
				if (controller.signal.aborted) return;
				if (result.status === "idle") {
					usageState.set(prev);
					return;
				}
				usageState.set({
					status: result.status,
					planName: result.planName,
					groups: result.groups,
					error: result.error,
					updatedAt: epochNow(),
				});
			})();
			usageInFlight = work.finally(() => {
				if (usageAbort === controller) usageAbort = undefined;
				usageInFlight = undefined;
			});
			return usageInFlight;
		};

		self.contribute(ShellVariableFollowers, [
			{
				follower: antigravityAcpPlugin.id("shell-env"),
				names: constant(SHELL_VARIABLES),
				changed: async (name, value) => {
					if (value === undefined) delete shellEnv[name];
					else shellEnv[name] = value;
				},
				notFollowed: async () => {
					// Fall back to process.env.
				},
			},
		]);

		self.onLive(async (ctx) => {
			// Non-blocking startup probe so status & models are ready immediately in Pi Roam's Model Picker.
			if (process.env.ANTIGRAVITY_ACP_SKIP_STARTUP_PROBE !== "1") {
				void runProbe().catch(() => {});
			}
			try {
				await untilAborted(ctx);
			} finally {
				probeAbort?.abort();
				probeAbort = undefined;
				usageAbort?.abort();
				usageAbort = undefined;
				loginFlow?.cancel();
				loginFlow = undefined;
			}
		});

		return {
			config,
			usage: self.derive([usageState], ([u]) => u),
			modelSizes: self.derive([modelSizes], ([m]) => m),
			recordModelSize: async ({ model, size }) => {
				if (!Number.isSafeInteger(size) || size < 1) return null;
				if (modelSizes.value[model] === size) return null;
				modelSizes.set({ ...modelSizes.value, [model]: size });
				return null;
			},
			buildLaunch: async ({ thing }) => {
				const s = settingsDoc.value;
				const prepared = prepareAgyEnv(currentBaseEnv(), {
					profileMode: s.profileMode,
					profileDir,
					proxyUrl: s.proxyUrl,
					binaryPath: s.binaryPath,
					authMethod: s.authMethod,
				});
				if (!prepared.resolvedBinary) {
					throw invalid("args", prepared.binaryError ?? "Antigravity CLI (`agy`) was not found.");
				}
				const argv = [prepared.resolvedBinary, "acp", ...prepared.extraArgs, ...(s.sandbox ? ["--sandbox"] : [])];
				return {
					thing,
					argv,
					env: JSON.stringify(prepared.env),
					authMethod: s.authMethod,
					mode: s.defaultMode || "default",
				};
			},
			updateSettings: async (patch, ctx) => {
				let normalizedProxy: string | undefined;
				if (patch.proxyUrl !== undefined) {
					try {
						normalizedProxy = validateProxyUrl(patch.proxyUrl);
					} catch (error) {
						throw invalid("args", error instanceof Error ? error.message : String(error));
					}
				}
				await self.tx(async (tx) => {
					const draft = await tx.draft(settingsDoc);
					if (patch.authMethod !== undefined) draft.authMethod = patch.authMethod;
					if (patch.profileMode !== undefined) draft.profileMode = patch.profileMode;
					if (normalizedProxy !== undefined) draft.proxyUrl = normalizedProxy;
					if (patch.binaryPath !== undefined) draft.binaryPath = patch.binaryPath.trim();
					if (patch.sandbox !== undefined) draft.sandbox = patch.sandbox;
					if (patch.showUsage !== undefined) draft.showUsage = patch.showUsage;
					if (patch.defaultModel !== undefined) draft.defaultModel = patch.defaultModel;
					if (patch.defaultThinking !== undefined) draft.defaultThinking = patch.defaultThinking;
					if (patch.defaultMode !== undefined) draft.defaultMode = patch.defaultMode;
					return null;
				}, ctx);
				if (patch.showUsage === false) {
					usageAbort?.abort();
					usageAbort = undefined;
					usageState.set(INITIAL_USAGE_SNAPSHOT);
				} else if (patch.authMethod !== undefined && patch.authMethod !== "oauth-personal") {
					usageAbort?.abort();
					usageAbort = undefined;
					if (settingsDoc.value.showUsage === true) {
						usageState.set({
							status: "unsupported",
							planName: "",
							groups: [],
							error: "",
							updatedAt: epochNow(),
						});
					}
				}
				return null;
			},
			checkConnection: async () => {
				await runProbe();
				return null;
			},
			refreshUsage: async ({ force }) => {
				await runUsageRefresh(force);
				return null;
			},
			startLogin: async () => {
				loginFlow?.cancel();
				loginFlow = undefined;
				patchStatus({ loginPhase: "starting", loginUrl: "", loginError: "" });
				const flow = new AgyCodeLoginFlow();
				loginFlow = flow;
				const s = settingsDoc.value;
				try {
					const { url, resolvedBinary } = await flow.start(currentBaseEnv(), {
						profileMode: s.profileMode,
						profileDir,
						proxyUrl: s.proxyUrl,
						binaryPath: s.binaryPath,
						authMethod: s.authMethod,
					});
					patchStatus({
						loginPhase: "waiting_code",
						loginUrl: url,
						loginError: "",
						resolvedBinary,
					});
				} catch (error) {
					flow.cancel();
					if (loginFlow === flow) loginFlow = undefined;
					const msg = redactText(error instanceof Error ? error.message : String(error));
					patchStatus({
						loginPhase: "error",
						loginUrl: "",
						loginError: msg,
					});
					throw invalid("args", msg);
				}
				return null;
			},
			submitLoginCode: async ({ code }) => {
				const flow = loginFlow;
				if (!flow) {
					const msg = "No active Google sign-in flow. Click Sign in first.";
					patchStatus({ loginPhase: "error", loginError: msg });
					throw invalid("args", msg);
				}
				patchStatus({ loginPhase: "verifying", loginError: "" });
				try {
					await flow.submitCode(code);
					if (loginFlow === flow) loginFlow = undefined;
					patchStatus({ loginPhase: "idle", loginUrl: "", loginError: "" });
					await runProbe();
				} catch (error) {
					flow.cancel();
					if (loginFlow === flow) loginFlow = undefined;
					const msg = redactText(error instanceof Error ? error.message : String(error));
					patchStatus({ loginPhase: "error", loginUrl: "", loginError: msg });
					throw invalid("args", msg);
				}
				return null;
			},
			cancelLogin: async () => {
				loginFlow?.cancel();
				loginFlow = undefined;
				patchStatus({ loginPhase: "idle", loginUrl: "", loginError: "" });
				return null;
			},
			logout: async () => {
				const s = settingsDoc.value;
				if (s.profileMode === "system") {
					throw invalid(
						"args",
						"System profile mode uses ~/.gemini. Run `agy logout` in your terminal to sign out.",
					);
				}
				loginFlow?.cancel();
				loginFlow = undefined;
				await logoutAgyBestEffort(currentBaseEnv(), {
					profileMode: s.profileMode,
					profileDir,
					proxyUrl: s.proxyUrl,
					binaryPath: s.binaryPath,
					authMethod: s.authMethod,
					sandbox: s.sandbox,
				});
				clearIsolatedCredentials(profileDir);
				usageAbort?.abort();
				usageAbort = undefined;
				usageState.set(INITIAL_USAGE_SNAPSHOT);
				patchStatus({
					status: "auth_required",
					statusDetail: "",
					models: [],
					thinkingOptions: [],
					modes: [],
					loginPhase: "idle",
					loginUrl: "",
					loginError: "",
					checkedAt: epochNow(),
				});
				return null;
			},
			assertExclusiveOwnerSession: async ({ session }, ctx) => {
				const ok = await isExclusiveOwnerSession(session, ctx);
				if (!ok) refuseNotOwner();
				return null;
			},
		};
	});
}

function modelInfosOf(cfg: ConfigSnapshot, sizes: Readonly<Record<string, number>>): ModelInfo[] {
	const reasoning = cfg.thinkingOptions.length > 0;
	return cfg.models.map((m) => ({
		model: m.value as ModelId,
		name: m.name,
		reasoning,
		contextWindow: sizes[m.value] ?? DEFAULT_CONTEXT_WINDOW,
		cost: FREE_COST,
	}));
}

function buildThinkingLevelMap(options: readonly SelectOption[]): Record<string, string | null> {
	const values = new Map(options.map((o) => [o.value.toLowerCase(), o.value]));
	const out: Record<string, string | null> = {};
	for (const level of THINKING_LEVELS) {
		out[level] = values.get(level) ?? null;
	}
	return out;
}

function serveProviderModels(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(AntigravityModels, (_params, self) => {
		const runtime = self.get(AcpRuntime, {});
		return {
			rows: modelRows(
				self,
				self.derive([runtime.config, runtime.modelSizes], ([cfg, sizes]) => modelInfosOf(cfg, sizes)),
			),
		};
	});
}

export default defineFacet((host, facet) => {
	serveRuntime(host);
	serveProviderModels(host);
	serveRequestTypes(facet, [AntigravityPermissionRequest]);

	thingServer(host, AntigravityConfigKind, {
		// Version 1 holders (providers' model rows, existing pages/workers during a hot reload) keep binding.
		accepts: {
			1: {
				state: {
					config: (current) => {
						const { showUsage: _showUsage, ...rest } = current;
						return rest;
					},
				},
				methods: {
					updateSettings: {
						args: (old) => old,
					},
				},
			},
		},
		implement: ({ thing, caller, self }) => {
			const runtime = self.get(AcpRuntime, {});
			const ownerAccess =
				caller.kind === "person" ? self.get(OwnerAccess, { callerKey: callerKeyOf(caller) }) : undefined;

			const checkOwner = async (ctx: Ctx<PiRoamPrincipal>): Promise<void> => {
				if (caller.kind === "server") return;
				if (caller.kind === "person") {
					if (ownerAccess?.owner.value !== true) refuseNotOwner();
					return;
				}
				if (caller.kind === "agent") {
					await runtime.assertExclusiveOwnerSession({ session: caller.session }, ctx);
					return;
				}
				refuseNotOwner();
			};

			const visibleConfig =
				caller.kind === "server"
					? runtime.config
					: caller.kind === "person" && ownerAccess
						? self.derive([runtime.config, ownerAccess.owner], ([cfg, isOwner]) =>
								isOwner === true ? cfg : redactConfigForNonOwner(cfg),
							)
						: self.derive([runtime.config], ([cfg]) => redactConfigForNonOwner(cfg));

			const visibleUsage =
				caller.kind === "server"
					? runtime.usage
					: caller.kind === "person" && ownerAccess
						? self.derive([runtime.usage, ownerAccess.owner], ([usage, isOwner]) =>
								isOwner === true ? usage : redactUsageForNonOwner(),
							)
						: self.derive([runtime.usage], () => redactUsageForNonOwner());

			return {
				config: () => visibleConfig,
				usage: () => visibleUsage,
				modes: self.derive([runtime.config], ([cfg]) => {
					const base = cfg.modes.length > 0 ? cfg.modes : [{ value: "default", name: "Default" }];
					const deduped = base.filter((m) => m.value !== ALLOW_ALL_MODE);
					return [...deduped, { value: ALLOW_ALL_MODE, name: "Allow everything (YOLO)" }];
				}),
				mode: self.derive([runtime.config], ([cfg]) => cfg.defaultMode || "default"),
				info: self.derive([runtime.config], ([cfg]) => ({
					providerType: ANTIGRAVITY_PROVIDER_TYPE,
					providerName: "Antigravity",
					method: "oauth" as const,
					status: cfg.status === "ready" ? ("signedIn" as const) : ("signInAgain" as const),
					catalog: { kind: "listed" as const },
				})),
				models: self.list("models", self.get(AntigravityModels, {}).rows).value,
				modelsRefreshedAt: self.derive(
					[runtime.config],
					([cfg]): ModelsRefreshedAt =>
						cfg.checkedAt > 0 ? { kind: "refreshed", at: cfg.checkedAt } : { kind: "never" },
				),
				promptCache: constant({ retention: "short" as const, warm: false }),
				authorize: async (_args, ctx) => {
					await checkOwner(ctx);
					const launch = await runtime.buildLaunch({ thing }, ctx);
					return {
						auth: { apiKey: "none" },
						env: { [ACP_LAUNCH_ENV]: JSON.stringify(launch) },
					};
				},
				signInAgain: async () => {
					throw invalid(
						"args",
						"Open Pi Settings → Antigravity to sign in with Google (in-app login with proxy support).",
					);
				},
				refreshModels: async (_args, ctx) => {
					await checkOwner(ctx);
					await runtime.checkConnection(ctx);
					return null;
				},
				setPromptCache: async () => {
					throw invalid("args", "Antigravity manages its own server-side prompt cache.");
				},
				setMode: async ({ mode }, ctx) => {
					await checkOwner(ctx);
					await runtime.updateSettings({ defaultMode: mode }, ctx);
					return null;
				},
				learned: async ({ model, size }, ctx) => {
					await checkOwner(ctx);
					if (!Number.isSafeInteger(size) || size < MIN_CONTEXT_WINDOW || size > MAX_CONTEXT_WINDOW) {
						throw invalid(
							"args",
							`Context window size must be an integer between ${MIN_CONTEXT_WINDOW} and ${MAX_CONTEXT_WINDOW}.`,
						);
					}
					await runtime.recordModelSize({ model, size }, ctx);
					return null;
				},
				updateSettings: async (patch, ctx) => {
					await checkOwner(ctx);
					await runtime.updateSettings(patch, ctx);
					return null;
				},
				checkConnection: async (ctx) => {
					await checkOwner(ctx);
					await runtime.checkConnection(ctx);
					return null;
				},
				refreshUsage: async ({ force }, ctx) => {
					await checkOwner(ctx);
					await runtime.refreshUsage({ force }, ctx);
					return null;
				},
				startLogin: async (ctx) => {
					await checkOwner(ctx);
					await runtime.startLogin(ctx);
					return null;
				},
				submitLoginCode: async ({ code }, ctx) => {
					await checkOwner(ctx);
					await runtime.submitLoginCode({ code }, ctx);
					return null;
				},
				cancelLogin: async (ctx) => {
					await checkOwner(ctx);
					await runtime.cancelLogin(ctx);
					return null;
				},
				logout: async (ctx) => {
					await checkOwner(ctx);
					await runtime.logout(ctx);
					return null;
				},
			};
		},
	});

	facet.contribute(ModelDefinitions, [
		{
			kind: AntigravityConfigKind.name,
			definition: async (provider, model, ctx) => {
				if (checkValue(AntigravityConfigId, provider) !== undefined) return undefined;
				const runtime = await ctx.get(AcpRuntime, {});
				const cfg = runtime.config.value;
				const sizes = runtime.modelSizes.value;
				const info = modelInfosOf(cfg, sizes).find((one) => one.model === model);
				if (!info) return undefined;
				const { model: id, ...rest } = info;
				return {
					...rest,
					id,
					api: ANTIGRAVITY_ACP_API,
					provider: ANTIGRAVITY_PROVIDER_TYPE,
					baseUrl: "http://localhost",
					input: ["text", "image"],
					maxTokens: 64_000,
					thinkingLevelMap: buildThinkingLevelMap(cfg.thinkingOptions),
				};
			},
		},
	]);
});
