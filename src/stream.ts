import { randomUUID } from "node:crypto";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	calculateCost,
	createAssistantMessageEventStream,
	getCurrentTools,
	type JsonObject,
	type Model,
	type SimpleStreamOptions,
	type StopReason,
	type Tool,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { type AcpContentBlock, type AcpPromptResult, isRecord } from "./acp/protocol.ts";
import type { BindingPlan, BindingRecord, BindingTracker } from "./bindings.ts";
import { providerThinkingLevel, selectModel } from "./catalog.ts";
import { LOGIN_HINT } from "./config.ts";
import { fileReader } from "./mcp/history.ts";
import { mcpToolName } from "./mcp/schema.ts";
import { modelToolName } from "./mcp/server.ts";
import { NoticeFilter, SIGN_IN_ERROR } from "./notices.ts";
import { type ActiveTurn, type AgyRuntime, type AgySession, instructionsHash, type SessionSetup, toolsHash } from "./runtime.ts";
import {
	agyInstructions,
	buildPrompt,
	type ConversationMessage,
	conversationMessages,
	type Entry,
	instructionsBlock,
	labeledEntry,
	type PromptOptions,
	prefixHashes,
	userEntry,
} from "./transcript.ts";

export interface StreamDeps {
	runtime: AgyRuntime;
	tracker: BindingTracker;
	/** Working directory for new `agy` sessions of a Pi session. */
	cwd: (piSessionId: string | undefined) => string;
	/** Directory for files that replayed history refers to. */
	fileDir: () => string;
}

function emptyUsage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** The name the model sees for a Pi tool. */
function modelName(piToolName: string): string {
	return modelToolName(mcpToolName(piToolName));
}

const REPLAY_HEADER =
	"[Conversation history]\n" +
	"This conversation continues from an earlier session. Its history so far follows, oldest first. " +
	"Messages are marked [user], [assistant], [tool call] and [tool result]. " +
	"The tool calls in it already ran; do not run them again unless asked.\n\n";
const REPLAY_SEPARATOR = "[End of history]\n\n";
const REPLAY_FOOTER =
	"\n\nContinue the conversation from here: answer the latest [user] message, or carry on with the task after the latest [tool result].";

/** Index of the first message after the last assistant message. */
function trailingStart(messages: readonly ConversationMessage[]): number {
	for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === "assistant") return i + 1;
	return 0;
}

function promptOptions(deps: StreamDeps, model: Model<Api>, tools: readonly Tool[]): PromptOptions {
	return { fileDir: deps.fileDir(), images: model.input.includes("image"), readTool: fileReader(tools).name };
}

/** Plain prompt content when every message is from the user; otherwise undefined. */
function userOnly(messages: readonly ConversationMessage[]): Entry[] | undefined {
	const entries: Entry[] = [];
	for (const message of messages) {
		if (message.role !== "user") return undefined;
		entries.push(userEntry(message.content));
	}
	return entries;
}

/** The whole history as one prompt for a new `agy` session, after `instructions` (a framed block or ""). */
function replayPrompt(
	messages: readonly ConversationMessage[],
	options: PromptOptions,
	instructions = "",
): AcpContentBlock[] {
	const split = trailingStart(messages);
	const users = split === 0 ? userOnly(messages) : undefined;
	if (users) return buildPrompt({ header: instructions, history: [], current: users }, options);
	const history = messages.slice(0, split).map((message) => labeledEntry(message, modelName));
	const current = messages.slice(split).map((message) => labeledEntry(message, modelName));
	return buildPrompt(
		{ header: instructions + REPLAY_HEADER, history, separator: REPLAY_SEPARATOR, current, footer: REPLAY_FOOTER },
		options,
	);
}

/** Messages that the bound session has not seen, as prompt content after `instructions` (a framed block or ""). */
function updatePrompt(
	messages: readonly ConversationMessage[],
	session: AgySession,
	options: PromptOptions,
	instructions = "",
): AcpContentBlock[] {
	const users = userOnly(messages);
	if (users) return buildPrompt({ header: instructions, history: [], current: users }, options);
	const entries = messages.map((message) => {
		if (message.role === "toolResult" && session.detached.has(message.toolCallId)) {
			session.detached.delete(message.toolCallId);
			const entry = labeledEntry(message, modelName);
			const outcome = message.isError
				? "Its real result follows."
				: "It has now finished; do not call it again for the same purpose.";
			return {
				segments: [
					{
						text: `[This tool call ran longer than the tool time limit, so it was reported to you as cancelled. ${outcome}]\n`,
					},
					...entry.segments,
				],
			};
		}
		return labeledEntry(message, modelName);
	});
	return buildPrompt({ header: instructions, history: [], current: entries }, options);
}

function errorText(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	if (/prompt is too long|context(?:_| )length|context window exceeded|too many input tokens/iu.test(message)) {
		return `context_length_exceeded: ${message}`;
	}
	return message;
}

/** Append sign-in instructions to an `agy` error that reports a missing or expired sign-in. */
function withLoginHint(message: string): string {
	if (!SIGN_IN_ERROR.test(message)) return message;
	return `${message.replace(/[.\s]+$/u, "")}. ${LOGIN_HINT}`;
}

function stopReasonFor(result: AcpPromptResult): { reason: StopReason; error?: string } {
	switch (result.stopReason) {
		case "end_turn":
			return { reason: "stop" };
		case "max_tokens":
		case "max_turn_requests":
			return { reason: "length" };
		case "cancelled":
			return { reason: "aborted", error: "The Antigravity turn was cancelled" };
		case "refusal":
			return { reason: "error", error: "The model refused to answer" };
		default:
			return { reason: "error", error: `Unknown agy stop reason: ${result.stopReason}` };
	}
}

/** Writes one assistant message to Pi's event stream. */
class MessageWriter {
	readonly output: AssistantMessage;
	private readonly stream: AssistantMessageEventStream;
	private readonly model: Model<Api>;
	private open?: { kind: "text" | "thinking"; index: number };
	private started = false;
	private readonly notices = new NoticeFilter();

	constructor(model: Model<Api>, stream: AssistantMessageEventStream) {
		this.model = model;
		this.stream = stream;
		this.output = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			responseId: `agy-${randomUUID()}`,
			usage: emptyUsage(),
			stopReason: "pending",
			timestamp: Date.now(),
		};
	}

	get noticeError(): string | undefined {
		return this.notices.error;
	}

	start(): void {
		if (this.started) return;
		this.started = true;
		this.stream.push({ type: "start", partial: this.output });
	}

	thinking(text: string): void {
		this.append("thinking", text);
	}

	text(text: string): void {
		const safe = this.notices.push(text);
		if (safe) this.append("text", safe);
	}

	private append(kind: "text" | "thinking", delta: string): void {
		this.start();
		if (this.open && this.open.kind !== kind) this.close();
		if (!this.open) {
			const index = this.output.content.length;
			this.output.content.push(kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" });
			this.open = { kind, index };
			this.stream.push({ type: kind === "text" ? "text_start" : "thinking_start", contentIndex: index, partial: this.output });
		}
		const index = this.open.index;
		const block = this.output.content[index];
		if (block?.type === "text") {
			block.text += delta;
			this.stream.push({ type: "text_delta", contentIndex: index, delta, partial: this.output });
		} else if (block?.type === "thinking") {
			block.thinking += delta;
			this.stream.push({ type: "thinking_delta", contentIndex: index, delta, partial: this.output });
		}
	}

	close(): void {
		const open = this.open;
		this.open = undefined;
		if (!open) return;
		const block = this.output.content[open.index];
		if (block?.type === "text") {
			this.stream.push({ type: "text_end", contentIndex: open.index, content: block.text, partial: this.output });
		} else if (block?.type === "thinking") {
			this.stream.push({ type: "thinking_end", contentIndex: open.index, content: block.thinking, partial: this.output });
		}
	}

	flushText(): void {
		const rest = this.notices.flush();
		if (rest) this.append("text", rest);
	}

	toolCall(id: string, name: string, args: Record<string, unknown>): void {
		this.start();
		this.close();
		const index = this.output.content.length;
		const block = { type: "toolCall" as const, id, name, arguments: toJsonObject(args) };
		this.output.content.push(block);
		this.stream.push({ type: "toolcall_start", contentIndex: index, partial: this.output });
		this.stream.push({ type: "toolcall_delta", contentIndex: index, delta: JSON.stringify(block.arguments), partial: this.output });
		this.stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: this.output });
	}

	usage(session: AgySession, result?: AcpPromptResult): void {
		const usage = this.output.usage;
		usage.output = result?.usage?.outputTokens ?? 0;
		if (result?.usage?.thoughtTokens !== undefined) usage.reasoning = result.usage.thoughtTokens;
		usage.cacheRead = 0;
		usage.input =
			session.usedTokens !== undefined ? Math.max(0, session.usedTokens - usage.output) : (result?.usage?.inputTokens ?? 0);
		usage.totalTokens = usage.input + usage.output;
		calculateCost(this.model, usage);
	}

	done(reason: Extract<StopReason, "stop" | "length" | "toolUse">): void {
		this.close();
		this.start();
		this.output.stopReason = reason;
		this.stream.push({ type: "done", reason, message: this.output });
		this.stream.end();
	}

	fail(reason: Extract<StopReason, "error" | "aborted">, message: string): void {
		this.close();
		this.output.stopReason = reason;
		this.output.errorMessage = message;
		this.stream.push({ type: "error", reason, error: this.output });
		this.stream.end();
	}
}

/** MCP arguments arrive as parsed JSON; a round trip makes that explicit. */
function toJsonObject(value: Record<string, unknown>): JsonObject {
	const parsed: unknown = JSON.parse(JSON.stringify(value));
	// An object that JSON.parse returns holds only JSON values.
	return isRecord(parsed) ? (parsed as JsonObject) : {};
}

/** Read turn events into the message until the turn yields a tool call or ends. */
async function consume(
	writer: MessageWriter,
	session: AgySession,
	turn: ActiveTurn,
	model: Model<Api>,
	options: SimpleStreamOptions | undefined,
): Promise<{ reason: StopReason; error?: string }> {
	for (;;) {
		const event = await turn.events.next(options?.signal);
		await options?.onProviderStreamEvent?.(
			event.type === "toolCall"
				? { type: "toolCall", id: event.call.id, name: event.call.name, arguments: event.call.arguments }
				: event,
			model,
		);
		switch (event.type) {
			case "thinking":
				writer.thinking(event.text);
				break;
			case "text":
				writer.text(event.text);
				if (writer.noticeError) return { reason: "error", error: writer.noticeError };
				break;
			case "toolCall":
				writer.flushText();
				writer.toolCall(event.call.id, event.call.name, event.call.arguments);
				writer.usage(session);
				return { reason: "toolUse" };
			case "end": {
				writer.flushText();
				if (writer.noticeError) return { reason: "error", error: writer.noticeError };
				writer.usage(session, event.result);
				return stopReasonFor(event.result);
			}
			case "error":
				return { reason: "error", error: errorText(event.error) };
		}
	}
}

interface Bound {
	session: AgySession;
	/** Pi messages the session has already seen. */
	seen: number;
	replay: boolean;
}

/** Find or create the `agy` session that continues this history. */
async function bindSession(
	runtime: AgyRuntime,
	plan: BindingPlan,
	setup: SessionSetup,
	signal: AbortSignal | undefined,
): Promise<Bound> {
	const fresh = async (): Promise<Bound> => ({ session: await runtime.newSession(setup, signal), seen: 0, replay: true });
	if (plan.kind === "replay") return fresh();
	const record = plan.record;
	try {
		let session = runtime.loaded(record.agy) ?? (await runtime.resumeSession(record.agy, setup, signal));
		session.instructionsHash ??= record.instructions;
		const toolsChanged = session.toolsHash !== toolsHash(setup.tools);
		const running = session.turn && !session.turn.finished;
		if (plan.kind === "fork" || (toolsChanged && !running)) {
			// A copy picks up the current tools without a replay and keeps the conversation, instructions included.
			const source = session;
			session = await runtime.forkSession(source.id, setup, signal);
			session.instructionsHash = source.instructionsHash;
		}
		return { session, seen: record.count, replay: false };
	} catch {
		// The recorded session could not be loaded or copied; start over with a replay.
		signal?.throwIfAborted();
		return fresh();
	}
}

async function runBound(
	deps: StreamDeps,
	model: Model<Api>,
	context: TranscriptContext,
	options: SimpleStreamOptions | undefined,
	writer: MessageWriter,
): Promise<{ reason: StopReason; error?: string }> {
	const { runtime, tracker } = deps;
	const signal = options?.signal;
	const instructions = agyInstructions(context.messages);
	const currentInstructionsHash = instructionsHash(instructions);
	const tools = getCurrentTools(context.messages);
	const messages = conversationMessages(context.messages);
	const hashes = prefixHashes(messages);
	const piSession = options?.sessionId ?? "unknown";
	const plan = tracker.plan(piSession, hashes);
	const prompt = promptOptions(deps, model, tools);

	const setup = { cwd: deps.cwd(options?.sessionId), tools };
	const bound = await bindSession(runtime, plan, setup, signal);
	const { session } = bound;
	// Stops and closes the sessions this Pi session used before, such as the one a replay replaces.
	runtime.use(session, piSession);
	const record = (dirty: boolean): BindingRecord => {
		const all = prefixHashes([...messages, writer.output]);
		return {
			v: 1,
			pi: piSession,
			agy: session.id,
			count: messages.length + 1,
			hash: all.at(-1) ?? "",
			instructions: session.instructionsHash ?? "",
			tools: session.toolsHash,
			...(dirty ? { dirty: true as const } : {}),
		};
	};

	try {
		const fresh = messages.slice(bound.seen);
		let turn = session.turn && !session.turn.finished ? session.turn : undefined;
		// Instructions go first in the next prompt whenever the session lacks the current ones.
		const block = session.instructionsHash === currentInstructionsHash ? "" : instructionsBlock(instructions, prompt);
		if (bound.replay) {
			turn = await startTurn(deps, session, model, options, replayPrompt(messages, prompt, block));
			session.instructionsHash = currentInstructionsHash;
		} else if (turn?.held) {
			// The running turn waits for a tool result; answer it, and send anything else as steering.
			const held = turn.held;
			const rest: ConversationMessage[] = [];
			for (const message of fresh) {
				if (message.role === "toolResult" && message.toolCallId === held.id) {
					held.settle({ content: message.content, isError: message.isError });
				} else {
					rest.push(message);
				}
			}
			if (turn.held === held) held.settle({ content: [{ type: "text", text: "The tool did not run." }], isError: true });
			if (rest.length > 0) {
				await runtime.steer(session, updatePrompt(rest, session, prompt, block));
				session.instructionsHash = currentInstructionsHash;
			}
		} else {
			if (turn) await runtime.cancelAndWait(session);
			const blocks =
				fresh.length > 0 ? updatePrompt(fresh, session, prompt, block) : [{ type: "text" as const, text: `${block}Continue.` }];
			turn = await startTurn(deps, session, model, options, blocks);
			session.instructionsHash = currentInstructionsHash;
		}
		writer.output.providerThinkingLevel = session.selection ? providerThinkingLevel(session.selection) : undefined;
		const outcome = await consume(writer, session, turn, model, options);
		if (outcome.reason === "toolUse" || outcome.reason === "stop" || outcome.reason === "length") {
			tracker.record(writer.output.responseId ?? "", record(false));
		} else {
			runtime.cancel(session);
			tracker.record(writer.output.responseId ?? "", record(true));
		}
		return outcome;
	} catch (error) {
		runtime.cancel(session);
		tracker.record(writer.output.responseId ?? "", record(true));
		throw error;
	} finally {
		if (!session.turn || session.turn.finished) runtime.scheduleIdle();
	}
}

async function startTurn(
	deps: StreamDeps,
	session: AgySession,
	model: Model<Api>,
	options: SimpleStreamOptions | undefined,
	blocks: AcpContentBlock[],
): Promise<ActiveTurn> {
	const selection = selectModel(model.id, options?.reasoning, session.configOptions, session.availableModels);
	await deps.runtime.selectModel(session, selection, options?.signal);
	await options?.onPayload?.({ sessionId: session.id, prompt: blocks }, model);
	return deps.runtime.prompt(session, blocks, options?.signal);
}

/**
 * A summary request (compaction or a branch summary) runs in a session of its
 * own that is closed afterwards and never continued.
 */
async function runOneOff(
	deps: StreamDeps,
	model: Model<Api>,
	context: TranscriptContext,
	options: SimpleStreamOptions | undefined,
	writer: MessageWriter,
): Promise<{ reason: StopReason; error?: string }> {
	const { runtime } = deps;
	const messages = conversationMessages(context.messages);
	const session = await runtime.newSession({ cwd: deps.cwd(options?.sessionId), tools: [] }, options?.signal);
	try {
		const prompt = promptOptions(deps, model, []);
		const block = instructionsBlock(agyInstructions(context.messages), prompt);
		const turn = await startTurn(deps, session, model, options, replayPrompt(messages, prompt, block));
		writer.output.providerThinkingLevel = session.selection ? providerThinkingLevel(session.selection) : undefined;
		const outcome = await consume(writer, session, turn, model, options);
		if (outcome.reason === "toolUse") return { reason: "error", error: "The model called a tool in a request without tools" };
		return outcome;
	} finally {
		await runtime.closeSession(session);
	}
}

/**
 * Pi sends a summary request as a single user message with no tools. A chat
 * with no tools looks the same on its first turn, which is harmless: its next
 * turn starts a bound session with a replay.
 */
function isSummaryRequest(context: TranscriptContext): boolean {
	const messages = conversationMessages(context.messages);
	return getCurrentTools(context.messages).length === 0 && messages.length === 1 && messages[0]?.role === "user";
}

export function createStream(deps: StreamDeps) {
	return function streamAntigravity(
		model: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream {
		const stream = createAssistantMessageEventStream();
		const writer = new MessageWriter(model, stream);
		void (async () => {
			try {
				const run = isSummaryRequest(context) ? runOneOff : runBound;
				const outcome = await run(deps, model, context, options, writer);
				if (outcome.reason === "stop" || outcome.reason === "length" || outcome.reason === "toolUse") {
					writer.done(outcome.reason);
				} else {
					const aborted = options?.signal?.aborted === true || outcome.reason === "aborted";
					writer.fail(aborted ? "aborted" : "error", withLoginHint(outcome.error ?? "The Antigravity turn failed"));
				}
			} catch (error) {
				writer.fail(options?.signal?.aborted ? "aborted" : "error", withLoginHint(errorText(error)));
			}
		})();
		return stream;
	};
}
