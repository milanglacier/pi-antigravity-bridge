import { randomUUID } from "node:crypto";
import type { Tool } from "@earendil-works/pi-ai";
import { ensureManagedAgent, MANAGED_AGENT_NAME } from "./acp/agent-file.ts";
import type { Env } from "./acp/binary.ts";
import { AcpConnection, abortError } from "./acp/connection.ts";
import {
	type AcpAvailableModel,
	type AcpConfigOption,
	type AcpContentBlock,
	type AcpMcpServer,
	type AcpPermissionRequest,
	type AcpPromptResult,
	type AcpSessionNotification,
	type AcpSessionResult,
	isAcpConfigOptionList,
	isAcpPromptUsage,
	isAcpSessionResult,
	isRecord,
} from "./acp/protocol.ts";
import type { ModelSelection } from "./catalog.ts";
import { AGY_NOT_FOUND, agyEnv, geminiDir, IDLE_TIMEOUT_MS } from "./config.ts";
import { type FileReader, fileReader, HISTORY_TOOL, HISTORY_TOOL_DECLARATION, needsHistoryTool, readHistoryFile } from "./mcp/history.ts";
import { limitToolResult } from "./mcp/limit.ts";
import { mcpToolName, toMcpInputSchema } from "./mcp/schema.ts";
import { MCP_SERVER_NAME, type McpCall, McpServer, type McpToolResult, modelToolName } from "./mcp/server.ts";
import { sha256 } from "./text.ts";
import { CacheShare, TurnUsage } from "./usage.ts";

/** `agy` fails an MCP call after 180 s. A held call is given up a little before that. */
export const HOLD_LIMIT_MS = 165_000;

export type TurnEvent =
	| { type: "thinking"; text: string }
	| { type: "text"; text: string }
	| { type: "toolCall"; call: HeldCall }
	| { type: "end"; result: AcpPromptResult }
	| { type: "error"; error: Error };

/** A tool call from `agy` that waits for Pi to run the tool. */
export interface HeldCall {
	id: string;
	/** Pi's tool name. */
	name: string;
	arguments: Record<string, unknown>;
	settle(result: McpToolResult): void;
}

class EventQueue<T> {
	private readonly items: T[] = [];
	private waiter?: (item: T) => void;

	push(item: T): void {
		const waiter = this.waiter;
		this.waiter = undefined;
		if (waiter) waiter(item);
		else this.items.push(item);
	}

	next(signal?: AbortSignal): Promise<T> {
		const item = this.items.shift();
		if (item !== undefined) return Promise.resolve(item);
		return new Promise((resolve, reject) => {
			if (signal?.aborted) {
				reject(abortError(signal));
				return;
			}
			const onAbort = () => {
				this.waiter = undefined;
				reject(abortError(signal));
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			this.waiter = (value) => {
				signal?.removeEventListener("abort", onAbort);
				resolve(value);
			};
		});
	}
}

/** One `session/prompt` and its steering prompts, until the model stops. */
export class ActiveTurn {
	readonly events = new EventQueue<TurnEvent>();
	readonly usage: TurnUsage;
	held?: HeldCall;
	private latestPrompt = 0;
	private isFinished = false;
	private resolveDone!: () => void;
	/** Settles when the turn has ended. */
	readonly done = new Promise<void>((resolve) => {
		this.resolveDone = resolve;
	});

	constructor(share: CacheShare) {
		this.usage = new TurnUsage(share);
	}

	get finished(): boolean {
		return this.isFinished;
	}

	/** End the turn with an event for whoever reads it next. */
	finish(event: Extract<TurnEvent, { type: "end" | "error" }>): void {
		if (this.isFinished) return;
		this.isFinished = true;
		this.events.push(event);
		this.resolveDone();
	}

	/**
	 * Follow a prompt request. A steering prompt sent while a turn runs makes
	 * `agy` answer the earlier request with `end_turn` at once, so only the
	 * newest request reports how the turn really ended. Each request reports
	 * the usage of its own model calls.
	 */
	track(prompt: Promise<unknown>): void {
		const id = ++this.latestPrompt;
		prompt.then(
			(result) => {
				if (isRecord(result) && isAcpPromptUsage(result.usage)) this.usage.addResult(result.usage);
				if (id !== this.latestPrompt) return;
				const stopReason = isRecord(result) && typeof result.stopReason === "string" ? result.stopReason : "end_turn";
				this.finish({ type: "end", result: { ...(isRecord(result) ? result : {}), stopReason } });
			},
			(error: unknown) => {
				if (id !== this.latestPrompt) return;
				this.finish({ type: "error", error: error instanceof Error ? error : new Error(String(error)) });
			},
		);
	}
}

export interface SessionSetup {
	cwd: string;
	/** Pi tools served to the session. Without Pi's read tool, the bridge's history tool is served too. */
	tools: readonly Tool[];
}

/** An `agy` session loaded in the running process. */
export class AgySession {
	readonly id: string;
	/**
	 * Hash of the latest Pi instructions that this session's conversation
	 * holds. Instructions travel in prompts, so a new session has none until
	 * its first prompt, and a copy holds those of the session it was copied from.
	 */
	instructionsHash?: string;
	readonly toolsHash: string;
	readonly routeId: string;
	/** MCP tool name to Pi tool name. */
	readonly toolNames: Map<string, string>;
	/** The tool the model reads saved files with. */
	readonly reader: FileReader;
	/** The Pi session that uses this session, if any. */
	owner?: string;
	configOptions: AcpConfigOption[];
	availableModels: AcpAvailableModel[];
	selection?: ModelSelection;
	turn?: ActiveTurn;
	/** Context tokens `agy` reported after the latest model response. */
	usedTokens?: number;
	/** Calls given up after the hold limit; their results arrive in a later prompt. */
	readonly detached = new Map<string, HeldCall>();

	constructor(id: string, setup: SessionSetup, route: { routeId: string; toolNames: Map<string, string> }, result: AcpSessionResult) {
		this.id = id;
		this.toolsHash = toolsHash(setup.tools);
		this.routeId = route.routeId;
		this.toolNames = route.toolNames;
		this.reader = fileReader(setup.tools);
		this.configOptions = result.configOptions ?? [];
		this.availableModels = result.models?.availableModels ?? [];
	}
}

export function instructionsHash(instructions: string): string {
	return sha256(instructions);
}

export function toolsHash(tools: readonly Tool[]): string {
	return sha256(JSON.stringify(tools.map((tool) => [tool.name, tool.description, toMcpInputSchema(tool.parameters)])));
}

export interface RuntimeOptions {
	binary: () => string | undefined;
	env: () => Env;
	idleTimeoutMs?: number;
	holdLimitMs?: number;
	/** Directory for files that prompts and tool results point to. The history tool reads only from here. */
	fileDir: () => string;
}

/**
 * Owns the one long-lived `agy acp` process, the MCP server that serves Pi's
 * tools to it, and the `agy` sessions loaded in it. The process starts on the
 * first Antigravity turn and stops when idle, on model switch, and on
 * shutdown.
 */
export class AgyRuntime {
	private connection?: AcpConnection;
	private starting?: Promise<AcpConnection>;
	private readonly mcp = new McpServer();
	private readonly sessions = new Map<string, AgySession>();
	/** The session each Pi session continues, by Pi session id. */
	private readonly current = new Map<string, AgySession>();
	private idleTimer?: ReturnType<typeof setTimeout>;
	private readonly options: RuntimeOptions;
	private readonly cacheShare = new CacheShare();

	constructor(options: RuntimeOptions) {
		this.options = options;
	}

	get pid(): number | undefined {
		return this.connection?.alive ? this.connection.pid : undefined;
	}

	loaded(sessionId: string): AgySession | undefined {
		return this.sessions.get(sessionId);
	}

	/** Sessions with a turn in progress. */
	private activeSessions(): AgySession[] {
		return [...this.sessions.values()].filter((session) => session.turn && !session.turn.finished);
	}

	private async connect(signal?: AbortSignal): Promise<AcpConnection> {
		if (this.connection?.alive) return this.connection;
		this.starting ??= this.start().finally(() => {
			this.starting = undefined;
		});
		const connection = await this.starting;
		signal?.throwIfAborted();
		return connection;
	}

	private async start(): Promise<AcpConnection> {
		const binary = this.options.binary();
		if (!binary) throw new Error(AGY_NOT_FOUND);
		const env = this.options.env();
		ensureManagedAgent(geminiDir(env));
		await this.mcp.start();
		// A custom agent sees MCP servers from ACP only when each session runs in its own worker.
		const args = [
			"acp",
			"--agent",
			MANAGED_AGENT_NAME,
			"--process-per-session",
			"--disable-telemetry",
		];
		const connection = new AcpConnection(binary, args, agyEnv(env), {
			onSessionUpdate: (notification) => this.onSessionUpdate(notification),
			onPermissionRequest: async (request) => this.onPermissionRequest(request),
			onExit: (error) => this.onExit(connection, error),
		});
		try {
			await connection.initialize();
		} catch (error) {
			await connection.close();
			throw error;
		}
		this.connection = connection;
		return connection;
	}

	private onExit(connection: AcpConnection, error: Error): void {
		if (this.connection !== connection) return;
		this.connection = undefined;
		for (const session of this.sessions.values()) this.dropSession(session, error);
		this.sessions.clear();
		this.current.clear();
	}

	private dropSession(session: AgySession, error: Error): void {
		this.mcp.removeRoute(session.routeId);
		const turn = session.turn;
		if (turn && !turn.finished) {
			turn.held?.settle({ content: [{ type: "text", text: "Cancelled." }], isError: true });
			turn.finish({ type: "error", error });
		}
	}

	/** Stop the process and forget every loaded session. */
	async stop(): Promise<void> {
		this.clearIdle();
		const connection = this.connection ?? (await this.starting?.catch(() => undefined));
		this.connection = undefined;
		for (const session of this.sessions.values()) this.dropSession(session, new Error("The agy process was stopped"));
		this.sessions.clear();
		this.current.clear();
		if (connection) await connection.close();
	}

	async dispose(): Promise<void> {
		await this.stop();
		await this.mcp.stop();
	}

	/** Restart the idle countdown; it only runs while no turn is in progress. */
	scheduleIdle(): void {
		this.clearIdle();
		if (!this.connection || this.activeSessions().length > 0) return;
		this.idleTimer = setTimeout(() => {
			if (this.activeSessions().length === 0) void this.stop();
		}, this.options.idleTimeoutMs ?? IDLE_TIMEOUT_MS);
		this.idleTimer.unref();
	}

	private clearIdle(): void {
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
	}

	private mcpServers(
		setup: SessionSetup,
		toolNames: Map<string, string>,
	): { servers: AcpMcpServer[]; routeId: string; bind: (session: AgySession) => void } {
		let session: AgySession | undefined;
		const bind = (value: AgySession) => {
			session = value;
		};
		const declarations = setup.tools.map((tool) => {
			const name = mcpToolName(tool.name);
			toolNames.set(name, tool.name);
			return { name, description: tool.description, inputSchema: toMcpInputSchema(tool.parameters) };
		});
		const history = needsHistoryTool(setup.tools);
		if (history) declarations.push(HISTORY_TOOL_DECLARATION);
		const route = this.mcp.addRoute({
			tools: () => declarations,
			call: (call) => {
				if (history && call.name === HISTORY_TOOL) return Promise.resolve(readHistoryFile(this.options.fileDir(), call.arguments));
				if (session) return this.onToolCall(session, call);
				return Promise.resolve({ content: [{ type: "text", text: "Unknown session." }], isError: true });
			},
		});
		return {
			servers: [{ type: "http", name: MCP_SERVER_NAME, url: route.url, headers: [] }],
			routeId: route.id,
			bind,
		};
	}

	private async openSession(
		method: "session/new" | "session/resume" | "session/fork",
		params: Record<string, unknown>,
		setup: SessionSetup,
		signal?: AbortSignal,
	): Promise<AgySession> {
		const connection = await this.connect(signal);
		this.clearIdle();
		const toolNames = new Map<string, string>();
		const { servers, routeId, bind } = this.mcpServers(setup, toolNames);
		const request = { ...params, cwd: setup.cwd, mcpServers: servers };
		let result: unknown;
		try {
			result = await connection.request(method, request, { signal, timeoutMs: 120_000 });
		} catch (error) {
			this.mcp.removeRoute(routeId);
			this.scheduleIdle();
			throw error;
		}
		const sessionResult: AcpSessionResult = isAcpSessionResult(result) ? result : {};
		const id = sessionResult.sessionId ?? (typeof params.sessionId === "string" && method === "session/resume" ? params.sessionId : undefined);
		if (!id) throw new Error(`agy returned no session id for ${method}`);
		const session = new AgySession(id, setup, { routeId, toolNames }, sessionResult);
		bind(session);
		this.sessions.set(id, session);
		return session;
	}

	newSession(setup: SessionSetup, signal?: AbortSignal): Promise<AgySession> {
		return this.openSession("session/new", {}, setup, signal);
	}

	/** Load a session from an earlier process. A session is resumed at most once per process. */
	async resumeSession(sessionId: string, setup: SessionSetup, signal?: AbortSignal): Promise<AgySession> {
		const loaded = this.sessions.get(sessionId);
		if (loaded) return loaded;
		return this.openSession("session/resume", { sessionId }, setup, signal);
	}

	/** Copy a session at its current end. The first fork in an `agy` process fails once, so retry. */
	async forkSession(sourceId: string, setup: SessionSetup, signal?: AbortSignal): Promise<AgySession> {
		try {
			return await this.openSession("session/fork", { sessionId: sourceId }, setup, signal);
		} catch (error) {
			signal?.throwIfAborted();
			if (!this.connection?.alive) throw error;
			await new Promise((resolve) => setTimeout(resolve, 300));
			return this.openSession("session/fork", { sessionId: sourceId }, setup, signal);
		}
	}

	/** Stop the session's turn and unload it from `agy`. A closed session can be resumed later. */
	async closeSession(session: AgySession): Promise<void> {
		await this.cancelAndWait(session);
		if (this.sessions.get(session.id) !== session) return;
		this.sessions.delete(session.id);
		this.mcp.removeRoute(session.routeId);
		await this.connection?.request("session/close", { sessionId: session.id }, { timeoutMs: 10_000 }).catch(() => undefined);
		this.scheduleIdle();
	}

	/**
	 * Make `session` the one that the Pi session `owner` continues, and close
	 * the sessions it used before. Each loaded session keeps an `agy` worker
	 * process, so sessions left behind by a replay or a copy must not pile up.
	 */
	use(session: AgySession, owner: string): void {
		session.owner = owner;
		this.current.set(owner, session);
		for (const other of this.sessions.values()) {
			if (other !== session && other.owner === owner) void this.retire(other, owner);
		}
	}

	private async retire(session: AgySession, owner: string): Promise<void> {
		await this.cancelAndWait(session);
		// The Pi session may have gone back to this session in the meantime.
		if (this.current.get(owner) !== session) await this.closeSession(session);
	}

	/** Close every session that the Pi session `owner` uses. */
	async release(owner: string): Promise<void> {
		this.current.delete(owner);
		const owned = [...this.sessions.values()].filter((session) => session.owner === owner);
		await Promise.all(owned.map((session) => this.closeSession(session)));
	}

	/** Number of sessions loaded in the running process. */
	get loadedCount(): number {
		return this.sessions.size;
	}

	/** Point the session at a model and thinking level, if it is not there already. */
	async selectModel(session: AgySession, selection: ModelSelection, signal?: AbortSignal): Promise<void> {
		const connection = await this.connect(signal);
		const set = async (configId: string, value: string) => {
			const result = await connection.request(
				"session/set_config_option",
				{ sessionId: session.id, configId, value },
				{ signal, timeoutMs: 30_000 },
			);
			if (isRecord(result) && isAcpConfigOptionList(result.configOptions)) {
				session.configOptions = result.configOptions;
			}
		};
		const current = (id: string) => session.configOptions.find((option) => option.id === id)?.currentValue;
		if (current("model") !== selection.model) await set("model", selection.model);
		if (selection.thoughtLevel && current("thought_level") !== selection.thoughtLevel) {
			await set("thought_level", selection.thoughtLevel);
		}
		session.selection = selection;
	}

	/** Send a prompt that starts a new turn. */
	async prompt(session: AgySession, prompt: AcpContentBlock[], signal?: AbortSignal): Promise<ActiveTurn> {
		const connection = await this.connect(signal);
		this.clearIdle();
		const turn = new ActiveTurn(this.cacheShare);
		session.turn = turn;
		turn.track(connection.request("session/prompt", { sessionId: session.id, prompt }));
		return turn;
	}

	/** Add messages to a turn that is still running. */
	async steer(session: AgySession, prompt: AcpContentBlock[]): Promise<void> {
		const turn = session.turn;
		const connection = this.connection;
		if (!turn || turn.finished || !connection) throw new Error("No running turn to steer");
		turn.track(connection.request("session/prompt", { sessionId: session.id, prompt }));
	}

	/** Stop the running turn and wait briefly until `agy` has ended it. */
	async cancelAndWait(session: AgySession): Promise<void> {
		const turn = session.turn;
		if (!turn || turn.finished) return;
		this.cancel(session);
		await Promise.race([turn.done, new Promise((resolve) => setTimeout(resolve, 5_000).unref())]);
	}

	/** Stop the running turn. Its held tool call is answered as cancelled. */
	cancel(session: AgySession): void {
		const turn = session.turn;
		if (!turn || turn.finished) return;
		this.connection?.notify("session/cancel", { sessionId: session.id });
		const held = turn.held;
		turn.held = undefined;
		held?.settle({ content: [{ type: "text", text: "Cancelled." }], isError: true });
	}

	private onToolCall(session: AgySession, call: McpCall): Promise<McpToolResult> {
		const turn = session.turn;
		if (!turn || turn.finished) {
			return Promise.resolve({ content: [{ type: "text", text: "No turn is running." }], isError: true });
		}
		const name = session.toolNames.get(call.name) ?? call.name;
		return new Promise((resolve) => {
			let settled = false;
			const held: HeldCall = {
				id: `agy_${randomUUID().replaceAll("-", "")}`,
				name,
				arguments: call.arguments,
				settle: (result) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					if (turn.held === held) turn.held = undefined;
					resolve(this.limitResult(session, result));
				},
			};
			// Pi runs the tool after the turn has yielded; give the call up before agy's own limit.
			const timer = setTimeout(() => {
				if (settled) return;
				session.detached.set(held.id, held);
				this.cancel(session);
				void turn.done.then(() => this.scheduleIdle());
			}, this.options.holdLimitMs ?? HOLD_LIMIT_MS);
			timer.unref();
			call.signal.addEventListener("abort", () => held.settle({ content: [], isError: true }), { once: true });
			turn.held = held;
			turn.events.push({ type: "toolCall", call: held });
		});
	}

	private limitResult(session: AgySession, result: McpToolResult): McpToolResult {
		try {
			return limitToolResult(result, { dir: this.options.fileDir(), reader: session.reader });
		} catch {
			// The full text could not be saved; agy then cuts the result on its own.
			return result;
		}
	}

	private onSessionUpdate(notification: AcpSessionNotification): void {
		const session = this.sessions.get(notification.sessionId);
		const update = notification.update;
		const turn = session?.turn;
		if (update.sessionUpdate === "usage_update" && "used" in update && typeof update.used === "number" && session) {
			// A new session reports an empty context once; that is not a model call.
			if (turn && !turn.finished && update.used > 0) turn.usage.addCall(update.used, session.usedTokens);
			session.usedTokens = update.used;
		}
		if (!turn || turn.finished) return;
		const text =
			"content" in update && isRecord(update.content) && typeof update.content.text === "string"
				? update.content.text
				: undefined;
		if (update.sessionUpdate === "agent_message_chunk" && text) turn.events.push({ type: "text", text });
		else if (update.sessionUpdate === "agent_thought_chunk" && text) turn.events.push({ type: "thinking", text });
	}

	/** Pi approves its own tools before running them, so `agy` may call them. Nothing else runs. */
	private onPermissionRequest(request: AcpPermissionRequest): string | undefined {
		const name = request.toolCall?.name ?? request.toolCall?.title ?? "";
		const ours = name.includes(modelToolName(""));
		const option = request.options.find((candidate) =>
			ours ? candidate.kind === "allow_once" || candidate.optionId === "allow" : candidate.kind === "reject_once",
		);
		return option?.optionId;
	}
}
