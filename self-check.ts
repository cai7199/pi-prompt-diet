/**
 * self-check.ts — 配置体检（prompt-diet 自己喊，不推给 doctor）
 *
 * 三件会静默失效的事，都在这里变成一条告警：
 *   1. **配置被契约拒**（违规整份不生效，但如果没人说，用户只会觉得「今天怎么没省」）；
 *   2. **键写错了**（`todo.id` 拼成 `todo.ids` 之前那样）——上游根本没有这个名字，永远 skip；
 *   3. **用户的配置不见了**（agent 目录那份被删/搬走，悄悄回落到随包预置）。
 *
 * 只判「用户能做点什么」的事：已知但本轮没出现的键（比如 codemode 形态下的 web 工具）
 * 不算错——那是形态差异，不是笔误，见 `dormant` 与会话里的 `/prompt-diet status`。
 *
 * 本模块是纯函数：不读盘、不 import pi，账本由调用方传入，测试直接喂数据。
 */
import type { Baseline, Skip } from "./validate.ts";

export type ConfigLevel = "env" | "package" | "agent" | "local" | "preset";

export type IssueInput = {
	/** 本次生效的配置级别。 */
	level: ConfigLevel;
	/** 配置文件的绝对路径（写进提示，方便用户直接去改）。 */
	path: string;
	/** 契约校验结果：`ok: false` 时配置整份未被采纳。 */
	contract: { ok: boolean; errors: Array<{ code: string; message: string }> };
	/** 上游文案变了、已暂停改写的键（它们现在用的是上游原文）。 */
	suspended?: readonly string[];
	/** 本轮系统提示面没命中的键。 */
	skipped: readonly Skip[];
	/** 本轮工具声明面没命中的键。 */
	toolSkips: readonly Skip[];
	/** 上游文案漂移。 */
	drift: readonly string[];
	/** 历史见过的全部键：用来区分「笔误」和「这台机器没有这个面」。 */
	baseline: Baseline;
	/** 上一次会话生效的级别（没有记录时 undefined）。 */
	previousLevel?: ConfigLevel;
};

export type Issue = { severity: "error" | "warning"; text: string };

/** 参数面与工具面的「名字不存在」原因：这类才可能是笔误。 */
const NAME_MISSING = new Set(["tool not declared", "tool not in this run", "parameter not in schema", "section not in this run", "skill not in this run"]);

/** 键是否曾经在任何一个面上出现过（基线是历史累积，能区分笔误与环境差异）。 */
function knownKey(key: string, baseline: Baseline): boolean {
	if (Object.prototype.hasOwnProperty.call(baseline, key)) return true;
	// 参数键在基线里按 `toolParameterDescriptions:tool.param` 记；配置里也用同一形式。
	return false;
}

const MAX_KEYS = 6;

function list(keys: string[]): string {
	const shown = keys.slice(0, MAX_KEYS).join(", ");
	return keys.length > MAX_KEYS ? `${shown} (+${keys.length - MAX_KEYS} 个)` : shown;
}

/**
 * 体检结论。顺序即优先级：配置被拒最靠前（整份没生效），其次是「配置丢了」，
 * 再是写错的键，最后是上游漂移（它只是提示你上游改文案了，不影响应用）。
 */
export function configIssues(input: IssueInput): Issue[] {
	const issues: Issue[] = [];
	if (!input.contract.ok) {
		const first = input.contract.errors[0]?.message ?? "未知错误";
		issues.push({
			severity: "error",
			text: `配置被契约拒（${input.contract.errors.length} 条），整份未生效：${first}`,
		});
	}
	if (input.level === "env") {
		issues.push({ severity: "error", text: `PROMPT_DIET_CONFIG 指向的配置读不到：${input.path}` });
	}
	if (input.level === "preset" && input.previousLevel !== undefined && input.previousLevel !== "preset") {
		issues.push({
			severity: "error",
			text: `你自己的配置不见了（上次用的是 ${input.previousLevel} 级），现在吃的是随包示例：${input.path}`,
		});
	} else if (input.level === "preset") {
		// 随包那份是示例，不是调好的配置：全新安装落在这里，得告诉人一句，否则减脂形同没装。
		issues.push({ severity: "warning", text: "正在使用内置配置，调用/prompt-diet由模型配合你完成初始化" });
	}
	if ((input.suspended ?? []).length > 0) {
		const keys = [...(input.suspended ?? [])];
		issues.push({
			severity: "error",
			text: `${keys.length} 个键的上游文案变了，已暂停改写（这几处暂用上游原文）：${list(keys)}。改完配置要 /reload 才生效`,
		});
	}
	const unknown = new Map<string, string>();
	for (const skip of [...input.skipped, ...input.toolSkips]) {
		if (!NAME_MISSING.has(skip.reason)) continue;
		const key = `${skip.surface}:${skip.key}`;
		if (knownKey(key, input.baseline)) continue; // 见过 = 这台机器的形态差异，不是笔误
		unknown.set(key, skip.reason);
	}
	if (unknown.size > 0) {
		issues.push({
			severity: "error",
			text: `${unknown.size} 个配置键上游没有对应项（多半是拼错或上游改名）：${list([...unknown.keys()])}`,
		});
	}
	const suspendedSet = new Set(input.suspended ?? []);
	const drifting = input.drift.filter((key) => !suspendedSet.has(key));
	if (drifting.length > 0) {
		issues.push({ severity: "warning", text: `上游文案变了（漂移 ${drifting.length} 处）：${list([...drifting])}` });
	}
	return issues;
}

/** 一条给人看的告警：把 error 放前面，warning 只在前者不存在时单独报（一条就够，别刷屏）。
 *
 * 末尾那句「说一句 /prompt-diet」只在文案还没提过这个命令时才拼：体检里已有几条自己就给出了动作，
 * 再拼一遍就是重复。
 */
export function issueLine(issues: readonly Issue[]): string | undefined {
	if (issues.length === 0) return undefined;
	const errors = issues.filter((item) => item.severity === "error");
	const picked = errors.length > 0 ? errors : issues.filter((item) => item.severity === "warning");
	const body = picked.map((item) => item.text).join("；");
	if (body.includes("/prompt-diet")) return body;
	return `${body}。说一句 /prompt-diet，让模型读现场、问你想怎么调，然后写配置。`;
}
