/**
 * prompt-diet · surfaces — 面快照与基线模块（surfaces 面）
 *
 * 从 index.ts 拆出的职责单元：系统提示面与工具声明面的现值快照（surfaceMap /
 * payloadSurface）、基线合并与漂移（mergeEntries / mergeBaseline）、回滚重建配置
 * （baselineConfig）、自改写条目剥除（stripSelfApplied）。
 * 拆完 index.ts 只留扩展入口、两个钩子与命令注册，并 import 本目录四个子模块。
 *
 * 单目录拷贝约束照旧：本模块顶层没有 `import "../lib"`。
 */
import type { Baseline, DietConfig, RefreshPolicy } from "./validate.ts";
import { asText, isRecord } from "./validate.ts";
import { withoutCodemodeTail } from "./tail.ts";

/** Every tracked surface key in one flat map, used for the baseline and for diffing. */
export function surfaceMap(options: any): Baseline {
	const map: Baseline = {};
	for (const [tool, value] of Object.entries(options.toolSnippets ?? {})) {
		if (typeof value === "string") map[`toolSnippets:${tool}`] = { value, at: "" };
	}
	for (const [tool, value] of Object.entries(options.toolGuidelines ?? {})) {
		if (Array.isArray(value)) map[`toolGuidelines:${tool}`] = { value: [...(value as string[])], at: "" };
	}
	if (Array.isArray(options.promptGuidelines)) {
		map["promptGuidelines"] = { value: [...options.promptGuidelines], at: "" };
	}
	for (const [tag, value] of Object.entries(options.sections ?? {})) {
		if (typeof value === "string") map[`sections:${tag}`] = { value, at: "" };
	}
	if (typeof options.appendSystemPrompt === "string") {
		map["appendSystemPrompt"] = { value: options.appendSystemPrompt, at: "" };
	}
	for (const skill of Array.isArray(options.skills) ? options.skills : []) {
		if (isRecord(skill) && typeof skill.name === "string" && typeof skill.description === "string") {
			map[`skillDescriptions:${skill.name}`] = { value: skill.description, at: "" };
		}
	}
	return map;
}

/** Tool declarations live in the provider payload, not in the system prompt options. */
export type ToolSlot = { tool: string; description: string; schema: any; entry: Record<string, unknown> };

const schemaOf = (entry: any): any => entry?.parameters ?? entry?.input_schema ?? entry?.parametersJsonSchema ?? null;

/** Provider-neutral walk over payload.tools (OpenAI, Anthropic, Gemini shapes). */
export function eachTool(payload: any, visit: (slot: ToolSlot) => void): void {
	const tools = payload?.tools;
	if (!Array.isArray(tools)) return;
	for (const entry of tools) {
		if (!isRecord(entry)) continue;
		if (typeof entry.name === "string") {
			visit({ tool: entry.name, description: String(entry.description ?? ""), schema: schemaOf(entry), entry });
		} else if (isRecord(entry.function) && typeof entry.function.name === "string") {
			visit({ tool: entry.function.name, description: String(entry.function.description ?? ""), schema: schemaOf(entry.function), entry: entry.function });
		} else if (Array.isArray(entry.functionDeclarations)) {
			for (const declaration of entry.functionDeclarations) {
				if (!isRecord(declaration) || typeof declaration.name !== "string") continue;
				visit({ tool: declaration.name, description: String(declaration.description ?? ""), schema: schemaOf(declaration), entry: declaration });
			}
		}
	}
}

export function parameterNode(schema: any, path: string): any {
	let node = schema;
	for (const segment of path.split(".")) {
		node = propertiesOf(node)?.[segment];
		if (!isRecord(node)) return null;
	}
	return node;
}

function propertiesOf(schema: unknown): Record<string, unknown> | undefined {
	return isRecord(schema) && isRecord(schema.properties) ? schema.properties : undefined;
}

function eachParameter(schema: unknown, visit: (path: string, node: Record<string, unknown>) => void, prefix = ""): void {
	for (const [name, node] of Object.entries(propertiesOf(schema) ?? {})) {
		if (!isRecord(node)) continue;
		const path = prefix + name;
		visit(path, node);
		eachParameter(node, visit, path + ".");
	}
}

export function payloadSurface(payload: any): Baseline {
	const map: Baseline = {};
	eachTool(payload, ({ tool, description, schema, entry }) => {
		// 基线记的是「上游文案本体」，不记 pi 按本次工具集追加的 codemode 尾注：
		// 尾巴随会话声明变化，记进基线就会让同一个工具每次翻面都记一条漂移。
		if (typeof entry.description === "string") map[`toolDescriptions:${tool}`] = { value: withoutCodemodeTail(description), at: "" };
		eachParameter(schema, (param, node) => {
			if (typeof node.description === "string") {
				map[`toolParameterDescriptions:${tool}.${param}`] = { value: node.description, at: "" };
			}
		});
	});
	return map;
}

export type DriftEvent = { key: string; action: "kept" | "updated"; beforeText: string; afterText: string };

/** pi 按本轮 loadout 现算的工具描述（codemode）：`Nested tools:` 目录、`models` 行、
 *  安装路径都随会话变。它们不是手写的“上游原文”，整段比对会把会话差异记成漂移；
 *  基线只比契约段，完整原文仍存着（`rollback` 用）。 */
const GENERATED_DESCRIPTIONS = new Set(["codemode"]);

export function isGeneratedDescription(key: string): boolean {
	if (!key.startsWith("toolDescriptions:")) return false;
	return GENERATED_DESCRIPTIONS.has(key.slice("toolDescriptions:".length));
}

const CODEMODE_CATALOG = /\n\nNested tools:[\s\S]*$/;
const CODEMODE_MODELS = /\n- `models`: [^\n]*/;
const ABSOLUTE_DOC_PATH = /[A-Za-z]:[\\/][^\n]*?[\\/]docs[\\/]([A-Za-z0-9._-]+\.md)/g;

/** 比较用的稳定形态：生成面去掉目录、models 行与安装路径；其余面就是原文。 */
export function stableOf(key: string, value: unknown): string {
	const text = asText(value);
	if (!isGeneratedDescription(key)) return text;
	return text
		.replace(CODEMODE_CATALOG, "")
		.replace(CODEMODE_MODELS, "")
		.replace(ABSOLUTE_DOC_PATH, "docs/$1");
}

/** 长文本不再各截前 1000 字：差异常在后半段，两份前缀相同，日志里看着像“幽灵漂移”。
 *  给出首个差异点前后各 `WINDOW_PAD` 字；短文本原样返回。 */
const WINDOW_PAD = 160;
export function diffWindow(before: string, after: string): { beforeText: string; afterText: string } {
	if (before === after) return { beforeText: before, afterText: after };
	const limit = Math.min(before.length, after.length);
	let head = 0;
	while (head < limit && before[head] === after[head]) head++;
	let tail = 0;
	while (tail < before.length - head && tail < after.length - head
		&& before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
	const start = Math.max(0, head - WINDOW_PAD);
	const beforeEnd = Math.min(before.length, before.length - tail + WINDOW_PAD);
	const afterEnd = Math.min(after.length, after.length - tail + WINDOW_PAD);
	const mark = start > 0 ? `…(${head} identical chars)…\n` : "";
	const cut = (text: string, end: number) => (end < text.length ? "\n…" : "");
	return {
		beforeText: mark + before.slice(start, beforeEnd) + cut(before, beforeEnd),
		afterText: mark + after.slice(start, afterEnd) + cut(after, afterEnd),
	};
}

export function mergeEntries(
	baseline: Baseline,
	entries: Baseline,
	at: string,
	policy: RefreshPolicy = "keep",
): { baseline: Baseline; added: string[]; drift: string[]; events: DriftEvent[]; pruned: string[] } {
	const next: Baseline = { ...baseline };
	const added: string[] = [];
	const drift: string[] = [];
	const events: DriftEvent[] = [];
	for (const [key, entry] of Object.entries(entries)) {
		const previous = next[key];
		if (!previous) {
			next[key] = { value: entry.value, at };
			added.push(key);
			continue;
		}
		if (stableOf(key, previous.value) === stableOf(key, entry.value)) {
			// 契约段没变，只是生成面换了个会话变体（models / 目录 / 安装路径）：
			// 静默把完整原文更新到最新，rollback 才不会退回另一套会话的文字。
			if (JSON.stringify(previous.value) !== JSON.stringify(entry.value)) next[key] = { value: entry.value, at };
			continue;
		}
		drift.push(key);
		events.push({
			key,
			action: policy === "update" ? "updated" : "kept",
			...diffWindow(asText(previous.value), asText(entry.value)),
		});
		if (policy === "update") next[key] = { value: entry.value, at };
	}
	// 上游能整个删掉一个参数（0.1.83 的 decompress.inline、0.1.216 的 compress.summaryMaxChars）。
	// 只合并不清理，这些键就永远留在基线里，随后被 fixture 导出当成「上游原文」，逼着 diet 为
	// 模型根本传不了的参数写覆盖。只裁「工具仍在、该参数已不在 schema」的键：工具整体消失
	// （没注册 / 清单没拉到）时一律保留，别让一次抓取失败抹掉历史。
	const toolsWithParams = new Set<string>();
	for (const key of Object.keys(entries)) {
		const prefix = "toolParameterDescriptions:";
		if (!key.startsWith(prefix)) continue;
		const tool = key.slice(prefix.length).split(".")[0];
		if (tool) toolsWithParams.add(tool);
	}
	const pruned: string[] = [];
	const paramsPrefix = "toolParameterDescriptions:";
	for (const key of Object.keys(next)) {
		if (!key.startsWith(paramsPrefix) || entries[key]) continue;
		const tool = key.slice(paramsPrefix.length).split(".")[0];
		if (!tool || !toolsWithParams.has(tool)) continue;
		delete next[key];
		pruned.push(key);
	}
	return { baseline: next, added, drift, events, pruned };
}

export function mergeBaseline(
	baseline: Baseline,
	options: any,
	at: string,
	policy: RefreshPolicy = "keep",
): { baseline: Baseline; added: string[]; drift: string[]; events: DriftEvent[] } {
	return mergeEntries(baseline, surfaceMap(options), at, policy);
}

/** 把基线键拆成它指向的 surface 与名字。无冒号的键（如 "promptGuidelines"、"appendSystemPrompt"）
 *  整个键就是 surface、name 为空；修复前 slice(0,-1) 会截掉这类键的尾字符（PD-8）。 */
export function splitKey(key: string): { surface: string; name: string } {
	const cut = key.indexOf(":");
	return cut < 0 ? { surface: key, name: "" } : { surface: key.slice(0, cut), name: key.slice(cut + 1) };
}

/** Baseline turned back into a diet config, i.e. "restore what the extensions shipped". */
export function baselineConfig(baseline: Baseline): DietConfig {
	const config: DietConfig = { toolSnippets: {}, toolGuidelines: {}, sections: {}, toolDescriptions: {}, toolParameterDescriptions: {}, skillDescriptions: {} };
	for (const [key, entry] of Object.entries(baseline)) {
		const { surface, name } = splitKey(key);
		if (surface === "toolSnippets" && typeof entry.value === "string") config.toolSnippets![name] = entry.value;
		else if (surface === "toolGuidelines" && Array.isArray(entry.value)) config.toolGuidelines![name] = [...entry.value];
		else if (surface === "sections" && typeof entry.value === "string") config.sections![name] = entry.value;
		else if (surface === "toolDescriptions" && typeof entry.value === "string") config.toolDescriptions![name] = entry.value;
		else if (surface === "toolParameterDescriptions" && typeof entry.value === "string") config.toolParameterDescriptions![name] = entry.value;
		else if (surface === "skillDescriptions" && typeof entry.value === "string") config.skillDescriptions![name] = entry.value;
		else if (surface === "promptGuidelines" && Array.isArray(entry.value)) config.promptGuidelines = { set: [...entry.value] };
		else if (surface === "appendSystemPrompt" && typeof entry.value === "string") config.appendSystemPrompt = entry.value;
	}
	return config;
}

/** Undo the previous edits to the same options object when they are still present. */
export function restoreOptions(options: any, before: Baseline, after: Baseline): void {
	const current = surfaceMap(options);
	for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
		const original = before[key]?.value;
		const written = after[key]?.value;
		if (JSON.stringify(original) === JSON.stringify(written)
			|| JSON.stringify(current[key]?.value) !== JSON.stringify(written)) continue;
		const { surface, name } = splitKey(key);
		if (surface === "skillDescriptions") {
			const skill = options.skills?.find((entry: any) => entry?.name === name);
			if (skill && typeof original === "string") skill.description = original;
		} else if (name === "") {
			if (original === undefined) delete options[surface];
			else if (Array.isArray(original)) options[surface].splice(0, options[surface].length, ...original);
			else options[surface] = original;
		} else if (options[surface]) {
			if (original === undefined) delete options[surface][name];
			else options[surface][name] = Array.isArray(original) ? [...original] : original;
		}
	}
}

/** Ignore entries we wrote ourselves: a provider retry reuses the already-rewritten payload.
 *  只有三个配置面参与剥除；无冒号键（name 为空）一律原样保留（PD-8：不得截尾字符）。
 *
 *  生产路径已不再调用：`before_provider_request` 改成先用 WeakMap 把上次的 after 还原回 before，
 *  再取 `payloadSurface`，看到的本来就是上游原文（同样挡住重试记两次漂移，而且不依赖「我写的就是配置里那条」）。
 *  函数与导出面保留：两条测试（`tests/prompt-diet.test.mjs`、`local/test/prompt-diet-diet.test.ts`）钉着它的语义。 */
export function stripSelfApplied(entries: Baseline, config: DietConfig | null): Baseline {
	if (!config) return entries;
	const out: Baseline = {};
	const bySurface: { [surface: string]: Record<string, string | null> | undefined } = {
		toolDescriptions: config.toolDescriptions,
		toolParameterDescriptions: config.toolParameterDescriptions,
		skillDescriptions: config.skillDescriptions,
	};
	for (const [key, entry] of Object.entries(entries)) {
		const { surface, name } = splitKey(key);
		if (name === "") {
			out[key] = entry;
			continue;
		}
		const configured = bySurface[surface]?.[name];
		if (typeof configured === "string" && configured === entry.value) continue;
		out[key] = entry;
	}
	return out;
}
