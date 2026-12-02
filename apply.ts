/**
 * prompt-diet · apply — 面改写模块（apply 面）
 *
 * 从 index.ts 拆出的职责单元：系统提示面就地改写（applyDiet）与工具声明面改写
 * （applyToolEdits，含 codemode 尾行接回）、dump 快照（capture）。
 * 拆完 index.ts 只留扩展入口、两个钩子与命令注册，并 import 本目录四个子模块。
 *
 * 单目录拷贝约束照旧：本模块顶层没有 `import "../lib"`。
 */
import type { DietConfig, PromptTextRule, Skip, Verdict } from "./validate.ts";
import { asText, bareRule, bytes, isRecord, matches, textBytes } from "./validate.ts";
import type { ToolSlot } from "./surfaces.ts";
import { eachTool, parameterNode, payloadSurface } from "./surfaces.ts";
import { codemodeTail } from "./tail.ts";

type ObserveWrite = (owner: Record<string, unknown>, after: string | undefined) => void;

/** 跨面共用的「这次别动」清单：键名与基线同形（`surface:key`）。来源见 `stale.ts`。 */
export type ApplyOptions = { skip?: ReadonlySet<string> };
const SUSPENDED = "override suspended (upstream changed)";

function suspended(opts: ApplyOptions | undefined, surface: string, key: string): boolean {
	return opts?.skip?.has(`${surface}:${key}`) === true;
}

/** promptText 面的单条结果：status 三态——applied（恰好 1 次命中并已改写）/ missing（0 次，文本未动）/
 *  ambiguous（≥2 次，只报告不动文本）；saved 只在 applied 时计（片段字节 − replace 字节，可为负），
 *  其余两态为 0；chars = replace 的 utf8 字节数（三态都报，便于看规则成本）。口径与契约同尺。
 *  path = applied 时命中处的点分路径（如 "system"、"messages.0.content"）；hits = ambiguous 时
 *  各宿主路径与命中数（最多 5 条、按 count 降序）——锚点落在哪是诊断的唯一可见证据。 */
export type PromptTextRow = {
	id: string;
	status: "applied" | "missing" | "ambiguous";
	matched: number;
	saved: number;
	chars: number;
	path?: string;
	hits?: { path: string; count: number }[];
};

/** promptText 面的一次改写记录，供「重试先还原再重放」（WeakMap）用：
 *  owner 持有原文本值的宿主对象（payload 里的某个字符串字段）。 */
export type PromptTextEdit = { owner: Record<string, unknown>; field: string; before: string; after: string };

export type PayloadStringEntry = {
	/** 持有该字符串值的宿主对象：改写必须落在 owner[field] 上，不能改错宿主。 */
	owner: Record<string, unknown>;
	/** 字段名；数组元素的宿主是那个数组本身、field 是十进制下标。 */
	field: string;
	value: string;
	/** 从 payload 根到该字符串的键名/数组下标序列，join(".") 即点分路径（如 ["messages","0","content"]）。 */
	path: string[];
	/** 最近的外层对象（往上到 payload 根为止）的 role 字符串；没有就是 undefined。 */
	role?: string;
};

/** 系统面路径段（任一出现即系统面）：覆盖 Anthropic params.system、Google systemInstruction、
 *  Bedrock commandInput.system（system_prompt）、agent 系 instructions。 */
const SYSTEM_PATH_SEGMENTS = new Set(["system", "systemInstruction", "systemPrompt", "system_prompt", "instructions"]);
/** 工具声明路径段（优先于命中）：工具描述/参数里的同文锚点永远是工具声明，不是系统提示词。 */
const SYSTEM_EXCLUDED_SEGMENTS = new Set(["tools", "functions", "function_declarations", "toolConfig"]);

/** scope:'system' 的判定：命中条件 = 路径含 SYSTEM_PATH_SEGMENTS 任一段，或最近的外层对象
 *  role 为 'system'/'developer'（Responses input[0] 与 pi-messages context[0]）；排除条件优先生效，
 *  路径含 SYSTEM_EXCLUDED_SEGMENTS 任一段一律不算系统面。 */
export function inSystemSurface(path: string[], role?: string): boolean {
	if (path.some((segment) => SYSTEM_EXCLUDED_SEGMENTS.has(segment))) return false;
	if (path.some((segment) => SYSTEM_PATH_SEGMENTS.has(segment))) return true;
	return role === "system" || role === "developer";
}

/** 协议无关地遍历 payload：Anthropic system[]、OpenAI messages[]、Responses input[]、
 *  Google systemInstruction、Bedrock commandInput.system、pi-messages context……任何位置。
 *  规则是字面锚点，命中在哪个协议字段里都一样裁，所以这里不认协议，把每个字符串值的
 *  真正宿主（owner = 持有该值的对象，field = 字段名；数组元素 owner 是那个数组本身、
 *  field 是十进制下标）与路径/role 交给 visit，由调用方决定改不改——改的是 owner[field]。 */
export function eachPayloadEntry(payload: any, visit: (entry: PayloadStringEntry) => void): void {
	const walk = (owner: Record<string, unknown>, field: string, node: unknown, path: string[], ownerRole: string | undefined): void => {
		if (typeof node === "string") {
			visit({ owner, field, value: node, path, role: ownerRole });
			return;
		}
		if (Array.isArray(node)) {
			// 数组没有 role：最近的外层对象 role 原样透传给每个元素
			const items = node as unknown as Record<string, unknown>;
			for (let i = 0; i < node.length; i += 1) walk(items, String(i), node[i], [...path, String(i)], ownerRole);
			return;
		}
		if (isRecord(node)) {
			// 对象自身的 role（"system"/"user"/"developer"…）比继承的更近
			const nodeRole = typeof node.role === "string" ? node.role : ownerRole;
			for (const [subField, value] of Object.entries(node)) walk(node, subField, value, [...path, subField], nodeRole);
		}
	};
	walk(payload as unknown as Record<string, unknown>, "", payload, [], undefined);
}

/** eachPayloadEntry 的旧签名：不带路径/role。导出面照旧（测试与外部消费方不动），内部复用每个条目。 */
export function eachPayloadString(payload: any, visit: (owner: Record<string, unknown>, field: string, value: string) => void): void {
	eachPayloadEntry(payload, (entry) => visit(entry.owner, entry.field, entry.value));
}

/**
 * 按字面锚点裁 payload 文本（promptText 面）：每条规则在**整个 payload** 里定位 start 与随后
 * 的 end（区间含端点）并整段替换为 replace；契约保证锚点 ≥8 字符字面量，所以「恰好 1 次命中」
 * 是计数规则——一次命中 = 一处「start 且其后有 end」的区间（start 出现但后面没有 end 不算命中）：
 * 0 次 → missing（文本未动、只上报，命中片段记空串入基线），≥2 次 → ambiguous
 * （文本未动、只报告、不动基线）。改写就地作用在持有该字符串的对象上（payload 的字段/嵌套对象）。
 *
 * scope:'system'（缺省 'any'，行为与旧版全量计数一致）：只有系统提示词那一份参与命中计数与替换——
 * 判定写死在 inSystemSurface（路径段 system/systemInstruction/systemPrompt/system_prompt/instructions，
 * 或最近外层对象 role 为 system/developer；工具声明路径 tools/functions/function_declarations/toolConfig
 * 优先排除）——聊天历史里引用的同文锚点不再抬高命中数。行上的 path（applied）与 hits（ambiguous，
 * 最多 5 条按 count 降序）是锚点落在系统面哪里的唯一可见证据。
 *
 * 幂等：不自行去重——重试时调用方（index.ts 的 before_provider_request 钩子，同 payloadEdits 那套
 * WeakMap 写法）先把上次 after 还原回 before 再调本函数，本函数看到的永远是改写前的原文。
 * entries 是 track 的基线条目：键 `promptText:<规则名>`，值 = 命中片段（start..end 原文）；
 * missing 时值为空串（措辞变化自动变成 drift + notify）；ambiguous 不入 entries。
 */
export function applyPromptText(
	payload: any,
	rules: Record<string, PromptTextRule> | undefined,
	recordEdit?: (edit: PromptTextEdit) => void,
): { rows: PromptTextRow[]; edits: PromptTextEdit[]; entries: Record<string, { value: string; at: string }> } {
	const rows: PromptTextRow[] = [];
	const edits: PromptTextEdit[] = [];
	const entries: Record<string, { value: string; at: string }> = {};
	for (const [id, rule] of Object.entries(rules ?? {})) {
		if (!isRecord(rule)) continue;
		const start: unknown = rule.start;
		const end: unknown = rule.end;
		const replace: unknown = rule.replace;
		if (typeof start !== "string" || typeof end !== "string" || typeof replace !== "string") continue;
		const systemOnly = rule.scope === "system";
		let totalHits = 0;
		let hitOwner: Record<string, unknown> | null = null;
		let hitField = "";
		let hitFrom = 0;
		let hitTo = 0;
		let hitPath = "";
		const sites: Array<{ path: string; count: number }> = [];
		eachPayloadEntry(payload, (entry) => {
			// scope:'system'：历史消息/工具声明里的同文引用一律不参与计数
			if (systemOnly && !inSystemSurface(entry.path, entry.role)) return;
			const value = entry.value;
			let from = value.indexOf(start);
			let count = 0;
			while (from >= 0) {
				const to = value.indexOf(end, from + start.length);
				if (to < 0) break;
				count += 1;
				totalHits += 1;
				if (totalHits === 1) {
					hitOwner = entry.owner;
					hitField = entry.field;
					hitFrom = from;
					hitTo = to;
					hitPath = entry.path.join(".");
				}
				from = value.indexOf(start, from + 1);
			}
			if (count > 0) sites.push({ path: entry.path.join("."), count });
		});
		let status: PromptTextRow["status"];
		if (totalHits === 0) status = "missing";
		else if (totalHits === 1) status = "applied";
		else status = "ambiguous";
		const row: PromptTextRow = { id, status, matched: totalHits, saved: 0, chars: bytes(replace) };
		if (status === "applied") row.path = hitPath;
		else if (status === "ambiguous") row.hits = sites.sort((a, b) => b.count - a.count).slice(0, 5);
		rows.push(row);
		if (status === "missing") {
			// 缺失：不动文本、报警（missing 行本身即警），基线值写空串。
			entries[`promptText:${id}`] = { value: "", at: "" };
			continue;
		}
		if (status === "ambiguous") {
			// 歧义：不动文本、只报告（rows 的 hits 给出各宿主路径与命中数），基线不动。
			continue;
		}
		const owner = hitOwner!;
		const current = String(owner[hitField]);
		const fragment = current.slice(hitFrom, hitTo + end.length);
		entries[`promptText:${id}`] = { value: fragment, at: "" };
		const next = current.slice(0, hitFrom) + replace + current.slice(hitTo + end.length);
		owner[hitField] = next;
		const edit: PromptTextEdit = { owner, field: hitField, before: current, after: next };
		edits.push(edit);
		recordEdit?.(edit);
		row.saved = bytes(fragment) - bytes(replace);
	}
	return { rows, edits, entries };
}

/** Rewrite tool descriptions and parameter descriptions in the outgoing request payload. */
export function applyToolEdits(payload: any, config: DietConfig | null, observe?: ObserveWrite, opts?: ApplyOptions): { replaced: Verdict[]; skipped: Skip[] } {
	const replaced: Verdict[] = [];
	const skipped: Skip[] = [];
	const descriptions = config?.toolDescriptions ?? {};
	const parameters = config?.toolParameterDescriptions ?? {};
	if (Object.keys(descriptions).length === 0 && Object.keys(parameters).length === 0) return { replaced, skipped };

	const byTool = new Map<string, ToolSlot>();
	eachTool(payload, (slot) => byTool.set(slot.tool, slot));
	if (byTool.size === 0) {
		for (const tool of Object.keys(descriptions)) skipped.push({ surface: "toolDescriptions", key: tool, reason: "no tools in payload" });
		for (const path of Object.keys(parameters)) skipped.push({ surface: "toolParameterDescriptions", key: path, reason: "no tools in payload" });
		return { replaced, skipped };
	}

	for (const [tool, value] of Object.entries(descriptions)) {
		if (suspended(opts, "toolDescriptions", tool)) {
			skipped.push({ surface: "toolDescriptions", key: tool, reason: SUSPENDED });
			continue;
		}
		const slot = byTool.get(tool);
		if (!slot) {
			skipped.push({ surface: "toolDescriptions", key: tool, reason: "tool not declared" });
			continue;
		}
		const { entry } = slot;
		const tail = codemodeTail(slot.description);
		if (tail === null && value !== slot.description) {
			skipped.push({ surface: "toolDescriptions", key: tool, reason: UNKNOWN_CODEMODE_TAIL });
			continue;
		}
		if (value === null) {
			// 只清描述本体，尾巴留着：丢掉「能从 codemode 脚本调用」那段，模型就不知道这些工具还活着。
			const tailOnly = (tail ?? "").replace(/^\n+/, "");
			replaced.push({ surface: "toolDescriptions", key: tool, before: bytes(slot.description), after: bytes(tailOnly), beforeText: slot.description, afterText: tailOnly });
			observe?.(entry, tailOnly);
			entry.description = tailOnly;
			continue;
		}
		// 替换文本自己就带了 codemode 尾巴时不能再拼一条：两条互相矛盾的调用声明比没有更糟。
		const next = value + (codemodeTail(value) === "" ? (tail ?? "") : "");
		replaced.push({ surface: "toolDescriptions", key: tool, before: bytes(slot.description), after: bytes(next), beforeText: slot.description, afterText: next });
		observe?.(entry, next);
		entry.description = next;
	}

	for (const [path, value] of Object.entries(parameters)) {
		if (suspended(opts, "toolParameterDescriptions", path)) {
			skipped.push({ surface: "toolParameterDescriptions", key: path, reason: SUSPENDED });
			continue;
		}
		const cut = path.indexOf(".");
		const tool = path.slice(0, cut);
		const paramPath = path.slice(cut + 1);
		const slot = byTool.get(tool);
		if (!slot) {
			skipped.push({ surface: "toolParameterDescriptions", key: path, reason: "tool not declared" });
			continue;
		}
		const node = parameterNode(slot.schema, paramPath);
		if (!isRecord(node)) {
			skipped.push({ surface: "toolParameterDescriptions", key: path, reason: "parameter not in schema" });
			continue;
		}
		const current = typeof node.description === "string" ? node.description : "";
		if (value === null) {
			replaced.push({ surface: "toolParameterDescriptions", key: path, before: bytes(current), after: 0, beforeText: current, afterText: null });
			observe?.(node, undefined);
			delete node.description;
			continue;
		}
		replaced.push({ surface: "toolParameterDescriptions", key: path, before: bytes(current), after: bytes(value), beforeText: current, afterText: value });
		observe?.(node, value);
		node.description = value;
	}

	return { replaced, skipped };
}

export const UNKNOWN_CODEMODE_TAIL = "unrecognized Codemode call hint; kept the upstream description";

/** 只看尾注的实现在 `tail.ts`：基线侧也要切同一段，两处必须认同一段文字。 */

type Snapshot = {
	at: string;
	selectedTools: string[];
	hiddenTools: string[];
	toolSnippets: Record<string, string>;
	toolGuidelines: Record<string, string[]>;
	toolDescriptions: Record<string, string>;
	promptGuidelines: string[];
	sections: Record<string, string>;
	appendSystemPrompt: string;
	customPrompt: boolean;
	forceSystemPrompt: boolean;
};

/**
 * Rewrite the live prompt options in place. Pure apart from mutating `options`;
 * exported so the test harness can drive it without a running Pi.
 */
export function applyDiet(options: any, config: DietConfig | null, opts?: ApplyOptions): { replaced: Verdict[]; skipped: Skip[] } {
	const replaced: Verdict[] = [];
	const skipped: Skip[] = [];
	const diet: DietConfig = { ...(config ?? {}) };

	// 整段覆盖压过逐行改写：`sections` 里点名的那一段已经整段换成新文本，同一段下的逐行规则
	// 再跑一遍只会跟它抢同一批字段，或者报一堆假的「这次运行里没有这个工具」。这里让路，
	// 并把让路的键记进报告——用户该看见是谁赢的，而不是莫名少了几条规则。
	const overridden = new Set<string>(isRecord(diet.sections) ? Object.keys(diet.sections) : []);
	const yields = (surface: string, keys: string[], section: string): void => {
		if (!overridden.has(section)) return;
		for (const key of keys) skipped.push({ surface, key, reason: `section override wins (${section})` });
	};
	yields("toolSnippets", Object.keys(diet.toolSnippets ?? {}), "tools");
	if (overridden.has("tools")) delete diet.toolSnippets;
	yields("toolGuidelines", Object.keys(diet.toolGuidelines ?? {}), "rules");
	yields(
		"promptGuidelines",
		[
			...(diet.promptGuidelines?.set ?? []),
			...(diet.promptGuidelines?.replace ?? []).map((rule) => rule.match),
			...(diet.promptGuidelines?.remove ?? []),
			...(diet.promptGuidelines?.append ?? []),
		],
		"rules",
	);
	if (overridden.has("rules")) {
		delete diet.toolGuidelines;
		delete diet.promptGuidelines;
	}
	yields("skillDescriptions", Object.keys(diet.skillDescriptions ?? {}), "skills");
	if (overridden.has("skills")) delete diet.skillDescriptions;
	yields("appendSystemPrompt", ["*"], "addendum");
	if (overridden.has("addendum")) delete diet.appendSystemPrompt;

	const snippets = options.toolSnippets;
	if (isRecord(diet.toolSnippets)) {
		if (isRecord(snippets)) {
			for (const [tool, value] of Object.entries(diet.toolSnippets)) {
				if (suspended(opts, "toolSnippets", tool)) {
					skipped.push({ surface: "toolSnippets", key: tool, reason: SUSPENDED });
					continue;
				}
				const current = snippets[tool];
				if (typeof current !== "string") {
					skipped.push({ surface: "toolSnippets", key: tool, reason: "tool not in this run" });
				} else if (value === null) {
					delete snippets[tool];
					replaced.push({ surface: "toolSnippets", key: tool, before: bytes(current), after: 0, beforeText: current, afterText: null });
				} else {
					snippets[tool] = value;
					replaced.push({ surface: "toolSnippets", key: tool, before: bytes(current), after: bytes(value), beforeText: current, afterText: value });
				}
			}
		}
	}

	const guidelines = options.toolGuidelines;
	if (isRecord(diet.toolGuidelines)) {
		if (isRecord(guidelines)) {
			for (const [tool, value] of Object.entries(diet.toolGuidelines)) {
				if (suspended(opts, "toolGuidelines", tool)) {
					skipped.push({ surface: "toolGuidelines", key: tool, reason: SUSPENDED });
					continue;
				}
				const current = guidelines[tool];
				if (!Array.isArray(current)) {
					skipped.push({ surface: "toolGuidelines", key: tool, reason: "tool not in this run" });
				} else if (value === null) {
					delete guidelines[tool];
					replaced.push({
						surface: "toolGuidelines",
						key: tool,
						before: textBytes(current),
						after: 0,
						beforeText: asText(current),
						afterText: null,
					});
				} else {
					guidelines[tool] = [...value];
					replaced.push({
						surface: "toolGuidelines",
						key: tool,
						before: textBytes(current),
						after: textBytes(value),
						beforeText: asText(current),
						afterText: asText(value),
					});
				}
			}
		}
	}

	const rules: string[] | undefined = Array.isArray(options.promptGuidelines) ? options.promptGuidelines : undefined;
	const dietRules = diet.promptGuidelines;
	if (isRecord(dietRules)) {
		if (rules) {
			const beforeText = asText(rules);
			const before = textBytes(rules);
			if (Array.isArray(dietRules.set)) {
				// Verbatim: this path restores captured text, so it must not normalise bullets.
				rules.splice(0, rules.length, ...dietRules.set.map((item) => String(item)));
			}
			for (const item of dietRules.replace ?? []) {
				const index = rules.findIndex((rule) => matches(item.match, String(rule)));
				if (index < 0) skipped.push({ surface: "promptGuidelines", key: item.match, reason: "no match" });
				else rules[index] = bareRule(String(item.with));
			}
			for (const needle of dietRules.remove ?? []) {
				const kept = rules.filter((rule) => !matches(needle, String(rule)));
				if (kept.length === rules.length) skipped.push({ surface: "promptGuidelines", key: needle, reason: "no match" });
				else rules.splice(0, rules.length, ...kept);
			}
			for (const text of dietRules.append ?? []) {
				const rule = bareRule(String(text));
				if (rule && !rules.includes(rule)) rules.push(rule);
			}
			if (textBytes(rules) !== before) {
				replaced.push({
					surface: "promptGuidelines",
					key: "*",
					before,
					after: textBytes(rules),
					beforeText,
					afterText: asText(rules),
				});
			}
		}
	}

	const sections = options.sections;
	if (isRecord(diet.sections)) {
		if (isRecord(sections)) {
			for (const [tag, value] of Object.entries(diet.sections)) {
				if (suspended(opts, "sections", tag)) {
					skipped.push({ surface: "sections", key: tag, reason: SUSPENDED });
					continue;
				}
				const current = sections[tag];
				if (typeof current !== "string") {
					skipped.push({ surface: "sections", key: tag, reason: "section not in this run" });
				} else if (value === null) {
					delete sections[tag];
					replaced.push({ surface: "sections", key: tag, before: bytes(current), after: 0, beforeText: current, afterText: null });
				} else {
					sections[tag] = value;
					replaced.push({ surface: "sections", key: tag, before: bytes(current), after: bytes(value), beforeText: current, afterText: value });
				}
			}
		}
	}

	// skills 是 options 的顶层数组（不是 sections 里的一段）：渲染期由 skill.description 拼出
	// <available_skills>，所以这里就地改字段，不改结构、不需要 allowBuiltinSections。
	const skills = options.skills;
	if (isRecord(diet.skillDescriptions)) {
		// 本次没有 skills（纯 codemode 工具路径）属正常，不记 skip 以免污染 verdict。
		if (Array.isArray(skills)) {
			for (const [name, value] of Object.entries(diet.skillDescriptions)) {
				if (suspended(opts, "skillDescriptions", name)) {
					skipped.push({ surface: "skillDescriptions", key: name, reason: SUSPENDED });
					continue;
				}
				const skill = skills.find((entry: any) => isRecord(entry) && entry.name === name);
				const current = isRecord(skill) && typeof skill.description === "string" ? skill.description : null;
				if (current === null) {
					skipped.push({ surface: "skillDescriptions", key: name, reason: "skill not in this run" });
				} else if (current === value) {
					skipped.push({ surface: "skillDescriptions", key: name, reason: "no change" });
				} else {
					skill.description = value;
					replaced.push({
						surface: "skillDescriptions",
						key: name,
						before: bytes(current),
						after: bytes(value),
						beforeText: current,
						afterText: value,
					});
				}
			}
		}
	}

	if (diet.appendSystemPrompt !== undefined) {
		if (suspended(opts, "appendSystemPrompt", "*")) {
			skipped.push({ surface: "appendSystemPrompt", key: "*", reason: SUSPENDED });
		} else {
			const current = String(options.appendSystemPrompt ?? "");
			const next = diet.appendSystemPrompt === null ? "" : String(diet.appendSystemPrompt);
			if (current.length > 0 || next.length > 0) {
				options.appendSystemPrompt = next;
				replaced.push({
					surface: "appendSystemPrompt",
					key: "*",
					before: bytes(current),
					after: bytes(next),
					beforeText: current,
					afterText: next,
				});
			} else {
				skipped.push({ surface: "appendSystemPrompt", key: "*", reason: "empty on both sides" });
			}
		}
	}

	return { replaced, skipped };
}

export function capture(options: any, payload: any): Snapshot {
	const descriptions: Record<string, string> = {};
	if (payload) for (const [key, entry] of Object.entries(payloadSurface(payload))) {
		if (key.startsWith("toolDescriptions:")) descriptions[key.slice("toolDescriptions:".length)] = String(entry.value);
	}
	return {
		at: new Date().toISOString(),
		selectedTools: [...(options.selectedTools ?? [])],
		hiddenTools: [...(options.hiddenTools ?? [])],
		toolSnippets: { ...(options.toolSnippets ?? {}) },
		toolGuidelines: Object.fromEntries(
			Object.entries(options.toolGuidelines ?? {}).map(([name, list]) => [name, [...(list as string[])]]),
		),
		toolDescriptions: descriptions,
		promptGuidelines: [...(options.promptGuidelines ?? [])],
		sections: { ...(options.sections ?? {}) },
		appendSystemPrompt: String(options.appendSystemPrompt ?? ""),
		customPrompt: Boolean(options.customPrompt),
		forceSystemPrompt: Boolean(options.forceSystemPrompt),
	};
}

export type { Snapshot };
