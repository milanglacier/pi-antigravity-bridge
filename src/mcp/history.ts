import * as fs from "node:fs";
import * as path from "node:path";
import { charStart } from "../text.ts";
import { PAGE_BYTES } from "./limit.ts";
import { mcpToolName } from "./schema.ts";
import { modelToolName, type McpToolDeclaration, type McpToolResult } from "./server.ts";

/**
 * Prompts can point to files the bridge wrote: older history, the full text
 * of a long message, and images. The model reads them with Pi's read tool.
 * A session without it, such as the one for a summary request, gets this
 * read-only tool instead, which the bridge answers itself. Its calls never
 * reach Pi and never end a Pi turn.
 */
export const HISTORY_TOOL = "antigravity_read_history";

/** Pi's read tool. */
const PI_READ_TOOL = "read";

/** Whether a session with these Pi tools needs the history tool to read saved files. */
export function needsHistoryTool(tools: readonly { name: string }[]): boolean {
	return !tools.some((tool) => tool.name === PI_READ_TOOL);
}

/** The tool the model reads saved files with, and whether its `offset` counts lines or bytes. */
export interface FileReader {
	name: string;
	offset: "line" | "byte";
}

export function fileReader(tools: readonly { name: string }[]): FileReader {
	return needsHistoryTool(tools)
		? { name: HISTORY_TOOL_MODEL_NAME, offset: "byte" }
		: { name: modelToolName(mcpToolName(PI_READ_TOOL)), offset: "line" };
}

/** The name the model sees, for use in prompts. */
export const HISTORY_TOOL_MODEL_NAME = modelToolName(HISTORY_TOOL);

/** File extension for each image type that the bridge saves. */
export const IMAGE_EXTENSIONS: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/gif": "gif",
	"image/webp": "webp",
};

const IMAGE_TYPES = new Map(Object.entries(IMAGE_EXTENSIONS).map(([mimeType, extension]) => [`.${extension}`, mimeType]));

export const HISTORY_TOOL_DECLARATION: McpToolDeclaration = {
	name: HISTORY_TOOL,
	description:
		"Read a file that this conversation's prompt points to, such as earlier history, the full text of a long message, " +
		"or an image. It reads only those files. Text comes back in pages; each page says the offset to pass for the next one.",
	inputSchema: {
		type: "object",
		properties: {
			path: { type: "string", description: "The file path exactly as the prompt gives it" },
			offset: { type: "integer", description: "Byte offset to start reading at; 0 when omitted" },
		},
		required: ["path"],
	},
};

function failure(text: string): McpToolResult {
	return { content: [{ type: "text", text }], isError: true };
}

/** Answer a call to the history tool with files from `dir` only. */
export function readHistoryFile(dir: string, args: Record<string, unknown>): McpToolResult {
	if (typeof args.path !== "string" || !args.path) return failure("path is required.");
	let file: string;
	let root: string;
	try {
		file = fs.realpathSync(path.resolve(args.path));
		root = fs.realpathSync(dir);
	} catch {
		return failure(`${args.path} does not exist.`);
	}
	if (!file.startsWith(root + path.sep)) return failure("Only files that this conversation's prompt points to can be read.");

	const mimeType = IMAGE_TYPES.get(path.extname(file).toLowerCase());
	if (mimeType) return { content: [{ type: "image", data: fs.readFileSync(file).toString("base64"), mimeType }], isError: false };

	const buffer = fs.readFileSync(file);
	const offset = typeof args.offset === "number" && Number.isFinite(args.offset) ? charStart(buffer, Math.floor(args.offset)) : 0;
	if (offset >= buffer.length) return { content: [{ type: "text", text: `[End of file: it has ${buffer.length} bytes.]` }], isError: false };
	const next = charStart(buffer, offset + PAGE_BYTES);
	const page = buffer.subarray(offset, next).toString("utf8");
	const footer =
		next < buffer.length
			? `\n[Bytes ${offset}-${next} of ${buffer.length}. Call again with offset ${next} to read on.]`
			: `\n[Bytes ${offset}-${next} of ${buffer.length}. End of file.]`;
	return { content: [{ type: "text", text: page + footer }], isError: false };
}
