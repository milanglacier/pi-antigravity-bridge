import * as path from "node:path";
import type { ImageContent, Message, SystemMessage, TextContent } from "@earendil-works/pi-ai";
import type { AcpContentBlock } from "./acp/protocol.ts";
import { IMAGE_EXTENSIONS } from "./mcp/history.ts";
import { charStart, lineAt, sha256, writeOnce } from "./text.ts";

/** Pi messages that `agy` sees as conversation turns. System messages travel separately. */
export type ConversationMessage = Exclude<Message, SystemMessage>;

export function conversationMessages(messages: readonly Message[]): ConversationMessage[] {
	return messages.filter((message): message is ConversationMessage => message.role !== "system");
}

function contentKey(content: string | ReadonlyArray<TextContent | ImageContent>): unknown[] {
	if (typeof content === "string") return [{ t: content }];
	return content.map((block) => (block.type === "text" ? { t: block.text } : { i: sha256(block.data) }));
}

/**
 * The parts of a message that `agy` has seen. Thinking, usage and other
 * metadata stay out, so changes to them do not count as a different history.
 * The keys feed hashes that are saved in Pi sessions, so changing them makes
 * every saved session replay its history once.
 */
function messageKey(message: ConversationMessage): unknown {
	switch (message.role) {
		case "user":
			return { r: "u", c: contentKey(message.content) };
		case "assistant":
			return {
				r: "a",
				c: message.content.flatMap((block): unknown[] => {
					if (block.type === "text") return [{ t: block.text }];
					if (block.type === "toolCall") return [{ id: block.id, n: block.name, a: block.arguments }];
					return [];
				}),
			};
		case "toolResult":
			return { r: "t", id: message.toolCallId, e: message.isError, c: contentKey(message.content) };
	}
}

/**
 * Hash chain over a message list: entry `i` identifies the first `i` messages.
 * Comparing one entry with a stored hash tells whether a stored history is a
 * prefix of the current one.
 */
export function prefixHashes(messages: readonly ConversationMessage[]): string[] {
	const hashes = [""];
	let previous = "";
	for (const message of messages) {
		previous = sha256(previous + JSON.stringify(messageKey(message)));
		hashes.push(previous);
	}
	return hashes;
}

/** A piece of prompt content: text, or an image. */
export type Segment = { text: string } | { image: ImageContent };

/** One message rendered for a prompt. */
export interface Entry {
	segments: Segment[];
}

function contentSegments(content: string | ReadonlyArray<TextContent | ImageContent>): Segment[] {
	if (typeof content === "string") return [{ text: content }];
	return content.map((block) => (block.type === "text" ? { text: block.text } : { image: block }));
}

/** Render a message with a role label, as used for history and mixed updates. */
export function labeledEntry(message: ConversationMessage, modelName: (piToolName: string) => string): Entry {
	switch (message.role) {
		case "user":
			return { segments: [{ text: "[user]\n" }, ...contentSegments(message.content)] };
		case "assistant": {
			const segments: Segment[] = [];
			const text = message.content
				.filter((block): block is TextContent => block.type === "text")
				.map((block) => block.text)
				.join("\n");
			if (text) segments.push({ text: `[assistant]\n${text}` });
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				segments.push({
					text: `${segments.length ? "\n" : ""}[tool call] ${modelName(block.name)} (id ${block.id})\n${JSON.stringify(block.arguments)}`,
				});
			}
			return { segments: segments.length ? segments : [{ text: "[assistant]\n(no text)" }] };
		}
		case "toolResult": {
			const status = message.isError ? " (error)" : "";
			return {
				segments: [
					{ text: `[tool result] ${modelName(message.toolName)} (id ${message.toolCallId})${status}\n` },
					...contentSegments(message.content),
				],
			};
		}
	}
}

/** Render a user message as plain prompt content. */
export function userEntry(content: string | ReadonlyArray<TextContent | ImageContent>): Entry {
	return { segments: contentSegments(content) };
}

export interface PromptLimits {
	/** Inline text budget in UTF-8 bytes. `agy` cuts one prompt at 192,000 bytes. */
	textBytes: number;
	/** Inline image budget for images from history. */
	historyImageBytes: number;
	historyImages: number;
}

export const DEFAULT_LIMITS: PromptLimits = {
	textBytes: 150_000,
	historyImageBytes: 4_000_000,
	historyImages: 8,
};

export interface PromptOptions {
	/** Directory for files the prompt refers to. */
	fileDir: string;
	/** Whether the model accepts images. */
	images: boolean;
	/** Name of the tool the model reads saved files with. */
	readTool: string;
	limits?: PromptLimits;
}

export interface PromptParts {
	/** Text before the history. */
	header?: string;
	/** Older messages, oldest first. The newest that fit stay inline; the rest go to a file. */
	history: Entry[];
	/** Text between the history and the current messages. */
	separator?: string;
	/** Messages to answer now; always inline. */
	current: Entry[];
	footer?: string;
}

const NOTE_BYTES = 600;

/** Inline size of an entry: its text plus the blank line that follows it in the prompt. */
function textBytes(entry: Entry): number {
	let bytes = 2;
	for (const segment of entry.segments) if ("text" in segment) bytes += Buffer.byteLength(segment.text);
	return bytes;
}

function readHint(options: PromptOptions): string {
	return `use the ${options.readTool} tool to read it`;
}

/** Save an image under its content hash and return a text marker that points to it. */
function imageMarker(image: ImageContent, options: PromptOptions): string {
	const file = path.join(options.fileDir, `${sha256(image.data)}.${IMAGE_EXTENSIONS[image.mimeType] ?? "bin"}`);
	writeOnce(file, Buffer.from(image.data, "base64"));
	return `[image: ${file} - ${readHint(options)}]`;
}

function entryText(entry: Entry, options: PromptOptions): string {
	return entry.segments.map((segment) => ("text" in segment ? segment.text : imageMarker(segment.image, options))).join("");
}

/**
 * Shorten an entry whose text alone exceeds the budget. Its start and its end
 * stay inline, because requests such as Pi's summaries put their instructions
 * at the end; the middle is left to a file that holds the full text.
 */
function cutEntry(entry: Entry, budget: number, options: PromptOptions): Entry {
	const full = entryText(entry, options);
	const file = path.join(options.fileDir, `message-${sha256(full).slice(0, 16)}.md`);
	writeOnce(file, full);
	const buffer = Buffer.from(full);
	const room = Math.max(0, budget - NOTE_BYTES);
	const headEnd = charStart(buffer, Math.floor(room / 2));
	const tailStart = Math.max(headEnd, charStart(buffer, buffer.length - (room - headEnd)));
	// Pi's read tool counts lines and the history tool counts bytes, so the note gives both.
	const firstLine = lineAt(buffer, headEnd);
	const lastLine = lineAt(buffer, tailStart);
	const note =
		`\n\n[Lines ${firstLine}-${lastLine} (bytes ${headEnd}-${tailStart}) of this ${buffer.length}-byte message ` +
		`are left out here. The full message is in ${file}; use the ${options.readTool} tool to read that part before you answer.]\n\n`;
	const text = buffer.subarray(0, headEnd).toString("utf8") + note + buffer.subarray(tailStart).toString("utf8");
	const images = entry.segments.filter((segment) => "image" in segment);
	return { segments: [{ text }, ...images] };
}

/**
 * Turn rendered messages into ACP prompt blocks that fit in one `agy` step.
 * Current messages stay inline. History fills the remaining text budget from
 * the newest message back; older history is written to a Markdown file that
 * the prompt points to. History images beyond their budget are saved as files
 * and replaced by a marker.
 */
export function buildPrompt(parts: PromptParts, options: PromptOptions): AcpContentBlock[] {
	const limits = options.limits ?? DEFAULT_LIMITS;
	const fixed = [parts.header, parts.separator, parts.footer].reduce((sum, text) => sum + Buffer.byteLength(text ?? ""), 0);
	// Room for the note that points to omitted history.
	let remaining = limits.textBytes - fixed - NOTE_BYTES;

	const current: Entry[] = [];
	const currentBudget = Math.max(remaining, 0);
	const currentBytes = parts.current.reduce((sum, entry) => sum + textBytes(entry), 0);
	if (currentBytes > currentBudget) {
		const share = Math.floor(currentBudget / Math.max(parts.current.length, 1));
		for (const entry of parts.current) current.push(textBytes(entry) > share ? cutEntry(entry, share, options) : entry);
	} else {
		current.push(...parts.current);
	}
	remaining -= current.reduce((sum, entry) => sum + textBytes(entry), 0);

	const inlineHistory: Entry[] = [];
	let firstInline = parts.history.length;
	for (let i = parts.history.length - 1; i >= 0; i--) {
		const entry = parts.history[i];
		if (!entry) continue;
		const bytes = textBytes(entry);
		if (bytes > remaining) break;
		remaining -= bytes;
		inlineHistory.unshift(entry);
		firstInline = i;
	}

	const blocks: AcpContentBlock[] = [];
	let text = parts.header ?? "";
	const flushText = () => {
		if (text) blocks.push({ type: "text", text });
		text = "";
	};
	const omitted = parts.history.slice(0, firstInline);
	if (omitted.length > 0) {
		const body = omitted.map((entry) => entryText(entry, options)).join("\n\n");
		const file = path.join(options.fileDir, `transcript-${sha256(body).slice(0, 16)}.md`);
		writeOnce(file, `${body}\n`);
		text += `[The ${omitted.length} oldest messages of this history are in ${file}. Before you continue, ${readHint(options)}.]\n\n`;
	}

	let imageBytes = 0;
	let imageCount = 0;
	const historyImageInline = new Set<ImageContent>();
	for (let i = inlineHistory.length - 1; i >= 0; i--) {
		for (const segment of [...(inlineHistory[i]?.segments ?? [])].reverse()) {
			if (!("image" in segment)) continue;
			const size = segment.image.data.length;
			if (imageCount >= limits.historyImages || imageBytes + size > limits.historyImageBytes) continue;
			imageCount++;
			imageBytes += size;
			historyImageInline.add(segment.image);
		}
	}

	const emit = (entry: Entry, inlineImage: (image: ImageContent) => boolean) => {
		for (const segment of entry.segments) {
			if ("text" in segment) {
				text += segment.text;
			} else if (options.images && inlineImage(segment.image)) {
				flushText();
				blocks.push({ type: "image", data: segment.image.data, mimeType: segment.image.mimeType });
			} else {
				text += imageMarker(segment.image, options);
			}
		}
		text += "\n\n";
	};
	for (const entry of inlineHistory) emit(entry, (image) => historyImageInline.has(image));
	text += parts.separator ?? "";
	for (const entry of current) emit(entry, () => true);
	text = text.replace(/\n\n$/u, "");
	text += parts.footer ?? "";
	flushText();
	return blocks;
}
