import { execFile } from "node:child_process";
import {
	type AuthContext,
	createProvider,
	type Provider,
	type ProviderEnv,
	type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { buildSpawnSpec, ENV_AGY_BIN, type Env, resolveAgyBinary } from "./acp/binary.ts";
import { abortError } from "./acp/connection.ts";
import type { AcpTier } from "./acp/protocol.ts";
import { type ProbeResult, probeModels } from "./catalog.ts";
import { AGY_NOT_FOUND, API_ID, CATALOG_MAX_AGE_MS, PROVIDER_ID } from "./config.ts";

export interface SignInStatus {
	signedIn: boolean;
	detail?: string;
}

/** A sign-in rarely ends during a session, so a signed-in answer is reused for ten minutes. */
const SIGNED_IN_CACHE_MS = 10 * 60_000;
/** A signed-out answer is checked again soon, so a new sign-in shows up quickly. */
const SIGNED_OUT_CACHE_MS = 15_000;

/** Wait for `promise`, or reject as soon as `signal` aborts. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return promise;
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(abortError(signal));
			return;
		}
		const onAbort = () => reject(abortError(signal));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

/** Shared state between the provider, the stream, and the status command. */
export class ProviderState {
	/** Provider-scoped settings that Pi resolves through auth (PI_AGY_BIN). */
	private providerEnv: ProviderEnv = {};
	tier?: AcpTier;
	/** Why the latest model list refresh failed, until one succeeds. */
	probeError?: string;
	private signIn?: { status: SignInStatus; at: number; binary: string };
	/** The `agy models` run in progress, which concurrent checks share. */
	private signInCheck?: { binary: string; promise: Promise<SignInStatus> };

	env(): Env {
		return { ...process.env, ...this.providerEnv };
	}

	binary(): string | undefined {
		return resolveAgyBinary({ env: this.env() });
	}

	async loadProviderEnv(ctx: AuthContext): Promise<void> {
		const binary = await ctx.env(ENV_AGY_BIN);
		this.providerEnv = binary === undefined ? {} : { [ENV_AGY_BIN]: binary };
	}

	/**
	 * Whether `agy` is signed in. `agy models` exits with an error when it is
	 * not; the answer is cached so Pi's frequent auth checks stay cheap.
	 */
	async signInStatus(signal?: AbortSignal, refresh = false): Promise<SignInStatus> {
		const binary = this.binary();
		if (!binary) return { signedIn: false, detail: AGY_NOT_FOUND };
		const cached = this.signIn;
		const maxAge = cached?.status.signedIn ? SIGNED_IN_CACHE_MS : SIGNED_OUT_CACHE_MS;
		if (!refresh && cached && cached.binary === binary && Date.now() - cached.at < maxAge) return cached.status;
		if (this.signInCheck?.binary !== binary) {
			const promise = runModelsCommand(binary, this.env())
				.then((status) => {
					this.signIn = { status, at: Date.now(), binary };
					return status;
				})
				.finally(() => {
					if (this.signInCheck?.promise === promise) this.signInCheck = undefined;
				});
			this.signInCheck = { binary, promise };
		}
		return abortable(this.signInCheck.promise, signal);
	}
}

function runModelsCommand(binary: string, env: Env): Promise<SignInStatus> {
	const spec = buildSpawnSpec(binary, ["models"], env);
	return new Promise((resolve) => {
		execFile(
			spec.command,
			spec.args,
			{ env, timeout: 30_000, windowsHide: true, windowsVerbatimArguments: spec.windowsVerbatimArguments },
			(error, stdout, stderr) => {
				if (!error) {
					resolve({ signedIn: true });
					return;
				}
				const output = `${stderr}\n${stdout}`.trim().split(/\r?\n/u).filter(Boolean).at(-1);
				resolve({ signedIn: false, detail: output || error.message });
			},
		);
	});
}

function isFresh(context: RefreshModelsContext): boolean {
	const checkedAt = context.stored?.checkedAt;
	return checkedAt !== undefined && Date.now() - checkedAt < CATALOG_MAX_AGE_MS;
}

export function createAntigravityProvider(
	state: ProviderState,
	stream: Provider<typeof API_ID>["streamSimple"],
): Provider<typeof API_ID> {
	const base = createProvider<typeof API_ID>({
		id: PROVIDER_ID,
		name: "Google Antigravity",
		auth: {
			apiKey: {
				name: "Antigravity CLI sign-in",
				async check({ ctx, signal }) {
					await state.loadProviderEnv(ctx);
					const status = await state.signInStatus(signal);
					return status.signedIn ? { type: "api_key", source: "Antigravity CLI" } : undefined;
				},
				async resolve({ ctx, signal }) {
					signal.throwIfAborted();
					await state.loadProviderEnv(ctx);
					if (!state.binary()) return undefined;
					// agy keeps its own credentials; the key only marks the provider as configured.
					return { auth: { apiKey: "agy" }, source: "Antigravity CLI" };
				},
			},
		},
		// The list depends on the account, so every model comes from `agy`.
		models: [],
		async fetchModels({ signal }) {
			const binary = state.binary();
			if (!binary) throw new Error(AGY_NOT_FOUND);
			let result: ProbeResult;
			try {
				result = await probeModels(binary, state.env(), signal);
			} catch {
				// Pi refreshes once per start, so a single failed probe would leave no models until a restart.
				signal.throwIfAborted();
				try {
					result = await probeModels(binary, state.env(), signal);
				} catch (error) {
					if (!signal.aborted) state.probeError = error instanceof Error ? error.message : String(error);
					throw error;
				}
			}
			state.probeError = undefined;
			state.tier = result.tier;
			return result.models;
		},
		api: { stream, streamSimple: stream },
	});
	const refresh = base.refreshModels;
	return {
		...base,
		// A recent stored list is used as is, so no `agy` process starts for it.
		refreshModels: refresh
			? (context) => refresh(context.force || !isFresh(context) ? context : { ...context, allowNetwork: false })
			: undefined,
	};
}
