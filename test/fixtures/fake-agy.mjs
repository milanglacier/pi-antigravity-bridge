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

const log = (event) => {
	if (process.env.FAKE_AGY_LOG) fs.appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify(event)}\n`);
};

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

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const pendingClientRequests = new Map();
let nextId = 1000;
const request = (method, params) =>
	new Promise((resolve) => {
		const id = nextId++;
		pendingClientRequests.set(id, resolve);
		send({ id, method, params });
	});

const sessions = new Map();
let sessionCount = 0;
const session = (sessionId, servers) => {
	sessions.set(sessionId, { servers });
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
};

const update = (sessionId, payload) => send({ method: "session/update", params: { sessionId, update: payload } });

async function callTool(sessionId, name) {
	const server = sessions.get(sessionId)?.servers?.[0];
	if (!server) return "no MCP server";
	const permission = await request("session/request_permission", {
		sessionId,
		toolCall: { toolCallId: "call-1", name: `mcp_pi_${name}`, status: "pending" },
		options: [
			{ optionId: "allow", name: "Allow", kind: "allow_once" },
			{ optionId: "deny", name: "Deny", kind: "reject_once" },
		],
	});
	log({ type: "permission", outcome: permission?.outcome });
	const post = (body) =>
		fetch(server.url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
	await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
	const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
	log({ type: "tools", names: list.result.tools.map((tool) => tool.name) });
	const result = await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: { path: "a.txt" } } });
	return result.result?.content?.map((block) => block.text ?? "").join("") ?? "";
}

async function prompt(id, params) {
	const text = params.prompt.map((block) => block.text ?? "").join("");
	log({ type: "prompt", sessionId: params.sessionId, text, blocks: params.prompt.map((block) => block.type) });
	const tool = /TOOL:(\w+)/u.exec(text);
	if (tool) {
		const output = await callTool(params.sessionId, tool[1]);
		update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `RESULT:${output}` } });
	} else {
		update(params.sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
		update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ECHO:${text}` } });
	}
	update(params.sessionId, { sessionUpdate: "usage_update", used: 1234, size: 100000 });
	send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 1200, outputTokens: 34 } } });
}

function handle(message) {
	if (message.method === undefined) {
		pendingClientRequests.get(message.id)?.(message.result);
		pendingClientRequests.delete(message.id);
		return;
	}
	const { id, method, params } = message;
	log({ type: "request", method, params: method === "session/prompt" ? undefined : params });
	switch (method) {
		case "initialize":
			send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {}, resume: {} } } } });
			return;
		case "session/new":
			send({ id, result: session(`fake-session-${++sessionCount}`, params.mcpServers) });
			return;
		case "session/fork":
			send({ id, result: session(`fake-session-${++sessionCount}`, params.mcpServers) });
			return;
		case "session/resume":
			send({ id, result: { ...session(params.sessionId, params.mcpServers), sessionId: undefined } });
			return;
		case "session/set_config_option":
			send({ id, result: {} });
			return;
		case "session/close":
			sessions.delete(params.sessionId);
			send({ id, result: {} });
			return;
		case "session/prompt":
			void prompt(id, params);
			return;
		case "session/cancel":
			return;
		default:
			send({ id, error: { code: -32601, message: `unknown method ${method}` } });
	}
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let newline = buffer.indexOf("\n");
	while (newline !== -1) {
		const line = buffer.slice(0, newline).trim();
		buffer = buffer.slice(newline + 1);
		if (line) handle(JSON.parse(line));
		newline = buffer.indexOf("\n");
	}
});
