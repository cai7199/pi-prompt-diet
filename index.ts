/**
 * prompt-diet.ts — 提示词面治理扩展（diet v4：加工具声明面 + section 白名单）
 *
 * 两个挂载点：
 *   before_agent_start      改系统提示词的面（就地改 event.systemPromptOptions）
 *   before_provider_request 改工具声明的面（改 payload.tools[].description / 参数描述）
 *                           并按字面锚点裁 payload 文本（promptText 面）
 *
 * 本文件只留扩展入口：两个钩子、/prompt-diet 命令与 agentDir 下的文件账本。
 * 按职责拆出的同目录模块（各自导出、经本文件 re-export，导出名不变）：
 *   validate.ts  配置契约校验（validateConfig / readLimits / CONTRACT_DEFAULTS …）
 *   surfaces.ts  面快照与基线（surfaceMap / payloadSurface / mergeEntries / baselineConfig …）——
 *   合并时顺手裁掉上游已删除的工具参数键（pruned），不让幽灵键冒充上游原文。
 *   apply.ts     面改写（applyDiet / applyToolEdits，codemode 尾行接回）
 *   report.ts    报告与 check UI（diffMarkdown / gatePointerLines / guideline 来源汇总）
 *
 * ## 顺序敏感：面改写能否进 ACP 强制快照，取决于 packages 排布
 * 本扩展在 `before_agent_start` 里就地改 `event.systemPromptOptions`；ACP（billion-context，原 billion-context-pi）在同一钩子返回
 * `systemPrompt` = 对 `event.systemPrompt` 的全文冻结快照，钉死在每个请求头部（机制细节见
 * skill-latch/index.ts 的「顺序依赖」节）。处理器按注册顺序跑，所以本扩展有两条硬约束：
 * **在 skill-latch 之后**（它清空 `options.skills`，早于本扩展才能让 `skillDescriptions` 不白改）、
 * **在 ACP 之前**（晚于本扩展的 ACP 才鎻到减脂后的快照）。`settings.json` packages 里本包排
 * `billion-context` 之前（现状）即满足后半条；包里两个扩展的先后由 `root.ts` 排定。
 * 两条都由 `order.ts` 在启动时自查（拿 packages 顺序 + “技能清单还在不在提示词里”这个症状），
 * 也由 `tests/prompt-diet-order.test.mjs` 钉住 `root.ts` 的装载顺序。
 *
 * 配置（五级，先命中者生效）：`PROMPT_DIET_CONFIG` → `<agentDir>/prompt-diet.json`（用户自己的，`/prompt-diet`
 * 初始化写它，升级不覆盖）→ 包内 `prompt-diet.json`（旧版位置，首次加载迁移到 agent 目录）→ 包内
 * `prompt-diet.local.json`（仓库本地覆盖，gitignore）→ 包内 `prompt-diet.example.json`（随包示例，只读格式）。
 * 示例与用户配置拆成两个文件，是因为以前只有一个 `prompt-diet.json`：既是随包默认值又是用户调优，
 * 分不出「还没配」还是「配好了」，`pi update --extensions` 也会把它硬切回旧版。
 *   reloadOnly 默认 true —— 改配置必须 /reload 才生效（保留审核卡点）。
 *
 * 系统提示词面（before_agent_start）：
 *   toolSnippets      { 工具名: "新一行说明" | null }      null = 从工具列表移除
 *   toolGuidelines    { 工具名: ["规则", ...] | null }      null = 不加任何规则
 *   promptGuidelines  { set?: [...], replace:[{match,with}], remove:[match], append:[text] }
 *   sections          { 标签: "新内容" | null }             内置段需 allowBuiltinSections:true
 *   skillDescriptions { skill 名: "新 description" }        改 options.skills[].description；skills 是顶层选项，不是 section
 *   appendSystemPrompt "替换文本" | null
 *   audited           "surface:key" 字符串数组：闸门已审过的面行清单，只进报告 audit 统计，不影响应用
 *
 * 工具声明面（before_provider_request，只改文本，不动 schema 结构）：
 *   toolDescriptions          { 工具名: "新 description" }
 *   toolParameterDescriptions { "工具名.参数名" 或 "工具名.a.b": "新参数描述" }
 *   promptText                { 规则名: { start, end, replace, scope? } }  按字面锚点裁 payload 文本（协议无关：
 *                    遍历 payload 里每个字符串，start 与随后 end 之间含端点整段换成 replace）；
 *                    scope:'system'（缺省 'any'）时只有系统提示词那一份参与计数与替换，
 *                    历史消息/工具声明里的同文引用被忽略（判定写死在 apply.ts 的 inSystemSurface）；
 *                    恰 1 次命中 → applied（命中片段以 promptText:<规则名> 进基线，行上带命中处点分路径 path），
 *                    0 次 → missing（文本不动、基线值空串），>1 次 → ambiguous（只报告，不动基线，行上带各宿主路径
 *                    与命中数 hits，最多 5 条按命中数降序）
 *   toolDescriptions 整段替换时，原 description 末尾由 codemode 扩展追加的
 *   "Codemode: `tools.<名>(args)` resolves to ..." 段会原样接回（写明脚本调用路径与返回类型，
 *   丢掉等于让模型不知道这些工具能从 codemode 脚本调用）；该行不计入你写的字节预算。
 *
 * 契约校验（对齐维护契约，可在 config/prompt-contract.json 覆盖上限；实现见 validate.ts）：
 *   toolSnippets / toolGuidelines 每项非空、每工具 ≤6 条、≤2200 字节、合计 ≤10000 字节；
 *   toolDescriptions 每项 ≤4000 字节；参数描述每项 ≤600 字节；
 *   全部文本不得含外来工作流调用或机器盘符路径；
 *   sections 的标签必须匹配 /^[a-z][a-z0-9_-]*$/、不得为 preamble，
 *   内置段（tools/rules/docs/addendum/project_context/skills/cwd）需显式 allowBuiltinSections。
 *   promptText 规则名匹配 /^[a-z][a-z0-9_-]*$/、start/end 各 ≥8 字符、≤12 条、replace 合计 ≤ promptTextBytes。
 *   违规配置整体拒绝，不会半套生效。
 *
 * 对照基线（取代手抄的 diet-orig.json，自动维护，覆盖系统面 + 工具声明面）：
 *   baselineRefresh: update（默认，基线跟随上游，回滚=当前上游原文）/ keep / warn。
 *
 * 命令：/prompt-diet [status|dump|check|diff|export|rollback on|rollback off|on|off]
 *
 * 报告：<agentDir>/prompt-diet-report.json        应用结果（含 toolEdits 与 promptText 行）
 * 漂移：<agentDir>/prompt-diet-drift.jsonl        上游原文变化流水（追加＋超额保留末 500 行）
 * 回滚：prompt-diet.json 的 enabled 设为 false；上游原文用 /prompt-diet rollback。
 */
import { readFileSync, writeFileSync, appendFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { Baseline, ContractIssue, DietConfig, RefreshPolicy, Skip, Verdict } from "./validate.ts";
import { hitCount, isRecord, readLimits, validateConfig } from "./validate.ts";
import type { DriftEvent } from "./surfaces.ts";
import { baselineConfig, isGeneratedDescription, mergeEntries, payloadSurface, restoreOptions, surfaceMap } from "./surfaces.ts";
import type { PromptTextEdit, PromptTextRow, Snapshot } from "./apply.ts";
import { applyDiet, applyPromptText, applyToolEdits, capture, UNKNOWN_CODEMODE_TAIL } from "./apply.ts";
import type { PromptDiagnostics } from "./report.ts";
import { auditOf, diffMarkdown, gatePointerScan, promptDiagnostics, reportRow, savedOf } from "./report.ts";
import { capDriftLog, withBaselineLock, writeFileAtomic } from "./ledger.ts";
import { isOverridden, readStale, settleStale } from "./stale.ts";
import type { StaleLedger, RefreshResult } from "./stale.ts";
import { withoutCodemodeTail } from "./tail.ts";
import { resolveConfig, packageDir, configWritePath, migrateLegacyConfig } from "./config-path.ts";
import type { ConfigLevel } from "./config-path.ts";
import { configIssues, issueLine } from "./self-check.ts";
import { findOrderIssues, packagesFromSettings } from "./order.ts";
import { buildDietPrompt } from "./command.ts";

// 四个模块的导出面不变：原 index.ts 的公开导出原样 re-export，行为与测试契约照旧。
export type { DietConfig, Verdict, Skip, BaselineEntry, Baseline, ContractIssue, Limits, PromptTextRule } from "./validate.ts";
export { CONTRACT_DEFAULTS, BUILTIN_SECTIONS, bareRule, matches, readLimits, validateConfig } from "./validate.ts";
export type { DriftEvent, ToolSlot } from "./surfaces.ts";
export { eachTool, mergeBaseline, mergeEntries, payloadSurface, splitKey, surfaceMap, stripSelfApplied, baselineConfig } from "./surfaces.ts";
export type { PromptTextEdit, PromptTextRow, PayloadStringEntry } from "./apply.ts";
export { applyDiet, applyPromptText, applyToolEdits, eachPayloadString, eachPayloadEntry, inSystemSurface } from "./apply.ts";
export { diffMarkdown, gatePointerLines } from "./report.ts";
// 文件账本（原子写 / 基线锁 / 漂移封顶）拆到同目录 ledger.ts：export * 保住这些名字，导出面不变。
export * from "./ledger.ts";

/** prompt-diet 目录要能整体拷出去加载（测试与 /prompt-diet 回滚都是目录级拷贝，不带 ../lib），
 *  所以对同包 lib/ 的依赖只能是**惰性**的：`lib/prompt-guidelines.ts` 由 report.ts 用动态 import 拿，
 *  拷走时解析失败就回落 []——丢的只是报表里的来源列，不影响改写本身。（以前这里写的是"不 import lib/"，
 *  但当时顶上就有一条静态 import，注释与代码对着干；要么删依赖、要么承认依赖，这里选后者并让它真能单独加载。） */
export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

const legacyMigration = migrateLegacyConfig(process.env, packageDir());
const configSource = resolveConfig(process.env, packageDir());
const CONFIG_PATH = configSource?.path ?? configWritePath();
const CONFIG_LEVEL: ConfigLevel = configSource?.level ?? "preset";
/** 初始化该写哪个文件（agent 目录 `prompt-diet.json`）——提示词里要告诉模型。 */
const CONFIG_WRITE_PATH = configWritePath();
/** 上一轮会话用的是哪一级——用来抓「用户的配置被删了，悄悄回落成随包预置」。 */
const CONFIG_SOURCE_PATH = join(agentDir(), "prompt-diet-config-source.json");
/** 漂移暂停账本：哪几个键的上游文案变了、暂停改写。见 `stale.ts` 的模块注释。 */
const STALE_PATH = join(agentDir(), "prompt-diet-stale.json");
function bundlePath(...parts: string[]): string | null {
	try {
		return join(dirname(fileURLToPath(import.meta.url)), "..", "..", ...parts);
	} catch {
		return null;
	}
}

const REPORT_PATH = join(agentDir(), "prompt-diet-report.json");
const DUMP_PATH = join(agentDir(), "prompt-diet-live.json");
const BASELINE_PATH = join(agentDir(), "prompt-diet-baseline.json");
const DRIFT_PATH = join(agentDir(), "prompt-diet-drift.jsonl");
const DIFF_PATH = join(agentDir(), "prompt-diet-diff.md");
const ORIG_PATH = join(agentDir(), "prompt-diet-orig.json");

export default function (pi: ExtensionAPI) {
	let config: DietConfig | null = null;
	let stamp = "";
	let parseError: string | null = null;
	let contract: { ok: boolean; errors: ContractIssue[]; dietBytes: number } = { ok: true, errors: [], dietBytes: 0 };
	let reloadOnly = true;
	let sessionEnabled = true;
	let rollback = false;
	let snapshot: Snapshot | null = null;
	let baseline: Baseline = {};
	/** 生成面（codemode 的目录 / models 行 / 安装路径）只在本会话内存里合并：
	 *  它随本届工具集现算，写进共享基线会让多个会话轮流把对方记成漂移。 */
	let sessionBaseline: Baseline = {};
	let lastReplaced: Verdict[] = [];
	let lastSkipped: Skip[] = [];
	let lastToolEdits: Verdict[] = [];
	let lastToolSkips: Skip[] = [];
	let lastPromptText: PromptTextRow[] = [];
	let lastDrift: string[] = [];
	let lastAt = "";
	let baselineStamp: string | undefined;
	let report: ReportShape | null = null;
	let lastReportJson = "";
	let optionEdits = new WeakMap<object, { before: Baseline; after: Baseline }>();
	let payloadEdits = new WeakMap<object, Array<{ owner: Record<string, unknown>; before: unknown; after: string | undefined }>>();
	let promptTextEdits = new WeakMap<object, PromptTextEdit[]>();
	let sessionSerial = 0;
	let checked = false;
	let stale: StaleLedger = {};
	let staleResult: RefreshResult = { skip: new Set(), suspended: [], resumed: [], retuned: [] };
	let promptOptions: Parameters<typeof promptDiagnostics>[0] | undefined;
	let diagnostics: PromptDiagnostics | undefined;
	let providerDiagnosticsReady = false;

	// 契约 limits 按「mtime:size」缓存：每次刷新只 stat 一次，文件变了才整读（PD-7）。
	// before_provider_request 是热路径，不许每请求都同步读文件；契约文件被改后，
	// 下一次钩子 / 命令入口就会采到新值。
	let limits = readLimits();
	let limitsStamp = limitsStampOf();

	function limitsStampOf(): string {
		const file = bundlePath("config", "prompt-contract.json");
		if (file === null) return "";
		try {
			const info = statSync(file);
			return `${info.mtimeMs}:${info.size}`;
		} catch {
			return "";
		}
	}

	function refreshLimits(): void {
		const stamp = limitsStampOf();
		if (stamp === limitsStamp) return;
		limitsStamp = stamp;
		limits = readLimits();
	}

	function loadConfig(force = false): void {
		if (!force && reloadOnly) return;
		try {
			const info = statSync(CONFIG_PATH);
			const next = `${info.mtimeMs}:${info.size}`;
			if (!force && next === stamp) return;
			stamp = next;
			const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as DietConfig;
			contract = validateConfig(parsed, limits);
			parseError = contract.ok ? null : contract.errors.map((item) => item.message).join("; ");
			if (contract.ok) {
				config = parsed;
				reloadOnly = parsed.reloadOnly !== false;
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				config = null;
				stamp = "";
				parseError = null;
				contract = { ok: true, errors: [], dietBytes: 0 };
				return;
			}
			// Keep the previous valid policy and surface the rejected candidate.
			parseError = String(error);
			contract = { ok: false, errors: [{ code: "parse", message: parseError }], dietBytes: 0 };
		}
	}

	function readBaselineFile(): Baseline {
		try {
			const parsed: unknown = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
			if (!isRecord(parsed)) throw new Error("baseline must be a JSON object");
			// 老基线里可能带着 codemode 尾注（尾巴随会话工具集变）。读的时候归一，
			// 否则第一次带 codemode 的会话会把整批工具描述都当成「上游改了」而暂停。
			const baseline = parsed as Baseline;
			for (const [key, entry] of Object.entries(baseline)) {
				// 生成面只按会话记账，不读共享文件里的旧值：读到只会让第一个请求
				// 拿上一套工具集的目录去比。下一次写盘顺手把它清掉。
				if (isGeneratedDescription(key)) {
					delete baseline[key];
					continue;
				}
				if (!key.startsWith("toolDescriptions:")) continue;
				if (typeof entry?.value === "string") entry.value = withoutCodemodeTail(entry.value);
			}
			return baseline;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
			throw error;
		}
	}

	function refreshBaseline(): void {
		let diskStamp = "";
		try {
			const stat = statSync(BASELINE_PATH, { bigint: true });
			diskStamp = `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (diskStamp === baselineStamp) return;
		baseline = readBaselineFile();
		baselineStamp = diskStamp;
	}

	function logDrift(events: DriftEvent[], at: string): void {
		if (events.length === 0) return;
		try {
			appendFileSync(DRIFT_PATH, `${events.map((item) => JSON.stringify({ at, ...item })).join("\n")}\n`);
			capDriftLog(DRIFT_PATH);
		} catch {
			// 漂移日志是尽力而为的核对证据：绝不阻断请求（扩展 stdout 直通 TUI，禁 console）。
		}
	}

	async function track(entries: Baseline, at: string): Promise<string[]> {
		const policy: RefreshPolicy = config?.baselineRefresh ?? "update";
		try {
			refreshBaseline();
			// 漂移判定的依据是「合并前」的基线：它才是我们当初改写时见过的上游原文。
			// 账本里要记的就是这一份，否则一次 update 之后再也说不清「当初改的是哪版」。
			const upstreamBefore = baseline;
			const sessionBefore = sessionBaseline;
			// 生成面（codemode 的目录 / models 行 / 安装路径）按会话记账：它每轮都从
			// 本届工具集现算，不是跨进程稳定的上游原文；写进共享基线只会让主会话、
			// 子代理、第二个窗口轮流把对方记成漂移。
			const generated: Baseline = {};
			const stable: Baseline = {};
			for (const [key, entry] of Object.entries(entries)) {
				if (isGeneratedDescription(key)) generated[key] = entry;
				else stable[key] = entry;
			}
			const sessionMerged = mergeEntries(sessionBaseline, generated, at, "update");
			sessionBaseline = sessionMerged.baseline;
			let merged = mergeEntries(baseline, stable, at, policy);
			// pruned：上游删掉了某个参数，基线也要跟着删，否则幽灵键会被当作「上游原文」导出。
			if (merged.added.length > 0 || merged.pruned.length > 0 || (policy === "update" && merged.drift.length > 0)) {
				merged = await withBaselineLock(BASELINE_PATH, () => {
					const next = mergeEntries(readBaselineFile(), stable, at, policy);
					if (next.added.length > 0 || next.pruned.length > 0 || (policy === "update" && next.drift.length > 0)) {
						writeFileAtomic(BASELINE_PATH, JSON.stringify(next.baseline, null, 2));
					}
					baseline = next.baseline;
					baselineStamp = undefined;
					logDrift(next.events, at);
					return next;
				});
			} else {
				logDrift(merged.events, at);
			}
			// 生成面的稳定比较已经滤掉目录 / models / 路径；能走到这里的是真语义变化。
			logDrift(sessionMerged.events, at);
			const drift = [...merged.drift, ...sessionMerged.drift];
			settleStaleLedger(drift, { ...upstreamBefore, ...sessionBefore }, { ...stable, ...generated }, at);
			return drift;
		} catch {
			return [];
		}
	}

	/** 结算暂停账本：漂移即暂停；文案回到当初那一版（或人改过配置）就自动恢复。 */
	function settleStaleLedger(drift: readonly string[], upstreamBefore: Baseline, upstreamNow: Baseline, at: string): void {
		const before: Record<string, { value: unknown }> = {};
		for (const [key, entry] of Object.entries(upstreamBefore)) before[key] = { value: entry.value };
		const settled = settleStale(stale, {
			keys: Object.keys(upstreamNow),
			drift,
			upstreamBefore: before,
			upstreamNow,
			config: (config ?? null) as Record<string, any> | null,
			at,
		});
		stale = settled.ledger;
		staleResult = settled.result;
		const touched = settled.result.suspended.length + settled.result.resumed.length + settled.result.retuned.length;
		if (touched === 0) return;
		try {
			writeFileAtomic(STALE_PATH, `${JSON.stringify(stale, null, 2)}\n`);
		} catch {
			/* 写不进账本只能活这一会话；不影响本轮的暂停判定 */
		}
	}

	type ReportRow = ReturnType<typeof reportRow>;
	type ReportShape = PromptDiagnostics & {
		at: string;
		source: string;
		mode: string;
		reloadOnly: boolean;
		baselineRefresh: string;
		configError: string | null;
		contract: typeof contract;
		replaced: ReportRow[];
		skipped: Skip[];
		toolEdits: ReportRow[];
		toolSkips: Skip[];
		promptText: PromptTextRow[];
		stale: string[];
		staleEvents: { suspended: string[]; resumed: string[]; retuned: string[] };
		audit: ReturnType<typeof auditOf>;
		drift: string[];
		bytesSaved: number;
	};

	function writeReport(at: string): void {
		const replaced = lastReplaced.map(reportRow);
		const toolEdits = lastToolEdits.map(reportRow);
		const mode = !sessionEnabled ? "off" : rollback ? "rollback" : config?.enabled === false ? "off"
			: config ? "diet" : parseError ? "rejected" : "off";
		report = {
			at, source: CONFIG_PATH, mode, reloadOnly,
			...(diagnostics ?? { promptSource: "unknown", nativeSkillListInForce: false, guidelineSources: [] }),
			baselineRefresh: config?.baselineRefresh ?? "update",
			configError: parseError, contract, replaced, skipped: lastSkipped, toolEdits, toolSkips: lastToolSkips,
			promptText: lastPromptText,
			audit: auditOf(config, replaced, toolEdits), drift: lastDrift.filter((key) => isOverridden(config ?? null, key)),
			stale: Object.keys(stale),
			staleEvents: { suspended: staleResult.suspended, resumed: staleResult.resumed, retuned: staleResult.retuned },
			// promptText 行只有 applied 才有 saved（missing/ambiguous 为 0），savedOf 口径照旧。
			bytesSaved: savedOf(replaced) + savedOf(toolEdits) + savedOf(lastPromptText),
		};
		try {
			const serialized = JSON.stringify(report, null, 2);
			if (serialized !== lastReportJson) {
				writeFileAtomic(REPORT_PATH, serialized);
				lastReportJson = serialized;
			}
		} catch {
			/* report export is best-effort */
		}
	}

	function activeConfig(): DietConfig | null {
		if (!sessionEnabled) return null;
		if (rollback) return baselineConfig({ ...baseline, ...sessionBaseline });
		return config?.enabled === false ? null : config;
	}

	loadConfig(true);

	pi.on("session_start", () => {
		sessionSerial += 1;
		sessionEnabled = true;
		rollback = false;
		stale = readStale(STALE_PATH);
		// 生成面的“上游原文”按会话重建；上一会话留下的暂停条目没有可比的基线，
		// 留着只会让 codemode 永远取不回来——清掉，让本会话自己重新判断。
		let stalePruned = false;
		for (const key of Object.keys(stale)) {
			if (!isGeneratedDescription(key)) continue;
			delete stale[key];
			stalePruned = true;
		}
		if (stalePruned) {
			try { writeFileAtomic(STALE_PATH, `${JSON.stringify(stale, null, 2)}\n`); } catch { /* 只影响本会话的暂停判定 */ }
		}
		sessionBaseline = {};
		staleResult = { skip: new Set(), suspended: [], resumed: [], retuned: [] };
		snapshot = null;
		report = null;
		lastReportJson = "";
		promptOptions = undefined;
		diagnostics = undefined;
		providerDiagnosticsReady = false;
		optionEdits = new WeakMap();
		payloadEdits = new WeakMap();
		promptTextEdits = new WeakMap();
		lastReplaced = [];
		lastSkipped = [];
		lastToolEdits = [];
		lastToolSkips = [];
		lastPromptText = [];
		lastDrift = [];
		lastAt = "";
	});

	function previousLevel(): ConfigLevel | undefined {
		try {
			const raw = JSON.parse(readFileSync(CONFIG_SOURCE_PATH, "utf8")) as { level?: unknown };
			const level = raw.level;
			return level === "env" || level === "agent" || level === "local" || level === "preset" ? level : undefined;
		} catch {
			return undefined;
		}
	}

	/** 记下这次生效的级别。只在真有用户配置时记——预置级不写，否则「配置被删」永远抓不到。 */
	function rememberLevel(): void {
		if (CONFIG_LEVEL === "preset") return;
		try {
			writeFileAtomic(CONFIG_SOURCE_PATH, `${JSON.stringify({ level: CONFIG_LEVEL, path: CONFIG_PATH, at: new Date().toISOString() }, null, 2)}\n`);
		} catch {
			/* 只影响下次的「配置丢了」判断 */
		}
	}

	/** 体检结论：只给用户能动手的事（配置被拒 / 键拼错 / 配置丢了 / 上游漂移 / 装载顺序），每会话报一次。 */
	function collectIssues(levelBefore: ConfigLevel | undefined) {
		return [
			...configIssues({
				level: CONFIG_LEVEL,
				path: CONFIG_PATH,
				contract: { ok: contract.ok, errors: contract.errors.map((item) => ({ code: item.code, message: item.message })) },
				suspended: Object.keys(stale),
				skipped: lastSkipped,
				toolSkips: lastToolSkips,
				drift: lastDrift.filter((key) => isOverridden(config ?? null, key)),
				baseline,
				previousLevel: levelBefore,
			}),
			...orderIssues(),
		];
	}

	/** settings.json 的 packages 条目（`{source}` 形态、带 BOM 都认）；读不到就是空表。 */
	function readPackages(): string[] {
		try {
			return packagesFromSettings(readFileSync(join(agentDir(), "settings.json"), "utf8"));
		} catch {
			return [];
		}
	}

	/** 顺序自检：本扩展要排在 skill-latch 之后、ACP 之前（理由见 order.ts）。 */
	function orderIssues() {
		return findOrderIssues(readPackages(), {
			// `skills` 是顶层选项，不在 promptDiagnostics 的参数类型里（它只关心各个 section）。
			skillsInPrompt: ((promptOptions as { skills?: unknown[] } | undefined)?.skills?.length ?? 0) > 0,
			hasSkillDescriptions: Object.keys(activeConfig()?.skillDescriptions ?? {}).length > 0,
			// 单入口布局里 latch 没有自己的条目，只能看它是不是就在旁边；独立包安装时它自己会出现在 packages 里。
			latchNearby: existsSync(join(packageDir(), "..", "skill-latch", "index.ts")),
		});
	}

	function selfCheck(ctx: any): void {
		const levelBefore = previousLevel();
		rememberLevel();
		if (legacyMigration !== undefined) {
			const text = legacyMigration.ok
				? `prompt-diet: 旧版包内配置已迁移到 ${legacyMigration.to}`
				: `prompt-diet: 旧版包内配置迁移失败（${legacyMigration.error ?? "unknown"}）；请手动把 ${legacyMigration.from} 改到 ${legacyMigration.to}`;
			try {
				ctx?.ui?.notify?.(text, legacyMigration.ok ? "info" : "warning");
			} catch {
				/* session closed */
			}
		}
		const line = issueLine(collectIssues(levelBefore));
		if (line === undefined) return;
		try {
			ctx?.ui?.notify?.(`prompt-diet: ${line}`, "warning");
		} catch {
			/* session closed */
		}
	}

	pi.on("before_agent_start", async (event: any, ctx: any) => {
		const serial = sessionSerial;
		refreshLimits();
		loadConfig();
		const options = event.systemPromptOptions ?? {};
		const previous = optionEdits.get(options);
		if (previous) {
			restoreOptions(options, previous.before, previous.after);
			optionEdits.delete(options);
		}
		snapshot = capture(options, null);
		const at = new Date().toISOString();
		const entries = surfaceMap(options);
		const drift = await track(entries, at);
		if (sessionSerial !== serial) return;
		// 只报我们真管的那几个键。没配的键（工具清单、别人注册的 guideline）本来就会变，
		// 报它们等于拿噪音盖掉真问题，也不是本扩展能暂停的东西。
		const active = activeConfig();
		const owned = drift.filter((key) => isOverridden(active ?? null, key));
		lastDrift = owned;
		// 首轮的漂移由 selfCheck 汇总报一次（“已暂停改写 …”），这里再弹一遍就是同一件事两份。
		if (owned.length > 0 && checked) {
			const shown = owned.slice(0, 5).join(", ");
			const more = owned.length > 5 ? ` (+${owned.length - 5} more)` : "";
			try { ctx?.ui?.notify?.(`prompt-diet: upstream changed — ${shown}${more}`, "warning"); } catch { /* session closed */ }
		}
		// rollback 是人显式按下的「把上游原文发回去」，不再让暂停拦它。
		const skip = rollback ? undefined : new Set(Object.keys(stale));
		const { replaced, skipped } = active ? applyDiet(options, active, { skip }) : { replaced: [], skipped: [] };
		if (replaced.length > 0) optionEdits.set(options, { before: entries, after: surfaceMap(options) });
		lastReplaced = replaced;
		lastSkipped = skipped;
		lastToolEdits = [];
		lastToolSkips = [];
		lastAt = at;
		promptOptions = options;
		providerDiagnosticsReady = false;
		const currentDiagnostics = await promptDiagnostics(options);
		if (sessionSerial !== serial) return;
		diagnostics = currentDiagnostics;
		writeReport(at);
		if (!checked) {
			checked = true;
			selfCheck(ctx);
		}
	});

	pi.on("before_provider_request", async (event: any) => {
		const serial = sessionSerial;
		refreshLimits();
		loadConfig();
		const payload = event.payload;
		const at = new Date().toISOString();
		if (isRecord(payload)) {
			// A retry can reuse the same object, including values with an appended
			// Codemode hint or a removed description. Restore only our own output.
			// 逆序还原：同一字段可能被多条规则先后改写（before/after 是层层叠上去的），
			// 正序只会把最后一层退回中间态，前面几层的改动留在原地，重放就被记成 missing。
			for (const { owner, before, after } of [...(payloadEdits.get(payload) ?? [])].reverse()) {
				if (owner.description !== after) continue;
				if (before === undefined) delete owner.description;
				else owner.description = before;
			}
			payloadEdits.delete(payload);
			// promptText 同样先还原再重放（applyPromptText 自身幂等的前提是看到的是改写前原文）：
			// 当前值 === 上轮 after 才还原，被 provider/上游动过的字段不动。
			for (const edit of [...(promptTextEdits.get(payload) ?? [])].reverse()) {
				if (String(edit.owner[edit.field]) !== edit.after) continue;
				edit.owner[edit.field] = edit.before;
			}
			promptTextEdits.delete(payload);
		}
		const entries = payloadSurface(payload);
		const active = activeConfig();
		// 命中片段先以 promptText:<规则名> 进基线（track），措辞变化自动变成 drift + notify。
		// 只对对象 payload 应用：字符串 payload 无法回写，也记不了 edit 宿主。
		const promptTextResult = active && isRecord(payload)
			? applyPromptText(payload, active.promptText, (edit) => {
					promptTextEdits.set(payload, [...(promptTextEdits.get(payload) ?? []), edit]);
				})
			: { rows: [] as PromptTextRow[], edits: [] as PromptTextEdit[], entries: {} as Record<string, { value: string; at: string }> };
		const drift = await track({ ...entries, ...promptTextResult.entries }, at);
		if (sessionSerial !== serial) return;
		lastDrift = [...new Set([...lastDrift, ...drift])];
		lastPromptText = promptTextResult.rows;

		if (snapshot) {
			for (const [key, entry] of Object.entries(entries)) {
				if (key.startsWith("toolDescriptions:")) {
					snapshot.toolDescriptions[key.slice("toolDescriptions:".length)] = String(entry.value);
				}
			}
		}
		const edits: NonNullable<ReturnType<typeof payloadEdits.get>> = [];
		const { replaced, skipped } = active ? applyToolEdits(payload, active, (owner, after) => {
			edits.push({ owner, before: owner.description, after });
		}, { skip: rollback ? undefined : new Set(Object.keys(stale)) }) : { replaced: [], skipped: [] };
		if (edits.length > 0 && isRecord(payload)) payloadEdits.set(payload, edits);
		lastToolEdits = replaced;
		lastToolSkips = skipped;
		if (!lastAt) lastAt = at;
		if (promptOptions && !providerDiagnosticsReady) {
			const currentDiagnostics = await promptDiagnostics(promptOptions);
			if (sessionSerial !== serial) return;
			diagnostics = currentDiagnostics;
			providerDiagnosticsReady = true;
		}
		writeReport(lastAt);
	});

	pi.registerCommand("prompt-diet", {
		description: "Inspect, diff, or roll back the prompt surfaces controlled by prompt-diet.json",
		handler: async (args: string, ctx: any) => {
			refreshLimits();
			const raw = String(args ?? "").trim();
			// 不带参数 = 把「读现场 → 问人 → 再改」交给模型（与 skill-latch 的 /skill-latch 同构）；
			// 参数版 status / dump / check / diff / export / rollback / on / off 照旧。
			if (raw === "") {
				const live: any = promptOptions ?? {};
				const skills: string[] = Array.isArray(live.skills)
					? live.skills.map((item: any) => String(item?.name ?? "")).filter((name: string) => name !== "")
					: [];
				pi.sendUserMessage?.(
					buildDietPrompt({
						path: CONFIG_PATH,
						level: CONFIG_LEVEL,
						writePath: CONFIG_WRITE_PATH,
						issues: collectIssues(previousLevel()),
						limits,
						tools: Object.keys(live.toolSnippets ?? {}),
						skills,
						guidePath: join(packageDir(), "AGENTS.md"),
						evidence: { drift: DRIFT_PATH, stale: STALE_PATH },
					}),
				);
				ctx.ui?.notify?.("prompt-diet: 配置任务已发给模型", "info");
				return;
			}
			const [action = "status", argument = ""] = raw.split(/\s+/);

			if (action === "on" || action === "off") {
				sessionEnabled = action === "on";
				ctx.ui?.notify?.(`prompt-diet: ${action} for this session`, "info");
				return;
			}

			if (action === "rollback") {
				rollback = argument !== "off";
				ctx.ui?.notify?.(
					rollback ? "prompt-diet: baseline restored for this session (applies next turn)" : "prompt-diet: diet config restored (applies next turn)",
					"info",
				);
				return;
			}

			if (action === "dump") {
				if (!snapshot) {
					ctx.ui?.notify?.("prompt-diet: no run captured yet — send one message first", "warning");
					return;
				}
				writeFileSync(DUMP_PATH, JSON.stringify(snapshot, null, 2));
				ctx.ui?.notify?.(`prompt-diet: snapshot → ${DUMP_PATH}`, "info");
				return;
			}

			if (action === "export") {
				const toolGuidelines: Record<string, string[]> = {};
				const toolSnippets: Record<string, string> = {};
				for (const [key, entry] of Object.entries(baseline)) {
					if (key.startsWith("toolGuidelines:") && Array.isArray(entry.value)) {
						toolGuidelines[key.slice("toolGuidelines:".length)] = [...entry.value];
					} else if (key.startsWith("toolSnippets:") && typeof entry.value === "string") {
						toolSnippets[key.slice("toolSnippets:".length)] = entry.value;
					}
				}
				writeFileSync(ORIG_PATH, JSON.stringify({ toolGuidelines, toolSnippets }, null, 2));
				ctx.ui?.notify?.(`prompt-diet: baseline exported → ${ORIG_PATH} (old diet-orig.json shape)`, "info");
				return;
			}

			if (action === "diff") {
				const all = [...lastReplaced, ...lastToolEdits];
				const skips = [...lastSkipped, ...lastToolSkips];
				if (all.length === 0 && skips.length === 0) {
					ctx.ui?.notify?.("prompt-diet: no application record yet — send one message to produce a turn", "warning");
					return;
				}
				writeFileSync(
					DIFF_PATH,
					diffMarkdown(all, skips, lastDrift, {
						at: lastAt,
						source: CONFIG_PATH,
						mode: rollback ? "rollback" : "diet",
					}),
				);
				ctx.ui?.notify?.(`prompt-diet: diff table → ${DIFF_PATH}`, "info");
				return;
			}

			if (action === "check") {
				// Validate the file on disk without adopting it: check must not bypass reloadOnly.
				let candidate: DietConfig | null = null;
				let verdict = { ok: true, errors: [] as ContractIssue[], dietBytes: 0 };
				try {
					if (existsSync(CONFIG_PATH)) {
						candidate = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as DietConfig;
						verdict = validateConfig(candidate, limits);
					}
				} catch (error) {
					verdict = { ok: false, errors: [{ code: "parse", message: String(error) }], dietBytes: 0 };
				}
				const audit = auditOf(config, lastReplaced, lastToolEdits);
				const lines = [
					`contract: ${verdict.ok ? "ok" : "FAILED"} · ${verdict.dietBytes}/${limits.dietBytes} bytes${reloadOnly ? " · reloadOnly" : " · hot reload"}`,
					...verdict.errors.map((item) => `${item.code}: ${item.message}`),
					`audit: ${audit.audited}/${audit.total}`,
					...(!verdict.ok ? [`active: ${config ? "last valid configuration" : "no valid configuration"}`] : []),
					...(diagnostics ? [`system prompt: ${diagnostics.promptSource}`] : []),
					...(diagnostics?.nativeSkillListInForce && process.env.SKILL_LATCH_NATIVE_SKILL_LIST !== "1"
						? ["native skill list remains in the forced prompt; load skill-latch before ACP to suppress it"] : []),
					...lastToolSkips.filter((item) => item.reason === UNKNOWN_CODEMODE_TAIL).map((item) => `${item.key}: ${item.reason}`),
				];
				const diet = verdict.ok ? (candidate ?? {}) : {};
				if (snapshot) {
					for (const tool of Object.keys(diet.toolSnippets ?? {})) {
						if (typeof snapshot.toolSnippets[tool] !== "string") lines.push(`miss toolSnippets:${tool}`);
					}
					for (const tool of Object.keys(diet.toolGuidelines ?? {})) {
						if (!Array.isArray(snapshot.toolGuidelines[tool])) lines.push(`miss toolGuidelines:${tool}`);
					}
					for (const tag of Object.keys(diet.sections ?? {})) {
						if (typeof snapshot.sections[tag] !== "string") lines.push(`miss sections:${tag}`);
					}
					for (const tool of Object.keys(diet.toolDescriptions ?? {})) {
						if (typeof snapshot.toolDescriptions[tool] !== "string") lines.push(`miss toolDescriptions:${tool} (needs one request)`);
					}
					for (const item of diet.promptGuidelines?.replace ?? []) {
						if (hitCount(item.match, snapshot.promptGuidelines) === 0) lines.push(`miss promptGuidelines:${item.match}`);
					}
					for (const needle of diet.promptGuidelines?.remove ?? []) {
						if (hitCount(needle, snapshot.promptGuidelines) === 0) lines.push(`miss promptGuidelines:${needle}`);
					}
				} else {
					lines.push("no run captured yet — send one message first");
				}
				// 闸门扫描：失败只打一行提示，不抛错；命中规则各打一行指针。
				lines.push(...(await gatePointerScan()));
				ctx.ui?.notify?.(lines.join("\n"), verdict.ok ? "info" : "warning");
				return;
			}

			if (!report) {
				ctx.ui?.notify?.("prompt-diet: no report yet — send one message first", "warning");
				return;
			}
			const count = (report.replaced?.length ?? 0) + (report.toolEdits?.length ?? 0);
			const drift = Array.isArray(report.drift) ? report.drift.length : 0;
			const audit = report.audit;
			// 两个改动都该留：可选调用（WG-3）+ utf8 字节单位（PD-10）
			ctx.ui?.notify?.(
				`prompt-diet: [${report.mode ?? "diet"}] ${count} fields rewritten, ${report.bytesSaved ?? 0} bytes, ${drift} drifts, contract ${report.contract?.ok === false ? "FAILED" : "ok"} · ${REPORT_PATH}${report.configError ? `\nconfig error: ${report.configError}` : ""}\naudit: ${audit?.audited ?? 0}/${audit?.total ?? 0}`,
				"info",
			);
		},
	})
}
