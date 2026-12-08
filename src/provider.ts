import { type ChildProcess, execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	type AuthContext,
	createProvider,
	type Provider,
	type ProviderEnv,
	type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { buildSpawnSpec, ENV_AGY_BIN, type Env, resolveAgyBinary } from "./acp/binary.ts";
import { abortError } from "./acp/connection.ts";
import { type AcpTier, isRecord } from "./acp/protocol.ts";
import { type ProbeResult, probeModels } from "./catalog.ts";
import { AGY_NOT_FOUND, API_ID, agyDataDir, CATALOG_MAX_AGE_MS, PROVIDER_ID, savedSignInPath } from "./config.ts";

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
	private signInCheck?: ModelsRun & { binary: string };

	/** Where a signed-in answer is kept for later Pi processes. */
	private readonly savedSignInFile: () => string;

	constructor(savedSignInFile: () => string = savedSignInPath) {
		this.savedSignInFile = savedSignInFile;
	}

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
	 * Whether `agy` is signed in. With `refresh`, `agy models` always decides:
	 * it exits with an error when `agy` is not signed in. Without it, the
	 * answer comes from the first of these that applies:
	 *
	 * - `agy`'s sign-in file exists: signed in, and `agy` is not started.
	 * - A recent answer from `agy models`: that answer.
	 * - An older signed-in answer, from this process or saved by an earlier
	 *   one: signed in, while `agy models` checks again in the background.
	 * - Otherwise Pi waits for `agy models`.
	 */
	async signInStatus(signal?: AbortSignal, refresh = false): Promise<SignInStatus> {
		const binary = this.binary();
		if (!binary) return { signedIn: false, detail: AGY_NOT_FOUND };
		if (refresh) return abortable(this.checkSignIn(binary, true), signal);
		if (hasSignInFile(this.env())) return { signedIn: true };
		const cached = this.lastSignIn(binary);
		const maxAge = cached?.status.signedIn ? SIGNED_IN_CACHE_MS : SIGNED_OUT_CACHE_MS;
		if (cached && Date.now() - cached.at < maxAge) return cached.status;
		if (cached?.status.signedIn) {
			void this.checkSignIn(binary, false);
			return cached.status;
		}
		return abortable(this.checkSignIn(binary, true), signal);
	}

	/** The latest answer for `binary` in this process, or else a saved signed-in answer. */
	private lastSignIn(binary: string): { status: SignInStatus; at: number } | undefined {
		if (this.signIn?.binary === binary) return this.signIn;
		const savedAt = readSavedSignIn(this.savedSignInFile(), binary);
		if (savedAt === undefined) return undefined;
		this.signIn = { status: { signedIn: true }, at: savedAt, binary };
		return this.signIn;
	}

	/**
	 * Run `agy models`, sharing one run between concurrent checks, and record
	 * its answer. A run that nobody waits for does not keep Pi from exiting.
	 */
	private checkSignIn(binary: string, waited: boolean): Promise<SignInStatus> {
		if (this.signInCheck?.binary === binary) {
			if (waited) this.signInCheck.keepAlive();
			return this.signInCheck.promise;
		}
		const run = runModelsCommand(binary, this.env(), waited);
		const promise = run.promise
			.then((status) => {
				this.signIn = { status, at: Date.now(), binary };
				saveSignIn(this.savedSignInFile(), binary, status);
				return status;
			})
			.finally(() => {
				if (this.signInCheck?.promise === promise) this.signInCheck = undefined;
			});
		this.signInCheck = { binary, promise, keepAlive: run.keepAlive };
		return promise;
	}
}

/**
 * Whether `agy`'s sign-in file exists. The file is never opened. Pi waits for
 * the sign-in check before it opens a session, and `agy models` takes one to
 * two seconds, or ten when offline, so the file is checked first. If the
 * sign-in in that file has expired, the check still reports signed in, and the
 * first turn fails with `agy`'s sign-in error. `agy` keeps its sign-in in the
 * system keyring when one is available, and then there is no file.
 */
function hasSignInFile(env: Env): boolean {
	return fs.existsSync(path.join(agyDataDir(env), "antigravity-oauth-token"));
}

/** When the saved answer was checked, if it is a signed-in answer for `binary`. */
function readSavedSignIn(file: string, binary: string): number | undefined {
	try {
		const saved: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (isRecord(saved) && saved.binary === binary && typeof saved.checkedAt === "number") return saved.checkedAt;
	} catch {
		// Missing or unreadable: there is no saved answer.
	}
	return undefined;
}

/**
 * Save a signed-in answer, or forget it when `agy` asks to sign in. Other
 * failures, such as a timeout while offline, keep the saved answer, because
 * they say nothing about the sign-in.
 */
function saveSignIn(file: string, binary: string, status: SignInStatus): void {
	try {
		if (status.signedIn) {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, JSON.stringify({ binary, checkedAt: Date.now() }));
		} else if (/sign in/iu.test(status.detail ?? "")) {
			fs.rmSync(file, { force: true });
		}
	} catch {
		// The saved answer only saves time at the next start.
	}
}

interface ModelsRun {
	promise: Promise<SignInStatus>;
	/** Make the run keep Pi alive until it ends. */
	keepAlive(): void;
}

/** Run `agy models`. Unless `keepAlive`, the run does not keep Pi from exiting. */
function runModelsCommand(binary: string, env: Env, keepAlive: boolean): ModelsRun {
	const spec = buildSpawnSpec(binary, ["models"], env);
	let child: ChildProcess | undefined;
	// A timer of its own instead of execFile's `timeout`, which cannot be unref'd.
	let timer: NodeJS.Timeout | undefined;
	const promise = new Promise<SignInStatus>((resolve) => {
		child = execFile(
			spec.command,
			spec.args,
			{ env, windowsHide: true, windowsVerbatimArguments: spec.windowsVerbatimArguments },
			(error, stdout, stderr) => {
				clearTimeout(timer);
				if (!error) {
					resolve({ signedIn: true });
					return;
				}
				const output = `${stderr}\n${stdout}`.trim().split(/\r?\n/u).filter(Boolean).at(-1);
				resolve({ signedIn: false, detail: output || error.message });
			},
		);
		timer = setTimeout(() => child?.kill(), 30_000);
	});
	const hold = (keep: boolean) => {
		for (const handle of [timer, child, child?.stdin, child?.stdout, child?.stderr]) {
			if (!canUnref(handle)) continue;
			if (keep) handle.ref?.();
			else handle.unref();
		}
	};
	if (!keepAlive) hold(false);
	return { promise, keepAlive: () => hold(true) };
}

/**
 * Whether `handle` can stop keeping the process alive. Node's child process
 * pipes are sockets, while Bun's are streams with an `unref` of their own.
 */
function canUnref(handle: unknown): handle is { ref?(): unknown; unref(): unknown } {
	return typeof handle === "object" && handle !== null && "unref" in handle && typeof handle.unref === "function";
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
