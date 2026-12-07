import * as path from "node:path";
import { charStart, lineAt, sha256, writeOnce } from "../text.ts";
import type { FileReader } from "./history.ts";
import type { McpToolResult } from "./server.ts";

/**
 * `agy` cuts the text of a tool result longer than 10 KiB down to a preview,
 * without saying which part is missing, and keeps the full text where the
 * model cannot read it with Pi's tools. Results stay below this size instead.
 */
export const TOOL_RESULT_MAX_BYTES = 9_000;

/** Room for the note at the top and the marker in the middle. */
const NOTE_BYTES = 800;

/** Text per call when the model reads a saved file in parts; a page with its note stays under the limit. */
export const PAGE_BYTES = 8_000;

export interface LimitOptions {
	/** Directory for the full text of long results. */
	dir: string;
	reader: FileReader;
}

/**
 * Where the kept start ends: after the last line break before `end`. When
 * that would keep less than half of `end`, as with one very long line, the
 * cut falls inside the line instead.
 */
function headEnd(buffer: Buffer, end: number): number {
	const newline = buffer.lastIndexOf(10, end - 1);
	return newline + 1 >= end / 2 ? newline + 1 : charStart(buffer, end);
}

/** Where the kept end starts: at the first line start from `start` on, under the same rule as `headEnd`. */
function tailStart(buffer: Buffer, start: number): number {
	if (buffer[start - 1] === 10) return start;
	const newline = buffer.indexOf(10, start);
	const kept = buffer.length - (newline + 1);
	return newline !== -1 && kept >= (buffer.length - start) / 2 ? newline + 1 : charStart(buffer, start);
}

/**
 * Fit a Pi tool result into what `agy` passes on whole. A longer result keeps
 * its start and its end, cut at line breaks, so the notes that Pi's tools put
 * at either end survive. The full text is saved to a file, and a note at the
 * top says which lines are left out and how to read them. Images pass
 * unchanged, because `agy` does not count them toward the limit.
 */
export function limitToolResult(result: McpToolResult, options: LimitOptions): McpToolResult {
	const text = result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
	const buffer = Buffer.from(text);
	if (buffer.length <= TOOL_RESULT_MAX_BYTES) return result;

	const file = path.join(options.dir, `tool-result-${sha256(text).slice(0, 16)}.txt`);
	writeOnce(file, text);
	const room = TOOL_RESULT_MAX_BYTES - NOTE_BYTES;
	const cutStart = headEnd(buffer, Math.floor(room / 2));
	const cutEnd = Math.max(cutStart, tailStart(buffer, buffer.length - (room - cutStart)));
	const firstLine = lineAt(buffer, cutStart);
	const lastLine = lineAt(buffer, cutEnd - 1);
	const totalLines = lineAt(buffer, buffer.length);

	let read: string;
	if (options.reader.offset === "line") {
		const lineBytes = (cutEnd - cutStart) / (lastLine - firstLine + 1);
		const limit = Math.max(1, Math.floor(PAGE_BYTES / Math.max(lineBytes, 1)));
		read = `Read them with ${options.reader.name} offset=${firstLine} limit=${limit}, and repeat.`;
	} else {
		read = `Read them with ${options.reader.name} offset=${cutStart} (bytes ${cutStart}-${cutEnd}); each call returns the next page.`;
	}
	const note =
		`[Tool result shortened: lines ${firstLine}-${lastLine} of ${totalLines} are left out below. ` +
		`This result in full: ${file} (the line numbers refer to it). ${read} ` +
		"That file is what the tool returned, which the tool may have shortened already; " +
		"if the tool's own note names a file, that one has the complete output.]\n\n";
	const marker = `\n[... lines ${firstLine}-${lastLine} left out ...]\n`;
	const limited = note + buffer.subarray(0, cutStart).toString("utf8") + marker + buffer.subarray(cutEnd).toString("utf8");
	const images = result.content.filter((block) => block.type === "image");
	return { content: [{ type: "text", text: limited }, ...images], isError: result.isError };
}
