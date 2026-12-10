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

/** Is `record[key]`, when present, a string? */
function optionalString(record: Record<string, unknown>, key: string): boolean {
	const value = record[key];
	return value === undefined || typeof value === "string";
}

/** Is `record[key]`, when present, a number? */
function optionalNumber(record: Record<string, unknown>, key: string): boolean {
	const value = record[key];
	return value === undefined || typeof value === "number";
}

/** The `usage` of a `session/prompt` result whose fields are well formed. */
export function isAcpPromptUsage(value: unknown): value is AcpPromptUsage {
	return (
		isRecord(value) &&
		optionalNumber(value, "inputTokens") &&
		optionalNumber(value, "outputTokens") &&
		optionalNumber(value, "cachedReadTokens") &&
		optionalNumber(value, "cachedWriteTokens") &&
		optionalNumber(value, "thoughtTokens") &&
		optionalNumber(value, "totalTokens")
	);
}

/** An `initialize` result; this extension reads only the protocol version. */
export function isAcpInitializeResult(value: unknown): value is AcpInitializeResult {
	if (!isRecord(value) || typeof value.protocolVersion !== "number") return false;
	const info = value.agentInfo;
	if (info !== undefined && !(isRecord(info) && typeof info.name === "string" && typeof info.version === "string")) return false;
	return value.agentCapabilities === undefined || isRecord(value.agentCapabilities);
}

/** A `session/update` notification whose fields are well formed. */
export function isAcpSessionNotification(value: unknown): value is AcpSessionNotification {
	return (
		isRecord(value) &&
		typeof value.sessionId === "string" &&
		isRecord(value.update) &&
		typeof value.update.sessionUpdate === "string"
	);
}

function isAcpToolCall(value: unknown): value is AcpToolCallUpdate {
	if (!isRecord(value) || typeof value.toolCallId !== "string") return false;
	return optionalString(value, "name") && optionalString(value, "title") && optionalString(value, "kind") && optionalString(value, "status");
}

/** A `session/request_permission` request whose fields are well formed. */
export function isAcpPermissionRequest(value: unknown): value is AcpPermissionRequest {
	if (!isRecord(value) || typeof value.sessionId !== "string") return false;
	if (value.toolCall !== undefined && !isAcpToolCall(value.toolCall)) return false;
	return (
		Array.isArray(value.options) &&
		value.options.every(
			(option) =>
				isRecord(option) &&
				typeof option.optionId === "string" &&
				typeof option.name === "string" &&
				optionalString(option, "kind"),
		)
	);
}

function isAcpAvailableModel(value: unknown): value is AcpAvailableModel {
	return isRecord(value) && typeof value.modelId === "string" && typeof value.name === "string" && optionalString(value, "description");
}

function isAcpConfigOptionChoice(value: unknown): value is AcpConfigOptionChoice {
	return isRecord(value) && typeof value.value === "string" && typeof value.name === "string" && optionalString(value, "description");
}

/** The `configOptions` of a session result or a `session/set_config_option` result. */
export function isAcpConfigOptionList(value: unknown): value is AcpConfigOption[] {
	return (
		Array.isArray(value) &&
		value.every(
			(option) =>
				isRecord(option) &&
				typeof option.id === "string" &&
				typeof option.name === "string" &&
				typeof option.type === "string" &&
				typeof option.currentValue === "string" &&
				optionalString(option, "category") &&
				(option.options === undefined || (Array.isArray(option.options) && option.options.every(isAcpConfigOptionChoice))),
		)
	);
}

function isAcpTier(value: unknown): value is AcpTier {
	return isRecord(value) && typeof value.id === "string" && typeof value.name === "string" && optionalString(value, "upgradeUri");
}

function isSessionModels(value: unknown): value is AcpSessionResult["models"] {
	if (value === undefined) return true;
	if (!isRecord(value)) return false;
	if (value.currentModelId !== undefined && typeof value.currentModelId !== "string") return false;
	return (
		value.availableModels === undefined ||
		(Array.isArray(value.availableModels) && value.availableModels.every(isAcpAvailableModel))
	);
}

function isSessionMeta(value: unknown): value is AcpSessionMeta {
	if (value === undefined) return true;
	if (!isRecord(value)) return false;
	const antigravity = value.antigravity;
	if (antigravity === undefined) return true;
	if (!isRecord(antigravity)) return false;
	return antigravity.tier === undefined || isAcpTier(antigravity.tier);
}

/** A `session/new`, `session/resume`, or `session/fork` result whose fields are well formed. */
export function isAcpSessionResult(value: unknown): value is AcpSessionResult {
	if (!isRecord(value)) return false;
	if (value.sessionId !== undefined && typeof value.sessionId !== "string") return false;
	if (!isSessionModels(value.models)) return false;
	if (value.configOptions !== undefined && !isAcpConfigOptionList(value.configOptions)) return false;
	return isSessionMeta(value._meta);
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
