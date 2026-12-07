import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { type Env, killProcessTree, spawnAgy } from "./binary.ts";
import {
	type AcpInitializeResult,
	type AcpPermissionRequest,
	type AcpSessionNotification,
	isRecord,
	type JsonRpcError,
	type JsonRpcId,
	type JsonRpcMessage,
	NdjsonParser,
} from "./protocol.ts";

export class AcpError extends Error {
	readonly code: number;
	readonly data: unknown;

	constructor(method: string, error: JsonRpcError) {
		super(`${method} failed: ${error.message || `ACP error ${error.code}`}`);
		this.name = "AcpError";
		this.code = error.code;
		this.data = error.data;
	}
}

export interface AcpConnectionHandlers {
	/** `session/update` notifications. */
	onSessionUpdate?: (notification: AcpSessionNotification) => void;
	/** `session/request_permission` requests; resolve with the chosen option id, or undefined to cancel. */
	onPermissionRequest?: (request: AcpPermissionRequest) => Promise<string | undefined>;
	/** The process exited. */
	onExit?: (error: Error) => void;
}

export interface AcpRequestOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
}

interface PendingRequest {
	method: string;
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	cleanup: () => void;
}

export const CLIENT_NAME = "pi-antigravity-bridge";

/** One `agy acp` process and the JSON-RPC traffic on its stdio. */
export class AcpConnection {
	readonly child: ChildProcess;
	private readonly pending = new Map<JsonRpcId, PendingRequest>();
	private readonly stderrTail: string[] = [];
	private nextId = 1;
	private exitError?: Error;
	private initialized?: Promise<AcpInitializeResult>;
	readonly exited: Promise<void>;
	private readonly handlers: AcpConnectionHandlers;

	constructor(binary: string, args: readonly string[], env: Env, handlers: AcpConnectionHandlers = {}) {
		this.handlers = handlers;
		this.child = spawnAgy(binary, args, { env, stdio: ["pipe", "pipe", "pipe"] });
		const parser = new NdjsonParser((message) => this.handleMessage(message));
		const stdoutDecoder = new StringDecoder("utf8");
		this.child.stdout?.on("data", (chunk: Buffer) => parser.push(stdoutDecoder.write(chunk)));
		this.child.stdout?.on("end", () => {
			parser.push(stdoutDecoder.end());
			parser.flush();
		});
		const stderrDecoder = new StringDecoder("utf8");
		this.child.stderr?.on("data", (chunk: Buffer) => {
			for (const line of stderrDecoder.write(chunk).split(/\r?\n/u)) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				this.stderrTail.push(trimmed);
				if (this.stderrTail.length > 20) this.stderrTail.shift();
			}
		});
		// A write to a closed pipe surfaces through the exit handler below.
		this.child.stdin?.on("error", () => {});
		this.exited = new Promise((resolve) => {
			const finish = (error: Error) => {
				if (this.exitError) return;
				this.exitError = error;
				for (const request of this.pending.values()) {
					request.cleanup();
					request.reject(error);
				}
				this.pending.clear();
				this.handlers.onExit?.(error);
				resolve();
			};
			this.child.once("error", (error) => finish(new Error(`Could not start agy: ${error.message}`)));
			this.child.once("exit", (code, signal) => {
				const tail = this.stderrTail.length ? `: ${this.stderrTail.slice(-3).join(" | ")}` : "";
				finish(new Error(`agy exited (code ${code ?? "none"}, signal ${signal ?? "none"})${tail}`));
			});
		});
	}

	get alive(): boolean {
		return this.exitError === undefined;
	}

	get pid(): number | undefined {
		return this.child.pid;
	}

	initialize(signal?: AbortSignal): Promise<AcpInitializeResult> {
		this.initialized ??= this.request(
			"initialize",
			{
				protocolVersion: 1,
				clientCapabilities: {},
				clientInfo: { name: CLIENT_NAME, version: "0" },
			},
			{ timeoutMs: 30_000 },
		).then((result) => {
			if (!isRecord(result) || typeof result.protocolVersion !== "number") {
				throw new Error("agy returned an invalid initialize result");
			}
			return result as unknown as AcpInitializeResult;
		});
		this.initialized.catch(() => {
			this.initialized = undefined;
		});
		return signal ? raceAbort(this.initialized, signal) : this.initialized;
	}

	request(method: string, params: unknown, options: AcpRequestOptions = {}): Promise<unknown> {
		if (this.exitError) return Promise.reject(this.exitError);
		const { signal, timeoutMs } = options;
		if (signal?.aborted) return Promise.reject(abortError(signal));
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const onAbort = () => {
				this.pending.delete(id);
				cleanup();
				reject(abortError(signal));
			};
			const cleanup = () => {
				if (timer) clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			};
			if (timeoutMs) {
				timer = setTimeout(() => {
					this.pending.delete(id);
					cleanup();
					reject(new Error(`agy did not answer ${method} within ${Math.round(timeoutMs / 1000)} s`));
				}, timeoutMs);
			}
			signal?.addEventListener("abort", onAbort, { once: true });
			this.pending.set(id, { method, resolve, reject, cleanup });
			this.write({ jsonrpc: "2.0", id, method, params });
		});
	}

	notify(method: string, params: unknown): void {
		if (!this.exitError) this.write({ jsonrpc: "2.0", method, params });
	}

	/** Kill the process tree and wait until it has exited. */
	async close(): Promise<void> {
		killProcessTree(this.child);
		await this.exited;
	}

	private write(message: JsonRpcMessage): void {
		this.child.stdin?.write(`${JSON.stringify(message)}\n`);
	}

	private handleMessage(message: JsonRpcMessage): void {
		if ("method" in message) {
			if ("id" in message) void this.handleRequest(message.id, message.method, message.params);
			else if (message.method === "session/update" && isRecord(message.params)) {
				this.handlers.onSessionUpdate?.(message.params as unknown as AcpSessionNotification);
			}
			return;
		}
		if (message.id === null) return;
		const request = this.pending.get(message.id);
		if (!request) return;
		this.pending.delete(message.id);
		request.cleanup();
		if ("error" in message) request.reject(new AcpError(request.method, message.error));
		else request.resolve(message.result);
	}

	private async handleRequest(id: JsonRpcId, method: string, params: unknown): Promise<void> {
		if (method === "session/request_permission" && isRecord(params) && this.handlers.onPermissionRequest) {
			let optionId: string | undefined;
			try {
				optionId = await this.handlers.onPermissionRequest(params as unknown as AcpPermissionRequest);
			} catch {
				optionId = undefined;
			}
			const outcome = optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" };
			this.write({ jsonrpc: "2.0", id, result: { outcome } });
			return;
		}
		this.write({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not supported: ${method}` } });
	}
}

export function abortError(signal: AbortSignal | undefined): Error {
	const reason: unknown = signal?.reason;
	if (reason instanceof Error) return reason;
	const error = new Error("The request was aborted");
	error.name = "AbortError";
	return error;
}

export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(abortError(signal));
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(abortError(signal));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error instanceof Error ? error : new Error(String(error)));
			},
		);
	});
}
