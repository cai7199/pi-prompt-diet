/**
 * stale.ts — 上游改了文案，就先把手按住
 *
 * prompt-diet 的改写是「拿我们写的短文本，顶掉上游那段长文本」。这个动作在两种情况下安全：
 *   1. 上游那段文字**没变**——我们顶掉的正是当初读过的意思；
 *   2. 我们自己重写过（配置里的值换了）——新文本是按新语义写的。
 *
 * 上游改了文案却继续用旧改写，是这里最贵的错误：工具可能加了能力、改了返回形状、换了错误码，
 * 而模型看到的还是我们那行三十个字的旧描述，照着它调用。所以规则是：
 *   **漂移即暂停**——这一键退回上游原文（宁可胖，不要错），记进 `<agentDir>/prompt-diet-stale.json`，
 *   由体检报出来，等有人看过新文案、决定怎么改之后再恢复。
 *
 * 「自动恢复」指另一头：下一次 `track` 发现这个键的上游文案又回到了我们当初改写它的那一版
 * （工具回滚、或我们自己把配置写到跟上），就自动解除暂停、接着省。不需要任何人工开关。
 *
 * 本模块是纯逻辑 + 一次 JSON 读写，不 import pi。
 */
import { readFileSync } from "node:fs";

export type StaleEntry = {
	/** 我们当初改写时，上游那段文字长什么样（`tunedAgainst`）。 */
	tunedAgainst: unknown;
	/** 漂移发生时上游的新文案（`seen`）——只留前 2000 字，够人判断，不至于把账本撑爆。 */
	seen: unknown;
	/** 我们配置里对这一键写了什么；配置值一变就说明人重新调过，暂停随之解除。 */
	configValue: unknown;
	/** 第一次暂停的时间。 */
	at: string;
};

export type StaleLedger = Record<string, StaleEntry>;

const CAP = 2000;

function clamp(value: unknown): unknown {
	if (typeof value === "string") return value.length > CAP ? `${value.slice(0, CAP)}…` : value;
	if (Array.isArray(value)) return value.map(clamp);
	return value;
}

export function readStale(path: string): StaleLedger {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: StaleLedger = {};
		for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
			if (value === null || typeof value !== "object") continue;
			const entry = value as Partial<StaleEntry>;
			out[key] = {
				tunedAgainst: entry.tunedAgainst,
				seen: entry.seen,
				configValue: entry.configValue,
				at: typeof entry.at === "string" ? entry.at : "",
			};
		}
		return out;
	} catch {
		return {};
	}
}

/** 配置里这一键现在写的是什么；没有就是 `undefined`（删掉一条规则也算「人动过」）。 */
export function dietValueFor(config: Record<string, any> | null, key: string): unknown {	if (config === null) return undefined;
	const colon = key.indexOf(":");
	if (colon < 0) return undefined;
	const surface = key.slice(0, colon);
	const rest = key.slice(colon + 1);
	const bucket = (name: string): any => (config[name] !== null && typeof config[name] === "object" ? config[name][rest] : undefined);
	switch (surface) {
		case "toolSnippets":
			return bucket("toolSnippets");
		case "toolGuidelines":
			return bucket("toolGuidelines");
		case "toolDescriptions":
			return bucket("toolDescriptions");
		case "toolParameterDescriptions":
			return bucket("toolParameterDescriptions");
		case "sections":
			return bucket("sections");
		case "skillDescriptions":
			return bucket("skillDescriptions");
		case "appendSystemPrompt":
			return config.appendSystemPrompt;
		default:
			return undefined;
	}
}

export type RefreshResult = {
	/** 仍然暂停的键（本次不应用改写）。 */
	skip: Set<string>;
	/** 本次新暂停的键。 */
	suspended: string[];
	/** 本次自动恢复的键。 */
	resumed: string[];
	/** 因为配置被改过而解除暂停的键。 */
	retuned: string[];
};

/**
 * 这一键是不是我们真在改写的（配置里有值）。
 *
 * 基线拍照是**全量**的（为了 `rollback` 与 `diff`），所以漂移会把我们根本没碰过的键也带进来：
 * 没配、没改写，就没什么可暂停的——拿它去暂停只会给新用户加一条看不懂的告警。
 * （`codemode` 那类按 loadout 现算的生成面现在由 `surfaces.ts` 的 `stableOf` 过滤、
 *  并在 `track` 里按会话记账，不再走到这里。）
 *
 * `promptText` 的键（`promptText:<规则名>`）只在真有对应规则时才会产生，因此算已接管。
 */
export function isOverridden(config: Record<string, any> | null, key: string): boolean {
	if (key.startsWith("promptText:")) return true;
	return dietValueFor(config, key) !== undefined;
}

/**
 * 一次 `track` 之后的账本结算。
 *
 * - `drift` 里的键：暂停（记下 `tunedAgainst` = 改写时见过的上游原文、`seen` = 新文案）；
 * - 暂停中但这次没漂移、且上游文案又等于 `tunedAgainst`：自动恢复；
 * - 暂停中但配置值变了：解除暂停（人重新调过，让新文本去试一次）。
 */
export function settleStale(
	ledger: StaleLedger,
	input: {
		keys: readonly string[];
		drift: readonly string[];
		/** 漂移前的上游原文（`track` 在合并基线之前抓的那一份）。 */
		upstreamBefore: Record<string, { value: unknown }>;
		/** 本次看到的上游原文。 */
		upstreamNow: Record<string, { value: unknown }>;
		config: Record<string, any> | null;
		at: string;
	},
): { ledger: StaleLedger; result: RefreshResult } {
	const next: StaleLedger = { ...ledger };
	const drift = new Set(input.drift);
	const suspended: string[] = [];
	const resumed: string[] = [];
	const retuned: string[] = [];

	// 先看账本里已有的：配置改过 → 解除；上游又回到当初那一版 → 自动恢复；否则继续暂停。
	// 顺序很重要：「回到当初那一版」本身就是一次漂移（相对上一条基线），先处理账本才能把它认成恢复。
	for (const key of Object.keys(next)) {
		const current = input.upstreamNow[key]?.value;
		if (JSON.stringify(dietValueFor(input.config, key)) !== JSON.stringify(next[key].configValue)) {
			delete next[key];
			retuned.push(key);
			continue;
		}
		if (current !== undefined && JSON.stringify(current) === JSON.stringify(next[key].tunedAgainst)) {
			delete next[key];
			resumed.push(key);
			continue;
		}
		if (drift.has(key)) next[key] = { ...next[key], seen: clamp(current) };
	}
	// 再看新漂移：账本里没有的才暂停。刚恢复/刚重新调过的除外——这一轮就该让它们按新文本跑。
	const settled = new Set([...resumed, ...retuned]);
	for (const key of drift) {
		if (next[key] !== undefined || settled.has(key)) continue;
		if (!isOverridden(input.config, key)) continue;
		next[key] = {
			tunedAgainst: clamp(input.upstreamBefore[key]?.value),
			seen: clamp(input.upstreamNow[key]?.value),
			configValue: clamp(dietValueFor(input.config, key)),
			at: input.at,
		};
		suspended.push(key);
	}

	const skip = new Set(Object.keys(next).filter((key) => input.keys.includes(key)));
	return { ledger: next, result: { skip, suspended, resumed, retuned } };
}
