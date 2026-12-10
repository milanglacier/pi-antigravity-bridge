import { randomBytes } from "node:crypto";
import * as http from "node:http";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { CLIENT_NAME } from "../acp/connection.ts";
import { isRecord } from "../acp/protocol.ts";

/** Name of the MCP server as `agy` sees it. */
export const MCP_SERVER_NAME = "pi";

/** The name the model sees for a tool of this server: `agy` prefixes it with `mcp_<server>_`. */
export function modelToolName(mcpName: string): string {
	return `mcp_${MCP_SERVER_NAME}_${mcpName}`;
}

export interface McpToolDeclaration {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export interface McpToolResult {
	content: Array<TextContent | ImageContent>;
	isError: boolean;
}

export interface McpCall {
	name: string;
	arguments: Record<string, unknown>;
	/** Aborted when `agy` closes the HTTP request before the result is ready. */
	signal: AbortSignal;
}

/** One route serves one `agy` session's view of Pi's tools. */
export interface McpRoute {
	tools(): McpToolDeclaration[];
	call(call: McpCall): Promise<McpToolResult>;
}

const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

/**
 * By default `agy` hides MCP tools behind its `call_mcp_tool` and expects the
 * model to find them by reading schema files with `agy`'s own file tools,
 * which the bridge turns off. This flag makes `agy` offer each tool to the
 * model directly.
 */
const ALWAYS_LOAD_META = { "antigravity/alwaysLoad": true } as const;

/**
 * A loopback MCP server (streamable HTTP transport, JSON responses only) that
 * serves Pi's tools to `agy`. Each `agy` session gets its own route with a
 * secret path, so sessions cannot see each other's tools or calls.
 */
export class McpServer {
	private server?: http.Server;
	private port?: number;
	private readonly routes = new Map<string, McpRoute>();

	async start(): Promise<void> {
		if (this.server) return;
		const server = http.createServer((req, res) => void this.handle(req, res));
		// Held tool calls can last as long as Pi needs to run the tool.
		server.requestTimeout = 0;
		server.headersTimeout = 60_000;
		server.keepAliveTimeout = 5_000;
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => resolve());
		});
		server.unref();
		this.server = server;
		const address = server.address();
		if (address === null || typeof address === "string") throw new Error("The MCP server did not report a TCP port");
		this.port = address.port;
	}

	/** Register a route and return the URL `agy` connects to. */
	addRoute(route: McpRoute): { id: string; url: string } {
		if (this.port === undefined) throw new Error("The MCP server is not running");
		const id = randomBytes(18).toString("base64url");
		this.routes.set(id, route);
		return { id, url: `http://127.0.0.1:${this.port}/mcp/${id}` };
	}

	removeRoute(id: string): void {
		this.routes.delete(id);
	}

	async stop(): Promise<void> {
		const server = this.server;
		this.server = undefined;
		this.port = undefined;
		this.routes.clear();
		if (!server) return;
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}

	private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const match = /^\/mcp\/([A-Za-z0-9_-]+)$/u.exec(req.url ?? "");
		const route = match?.[1] ? this.routes.get(match[1]) : undefined;
		if (!route) {
			res.writeHead(404).end();
			return;
		}
		if (req.method === "DELETE") {
			res.writeHead(200).end();
			return;
		}
		if (req.method !== "POST") {
			// No server-to-client stream; tool list changes are picked up per session.
			res.writeHead(405, { Allow: "POST" }).end();
			return;
		}
		let body: unknown;
		try {
			body = JSON.parse(await readBody(req));
		} catch {
			sendJson(res, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
			return;
		}
		if (!isRecord(body) || typeof body.method !== "string") {
			sendJson(res, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
			return;
		}
		const id = body.id;
		if (id === undefined) {
			res.writeHead(202).end();
			return;
		}
		const params = isRecord(body.params) ? body.params : {};
		switch (body.method) {
			case "initialize":
				sendJson(res, {
					jsonrpc: "2.0",
					id,
					result: {
						protocolVersion:
							typeof params.protocolVersion === "string" ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION,
						capabilities: { tools: { listChanged: false } },
						serverInfo: { name: CLIENT_NAME, version: "0" },
					},
				});
				return;
			case "ping":
				sendJson(res, { jsonrpc: "2.0", id, result: {} });
				return;
			case "tools/list":
				sendJson(res, { jsonrpc: "2.0", id, result: { tools: route.tools().map((tool) => ({ ...tool, _meta: ALWAYS_LOAD_META })) } });
				return;
			case "tools/call": {
				const name = typeof params.name === "string" ? params.name : "";
				const args = isRecord(params.arguments) ? params.arguments : {};
				const controller = new AbortController();
				res.on("close", () => {
					if (!res.writableFinished) controller.abort();
				});
				let result: McpToolResult;
				try {
					result = await route.call({ name, arguments: args, signal: controller.signal });
				} catch (error) {
					result = {
						content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
						isError: true,
					};
				}
				if (!res.destroyed) sendJson(res, { jsonrpc: "2.0", id, result });
				return;
			}
			default:
				sendJson(res, { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${body.method}` } });
		}
	}
}

function readBody(req: http.IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

function sendJson(res: http.ServerResponse, payload: unknown): void {
	const body = JSON.stringify(payload);
	res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
	res.end(body);
}
