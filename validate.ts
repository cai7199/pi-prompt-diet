/**
 * prompt-diet · validate — 契约校验模块（validate 面）
 *
 * 从 index.ts 拆出的职责单元：配置形状/预算/禁词校验（validateConfig）、预算来源
 * （readLimits，读 config/prompt-contract.json）、共享类型与文本工具。
 * 拆完 index.ts 只留扩展入口、两个钩子与命令注册，并 import 本目录四个子模块。
 *
 * 单目录拷贝约束照旧：本模块（及整个 prompt-diet 目录）顶层没有 `import "../lib"`；
 * 唯一碰 ../lib 的地方是 report.ts 里的惰性动态 import（拿不到就回落 []）。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type MatchRule = { match: string; with: string };
export type RefreshPolicy = "keep" | "update" | "warn";

export type DietConfig = {
	enabled?: boolean;
	reloadOnly?: boolean;
	baselineRefresh?: RefreshPolicy;
	allowBuiltinSections?: boolean;
	toolSnippets?: Record<string, string | null>;
	toolGuidelines?: Record<string, string[] | null>;
	toolDescriptions?: Record<string, string | null>;
	toolParameterDescriptions?: Record<string, string | null>;
	skillDescriptions?: Record<string, string>;
	promptGuidelines?: { set?: string[]; replace?: MatchRule[]; remove?: string[]; append?: string[] };
	promptText?: Record<string, PromptTextRule>;
	sections?: Record<string, string | null>;
	appendSystemPrompt?: string | null;
	audited?: string[];
};

/** 字面锚点裁剪规则：payload 文本里 start 与随后 end 之间（含端点）整段换成 replace。
 *  两个锚点都由用户自己写字面量（非空、≥8 字符由契约把关），所以这里只留形状。
 *  scope 缺省 'any'（在整个 payload 计数，与旧行为一致）；'system' 只有系统提示词那一份
 *  参与计数与替换（判定在 apply.ts 的 inSystemSurface），历史消息里的同文引用被忽略。 */
export type PromptTextRule = {
	start: string;
	end: string;
	replace: string;
	scope?: "any" | "system";
};

/** Verdict 的数字口径是 utf8 字节，与契约（`bytes()`、prompt-contract.json 的字节预算）一致：
 *  同一个字符串在报告与契约两处报同一个数；数组值取 asText（JSON 文本）的字节数。 */
export type Verdict = {
	surface: string;
	key: string;
	before: number;
	after: number;
	beforeText: string | null;
	afterText: string | null;
};

export type Skip = { surface: string; key: string; reason: string };
export type BaselineEntry = { value: string | string[]; at: string };
export type Baseline = Record<string, BaselineEntry>;
export type ContractIssue = { code: string; message: string };

export type Limits = {
	dietBytes: number;
	toolGuidelineItems: number;
	toolGuidelineBytes: number;
	toolDescriptionBytes: number;
	toolParameterBytes: number;
	promptTextBytes: number;
};

export const CONTRACT_DEFAULTS: Limits = {
	dietBytes: 10000,
	toolGuidelineItems: 6,
	toolGuidelineBytes: 2200,
	toolDescriptionBytes: 4000,
	toolParameterBytes: 600,
	promptTextBytes: 20000,
};

/** Sections pi builds itself; overriding one changes framework text, so it needs an explicit opt-in. */
export const BUILTIN_SECTIONS = new Set(["tools", "rules", "docs", "addendum", "project_context", "skills", "cwd"]);

const SECTION_NAME = /^[a-z][a-z0-9_-]*$/;

/** promptText 规则名：与 section 标签同口径的小写标识符（基线键拼作 "promptText:<名>"，须可读且不含冒号）。 */
const PROMPT_TEXT_RULE = /^[a-z][a-z0-9_-]*$/;
const PROMPT_TEXT_MAX_RULES = 12;
const PROMPT_TEXT_ANCHOR_MIN = 8;

const SCHEMA_KEYS = new Set([
	"enabled",
	"reloadOnly",
	"baselineRefresh",
	"allowBuiltinSections",
	"toolGuidelines",
	"toolSnippets",
	"toolDescriptions",
	"toolParameterDescriptions",
	"skillDescriptions",
	"promptGuidelines",
	"promptText",
	"sections",
	"appendSystemPrompt",
	"audited",
]);

// Same patterns the maintenance contract uses: portable text must not point at
// another harness's tools or at a machine-specific drive path.
const BLOCKED =
	/\b(?:TodoWrite|TaskCreate|TaskUpdate|TaskList|TaskGet|WebSearch|WebFetch)\b|\bmaestro\s+(?:run|load|search|delegate|session|spec)\b|~[/\\]\.maestro|\bSkill\s*\(/;
const MACHINE_PATH = /\b[A-Za-z]:[/\\]/;

const bytes = (value: string): number => Buffer.byteLength(value, "utf8");

function bundlePath(...parts: string[]): string | null {
	try {
		return join(dirname(fileURLToPath(import.meta.url)), "..", "..", ...parts);
	} catch {
		return null;
	}
}

const asText = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value ?? null, null, 2));
/** 报告数字的口径：utf8 字节数。数组值取 asText（即报告 before/afterText 的同一段 JSON 文本）的字节数——
 *  「数字说的」与「展示出来的」一致，不做四舍五入（PD-10）。 */
const textBytes = (value: unknown): number => bytes(asText(value));

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Accepts "- text" or "text" and returns the bare rule text, because pi adds the "- " itself. */
export function bareRule(text: string): string {
	return text.replace(/^\s*-\s+/, "").trim();
}

/** Plain string = substring; "/pattern/flags" = regular expression. */
export function matches(needle: string, haystack: string): boolean {
	const re = /^\/(.+)\/([a-z]*)$/.exec(needle);
	if (re) {
		try {
			return new RegExp(re[1], re[2]).test(haystack);
		} catch {
			return false;
		}
	}
	return haystack.includes(needle);
}

function hitCount(needle: string, list: string[]): number {
	return list.filter((item) => matches(needle, item)).length;
}

/** Budgets default to the maintenance contract and follow config/prompt-contract.json when present.
 *  扩展实例按 mtime:size 缓存结果，文件变了才重读（见 factory 里的 refreshLimits，PD-7）。 */
export function readLimits(): Limits {
	const file = bundlePath("config", "prompt-contract.json");
	if (!file || !existsSync(file)) return CONTRACT_DEFAULTS;
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		const limits = raw?.limits ?? {};
		const pick = (name: keyof Limits) =>
			Number.isSafeInteger(limits[name]) && limits[name] > 0 ? limits[name] : CONTRACT_DEFAULTS[name];
		return {
			dietBytes: pick("dietBytes"),
			toolGuidelineItems: pick("toolGuidelineItems"),
			toolGuidelineBytes: pick("toolGuidelineBytes"),
			toolDescriptionBytes: pick("toolDescriptionBytes"),
			toolParameterBytes: pick("toolParameterBytes"),
			promptTextBytes: pick("promptTextBytes"),
		};
	} catch {
		return CONTRACT_DEFAULTS;
	}
}

function textIssues(where: string, text: string, errors: ContractIssue[]): void {
	if (!text.trim()) errors.push({ code: "empty", message: `${where}: empty text` });
	if (BLOCKED.test(text)) errors.push({ code: "foreign-api", message: `${where}: imported workflow/tool invocation` });
	if (MACHINE_PATH.test(text)) errors.push({ code: "machine-path", message: `${where}: machine-specific path` });
}

/**
 * Mirror of the maintenance contract for the governed surfaces, plus the rules
 * that keep pi's own section builder from throwing or losing framework text.
 * Any error rejects the whole config: a half-applied diet is worse than none.
 */
export function validateConfig(
	config: DietConfig | null,
	limits: Limits = CONTRACT_DEFAULTS,
): { ok: boolean; errors: ContractIssue[]; dietBytes: number } {
	const errors: ContractIssue[] = [];
	if (config === null) return { ok: true, errors, dietBytes: 0 };
	if (!isRecord(config)) return { ok: false, errors: [{ code: "shape", message: "config must be an object" }], dietBytes: 0 };

	for (const key of Object.keys(config)) {
		if (!SCHEMA_KEYS.has(key)) errors.push({ code: "field", message: `unsupported field: ${key}` });
	}
	if (config.enabled !== undefined && typeof config.enabled !== "boolean") {
		errors.push({ code: "field", message: "enabled must be boolean" });
	}
	if (config.reloadOnly !== undefined && typeof config.reloadOnly !== "boolean") {
		errors.push({ code: "field", message: "reloadOnly must be boolean" });
	}
	if (config.allowBuiltinSections !== undefined && typeof config.allowBuiltinSections !== "boolean") {
		errors.push({ code: "field", message: "allowBuiltinSections must be boolean" });
	}
	if (config.baselineRefresh !== undefined && !["keep", "update", "warn"].includes(config.baselineRefresh)) {
		errors.push({ code: "field", message: "baselineRefresh must be keep | update | warn" });
	}

	let dietBytes = 0;

	for (const [tool, value] of Object.entries(config.toolSnippets ?? {})) {
		if (value === null) continue;
		if (typeof value !== "string") {
			errors.push({ code: "shape", message: `toolSnippets ${tool}: must be string or null` });
			continue;
		}
		textIssues(`toolSnippets ${tool}`, value, errors);
		const size = bytes(value);
		dietBytes += size;
		if (size > limits.toolGuidelineBytes) {
			errors.push({ code: "budget", message: `toolSnippets ${tool}: ${size} > ${limits.toolGuidelineBytes} bytes` });
		}
	}

	for (const [tool, value] of Object.entries(config.toolGuidelines ?? {})) {
		if (value === null) continue;
		if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
			errors.push({ code: "shape", message: `toolGuidelines ${tool}: must be string[] or null` });
			continue;
		}
		if (value.length > limits.toolGuidelineItems) {
			errors.push({ code: "budget", message: `toolGuidelines ${tool}: ${value.length} > ${limits.toolGuidelineItems} items` });
		}
		for (const item of value) textIssues(`toolGuidelines ${tool}`, item, errors);
		const size = bytes(value.join("\n"));
		dietBytes += size;
		if (size > limits.toolGuidelineBytes) {
			errors.push({ code: "budget", message: `toolGuidelines ${tool}: ${size} > ${limits.toolGuidelineBytes} bytes` });
		}
	}
	if (dietBytes > limits.dietBytes) {
		errors.push({ code: "budget", message: `total ${dietBytes} > ${limits.dietBytes} bytes` });
	}

	for (const [tool, value] of Object.entries(config.toolDescriptions ?? {})) {
		if (value === null) continue;
		if (typeof value !== "string") {
			errors.push({ code: "shape", message: `toolDescriptions ${tool}: must be string or null` });
			continue;
		}
		textIssues(`toolDescriptions ${tool}`, value, errors);
		const size = bytes(value);
		if (size > limits.toolDescriptionBytes) {
			errors.push({ code: "budget", message: `toolDescriptions ${tool}: ${size} > ${limits.toolDescriptionBytes} bytes` });
		}
	}

	for (const [path, value] of Object.entries(config.toolParameterDescriptions ?? {})) {
		if (value === null) continue;
		if (typeof value !== "string") {
			errors.push({ code: "shape", message: `toolParameterDescriptions ${path}: must be string or null` });
			continue;
		}
		if (!/^[A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+$/.test(path)) {
			errors.push({ code: "shape", message: `toolParameterDescriptions ${path}: use "tool.parameter"` });
		}
		textIssues(`toolParameterDescriptions ${path}`, value, errors);
		const size = bytes(value);
		if (size > limits.toolParameterBytes) {
			errors.push({ code: "budget", message: `toolParameterDescriptions ${path}: ${size} > ${limits.toolParameterBytes} bytes` });
		}
	}

	for (const [name, value] of Object.entries(config.skillDescriptions ?? {})) {
		if (typeof value !== "string") {
			errors.push({ code: "shape", message: `skillDescriptions ${name}: must be string` });
			continue;
		}
		textIssues(`skillDescriptions ${name}`, value, errors);
		const size = bytes(value);
		if (size > limits.toolDescriptionBytes) {
			errors.push({ code: "budget", message: `skillDescriptions ${name}: ${size} > ${limits.toolDescriptionBytes} bytes` });
		}
	}

	const rules = config.promptGuidelines;
	if (rules !== undefined && !isRecord(rules)) {
		errors.push({ code: "shape", message: "promptGuidelines must be an object" });
	} else if (rules) {
		for (const text of rules.set ?? []) {
			if (typeof text !== "string") errors.push({ code: "shape", message: "promptGuidelines.set must be string[]" });
		}
		for (const item of rules.replace ?? []) {
			if (!isRecord(item) || typeof item.match !== "string" || typeof item.with !== "string") {
				errors.push({ code: "shape", message: "promptGuidelines.replace entries need match and with" });
			} else if (item.match.trim()) {
				textIssues(`promptGuidelines ${item.match}`, item.with, errors);
			} else {
				// 空（或纯空白）match 不是「什么都没匹配到」，是「匹配所有」：includes("") 恒真、
				// includes(" ") 击中几乎所有规则，一条空串就能把整份全局规则换掉。
				errors.push({ code: "shape", message: "promptGuidelines.replace match must be non-empty" });
			}
		}
		for (const text of [...(rules.remove ?? []), ...(rules.append ?? [])]) {
			if (typeof text === "string") {
				textIssues("promptGuidelines", text, errors);
			} else {
				errors.push({ code: "shape", message: "promptGuidelines remove/append must be string[]" });
			}
		}
	}

	if (config.sections !== undefined && !isRecord(config.sections)) {
		errors.push({ code: "shape", message: "sections must be an object" });
	} else {
		for (const [tag, text] of Object.entries(config.sections ?? {})) {
			if (text !== null && typeof text !== "string") {
				errors.push({ code: "shape", message: `sections ${tag}: must be string or null` });
				continue;
			}
			if (!SECTION_NAME.test(tag)) {
				errors.push({ code: "section", message: `sections ${tag}: must match ${SECTION_NAME.source}` });
			} else if (tag === "preamble") {
				errors.push({ code: "section", message: "sections preamble: pi forbids a custom preamble section" });
			} else if (BUILTIN_SECTIONS.has(tag) && config.allowBuiltinSections !== true) {
				errors.push({
					code: "section",
					message: `sections ${tag}: built-in section, set allowBuiltinSections:true to override`,
				});
			}
		}
	}

	if (config.appendSystemPrompt !== undefined && config.appendSystemPrompt !== null && typeof config.appendSystemPrompt !== "string") {
		errors.push({ code: "shape", message: "appendSystemPrompt must be string or null" });
	}

	if (config.promptText !== undefined && !isRecord(config.promptText)) {
		errors.push({ code: "shape", message: "promptText must be an object" });
	} else {
		const promptTextRules = Object.entries(config.promptText ?? {});
		if (promptTextRules.length > PROMPT_TEXT_MAX_RULES) {
			errors.push({ code: "budget", message: `promptText: ${promptTextRules.length} > ${PROMPT_TEXT_MAX_RULES} rules` });
		}
		let promptTextBytes = 0;
		for (const [name, rule] of promptTextRules) {
			if (!PROMPT_TEXT_RULE.test(name)) {
				errors.push({ code: "shape", message: `promptText ${name}: must match ${PROMPT_TEXT_RULE.source}` });
			}
			if (!isRecord(rule)) {
				errors.push({ code: "shape", message: `promptText ${name}: must be { start, end, replace }` });
				continue;
			}
			const where = `promptText ${name}`;
			for (const field of ["start", "end"] as const) {
				if (typeof rule[field] !== "string" || rule[field].length === 0) {
					errors.push({ code: "shape", message: `${where}.${field}: must be a non-empty string` });
				} else if (rule[field].length < PROMPT_TEXT_ANCHOR_MIN) {
					errors.push({ code: "shape", message: `${where}.${field}: anchor needs ≥${PROMPT_TEXT_ANCHOR_MIN} chars (literal, no wildcards)` });
				}
			}
			if (typeof rule.replace !== "string" || rule.replace.length === 0) {
				errors.push({ code: "shape", message: `${where}.replace: must be a non-empty string` });
			} else {
				const size = bytes(rule.replace);
				promptTextBytes += size;
			}
			// scope 只认 any/system：写别的值时「哪份算系统提示词」没有定义，整包拒而不是半套生效。
			if (rule.scope !== undefined && rule.scope !== "any" && rule.scope !== "system") {
				errors.push({ code: "shape", message: `${where}.scope: must be "any" or "system"` });
			}
		}
		if (promptTextBytes > limits.promptTextBytes) {
			errors.push({ code: "budget", message: `promptText total ${promptTextBytes} > ${limits.promptTextBytes} replace bytes` });
		}
	}

	if (config.audited !== undefined) {
		if (Array.isArray(config.audited)) {
			for (let i = 0; i < config.audited.length; i += 1) {
				const item = config.audited[i];
				if (typeof item !== "string" || item === "") {
					errors.push({ code: "shape", message: `audited[${i}]: must be a non-empty "surface:key" string` });
				}
			}
		} else {
			errors.push({ code: "shape", message: "audited must be string[]" });
		}
	}

	return { ok: errors.length === 0, errors, dietBytes };
}

// 拆模块后 index.ts 只 import 本模块做校验，hitCount 仍归这里（check 命令经 index 取用）；
// asText / bytes / textBytes / isRecord 供 surfaces.ts 与 apply.ts 复用（口径统一在这，别处不自造）。
export { hitCount };

export { asText, bytes, textBytes, isRecord };
