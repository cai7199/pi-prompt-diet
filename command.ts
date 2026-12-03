/**
 * command.ts — `/prompt-diet`（无参数）发给模型的那段提示词
 *
 * 与 skill-latch 同一个思路：命令不做表单，只把「配置在哪、现在有什么问题、按什么规矩改」
 * 交给模型，由它读现场、问人、再动手。参数版（status/dump/check/diff/export/rollback/on/off）
 * 保留在 index.ts 的命令分支里，两者互不干扰。
 *
 * 两支：还没有用户配置时走初始化（读示例 → 出方案 → 确认后落盘），有配置时走修复/调整。
 *
 * 本模块是纯函数：不读盘、不 import pi。
 */
import type { ConfigLevel } from "./config-path.ts";
import type { Issue } from "./self-check.ts";

export type DietDeps = {
	/** 生效中的配置文件绝对路径（初始化时是随包示例）。 */
	path: string;
	/** 配置来源级别：`preset` = 还没有人写过配置。 */
	level: ConfigLevel;
	/** 配置该写到哪（agent 目录那份 `prompt-diet.json`，升级不覆盖）。 */
	writePath: string;
	/** 体检结论（error 在前）。 */
	issues: readonly Issue[];
	/** 契约上限，写进提示让模型知道预算。 */
	limits: { dietBytes: number; toolDescriptionBytes: number; toolParameterBytes: number; promptTextBytes: number };
	/** 本轮真正存在的工具名（只给个数与少量示例，不贴全表）。 */
	tools: readonly string[];
	/** 本轮已加载的技能名。 */
	skills: readonly string[];
	/** 同目录的维护文档（AGENTS.md）绝对路径。 */
	guidePath: string;
	/** 出问题时的证据文件（模型要核对「变的是哪句」就得去读）。 */
	evidence?: { drift: string; stale: string };
};

const LEVEL_TEXT: Record<ConfigLevel, string> = {
	env: "环境变量 PROMPT_DIET_CONFIG 指定的文件",
	package: "旧版包内配置（升级会覆盖）",
	agent: "agent 目录里的用户配置（升级不会覆盖）",
	local: "仓库内的本地覆盖（prompt-diet.local.json）",
	preset: "随包示例——还没有人写过配置",
};

function present(items: readonly string[], max = 8): string {
	const shown = items.slice(0, max).join("、");
	return items.length > max ? `${shown} 等 ${items.length} 个` : shown;
}

/** 两条支路共用的规矩：一份写坏的配置会让减脂整份被拒，所以边界要先摆明。 */
const RULES: readonly string[] = [
	"只改模型看见的文字，不改工具能力：不动 schema 结构，不加工具，不写别的 harness 的调用名或本机盘符路径。",
	"只写「模型真会看到的工具」：codemode / deferred 形态的工具不在这份配置的管辖范围内，别给它们写键。",
	"动手前先告诉我：打算动哪几个面、预计省多少字节、哪里没把握；等我确认后再写。",
	"写完让我跑一次校验（`/prompt-diet check` 同一套规则），通过才算完成；再提示我 `/reload`。",
];

export function buildDietPrompt(deps: DietDeps): string {
	const broken = deps.issues.filter((item) => item.severity === "error");
	const init = deps.level === "preset" && broken.length === 0;
	const lines: string[] = [];
	lines.push(init ? "这是一个 prompt-diet 初始化任务：还没有人给这份配置写过调优。" : "这是一个 prompt-diet 修复/调整任务。");
	lines.push("");
	if (!init) {
		// 配置在哪比预算更重要：先摆出来，后面所有讨论都对着它。
		lines.push(`配置：${deps.path}（${LEVEL_TEXT[deps.level]}）`, "");
	}
	lines.push(
		`契约：介绍行与规则合计 ≤ ${deps.limits.dietBytes} B，单条工具描述 ≤ ${deps.limits.toolDescriptionBytes} B，单条参数描述 ≤ ${deps.limits.toolParameterBytes} B，promptText 替换合计 ≤ ${deps.limits.promptTextBytes} B；违规整份拒绝，不会半套生效。`,
		`现场：本轮有 ${deps.tools.length} 个工具${deps.tools.length > 0 ? `（如 ${present(deps.tools)}）` : ""}${deps.skills.length > 0 ? `、${deps.skills.length} 个技能（${present(deps.skills)}）` : ""}。`,
	);
	if (init) {
		lines.push(
			`示例：${deps.path}（随包示例，只用来读格式，不要改它）`,
			`要写的地方：${deps.writePath}（现在还没有这个文件；这是 agent 目录的用户配置，升级不会覆盖）`,
		);
		lines.push("");
		lines.push(
			"做法：",
			`1. 先读 ${deps.guidePath} 与上面的示例文件，看清有哪些面、键怎么写、上限多少。`,
			"2. 对着现场挑值得改的几处（介绍行、工具描述、参数描述），没把握的先跳过——宁可少写，不要写错。",
			"3. 先给我初版方案：动哪几个面、每条大致改成什么、预计省多少字节。",
			`4. 我确认后写进「要写的地方」，再跑一次校验并提示我 /reload。`,
			"",
			"规矩：",
		);
	} else {
		if (deps.level === "package") {
			lines.push(`注意：这份配置还在旧版包内位置，升级会覆盖；先把它另存到 ${deps.writePath}，再改那里。`, "");
		}
		if (deps.issues.length > 0) {
			lines.push("已知问题：");
			for (const issue of deps.issues) lines.push(`- ${issue.severity === "error" ? "错" : "注意"}：${issue.text}`);
			lines.push("");
		} else {
			lines.push("已知问题：无（契约通过，配置键都命中）。", "");
		}
		if (deps.issues.length > 0 && deps.evidence !== undefined) {
			// 「上游变了」只有一句结论，模型要判断该改哪句得看前后文；账本里还有「当初依据哪一版」。
			lines.push(
				`证据：漂移流水 ${deps.evidence.drift}（一行一个事件，含上游前后文）；暂停账本 ${deps.evidence.stale}；\`/prompt-diet diff\` 会写一份前后对照表。`,
				"",
			);
		}
		lines.push("规矩：", `1. 先读 ${deps.guidePath} 与上面的配置文件；上限以 config/prompt-contract.json 为准。`);
	}
	for (const [index, rule] of RULES.entries()) lines.push(init ? `- ${rule}` : `${index + 2}. ${rule}`);
	return lines.join("\n");
}
