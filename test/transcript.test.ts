import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { readHistoryFile } from "../src/mcp/history.ts";
import { buildPrompt, type Entry } from "../src/transcript.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-transcript-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const options = {
	fileDir: dir,
	images: true,
	readTool: "mcp_pi_read",
	limits: { textBytes: 2_000, historyImageBytes: 100, historyImages: 1 },
};

const text = (value: string): Entry => ({ segments: [{ text: value }] });
const image = (data: string): Entry => ({
	segments: [{ text: "look:" }, { image: { type: "image", data, mimeType: "image/png" } }],
});

test("keeps the newest history inline and writes older history to a file the prompt points to", () => {
	const history = Array.from({ length: 10 }, (_, i) => text(`message ${i} ${"x".repeat(400)}`));
	const blocks = buildPrompt({ history, current: [text("CURRENT")] }, options);
	const prompt = blocks.map((block) => (block.type === "text" ? block.text : "")).join("");
	assert.ok(Buffer.byteLength(prompt) <= 2_000);
	assert.match(prompt, /message 9 /u);
	assert.doesNotMatch(prompt, /message 0 /u);
	assert.match(prompt, /CURRENT$/u);
	const file = /in (\S+transcript-\S+\.md)\./u.exec(prompt)?.[1];
	assert.ok(file && fs.readFileSync(file, "utf8").includes("message 0 "), "older history is missing from the file");
	assert.match(prompt, /mcp_pi_read/u);
});

test("keeps the start and the end of a long current message, and the history tool reads the middle", () => {
	// Pi's summary requests end with their instructions.
	const message = `START ${"a".repeat(3_000)} MIDDLE ${"b".repeat(3_000)} INSTRUCTIONS`;
	const blocks = buildPrompt({ history: [], current: [text(message)] }, options);
	const prompt = blocks.map((block) => (block.type === "text" ? block.text : "")).join("");
	assert.ok(Buffer.byteLength(prompt) <= 2_000);
	assert.match(prompt, /^START /u);
	assert.match(prompt, / INSTRUCTIONS$/u);
	assert.doesNotMatch(prompt, /MIDDLE/u);
	const file = /The full message is in (\S+\.md);/u.exec(prompt)?.[1];
	const offset = Number(/\(bytes (\d+)-/u.exec(prompt)?.[1]);
	assert.ok(file);
	const page = readHistoryFile(dir, { path: file, offset });
	assert.ok(!page.isError);
	assert.match(page.content.map((block) => (block.type === "text" ? block.text : "")).join(""), /MIDDLE/u);
	const outside = `${dir}-outside.md`;
	fs.writeFileSync(outside, "secret");
	try {
		assert.ok(readHistoryFile(dir, { path: outside }).isError, "a file outside the directory was read");
	} finally {
		fs.rmSync(outside, { force: true });
	}
});

test("sends current images inline and saves history images beyond the budget as files", () => {
	const older = Buffer.from("older image").toString("base64");
	const newer = Buffer.from("newer").toString("base64");
	const current = Buffer.from("current image").toString("base64");
	const blocks = buildPrompt({ history: [image(older), image(newer)], current: [image(current)] }, options);
	const inline = blocks.flatMap((block) => (block.type === "image" ? [block.data] : []));
	assert.deepEqual(inline, [newer, current]);
	const prompt = blocks.map((block) => (block.type === "text" ? block.text : "")).join("");
	const file = /\[image: (\S+) - /u.exec(prompt)?.[1];
	assert.ok(file && fs.readFileSync(file).toString() === "older image", "the older image was not saved");
});
