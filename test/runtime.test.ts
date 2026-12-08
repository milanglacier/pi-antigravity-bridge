import assert from "node:assert/strict";
import * as path from "node:path";
import { after, test } from "node:test";
import { type AssistantMessage, type Message, normalizeContext, type Tool } from "@earendil-works/pi-ai";
import { isRecord } from "../src/acp/protocol.ts";
import { BindingTracker } from "../src/bindings.ts";
import { makeModel } from "../src/catalog.ts";
import { AgyRuntime } from "../src/runtime.ts";
import { createStream } from "../src/stream.ts";
import { createFakeAgy, isAlive, waitFor } from "./helpers.ts";

const fake = createFakeAgy();
// `agy` and this extension find `~/.gemini` through HOME. Point it at the fake
// directory for this whole test process so no test touches the real one.
const home = path.join(fake.dir, "home");
process.env.HOME = home;
process.env.USERPROFILE = home;
after(() => fake.cleanup());

function env(): Record<string, string | undefined> {
	return { ...process.env, PI_AGY_BIN: fake.binary };
}

function starts() {
	return fake.events().filter((event) => event.type === "start");
}

const READ_TOOL: Tool = {
	name: "read",
	description: "Read a file",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

function context(messages: Message[]) {
	return normalizeContext({ systemPrompt: "SYSTEM-PROMPT", tools: [READ_TOOL], messages });
}

test("answers a held tool call with Pi's tool result and continues the same agy turn", async () => {
	const runtime = new AgyRuntime({ binary: () => fake.binary, env, idleTimeoutMs: 300, fileDir: () => fake.dir });
	const stream = createStream({ runtime, tracker: new BindingTracker(), cwd: () => fake.dir, fileDir: () => fake.dir });
	const model = makeModel("fake", "Fake", ["low", "high"]);
	const before = fake.events().length;
	const user: Message = { role: "user", content: "please TOOL:read", timestamp: 1 };

	const first: AssistantMessage = await stream(model, context([user]), { sessionId: "pi-1", reasoning: "low" }).result();
	assert.equal(first.stopReason, "toolUse", first.errorMessage);
	const call = first.content.find((block) => block.type === "toolCall");
	assert.ok(call && call.type === "toolCall");
	assert.equal(call.name, "read");
	assert.deepEqual(call.arguments, { path: "a.txt" });

	const result: Message = {
		role: "toolResult",
		toolCallId: call.id,
		toolName: "read",
		content: [{ type: "text", text: "FILE-TEXT" }],
		isError: false,
		timestamp: 2,
	};
	const second = await stream(model, context([user, first, result]), { sessionId: "pi-1", reasoning: "low" }).result();
	assert.equal(second.stopReason, "stop", second.errorMessage);
	assert.deepEqual(second.content, [{ type: "text", text: "RESULT:FILE-TEXT" }]);

	const events = fake.events().slice(before);
	const requests = events.filter((event) => event.type === "request").map((event) => event.method);
	assert.equal(requests.filter((method) => method === "session/new").length, 1);
	assert.equal(requests.filter((method) => method === "session/prompt").length, 1);
	assert.deepEqual(events.find((event) => event.type === "permission")?.outcome, { outcome: "selected", optionId: "allow" });
	assert.deepEqual(events.find((event) => event.type === "tools")?.names, ["read"]);
	const sessionNew = events.find((event) => event.type === "request" && event.method === "session/new");
	const params: unknown = sessionNew?.params;
	assert.equal(isRecord(params) ? params._meta : undefined, undefined, "agy keeps its own system prompt");

	// With no turn in progress, the process stops once the idle time has passed.
	const agy = starts().at(-1);
	assert.ok(agy);
	assert.ok(await waitFor(() => !isAlive(agy.pid), 5_000), "agy kept running while idle");
	assert.equal(runtime.pid, undefined);
	await runtime.dispose();
});

function toolResult(call: AssistantMessage["content"][number] | undefined, text: string): Message {
	assert.ok(call && call.type === "toolCall");
	return { role: "toolResult", toolCallId: call.id, toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: 2 };
}

test("sends Pi's instructions in the first prompt of an agy session and again only after they change", async () => {
	const runtime = new AgyRuntime({ binary: () => fake.binary, env, fileDir: () => fake.dir });
	const stream = createStream({ runtime, tracker: new BindingTracker(), cwd: () => fake.dir, fileDir: () => fake.dir });
	const model = makeModel("fake", "Fake", ["low", "high"]);
	const before = fake.events().length;
	const messages: Message[] = [];
	const ask = async (systemPrompt: string, text: string) => {
		messages.push({ role: "user", content: text, timestamp: messages.length });
		const reply = await stream(model, normalizeContext({ systemPrompt, tools: [READ_TOOL], messages }), { sessionId: "pi-1" }).result();
		assert.equal(reply.stopReason, "stop", reply.errorMessage);
		messages.push(reply);
		return reply.content.map((block) => (block.type === "text" ? block.text : "")).join("");
	};
	try {
		assert.match(await ask("RULES-ONE", "first"), /^ECHO:\[Instructions\][\s\S]*RULES-ONE[\s\S]*first$/u);
		assert.equal(await ask("RULES-ONE", "second"), "ECHO:second");
		assert.match(await ask("RULES-TWO", "third"), /^ECHO:\[Instructions\][\s\S]*RULES-TWO[\s\S]*third$/u);
		const created = fake.events().slice(before).filter((event) => event.type === "request" && event.method === "session/new");
		assert.equal(created.length, 1, "changed instructions do not need a new agy session");
	} finally {
		await runtime.dispose();
	}
});

test("closes the agy session that a replay replaces", async () => {
	const runtime = new AgyRuntime({ binary: () => fake.binary, env, fileDir: () => fake.dir });
	const stream = createStream({ runtime, tracker: new BindingTracker(), cwd: () => fake.dir, fileDir: () => fake.dir });
	const model = makeModel("fake", "Fake", ["low", "high"]);
	const before = fake.events().length;
	try {
		const first = await stream(model, context([{ role: "user", content: "first", timestamp: 1 }]), { sessionId: "pi-1" }).result();
		assert.equal(first.stopReason, "stop", first.errorMessage);
		// A different history, as after a rewind, cannot continue the first agy session.
		const second = await stream(model, context([{ role: "user", content: "other", timestamp: 1 }]), { sessionId: "pi-1" }).result();
		assert.equal(second.stopReason, "stop", second.errorMessage);
		const requests = () => fake.events().slice(before).filter((event) => event.type === "request");
		const created = requests().filter((event) => event.method === "session/new");
		assert.equal(created.length, 2);
		assert.ok(
			await waitFor(() => requests().some((event) => event.method === "session/close")),
			"the replaced agy session was not closed",
		);
	} finally {
		await runtime.dispose();
	}
});

test("a second Pi session in the process does not stop or take the records of the first", async () => {
	const runtime = new AgyRuntime({ binary: () => fake.binary, env, fileDir: () => fake.dir });
	const tracker = new BindingTracker();
	const stream = createStream({ runtime, tracker, cwd: () => fake.dir, fileDir: () => fake.dir });
	const model = makeModel("fake", "Fake", ["low", "high"]);
	try {
		const user: Message = { role: "user", content: "please TOOL:read", timestamp: 1 };
		const held = await stream(model, context([user]), { sessionId: "pi-main" }).result();
		assert.equal(held.stopReason, "toolUse", held.errorMessage);

		// Another Pi session, such as an in-process subagent, runs a turn while the first waits for its tool.
		const other = await stream(model, context([{ role: "user", content: "hi", timestamp: 1 }]), { sessionId: "pi-sub" }).result();
		assert.equal(other.stopReason, "stop", other.errorMessage);
		assert.deepEqual(tracker.takeAll("pi-sub").map((record) => record.pi), ["pi-sub"]);

		const call = held.content.find((block) => block.type === "toolCall");
		const done = await stream(model, context([user, held, toolResult(call, "FILE-TEXT")]), { sessionId: "pi-main" }).result();
		assert.deepEqual(done.content, [{ type: "text", text: "RESULT:FILE-TEXT" }]);
		assert.ok(tracker.takeAll("pi-main").every((record) => record.pi === "pi-main"));
	} finally {
		await runtime.dispose();
	}
});
