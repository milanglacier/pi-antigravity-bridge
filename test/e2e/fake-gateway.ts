import * as http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A local stand-in for the Gemini API that `agy` uses as its model gateway
 * when `AGY_LLM_GATEWAY_URL` is set. It lists one model, records every turn
 * request, and answers each with a scripted reply.
 */

export type GeminiPart =
	| { text: string; thought?: boolean }
	| { functionCall: { name: string; args: Record<string, unknown> } }
	| { functionResponse: { name: string; response: Record<string, unknown> } }
	| { inlineData: { mimeType: string; data: string } };

export interface GeminiContent {
	role: string;
	parts: GeminiPart[];
}

export interface GeminiRequest {
	model: string;
	contents: GeminiContent[];
	systemInstruction?: { parts: Array<{ text?: string }> };
	tools?: Array<{ functionDeclarations?: Array<{ name: string; description?: string }> }>;
}

/** Decides the reply parts for a turn request. */
export type Responder = (request: GeminiRequest) => GeminiPart[];

export const FAKE_MODEL_ID = "fake-model";

export class FakeGateway {
	readonly requests: GeminiRequest[] = [];
	private server?: http.Server;
	url = "";
	private readonly responder: Responder;

	constructor(responder: Responder = () => [{ text: "ok" }]) {
		this.responder = responder;
	}

	async start(): Promise<void> {
		const server = http.createServer((req, res) => void this.handle(req, res));
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		this.server = server;
		this.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	}

	async stop(): Promise<void> {
		const server = this.server;
		if (!server) return;
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}

	private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const url = req.url ?? "";
		if (req.method === "GET" && url.startsWith("/v1beta/models")) {
			sendJson(res, {
				models: [
					{
						name: `models/${FAKE_MODEL_ID}`,
						displayName: "Fake Model",
						supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
						inputTokenLimit: 200_000,
						outputTokenLimit: 8_000,
						thinking: true,
					},
				],
			});
			return;
		}
		const match = /^\/v1beta\/models\/([^:]+):(streamGenerateContent|generateContent)/u.exec(url);
		if (req.method !== "POST" || !match) {
			res.writeHead(404).end();
			return;
		}
		const body = JSON.parse(await readBody(req)) as Omit<GeminiRequest, "model">;
		const request: GeminiRequest = { ...body, model: match[1] ?? "" };
		const parts = isTitleRequest(request) ? [{ text: "Test Conversation" }] : this.reply(request);
		const response = {
			candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
			usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
		};
		if (match[2] === "streamGenerateContent") {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.end(`data: ${JSON.stringify(response)}\n\n`);
		} else {
			sendJson(res, response);
		}
	}

	private reply(request: GeminiRequest): GeminiPart[] {
		this.requests.push(request);
		return this.responder(request);
	}
}

/** `agy` asks for a conversation title on the side; it is not a turn. */
export function isTitleRequest(request: GeminiRequest): boolean {
	return systemText(request).startsWith("You are a conversation title generator");
}

export function systemText(request: GeminiRequest): string {
	return (request.systemInstruction?.parts ?? []).map((part) => part.text ?? "").join("\n");
}

/** Every text part in the request contents, joined. */
export function contentsText(request: GeminiRequest): string {
	return request.contents
		.flatMap((content) => content.parts)
		.map((part) => ("text" in part ? part.text : JSON.stringify(part)))
		.join("\n");
}

export function functionNames(request: GeminiRequest): string[] {
	return (request.tools ?? []).flatMap((tool) => tool.functionDeclarations ?? []).map((decl) => decl.name);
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
