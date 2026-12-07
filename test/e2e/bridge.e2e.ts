import assert from "node:assert/strict";
import { test } from "node:test";
import { BINDING_ENTRY_TYPE } from "../../src/bindings.ts";
import { PROVIDER_ID } from "../../src/config.ts";
import { contentsText, functionNames, type GeminiPart, type GeminiRequest, systemText } from "./fake-gateway.ts";
import { type Harness, skipReason, startPi, TREE_COMMAND } from "./harness.ts";

const skip = skipReason();
if (skip) console.log(`Skipping the end-to-end suite: ${skip}`);

const TIMEOUT = 120_000;

/** Text of the newest content entry, including tool responses, without Pi's instructions. */
function lastContent(request: GeminiRequest): string {
	return JSON.stringify(request.contents.at(-1) ?? {}).replace(/\[Instructions\][\s\S]*?\[End of instructions\]/u, "");
}

/**
 * Replies used by every test: a request without Pi's read tool is a summary
 * request; "READ <file>" calls Pi's read tool; a tool result is echoed back;
 * anything else gets thinking plus a reply that repeats the user's keywords.
 */
function responder(request: GeminiRequest): GeminiPart[] {
	if (!functionNames(request).includes("mcp_pi_read")) {
		return [{ text: "SUMMARY-TEXT: the user said ALPHA" }];
	}
	const last = lastContent(request);
	if (last.includes("functionResponse")) return [{ text: `Tool said: ${/[A-Z]+-CONTENT/u.exec(last)?.[0] ?? "nothing"}` }];
	const read = /READ ([\w.-]+)/u.exec(last);
	if (read) return [{ functionCall: { name: "mcp_pi_read", args: { path: read[1], toolSummary: "Read a file" } } }];
	const words = last.match(/\b[A-Z]{4,}\b/gu) ?? [];
	return [{ text: "Let me think.", thought: true }, { text: `REPLY ${words.join(" ")}` }];
}

async function lastAssistant(harness: Harness) {
	const messages = await harness.client.getMessages();
	const message = messages.filter((m) => m.role === "assistant").at(-1);
	assert.ok(message && message.role === "assistant", "no assistant message");
	return message;
}

async function ask(harness: Harness, text: string): Promise<GeminiRequest> {
	const before = harness.gateway.requests.length;
	await harness.client.promptAndWait(text, undefined, TIMEOUT);
	const request = harness.gateway.requests.at(-1);
	assert.ok(request && harness.gateway.requests.length > before, `the model got no request for: ${text}`);
	const message = await lastAssistant(harness);
	assert.ok(message.stopReason !== "error", `turn failed: ${message.errorMessage}`);
	return request;
}

async function bindings(harness: Harness): Promise<string[]> {
	const { entries } = await harness.client.getEntries();
	return entries.flatMap((entry) =>
		entry.type === "custom" && entry.customType === BINDING_ENTRY_TYPE && typeof entry.data === "object" && entry.data && "agy" in entry.data
			? [String(entry.data.agy)]
			: [],
	);
}

test("lists Antigravity models and leaves no agy process when no Antigravity model is used", { skip, timeout: TIMEOUT }, async () => {
	const harness = await startPi({ responder });
	try {
		const deadline = Date.now() + 60_000;
		let found = false;
		while (!found && Date.now() < deadline) {
			found = (await harness.client.getAvailableModels()).some((model) => model.provider === PROVIDER_ID);
			if (!found) await new Promise((resolve) => setTimeout(resolve, 250));
		}
		assert.ok(found, "no Antigravity model was listed");
		assert.deepEqual(harness.agyProcesses(), []);
	} finally {
		assert.deepEqual(await harness.stop(), []);
	}
});

test("answers with thinking and text, and sends Pi's instructions and tools", { skip, timeout: TIMEOUT }, async () => {
	const harness = await startPi({ responder, files: { "AGENTS.md": "E2E-RULE: always mention PINEAPPLE.\n" } });
	try {
		await harness.selectFakeModel();
		const request = await ask(harness, "hello ALPHA");
		assert.match(contentsText(request), /E2E-RULE: always mention PINEAPPLE/u);
		assert.doesNotMatch(systemText(request), /E2E-RULE/u, "agy keeps its own system prompt");
		// Pi's introduction and docs pointers are left out wherever they would go.
		for (const text of [systemText(request), contentsText(request)]) {
			assert.doesNotMatch(text, /running inside pi|Pi documentation/u);
		}
		assert.ok(functionNames(request).includes("mcp_pi_read"));
		assert.ok(!functionNames(request).includes("run_command"), "agy's own tools must not be offered");
		const message = await lastAssistant(harness);
		assert.ok(message.content.some((block) => block.type === "thinking" && block.thinking.includes("Let me think.")));
		assert.ok(message.content.some((block) => block.type === "text" && block.text === "REPLY ALPHA"));
	} finally {
		assert.deepEqual(await harness.stop(), []);
	}
});

test("runs a Pi tool that the model calls and returns its result", { skip, timeout: TIMEOUT }, async () => {
	const harness = await startPi({ responder, files: { "notes.txt": "MANGO-CONTENT\n" } });
	try {
		await harness.selectFakeModel();
		await ask(harness, "READ notes.txt");
		const messages = await harness.client.getMessages();
		const result = messages.find((m) => m.role === "toolResult");
		assert.ok(result && result.role === "toolResult" && result.toolName === "read");
		const message = await lastAssistant(harness);
		assert.ok(
			message.content.some((block) => block.type === "text" && block.text.includes("MANGO-CONTENT")),
			JSON.stringify(message.content),
		);
	} finally {
		assert.deepEqual(await harness.stop(), []);
	}
});

test("replays history after a tree rewind and copies the agy session for a clone", { skip, timeout: TIMEOUT * 2 }, async () => {
	const harness = await startPi({ responder, extensions: [TREE_COMMAND], files: { "AGENTS.md": "E2E-RULE: be brief.\n" } });
	try {
		await harness.selectFakeModel();
		await ask(harness, "first ALPHA");
		const second = await ask(harness, "second BRAVO");
		// A continued session receives native history, not a replay.
		assert.ok(second.contents.length >= 3);
		assert.match(contentsText(second), /ALPHA/u);
		assert.equal(contentsText(second).match(/E2E-RULE/gu)?.length, 1, "a continued session gets Pi's instructions once");

		// Rewind to the first reply: agy has seen BRAVO since, so the history is replayed.
		const { entries } = await harness.client.getEntries();
		const firstReply = entries.find((entry) => entry.type === "message" && entry.message.role === "assistant");
		assert.ok(firstReply);
		await harness.client.prompt(`/e2e-tree ${firstReply.id}`);
		const rewound = await ask(harness, "third CHARLIE");
		assert.equal(rewound.contents.length, 1, "a replay is one prompt");
		const replayText = contentsText(rewound);
		assert.match(replayText, /Conversation history/u);
		assert.match(replayText, /ALPHA/u);
		assert.doesNotMatch(replayText, /BRAVO/u);
		assert.match(replayText, /E2E-RULE/u, "a new agy session needs Pi's instructions");

		// A clone continues a copy of the same agy session.
		const before = await bindings(harness);
		await harness.client.clone();
		const cloned = await ask(harness, "fourth DELTA");
		assert.ok(cloned.contents.length >= 3, "a clone should not need a replay");
		assert.match(contentsText(cloned), /CHARLIE/u);
		assert.match(contentsText(cloned), /E2E-RULE/u, "a copied agy session keeps Pi's instructions");
		const after = await bindings(harness);
		assert.notEqual(after.at(-1), before.at(-1), "the clone must use its own agy session");
	} finally {
		assert.deepEqual(await harness.stop(), []);
	}
});

test("continues after /compact with the summary", { skip, timeout: TIMEOUT }, async () => {
	const harness = await startPi({ responder, settings: { compaction: { keepRecentTokens: 1 } } });
	try {
		await harness.selectFakeModel();
		await ask(harness, "first ALPHA");
		await ask(harness, "second BRAVO");
		await harness.client.compact();
		const request = await ask(harness, "after ECHO");
		assert.match(contentsText(request), /SUMMARY-TEXT/u);
		const message = await lastAssistant(harness);
		assert.ok(message.content.some((block) => block.type === "text" && block.text.includes("ECHO")));
	} finally {
		assert.deepEqual(await harness.stop(), []);
	}
});

test("passes a long Pi tool result on whole, with a note that leads to the lines left out", { skip, timeout: TIMEOUT }, async () => {
	const outputs: string[] = [];
	const longOutput = (request: GeminiRequest): GeminiPart[] => {
		const last = request.contents.at(-1);
		const response = last?.parts.find((part) => "functionResponse" in part);
		if (!response) {
			const command = "seq -f 'line %06g xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' 1 3000";
			return [{ functionCall: { name: "mcp_pi_bash", args: { command, toolSummary: "Print lines" } } }];
		}
		const output = JSON.stringify(response);
		outputs.push(output);
		const note = /in full: (\S+) .*?mcp_pi_read offset=(\d+) limit=(\d+)/u.exec(output);
		if (outputs.length > 1 || !note) return [{ text: "done" }];
		const args = { path: note[1], offset: Number(note[2]), limit: Number(note[3]), toolSummary: "Read the rest" };
		return [{ functionCall: { name: "mcp_pi_read", args } }];
	};
	const harness = await startPi({ responder: longOutput });
	try {
		await harness.selectFakeModel();
		await harness.client.promptAndWait("print many lines", undefined, TIMEOUT);
		assert.equal(outputs.length, 2, "the note did not lead to a read");
		assert.ok(outputs.every((output) => !output.includes("was truncated")), "agy cut a result");
		const [shown, read] = outputs;
		assert.match(shown ?? "", /line 003000/u);
		const firstLeftOut = Number(/shortened: lines (\d+)-/u.exec(shown ?? "")?.[1]);
		// Pi keeps the end of the output, so result line N shows output line (first shown + N - 1).
		const firstShown = Number(/Showing lines (\d+)-/u.exec(shown ?? "")?.[1]);
		const expected = `line ${String(firstShown + firstLeftOut - 1).padStart(6, "0")}`;
		assert.ok(!shown?.includes(expected) && read?.includes(expected), `the read did not start at ${expected}`);
	} finally {
		assert.deepEqual(await harness.stop(), []);
	}
});
