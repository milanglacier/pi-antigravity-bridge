import type { BackgroundTaskRecord } from "../session/background-tasks.ts";

export const BACKGROUND_TASKS_WIDGET_KEY = "antigravity-background-tasks";

/** 将命令或输出压缩为单行摘要，超长时截断 */
export function summarizeCommand(command: string, maxLength = 72): string {
	const singleLine = command.replace(/\s+/g, " ").trim();
	if (singleLine.length <= maxLength) return singleLine;
	return `${singleLine.slice(0, maxLength - 1)}…`;
}

export function formatElapsed(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) return `${hours}h${String(minutes).padStart(2, "0")}m`;
	if (minutes > 0) return `${minutes}m${String(seconds).padStart(2, "0")}s`;
	return `${seconds}s`;
}

/** 构建运行中后台任务的挂件内容；无运行中任务时返回 `undefined` 以清除挂件 */
export function formatBackgroundTaskWidgetLines(
	records: readonly BackgroundTaskRecord[],
	now: number,
	readLastLine: (record: BackgroundTaskRecord) => string | undefined,
): string[] | undefined {
	if (records.length === 0) return undefined;

	const lines = [`后台任务 ${records.length} 个运行中`];
	for (const record of records) {
		lines.push(`● ${summarizeCommand(record.command)} · ${formatElapsed(now - record.startedAt)}`);
		const lastLine = record.lastOutputLine ?? readLastLine(record);
		if (lastLine) {
			lines.push(`  ${summarizeCommand(lastLine, 120)}`);
		}
	}
	return lines;
}

export function formatBackgroundTaskFinishedNotice(record: BackgroundTaskRecord): {
	message: string;
	level: "info" | "warning" | "error";
} {
	const summary = summarizeCommand(record.command);
	const exitSuffix =
		typeof record.exitCode === "number" ? `（退出码 ${record.exitCode}）` : "";

	let headline: string;
	let level: "info" | "warning" | "error";
	if (record.terminated) {
		headline = `后台任务已终止：${summary}`;
		level = "warning";
	} else if (record.status === "failed") {
		headline = `后台任务失败${exitSuffix}：${summary}`;
		level = "error";
	} else if (typeof record.exitCode === "number" && record.exitCode !== 0) {
		headline = `后台任务已结束${exitSuffix}：${summary}`;
		level = "warning";
	} else {
		headline = `后台任务已结束${exitSuffix}：${summary}`;
		level = "info";
	}

	const lastLine = record.lastOutputLine
		? `\n${summarizeCommand(record.lastOutputLine, 120)}`
		: "";
	return { message: `${headline}${lastLine}`, level };
}

/** 轮次之外到达的 Antigravity 正文（如后台任务完成后的汇报）转为通知文本 */
export function formatDetachedAgentMessageNotice(
	text: string,
	maxLength = 500,
): string | undefined {
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	const body =
		trimmed.length > maxLength ? `${trimmed.slice(0, maxLength - 1)}…` : trimmed;
	return `Antigravity：${body}`;
}
