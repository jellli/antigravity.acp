// Remote device operations for `antigravity.acp`:
// Resolves `agy`, probes version/auth/models, queries plan quota, logs out, and runs interactive
// `agy acp --login` on another Pi Roam machine through `MachineHost` (never using server-local paths).

import type { Context } from "@earendil-works/pi-roam/v1";
import type { RemoteTerminal } from "@earendil-works/pi-roam/v1/server";
import type { MachineHost } from "@earendil-works/pi-roam/v1/server/environments";
import type { AuthMethod, ConfigSnapshot, ProfileMode, SelectOption } from "../contract.ts";
import { validateGoogleLoginUrl, validateProxyUrl } from "./auth.ts";
import { isSupportedAgyVersion, redactText } from "./protocol.ts";
import { type FetchUsageResult, parseAgyUsageOutput } from "./usage.ts";

const ISOLATED_APP_DATA_DIR_NAME = "antigravity-acp";
const REMOTE_EXEC_TIMEOUT_MS = 20_000;
const LOGIN_START_TIMEOUT_MS = 30_000;
const LOGIN_FINISH_TIMEOUT_MS = 60_000;

export interface RemoteDeviceOptions {
	readonly authMethod: AuthMethod;
	readonly profileMode: ProfileMode;
	readonly proxyUrl: string;
	readonly binaryPath: string;
	readonly sandbox: boolean;
}

function joinRemote(host: Pick<MachineHost, "platform">, ...parts: readonly string[]): string {
	const sep = host.platform === "windows" ? "\\" : "/";
	const cleaned = parts
		.map((part, i) => {
			if (!part) return "";
			if (i === 0) return part.replace(/[\\/]+$/, "");
			return part.replace(/^[\\/]+|[\\/]+$/g, "");
		})
		.filter(Boolean);
	return cleaned.join(sep) || (host.platform === "windows" ? "" : "/");
}

function dirnameRemote(host: Pick<MachineHost, "platform">, p: string): string {
	const trimmed = p.replace(/[\\/]+$/, "");
	const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	if (idx <= 0) return host.platform === "windows" ? trimmed : "/";
	return trimmed.slice(0, idx);
}

/**
 * Computes the isolated Antigravity profile directory on a remote device.
 * Sits beside Pi Roam's uploads directory (never inside `hidden`), or falls back to `<home>/.pi-roam-antigravity-acp`.
 */
export function remoteProfileDir(host: Pick<MachineHost, "platform" | "home" | "uploads">): string {
	if (host.uploads) {
		const parent = dirnameRemote(host, host.uploads);
		if (parent && parent !== "/") {
			return joinRemote(host, parent, ISOLATED_APP_DATA_DIR_NAME);
		}
	}
	return joinRemote(host, host.home, ".pi-roam-antigravity-acp");
}

export function buildRemoteEnv(opts: RemoteDeviceOptions, profileDir: string): Record<string, string> {
	const env: Record<string, string> = {
		AGY_CLI_DISABLE_AUTO_UPDATE: "true",
		PYTHONUNBUFFERED: "1",
	};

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

	if (opts.profileMode === "isolated" && profileDir) {
		env.GEMINI_HOME = profileDir;
		env.AGY_ACP_FORCE_FILE_STORAGE = "1";
		env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
		if (opts.authMethod === "oauth-personal") {
			env.SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";
		}
	}
	return env;
}

export function buildRemoteExtraArgs(opts: RemoteDeviceOptions, profileDir: string): string[] {
	if (opts.profileMode === "isolated" && profileDir) {
		return ["--gemini-dir", profileDir, "--app-data-dir", ISOLATED_APP_DATA_DIR_NAME];
	}
	return [];
}

export function buildRemoteLaunchArgv(resolvedBinary: string, opts: RemoteDeviceOptions, profileDir: string): string[] {
	return [resolvedBinary, "acp", ...buildRemoteExtraArgs(opts, profileDir), ...(opts.sandbox ? ["--sandbox"] : [])];
}

function stripAnsi(text: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escape sequences from PTY output
	return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
}

function shellQuotePosix(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

async function execCapture(
	host: MachineHost,
	command: string | readonly string[],
	options: { cwd?: string; env?: Record<string, string>; timeout?: number; inheritEnv?: boolean },
	ctx: Context,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	let stdout = "";
	let stderr = "";
	const res = await host.env.exec(
		command,
		{
			cwd: options.cwd ?? host.home,
			env: options.env,
			inheritEnv: options.inheritEnv ?? true,
			timeout: options.timeout ?? REMOTE_EXEC_TIMEOUT_MS,
			onOutput: (text, _c, info) => {
				if (info.stream === "stderr") stderr += text;
				else stdout += text;
			},
		},
		ctx,
	);
	if (!res.ok) {
		throw new Error(redactText(res.error.message));
	}
	return { exitCode: res.value.exitCode, stdout, stderr };
}

export async function resolveRemoteAgyBinary(
	host: MachineHost,
	opts: RemoteDeviceOptions,
	ctx: Context,
): Promise<{ binary?: string; error?: string }> {
	const custom = opts.binaryPath.trim();
	if (custom) {
		const expanded =
			custom.startsWith("~/") || custom === "~" ? joinRemote(host, host.home, custom.slice(2)) : custom;
		const exists = await host.env.exists(expanded, ctx);
		if (exists.ok && exists.value) return { binary: expanded };
		return { error: `Custom agy binary not found on remote device: ${expanded}` };
	}

	if (host.platform === "windows") {
		const res = await execCapture(host, ["where", "agy"], {}, ctx).catch(() => undefined);
		const first = res?.stdout
			.split(/\r?\n/)
			.map((s) => s.trim())
			.find(Boolean);
		if (first) return { binary: first };
		return { error: "Antigravity CLI (`agy`) was not found on PATH on this Windows device." };
	}

	const probe = await execCapture(
		host,
		'command -v agy 2>/dev/null || ([ -x "$HOME/.local/bin/agy" ] && printf %s "$HOME/.local/bin/agy")',
		{},
		ctx,
	).catch(() => undefined);
	const found = probe?.stdout.trim().split(/\r?\n/).find(Boolean);
	if (found) return { binary: found };
	return { error: "Antigravity CLI (`agy`) was not found on PATH or ~/.local/bin/agy on this device." };
}

function parseRemoteModelsText(raw: string): SelectOption[] {
	const out: SelectOption[] = [];
	const seen = new Set<string>();
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || /^(available|models|name|id|---)/i.test(trimmed)) continue;
		const first = trimmed.split(/\s+/)[0]?.replace(/^[-*]\s*/, "");
		if (!first || seen.has(first)) continue;
		seen.add(first);
		const name = trimmed.length > first.length ? trimmed : first;
		out.push({ value: first, name });
	}
	return out;
}

export interface RemoteProbeResult {
	readonly status: ConfigSnapshot["status"];
	readonly statusDetail: string;
	readonly agentVersion: string;
	readonly resolvedBinary: string;
	readonly profileDir: string;
	readonly models: readonly SelectOption[];
	readonly thinkingOptions: readonly SelectOption[];
	readonly modes: readonly SelectOption[];
}

export async function probeRemoteAgy(
	host: MachineHost,
	opts: RemoteDeviceOptions,
	ctx: Context,
): Promise<RemoteProbeResult> {
	const profileDir = opts.profileMode === "isolated" ? remoteProfileDir(host) : "";
	const resolved = await resolveRemoteAgyBinary(host, opts, ctx);
	if (!resolved.binary) {
		return {
			status: "missing",
			statusDetail: resolved.error ?? "Antigravity CLI (`agy`) was not found on this device.",
			agentVersion: "",
			resolvedBinary: "",
			profileDir,
			models: [],
			thinkingOptions: [],
			modes: [],
		};
	}

	const binary = resolved.binary;
	const env = buildRemoteEnv(opts, profileDir);

	let agentVersion = "";
	try {
		const ver = await execCapture(host, [binary, "--version"], { env }, ctx);
		if (ver.exitCode === 0) {
			agentVersion = ver.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
		}
	} catch {
		// Continue to auth check even if --version fails.
	}

	if (agentVersion && !isSupportedAgyVersion(agentVersion)) {
		return {
			status: "error",
			statusDetail: `agy ${agentVersion} is too old; please upgrade to agy 1.5.1 or newer.`,
			agentVersion,
			resolvedBinary: binary,
			profileDir,
			models: [],
			thinkingOptions: [],
			modes: [],
		};
	}

	// Verify credentials & fetch models via non-interactive `agy models` on the remote device.
	const modelsRes = await execCapture(host, [binary, "models"], { env }, ctx).catch((err) => ({
		exitCode: 1,
		stdout: "",
		stderr: err instanceof Error ? err.message : String(err),
	}));

	if (modelsRes.exitCode !== 0) {
		const combined = redactText(`${modelsRes.stderr}\n${modelsRes.stdout}`.trim()).slice(-300);
		const needsAuth = /sign\s*in|log\s*in|not authenticated|authentication required/i.test(combined);
		// Also double-check isolated app-data dir existence when auth check fails.
		if (opts.profileMode === "isolated" && profileDir) {
			const appData = joinRemote(host, profileDir, ISOLATED_APP_DATA_DIR_NAME);
			const exists = await host.env.exists(appData, ctx);
			if (!exists.ok || !exists.value) {
				return {
					status: "auth_required",
					statusDetail: "Sign in with Google on this device to get started.",
					agentVersion,
					resolvedBinary: binary,
					profileDir,
					models: [],
					thinkingOptions: [],
					modes: [],
				};
			}
		}
		return {
			status: needsAuth ? "auth_required" : "error",
			statusDetail: combined || `agy exited with code ${modelsRes.exitCode}`,
			agentVersion,
			resolvedBinary: binary,
			profileDir,
			models: [],
			thinkingOptions: [],
			modes: [],
		};
	}

	return {
		status: "ready",
		statusDetail: "",
		agentVersion,
		resolvedBinary: binary,
		profileDir,
		models: parseRemoteModelsText(modelsRes.stdout),
		thinkingOptions: [],
		modes: [
			{ value: "default", name: "Default" },
			{ value: "accept-edits", name: "Accept edits" },
			{ value: "auto", name: "Auto" },
		],
	};
}

export async function fetchRemoteAgyUsage(
	host: MachineHost,
	opts: RemoteDeviceOptions,
	ctx: Context,
): Promise<FetchUsageResult> {
	if (opts.authMethod !== "oauth-personal") {
		return { status: "unsupported", planName: "", groups: [], error: "" };
	}

	const profileDir = opts.profileMode === "isolated" ? remoteProfileDir(host) : "";
	const resolved = await resolveRemoteAgyBinary(host, opts, ctx);
	if (!resolved.binary) {
		return {
			status: "error",
			planName: "",
			groups: [],
			error: resolved.error ?? "Antigravity CLI (`agy`) was not found on this device.",
		};
	}

	const env = buildRemoteEnv(opts, profileDir);
	if (opts.profileMode === "isolated" && profileDir && host.platform === "posix") {
		const appData = joinRemote(host, profileDir, ISOLATED_APP_DATA_DIR_NAME);
		const exists = await host.env.exists(appData, ctx);
		if (!exists.ok || !exists.value) {
			return {
				status: "error",
				planName: "",
				groups: [],
				error: "Please sign in with Google on this device first to view plan quota.",
			};
		}
		const script = [
			'base="$TMPDIR"; [ -n "$base" ] || base=/tmp',
			'tmp=$(mktemp -d "$base/pi-roam-agy-usage-XXXXXX") || exit 1',
			"trap 'rm -rf \"$tmp\"' EXIT",
			'mkdir -p "$tmp/.gemini"',
			`ln -s ${shellQuotePosix(appData)} "$tmp/.gemini/antigravity-cli"`,
			`HOME="$tmp" ${shellQuotePosix(resolved.binary)} usage --json`,
		].join("\n");
		try {
			const res = await execCapture(host, script, { env }, ctx);
			if (res.exitCode !== 0) {
				const detail = redactText((res.stderr || res.stdout).trim()).slice(-300);
				return { status: "error", planName: "", groups: [], error: detail || `agy usage failed (${res.exitCode})` };
			}
			const parsed = parseAgyUsageOutput(res.stdout);
			return { status: "ready", planName: parsed.planName, groups: parsed.groups, error: "" };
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
		const res = await execCapture(host, [resolved.binary, "usage", "--json"], { env }, ctx);
		if (res.exitCode !== 0) {
			const detail = redactText((res.stderr || res.stdout).trim()).slice(-300);
			return { status: "error", planName: "", groups: [], error: detail || `agy usage failed (${res.exitCode})` };
		}
		const parsed = parseAgyUsageOutput(res.stdout);
		return { status: "ready", planName: parsed.planName, groups: parsed.groups, error: "" };
	} catch (error) {
		return {
			status: "error",
			planName: "",
			groups: [],
			error: redactText(error instanceof Error ? error.message : String(error)),
		};
	}
}

export async function logoutRemoteAgy(host: MachineHost, opts: RemoteDeviceOptions, ctx: Context): Promise<void> {
	if (opts.profileMode === "system") {
		throw new Error("System profile mode uses ~/.gemini on this device. Run `agy logout` in that device's terminal.");
	}
	const profileDir = remoteProfileDir(host);
	const targets = [
		joinRemote(host, profileDir, ISOLATED_APP_DATA_DIR_NAME),
		joinRemote(host, profileDir, "oauth_creds.json"),
		joinRemote(host, profileDir, "google_accounts.json"),
		joinRemote(host, profileDir, "mcp-oauth-tokens.json"),
	];
	for (const target of targets) {
		await host.env.remove(target, { recursive: true, force: true }, ctx).catch(() => {});
	}
}

/**
 * Runs `agy acp --login` inside a remote device's kept PTY terminal so users can complete Google sign-in
 * in-app for remote SSH/daemon devices just like on the local machine.
 */
export class RemoteTerminalLoginFlow {
	#terminal: RemoteTerminal | undefined;
	#expectedState: string | undefined;
	#outputTail = "";
	#closed = false;
	#exitPromise: Promise<number> | undefined;

	async start(
		host: MachineHost,
		opts: RemoteDeviceOptions,
		ctx: Context,
	): Promise<{ readonly url: string; readonly resolvedBinary: string; readonly profileDir: string }> {
		const profileDir = opts.profileMode === "isolated" ? remoteProfileDir(host) : "";
		const resolved = await resolveRemoteAgyBinary(host, opts, ctx);
		if (!resolved.binary) {
			throw new Error(resolved.error ?? "Antigravity CLI (`agy`) was not found on this device.");
		}
		if (!host.terminals) {
			const extra = buildRemoteExtraArgs(opts, profileDir).join(" ");
			throw new Error(
				`This remote device does not expose kept terminals for in-app sign-in. Run \`${resolved.binary} acp ${extra} --login\` on that device.`,
			);
		}
		if (opts.profileMode === "isolated" && profileDir) {
			await host.env.createDir(joinRemote(host, profileDir, ISOLATED_APP_DATA_DIR_NAME), { recursive: true }, ctx);
		}

		const env = buildRemoteEnv(opts, profileDir);
		const extraArgs = buildRemoteExtraArgs(opts, profileDir);
		const decoder = new TextDecoder();
		let onChunk: ((text: string) => void) | undefined;

		const cmd =
			host.platform === "posix"
				? `exec ${[resolved.binary, "acp", ...extraArgs, "--login"].map(shellQuotePosix).join(" ")}`
				: `${resolved.binary} acp ${extraArgs.join(" ")} --login`;

		let exitedResolve: ((code: number) => void) | undefined;
		this.#exitPromise = new Promise<number>((resolve) => {
			exitedResolve = resolve;
		});

		const term = await host.terminals.open({
			cwd: host.home,
			env: { ...env, TERM: "xterm-256color" },
			cols: 200,
			rows: 40,
			keep: { scope: "antigravity-acp-login", tag: `login-${Date.now()}` },
			onData: (bytes: Uint8Array) => {
				const text = stripAnsi(decoder.decode(bytes, { stream: true }));
				this.#outputTail = (this.#outputTail + text).slice(-8_192);
				onChunk?.(text);
			},
		});
		this.#terminal = term;
		term.write(new TextEncoder().encode(`${cmd}\r`));

		// Some RemoteTerminal implementations expose `exited`; handle gracefully.
		const maybeExited = (term as { exited?: Promise<number> }).exited;
		if (maybeExited) {
			void maybeExited.then(
				(code) => exitedResolve?.(code),
				() => exitedResolve?.(1),
			);
		}

		const validated = await new Promise<{ readonly url: string; readonly state: string }>((resolve, reject) => {
			let settled = false;
			let buffer = "";
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				reject(new Error("Timed out waiting for Google sign-in URL from remote `agy acp --login`."));
			}, LOGIN_START_TIMEOUT_MS);

			const inspect = () => {
				const match = buffer.match(/https:\/\/accounts\.google\.com\/\S+/);
				if (!match) return;
				try {
					const checked = validateGoogleLoginUrl(match[0]);
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					resolve(checked);
				} catch (err) {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					reject(err instanceof Error ? err : new Error(String(err)));
				}
			};

			onChunk = (chunk) => {
				buffer = (buffer + chunk).slice(-8_192);
				inspect();
			};
			if (this.#outputTail) {
				buffer = this.#outputTail;
				inspect();
			}
			void this.#exitPromise?.then((code) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				const detail = redactText(this.#outputTail.trim()).slice(-300);
				reject(new Error(detail || `Remote agy login exited early (code=${code}).`));
			});
		});

		this.#expectedState = validated.state;
		return { url: validated.url, resolvedBinary: resolved.binary, profileDir };
	}

	async submitCode(codeOrUrl: string): Promise<void> {
		if (this.#closed || !this.#terminal) {
			throw new Error("No active remote sign-in flow. Start sign-in again.");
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

		this.#terminal.write(new TextEncoder().encode(`${trimmed}\r`));

		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				reject(new Error("Timed out waiting for remote Google sign-in verification."));
			}, LOGIN_FINISH_TIMEOUT_MS);
		});

		const exitCode = this.#exitPromise ? await Promise.race([this.#exitPromise, timeout]) : 0;
		if (timer) clearTimeout(timer);
		this.cancel();
		if (exitCode !== 0) {
			const detail = redactText(this.#outputTail.trim()).slice(-300);
			throw new Error(detail || `Remote Google sign-in failed (exit code ${exitCode}).`);
		}
	}

	cancel(): void {
		this.#closed = true;
		const term = this.#terminal;
		this.#terminal = undefined;
		this.#expectedState = undefined;
		this.#exitPromise = undefined;
		try {
			term?.close();
		} catch {
			// Best-effort cleanup.
		}
	}
}
