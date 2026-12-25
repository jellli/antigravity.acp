// Official `agy usage --json` fetcher and defensive parser.
// Always delegates quota queries to the unmodified local `agy` binary — never extracts or stores OAuth tokens.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AuthMethod, UsageBucket, UsageGroup, UsageSnapshot } from "../contract.ts";
import { type ProfileEnvOptions, prepareAgyEnv } from "./auth.ts";
import { killProcessTree } from "./client.ts";
import { redactText } from "./protocol.ts";

const USAGE_TIMEOUT_MS = 15_000;
const USAGE_MAX_OUTPUT_BYTES = 512 * 1024;
const ISOLATED_APP_DATA_DIR_NAME = "antigravity-acp";

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function pickString(rec: Record<string, unknown>, ...keys: readonly string[]): string {
	for (const key of keys) {
		const val = rec[key];
		if (typeof val === "string" && val.trim()) return val.trim();
	}
	return "";
}

function clampFraction(value: number): number {
	if (!Number.isFinite(value)) return 0;
	if (value < 0) return 0;
	if (value > 1) return 1;
	return value;
}

function parseFraction(rec: Record<string, unknown>): number | undefined {
	const rem = rec.remaining_fraction ?? rec.remainingFraction;
	if (typeof rem === "number" && Number.isFinite(rem)) return clampFraction(rem);

	const used = rec.used_fraction ?? rec.usedFraction;
	if (typeof used === "number" && Number.isFinite(used)) return clampFraction(1 - used);

	const remaining = rec.remaining;
	const limit = rec.limit ?? rec.total ?? rec.quota;
	if (
		typeof remaining === "number" &&
		typeof limit === "number" &&
		Number.isFinite(remaining) &&
		Number.isFinite(limit) &&
		limit > 0
	) {
		return clampFraction(remaining / limit);
	}
	return undefined;
}

function parseBucket(raw: unknown, fallbackIndex: number): UsageBucket | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const remainingFraction = parseFraction(rec);
	if (remainingFraction === undefined) return undefined;

	const id = pickString(rec, "id", "bucket_id", "bucketId", "name") || `bucket-${fallbackIndex}`;
	const window = pickString(rec, "window", "period", "duration", "label");
	const label = pickString(rec, "display_name", "displayName", "label", "name", "window", "id") || id;
	const resetTime = pickString(rec, "reset_time", "resetTime", "resets_at", "resetsAt");
	return { id, label, window, remainingFraction, resetTime };
}

function parseGroup(raw: unknown, fallbackIndex: number): UsageGroup | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const rawBuckets = Array.isArray(rec.buckets) ? rec.buckets : [];
	const buckets: UsageBucket[] = [];
	for (let i = 0; i < rawBuckets.length; i++) {
		const parsed = parseBucket(rawBuckets[i], i);
		if (parsed) buckets.push(parsed);
	}
	// Some formats may flatten quota metrics directly on the group object.
	if (buckets.length === 0) {
		const single = parseBucket(rec, 0);
		if (single) buckets.push(single);
	}
	if (buckets.length === 0) return undefined;

	const id = pickString(rec, "id", "group_id", "groupId", "name") || `group-${fallbackIndex}`;
	const label = pickString(rec, "display_name", "displayName", "label", "name", "id") || id;
	return { id, label, buckets };
}

function findPlanName(root: Record<string, unknown>, data: Record<string, unknown>): string {
	const direct = pickString(data, "plan_name", "planName", "tier_name", "tierName", "tier", "plan");
	if (direct) return direct;
	const planObj = asRecord(data.plan) ?? asRecord(root.plan);
	if (planObj) {
		const nested = pickString(planObj, "display_name", "displayName", "name", "tier", "id");
		if (nested) return nested;
	}
	const accountObj = asRecord(data.account) ?? asRecord(root.account);
	if (accountObj) {
		const nested = pickString(accountObj, "plan_name", "planName", "tier_name", "tierName", "plan", "tier");
		if (nested) return nested;
	}
	return pickString(root, "plan_name", "planName", "tier_name", "tierName", "tier", "plan");
}

export interface ParsedAgyUsage {
	readonly planName: string;
	readonly groups: UsageGroup[];
}

/**
 * Parses `agy usage --json` output defensively.
 * Handles `{ command: { data: { groups: [...] } } }`, `{ data: { groups: [...] } }`,
 * and top-level `{ groups: [...] }` / `{ buckets: [...] }`.
 */
export function parseAgyUsageOutput(rawText: string): ParsedAgyUsage {
	const trimmed = rawText.trim();
	if (!trimmed) {
		throw new Error("`agy usage --json` returned empty output.");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		throw new Error("`agy usage --json` returned invalid JSON.");
	}
	const root = asRecord(parsed);
	if (!root) {
		throw new Error("`agy usage --json` returned an unexpected payload.");
	}
	const commandRec = asRecord(root.command);
	const data = asRecord(commandRec?.data) ?? asRecord(root.data) ?? root;

	const rawGroups = Array.isArray(data.groups)
		? data.groups
		: Array.isArray(data.model_groups)
			? data.model_groups
			: Array.isArray(data.modelGroups)
				? data.modelGroups
				: [];

	const groups: UsageGroup[] = [];
	for (let i = 0; i < rawGroups.length; i++) {
		const group = parseGroup(rawGroups[i], i);
		if (group) groups.push(group);
	}

	if (groups.length === 0 && Array.isArray(data.buckets)) {
		const buckets: UsageBucket[] = [];
		for (let i = 0; i < data.buckets.length; i++) {
			const bucket = parseBucket(data.buckets[i], i);
			if (bucket) buckets.push(bucket);
		}
		if (buckets.length > 0) {
			groups.push({ id: "quota", label: "Quota", buckets });
		}
	}

	return {
		planName: findPlanName(root, data),
		groups,
	};
}

export interface FetchUsageResult {
	readonly status: UsageSnapshot["status"];
	readonly planName: string;
	readonly groups: UsageGroup[];
	readonly error: string;
}

/**
 * Prepares a temporary HOME directory for `agy usage --json` in isolated profile mode because
 * `agy usage` does not accept `--gemini-dir` / `--app-data-dir` and ignores `GEMINI_HOME`.
 */
function prepareIsolatedUsageHome(profileDir: string): string {
	const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-roam-agy-usage-"));
	const targetGeminiDir = path.join(tmpHome, ".gemini");
	fs.mkdirSync(targetGeminiDir, { recursive: true, mode: 0o700 });
	const isolatedAppData = path.join(profileDir, ISOLATED_APP_DATA_DIR_NAME);
	const linkPath = path.join(targetGeminiDir, "antigravity-cli");
	fs.symlinkSync(isolatedAppData, linkPath);
	return tmpHome;
}

export async function fetchAgyUsage(
	baseEnv: Record<string, string | undefined>,
	opts: ProfileEnvOptions & {
		readonly authMethod: AuthMethod;
		readonly signal?: AbortSignal;
	},
): Promise<FetchUsageResult> {
	if (opts.authMethod !== "oauth-personal") {
		return {
			status: "unsupported",
			planName: "",
			groups: [],
			error: "",
		};
	}

	if (opts.signal?.aborted) {
		return { status: "idle", planName: "", groups: [], error: "" };
	}

	const prepared = prepareAgyEnv(baseEnv, opts);
	if (!prepared.resolvedBinary) {
		return {
			status: "error",
			planName: "",
			groups: [],
			error: prepared.binaryError ?? "Antigravity CLI (`agy`) was not found.",
		};
	}

	const env: NodeJS.ProcessEnv = { ...prepared.env };
	let tmpHome: string | undefined;
	if (opts.profileMode === "isolated" && opts.profileDir) {
		const isolatedAppData = path.join(opts.profileDir, ISOLATED_APP_DATA_DIR_NAME);
		if (!fs.existsSync(isolatedAppData)) {
			return {
				status: "error",
				planName: "",
				groups: [],
				error: "Please sign in with Google first to view plan quota.",
			};
		}
		try {
			tmpHome = prepareIsolatedUsageHome(opts.profileDir);
			env.HOME = tmpHome;
		} catch (error) {
			return {
				status: "error",
				planName: "",
				groups: [],
				error: redactText(error instanceof Error ? error.message : String(error)),
			};
		}
	}

	try {
		const { stdout, stderr, code, timedOut } = await new Promise<{
			stdout: string;
			stderr: string;
			code: number | null;
			timedOut: boolean;
		}>((resolve, reject) => {
			const child = spawn(prepared.resolvedBinary!, ["usage", "--json"], {
				env,
				stdio: ["ignore", "pipe", "pipe"],
				detached: process.platform !== "win32",
				windowsHide: true,
			});

			let stdoutBuf = "";
			let stderrBuf = "";
			let stdoutBytes = 0;
			let settled = false;
			let timedOutFlag = false;

			const cleanup = () => {
				clearTimeout(timer);
				opts.signal?.removeEventListener("abort", onAbort);
			};

			const onAbort = () => {
				if (settled) return;
				settled = true;
				cleanup();
				killProcessTree(child, "SIGTERM");
				reject(new Error("Usage check cancelled."));
			};

			const timer = setTimeout(() => {
				timedOutFlag = true;
				killProcessTree(child, "SIGTERM");
			}, USAGE_TIMEOUT_MS);
			timer.unref?.();

			opts.signal?.addEventListener("abort", onAbort, { once: true });

			child.stdout?.setEncoding("utf8");
			child.stdout?.on("data", (chunk: string) => {
				stdoutBytes += Buffer.byteLength(chunk, "utf8");
				if (stdoutBytes <= USAGE_MAX_OUTPUT_BYTES) {
					stdoutBuf += chunk;
				}
			});

			child.stderr?.setEncoding("utf8");
			child.stderr?.on("data", (chunk: string) => {
				stderrBuf = (stderrBuf + chunk).slice(-4_096);
			});

			child.once("error", (err) => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(err);
			});

			child.once("close", (exitCode) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve({ stdout: stdoutBuf, stderr: stderrBuf, code: exitCode, timedOut: timedOutFlag });
			});
		});

		if (timedOut) {
			return {
				status: "error",
				planName: "",
				groups: [],
				error: "Timed out querying quota usage from `agy usage --json`.",
			};
		}

		if (code !== 0) {
			const detail = redactText((stderr || stdout).trim()).slice(-300);
			return {
				status: "error",
				planName: "",
				groups: [],
				error: detail || `agy usage failed (exit code ${code ?? "null"}).`,
			};
		}

		const parsed = parseAgyUsageOutput(stdout);
		return {
			status: "ready",
			planName: parsed.planName,
			groups: parsed.groups,
			error: "",
		};
	} catch (error) {
		return {
			status: "error",
			planName: "",
			groups: [],
			error: redactText(error instanceof Error ? error.message : String(error)),
		};
	} finally {
		if (tmpHome) {
			try {
				fs.rmSync(tmpHome, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup.
			}
		}
	}
}
