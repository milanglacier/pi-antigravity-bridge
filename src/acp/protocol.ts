/**
 * The subset of the Agent Client Protocol (ACP) that this extension uses to
 * talk to `agy acp` over stdio. Messages are newline-delimited JSON-RPC 2.0.
 */

export type JsonRpcId = number | string;

export interface JsonRpcRequest {
	jsonrpc: "2.0";
	id: JsonRpcId;
	method: string;
	params?: unknown;
}

export interface JsonRpcNotification {
	jsonrpc: "2.0";
	method: string;
	params?: unknown;
}

export interface JsonRpcError {
	code: number;
	message: string;
	data?: unknown;
}

export interface JsonRpcSuccess {
	jsonrpc: "2.0";
	id: JsonRpcId;
	result: unknown;
}

export interface JsonRpcFailure {
	jsonrpc: "2.0";
	id: JsonRpcId | null;
	error: JsonRpcError;
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcSuccess | JsonRpcFailure;

export interface AcpInitializeResult {
	protocolVersion: number;
	agentCapabilities?: {
		loadSession?: boolean;
		promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
		sessionCapabilities?: Record<string, unknown>;
		mcpCapabilities?: { http?: boolean; sse?: boolean };
		_meta?: { antigravity?: { systemPrompt?: { append?: boolean } } };
	};
	agentInfo?: { name: string; version: string };
}

export interface AcpEnvVariable {
	name: string;
	value: string;
}

export interface AcpMcpServer {
	type: "http";
	name: string;
	url: string;
	headers: AcpEnvVariable[];
}

export interface AcpAvailableModel {
	modelId: string;
	name: string;
	description?: string;
}

export interface AcpConfigOptionChoice {
	value: string;
	name: string;
	description?: string;
}

export interface AcpConfigOption {
	id: string;
	name: string;
	category?: string;
	type: string;
	currentValue: string;
	options?: AcpConfigOptionChoice[];
}

export interface AcpTier {
	id: string;
	name: string;
	upgradeUri?: string;
}

export interface AcpSessionMeta {
	antigravity?: { tier?: AcpTier };
}

/** Result of `session/new`, `session/resume`, and `session/fork`. */
export interface AcpSessionResult {
	sessionId?: string;
	models?: { currentModelId?: string; availableModels?: AcpAvailableModel[] };
	configOptions?: AcpConfigOption[];
	_meta?: AcpSessionMeta;
}

export type AcpContentBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export interface AcpPromptUsage {
	inputTokens?: number;
	outputTokens?: number;
	cachedReadTokens?: number;
	cachedWriteTokens?: number;
	thoughtTokens?: number;
	totalTokens?: number;
}

export interface AcpPromptResult {
	stopReason: string;
	usage?: AcpPromptUsage;
}

export interface AcpToolCallUpdate {
	toolCallId: string;
	name?: string;
	title?: string;
	kind?: string;
	status?: string;
	rawInput?: unknown;
}

export type AcpSessionUpdate =
	| {
			sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk";
			content: { type: string; text?: string };
	  }
	| ({ sessionUpdate: "tool_call" | "tool_call_update" } & AcpToolCallUpdate)
	| { sessionUpdate: "usage_update"; used?: number; size?: number }
	| { sessionUpdate: string };

export interface AcpSessionNotification {
	sessionId: string;
	update: AcpSessionUpdate;
}

export interface AcpPermissionOption {
	optionId: string;
	name: string;
	kind?: string;
}

export interface AcpPermissionRequest {
	sessionId: string;
	toolCall?: AcpToolCallUpdate;
	options: AcpPermissionOption[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonRpcMessage(value: unknown): value is JsonRpcMessage {
	return isRecord(value) && value.jsonrpc === "2.0";
}

/**
 * Splits a byte stream into newline-delimited JSON-RPC messages. Feed it
 * decoded text; it keeps a partial trailing line until the next chunk.
 */
export class NdjsonParser {
	private buffer = "";
	private readonly onMessage: (message: JsonRpcMessage) => void;

	constructor(onMessage: (message: JsonRpcMessage) => void) {
		this.onMessage = onMessage;
	}

	push(chunk: string): void {
		this.buffer += chunk;
		let newline = this.buffer.indexOf("\n");
		while (newline !== -1) {
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			if (line) this.parse(line);
			newline = this.buffer.indexOf("\n");
		}
	}

	flush(): void {
		const rest = this.buffer.trim();
		this.buffer = "";
		if (rest) this.parse(rest);
	}

	private parse(line: string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			// agy can print non-protocol lines; they are not messages.
			return;
		}
		if (isJsonRpcMessage(parsed)) this.onMessage(parsed);
	}
}
