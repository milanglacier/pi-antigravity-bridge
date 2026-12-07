import { execFile } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildSpawnSpec } from "./acp/binary.ts";
import { BINDING_ENTRY_TYPE, type BindingRecord, BindingTracker } from "./bindings.ts";
import { AGY_NOT_FOUND, LOGIN_HINT, PROVIDER_ID, replayDir } from "./config.ts";
import { createAntigravityProvider, ProviderState } from "./provider.ts";
import { AgyRuntime } from "./runtime.ts";
import { createStream } from "./stream.ts";

/**
 * State for every Pi session in this process. Pi loads a new extension
 * instance for every session it switches to, and in-process subagents load
 * their own instance next to the parent's while sharing its provider
 * registry. They all share one `agy` process, one provider, and one record of
 * which `agy` session saw which history, so `/clone` can copy the `agy`
 * session of the session it came from, and one session cannot take over or
 * stop another's.
 */
interface SharedState {
	state: ProviderState;
	runtime: AgyRuntime;
	tracker: BindingTracker;
	provider: ReturnType<typeof createAntigravityProvider>;
	/** Working directory of each open Pi session, by Pi session id. */
	cwds: Map<string, string>;
}

const SHARED_KEY = Symbol.for("pi-antigravity-bridge.shared");
const globalStore = globalThis as { [SHARED_KEY]?: SharedState };

function sharedState(): SharedState {
	const existing = globalStore[SHARED_KEY];
	if (existing) return existing;
	const state = new ProviderState();
	const runtime = new AgyRuntime({ binary: () => state.binary(), env: () => state.env(), fileDir: replayDir });
	const tracker = new BindingTracker();
	const cwds = new Map<string, string>();
	const stream = createStream({
		runtime,
		tracker,
		cwd: (piSessionId) => (piSessionId ? cwds.get(piSessionId) : undefined) ?? process.cwd(),
		fileDir: replayDir,
	});
	const shared = { state, runtime, tracker, provider: createAntigravityProvider(state, stream), cwds };
	globalStore[SHARED_KEY] = shared;
	return shared;
}

function agyVersion(binary: string, env: Record<string, string | undefined>): Promise<string | undefined> {
	const spec = buildSpawnSpec(binary, ["--version"], env);
	return new Promise((resolve) => {
		execFile(
			spec.command,
			spec.args,
			{ env, timeout: 10_000, windowsHide: true, windowsVerbatimArguments: spec.windowsVerbatimArguments },
			(error, stdout) => resolve(error ? undefined : stdout.trim().split(/\r?\n/u)[0]),
		);
	});
}

export default function antigravityBridge(pi: ExtensionAPI): void {
	const { state, runtime, tracker, provider, cwds } = sharedState();
	// Registering the shared provider again replaces it with itself.
	pi.registerProvider(provider);
	let piSessionId: string | undefined;

	const saveRecords = (records: BindingRecord[]) => {
		for (const record of records) pi.appendEntry(BINDING_ENTRY_TYPE, record);
	};

	pi.on("session_start", (_event, ctx) => {
		piSessionId = ctx.sessionManager.getSessionId();
		tracker.addSource(ctx.sessionManager);
		cwds.set(piSessionId, ctx.cwd);
	});

	// Save which `agy` session saw this reply, right after the reply itself.
	pi.on("turn_end", (event) => {
		if (event.message.role !== "assistant") return undefined;
		const record = tracker.take(event.message.responseId);
		if (!record) return undefined;
		return { entries: [...event.entries, { type: "custom", customType: BINDING_ENTRY_TYPE, data: record }] };
	});

	pi.on("agent_end", () => {
		if (piSessionId) saveRecords(tracker.takeAll(piSessionId));
	});

	pi.on("model_select", async (event) => {
		if (event.model.provider === PROVIDER_ID || !piSessionId) return;
		await runtime.release(piSessionId);
		if (runtime.loadedCount === 0) await runtime.stop();
	});

	pi.on("session_shutdown", async () => {
		if (!piSessionId) return;
		const id = piSessionId;
		piSessionId = undefined;
		saveRecords(tracker.takeAll(id));
		tracker.removeSource(id);
		cwds.delete(id);
		await runtime.release(id);
		if (cwds.size === 0) await runtime.dispose();
	});

	pi.registerCommand("antigravity-status", {
		description: "Show the Antigravity CLI path, sign-in state, plan, and whether agy is running",
		handler: async (_args, ctx) => {
			const binary = state.binary();
			if (!binary) {
				ctx.ui.notify(AGY_NOT_FOUND, "error");
				return;
			}
			const env = state.env();
			const [version, signIn] = await Promise.all([agyVersion(binary, env), state.signInStatus(ctx.signal, true)]);
			const lines = [
				`agy: ${binary}${version ? ` (${version})` : ""}`,
				signIn.signedIn ? "Signed in" : `Not signed in${signIn.detail ? `: ${signIn.detail}` : ""}. ${LOGIN_HINT}`,
				`Plan: ${state.tier?.name ?? "unknown until the model list is refreshed"}`,
				...(state.probeError ? [`Model list refresh failed: ${state.probeError}`] : []),
				runtime.pid ? `agy process: running (pid ${runtime.pid})` : "agy process: not running",
			];
			ctx.ui.notify(lines.join("\n"), signIn.signedIn ? "info" : "warning");
		},
	});
}
