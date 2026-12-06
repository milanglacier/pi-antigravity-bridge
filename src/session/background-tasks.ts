import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { AcpSessionUpdatePayload } from "../acp/protocol.ts";
import { type BridgeConfig, resolveAgyConversationsDir } from "../config.ts";
import { loadNodeSqlite } from "./checkpoint-sync.ts";

/** 后台任务的标识与日志文件位置（来自本地会话库 `steps.task_details`） */
export interface BackgroundTaskDetails {
	taskId?: string;
	logPath?: string;
}

export type BackgroundTaskStatus = "running" | "completed" | "failed";

/** 单个已转入后台运行的 AGY 原生命令跟踪记录 */
export interface BackgroundTaskRecord {
	agySessionId: string;
	toolCallId: string;
	command: string;
	/** 是否为守护进程（`IsDaemon: true`），否则为带完成通知的异步命令 */
	daemon: boolean;
	startedAt: number;
	taskId?: string;
	logPath?: string;
	status: BackgroundTaskStatus;
	finishedAt?: number;
	exitCode?: number;
	/** 被 `manage_task` 显式终止 */
	terminated?: boolean;
	lastOutputLine?: string;
}

export interface BackgroundTaskRegistration {
	toolCallId: string;
	command: string;
	daemon: boolean;
}

const ANSI_PATTERN = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-_]/g;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const MAX_LINE_LENGTH = 160;

function asRecord(val: unknown): Record<string, unknown> | undefined {
	if (val && typeof val === "object" && !Array.isArray(val)) {
		return val as Record<string, unknown>;
	}
	return undefined;
}

/** 去除终端控制序列与控制字符，便于在单行界面中安全展示 */
export function sanitizeTerminalLine(line: string): string {
	return line.replace(ANSI_PATTERN, "").replace(CONTROL_CHARS, "").trim();
}

function truncate(text: string, maxLength: number): string {
	return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;
}

function isTerminalStatus(status: unknown): boolean {
	return status === "completed" || status === "failed";
}

/** 读取 protobuf 顶层字段中指定编号的 UTF-8 字符串（仅解析 length-delimited / varint / 定长字段） */
function readTopLevelStringFields(
	buf: Uint8Array,
	wanted: ReadonlySet<number>,
): Map<number, string> {
	const out = new Map<number, string>();
	let offset = 0;

	const readVarint = (start: number): { value: bigint; next: number } | undefined => {
		let value = 0n;
		let shift = 0n;
		let cursor = start;
		while (cursor < buf.length && shift <= 63n) {
			const byte = buf[cursor++];
			value |= BigInt(byte & 0x7f) << shift;
			if ((byte & 0x80) === 0) return { value, next: cursor };
			shift += 7n;
		}
		return undefined;
	};

	while (offset < buf.length) {
		const tag = readVarint(offset);
		if (!tag) break;
		offset = tag.next;
		const field = Number(tag.value >> 3n);
		const wire = Number(tag.value & 7n);
		if (field === 0) break;

		if (wire === 0) {
			const value = readVarint(offset);
			if (!value) break;
			offset = value.next;
		} else if (wire === 1) {
			offset += 8;
		} else if (wire === 5) {
			offset += 4;
		} else if (wire === 2) {
			const length = readVarint(offset);
			if (!length) break;
			offset = length.next;
			const end = offset + Number(length.value);
			if (end > buf.length) break;
			if (wanted.has(field)) {
				out.set(field, Buffer.from(buf.subarray(offset, end)).toString("utf8"));
			}
			offset = end;
		} else {
			break;
		}
		if (offset > buf.length) break;
	}

	return out;
}

function toLocalPath(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	if (/^file:\/\//i.test(trimmed)) {
		try {
			return fileURLToPath(trimmed);
		} catch {
			return undefined;
		}
	}
	return path.isAbsolute(trimmed) ? trimmed : undefined;
}

/**
 * 按 ACP `toolCallId` 从本地只读会话库还原后台任务 ID 与日志文件路径。
 * 读取失败（库尚未创建、表缺失或被锁）时返回 `undefined`，由调用方按未知处理。
 */
export async function lookupBackgroundTaskDetails(
	config: BridgeConfig,
	agySessionId: string,
	toolCallId: string,
): Promise<BackgroundTaskDetails | undefined> {
	if (!toolCallId) return undefined;

	const sqlite = await loadNodeSqlite();
	if (!sqlite) return undefined;

	const dbPath = path.join(resolveAgyConversationsDir(config), `${agySessionId}.db`);
	if (!fs.existsSync(dbPath)) return undefined;

	let db: import("node:sqlite").DatabaseSync | undefined;
	try {
		db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
		try {
			db.exec("PRAGMA busy_timeout = 1500");
		} catch {
			// 忽略只读连接下 PRAGMA 不可用
		}
		const row = db
			.prepare(
				"SELECT task_details FROM steps WHERE task_details IS NOT NULL AND length(task_details) > 0 AND (instr(CAST(metadata AS BLOB), CAST(? AS BLOB)) > 0 OR instr(CAST(step_payload AS BLOB), CAST(? AS BLOB)) > 0) ORDER BY idx DESC LIMIT 1",
			)
			.get(toolCallId, toolCallId) as { task_details?: Uint8Array | null } | undefined;

		const blob = row?.task_details;
		if (!blob || blob.byteLength === 0) return undefined;

		const fields = readTopLevelStringFields(blob, new Set([1, 2]));
		const taskId = fields.get(1)?.trim() || undefined;
		const logPath = toLocalPath(fields.get(2));
		if (!taskId && !logPath) return undefined;
		return { taskId, logPath };
	} catch {
		return undefined;
	} finally {
		db?.close();
	}
}

/** 读取任务日志文件末尾最后一行非空内容（仅读取尾部字节，避免加载超大日志） */
export function readTaskLogLastLine(
	filePath: string | undefined,
	maxBytes = 4096,
): string | undefined {
	if (!filePath) return undefined;
	try {
		const stat = fs.statSync(filePath);
		if (!stat.isFile() || stat.size === 0) return undefined;
		const start = Math.max(0, stat.size - maxBytes);
		const length = stat.size - start;
		const buf = Buffer.alloc(length);
		const fd = fs.openSync(filePath, "r");
		try {
			fs.readSync(fd, buf, 0, length, start);
		} finally {
			fs.closeSync(fd);
		}
		const lines = buf.toString("utf8").split(/\r?\n/);
		for (let i = lines.length - 1; i >= 0; i--) {
			const line = sanitizeTerminalLine(lines[i]);
			if (line) return truncate(line, MAX_LINE_LENGTH);
		}
		return undefined;
	} catch {
		return undefined;
	}
}

function extractUpdateText(
	update: Extract<AcpSessionUpdatePayload, { sessionUpdate: "tool_call_update" }>,
): string {
	const parts: string[] = [];
	for (const item of update.content ?? []) {
		if (item.type === "content" && item.content.type === "text") {
			parts.push(item.content.text);
		}
	}
	if (parts.length > 0) return parts.join("\n");

	const raw = update.rawOutput;
	if (typeof raw === "string") return raw;
	const rawObj = asRecord(raw);
	const output = rawObj?.output;
	return typeof output === "string" ? output : "";
}

function extractExitCode(
	update: Extract<AcpSessionUpdatePayload, { sessionUpdate: "tool_call_update" }>,
	text: string,
): number | undefined {
	const rawObj = asRecord(update.rawOutput);
	const code = rawObj?.exit_code;
	if (typeof code === "number" && Number.isFinite(code)) return code;
	const matched = /Command exited with code (-?\d+)/.exec(text);
	return matched ? Number.parseInt(matched[1], 10) : undefined;
}

function extractLastOutputLine(text: string): string | undefined {
	if (!text) return undefined;
	const marker = "Command output:";
	const markerIndex = text.lastIndexOf(marker);
	const body = markerIndex >= 0 ? text.slice(markerIndex + marker.length) : text;
	const lines = body.split(/\r?\n/);
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = sanitizeTerminalLine(lines[i]);
		if (!line) continue;
		// 无命令输出段时跳过状态行，避免与通知中的退出码重复
		if (markerIndex < 0 && /^Command exited with code\b/.test(line)) continue;
		return truncate(line, MAX_LINE_LENGTH);
	}
	return undefined;
}

function matchesTaskId(recordTaskId: string | undefined, wanted: string): boolean {
	if (!recordTaskId) return false;
	return (
		recordTaskId === wanted ||
		recordTaskId.endsWith(`/${wanted}`) ||
		wanted.endsWith(`/${recordTaskId}`)
	);
}

/**
 * 跟踪模型已继续下一步但仍在后台运行的 AGY 原生命令：
 * 记录启动信息、吸收迟到的 `tool_call_update` 并给出终态，供界面展示与通知。
 */
export class AgyBackgroundTaskTracker {
	private readonly tasksBySession = new Map<string, Map<string, BackgroundTaskRecord>>();

	register(
		agySessionId: string,
		input: BackgroundTaskRegistration,
		now: number = Date.now(),
	): BackgroundTaskRecord {
		let sessionTasks = this.tasksBySession.get(agySessionId);
		if (!sessionTasks) {
			sessionTasks = new Map();
			this.tasksBySession.set(agySessionId, sessionTasks);
		}
		const record: BackgroundTaskRecord = {
			agySessionId,
			toolCallId: input.toolCallId,
			command: input.command,
			daemon: input.daemon,
			startedAt: now,
			status: "running",
		};
		sessionTasks.set(input.toolCallId, record);
		return record;
	}

	has(agySessionId: string, toolCallId: string): boolean {
		return this.tasksBySession.get(agySessionId)?.has(toolCallId) ?? false;
	}

	attachDetails(agySessionId: string, toolCallId: string, details: BackgroundTaskDetails): void {
		const record = this.tasksBySession.get(agySessionId)?.get(toolCallId);
		if (!record) return;
		if (details.taskId) record.taskId = details.taskId;
		if (details.logPath) record.logPath = details.logPath;
	}

	/** 应用迟到的工具更新；仅在本次更新使任务进入终态时返回该记录 */
	applyToolCallUpdate(
		agySessionId: string,
		update: Extract<AcpSessionUpdatePayload, { sessionUpdate: "tool_call_update" }>,
	): BackgroundTaskRecord | undefined {
		const sessionTasks = this.tasksBySession.get(agySessionId);
		const record = sessionTasks?.get(update.toolCallId);
		if (!sessionTasks || !record || record.status !== "running") return undefined;

		const text = extractUpdateText(update);
		const lastLine = extractLastOutputLine(text);
		if (lastLine) record.lastOutputLine = lastLine;

		if (!isTerminalStatus(update.status)) return undefined;

		record.status = update.status === "failed" ? "failed" : "completed";
		record.finishedAt = Date.now();
		record.exitCode = extractExitCode(update, text);
		this.remove(sessionTasks, agySessionId, record.toolCallId);
		return record;
	}

	/** `manage_task` 以 `kill` 动作终止某个已跟踪任务时同步标记终态 */
	markKilledByTaskId(
		agySessionId: string,
		update: Extract<AcpSessionUpdatePayload, { sessionUpdate: "tool_call_update" }>,
	): BackgroundTaskRecord | undefined {
		if (!isTerminalStatus(update.status)) return undefined;
		const raw = asRecord(update.rawInput) ?? asRecord(update.args);
		const action = typeof raw?.Action === "string" ? raw.Action.trim().toLowerCase() : "";
		const taskId = typeof raw?.TaskId === "string" ? raw.TaskId.trim() : "";
		if (action !== "kill" || !taskId) return undefined;

		const sessionTasks = this.tasksBySession.get(agySessionId);
		if (!sessionTasks) return undefined;
		for (const record of Array.from(sessionTasks.values())) {
			if (record.status !== "running" || !matchesTaskId(record.taskId, taskId)) continue;
			record.status = "failed";
			record.terminated = true;
			record.finishedAt = Date.now();
			this.remove(sessionTasks, agySessionId, record.toolCallId);
			return record;
		}
		return undefined;
	}

	listRunning(): BackgroundTaskRecord[] {
		const running: BackgroundTaskRecord[] = [];
		for (const sessionTasks of this.tasksBySession.values()) {
			for (const record of sessionTasks.values()) {
				if (record.status === "running") running.push(record);
			}
		}
		return running;
	}

	clearSession(agySessionId: string): void {
		this.tasksBySession.delete(agySessionId);
	}

	clear(): void {
		this.tasksBySession.clear();
	}

	private remove(
		sessionTasks: Map<string, BackgroundTaskRecord>,
		agySessionId: string,
		toolCallId: string,
	): void {
		sessionTasks.delete(toolCallId);
		if (sessionTasks.size === 0) {
			this.tasksBySession.delete(agySessionId);
		}
	}
}
