import * as fs from "node:fs";
import * as path from "node:path";
import type { Model, ModelThinkingLevel, ThinkingLevel, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { Env } from "./acp/binary.ts";
import { AcpConnection } from "./acp/connection.ts";
import { type AcpAvailableModel, type AcpConfigOption, type AcpSessionResult, type AcpTier, isAcpSessionResult } from "./acp/protocol.ts";
import { agyDataDir, agyEnv, API_ID, BASE_URL, PROVIDER_ID } from "./config.ts";

export type AntigravityModel = Model<typeof API_ID>;

const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
type Effort = (typeof EFFORTS)[number];
const EFFORT_VALUES: ReadonlySet<string> = new Set<string>(EFFORTS);

function isEffort(value: string): value is Effort {
	return EFFORT_VALUES.has(value);
}

/** Split a trailing effort suffix, as in `gemini-4-hydrogen-high`. */
function splitEffort(modelId: string): { base: string; effort: Effort } | undefined {
	for (const effort of EFFORTS) {
		const suffix = `-${effort}`;
		if (modelId.endsWith(suffix) && modelId.length > suffix.length) {
			return { base: modelId.slice(0, -suffix.length), effort };
		}
	}
	return undefined;
}

/**
 * Context window and output limits. `agy` compacts a conversation on its own
 * well before a model's advertised window, so the windows here are the points
 * where that happens, which keeps Pi's own compaction ahead of it.
 */
function modelLimits(modelId: string): { contextWindow: number; maxTokens: number; image: boolean } {
	const id = splitEffort(modelId)?.base ?? modelId;
	if (id.includes("gpt-oss")) return { contextWindow: 80_000, maxTokens: 16_384, image: false };
	if (id.startsWith("claude-")) return { contextWindow: 840_000, maxTokens: 64_000, image: true };
	if (id.startsWith("gemini-4-") || id.includes("orchestrator")) {
		return { contextWindow: 512_000, maxTokens: 65_536, image: true };
	}
	if (id === "gemini-3.8-flash") return { contextWindow: 256_000, maxTokens: 65_536, image: true };
	if (id === "gemini-2.5-flash") return { contextWindow: 128_000, maxTokens: 65_536, image: true };
	return { contextWindow: 200_000, maxTokens: 32_768, image: true };
}

function thinkingLevelMap(efforts: readonly Effort[]): ThinkingLevelMap {
	const map: ThinkingLevelMap = { off: null };
	for (const effort of EFFORTS) map[effort] = efforts.includes(effort) ? effort : null;
	return map;
}

export function makeModel(id: string, name: string, efforts: readonly Effort[]): AntigravityModel {
	const limits = modelLimits(id);
	return {
		id,
		name,
		api: API_ID,
		provider: PROVIDER_ID,
		baseUrl: BASE_URL,
		reasoning: efforts.length > 0,
		...(efforts.length > 0 ? { thinkingLevelMap: thinkingLevelMap(efforts) } : {}),
		input: limits.image ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: limits.contextWindow,
		maxTokens: limits.maxTokens,
	};
}

/**
 * Build Pi models from what `session/new` advertises. `agy` lists each
 * thinking level as its own model (`<id>-low`, `<id>-high`) and also offers
 * the bare model in the `model` option with a separate `thought_level`
 * option. Pi shows one model per bare id with the levels as thinking levels.
 */
export function modelsFromSession(
	availableModels: readonly AcpAvailableModel[] = [],
	configOptions: readonly AcpConfigOption[] = [],
): AntigravityModel[] {
	const modelOption = configOptions.find((option) => option.id === "model");
	const thoughtOption = configOptions.find((option) => option.id === "thought_level");
	const variants = new Map<string, Effort[]>();
	for (const model of availableModels) {
		const split = splitEffort(model.modelId);
		if (!split) continue;
		variants.set(split.base, [...(variants.get(split.base) ?? []), split.effort]);
	}
	const models = new Map<string, AntigravityModel>();
	const add = (id: string, name: string, efforts: Effort[]) => {
		if (models.has(id)) return;
		models.set(id, makeModel(id, name, EFFORTS.filter((effort) => efforts.includes(effort))));
	};
	for (const choice of modelOption?.options ?? []) {
		const efforts = variants.get(choice.value);
		if (efforts) {
			add(choice.value, choice.name || choice.value, efforts);
		} else if (modelOption?.currentValue === choice.value && thoughtOption?.options) {
			add(choice.value, choice.name || choice.value, thoughtOption.options.map((o) => o.value).filter(isEffort));
		} else {
			add(choice.value, choice.name || choice.value, []);
		}
	}
	for (const model of availableModels) {
		const split = splitEffort(model.modelId);
		if (split && (variants.get(split.base)?.length ?? 0) > 1) {
			add(split.base, model.name.replace(/\s*\([^)]*\)\s*$/u, "") || split.base, variants.get(split.base) ?? []);
		} else if (!models.has(model.modelId) && !(split && models.has(split.base))) {
			add(model.modelId, model.name || model.modelId, []);
		}
	}
	return [...models.values()];
}

export interface ModelSelection {
	/** Value for the `model` config option. */
	model: string;
	/** Value for the `thought_level` config option, when the session offers one. */
	thoughtLevel?: string;
}

/** Pick the closest thinking level that the model supports. */
function closestEffort(requested: ThinkingLevel | undefined, supported: readonly string[]): string | undefined {
	if (supported.length === 0) return undefined;
	if (!requested) return supported.includes("low") ? "low" : supported[0];
	if (supported.includes(requested)) return requested;
	const target = EFFORTS.indexOf(requested);
	for (let i = target; i >= 0; i--) {
		const effort = EFFORTS[i];
		if (effort && supported.includes(effort)) return effort;
	}
	for (let i = target + 1; i < EFFORTS.length; i++) {
		const effort = EFFORTS[i];
		if (effort && supported.includes(effort)) return effort;
	}
	return supported[0];
}

/** Map a Pi model id and thinking level to the config option values for a session. */
export function selectModel(
	modelId: string,
	reasoning: ThinkingLevel | undefined,
	configOptions: readonly AcpConfigOption[] = [],
	availableModels: readonly AcpAvailableModel[] = [],
): ModelSelection {
	const modelValues = new Set((configOptions.find((o) => o.id === "model")?.options ?? []).map((o) => o.value));
	const thoughtValues = (configOptions.find((o) => o.id === "thought_level")?.options ?? []).map((o) => o.value);
	const variantEfforts = EFFORTS.filter((effort) =>
		availableModels.some((model) => model.modelId === `${modelId}-${effort}`),
	);
	if (modelValues.has(modelId)) {
		const effort = closestEffort(reasoning, variantEfforts.length ? variantEfforts : thoughtValues);
		return effort && thoughtValues.length ? { model: modelId, thoughtLevel: effort } : { model: modelId };
	}
	const effort = closestEffort(reasoning, variantEfforts);
	return effort ? { model: `${modelId}-${effort}` } : { model: modelId };
}

/** Pi's thinking level label for what was sent to `agy`. */
export function providerThinkingLevel(selection: ModelSelection): ModelThinkingLevel | undefined {
	const effort = selection.thoughtLevel ?? splitEffort(selection.model)?.effort;
	return effort && isEffort(effort) ? effort : undefined;
}

export interface ProbeResult {
	models: AntigravityModel[];
	tier?: AcpTier;
}

/**
 * Read the model list from a short-lived `agy acp` process: open one session,
 * read its models, close it, kill the process tree, and delete the empty
 * conversation file the session leaves behind. No model request is made.
 */
export async function probeModels(binary: string, env: Env, signal: AbortSignal): Promise<ProbeResult> {
	const connection = new AcpConnection(binary, ["acp", "--disable-telemetry"], agyEnv(env));
	let sessionId: string | undefined;
	try {
		await connection.initialize(signal);
		const result = await connection.request("session/new", { cwd: process.cwd(), mcpServers: [] }, { signal, timeoutMs: 60_000 });
		if (!isAcpSessionResult(result) || result.sessionId === undefined) throw new Error("agy returned no session");
		const session: AcpSessionResult = result;
		sessionId = session.sessionId;
		await connection.request("session/close", { sessionId }, { timeoutMs: 5_000 }).catch(() => undefined);
		const models = modelsFromSession(session.models?.availableModels, session.configOptions);
		if (models.length === 0) throw new Error("agy returned no models");
		return { models, tier: session._meta?.antigravity?.tier };
	} finally {
		await connection.close();
		if (sessionId) removeConversationFiles(env, sessionId);
	}
}

/** Delete the database files of a conversation that never held a turn. */
export function removeConversationFiles(env: Env, sessionId: string): void {
	if (!/^[A-Za-z0-9-]+$/u.test(sessionId)) return;
	const dir = path.join(agyDataDir(env), "conversations");
	for (const suffix of [".db", ".db-wal", ".db-shm", ".db-journal"]) {
		try {
			fs.rmSync(path.join(dir, `${sessionId}${suffix}`), { force: true });
		} catch {
			// Windows can hold the file a moment after the process exits; it is only a leftover.
		}
	}
}
