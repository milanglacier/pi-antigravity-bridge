import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord } from "../src/acp/protocol.ts";

const FAKE_AGY = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agy.ts");

export interface FakeAgy {
	dir: string;
	/** Launcher for the fake `agy`: a shell script, or a `.cmd` file on Windows. */
	binary: string;
	events(): Array<Record<string, unknown>>;
	cleanup(): void;
}

/** Create a launcher that starts the fake `agy acp` with this Node binary. */
export function createFakeAgy(): FakeAgy {
	// The space in the path checks that launching `agy` quotes its path.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake agy "));
	const log = path.join(dir, "events.jsonl");
	let binary: string;
	if (process.platform === "win32") {
		binary = path.join(dir, "agy.cmd");
		fs.writeFileSync(binary, `@echo off\r\nset "FAKE_AGY_LOG=${log}"\r\n"${process.execPath}" "${FAKE_AGY}" %*\r\n`);
	} else {
		binary = path.join(dir, "agy");
		fs.writeFileSync(binary, `#!/bin/sh\nFAKE_AGY_LOG='${log}' exec '${process.execPath}' '${FAKE_AGY}' "$@"\n`, { mode: 0o755 });
	}
	return {
		dir,
		binary,
		events() {
			if (!fs.existsSync(log)) return [];
			const events: Array<Record<string, unknown>> = [];
			for (const line of fs.readFileSync(log, "utf8").split("\n")) {
				if (!line) continue;
				const parsed: unknown = JSON.parse(line);
				if (isRecord(parsed)) events.push(parsed);
			}
			return events;
		},
		cleanup() {
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
}

export function isAlive(pid: unknown): boolean {
	if (typeof pid !== "number") return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

export async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (condition()) return true;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return condition();
}
