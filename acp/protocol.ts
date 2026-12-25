// Pure ACP payload parsers and redaction helpers for `agy acp` (1.5.1+).

import type { AuthMethod, SelectOption } from "../contract.ts";
import { JsonRpcError } from "./jsonrpc.ts";

export interface PlanEntry {
	readonly content: string;
	readonly status: string;
	readonly priority: string;
}

export interface PermissionOptionItem {
	readonly optionId: string;
	readonly name: string;
	readonly kind: string;
	readonly warning: string;
}

export interface PendingPermission {
	readonly requestId: string;
	readonly toolCallId: string;
	readonly title: string;
	readonly kind: string;
	readonly detail: string;
	readonly isQuestion: boolean;
	readonly options: PermissionOptionItem[];
}

export interface ElicitationField {
	readonly name: string;
	readonly label: string;
	readonly description: string;
	readonly type: "string" | "enum" | "boolean" | "number";
	readonly required: boolean;
	readonly options: string[];
	readonly allowOther: boolean;
}

export interface PendingElicitation {
	readonly requestId: string;
	readonly message: string;
	readonly fields: ElicitationField[];
}

export interface UsageMetrics {
	inputTokens: number;
	outputTokens: number;
	cachedTokens: number;
	contextUsed: number;
	contextSize: number;
	costUsd: number;
	durationMs: number;
}

export const ACP_RATE_LIMIT_ERROR_CODE = -31001;

const MIN_OPEN_MODEL_VERSION = [1, 5, 1] as const;
const MAX_TOOL_INPUT_CHARS = 2_000;
const MAX_TOOL_OUTPUT_CHARS = 8_000;
const MAX_PERMISSION_DETAIL_CHARS = 2_000;

export function parseAgyVersion(raw: string | undefined): readonly [number, number, number] | undefined {
	const match = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/u.exec(raw?.trim() ?? "");
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

export function isSupportedAgyVersion(raw: string | undefined): boolean {
	const parsed = parseAgyVersion(raw);
	if (!parsed) return true;
	for (let i = 0; i < 3; i++) {
		const diff = (parsed[i] ?? 0) - (MIN_OPEN_MODEL_VERSION[i] ?? 0);
		if (diff !== 0) return diff > 0;
	}
	return true;
}

/** Matches `agy acp` unauthenticated responses (-32000 or 1.5+ headless no-browser error). */
export function isAuthRequiredError(error: unknown): boolean {
	if (error instanceof JsonRpcError) {
		if (error.code === -32000) return true;
		if (error.code === -32603 && error.message.startsWith("No browser is available here")) return true;
	}
	const message = error instanceof Error ? error.message : String(error);
	return /authentication required|not\s+(?:signed|logged)\s+in|run `agy (?:acp --)?login`/i.test(message);
}

export function isSessionNotFoundError(error: unknown): boolean {
	return error instanceof JsonRpcError && (error.code === -32002 || /session not found/i.test(error.message));
}

export function resolveAuthMethodToUse(configured: AuthMethod, advertised: readonly string[]): AuthMethod {
	if (advertised.length === 0 || advertised.includes(configured)) {
		return configured;
	}
	if ((configured as string) === "oauth-business" && advertised.includes("oauth-personal")) {
		return "oauth-personal";
	}
	return configured;
}

export function redactText(text: string): string {
	return text
		.replace(/\b(?:ya29\.[A-Za-z0-9._-]+|AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{16,})\b/g, "[redacted]")
		.replace(/(?<![A-Za-z0-9_])1\/\/[A-Za-z0-9_-]{20,}/g, "[redacted]")
		.replace(/(Authorization:\s*Bearer\s+)[^\s"']+/gi, "$1[redacted]")
		.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@:]+):([^/\s]+)@/gi, "$1[redacted]:[redacted]@")
		.replace(/([?&](?:code|client_secret|access_token|refresh_token|id_token|api_key)=)[^&#\s"']+/gi, "$1[redacted]");
}

function truncateText(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max - 16)}\n… [truncated]`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

const MAX_OPTION_DEPTH = 16;

function flattenSelectEntries(rawOptions: unknown): SelectOption[] {
	if (!Array.isArray(rawOptions)) return [];
	const out: SelectOption[] = [];
	const seen = new Set<string>();
	const pushEntry = (entry: unknown, depth: number) => {
		if (depth > MAX_OPTION_DEPTH) return;
		const rec = asRecord(entry);
		if (!rec) return;
		if (Array.isArray(rec.options)) {
			for (const nested of rec.options) pushEntry(nested, depth + 1);
			return;
		}
		const value = typeof rec.value === "string" ? rec.value.trim() : "";
		if (!value || seen.has(value)) return;
		seen.add(value);
		const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : value;
		out.push({ value, name });
	};
	for (const entry of rawOptions) pushEntry(entry, 0);
	return out;
}

export interface ParsedSessionConfig {
	readonly currentModel?: string;
	readonly models?: SelectOption[];
	readonly currentThinking?: string;
	readonly thinkingOptions?: SelectOption[];
	readonly currentMode?: string;
	readonly modes?: SelectOption[];
}

export function parseSessionSetupConfig(raw: unknown): ParsedSessionConfig {
	const rec = asRecord(raw);
	if (!rec) return {};
	let currentModel: string | undefined;
	let models: SelectOption[] | undefined;
	let currentThinking: string | undefined;
	let thinkingOptions: SelectOption[] | undefined;
	let currentMode: string | undefined;
	let modes: SelectOption[] | undefined;

	const configOptions = Array.isArray(rec.configOptions) ? rec.configOptions : [];
	for (const item of configOptions) {
		const opt = asRecord(item);
		if (!opt) continue;
		const id = typeof opt.id === "string" ? opt.id : "";
		const category = typeof opt.category === "string" ? opt.category : "";
		const currentValue = typeof opt.currentValue === "string" ? opt.currentValue : undefined;
		const entries = flattenSelectEntries(opt.options);
		if (id === "model" || category === "model") {
			if (currentValue !== undefined) currentModel = currentValue;
			if (entries.length > 0) models = entries;
		} else if (id === "thought_level" || category === "thought_level") {
			if (currentValue !== undefined) currentThinking = currentValue;
			if (entries.length > 0) thinkingOptions = entries;
		} else if (id === "mode" || category === "mode") {
			if (currentValue !== undefined) currentMode = currentValue;
			if (entries.length > 0) modes = entries;
		}
	}

	// Fallback to legacy top-level `models` / `modes` fields when `configOptions` omits them.
	const rawModels = asRecord(rec.models);
	if (!models && rawModels && Array.isArray(rawModels.availableModels)) {
		const legacy: SelectOption[] = [];
		for (const item of rawModels.availableModels) {
			const m = asRecord(item);
			const modelId = typeof m?.modelId === "string" ? m.modelId.trim() : "";
			if (!modelId) continue;
			const name = typeof m?.name === "string" && m.name.trim() ? m.name.trim() : modelId;
			legacy.push({ value: modelId, name });
		}
		if (legacy.length > 0) models = legacy;
	}
	if (!currentModel && typeof rawModels?.currentModelId === "string") {
		currentModel = rawModels.currentModelId;
	}

	const rawModes = asRecord(rec.modes);
	if (!modes && rawModes && Array.isArray(rawModes.availableModes)) {
		const legacy: SelectOption[] = [];
		for (const item of rawModes.availableModes) {
			const m = asRecord(item);
			const id = typeof m?.id === "string" ? m.id.trim() : "";
			if (!id) continue;
			const name = typeof m?.name === "string" && m.name.trim() ? m.name.trim() : id;
			legacy.push({ value: id, name });
		}
		if (legacy.length > 0) modes = legacy;
	}
	if (!currentMode && typeof rawModes?.currentModeId === "string") {
		currentMode = rawModes.currentModeId;
	}

	return {
		...(currentModel !== undefined ? { currentModel } : {}),
		...(models !== undefined ? { models } : {}),
		...(currentThinking !== undefined ? { currentThinking } : {}),
		...(thinkingOptions !== undefined ? { thinkingOptions } : {}),
		...(currentMode !== undefined ? { currentMode } : {}),
		...(modes !== undefined ? { modes } : {}),
	};
}

export function formatToolInput(rawInput: unknown): string {
	if (rawInput === undefined || rawInput === null) return "";
	if (typeof rawInput === "string") return truncateText(redactText(rawInput), MAX_TOOL_INPUT_CHARS);
	const rec = asRecord(rawInput);
	if (rec) {
		const command =
			(typeof rec.CommandLine === "string" && rec.CommandLine) ||
			(typeof rec.command === "string" && rec.command) ||
			(typeof rec.command_line === "string" && rec.command_line) ||
			(typeof rec.commandLine === "string" && rec.commandLine);
		if (command) {
			const cwd =
				(typeof rec.Cwd === "string" && rec.Cwd) ||
				(typeof rec.cwd === "string" && rec.cwd) ||
				(typeof rec.WorkingDirectory === "string" && rec.WorkingDirectory);
			return truncateText(redactText(cwd ? `$ ${command}\n(cwd: ${cwd})` : `$ ${command}`), MAX_TOOL_INPUT_CHARS);
		}
		const targetPath =
			(typeof rec.Path === "string" && rec.Path) ||
			(typeof rec.path === "string" && rec.path) ||
			(typeof rec.TargetFile === "string" && rec.TargetFile) ||
			(typeof rec.AbsolutePath === "string" && rec.AbsolutePath);
		if (targetPath && Object.keys(rec).length <= 4) {
			return truncateText(redactText(targetPath), MAX_TOOL_INPUT_CHARS);
		}
	}
	try {
		return truncateText(redactText(JSON.stringify(rawInput, null, 2)), MAX_TOOL_INPUT_CHARS);
	} catch {
		return "";
	}
}

export function formatToolContent(rawContent: unknown, rawOutput?: unknown): string {
	const parts: string[] = [];
	if (Array.isArray(rawContent)) {
		for (const item of rawContent) {
			const block = asRecord(item);
			if (!block) continue;
			if (block.type === "content") {
				const inner = asRecord(block.content);
				if (inner?.type === "text" && typeof inner.text === "string" && inner.text.trim()) {
					parts.push(inner.text);
				}
			} else if (block.type === "diff") {
				const filePath = typeof block.path === "string" ? block.path : "(file)";
				const oldText = typeof block.oldText === "string" ? block.oldText : "";
				const newText = typeof block.newText === "string" ? block.newText : "";
				const preview = [
					`--- ${filePath}`,
					...(oldText ? [`- ${oldText.slice(0, 600)}`] : []),
					...(newText ? [`+ ${newText.slice(0, 600)}`] : []),
				].join("\n");
				parts.push(preview);
			} else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
				parts.push(block.text);
			}
		}
	}
	if (parts.length === 0 && rawOutput !== undefined && rawOutput !== null) {
		if (typeof rawOutput === "string") parts.push(rawOutput);
		else {
			const rec = asRecord(rawOutput);
			const combined =
				(typeof rec?.combinedOutput === "string" && rec.combinedOutput) ||
				(typeof rec?.combined_output === "string" && rec.combined_output) ||
				(typeof rec?.output === "string" && rec.output);
			if (combined) parts.push(combined);
			else {
				try {
					const json = JSON.stringify(rawOutput, null, 2);
					if (json && json !== "{}") parts.push(json);
				} catch {
					// ignore
				}
			}
		}
	}
	return truncateText(redactText(parts.join("\n\n")), MAX_TOOL_OUTPUT_CHARS);
}

export type ParsedSessionUpdate =
	| { readonly kind: "message_chunk"; readonly text: string }
	| { readonly kind: "thought_chunk"; readonly text: string }
	| {
			readonly kind: "tool_call";
			readonly id: string;
			readonly title?: string;
			readonly toolKind?: string;
			readonly status?: string;
			readonly input?: string;
			readonly output?: string;
	  }
	| { readonly kind: "plan"; readonly entries: PlanEntry[] }
	| { readonly kind: "config"; readonly config: ParsedSessionConfig }
	| { readonly kind: "mode"; readonly modeId: string }
	| { readonly kind: "usage"; readonly usage: Partial<UsageMetrics> }
	| { readonly kind: "retrying"; readonly message: string };

export function parseSessionUpdate(rawUpdate: unknown, rawParams?: unknown): ParsedSessionUpdate | undefined {
	const update = asRecord(rawUpdate);
	if (!update) return undefined;
	const type = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";

	if (type === "agent_message_chunk") {
		const content = asRecord(update.content);
		if (content?.type === "text" && typeof content.text === "string" && content.text.length > 0) {
			return { kind: "message_chunk", text: content.text };
		}
		return undefined;
	}

	if (type === "agent_thought_chunk") {
		const content = asRecord(update.content);
		if (content?.type === "text" && typeof content.text === "string" && content.text.length > 0) {
			return { kind: "thought_chunk", text: content.text };
		}
		return undefined;
	}

	if (type === "tool_call" || type === "tool_call_update") {
		const id = typeof update.toolCallId === "string" ? update.toolCallId : "";
		if (!id) return undefined;
		const title = typeof update.title === "string" ? update.title : undefined;
		const toolKind = typeof update.kind === "string" ? update.kind : undefined;
		const status = typeof update.status === "string" ? update.status : undefined;
		const input = update.rawInput !== undefined ? formatToolInput(update.rawInput) : undefined;
		const output =
			update.content !== undefined || update.rawOutput !== undefined
				? formatToolContent(update.content, update.rawOutput)
				: undefined;
		return {
			kind: "tool_call",
			id,
			...(title !== undefined ? { title } : {}),
			...(toolKind !== undefined ? { toolKind } : {}),
			...(status !== undefined ? { status } : {}),
			...(input !== undefined && input.length > 0 ? { input } : {}),
			...(output !== undefined && output.length > 0 ? { output } : {}),
		};
	}

	if (type === "plan" && Array.isArray(update.entries)) {
		const entries: PlanEntry[] = [];
		for (const item of update.entries) {
			const rec = asRecord(item);
			const content = typeof rec?.content === "string" ? rec.content.trim() : "";
			if (!content) continue;
			entries.push({
				content,
				status: typeof rec?.status === "string" ? rec.status : "pending",
				priority: typeof rec?.priority === "string" ? rec.priority : "medium",
			});
		}
		return { kind: "plan", entries };
	}

	if (type === "config_option_update") {
		return { kind: "config", config: parseSessionSetupConfig(update) };
	}

	if (type === "current_mode_update" && typeof update.currentModeId === "string") {
		return { kind: "mode", modeId: update.currentModeId };
	}

	if (type === "usage_update") {
		const paramsRec = asRecord(rawParams);
		const meta = asRecord(update._meta ?? paramsRec?._meta) ?? {};
		const usage = parseUsageMetrics(update, meta);
		return { kind: "usage", usage };
	}

	return undefined;
}

export function parseRetryingNotification(params: unknown): string {
	const rec = asRecord(params);
	const attempt = typeof rec?.attempt === "number" && Number.isFinite(rec.attempt) ? Math.trunc(rec.attempt) : 1;
	const maxRaw = rec?.maxAttempts ?? rec?.max_attempts;
	const maxAttempts = typeof maxRaw === "number" && Number.isFinite(maxRaw) ? Math.trunc(maxRaw) : 0;
	const reason =
		(typeof rec?.reason === "string" && rec.reason.trim()) ||
		(typeof rec?.message === "string" && rec.message.trim()) ||
		"Retrying request";
	const suffix = maxAttempts > 0 ? ` (${attempt}/${maxAttempts})` : ` (attempt ${attempt})`;
	return `${reason}${suffix}`;
}

export function isRateLimitError(error: unknown): boolean {
	return error instanceof JsonRpcError && error.code === ACP_RATE_LIMIT_ERROR_CODE;
}

function parseUsageMetrics(update: Record<string, unknown>, meta: Record<string, unknown>): Partial<UsageMetrics> {
	const out: Partial<UsageMetrics> = {};
	const used = update.used ?? update.contextUsed;
	const size = update.size ?? update.contextSize;
	if (typeof used === "number" && Number.isFinite(used)) out.contextUsed = Math.trunc(used);
	if (typeof size === "number" && Number.isFinite(size)) out.contextSize = Math.trunc(size);

	const cost = asRecord(update.cost);
	if (typeof cost?.amount === "number" && Number.isFinite(cost.amount)) {
		out.costUsd = cost.amount;
	} else if (typeof meta.costUsd === "number" && Number.isFinite(meta.costUsd)) {
		out.costUsd = meta.costUsd;
	}

	const inputTokens = meta.inputTokens ?? meta.input_tokens ?? update.inputTokens ?? update.input_tokens;
	const outputTokens = meta.outputTokens ?? meta.output_tokens ?? update.outputTokens ?? update.output_tokens;
	const cachedTokens =
		meta.cachedTokens ?? meta.cached_tokens ?? meta.cachedReadTokens ?? update.cachedTokens ?? update.cached_tokens;
	const durationMs =
		meta.lastTurnDurationMs ??
		meta.durationMs ??
		(typeof meta.lastTurnDuration === "number" ? Math.round(meta.lastTurnDuration * 1000) : undefined);

	if (typeof inputTokens === "number" && Number.isFinite(inputTokens)) out.inputTokens = Math.trunc(inputTokens);
	if (typeof outputTokens === "number" && Number.isFinite(outputTokens)) out.outputTokens = Math.trunc(outputTokens);
	if (typeof cachedTokens === "number" && Number.isFinite(cachedTokens)) out.cachedTokens = Math.trunc(cachedTokens);
	if (typeof durationMs === "number" && Number.isFinite(durationMs)) out.durationMs = Math.trunc(durationMs);
	return out;
}

export function parseElicitationRequest(requestId: string, params: unknown): PendingElicitation {
	const rec = asRecord(params);
	const message = (typeof rec?.message === "string" && rec.message.trim()) || "Antigravity requested additional input";
	const schema = asRecord(rec?.requestedSchema);
	const properties = asRecord(schema?.properties) ?? {};
	const requiredSet = new Set(
		Array.isArray(schema?.required) ? schema.required.filter((r): r is string => typeof r === "string") : [],
	);
	const otherFieldNames = new Set(
		Object.keys(properties).filter((key) => key.endsWith("_other") && Object.hasOwn(properties, key.slice(0, -6))),
	);

	const fields: ElicitationField[] = [];
	for (const [name, propRaw] of Object.entries(properties)) {
		if (otherFieldNames.has(name)) continue;
		const prop = asRecord(propRaw);
		const enumValues = Array.isArray(prop?.enum) ? prop.enum.filter((v): v is string => typeof v === "string") : [];
		const rawType = typeof prop?.type === "string" ? prop.type : "string";
		const type: ElicitationField["type"] =
			enumValues.length > 0
				? "enum"
				: rawType === "boolean"
					? "boolean"
					: rawType === "number" || rawType === "integer"
						? "number"
						: "string";
		fields.push({
			name,
			label: (typeof prop?.title === "string" && prop.title.trim()) || name,
			description: typeof prop?.description === "string" ? prop.description : "",
			type,
			required: requiredSet.has(name),
			options: enumValues,
			allowOther: otherFieldNames.has(`${name}_other`),
		});
	}

	return { requestId, message, fields };
}

export function parsePermissionRequest(requestId: string, params: unknown): PendingPermission {
	const rec = asRecord(params);
	const toolCall = asRecord(rec?.toolCall);
	const toolCallId = typeof toolCall?.toolCallId === "string" ? toolCall.toolCallId : requestId;
	const title = (typeof toolCall?.title === "string" && toolCall.title.trim()) || "Antigravity requested permission";
	const kind = typeof toolCall?.kind === "string" ? toolCall.kind : "other";
	const detail = truncateText(
		formatToolInput(toolCall?.rawInput) || formatToolContent(toolCall?.content),
		MAX_PERMISSION_DETAIL_CHARS,
	);
	const isQuestion = toolCallId.startsWith("interaction_");
	const options: PermissionOptionItem[] = [];
	if (Array.isArray(rec?.options)) {
		for (const item of rec.options) {
			const opt = asRecord(item);
			const optionId = typeof opt?.optionId === "string" ? opt.optionId : "";
			if (!optionId) continue;
			const name = typeof opt?.name === "string" && opt.name.trim() ? opt.name.trim() : optionId;
			const optKind = typeof opt?.kind === "string" ? opt.kind : "";
			const meta = asRecord(opt?._meta);
			const warnObj = asRecord(meta?.["agy.security.warning"]);
			const warning =
				(typeof warnObj?.message === "string" && warnObj.message.trim()) ||
				(typeof warnObj?.title === "string" && warnObj.title.trim()) ||
				"";
			options.push({ optionId, name, kind: optKind, warning });
		}
	}
	return { requestId, toolCallId, title, kind, detail, isQuestion, options };
}
