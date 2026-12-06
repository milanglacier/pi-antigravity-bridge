import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
	normalizeContext,
	type AssistantMessage,
	type Model,
	type ToolResultMessage,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	computeAgyAuthStateFingerprint,
	isAuthErrorMessage,
	isQuotaErrorMessage,
	isQuotaOrAuthError,
	resolveUserConfigDir,
	resolveWatchedAuthMetadataPaths,
} from "../src/acp/auth-state.ts";
import { AcpProcessManager, AcpRpcError } from "../src/acp/process-manager.ts";
import { probeLiveAntigravityCatalog } from "../src/catalog/model-discovery.ts";
import { DEFAULT_BRIDGE_CONFIG, type BridgeConfig } from "../src/config.ts";
import { TurnCoordinator } from "../src/session/turn-coordinator.ts";
import { QuotaSoftErrorFilter } from "../src/stream/event-mapper.ts";
import {
	AgyTurnMirrorBroker,
	createAgyMirrorToolDefinitions,
} from "../src/tools/agy-mirror-tools.ts";

const TEST_MODEL: Model<"antigravity-acp"> = {
	id: "gemini-4-neon",
	name: "Gemini 4 Neon",
	api: "antigravity-acp",
	provider: "antigravity",
	baseUrl: "acp://antigravity-cli",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 512_000,
	maxTokens: 65_536,
};

function createStubPiApi(): ExtensionAPI {
	return {
		appendEntry() {},
		getAllTools: () => [],
		getActiveTools: () => [],
		setActiveTools() {},
		getSessionName: () => undefined,
		setSessionName() {},
	} as unknown as ExtensionAPI;
}

function createStubContext(cwd: string, sessionId = "pi-hot-auth-sess"): ExtensionContext {
	return {
		cwd,
		hasUI: false,
		isProjectTrusted: () => true,
		model: TEST_MODEL,
		sessionManager: {
			getSessionId: () => sessionId,
			getBranch: () => [],
		},
		ui: {
			setStatus() {},
			notify() {},
		},
	} as unknown as ExtensionContext;
}

/**
 * 模拟真实 `agy acp` 的账号缓存行为：
 * - 仅在进程启动时刻读取一次外部状态文件 `mock-active-account.json` 并锁死在内存中；
 * - 进程存活期间绝不重读外部账号文件（100% 复现真实 `agy acp --worker` 内存锁死旧账号的行为）；
 * - 记录每个进程 PID、账号、`session/new`、`session/resume`、`session/close` 及每次 `session/prompt` 实际使用的账号。
 */
function writeAccountAwareMockAgy(dir: string): {
	binPath: string;
	accountFile: string;
	traceFile: string;
} {
	const scriptPath = path.join(dir, "mock-account-agy.mjs");
	const accountFile = path.join(dir, "mock-active-account.json");
	const traceFile = path.join(dir, "mock-trace.jsonl");

	const scriptSource = `#!/usr/bin/env node
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { DatabaseSync } from "node:sqlite";

const rootDir = ${JSON.stringify(dir)};
const accountFile = ${JSON.stringify(accountFile)};
const traceFile = ${JSON.stringify(traceFile)};
const convDir = path.join(rootDir, ".gemini", "antigravity-cli", "conversations");
fs.mkdirSync(convDir, { recursive: true });

// 与真实 agy acp --worker 一致：启动时加载一次账号并永久缓存在本进程内存中
function loadCachedAccountOnce() {
  try {
    return JSON.parse(fs.readFileSync(accountFile, "utf8"));
  } catch {
    return { account: "account-A", tier: "Google AI Pro", mode: "ok" };
  }
}
const boundAccount = loadCachedAccountOnce();

function record(event) {
  fs.appendFileSync(
    traceFile,
    JSON.stringify({ pid: process.pid, account: boundAccount.account, ...event }) + "\\n",
    "utf8",
  );
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function ensureSessionDb(sessionId, stepCount = 1) {
  const dbPath = path.join(convDir, sessionId + ".db");
  const db = new DatabaseSync(dbPath);
  db.exec(\`
    PRAGMA user_version = 1;
    CREATE TABLE IF NOT EXISTS trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text, trajectory_type integer, source integer);
    CREATE TABLE IF NOT EXISTS steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, permissions blob, task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS executor_metadata (idx integer PRIMARY KEY, data blob);
    CREATE TABLE IF NOT EXISTS parent_references (idx integer PRIMARY KEY, data blob);
    CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (id text PRIMARY KEY DEFAULT "main", data blob);
  \`);
  db.prepare("INSERT OR REPLACE INTO trajectory_meta VALUES (?, ?, 4, 17)").run(sessionId, sessionId);
  db.prepare("INSERT OR REPLACE INTO trajectory_metadata_blob VALUES ('main', ?)").run(
    Buffer.from("mock-meta:" + sessionId, "utf8"),
  );
  const existing = db.prepare("SELECT COALESCE(MAX(idx), -1) AS maxIdx FROM steps").get();
  let nextIdx = (existing?.maxIdx ?? -1) + 1;
  for (let i = 0; i < stepCount; i++) {
    db.prepare("INSERT INTO steps (idx, step_type, status) VALUES (?, 15, 3)").run(nextIdx++);
  }
  db.close();
}

const sessions = new Map();
record({ event: "spawn" });

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.method === "initialize") {
    record({ event: "initialize" });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          mcpCapabilities: { http: true },
          sessionCapabilities: { resume: {}, close: {}, list: {}, load: {}, additionalDirectories: {} },
          _meta: { antigravity: { tier: true } },
        },
        agentInfo: { name: "Mock Account AGY", version: "1.5.20" },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const sessionId = crypto.randomUUID();
    sessions.set(sessionId, { promptCount: 0 });
    ensureSessionDb(sessionId, 0);
    record({ event: "session/new", sessionId });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId,
        models: {
          availableModels: [
            { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
            ...(boundAccount.extraModel
              ? [{ modelId: boundAccount.extraModel, name: boundAccount.extraModel }]
              : []),
          ],
        },
        configOptions: [
          {
            id: "model",
            name: "Model",
            type: "select",
            currentValue: "gemini-4-neon",
            options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
          },
          {
            id: "thought_level",
            name: "Thinking",
            type: "select",
            currentValue: "high",
            options: [{ value: "high", name: "High" }],
          },
          {
            id: "mode",
            name: "Mode",
            type: "select",
            currentValue: "default",
            options: [{ value: "default", name: "Default" }],
          },
        ],
        _meta: {
          antigravity: {
            tier: { id: boundAccount.account, name: boundAccount.tier || "Google AI Pro" },
          },
        },
      },
    });
    return;
  }

  if (msg.method === "session/resume") {
    const sessionId = msg.params?.sessionId;
    sessions.set(sessionId, { promptCount: 0, resumed: true });
    record({ event: "session/resume", sessionId });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId,
        models: {
          availableModels: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
        },
        configOptions: [
          {
            id: "model",
            name: "Model",
            type: "select",
            currentValue: "gemini-4-neon",
            options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
          },
          {
            id: "thought_level",
            name: "Thinking",
            type: "select",
            currentValue: "high",
            options: [{ value: "high", name: "High" }],
          },
          {
            id: "mode",
            name: "Mode",
            type: "select",
            currentValue: "default",
            options: [{ value: "default", name: "Default" }],
          },
        ],
        _meta: {
          antigravity: {
            tier: { id: boundAccount.account, name: boundAccount.tier || "Google AI Pro" },
          },
        },
      },
    });
    return;
  }

  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/close") {
    const sessionId = msg.params?.sessionId;
    sessions.delete(sessionId);
    record({ event: "session/close", sessionId });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/cancel") {
    const sessionId = msg.params?.sessionId;
    record({ event: "session/cancel", sessionId });
    const sess = sessions.get(sessionId);
    if (sess?.pendingPromptId !== undefined) {
      const pid = sess.pendingPromptId;
      sess.pendingPromptId = undefined;
      send({ jsonrpc: "2.0", id: pid, result: { stopReason: "cancelled" } });
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const sessionId = msg.params?.sessionId;
    const text = (msg.params?.prompt || [])
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\\n");
    const sess = sessions.get(sessionId) || { promptCount: 0 };
    sess.promptCount++;
    sessions.set(sessionId, sess);
    ensureSessionDb(sessionId, 2);
    record({ event: "session/prompt", sessionId, text });

    // 模拟在工具循环中途（先执行一个原生工具后）触发新版 agy 个人配额耗尽告警
    if (text.includes("TOOL_THEN_QUOTA") && boundAccount.mode === "quota-after-tool") {
      sess.pendingPromptId = msg.id;
      const callId = "native-call-1";
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: callId,
            name: "run_command",
            title: "Run unit check",
            kind: "execute",
            status: "in_progress",
            rawInput: { CommandLine: "echo ok" },
          },
        },
      });
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: callId,
              status: "completed",
              content: [{ type: "content", content: { type: "text", text: "ok" } }],
            },
          },
        });
      }, 20);
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: "\\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 48m20s.",
              },
            },
          },
        });
        if (sess.pendingPromptId === msg.id) {
          sess.pendingPromptId = undefined;
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }
      }, 50);
      return;
    }

    // 模拟 RPC 层直接返回 429 错误
    if (boundAccount.mode === "rpc-quota-error") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32603,
          message: "transport error (ResourceExhausted, HTTP 429): Individual quota reached. Resets in 30m.",
        },
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "REPLY[" + boundAccount.account + "]:" + text,
          },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 32 } },
    });
  }
});
`;

	fs.writeFileSync(scriptPath, scriptSource, { mode: 0o755 });
	if (process.platform === "win32") {
		const cmdWrapper = path.join(dir, "mock-account-agy.cmd");
		fs.writeFileSync(cmdWrapper, `@node "${scriptPath}" %*\r\n`);
		return { binPath: cmdWrapper, accountFile, traceFile };
	}
	return { binPath: scriptPath, accountFile, traceFile };
}

function readTraceEvents(traceFile: string): Array<Record<string, unknown>> {
	if (!fs.existsSync(traceFile)) return [];
	return fs
		.readFileSync(traceFile, "utf8")
		.split(/\r?\n/)
		.filter((l) => l.trim().length > 0)
		.map((l) => JSON.parse(l) as Record<string, unknown>);
}

async function runSingleStream(
	coordinator: TurnCoordinator,
	messages: Array<UserMessage | AssistantMessage | ToolResultMessage>,
	sessionId = "pi-hot-auth-sess",
): Promise<AssistantMessage> {
	const stream = coordinator.streamSimple(TEST_MODEL, normalizeContext({ messages }), { sessionId });
	for await (const _ev of stream) {
		// 完整消费事件流
	}
	return stream.result();
}

describe("配额软错误拦截、认证状态指纹与跨平台路径解析", () => {
	it("拦截新版 agy Individual quota reached 告警且不误杀普通 ⚠ 提示，并与 Pi 不可重试规则对齐", () => {
		const filter1 = new QuotaSoftErrorFilter();
		const res1 = filter1.push(
			"\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 48m20s.",
		);
		assert.equal(res1.safeText, "\n");
		assert.ok(res1.quotaError?.includes("Individual quota reached"));
		assert.ok(res1.quotaError?.includes("Resets in 48m20s."));

		// 跨 chunk 拆分同样能精准拦截
		const filterSplit = new QuotaSoftErrorFilter();
		const s1 = filterSplit.push("前置正常文本\n⚠ Individual ");
		assert.equal(s1.safeText, "前置正常文本\n");
		assert.equal(s1.quotaError, undefined);
		const s2 = filterSplit.push("quota reached. Resets in 10m.\n");
		assert.ok(s2.quotaError?.includes("Individual quota reached"));

		// 常见限额变体
		for (const sample of [
			"⚠ Quota exhausted. Resets in 2h.\n",
			"⚠ Monthly usage limit reached.\n",
			"⚠ You have exhausted your capacity on this model.\n",
			"⚠ Rate limit exceeded (429).\n",
		]) {
			const f = new QuotaSoftErrorFilter();
			const out = f.push(sample);
			assert.ok(out.quotaError, `应拦截配额告警：${sample}`);
		}

		// 普通 ⚠ 提示、代码块与行内引用均不得误拦
		const safeFilter = new QuotaSoftErrorFilter();
		const safeText = [
			"⚠ Allow local dev server access: http://localhost:3000",
			"⚠ Approval Required",
			"⚠ Hooks run shell commands with your full permissions.",
			"行内说明：⚠ Individual quota reached.",
			"```",
			"⚠ Individual quota reached. Resets in 48m20s.",
			"```",
			"正常结束",
		].join("\n");
		const safeRes = safeFilter.push(`${safeText}\n`);
		assert.equal(safeRes.quotaError, undefined);
		assert.equal(safeRes.safeText, `${safeText}\n`);

		// 对齐 Pi 宿主 retry 策略：quota exceeded 不触发无意义指数退避重试
		const formattedMessage: AssistantMessage = {
			role: "assistant",
			content: [],
			api: TEST_MODEL.api,
			provider: TEST_MODEL.provider,
			model: TEST_MODEL.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: `Antigravity quota exceeded (429): ${res1.quotaError}`,
			timestamp: Date.now(),
		};
		assert.equal(isRetryableAssistantError(formattedMessage), false);

		// 账号/服务禁用告警必须识别为 accountError（避免被当成 36 token 正常回复污染上下文）且支持跨 chunk 拦截
		const disabledFilter = new QuotaSoftErrorFilter();
		const dis1 = disabledFilter.push("\n⚠ This service has been disabled in this ");
		assert.equal(dis1.safeText, "\n");
		assert.equal(dis1.accountError, undefined);
		const dis2 = disabledFilter.push(
			"account for violation of Terms of Service. Please contact your administrator for more information.\n",
		);
		assert.ok(dis2.accountError?.includes("disabled in this account"));
		assert.equal(isAuthErrorMessage(dis2.accountError!), true);
		assert.equal(isQuotaOrAuthError(new Error(dis2.accountError!)), true);

		const disabledAssistantMsg: AssistantMessage = {
			...formattedMessage,
			errorMessage: `Antigravity account/service error: ${dis2.accountError}`,
		};
		assert.equal(isRetryableAssistantError(disabledAssistantMsg), false);

		// 代码块与行内示例中的账号禁用文案不得误拦
		const disabledFence = new QuotaSoftErrorFilter();
		const dfRes = disabledFence.push(
			"说明：⚠ This service has been disabled in this account\n```\n⚠ This service has been disabled in this account.\n```\nOK\n",
		);
		assert.equal(dfRes.accountError, undefined);
		assert.ok(dfRes.safeText.includes("OK"));
	});

	it("认证元数据指纹跨平台解析正确且仅依赖 stat 元数据检测变更（不读取凭据内容）", () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-auth-fp-"));
		try {
			const winCfgDir = resolveUserConfigDir("win32", "C:\\Users\\demo", {
				APPDATA: "C:\\Users\\demo\\AppData\\Roaming",
			});
			assert.ok(winCfgDir.includes("Roaming"));
			const macCfgDir = resolveUserConfigDir("darwin", "/Users/demo", {});
			assert.equal(macCfgDir, path.join("/Users/demo", "Library", "Application Support"));
			const linuxCfgDir = resolveUserConfigDir("linux", "/home/demo", {
				XDG_CONFIG_HOME: "/home/demo/.custom-config",
			});
			assert.equal(linuxCfgDir, path.resolve("/home/demo/.custom-config"));

			const cfg = {
				geminiDir: path.join(tmpRoot, ".gemini"),
				appDataDirName: "antigravity-cli",
			};
			const watched = resolveWatchedAuthMetadataPaths(cfg, {
				platform: "linux",
				homeDir: tmpRoot,
				env: {},
			});
			assert.ok(watched.some((p) => p.endsWith(path.join("antigravity-cli", "antigravity-oauth-token"))));
			assert.ok(watched.some((p) => p.endsWith("jetski-standalone-oauth-token")));
			assert.ok(watched.some((p) => p.endsWith("credential-user-scope")));

			const fp0 = computeAgyAuthStateFingerprint(cfg, { platform: "linux", homeDir: tmpRoot, env: {} });
			const tokenPath = path.join(cfg.geminiDir, cfg.appDataDirName, "antigravity-oauth-token");
			fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
			fs.writeFileSync(tokenPath, "opaque-placeholder-1", "utf8");
			const fp1 = computeAgyAuthStateFingerprint(cfg, { platform: "linux", homeDir: tmpRoot, env: {} });
			assert.notEqual(fp1, fp0);

			// 即使文件大小完全一致，仅变更 mtime 也必须触发指纹变化
			const bumpedTime = new Date(Date.now() + 5_000);
			fs.utimesSync(tokenPath, bumpedTime, bumpedTime);
			const fp2 = computeAgyAuthStateFingerprint(cfg, { platform: "linux", homeDir: tmpRoot, env: {} });
			assert.notEqual(fp2, fp1);

			// 环境变量变更同样触发指纹变化
			const fp3 = computeAgyAuthStateFingerprint(cfg, {
				platform: "linux",
				homeDir: tmpRoot,
				env: { GEMINI_API_KEY: "test-key-a" },
			});
			const fp4 = computeAgyAuthStateFingerprint(cfg, {
				platform: "linux",
				homeDir: tmpRoot,
				env: { GEMINI_API_KEY: "test-key-b" },
			});
			assert.notEqual(fp3, fp2);
			assert.notEqual(fp4, fp3);

			assert.equal(isQuotaErrorMessage("Individual quota reached. Resets in 48m20s."), true);
			assert.equal(isAuthErrorMessage("Authentication required"), true);
			assert.equal(isQuotaOrAuthError(new AcpRpcError({ code: -32000, message: "auth" })), true);
			assert.equal(isQuotaOrAuthError(new Error("syntax error near line 3")), false);
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});
});

describe("账号切换热生效端到端回归测试", () => {
	it("OS Keyring 模式（无磁盘凭据文件变化）：工具循环中途触发 429 限额后切账号，输入「继续」立即热生效并原地无损恢复原会话", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-hot-keyring-"));
		const { binPath, accountFile, traceFile } = writeAccountAwareMockAgy(tmpRoot);
		const config: BridgeConfig = {
			...DEFAULT_BRIDGE_CONFIG,
			toolMode: "agy-tools",
			agyBin: binPath,
			geminiDir: path.join(tmpRoot, ".gemini"),
		};

		const pm = new AcpProcessManager();
		const broker = new AgyTurnMirrorBroker();
		const coordinator = new TurnCoordinator(createStubPiApi(), pm, broker, config);
		const ctx = createStubContext(tmpRoot);
		coordinator.setActiveContext(ctx);
		const mirrorTools = createAgyMirrorToolDefinitions(broker, (sid) =>
			coordinator.cancelAgySessionById(sid),
		);

		try {
			// 账号 A：第 1 轮正常对话，第 2 轮在执行完工具后触发 Individual quota reached
			fs.writeFileSync(
				accountFile,
				JSON.stringify({
					account: "account-A",
					tier: "Google AI Pro",
					mode: "quota-after-tool",
				}),
			);

			const history: Array<UserMessage | AssistantMessage | ToolResultMessage> = [
				{ role: "user", content: "第一轮任务", timestamp: Date.now() },
			];
			const turn1 = await runSingleStream(coordinator, history);
			assert.equal(turn1.stopReason, "stop");
			assert.equal(
				turn1.content.find((b) => b.type === "text")?.text,
				"REPLY[account-A]:第一轮任务",
			);
			const initialSessionId = turn1.responseId;
			assert.ok(initialSessionId);
			history.push(turn1);

			// 第 2 轮：先执行一个 AGY 原生工具，随后触发新版 agy 的 Individual quota reached
			history.push({ role: "user", content: "TOOL_THEN_QUOTA", timestamp: Date.now() });
			const turn2ToolStep = await runSingleStream(coordinator, history);
			assert.equal(turn2ToolStep.stopReason, "toolUse");
			const toolCall = turn2ToolStep.content.find((b) => b.type === "toolCall");
			assert.ok(toolCall);
			history.push(turn2ToolStep);

			const mirrorTool = mirrorTools.find((t) => t.name === toolCall.name);
			assert.ok(mirrorTool);
			const toolRes = await mirrorTool.execute(
				toolCall.id,
				toolCall.arguments as never,
				undefined,
				undefined,
				ctx as never,
			);
			history.push({
				role: "toolResult",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				content: toolRes.content as Array<{ type: "text"; text: string }>,
				isError: false,
				timestamp: Date.now(),
			});

			const turn2QuotaFail = await runSingleStream(coordinator, history);
			assert.equal(turn2QuotaFail.stopReason, "error");
			assert.ok(turn2QuotaFail.errorMessage?.includes("quota exceeded (429)"));
			assert.ok(turn2QuotaFail.errorMessage?.includes("Individual quota reached"));
			assert.equal(isRetryableAssistantError(turn2QuotaFail), false);
			history.push(turn2QuotaFail);

			// 模拟用户在 agy cli 切换至账号 B（OS Keyring 场景：未修改任何被监听磁盘文件！）
			fs.writeFileSync(
				accountFile,
				JSON.stringify({
					account: "account-B",
					tier: "Google AI Ultra",
					mode: "ok",
				}),
			);

			// 用户回到 Pi 输入"继续"
			history.push({ role: "user", content: "继续", timestamp: Date.now() });
			const turn3Continued = await runSingleStream(coordinator, history);
			assert.equal(turn3Continued.stopReason, "stop");
			assert.equal(
				turn3Continued.content.find((b) => b.type === "text")?.text,
				"REPLY[account-B]:继续",
			);
			assert.equal(
				turn3Continued.responseId,
				initialSessionId,
				"切账号后应通过 session/resume 原地无损恢复原会话 ID，不丢失前序工具进度",
			);
			assert.equal(coordinator.getTelemetrySnapshot().tier?.name, "Google AI Ultra");
			history.push(turn3Continued);

			// 连续第二次限额（模拟 RPC 直接返回 429），再切换账号 C 后输入"继续"
			fs.writeFileSync(
				accountFile,
				JSON.stringify({
					account: "account-B-exhausted",
					tier: "Google AI Ultra",
					mode: "rpc-quota-error",
				}),
			);
			await coordinator.markSessionsForAuthRefresh(true);
			history.push({ role: "user", content: "测试连续限额", timestamp: Date.now() });
			const turn4RpcFail = await runSingleStream(coordinator, history);
			assert.equal(turn4RpcFail.stopReason, "error");
			assert.ok(turn4RpcFail.errorMessage?.includes("quota exceeded (429)"));
			assert.equal(isRetryableAssistantError(turn4RpcFail), false);
			history.push(turn4RpcFail);

			fs.writeFileSync(
				accountFile,
				JSON.stringify({
					account: "account-C",
					tier: "Google AI Enterprise",
					mode: "ok",
				}),
			);
			history.push({ role: "user", content: "继续", timestamp: Date.now() });
			const turn5AccountC = await runSingleStream(coordinator, history);
			assert.equal(turn5AccountC.stopReason, "stop");
			assert.equal(
				turn5AccountC.content.find((b) => b.type === "text")?.text,
				"REPLY[account-C]:继续",
			);
			assert.equal(turn5AccountC.responseId, initialSessionId);
			assert.equal(coordinator.getTelemetrySnapshot().tier?.name, "Google AI Enterprise");

			const trace = readTraceEvents(traceFile);
			const resumes = trace.filter((e) => e.event === "session/resume");
			assert.ok(resumes.some((e) => e.account === "account-B" && e.sessionId === initialSessionId));
			assert.ok(resumes.some((e) => e.account === "account-C" && e.sessionId === initialSessionId));
			const uniquePids = new Set(trace.map((e) => e.pid));
			assert.ok(uniquePids.size >= 3, "每次账号热重载必须拉起全新 ACP 子进程以摆脱旧内存凭据");
		} finally {
			await coordinator.dispose();
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it("文件存储模式：未触发 429 时外部主动切换账号，下一轮对话与模型探测均自动热生效", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-hot-file-"));
		const { binPath, accountFile, traceFile } = writeAccountAwareMockAgy(tmpRoot);
		const config: BridgeConfig = {
			...DEFAULT_BRIDGE_CONFIG,
			toolMode: "agy-tools",
			agyBin: binPath,
			geminiDir: path.join(tmpRoot, ".gemini"),
		};
		const tokenFile = path.join(config.geminiDir, config.appDataDirName, "antigravity-oauth-token");
		fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
		fs.writeFileSync(tokenFile, "token-v1", "utf8");
		fs.writeFileSync(
			accountFile,
			JSON.stringify({ account: "file-account-1", tier: "Tier One", mode: "ok" }),
		);

		const pm = new AcpProcessManager();
		const broker = new AgyTurnMirrorBroker();
		const coordinator = new TurnCoordinator(createStubPiApi(), pm, broker, config);
		coordinator.setActiveContext(createStubContext(tmpRoot, "pi-file-auth-sess"));

		try {
			const history: Array<UserMessage | AssistantMessage | ToolResultMessage> = [
				{ role: "user", content: "问题一", timestamp: Date.now() },
			];
			const turn1 = await runSingleStream(coordinator, history, "pi-file-auth-sess");
			assert.equal(turn1.stopReason, "stop");
			assert.equal(
				turn1.content.find((b) => b.type === "text")?.text,
				"REPLY[file-account-1]:问题一",
			);
			const sessionId = turn1.responseId;
			assert.ok(sessionId);
			history.push(turn1);

			// 外部切账号（模拟 agy / 账号切换工具重写了官方 token 文件）
			fs.writeFileSync(
				accountFile,
				JSON.stringify({ account: "file-account-2", tier: "Tier Two", mode: "ok" }),
			);
			fs.writeFileSync(tokenFile, "token-v2-updated", "utf8");
			const future = new Date(Date.now() + 2_000);
			fs.utimesSync(tokenFile, future, future);

			history.push({ role: "user", content: "问题二", timestamp: Date.now() });
			const turn2 = await runSingleStream(coordinator, history, "pi-file-auth-sess");
			assert.equal(turn2.stopReason, "stop");
			assert.equal(
				turn2.content.find((b) => b.type === "text")?.text,
				"REPLY[file-account-2]:问题二",
			);
			assert.equal(turn2.responseId, sessionId);
			assert.equal(coordinator.getTelemetrySnapshot("pi-file-auth-sess").tier?.name, "Tier Two");

			// 模型探测同样在 15s TTL 内感知外部账号切换，自动跳过旧缓存并探测新账号模型与 Tier
			const isolatedEnv: NodeJS.ProcessEnv = {
				PI_CODING_AGENT_DIR: path.join(tmpRoot, "pi-agent-cache"),
			};
			const cat1 = await probeLiveAntigravityCatalog(pm, config, tmpRoot, { env: isolatedEnv });
			assert.equal(cat1.tier?.name, "Tier Two");

			fs.writeFileSync(
				accountFile,
				JSON.stringify({
					account: "file-account-3",
					tier: "Tier Three",
					extraModel: "claude-opus-5-5-high",
					mode: "ok",
				}),
			);
			fs.writeFileSync(tokenFile, "token-v3-updated-again", "utf8");
			const future2 = new Date(Date.now() + 6_000);
			fs.utimesSync(tokenFile, future2, future2);

			const cat2 = await probeLiveAntigravityCatalog(pm, config, tmpRoot, { env: isolatedEnv });
			assert.equal(cat2.tier?.name, "Tier Three");
			assert.ok(cat2.models.some((m) => m.id === "claude-opus-5-5-high"));

			const trace = readTraceEvents(traceFile);
			const promptEvents = trace.filter((e) => e.event === "session/prompt");
			assert.deepEqual(
				promptEvents.map((e) => e.account),
				["file-account-1", "file-account-2"],
			);
		} finally {
			await coordinator.dispose();
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});
});
