/**
 * config-path.ts — 配置文件落在哪一级（prompt-diet）
 *
 * 为什么分级：配置以前只有一个位置（包内 `prompt-diet.json`），而 git 安装的用户一跑
 * `pi update --extensions` 就被 `HEAD is now at <sha>` 硬切回包里的版本——**用户调优被静默覆盖**。
 * 现在用户配置写在 agent 目录（升级不碰），包目录里的 `prompt-diet.json` 只作为旧版位置读取；
 * 首次加载时 `migrateLegacyConfig` 会把它原子复制到 agent 目录，随包发出去的
 * `prompt-diet.example.json` 仍然只读格式。
 *
 * 顺序（先命中者生效）：
 *   1. `PROMPT_DIET_CONFIG`              —— 测试与临时试配置用
 *   2. `<agentDir>/prompt-diet.json`      —— 用户自己的配置（`/prompt-diet` 写给它的位置）
 *   3. 包内 `prompt-diet.json`            —— 旧版位置，只读；首次加载会搬到 agent 目录
 *   4. 包内 `prompt-diet.local.json`       —— 仓库本地覆盖（`.gitignore` 排除：跟树走、不进公开仓）
 *   5. 包内 `prompt-diet.example.json`     —— 随包示例（`preset` 级 = 还没人配过）
 *
 * 不 import `../lib`：整个 prompt-diet 目录要能被单独拷出去加载。
 */
import { copyFileSync, existsSync as realExists, mkdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** 用户配置（初始化写的就是它）。 */
export const CONFIG_NAME = "prompt-diet.json";
/** agent 目录配置的文件名（与旧版同名），保留导出名。 */
export const AGENT_NAME = "prompt-diet.json";
/** 仓库本地覆盖。 */
export const LOCAL_NAME = "prompt-diet.local.json";
/** 随包示例：只读格式，不当配置用。 */
export const EXAMPLE_NAME = "prompt-diet.example.json";

/** 配置来源级别。`preset` = 还没有人写过配置，正在读随包示例；`package` = 旧版包内位置。 */
export type ConfigLevel = "env" | "agent" | "package" | "local" | "preset";

export type ConfigSource = { path: string; level: ConfigLevel };

/** agent 目录：与 index.ts 的 `agentDir()` 同规则（这里独立一份，保持本目录可单独加载）。 */
export function agentDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

/** 本扩展所在目录（旧版配置与随包示例都在这儿）。取不到时退回 cwd。 */
export function packageDir(): string {
	try {
		return dirname(fileURLToPath(import.meta.url));
	} catch {
		return process.cwd();
	}
}

/** 初始化该写哪个文件：agent 目录下的 `prompt-diet.json`（升级、换包都不会碰它）。 */
export function configWritePath(env: NodeJS.ProcessEnv = process.env): string {
	return join(agentDir(env), CONFIG_NAME);
}

/** 候选清单，按优先级排列。`exists` 可注入，测试不必碰真实磁盘。 */
export function configCandidates(
	env: NodeJS.ProcessEnv = process.env,
	dir: string = packageDir(),
): Array<ConfigSource & { fromEnv?: boolean }> {
	const list: Array<ConfigSource & { fromEnv?: boolean }> = [];
	const fromEnv = env.PROMPT_DIET_CONFIG;
	if (typeof fromEnv === "string" && fromEnv.trim()) list.push({ path: fromEnv, level: "env", fromEnv: true });
	list.push({ path: configWritePath(env), level: "agent" });
	list.push({ path: join(dir, CONFIG_NAME), level: "package" });
	list.push({ path: join(dir, LOCAL_NAME), level: "local" });
	list.push({ path: join(dir, EXAMPLE_NAME), level: "preset" });
	return list;
}

/**
 * 命中哪一级。
 *
 * 环境变量那一级不看文件在不在：设了就是「我要这个文件」，不存在应该报错而不是悄悄回落
 * 到示例——否则一次手误拼错路径，看起来一切正常，实际吃的是随包示例。
 */
export function resolveConfig(
	env: NodeJS.ProcessEnv = process.env,
	dir: string = packageDir(),
	exists: (path: string) => boolean = realExists,
): ConfigSource | undefined {
	for (const candidate of configCandidates(env, dir)) {
		if (candidate.fromEnv) return { path: candidate.path, level: candidate.level };
		if (exists(candidate.path)) return { path: candidate.path, level: candidate.level };
	}
	return undefined;
}

export type LegacyMigration = {
	/** 旧版包内配置。 */
	from: string;
	/** 新的 agent 目录配置。 */
	to: string;
	/** 复制是否成功；失败时 `from` 仍可继续读，但下一次升级可能覆盖它。 */
	ok: boolean;
	error?: string;
};

/**
 * 把旧版包内配置搬到 agent 目录。
 *
 * 只在用户没有显式指定 `PROMPT_DIET_CONFIG`、agent 配置还不存在、包内旧配置存在时动手。
 * 先写同目录临时文件再 rename，避免另一个会话读到半截 JSON；如果并发会话已经搬完，
 * 目标已存在也按成功处理。包内旧文件不删——迁移失败时它还是唯一的配置来源。
 */
export function migrateLegacyConfig(
	env: NodeJS.ProcessEnv = process.env,
	dir: string = packageDir(),
): LegacyMigration | undefined {
	if (typeof env.PROMPT_DIET_CONFIG === "string" && env.PROMPT_DIET_CONFIG.trim()) return undefined;
	const to = configWritePath(env);
	const from = join(dir, CONFIG_NAME);
	if (realExists(to) || !realExists(from)) return undefined;
	let tmp: string | undefined;
	try {
		mkdirSync(dirname(to), { recursive: true });
		tmp = `${to}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
		copyFileSync(from, tmp);
		renameSync(tmp, to);
		return { from, to, ok: true };
	} catch (error) {
		if (tmp !== undefined) {
			try {
				rmSync(tmp, { force: true });
			} catch {
				/* 清不掉也只是留一个临时文件，不影响读取 */
			}
		}
		if (realExists(to)) return { from, to, ok: true };
		return { from, to, ok: false, error: String(error) };
	}
}
