/**
 * order.ts — 顺序自检：本扩展要排在 skill-latch 之后、ACP（billion-context）之前。
 *
 * 两条都是「不报错、只变哑」的失败，所以只能主动查：
 * - 排在 skill-latch 之前：本扩展改完 `skillDescriptions`，latch 紧接着把 `options.skills`
 *   清空，那些字一个都没进提示词（报告里却照样算成省了字节）。
 * - 排在 ACP 之后：ACP 在同一个钩子里返回 `systemPrompt` 全文快照并钉在每个请求头部，
 *   它先跑就拍到未减脂的面，减脂只落在 transcript sections 里。
 *
 * 判得动的只有「分开装」的情形（每个包一条 settings.json 条目）。我们自己是单入口
 * `pi-manager/local`，包之间的顺序不在 settings 里，只能靠症状（skills 还在提示词里）
 * 与 `tests/prompt-diet-order.test.mjs` 钉 `root.ts` 的装载顺序。
 *
 * 本模块纯函数：不读盘、不 import pi。
 */

export type OrderIssue = { severity: "error" | "warning"; text: string };

export type OrderKinds = {
	/** 本扩展那一条的下标；-1 = 没装成独立包。 */
	self: number;
	/** skill-latch 那一条的下标；-1 = 没有独立条目。 */
	latch: number;
	/** ACP（billion-context / billion-context-pi）那一条的下标；-1 = 没装。 */
	acp: number;
};

export type OrderSymptom = {
	/** 本轮提示词里还带着技能清单（latch 没能在本扩展之前清空它）。 */
	skillsInPrompt: boolean;
	/** 本扩展配置里写了 `skillDescriptions`。 */
	hasSkillDescriptions: boolean;
	/** skill-latch 就在本扩展旁边（单入口布局时它藏在同一个包里，settings 看不出来）。 */
	latchNearby: boolean;
};

const ACP_NAMES = new Set(["billion-context", "billion-context-pi"]);

/** 一条 packages 条目 → 路径段。`npm:` / `git:` 前缀、`@版本`、正斜杠反斜杠都归一。 */
function segments(entry: string): string[] {
	let value = entry.trim();
	if (value.startsWith("npm:")) value = value.slice(4);
	else if (value.startsWith("git:")) value = value.slice(4);
	const hash = value.indexOf("#");
	if (hash >= 0) value = value.slice(0, hash);
	return value
		.replace(/\\/g, "/")
		.split("/")
		.filter((part) => part !== "" && part !== ".")
		.map((part) => (/^@[^@/]+$/.test(part) ? part : part.replace(/@[^@]*$/, "")));
}

/** 末尾两段是不是 `pi-manager/local`（我们自己的单入口包）。 */
function isMonorepoLocal(parts: readonly string[]): boolean {
	return parts.length >= 2 && parts[parts.length - 2] === "pi-manager" && parts[parts.length - 1] === "local";
}

/** settings.json 的原文 → packages 条目。BOM、`{source}` 形态、读坏都给得出结果。
 * BOM 不是理论问题：Windows 上 `Out-File` / `Set-Content -Encoding UTF8`（PowerShell 5.1）都会写一份，
 * 而 `JSON.parse` 自己不吃 BOM。
 */
export function packagesFromSettings(raw: string): string[] {
	try {
		const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
		const list = Array.isArray(parsed?.packages) ? parsed.packages : [];
		return list
			.map((item: unknown) => (typeof item === "string" ? item : (item as { source?: unknown })?.source))
			.filter((item: unknown): item is string => typeof item === "string" && item !== "");
	} catch {
		return [];
	}
}

export function classifyPackages(packages: readonly string[]): OrderKinds {
	const kinds: OrderKinds = { self: -1, latch: -1, acp: -1 };
	packages.forEach((entry, index) => {
		const parts = segments(entry);
		const last = parts[parts.length - 1] ?? "";
		if (kinds.self < 0 && (last === "pi-prompt-diet" || isMonorepoLocal(parts))) kinds.self = index;
		if (kinds.latch < 0 && last === "pi-skill-latch") kinds.latch = index;
		if (kinds.acp < 0 && parts.some((part) => ACP_NAMES.has(part))) kinds.acp = index;
	});
	return kinds;
}

/**
 * 顺序问题清单。`symptom` 不传就只做 settings 层面的判断（纯函数测试用）。
 * 两条规则各自的理由写在文件头：一条是字白改，一条是整份白改。
 */
export function findOrderIssues(packages: readonly string[], symptom?: OrderSymptom): OrderIssue[] {
	const kinds = classifyPackages(packages);
	const issues: OrderIssue[] = [];
	if (kinds.self < 0) return issues;
	const self = packages[kinds.self] ?? "本扩展";

	if (kinds.latch >= 0 && kinds.latch !== kinds.self && kinds.self < kinds.latch) {
		issues.push({
			severity: "warning",
			text: `skill-latch 排在 prompt-diet 后面（第 ${kinds.latch + 1} 条 vs 第 ${kinds.self + 1} 条），本扩展改的 skill 描述会被它清空、一个字都进不了提示词。把 ${self} 移到 skill-latch 之后。`,
		});
	}
	if (kinds.acp >= 0 && kinds.acp < kinds.self) {
		issues.push({
			severity: "error",
			text: `ACP 排在 prompt-diet 前面（第 ${kinds.acp + 1} 条 vs 第 ${kinds.self + 1} 条），减脂面进不了它冻结的 systemPrompt 快照。把 ${self} 移到 ${packages[kinds.acp]} 之前。`,
		});
	}
	if (symptom !== undefined) {
		// 单入口布局下 settings 里只有一条，看不见包之间的先后；只能看结果：
		// latch 就在旁边、我们写了 skillDescriptions，技能清单却还留在提示词里 = 它没先跑。
		const hidden = kinds.latch === kinds.self || kinds.latch < 0;
		if (hidden && symptom.latchNearby && symptom.hasSkillDescriptions && symptom.skillsInPrompt) {
			issues.push({
				severity: "warning",
				text: "技能清单还在提示词里：skill-latch 没能在本扩展之前清空它（顺序反了，或它没加载），这里配的 skillDescriptions 不会生效。",
			});
		}
	}
	return issues;
}
