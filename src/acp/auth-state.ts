import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BridgeConfig } from "../config.ts";
import { resolveAgyAppDataDir } from "../config.ts";

const AUTH_RELATED_ENV_KEYS = [
	"GEMINI_API_KEY",
	"GOOGLE_APPLICATION_CREDENTIALS",
	"GOOGLE_CLOUD_PROJECT",
	"GOOGLE_CLOUD_LOCATION",
	"AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
] as const;

export interface AuthStateFingerprintOptions {
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	homeDir?: string;
}

/** 解析跨平台用户配置目录（用于定位官方 `antigravity/credential-user-scope` 元数据文件） */
export function resolveUserConfigDir(
	platform: NodeJS.Platform = process.platform,
	homeDir: string = os.homedir(),
	env: NodeJS.ProcessEnv = process.env,
): string {
	if (platform === "win32") {
		const appData = env.APPDATA?.trim();
		return appData ? path.resolve(appData) : path.join(homeDir, "AppData", "Roaming");
	}
	if (platform === "darwin") {
		return path.join(homeDir, "Library", "Application Support");
	}
	const xdg = env.XDG_CONFIG_HOME?.trim();
	return xdg ? path.resolve(xdg) : path.join(homeDir, ".config");
}

/** 列出 `agy` 外部账号切换时可能变化的文件路径（仅采集 `stat` 元数据，绝不读取文件内容） */
export function resolveWatchedAuthMetadataPaths(
	config: Pick<BridgeConfig, "geminiDir" | "appDataDirName">,
	options: AuthStateFingerprintOptions = {},
): string[] {
	const platform = options.platform ?? process.platform;
	const homeDir = options.homeDir ?? os.homedir();
	const env = options.env ?? process.env;
	const appDataDir = resolveAgyAppDataDir(config as BridgeConfig);
	const userConfigDir = resolveUserConfigDir(platform, homeDir, env);

	return [
		path.join(appDataDir, "antigravity-oauth-token"),
		path.join(config.geminiDir, "jetski-standalone-oauth-token"),
		path.join(config.geminiDir, "oauth_creds.json"),
		path.join(config.geminiDir, "google_accounts.json"),
		path.join(userConfigDir, "antigravity", "credential-user-scope"),
	];
}

function statFileMetadataSignature(filePath: string): string {
	try {
		const st = fs.statSync(filePath);
		if (!st.isFile()) {
			return "nonfile";
		}
		// 仅使用非敏感文件系统元数据（大小、纳秒级修改时间、inode），不打开或读取任何凭据内容
		const mtimeNs = typeof st.mtimeMs === "number" ? Math.round(st.mtimeMs * 1000) : 0;
		const ctimeNs = typeof st.ctimeMs === "number" ? Math.round(st.ctimeMs * 1000) : 0;
		const ino = typeof st.ino === "number" ? st.ino : 0;
		return `f:${st.size}:${mtimeNs}:${ctimeNs}:${ino}`;
	} catch {
		return "missing";
	}
}

/**
 * 计算当前本机 `agy` 外部认证状态的轻量元数据指纹。
 * 严格遵循零凭据读取原则：仅通过 `fs.statSync` 观察文件元数据与认证环境变量摘要，不读取任何 OAuth 令牌内容。
 * 当用户在外部（如 `agy` CLI 或账号切换工具）切换账号修改凭据文件时，该指纹立即变化，驱动桥接层自动热重载进程与会话。
 */
export function computeAgyAuthStateFingerprint(
	config: Pick<BridgeConfig, "geminiDir" | "appDataDirName">,
	options: AuthStateFingerprintOptions = {},
): string {
	const env = options.env ?? process.env;
	const hash = crypto.createHash("sha256");

	for (const filePath of resolveWatchedAuthMetadataPaths(config, options)) {
		hash.update(`file:${filePath}=${statFileMetadataSignature(filePath)}\n`);
	}

	for (const key of AUTH_RELATED_ENV_KEYS) {
		const raw = env[key];
		if (raw && raw.length > 0) {
			const valHash = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
			hash.update(`env:${key}=${valHash}\n`);
		} else {
			hash.update(`env:${key}=unset\n`);
		}
	}

	return hash.digest("hex").slice(0, 24);
}

const QUOTA_ERROR_TEXT_PATTERN =
	/(?:RESOURCE_EXHAUSTED|\bcode\s*429\b|\bHTTP\s*429\b|(?<![a-z0-9])429(?![a-z0-9])|quota\s+(?:reached|exceeded|exhausted)|individual\s+quota|exhausted\s+your\s+capacity|usage\s+limit\s+(?:reached|exceeded)|rate[_\s-]?limit|too\s+many\s+requests)/i;

const AUTH_ERROR_TEXT_PATTERN =
	/(?:authentication\s+required|not\s+logged\s+into\s+antigravity|oauth\s+session\s+expired|token\s+(?:expired|revoked|invalid)|invalid_grant|unauthenticated|\bHTTP\s*401\b|\bcode\s*401\b|error\s+getting\s+token\s+source|service\s+has\s+been\s+disabled(?:\s+in\s+this\s+account)?|account\s+(?:has\s+been\s+)?(?:disabled|suspended)|violation\s+of\s+terms\s+of\s+service)/i;

/** 判断错误文本是否属于配额耗尽 / 限流错误 */
export function isQuotaErrorMessage(message: string): boolean {
	return Boolean(message && QUOTA_ERROR_TEXT_PATTERN.test(message));
}

/** 判断错误文本是否属于认证缺失 / 令牌失效错误 */
export function isAuthErrorMessage(message: string): boolean {
	return Boolean(message && AUTH_ERROR_TEXT_PATTERN.test(message));
}

/** 判断 ACP 错误对象或异常是否应触发下轮认证热重载（覆盖 OS Keyring 无磁盘文件变化的场景） */
export function isQuotaOrAuthError(error: unknown): boolean {
	if (!error) return false;
	if (typeof error === "object" && "code" in error && (error as { code?: unknown }).code === -32000) {
		return true;
	}
	const message = error instanceof Error ? error.message : String(error);
	return isQuotaErrorMessage(message) || isAuthErrorMessage(message);
}
