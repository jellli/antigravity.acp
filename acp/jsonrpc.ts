// Minimal, bounded, O(n) line-delimited JSON-RPC 2.0 transport for ACP over stdio.

const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export class JsonRpcError extends Error {
	readonly code: number;
	readonly data: unknown;

	constructor(code: number, message: string, data?: unknown) {
		super(message);
		this.name = "JsonRpcError";
		this.code = code;
		this.data = data;
	}
}

interface PendingRequest {
	readonly resolve: (value: unknown) => void;
	readonly reject: (error: Error) => void;
	readonly timer: ReturnType<typeof setTimeout> | undefined;
}

export interface JsonRpcSessionOptions {
	readonly send: (line: string) => void;
	readonly onNotification: (method: string, params: unknown) => void;
	readonly onRequest: (method: string, params: unknown) => Promise<unknown>;
	readonly onOverflow?: () => void;
}

export class JsonRpcSession {
	readonly #opts: JsonRpcSessionOptions;
	readonly #pending = new Map<number, PendingRequest>();
	#nextId = 1;
	#chunks: string[] = [];
	#bufferedBytes = 0;
	#aborted = false;

	constructor(opts: JsonRpcSessionOptions) {
		this.#opts = opts;
	}

	feed(chunk: string): void {
		if (this.#aborted || chunk.length === 0) return;

		let start = 0;
		let nl = chunk.indexOf("\n", start);
		while (nl !== -1) {
			const part = chunk.slice(start, nl);
			const lineBytes = this.#bufferedBytes + Buffer.byteLength(part, "utf8");
			if (lineBytes > MAX_FRAME_BYTES) {
				this.#chunks = [];
				this.#bufferedBytes = 0;
				this.abortAll(new Error("ACP stdout frame exceeded 16 MiB limit"));
				this.#opts.onOverflow?.();
				return;
			}
			const rawLine = this.#chunks.length > 0 ? `${this.#chunks.join("")}${part}` : part;
			this.#chunks = [];
			this.#bufferedBytes = 0;

			const line = rawLine
				.replace(/^\uFEFF/, "")
				.replace(/\r$/, "")
				.trim();
			if (line.startsWith("{")) {
				this.#handleLine(line);
				if (this.#aborted) return;
			}
			start = nl + 1;
			nl = chunk.indexOf("\n", start);
		}

		if (start < chunk.length) {
			const tail = start === 0 ? chunk : chunk.slice(start);
			this.#bufferedBytes += Buffer.byteLength(tail, "utf8");
			if (this.#bufferedBytes > MAX_FRAME_BYTES) {
				this.#chunks = [];
				this.#bufferedBytes = 0;
				this.abortAll(new Error("ACP stdout frame exceeded 16 MiB limit"));
				this.#opts.onOverflow?.();
				return;
			}
			this.#chunks.push(tail);
		}
	}

	request<T = unknown>(method: string, params: unknown, timeoutMs: number): Promise<T> {
		if (this.#aborted) {
			return Promise.reject(new Error(`ACP session closed before ${method}`));
		}
		const id = this.#nextId++;
		return new Promise<T>((resolve, reject) => {
			const timer =
				timeoutMs > 0
					? setTimeout(() => {
							this.#pending.delete(id);
							reject(new Error(`ACP request ${method} timed out after ${timeoutMs}ms`));
						}, timeoutMs)
					: undefined;
			this.#pending.set(id, {
				resolve: (value) => resolve(value as T),
				reject,
				timer,
			});
			this.#opts.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
		});
	}

	notify(method: string, params: unknown): void {
		if (this.#aborted) return;
		this.#opts.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
	}

	abortAll(error: Error): void {
		if (this.#aborted) return;
		this.#aborted = true;
		this.#chunks = [];
		this.#bufferedBytes = 0;
		for (const pending of this.#pending.values()) {
			if (pending.timer) clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.#pending.clear();
	}

	#handleLine(line: string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			// Ignore non-JSON banner lines printed by the CLI before/during startup.
			return;
		}
		if (typeof parsed !== "object" || parsed === null) return;
		const msg = parsed as {
			id?: unknown;
			method?: unknown;
			params?: unknown;
			result?: unknown;
			error?: { code?: unknown; message?: unknown; data?: unknown };
		};

		// Response to one of our outgoing requests.
		if (msg.method === undefined && typeof msg.id === "number") {
			const pending = this.#pending.get(msg.id);
			if (!pending) return;
			this.#pending.delete(msg.id);
			if (pending.timer) clearTimeout(pending.timer);
			if (msg.error && typeof msg.error === "object") {
				const code = typeof msg.error.code === "number" ? msg.error.code : -32603;
				const message = typeof msg.error.message === "string" ? msg.error.message : "ACP request failed";
				pending.reject(new JsonRpcError(code, message, msg.error.data));
			} else {
				pending.resolve(msg.result);
			}
			return;
		}

		// Incoming request from agent (e.g. session/request_permission).
		if (typeof msg.method === "string" && (typeof msg.id === "number" || typeof msg.id === "string")) {
			const id = msg.id;
			void this.#opts
				.onRequest(msg.method, msg.params)
				.then((result) => {
					if (this.#aborted) return;
					this.#opts.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
				})
				.catch((error: unknown) => {
					if (this.#aborted) return;
					const code = error instanceof JsonRpcError ? error.code : -32603;
					const message = error instanceof Error ? error.message : String(error);
					this.#opts.send(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
				});
			return;
		}

		// Incoming notification from agent (e.g. session/update).
		if (typeof msg.method === "string") {
			try {
				this.#opts.onNotification(msg.method, msg.params);
			} catch {
				// Isolate synchronous notification handler errors so subsequent lines in the same chunk still parse.
			}
		}
	}
}
