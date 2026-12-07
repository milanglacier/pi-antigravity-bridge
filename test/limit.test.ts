import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { limitToolResult, TOOL_RESULT_MAX_BYTES } from "../src/mcp/limit.ts";
import type { McpToolResult } from "../src/mcp/server.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-limit-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const options = { dir, reader: { name: "mcp_pi_read", offset: "line" as const } };

function textOf(result: McpToolResult): string {
	return result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

test("passes a long tool result on in a size agy keeps whole, and says how to read the lines left out", () => {
	const short: McpToolResult = { content: [{ type: "text", text: "short" }], isError: false };
	assert.equal(limitToolResult(short, options), short);

	const piNote = "[Showing lines 1-3000 of 3000. Full output: /tmp/pi-bash.log]";
	const lines = [...Array.from({ length: 3_000 }, (_, i) => `line ${i + 1} ${"x".repeat(40)}`), "", piNote];
	const result = limitToolResult({ content: [{ type: "text", text: lines.join("\n") }], isError: true }, options);
	const out = textOf(result);
	assert.ok(Buffer.byteLength(out) <= TOOL_RESULT_MAX_BYTES);
	assert.equal(result.isError, true);
	assert.match(out, /^\[Tool result shortened: lines \d+-\d+ of 3002 /u);
	assert.ok(out.includes("line 1 x") && out.endsWith(piNote), "the start or the end is missing");

	const [, first, last] = /lines (\d+)-(\d+)/u.exec(out) ?? [];
	const file = /in full: (\S+) /u.exec(out)?.[1];
	const limit = Number(/limit=(\d+)/u.exec(out)?.[1]);
	assert.ok(file && first && last && limit > 0);
	assert.deepEqual(fs.readFileSync(file, "utf8").split("\n"), lines);
	const left = lines.slice(Number(first) - 1, Number(last));
	assert.ok(out.includes(`${lines[Number(first) - 2]}\n`) && !out.includes(`${left[0]}\n`), "the first left-out line is wrong");
	assert.ok(out.includes(`${lines[Number(last)]}\n`) && !out.includes(`${left.at(-1)}\n`), "the last left-out line is wrong");
	// One page of the suggested size fits through agy without being cut again.
	assert.ok(Buffer.byteLength(left.slice(0, limit).join("\n")) <= TOOL_RESULT_MAX_BYTES);
});
