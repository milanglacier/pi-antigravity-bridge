import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { ENV_AGY_BIN, type Env, envValue } from "./acp/binary.ts";

export const PROVIDER_ID = "antigravity";
export const API_ID = "antigravity-acp";
export const BASE_URL = "acp://antigravity";

/** An `agy` process with no turn in progress stops after this long. */
export const IDLE_TIMEOUT_MS = 5 * 60_000;

/** The stored model list is reused without starting `agy` while it is younger than this. */
export const CATALOG_MAX_AGE_MS = 24 * 60 * 60_000;

export const LOGIN_HINT = "Run `agy` in a terminal and sign in, or run `agy acp --login`.";

export const AGY_NOT_FOUND = `The Antigravity CLI (agy) was not found. Install it or set ${ENV_AGY_BIN}.`;

/**
 * The directory where `agy` keeps its configuration and conversations. It is
 * taken from the same environment `agy` runs with, so both use the same home.
 */
export function geminiDir(env: Env = process.env): string {
	const home = envValue(env, process.platform === "win32" ? "USERPROFILE" : "HOME")?.trim();
	return path.join(home || os.homedir(), ".gemini");
}

/** The directory where `agy` keeps its sign-in file and conversations. */
export function agyDataDir(env: Env = process.env): string {
	return path.join(geminiDir(env), "antigravity-cli");
}

/** Where the extension saves the latest signed-in answer of `agy models`. */
export function savedSignInPath(): string {
	return path.join(getAgentDir(), "antigravity-bridge", "sign-in.json");
}

/** Where the extension writes history files that a replayed conversation refers to. */
export function replayDir(): string {
	return path.join(getAgentDir(), "antigravity-bridge", "replay");
}

/** The environment for `agy` child processes: loopback MCP traffic must bypass any proxy. */
export function agyEnv(env: Env = process.env): Env {
	const noProxy = [envValue(env, "NO_PROXY"), "127.0.0.1", "localhost"].filter(Boolean).join(",");
	return { ...env, NO_PROXY: noProxy, no_proxy: noProxy };
}
