/**
 * prompt-diet · report — 报告与 check UI 模块（report 面）
 *
 * 从 index.ts 拆出的职责单元：报告行/字节账/audit 统计（reportRow / savedOf /
 * auditOf）、diff 对照表（diffMarkdown）、gate 指针输出（gatePointerLines /
 * gatePointerScan）、全局 guideline 来源汇总（guidelineSourcesOrEmpty，唯一碰
 * ../lib 的惰性动态 import，拿不到就回落 []）。
 * 拆完 index.ts 只留扩展入口、两个钩子与命令注册，并 import 本目录四个子模块。
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DietConfig, Skip, Verdict } from "./validate.ts";

type GuidelineSource = { source: string; lines: readonly string[] };

export type PromptDiagnostics = {
	promptSource: string;
	nativeSkillListInForce: boolean;
	guidelineSources: GuidelineSource[];
};

export async function promptDiagnostics(options: {
	customPrompt?: string;
	forceSystemPrompt?: string;
	promptGuidelines?: string[];
	sections?: Record<string, string>;
}): Promise<PromptDiagnostics> {
	const force = options.forceSystemPrompt;
	const fromAcp = typeof force === "string" && /^ACP context management\s*$/m.test(force);
	const promptSource = typeof force === "string" ? (fromAcp ? "forced by ACP" : "forced by an extension")
		: options.customPrompt ? "custom prompt" : "default prompt";
	const diagnostics: PromptDiagnostics = {
		promptSource,
		nativeSkillListInForce: typeof force === "string" && force.includes("<available_skills>"),
		guidelineSources: [],
	};
	try {
		// The prompt-diet directory is also loadable without the shared library.
		const { registeredPromptGuidelines } = await import("../lib/prompt-guidelines.ts");
		const rawRules = force ?? options.sections?.rules;
		const visible = typeof rawRules === "string"
			? rawRules.split(/\r?\n/).map((line) => line.trim().replace(/^-\s+/, ""))
			: options.customPrompt ? [] : (options.promptGuidelines ?? []);
		diagnostics.guidelineSources = registeredPromptGuidelines(options).flatMap(({ source, lines }) => {
			const included = lines.filter((line) => visible.includes(line));
			return included.length ? [{ source, lines: included }] : [];
		});
	} catch { /* Standalone bundles have no registry. */ }
	return diagnostics;
}

/** 闸门指针：各条命中规则指向 prompt-schema-contract 的哪一节（只进 /prompt-diet check 的 UI 输出，不写报告 JSON）。 */
const GATE_POINTER: Record<string, string> = {
	r1: "prompt-schema-contract §Single source",
	r4: "prompt-schema-contract §Single source",
	r5: "prompt-schema-contract §Single source",
	r2: "prompt-schema-contract §Layers",
	r3: "prompt-schema-contract §The number exception",
};

/** 闸门 --json 输出里每条出现过的规则一行指针；**没登记的规则也输出一行**（标「未登记指针」），静默丢掉等于规则改名后指令面无声失效。 */
export function gatePointerLines(gate: { findings?: unknown[] } | null | undefined): string[] {
	const byRule = new Map<string, number>();
	for (const finding of gate?.findings ?? []) {
		const rule = finding && typeof finding === "object" ? (finding as { rule?: unknown }).rule : undefined;
		if (typeof rule === "string") byRule.set(rule, (byRule.get(rule) ?? 0) + 1);
	}
	return [...byRule.entries()].map(([rule, n]) => `gate ${rule}: ${n} → ${GATE_POINTER[rule] ?? "未登记指针（GATE_POINTER 补一条）"}`);
}

/** 闸门脚本随扩展位置（local/scripts/prompt-check.mjs）；找不到时退回 CWD 下的 local/scripts。 */
function gateScriptPath(): string | null {
	const candidates = [
		(() => {
			try {
				return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "prompt-check.mjs");
			} catch {
				return null;
			}
		})(),
		join(process.cwd(), "local", "scripts", "prompt-check.mjs"),
	].filter((item): item is string => item !== null);
	for (const candidate of candidates) if (existsSync(candidate)) return candidate;
	return null;
}

/** 跑一下闸门并转成指针行。失败只返回一行提示，绝不抛错（check 命令不能因此整个挂掉）。
 *  用异步 execFile：以前是 execFileSync，UI 会在 /prompt-diet check 期间被冻最多 15 秒。
 *  抽成函数是顺带的：否则这些分支都挤在命令 handler 里，`cc` 只增不减。 */
export async function gatePointerScan(): Promise<string[]> {
	const gateScript = gateScriptPath();
	if (gateScript === null) return ["gate: 找不到 local/scripts/prompt-check.mjs（跳过闸门指针）"];
	try {
		const raw = await new Promise<string>((resolve, reject) => {
			execFile(
				process.execPath,
				[gateScript, "--json"],
				{ timeout: 15000, encoding: "utf8", windowsHide: true },
				(error, stdout) => {
					if (error) reject(error);
					else resolve(String(stdout ?? ""));
				},
			);
		});
		return gatePointerLines(JSON.parse(raw));
	} catch (error) {
		return [`gate: 扫描失败（${String(error).split("\n")[0]}）`];
	}
}

const trimFor = (text: string | null, limit: number): string => {
	if (text === null) return "(removed)";
	if (text.length > limit) return `${text.slice(0, limit)}\n… (${text.length - limit} chars trimmed)`;
	return text;
};

/** promptText 面在 diff 表里的行：只报 id/status/省字节（片段原文在 report.json 的 promptText 行里，
 *  对照表不重复贴大段文本）。ambiguous 行的 status 后补「(n paths)」提示——宿主路径清单在
 *  JSON 报告的 hits 里，表里只给个数不超长。 */
type PromptTextDiffRow = { id: string; status: string; saved: number; hits?: { path: string; count: number }[] };

/** Human-readable before/after table; the JSON report carries the same pairs. */
export function diffMarkdown(
	replaced: Verdict[],
	skipped: Skip[],
	drift: string[],
	meta: { at: string; source: string; mode: string },
	promptText: readonly PromptTextDiffRow[] = [],
): string {
	const saved = replaced.reduce((sum, item) => sum + item.before - item.after, 0)
		+ promptText.reduce((sum, row) => sum + row.saved, 0);
	const lines = [
		"# prompt-diet diff",
		"",
		`- run: ${meta.at}`,
		`- config: ${meta.source}`,
		`- mode: ${meta.mode}`,
		`- total: ${replaced.length} field(s), ${saved >= 0 ? "-" : "+"}${Math.abs(saved)} bytes (utf8)`,
		"",
	];
	for (const item of replaced) {
		const delta = item.before - item.after;
		lines.push(`## ${item.surface}:${item.key}  (${item.before} → ${item.after} bytes, ${delta >= 0 ? "-" : "+"}${Math.abs(delta)})`, "");
		lines.push("Before:", "```text", trimFor(item.beforeText, 1500), "```", "");
		lines.push("After:", "```text", trimFor(item.afterText, 1500), "```", "");
	}
	if (promptText.length > 0) {
		lines.push("## promptText", "");
		lines.push("| rule | status | saved bytes |", "| --- | --- | ---: |");
		for (const row of promptText) {
		const statusLabel = row.status === "ambiguous" && (row.hits?.length ?? 0) > 0 ? `${row.status} (${row.hits!.length} paths)` : row.status;
		lines.push(`| ${row.id} | ${statusLabel} | ${row.saved >= 0 ? "-" : "+"}${Math.abs(row.saved)} |`);
	}
		lines.push("");
	}
	if (skipped.length > 0) {
		lines.push("## Not matched", "");
		for (const item of skipped) lines.push(`- ${item.surface}:${item.key} — ${item.reason}`);
		lines.push("");
	}
	if (drift.length > 0) {
		lines.push("## Upstream changed (baseline drift)", "");
		for (const key of drift) lines.push(`- ${key}`);
		lines.push("");
	}
	return lines.join("\n");
}

export const reportRow = (item: Verdict) => ({
	surface: item.surface,
	key: item.key,
	before: item.before,
	after: item.after,
	saved: item.before - item.after,
	beforeText: trimFor(item.beforeText, 2000),
	afterText: trimFor(item.afterText, 2000),
});

/**
 * bytesSaved 的含义是「这份 config 省了多少」，不是「累计跑了多少遍」；单位是 utf8 字节，与契约同口径。
 * 工具面每个请求都要重写一次描述，所以每次都要从行里的 saved 重新加，
 * 拿上一份报告的 bytesSaved 叠加会把同一次节省记成请求次数遍（两轮对话就能报出十万级）。
 */
export const savedOf = (rows: Array<{ saved?: number; before?: number; after?: number }> | undefined): number =>
	(rows ?? []).reduce(
		(sum, row) => sum + (typeof row.saved === "number" ? row.saved : (row.before ?? 0) - (row.after ?? 0)),
		0,
	);

// 报告 audit 行：该行路径的 replaced + toolEdits 行与配置的 audited 清单对齐（unaudited 排序、最多 20 条）。
// 拆模块后 audited 清单作为参数传入（原来读 factory 闭包里的 config），行为不变。
export const auditOf = (
	config: DietConfig | null | undefined,
	replacedRows: Array<{ surface: string; key: string }>,
	toolEditRows: Array<{ surface: string; key: string }>,
): { audited: number; total: number; unaudited: string[] } => {
	const names = [...replacedRows, ...toolEditRows].map((row) => `${row.surface}:${row.key}`);
	const list = config?.audited;
	const auditedNames = new Set(Array.isArray(list) ? list.filter((item) => typeof item === "string" && item !== "") : []);
	const unaudited = names.filter((name) => !auditedNames.has(name)).sort();
	return { audited: names.length - unaudited.length, total: names.length, unaudited: unaudited.slice(0, 20) };
};
