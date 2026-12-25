// Isolated GEMINI_HOME profile management, in-app `agy acp --login` flow, and live capability probing.
// Mirrors T3 Code's ToS-compliant approach: never extracts or stores OAuth tokens itself — delegates
// sign-in and credential storage entirely to the official unmodified `agy acp` binary.

import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AuthMethod, ConfigSnapshot, ProfileMode, SelectOption } from "../contract.ts";
import { AgyAcpClient, killProcessTree, resolveAgyBinary } from "./client.ts";
import { isAuthRequiredError, isSupportedAgyVersion, redactText, resolveAuthMethodToUse } from "./protocol.ts";

const APP_DATA_DIR_NAME = "antigravity-acp";
const LOGIN_START_TIMEOUT_MS = 30_000;
const LOGIN_FINISH_TIMEOUT_MS = 60_000;
const CANCEL_KILL_GRACE_MS = 2_000;
const MAX_LOGIN_URL_LENGTH = 4_096;
const SYMLINK_ITEMS = [["AGENTS.md"], ["GEMINI.md"], ["config", "rules"]] as const;

const BASE_ALLOWED_ENV_KEYS = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TMPDIR",
	"TZ",
	"SSH_AUTH_SOCK",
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
	"NODE_EXTRA_CA_CERTS",
	...(process.platform === "win32"
		? ["SYSTEMROOT", "COMSPEC", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PATHEXT", "WINDIR"]
		: []),
] as const;

const GEMINI_API_KEY_ENV_KEYS = ["GEMINI_API_KEY"] as const;
const AGENT_PLATFORM_ENV_KEYS = [
	"GOOGLE_API_KEY",
	"GOOGLE_CLOUD_PROJECT",
	"GOOGLE_CLOUD_LOCATION",
	"GOOGLE_APPLICATION_CREDENTIALS",
] as const;

export interface ProfileEnvOptions {
	readonly profileMode: ProfileMode;
	readonly profileDir: string;
	readonly proxyUrl: string;
	readonly binaryPath: string;
	readonly authMethod?: AuthMethod;
}

export interface PreparedAgyEnv {
	readonly env: Record<string, string>;
	readonly extraArgs: readonly string[];
	readonly resolvedBinary?: string;
	readonly binaryError?: string;
}

interface SkillsConfigFile {
	readonly inherits?: ReadonlyArray<{ readonly path: string }>;
	readonly entries?: ReadonlyArray<{ readonly path: string }>;
}

function isFileType(target: string, kind: "file" | "dir"): boolean {
	try {
		const stat = fs.statSync(target);
		return kind === "file" ? stat.isFile() : stat.isDirectory();
	} catch {
		return false;
	}
}

function isSymlinkPath(target: string): boolean {
	try {
		return fs.lstatSync(target).isSymbolicLink();
	} catch {
		return false;
	}
}

function isGeneratedSkillsConfig(raw: string, userSkillsJson: string, userSkillDirs: readonly string[]): boolean {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return false;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
	const rec = parsed as Record<string, unknown>;
	const keys = Object.keys(rec);
	if (keys.length === 0 || keys.some((k) => k !== "inherits" && k !== "entries")) return false;

	const parsePathEntries = (val: unknown): string[] | undefined => {
		if (val === undefined) return undefined;
		if (!Array.isArray(val)) return undefined;
		const out: string[] = [];
		for (const item of val) {
			if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined;
			const itemRec = item as Record<string, unknown>;
			if (Object.keys(itemRec).length !== 1 || typeof itemRec.path !== "string") return undefined;
			out.push(itemRec.path);
		}
		return out;
	};

	const inherits = rec.inherits !== undefined ? parsePathEntries(rec.inherits) : undefined;
	if (rec.inherits !== undefined && inherits === undefined) return false;
	const entries = rec.entries !== undefined ? parsePathEntries(rec.entries) : undefined;
	if (rec.entries !== undefined && entries === undefined) return false;

	const hasInherits = inherits !== undefined && inherits.length === 1 && inherits[0] === userSkillsJson;
	const hasEntries =
		entries !== undefined &&
		entries.length > 0 &&
		entries.join("\0") === userSkillDirs.filter((dir) => entries.includes(dir)).join("\0");

	return (
		(inherits === undefined || hasInherits) && (entries === undefined || hasEntries) && (hasInherits || hasEntries)
	);
}

/**
 * Mirrors T3 Code's safe `skills.json` sync: `agy` rejects reads through symlinks that leave
 * `--gemini-dir`, so instead of symlinking `~/.gemini/config/skills.json`, we write a real JSON
 * file inside `<profileDir>/config/skills.json` referencing the global `skills.json` via `inherits`
 * and global skill roots via `entries` without clobbering user-customized profile configs.
 */
function syncIsolatedSkillsConfig(profileDir: string, userGeminiDir: string): void {
	const profileConfigDir = path.join(profileDir, "config");
	const profileSkillsJson = path.join(profileConfigDir, "skills.json");
	if (isSymlinkPath(profileConfigDir)) return;

	const userSkillDirs = [
		path.join(userGeminiDir, "config", "skills"),
		path.join(userGeminiDir, "antigravity-cli", "skills"),
	];
	const userSkillsJson = path.join(userGeminiDir, "config", "skills.json");

	const entries = userSkillDirs.filter((dir) => isFileType(dir, "dir")).map((dir) => ({ path: dir }));
	const inherits = isFileType(userSkillsJson, "file") ? [{ path: userSkillsJson }] : [];

	const payload: SkillsConfigFile | undefined =
		inherits.length === 0 && entries.length === 0
			? undefined
			: {
					...(inherits.length > 0 ? { inherits } : {}),
					...(entries.length > 0 ? { entries } : {}),
				};
	const desired = payload ? `${JSON.stringify(payload)}\n` : undefined;

	let linkTarget: string | undefined;
	try {
		linkTarget = fs.readlinkSync(profileSkillsJson);
	} catch {
		linkTarget = undefined;
	}
	const isLegacyLink =
		linkTarget !== undefined &&
		path.resolve(path.dirname(profileSkillsJson), linkTarget) === path.resolve(userSkillsJson);
	if (linkTarget !== undefined && !isLegacyLink) return;

	let current: string | undefined;
	if (!isLegacyLink) {
		try {
			current = fs.readFileSync(profileSkillsJson, "utf8");
		} catch {
			current = undefined;
		}
	}

	if (
		current !== undefined &&
		current !== "" &&
		current !== desired &&
		!isGeneratedSkillsConfig(current, userSkillsJson, userSkillDirs)
	) {
		return;
	}

	if (desired === undefined) {
		if (isLegacyLink || current !== undefined) {
			try {
				fs.rmSync(profileSkillsJson, { force: true });
			} catch {
				// Best-effort cleanup.
			}
		}
		return;
	}

	if (!isLegacyLink && current === desired) return;

	fs.mkdirSync(profileConfigDir, { recursive: true, mode: 0o700 });
	const tmpFile = path.join(profileConfigDir, `.skills-${process.pid}-${Date.now()}.tmp`);
	try {
		fs.writeFileSync(tmpFile, desired, { mode: 0o600 });
		fs.renameSync(tmpFile, profileSkillsJson);
	} finally {
		try {
			fs.rmSync(tmpFile, { force: true });
		} catch {
			// Ignore already renamed temp file.
		}
	}
}

function ensureIsolatedProfileDir(profileDir: string, homeDir: string): void {
	fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
	fs.mkdirSync(path.join(profileDir, APP_DATA_DIR_NAME), { recursive: true, mode: 0o700 });
	const userGeminiDir = path.join(homeDir, ".gemini");
	if (!fs.existsSync(userGeminiDir)) return;
	for (const parts of SYMLINK_ITEMS) {
		const source = path.join(userGeminiDir, ...parts);
		const target = path.join(profileDir, ...parts);
		try {
			if (!fs.existsSync(source) || fs.existsSync(target) || isSymlinkPath(target)) continue;
			fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
			fs.symlinkSync(source, target);
		} catch {
			// Best-effort sharing of user rules; never block startup.
		}
	}
	try {
		syncIsolatedSkillsConfig(profileDir, userGeminiDir);
	} catch {
		// Best-effort sharing of user skills; never block startup.
	}
}

const ALLOWED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks4:", "socks5:", "socks5h:"]);
const ALLOWED_GOOGLE_OAUTH_PATHS = new Set(["/o/oauth2/auth", "/o/oauth2/v2/auth"]);
const LOGIN_PARTIAL_LINE_DEBOUNCE_MS = 200;

export function validateProxyUrl(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) return "";
	if (/[\r\n\0\s]/.test(trimmed)) {
		throw new Error("Proxy URL must not contain whitespace or control characters.");
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new Error("Proxy URL is not a valid URL (expected e.g. http://127.0.0.1:7897).");
	}
	if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol) || !parsed.hostname) {
		throw new Error("Proxy URL must use http://, https://, socks4://, socks5://, or socks5h:// with a valid host.");
	}
	return trimmed;
}

export function prepareAgyEnv(baseEnv: Record<string, string | undefined>, opts: ProfileEnvOptions): PreparedAgyEnv {
	const authMethod: AuthMethod = opts.authMethod ?? "oauth-personal";
	const env: Record<string, string> = {};

	for (const key of BASE_ALLOWED_ENV_KEYS) {
		const val = baseEnv[key];
		if (typeof val === "string" && val.length > 0) env[key] = val;
	}

	if (authMethod === "gemini-api-key") {
		for (const key of GEMINI_API_KEY_ENV_KEYS) {
			const val = baseEnv[key];
			if (typeof val === "string" && val.length > 0) env[key] = val;
		}
	} else if (authMethod === "agent-platform") {
		for (const key of AGENT_PLATFORM_ENV_KEYS) {
			const val = baseEnv[key];
			if (typeof val === "string" && val.length > 0) env[key] = val;
		}
	}

	let proxy = "";
	try {
		proxy = validateProxyUrl(opts.proxyUrl);
	} catch {
		proxy = "";
	}
	if (proxy) {
		env.HTTP_PROXY = proxy;
		env.HTTPS_PROXY = proxy;
		env.ALL_PROXY = proxy;
		env.http_proxy = proxy;
		env.https_proxy = proxy;
		env.all_proxy = proxy;
	}

	env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
	env.PYTHONUNBUFFERED = "1";

	let extraArgs: string[] = [];
	if (opts.profileMode === "isolated" && opts.profileDir) {
		const homeDir = env.HOME || os.homedir();
		try {
			ensureIsolatedProfileDir(opts.profileDir, homeDir);
		} catch {
			// Let agy report permission errors if profileDir is unwritable.
		}
		env.GEMINI_HOME = opts.profileDir;
		env.AGY_ACP_FORCE_FILE_STORAGE = "1";
		env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
		if (authMethod === "oauth-personal") {
			env.SSH_CONNECTION = baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0";
		}
		extraArgs = ["--gemini-dir", opts.profileDir, "--app-data-dir", APP_DATA_DIR_NAME];
	}

	const binaryOverride = opts.binaryPath.trim() || baseEnv.AGY_BIN?.trim();
	const resolved = resolveAgyBinary(binaryOverride ? { ...env, AGY_BIN: binaryOverride } : env);
	return {
		env,
		extraArgs,
		...(resolved.binary ? { resolvedBinary: resolved.binary } : {}),
		...(resolved.error ? { binaryError: resolved.error } : {}),
	};
}

export function clearIsolatedCredentials(profileDir: string): void {
	if (!profileDir) return;
	const targets = [
		path.join(profileDir, APP_DATA_DIR_NAME),
		path.join(profileDir, "oauth_creds.json"),
		path.join(profileDir, "google_accounts.json"),
		path.join(profileDir, "mcp-oauth-tokens.json"),
	];
	for (const target of targets) {
		try {
			fs.rmSync(target, { recursive: true, force: true });
		} catch {
			// Ignore missing files.
		}
	}
}

export async function logoutAgyBestEffort(
	baseEnv: Record<string, string | undefined>,
	opts: ProfileEnvOptions & { readonly authMethod: AuthMethod; readonly sandbox: boolean },
): Promise<void> {
	const prepared = prepareAgyEnv(baseEnv, opts);
	if (!prepared.resolvedBinary) return;

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-roam-agy-logout-"));
	const client = new AgyAcpClient({
		binary: prepared.resolvedBinary,
		cwd: tmpDir,
		sandbox: opts.sandbox,
		extraArgs: prepared.extraArgs,
		env: prepared.env,
		onUpdate: () => {},
		onPermissionRequest: async () => ({ outcome: { outcome: "cancelled" } }),
	});

	try {
		const init = await client.initialize();
		if (init.supportsLogout) {
			await client.logout(init.protocolVersion);
		}
	} catch {
		// Best-effort RPC logout; credential cleanup still runs in caller.
	} finally {
		await client.close();
		try {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup.
		}
	}
}

export interface ProbeResult {
	readonly status: ConfigSnapshot["status"];
	readonly statusDetail: string;
	readonly agentVersion: string;
	readonly resolvedBinary: string;
	readonly models: readonly SelectOption[];
	readonly thinkingOptions: readonly SelectOption[];
	readonly modes: readonly SelectOption[];
}

export async function probeAgyConnection(
	baseEnv: Record<string, string | undefined>,
	opts: ProfileEnvOptions & {
		readonly authMethod: AuthMethod;
		readonly sandbox: boolean;
		readonly signal?: AbortSignal;
	},
): Promise<ProbeResult> {
	if (opts.signal?.aborted) {
		return {
			status: "unknown",
			statusDetail: "Probe cancelled.",
			agentVersion: "",
			resolvedBinary: "",
			models: [],
			thinkingOptions: [],
			modes: [],
		};
	}

	const prepared = prepareAgyEnv(baseEnv, opts);
	if (!prepared.resolvedBinary) {
		return {
			status: "missing",
			statusDetail: prepared.binaryError ?? "Antigravity CLI (`agy`) was not found.",
			agentVersion: "",
			resolvedBinary: "",
			models: [],
			thinkingOptions: [],
			modes: [],
		};
	}

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-roam-agy-probe-"));
	let agentVersion = "";
	const client = new AgyAcpClient({
		binary: prepared.resolvedBinary,
		cwd: tmpDir,
		sandbox: opts.sandbox,
		extraArgs: prepared.extraArgs,
		env: prepared.env,
		onUpdate: () => {},
		onPermissionRequest: async () => ({ outcome: { outcome: "cancelled" } }),
	});

	const onAbort = () => {
		void client.close();
	};
	opts.signal?.addEventListener("abort", onAbort, { once: true });

	try {
		const init = await client.initialize();
		agentVersion = init.agentVersion;
		if (agentVersion && !isSupportedAgyVersion(agentVersion)) {
			return {
				status: "error",
				statusDetail: `agy ${agentVersion} is too old; please upgrade to agy 1.5.1 or newer.`,
				agentVersion,
				resolvedBinary: prepared.resolvedBinary,
				models: [],
				thinkingOptions: [],
				modes: [],
			};
		}

		const methodToUse = resolveAuthMethodToUse(opts.authMethod, init.authMethodIds);
		await client.authenticate(methodToUse);
		const session = await client.newSession(tmpDir);
		await client.closeSession(session.sessionId);

		return {
			status: "ready",
			statusDetail: "",
			agentVersion,
			resolvedBinary: prepared.resolvedBinary,
			models: session.config.models ?? [],
			thinkingOptions: session.config.thinkingOptions ?? [],
			modes: session.config.modes ?? [],
		};
	} catch (error) {
		const detail = redactText(error instanceof Error ? error.message : String(error));
		return {
			status: isAuthRequiredError(error) ? "auth_required" : "error",
			statusDetail: detail,
			agentVersion,
			resolvedBinary: prepared.resolvedBinary,
			models: [],
			thinkingOptions: [],
			modes: [],
		};
	} finally {
		opts.signal?.removeEventListener("abort", onAbort);
		await client.close();
		try {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup.
		}
	}
}

export function validateGoogleLoginUrl(rawUrl: string): { readonly url: string; readonly state: string } {
	if (rawUrl.length === 0 || rawUrl.length > MAX_LOGIN_URL_LENGTH || /\s/.test(rawUrl)) {
		throw new Error("Antigravity returned an invalid Google sign-in URL.");
	}
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new Error("Antigravity returned a malformed Google sign-in URL.");
	}
	if (parsed.origin !== "https://accounts.google.com") {
		throw new Error("Antigravity returned an unexpected sign-in host.");
	}
	if (!ALLOWED_GOOGLE_OAUTH_PATHS.has(parsed.pathname)) {
		throw new Error("Antigravity returned an unexpected OAuth endpoint path.");
	}
	if (parsed.username !== "" || parsed.password !== "") {
		throw new Error("Antigravity returned an invalid Google sign-in URL.");
	}
	if (parsed.searchParams.get("response_type") !== "code") {
		throw new Error("Antigravity sign-in URL is missing response_type=code.");
	}
	if (!parsed.searchParams.get("client_id")?.trim()) {
		throw new Error("Antigravity sign-in URL is missing client_id.");
	}
	const redirectUri = parsed.searchParams.get("redirect_uri")?.trim() ?? "";
	if (!redirectUri) {
		throw new Error("Antigravity sign-in URL is missing redirect_uri.");
	}
	try {
		new URL(redirectUri);
	} catch {
		throw new Error("Antigravity sign-in URL has an invalid redirect_uri.");
	}
	const state = parsed.searchParams.get("state")?.trim() ?? "";
	if (!state) {
		throw new Error("Antigravity sign-in URL is missing OAuth state.");
	}
	return { url: rawUrl, state };
}

export class AgyCodeLoginFlow {
	#child: ChildProcess | undefined;
	#tmpDir: string | undefined;
	#expectedState: string | undefined;
	#stderrTail = "";
	#closed = false;
	#exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;

	async start(
		baseEnv: Record<string, string | undefined>,
		opts: ProfileEnvOptions,
	): Promise<{ readonly url: string; readonly resolvedBinary: string }> {
		const prepared = prepareAgyEnv(baseEnv, { ...opts, authMethod: "oauth-personal" });
		if (!prepared.resolvedBinary) {
			throw new Error(prepared.binaryError ?? "Antigravity CLI (`agy`) was not found.");
		}
		this.#tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-roam-agy-login-"));
		const childEnv: NodeJS.ProcessEnv = { ...prepared.env };

		const args = ["acp", ...prepared.extraArgs, "--login"];
		const child = spawn(prepared.resolvedBinary, args, {
			cwd: this.#tmpDir,
			env: childEnv,
			stdio: ["pipe", "pipe", "pipe"],
			detached: process.platform !== "win32",
			windowsHide: true,
		});
		this.#child = child;
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");

		this.#exitPromise = new Promise((resolve) => {
			child.once("close", (code, signal) => resolve({ code, signal }));
			child.once("error", () => resolve({ code: 1, signal: null }));
		});

		const validated = await new Promise<{ readonly url: string; readonly state: string }>((resolve, reject) => {
			let settled = false;
			let stdoutBuffer = "";
			let stderrBuffer = "";
			let partialTimer: ReturnType<typeof setTimeout> | undefined;
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				if (partialTimer) clearTimeout(partialTimer);
				reject(new Error("Timed out waiting for Google sign-in URL from `agy acp --login`."));
			}, LOGIN_START_TIMEOUT_MS);

			const finish = (fn: () => void) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (partialTimer) clearTimeout(partialTimer);
				fn();
			};

			const inspectLine = (line: string) => {
				const trimmed = line.trim();
				const match = trimmed.match(/https:\/\/accounts\.google\.com\/\S+/);
				if (match) {
					try {
						const checked = validateGoogleLoginUrl(match[0]);
						finish(() => resolve(checked));
					} catch (err) {
						finish(() => reject(err instanceof Error ? err : new Error(String(err))));
					}
				}
			};

			const schedulePartialCheck = () => {
				if (partialTimer) clearTimeout(partialTimer);
				if (
					!stdoutBuffer.includes("https://accounts.google.com/") &&
					!stderrBuffer.includes("https://accounts.google.com/")
				) {
					return;
				}
				partialTimer = setTimeout(() => {
					if (settled) return;
					if (stdoutBuffer) inspectLine(stdoutBuffer);
					if (!settled && stderrBuffer) inspectLine(stderrBuffer);
				}, LOGIN_PARTIAL_LINE_DEBOUNCE_MS);
				partialTimer.unref?.();
			};

			child.stdout?.on("data", (chunk: string) => {
				stdoutBuffer += chunk;
				let idx = stdoutBuffer.indexOf("\n");
				while (idx !== -1) {
					const line = stdoutBuffer.slice(0, idx);
					stdoutBuffer = stdoutBuffer.slice(idx + 1);
					inspectLine(line);
					idx = stdoutBuffer.indexOf("\n");
				}
				schedulePartialCheck();
			});

			child.stderr?.on("data", (chunk: string) => {
				this.#stderrTail = (this.#stderrTail + chunk).slice(-4_096);
				stderrBuffer += chunk;
				let idx = stderrBuffer.indexOf("\n");
				while (idx !== -1) {
					const line = stderrBuffer.slice(0, idx);
					stderrBuffer = stderrBuffer.slice(idx + 1);
					inspectLine(line);
					idx = stderrBuffer.indexOf("\n");
				}
				schedulePartialCheck();
			});

			child.once("error", (err) => {
				finish(() => reject(new Error(`Could not start agy login: ${redactText(err.message)}`)));
			});

			child.once("close", (code) => {
				if (!settled && stdoutBuffer) inspectLine(stdoutBuffer);
				if (!settled && stderrBuffer) inspectLine(stderrBuffer);
				const detail = redactText(this.#stderrTail.trim()).slice(-300);
				finish(() =>
					reject(
						new Error(
							detail || `agy acp --login exited early (code=${code ?? "null"}) before printing a sign-in link.`,
						),
					),
				);
			});
		});

		this.#expectedState = validated.state;
		return { url: validated.url, resolvedBinary: prepared.resolvedBinary };
	}

	async submitCode(codeOrUrl: string): Promise<void> {
		if (this.#closed || !this.#child || !this.#exitPromise) {
			throw new Error("No active sign-in flow. Start sign-in again.");
		}
		if (/[\r\n]/.test(codeOrUrl)) {
			throw new Error("Authorization code must not contain line breaks.");
		}
		const trimmed = codeOrUrl.trim();
		if (!trimmed) {
			throw new Error("Please paste the authorization code or callback URL.");
		}
		if (/^https?:\/\//i.test(trimmed)) {
			let callbackUrl: URL;
			try {
				callbackUrl = new URL(trimmed);
			} catch {
				throw new Error("The pasted callback URL is malformed.");
			}
			const callbackState = callbackUrl.searchParams.get("state");
			if (callbackState !== null && this.#expectedState && callbackState !== this.#expectedState) {
				throw new Error(
					"OAuth state mismatch. Please restart sign-in and paste the callback URL from the new link.",
				);
			}
		}
		if (!this.#child.stdin?.writable) {
			throw new Error("The sign-in process already ended. Start sign-in again.");
		}
		this.#child.stdin.write(`${trimmed}\n`);

		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				reject(new Error("Timed out waiting for Google sign-in verification. Check your proxy and try again."));
			}, LOGIN_FINISH_TIMEOUT_MS);
		});

		let result: { code: number | null; signal: NodeJS.Signals | null };
		try {
			result = await Promise.race([this.#exitPromise, timeout]);
		} finally {
			if (timer) clearTimeout(timer);
		}
		this.#cleanupTempDir();
		this.#child = undefined;
		this.#expectedState = undefined;
		this.#exitPromise = undefined;
		if (result.code !== 0) {
			const detail = redactText(this.#stderrTail.trim()).slice(-400);
			throw new Error(detail || `Google sign-in failed (exit code ${result.code ?? "null"}).`);
		}
	}

	cancel(): void {
		this.#closed = true;
		const child = this.#child;
		this.#child = undefined;
		this.#expectedState = undefined;
		this.#exitPromise = undefined;
		if (child) {
			killProcessTree(child, "SIGTERM");
			const killTimer = setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) {
					killProcessTree(child, "SIGKILL");
				}
			}, CANCEL_KILL_GRACE_MS);
			killTimer.unref?.();
			child.once("close", () => clearTimeout(killTimer));
		}
		this.#cleanupTempDir();
	}

	#cleanupTempDir(): void {
		if (!this.#tmpDir) return;
		const dir = this.#tmpDir;
		this.#tmpDir = undefined;
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup.
		}
	}
}
