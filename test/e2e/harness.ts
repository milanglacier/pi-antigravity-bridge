import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import { resolveAgyBinary } from "../../src/acp/binary.ts";
import { PROVIDER_ID } from "../../src/config.ts";
import { FAKE_MODEL_ID, FakeGateway, type Responder } from "./fake-gateway.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PI_CLI = path.join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
const EXTENSION = path.join(ROOT, "src", "index.ts");
export const TREE_COMMAND = path.join(ROOT, "test", "e2e", "fixtures", "tree-command.ts");

/**
 * `agy acp` processes whose environment has `HOME` set to the given directory.
 * Every `agy` process of a test, including its worker processes, inherits the
 * test's temporary home. Windows is not checked.
 */
function processesWithHome(home: string): string[] {
	const marker = `HOME=${home}`;
	if (process.platform === "linux") {
		const found: string[] = [];
		for (const pid of fs.readdirSync("/proc").filter((name) => /^\d+$/u.test(name))) {
			try {
				const environ = fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
				if (!environ.includes(marker)) continue;
				const args = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
				if (/\bacp\b|--worker/u.test(args)) found.push(`${pid} ${args}`);
			} catch {
				// The process exited, or it belongs to another user.
			}
		}
		return found;
	}
	if (process.platform === "darwin") {
		const out = execFileSync("ps", ["-E", "-ww", "-o", "pid=,command="], { encoding: "utf8" });
		return out.split("\n").filter((line) => line.split(" ").includes(marker) && /\bacp\b|--worker/u.test(line));
	}
	return [];
}

/** Why the suite cannot run here, or undefined when it can. */
export function skipReason(): string | undefined {
	if (!resolveAgyBinary()) return "agy is not installed (set PI_AGY_BIN or put agy on PATH)";
	if (!fs.existsSync(PI_CLI)) return "Pi is not installed; run npm install";
	return undefined;
}

/**
 * Blank every credential-looking variable so Pi cannot reach a real model
 * provider, and so `agy` cannot find a real account.
 */
function scrubbedEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const name of Object.keys(process.env)) {
		if (/(?:API_KEY|_TOKEN|_SECRET|CREDENTIALS)$|^AWS_|^AZURE_|^GOOGLE_CLOUD/u.test(name)) env[name] = "";
	}
	return env;
}

export interface Harness {
	client: RpcClient;
	gateway: FakeGateway;
	/** Stop Pi and the gateway; returns the `agy` processes still alive afterwards. */
	stop(): Promise<string[]>;
	/** `agy` processes that belong to this run. */
	agyProcesses(): string[];
	selectFakeModel(): Promise<void>;
}

export interface StartOptions {
	responder?: Responder;
	/** Files to create in the working directory. */
	files?: Record<string, string>;
	/** Pi settings for the run. */
	settings?: Record<string, unknown>;
	/** Extra extensions to load. */
	extensions?: string[];
}

export async function startPi(options: StartOptions = {}): Promise<Harness> {
	const gateway = new FakeGateway(options.responder);
	await gateway.start();
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-e2e-"));
	const home = path.join(root, "home");
	const work = path.join(root, "work");
	const geminiDir = path.join(home, ".gemini");
	fs.mkdirSync(geminiDir, { recursive: true });
	fs.mkdirSync(work, { recursive: true });
	const agentDir = path.join(home, ".pi", "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	if (options.settings) fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(options.settings));
	for (const [name, content] of Object.entries(options.files ?? {})) {
		fs.mkdirSync(path.dirname(path.join(work, name)), { recursive: true });
		fs.writeFileSync(path.join(work, name), content);
	}
	const binary = resolveAgyBinary();
	const client = new RpcClient({
		cliPath: PI_CLI,
		cwd: work,
		env: {
			...scrubbedEnv(),
			HOME: home,
			USERPROFILE: home,
			XDG_CONFIG_HOME: path.join(home, ".config"),
			PI_CODING_AGENT_DIR: agentDir,
			PI_AGY_BIN: binary ?? "",
			AGY_LLM_GATEWAY_URL: gateway.url,
			AGY_LLM_GATEWAY_API_KEY: "e2e",
			AGY_CLI_DISABLE_AUTO_UPDATE: "true",
		},
		args: ["-e", EXTENSION, ...(options.extensions ?? []).flatMap((file) => ["-e", file])],
	});
	await client.start();
	const agyProcesses = () => processesWithHome(home);
	return {
		client,
		gateway,
		agyProcesses,
		async selectFakeModel() {
			const deadline = Date.now() + 60_000;
			while (Date.now() < deadline) {
				const models = await client.getAvailableModels();
				if (models.some((model) => model.provider === PROVIDER_ID && model.id === FAKE_MODEL_ID)) {
					await client.setModel(PROVIDER_ID, FAKE_MODEL_ID);
					return;
				}
				await new Promise((resolve) => setTimeout(resolve, 250));
			}
			throw new Error("The Antigravity model list never appeared");
		},
		async stop() {
			await client.stop();
			await gateway.stop();
			// Pi has exited; its session shutdown must have taken every agy process with it.
			for (let i = 0; i < 20 && agyProcesses().length > 0; i++) await new Promise((resolve) => setTimeout(resolve, 100));
			const left = agyProcesses();
			fs.rmSync(root, { recursive: true, force: true });
			return left;
		},
	};
}
