import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import type { SystemMessage } from "@earendil-works/pi-ai";
import { readHistoryFile } from "../src/mcp/history.ts";
import { agyInstructions, buildPrompt, type Entry, instructionsBlock } from "../src/transcript.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-transcript-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const options = {
	fileDir: dir,
	images: true,
	readTool: "mcp_pi_read",
	limits: { textBytes: 2_000, instructionsBytes: 1_000, historyImageBytes: 100, historyImages: 1 },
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

test("sends Pi's instructions, context files, and skills to agy, but not Pi's introduction, tool list, or docs", () => {
	const sections = {
		preamble:
			"You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.",
		tools: "<tools>\n- read: Read file contents\n</tools>",
		rules: "<rules>\n- RULE-TEXT\n</rules>",
		docs: "<docs>\nPi documentation (read only when asked)\n</docs>",
		project_context: "<project_context>\nAGENTS-TEXT\n</project_context>",
		skills: "<skills>\nSKILL-TEXT\n</skills>",
		cwd: "<cwd>\n/work\n</cwd>",
	};
	const kept = [sections.rules, sections.project_context, sections.skills, sections.cwd].join("\n\n");
	const system = (content: string, value?: Record<string, string>): SystemMessage => ({
		role: "system",
		content,
		...(value ? { sections: value } : {}),
		timestamp: 0,
	});
	assert.equal(agyInstructions([system("", sections)]), kept);

	// An extension that extends the prompt replaces it with plain text.
	const forced = `${Object.values(sections).join("\n\n")}\n\nEXTENSION-TEXT`;
	assert.equal(agyInstructions([system(forced)]), `${kept}\n\nEXTENSION-TEXT`);

	const custom = { preamble: "CUSTOM-PROMPT", tools: "<tools>\nEXTENSION-TOOLS\n</tools>", cwd: sections.cwd };
	assert.equal(agyInstructions([system("", custom)]), Object.values(custom).join("\n\n"));
});

test("keeps long instructions from crowding out the message to answer", () => {
	const instructions = `START ${"rule ".repeat(400)}END`;
	const block = instructionsBlock(instructions, options);
	assert.ok(Buffer.byteLength(block) <= 1_200);
	assert.match(block, /^\[Instructions\][\s\S]*START/u);
	assert.doesNotMatch(block, /END/u);
	const file = /The full text is in (\S+);/u.exec(block)?.[1];
	assert.ok(file, block);
	assert.equal(fs.readFileSync(file, "utf8"), instructions);

	const message = `MESSAGE ${"word ".repeat(40)}`;
	const blocks = buildPrompt({ header: block, history: [], current: [text(message)] }, options);
	const prompt = blocks.map((part) => (part.type === "text" ? part.text : "")).join("");
	assert.ok(prompt.includes(message), "the message to answer stays whole");
});
