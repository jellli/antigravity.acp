// Worker facet for `antigravity.acp`:
// Native Pi Roam Chat Provider (`ModelProviderCode` + `thingHarness` + `antigravity_acp_step` display tool).
// Lets Antigravity models run directly inside Pi Roam's native Session UI over persistent `agy acp` processes.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	BACKGROUND_CONTEXT,
	checkValue,
	contribute,
	defineFacet,
	type FacetHost,
	type FacetSelf,
	obj,
	type PiRoamPrincipal,
	type Provider,
	type RequestId,
	str,
	untilAborted,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	GenerationTask,
	hook,
	type Message,
	RequestSettled,
	raiseAsAgents,
	WorkerBusy,
} from "@earendil-works/pi-roam/v1/worker";
import { MachineProcesses, type MachineProcessStarter } from "@earendil-works/pi-roam/v1/worker/environments";
import {
	againWhen,
	defineTool,
	type OpenHarness,
	SessionHarness,
	SessionSettings,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import {
	ACP_LAUNCH_ENV,
	AntigravityConfigKind,
	AntigravityPermissionRequest,
	type DeviceLaunchEntry,
	LaunchPayload,
	STEP_TOOL_NAME,
	StepArgs,
} from "./contract.ts";
import { BridgeChat, type BridgePipe, type BridgeStep } from "./provider/bridge-chat.ts";
import { streamAcpResponse } from "./provider/stream-response.ts";

const CONV_MARKER = "\u0001antigravity.acp.conv:";
const IDLE_EVICT_MS = 10 * 60_000;
const STEP_OUTPUT_MAX = 40_000;

interface Desk {
	harness: () => OpenHarness | undefined;
	starter: () => MachineProcessStarter | undefined;
}

interface KeptChat {
	readonly chat: BridgeChat;
	readonly folder: string;
	idle: ReturnType<typeof setTimeout> | undefined;
}

export default defineFacet((host, self) => {
	serveNativeAcpProvider(host, self);
});

function serveNativeAcpProvider(host: FacetHost<PiRoamPrincipal>, self: FacetSelf): void {
	const desk: Desk = { harness: () => undefined, starter: () => undefined };
	const chats = new Map<string, KeptChat>();
	const steps = new Map<string, BridgeStep>();
	const learnedCallback = new Map<string, (model: string, size: number) => void>();
	const providerStatus = new Map<string, () => string>();
	const providers = new Set<string>();
	const reportedSizes = new Set<string>();

	contribute(host, "antigravity.acp.native-desk", (part) => {
		const harness = part.registry(SessionHarness);
		const starter = part.registry(MachineProcesses);
		const settings = part.registry(SessionSettings);
		const busy = part.writable(0);

		part.contribute(WorkerBusy, busy);
		part.onLive(async (ctx) => {
			desk.harness = () => harness.value;
			desk.starter = () => starter.value;
			const timer = setInterval(() => {
				for (const [providerId, readStatus] of providerStatus) {
					if (readStatus() !== "signedIn") {
						evictChatsForProvider(chats, steps, providerId);
					}
				}
				const working = [...chats.values()].some(({ chat }) => chat.working) ? 1 : 0;
				if (busy.value !== working) busy.set(working);
			}, 1_000);
			try {
				await untilAborted(ctx);
			} finally {
				clearInterval(timer);
				for (const { chat, idle } of chats.values()) {
					if (idle) clearTimeout(idle);
					chat.close();
				}
				chats.clear();
				steps.clear();
			}
		});

		thingHarness(part, AntigravityConfigKind, (things) => {
			providers.clear();
			learnedCallback.clear();
			providerStatus.clear();
			const activeProviderIds = new Set<string>();
			for (const { thing, ref } of things) {
				providers.add(thing);
				activeProviderIds.add(thing);
				providerStatus.set(thing, () => ref.info.value.status);
				learnedCallback.set(thing, (model, size) => {
					const key = `${thing}/${model}/${size}`;
					if (reportedSizes.has(key)) return;
					reportedSizes.add(key);
					ref.learned?.({ model, size }, BACKGROUND_CONTEXT).catch(() => {});
				});
				// P1-3: If this provider signed out or lost readiness, immediately evict all cached warm chats.
				if (ref.info.value.status !== "signedIn") {
					evictChatsForProvider(chats, steps, thing);
				}
			}
			// Evict cached chats for any removed provider thing.
			for (const [chatKey, kept] of chats) {
				const providerId = chatKey.split("/").at(-1);
				if (providerId && !activeProviderIds.has(providerId)) {
					if (kept.idle) clearTimeout(kept.idle);
					kept.chat.close();
					chats.delete(chatKey);
					evictStepsForPrefix(steps, `${chatKey}:`);
				}
			}
			if (things.length === 0) return {};

			const isProviderInUse = (known: SessionSettings | null | undefined): boolean => {
				if (known?.known !== true) return false;
				const choices = [known.model, ...[...known.conversations.values()].map(({ model }) => model)];
				return choices.some((choice) => choice != null && providers.has(choice.provider));
			};

			return {
				again: againWhen([settings], isProviderInUse),
				tools: isProviderInUse(settings.value) ? [createStepTool(steps)] : [],
				hooks: [
					hook(GenerationTask, {
						beforeRequest: async ({ messages }, api, context) => {
							const { model } = await api.agent(context);
							if (model === undefined || !providers.has(model.provider)) return undefined;
							const marker: Message = {
								role: "user",
								content: `${CONV_MARKER}${api.conversationId}`,
								timestamp: 0,
							};
							return { messages: [...messages, marker] };
						},
					}),
				],
			};
		});
	});

	self.contribute(ModelProviderCode, [
		{
			kind: AntigravityConfigKind.name,
			load: async () => createNativeProvider(desk, chats, steps, learnedCallback),
		},
	]);
}

function createNativeProvider(
	desk: Desk,
	chats: Map<string, KeptChat>,
	steps: Map<string, BridgeStep>,
	learnedCallback: ReadonlyMap<string, (model: string, size: number) => void>,
): Provider {
	const streamSimple: Provider["streamSimple"] = (model, context, options) =>
		streamAcpResponse(model, async () => {
			const last = context.messages.at(-1);
			const isMarked =
				last?.role === "user" && typeof last.content === "string" && last.content.startsWith(CONV_MARKER);
			const conversation = isMarked
				? ((last.content as string).slice(CONV_MARKER.length) as ConversationKey)
				: undefined;
			const messages = isMarked ? context.messages.slice(0, -1) : context.messages;

			const rawLaunch = parseJsonSafe(options?.env?.[ACP_LAUNCH_ENV]);
			if (checkValue(LaunchPayload, rawLaunch) !== undefined) {
				// P1-3: Close any warm process cached for this conversation if authorization/launch failed.
				if (conversation !== undefined) {
					evictChatsForConversation(chats, steps, conversation);
				}
				throw new Error("Antigravity ACP is not configured or not authorized for this session.");
			}
			const launch = rawLaunch as LaunchPayload;

			const harness = desk.harness();
			if (!harness) throw new Error("Pi Roam session is still starting. Please try again.");

			const location =
				conversation === undefined ? undefined : await harness.location(conversation, BACKGROUND_CONTEXT);
			if (location === undefined && conversation !== undefined) {
				throw new Error("Antigravity needs a working folder. Choose a folder below the message box.");
			}

			const key = `${conversation ?? "plain"}/${launch.thing}`;
			let kept = conversation === undefined ? undefined : chats.get(key);
			let plainTempDir: string | undefined;

			if (kept !== undefined && kept.folder !== location?.folder) {
				if (kept.idle) clearTimeout(kept.idle);
				await kept.chat.stop();
				kept.chat.close();
				evictStepsForPrefix(steps, `${key}:`);
				kept = undefined;
			}

			if (kept === undefined) {
				const targetLoc = location ?? Object.values(harness.locations.value)[0];
				if (!targetLoc) {
					throw new Error("Antigravity needs a working folder to run.");
				}
				// P1-4: Plain background requests run in an isolated empty temp directory, never the user's real project folder.
				let runFolder: string = targetLoc.folder;
				if (conversation === undefined) {
					plainTempDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-plain-"));
					runFolder = plainTempDir;
				}

				const deviceLaunch = resolveDeviceLaunch(launch, targetLoc.machine);
				const openPipe = async (): Promise<BridgePipe> => {
					const env = await harness.env(targetLoc, BACKGROUND_CONTEXT);
					const starter = desk.starter();
					if (!env || !starter) throw new Error("This session's machine environment is unavailable.");
					return openMachinePipe(starter, env, deviceLaunch);
				};

				const prefix = `${launch.thing}/`;
				const prior = messages.findLast((m) => m.role === "assistant" && m.responseId?.startsWith(prefix));
				const resumeId =
					prior?.role === "assistant" && location !== undefined
						? prior.responseId?.slice(prefix.length)
						: undefined;

				const chat = new BridgeChat({
					open: openPipe,
					folder: runFolder,
					authMethod: deviceLaunch.authMethod,
					resume: resumeId,
				});
				if (resumeId && prior) chat.heard = prior.timestamp;
				kept = { chat, folder: runFolder, idle: undefined };
				if (conversation !== undefined) chats.set(key, kept);
			}

			const { chat } = kept;
			if (kept.idle) clearTimeout(kept.idle);
			if (conversation !== undefined) {
				const entry = kept;
				const scheduleIdle = () => {
					if (entry.idle) clearTimeout(entry.idle);
					entry.idle = setTimeout(() => {
						if (chat.working) {
							scheduleIdle();
							return;
						}
						chat.close();
						if (chats.get(key) === entry) {
							chats.delete(key);
							evictStepsForPrefix(steps, `${key}:`);
						}
					}, IDLE_EVICT_MS);
					entry.idle.unref?.();
				};
				scheduleIdle();
			}

			return {
				chat,
				providerThing: launch.thing,
				choice: {
					model: model.id,
					effort:
						options?.reasoning === undefined
							? undefined
							: (model.thinkingLevelMap?.[options.reasoning] ?? undefined),
					mode: conversation === undefined ? "default" : launch.mode,
				},
				messages,
				signal: options?.signal,
				onStep: (step) => {
					const stepKey = `${key}:${step.id}`;
					steps.set(stepKey, step);
					return stepKey;
				},
				plain: conversation === undefined,
				onContextSize: (size) => learnedCallback.get(launch.thing)?.(model.id, size),
				...(plainTempDir
					? {
							onFinish: async () => {
								await fs.rm(plainTempDir!, { recursive: true, force: true }).catch(() => {});
							},
						}
					: {}),
			};
		});

	return {
		id: "antigravity-acp",
		name: "Antigravity",
		auth: { apiKey: { name: "Antigravity", resolve: async () => ({ auth: {} }) } },
		getModels: () => [],
		stream: streamSimple as unknown as Provider["stream"],
		streamSimple,
	};
}

function resolveDeviceLaunch(
	launch: LaunchPayload,
	machineId: string,
): {
	readonly argv: readonly string[];
	readonly env: Record<string, string>;
	readonly authMethod: LaunchPayload["authMethod"];
} {
	const rawMap = parseJsonSafe(launch.devices);
	if (typeof rawMap === "object" && rawMap !== null && !Array.isArray(rawMap)) {
		const map = rawMap as Record<string, DeviceLaunchEntry>;
		const matched = map[machineId];
		if (matched && Array.isArray(matched.argv) && typeof matched.env === "object" && matched.env !== null) {
			return {
				argv: matched.argv,
				env: { ...matched.env },
				authMethod: matched.authMethod ?? launch.authMethod,
			};
		}
		// Never leak server-local binary paths, HOME, PATH, or profileDir to an unconfigured remote device.
		if (Object.keys(map).some((k) => k !== "local")) {
			return {
				argv: ["agy", "acp"],
				env: {},
				authMethod: launch.authMethod,
			};
		}
		if (map.local && Array.isArray(map.local.argv) && typeof map.local.env === "object" && map.local.env !== null) {
			return {
				argv: map.local.argv,
				env: { ...map.local.env },
				authMethod: map.local.authMethod ?? launch.authMethod,
			};
		}
	}
	return {
		argv: launch.argv,
		env: (parseJsonSafe(launch.env) as Record<string, string> | null) ?? {},
		authMethod: launch.authMethod,
	};
}

async function openMachinePipe(
	starter: MachineProcessStarter,
	env: Parameters<MachineProcessStarter["start"]>[0],
	launch: { readonly argv: readonly string[]; readonly env: Record<string, string> },
): Promise<BridgePipe> {
	const decoder = new TextDecoder();
	let stderrTail = "";
	let stdoutHandler: ((chunk: string) => void) | undefined;
	const buffered: string[] = [];

	const proc = await starter.start(
		env,
		{
			argv: launch.argv,
			env: launch.env,
			onStdout: (bytes) => {
				const text = decoder.decode(bytes, { stream: true });
				if (stdoutHandler) stdoutHandler(text);
				else buffered.push(text);
			},
			onStderr: (bytes) => {
				stderrTail = (stderrTail + Buffer.from(bytes).toString("utf8")).slice(-4_096);
			},
		},
		BACKGROUND_CONTEXT,
	);

	return {
		write: (bytes) => proc.write(bytes),
		onStdout: (handler) => {
			stdoutHandler = handler;
			for (const chunk of buffered.splice(0)) handler(chunk);
		},
		stderr: () => stderrTail,
		ended: proc.exited.catch(() => undefined),
		close: () => proc.close(),
	};
}

interface PermissionCheckpoint {
	readonly request: RequestId;
}

function createStepTool(steps: Map<string, BridgeStep>) {
	return defineTool({
		name: STEP_TOOL_NAME,
		direct: true,
		description: "Internal bridge displaying an Antigravity ACP step. Do not call directly.",
		parameters: StepArgs,
		execute: async ({ step: id }, api, context) => {
			const step = steps.get(id);
			if (!step) {
				return {
					output: [{ type: "text", text: "Antigravity was restarted before this step finished." }],
					isError: true,
				};
			}

			const waitSettled = async (running: BridgeStep): Promise<void> => {
				try {
					await running.settled(context.abortSignal);
				} catch (error) {
					steps.delete(id);
					await running.stop();
					throw error;
				}
			};

			// Resume from a native Pi Roam permission approval request if checkpointed.
			if (checkValue(obj({ request: str() }), api.checkpoint) === undefined) {
				const { request } = api.checkpoint as unknown as PermissionCheckpoint;
				const settled = await api.readSignal(RequestSettled, request, context);
				if (settled === undefined && step.asks !== undefined) {
					return { kind: "sleep", checkpoint: { request }, signals: [RequestSettled.key(request)] };
				}
				if (step.asks !== undefined) {
					const fallbackDeny = step.asks.answers.find((a) => !a.allows)?.id;
					if (settled?.kind === "value") {
						const { status, result } = settled.value;
						const choice =
							typeof result === "object" && result !== null && "choice" in result ? result.choice : undefined;
						const valid = typeof choice === "string" && step.asks.answers.some((o) => o.id === choice);
						step.asks.answer(status === "resolved" && valid ? choice : fallbackDeny);
					} else {
						step.asks.answer(fallbackDeny);
					}
				}
			}

			await waitSettled(step);

			// If `agy acp` paused asking for permission, raise a native Pi Roam Request (shows in chat & Inbox).
			if (step.asks !== undefined) {
				const { title, detail, answers } = step.asks;
				const { request, status } = await raiseAsAgents(
					AntigravityPermissionRequest,
					{
						input: {
							title: title.slice(0, 2_000),
							detail: detail.slice(0, 20_000),
							answers: answers.map((a) => ({
								id: a.id,
								name: a.name,
								allows: a.allows,
								...(a.warning !== undefined ? { warning: a.warning } : {}),
							})),
						},
						why: "Antigravity",
					},
					context,
				);
				if (status === "open" || status === "resolved") {
					return { kind: "sleep", checkpoint: { request }, signals: [RequestSettled.key(request)] };
				}
				step.asks.answer(undefined);
				await waitSettled(step);
			}

			steps.delete(id);
			const textOut = step.output || step.input || step.title || "Done";
			const clipped =
				textOut.length > STEP_OUTPUT_MAX ? `${textOut.slice(0, STEP_OUTPUT_MAX)}\n… [truncated]` : textOut;
			return {
				output: [{ type: "text", text: clipped }],
				details: { output: clipped },
				isError: step.status === "failed",
			};
		},
		cancel: async ({ step: id }) => {
			await steps.get(id)?.stop();
			steps.delete(id);
		},
	});
}

function evictStepsForPrefix(steps: Map<string, BridgeStep>, prefix: string): void {
	for (const key of steps.keys()) {
		if (key.startsWith(prefix)) steps.delete(key);
	}
}

function evictChatsForProvider(chats: Map<string, KeptChat>, steps: Map<string, BridgeStep>, providerId: string): void {
	const suffix = `/${providerId}`;
	for (const [key, kept] of chats) {
		if (!key.endsWith(suffix)) continue;
		if (kept.idle) clearTimeout(kept.idle);
		kept.chat.close();
		chats.delete(key);
		evictStepsForPrefix(steps, `${key}:`);
	}
}

function evictChatsForConversation(
	chats: Map<string, KeptChat>,
	steps: Map<string, BridgeStep>,
	conversation: ConversationKey,
): void {
	const prefix = `${conversation}/`;
	for (const [key, kept] of chats) {
		if (!key.startsWith(prefix)) continue;
		if (kept.idle) clearTimeout(kept.idle);
		kept.chat.close();
		chats.delete(key);
		evictStepsForPrefix(steps, `${key}:`);
	}
}

function parseJsonSafe(raw: string | undefined): unknown {
	if (!raw) return null;
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}
