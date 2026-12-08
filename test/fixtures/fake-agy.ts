// A stand-in for `agy acp` that speaks enough ACP over stdio for the unit
// tests. It records what it receives in FAKE_AGY_LOG (one JSON line per
// event) and starts a sleeping child process, so tests can check that the
// whole process tree is killed.
//
// Prompts: text containing `TOOL:<name>` makes it ask for permission, call
// that tool on the session's MCP server, and reply `RESULT:<tool text>`.
// Any other text gets a thought chunk and the reply `ECHO:<text>`.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import type {
	AcpContentBlock,
	AcpSessionResult,
	AcpSessionUpdate,
	JsonRpcId,
	JsonRpcMessage,
	JsonRpcRequest,
} from "../../src/acp/protocol.ts";

/** One recorded event: one JSON line per entry in FAKE_AGY_LOG. */
type FakeAgyEvent =
	| { type: "start"; pid: number; childPid?: number; args: string[] }
	| { type: "permission"; outcome: unknown }
	| { type: "tools"; names: string[] }
	| { type: "prompt"; sessionId: string; text: string; blocks: string[] }
	| { type: "request"; method: string; params?: unknown };

function log(event: FakeAgyEvent): void {
	if (process.env.FAKE_AGY_LOG) fs.appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify(event)}\n`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonRpcMessage(value: unknown): value is JsonRpcMessage {
	return isRecord(value) && value.jsonrpc === "2.0";
}

// `agy models` exits at once: signed in, or signed out when FAKE_AGY_SIGNED_OUT is set.
if (process.argv[2] === "models") {
	log({ type: "start", pid: process.pid, args: process.argv.slice(2) });
	if (process.env.FAKE_AGY_SIGNED_OUT) {
		console.error("Error: Please sign in to view available models.");
		process.exit(1);
	}
	console.log("Fake");
	process.exit(0);
}

const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
log({ type: "start", pid: process.pid, childPid: child.pid, args: process.argv.slice(2) });

function send(message: JsonRpcMessage): void {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

/** Requests this fake sends to its client, keyed by their ids. */
const pendingClientRequests = new Map<number, (result: unknown) => void>();
let nextId = 1000;
function request(method: string, params: unknown): Promise<unknown> {
	return new Promise((resolve) => {
		const id = nextId++;
		pendingClientRequests.set(id, resolve);
		send({ jsonrpc: "2.0", id, method, params });
	});
}

/** URL of the MCP server that a session's client registered, by session id. */
const sessions = new Map<string, { serverUrl?: string }>();
let sessionCount = 0;

function startSession(sessionId: string, serverUrl: string | undefined): AcpSessionResult {
	sessions.set(sessionId, { serverUrl });
	return {
		sessionId,
		models: { availableModels: [{ modelId: "fake-low", name: "Fake (Low)" }, { modelId: "fake-high", name: "Fake (High)" }] },
		configOptions: [
			{ id: "model", name: "Model", type: "select", currentValue: "fake", options: [{ value: "fake", name: "Fake" }] },
			{
				id: "thought_level",
				name: "Thinking",
				type: "select",
				currentValue: "high",
				options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
			},
		],
		_meta: { antigravity: { tier: { id: "fake-tier", name: "Fake Tier" } } },
	};
}

function update(sessionId: string, payload: AcpSessionUpdate): void {
	send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: payload } });
}

/** The `session/prompt` request that this fake answers. */
interface PromptParams {
	sessionId: string;
	prompt: AcpContentBlock[];
}

function isContentBlock(value: unknown): value is AcpContentBlock {
	if (!isRecord(value)) return false;
	if (value.type === "text") return typeof value.text === "string";
	return value.type === "image" && typeof value.data === "string" && typeof value.mimeType === "string";
}

function isPromptParams(value: unknown): value is PromptParams {
	return isRecord(value) && typeof value.sessionId === "string" && Array.isArray(value.prompt) && value.prompt.every(isContentBlock);
}

function blockText(block: AcpContentBlock): string {
	return block.type === "text" ? block.text : "";
}

/** The `sessionId` the client named, when it is a string. */
function sessionIdOf(params: unknown): string | undefined {
	return isRecord(params) && typeof params.sessionId === "string" ? params.sessionId : undefined;
}

/** URL of the MCP server the client registered for the session, if any. */
function serverUrl(params: unknown): string | undefined {
	if (!isRecord(params) || !Array.isArray(params.mcpServers)) return undefined;
	const server = params.mcpServers[0];
	return isRecord(server) && typeof server.url === "string" ? server.url : undefined;
}

async function post(url: string, body: Record<string, unknown>): Promise<unknown> {
	const response = await fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	return response.json();
}

/** Names of the tools that the session's MCP route lists. */
function toolNames(response: unknown): string[] {
	if (!isRecord(response) || !isRecord(response.result) || !Array.isArray(response.result.tools)) return [];
	return response.result.tools.filter(isRecord).map((tool) => (typeof tool.name === "string" ? tool.name : "")).filter(Boolean);
}

/** The text blocks of a tool result, joined. */
function toolResultText(response: unknown): string {
	const result = isRecord(response) ? response.result : undefined;
	if (!isRecord(result) || !Array.isArray(result.content)) return "";
	return result.content.filter(isRecord).map((block) => (typeof block.text === "string" ? block.text : "")).join("");
}

async function callTool(sessionId: string, name: string): Promise<string> {
	const url = sessions.get(sessionId)?.serverUrl;
	if (!url) return "no MCP server";
	const permission: unknown = await request("session/request_permission", {
		sessionId,
		toolCall: { toolCallId: "call-1", name: `mcp_pi_${name}`, status: "pending" },
		options: [
			{ optionId: "allow", name: "Allow", kind: "allow_once" },
			{ optionId: "deny", name: "Deny", kind: "reject_once" },
		],
	});
	log({ type: "permission", outcome: isRecord(permission) ? permission.outcome : undefined });
	await post(url, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
	const list: unknown = await post(url, { jsonrpc: "2.0", id: 2, method: "tools/list" });
	log({ type: "tools", names: toolNames(list) });
	const result: unknown = await post(url, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: { path: "a.txt" } } });
	return toolResultText(result);
}

async function prompt(id: JsonRpcId, params: PromptParams): Promise<void> {
	const text = params.prompt.map(blockText).join("");
	log({ type: "prompt", sessionId: params.sessionId, text, blocks: params.prompt.map((block) => block.type) });
	const toolName = /TOOL:(\w+)/u.exec(text)?.[1];
	if (toolName) {
		const output = await callTool(params.sessionId, toolName);
		update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `RESULT:${output}` } });
	} else {
		update(params.sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
		update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ECHO:${text}` } });
	}
	update(params.sessionId, { sessionUpdate: "usage_update", used: 1234, size: 100000 });
	send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 1200, outputTokens: 34 } } });
}

function handle(message: JsonRpcMessage): void {
	if (!("method" in message)) {
		// A result for a request this fake sent, such as a permission choice.
		if (typeof message.id === "number") {
			const resolve = pendingClientRequests.get(message.id);
			pendingClientRequests.delete(message.id);
			resolve?.("error" in message ? undefined : message.result);
		}
		return;
	}
	if ("id" in message) handleRequest(message);
}

function handleRequest(request: JsonRpcRequest): void {
	const { id, method, params } = request;
	log({ type: "request", method, params: method === "session/prompt" ? undefined : params });
	switch (method) {
		case "initialize":
			send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {}, resume: {} } } } });
			return;
		case "session/new":
		case "session/fork":
			send({ jsonrpc: "2.0", id, result: startSession(`fake-session-${++sessionCount}`, serverUrl(params)) });
			return;
		case "session/resume":
			send({ jsonrpc: "2.0", id, result: { ...startSession(sessionIdOf(params) ?? "", serverUrl(params)), sessionId: undefined } });
			return;
		case "session/set_config_option":
			send({ jsonrpc: "2.0", id, result: {} });
			return;
		case "session/close": {
			const sessionId = sessionIdOf(params);
			if (sessionId !== undefined) sessions.delete(sessionId);
			send({ jsonrpc: "2.0", id, result: {} });
			return;
		}
		case "session/prompt":
			if (isPromptParams(params)) void prompt(id, params);
			else send({ jsonrpc: "2.0", id, error: { code: -32602, message: "invalid session/prompt params" } });
			return;
		case "session/cancel":
			return;
		default:
			send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method ${method}` } });
	}
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
	buffer += chunk;
	for (;;) {
		const newline = buffer.indexOf("\n");
		if (newline === -1) break;
		const line = buffer.slice(0, newline).trim();
		buffer = buffer.slice(newline + 1);
		if (line) {
			const parsed: unknown = JSON.parse(line);
			if (isJsonRpcMessage(parsed)) handle(parsed);
		}
	}
});
