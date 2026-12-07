import { type ChildProcess, spawn, type SpawnOptions } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type Env = Record<string, string | undefined>;

/**
 * Read an environment entry. Windows environment names are case-insensitive
 * (`Path`, not `PATH`), and a plain copy of `process.env` loses Node's
 * case-insensitive lookup, so search by lowercase name there.
 */
export function envValue(env: Env, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
	const direct = env[name];
	if (direct !== undefined || platform !== "win32") return direct;
	const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
	return key === undefined ? undefined : env[key];
}

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
	try {
		if (!fs.statSync(candidate).isFile()) return false;
		if (platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function windowsExtensions(env: Env): string[] {
	const listed = (envValue(env, "PATHEXT", "win32") || ".EXE;.CMD;.BAT;.COM")
		.split(";")
		.map((ext) => ext.trim().toLowerCase())
		.filter(Boolean);
	// Prefer a native executable so no cmd.exe layer is needed.
	return [...new Set([".exe", ...listed])];
}

function standardLocations(platform: NodeJS.Platform, home: string, env: Env): string[] {
	if (platform === "win32") {
		const localAppData = envValue(env, "LOCALAPPDATA", platform) || path.join(home, "AppData", "Local");
		return [
			path.join(localAppData, "Programs", "Antigravity", "bin", "agy"),
			path.join(localAppData, "antigravity-cli", "bin", "agy"),
			path.join(home, ".local", "bin", "agy"),
		];
	}
	const candidates = [
		path.join(home, ".local", "bin", "agy"),
		path.join(home, ".gemini", "antigravity-cli", "bin", "agy"),
		"/usr/local/bin/agy",
		"/usr/bin/agy",
	];
	if (platform === "darwin") candidates.push("/opt/homebrew/bin/agy");
	return candidates;
}

export interface ResolveAgyOptions {
	env?: Env;
	platform?: NodeJS.Platform;
	homeDir?: string;
}

/** Environment variable that points the extension at a specific `agy` executable. */
export const ENV_AGY_BIN = "PI_AGY_BIN";

/**
 * Find the `agy` executable: `PI_AGY_BIN` first, then `PATH`, then the
 * standard install locations. On Windows a bare name is tried with each
 * `PATHEXT` extension, preferring `.exe`.
 */
export function resolveAgyBinary(options: ResolveAgyOptions = {}): string | undefined {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const home = options.homeDir ?? os.homedir();
	const pathApi = platform === "win32" ? path.win32 : path.posix;

	const check = (candidate: string): string | undefined => {
		const resolved = pathApi.resolve(candidate);
		if (platform === "win32" && pathApi.extname(resolved) === "") {
			for (const ext of windowsExtensions(env)) {
				if (isExecutableFile(resolved + ext, platform)) return resolved + ext;
			}
		}
		return isExecutableFile(resolved, platform) ? resolved : undefined;
	};

	const configured = envValue(env, ENV_AGY_BIN, platform)?.trim();
	if (configured) {
		const expanded = configured.startsWith("~") ? pathApi.join(home, configured.slice(1)) : configured;
		return check(expanded);
	}
	for (const dir of (envValue(env, "PATH", platform) ?? "").split(pathApi.delimiter)) {
		const trimmed = dir.trim().replace(/^"(.*)"$/u, "$1");
		if (!trimmed) continue;
		const hit = check(pathApi.join(trimmed, "agy"));
		if (hit) return hit;
	}
	for (const candidate of standardLocations(platform, home, env)) {
		const hit = check(candidate);
		if (hit) return hit;
	}
	return undefined;
}

// cmd.exe parses the whole `/c` string again, so each token needs cmd-level
// escaping on top of the quoting that the program's own command line parser
// (CommandLineToArgvW) expects. The rules follow https://qntm.org/cmd.
const CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/gu;

function escapeCmdCommand(value: string): string {
	return value.replace(CMD_META_CHARS, "^$1");
}

function escapeCmdArgument(value: string): string {
	// Double the backslashes that come before a quote, or before the closing
	// quote added here, so the program's parser restores them unchanged.
	const quoted = `"${value.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\+)$/u, "$1$1")}"`;
	return quoted.replace(CMD_META_CHARS, "^$1");
}

export interface SpawnSpec {
	command: string;
	args: string[];
	windowsVerbatimArguments?: boolean;
}

/**
 * Build the command that starts `agy`. Native executables run directly.
 * Windows `.cmd` and `.bat` launchers run through `cmd.exe /d /s /c` with a
 * command line that is escaped once and passed verbatim.
 */
export function buildSpawnSpec(
	binary: string,
	args: readonly string[],
	env: Env = process.env,
	platform: NodeJS.Platform = process.platform,
): SpawnSpec {
	if (platform !== "win32" || !/\.(?:cmd|bat)$/iu.test(binary)) return { command: binary, args: [...args] };
	const comspec = envValue(env, "COMSPEC", platform) || "cmd.exe";
	const line = `"${[escapeCmdCommand(binary), ...args.map(escapeCmdArgument)].join(" ")}"`;
	return { command: comspec, args: ["/d", "/s", "/c", line], windowsVerbatimArguments: true };
}

/** Start `agy` in its own process group so the whole tree can be killed. */
export function spawnAgy(binary: string, args: readonly string[], options: SpawnOptions & { env: Env }): ChildProcess {
	const spec = buildSpawnSpec(binary, args, options.env);
	return spawn(spec.command, spec.args, {
		...options,
		windowsVerbatimArguments: spec.windowsVerbatimArguments,
		detached: process.platform !== "win32",
		windowsHide: true,
	});
}

/** Kill a child and every process it started. */
export function killProcessTree(child: ChildProcess): void {
	const pid = child.pid;
	if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
	if (process.platform === "win32") {
		const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
		killer.on("error", () => child.kill());
		killer.unref();
		return;
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			child.kill("SIGKILL");
		} catch {
			// It already exited.
		}
	}
}
