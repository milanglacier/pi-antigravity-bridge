import { isRecord } from "../acp/protocol.ts";
import { sha256 } from "../text.ts";

/**
 * `agy` exposes an MCP tool to the model as `mcp_<server>_<tool>`, and the
 * model API limits function names to 64 characters. The limit leaves room for
 * that prefix with a margin, and Pi tool names that would not fit get a stable
 * shortened alias.
 */
export const MAX_TOOL_NAME_LENGTH = 50;

/** The name a Pi tool has on the MCP server. */
export function mcpToolName(name: string): string {
	if (name.length <= MAX_TOOL_NAME_LENGTH && /^[A-Za-z0-9_-]+$/u.test(name)) return name;
	const safe = name.replace(/[^A-Za-z0-9_-]/gu, "_");
	if (safe.length <= MAX_TOOL_NAME_LENGTH) return safe;
	const hash = sha256(name).slice(0, 8);
	return `${safe.slice(0, MAX_TOOL_NAME_LENGTH - 9)}_${hash}`;
}

function literalType(value: unknown): string | undefined {
	if (typeof value === "string") return "string";
	if (typeof value === "boolean") return "boolean";
	if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
	return undefined;
}

function isLiteralBranch(node: unknown): node is { const: unknown } {
	return (
		isRecord(node) &&
		"const" in node &&
		Object.keys(node).every((key) => ["const", "type", "description", "title"].includes(key))
	);
}

function normalize(node: unknown, depth: number): unknown {
	if (depth > 32 || typeof node !== "object" || node === null) return node;
	if (Array.isArray(node)) return node.map((item) => normalize(item, depth + 1));
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(node)) {
		if (key !== "$schema" && key !== "$id") out[key] = value;
	}
	// Gemini function schemas drop `anyOf` of literals, which TypeBox emits for
	// `Type.Union([Type.Literal(...)])`. Express those as a plain `enum`.
	for (const key of ["anyOf", "oneOf"] as const) {
		const branches = out[key];
		if (Array.isArray(branches) && branches.length > 0 && branches.every(isLiteralBranch)) {
			const values = branches.map((branch) => branch.const);
			const types = new Set(values.map(literalType));
			delete out[key];
			out.enum = values;
			if (out.type === undefined && types.size === 1) {
				const [type] = types;
				if (type) out.type = type;
			}
		}
	}
	if ("const" in out && !Array.isArray(out.enum)) {
		out.enum = [out.const];
		const type = literalType(out.const);
		delete out.const;
		if (out.type === undefined && type) out.type = type;
	}
	if (out.type === undefined && isRecord(out.properties)) out.type = "object";
	for (const key of ["properties", "$defs", "definitions"] as const) {
		const map = out[key];
		if (isRecord(map)) {
			out[key] = Object.fromEntries(Object.entries(map).map(([name, value]) => [name, normalize(value, depth + 1)]));
		}
	}
	for (const key of ["items", "additionalProperties", "anyOf", "oneOf", "allOf", "not"] as const) {
		if (typeof out[key] === "object" && out[key] !== null) out[key] = normalize(out[key], depth + 1);
	}
	return out;
}

/** Turn a Pi tool's parameter schema into a plain JSON Schema object for MCP. */
export function toMcpInputSchema(parameters: unknown): Record<string, unknown> {
	let plain: unknown;
	try {
		// The JSON round trip drops TypeBox's symbol keys and undefined fields.
		plain = JSON.parse(JSON.stringify(parameters ?? {}));
	} catch {
		plain = {};
	}
	const normalized = normalize(plain, 0);
	if (!isRecord(normalized)) return { type: "object", properties: {} };
	return normalized.type === undefined ? { type: "object", ...normalized } : normalized;
}
