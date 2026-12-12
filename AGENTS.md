# prompt-diet 扩展的约定

把模型看得见的文案减脂。本目录自身的规矩；仓库级规范见仓库根的 `AGENTS.md`。

## 它做什么

pi 每转发给模型之前，会拼一份「菜单」给模型读：工具的一行介绍、规则条目、段落文本、工具描述。菜名越多，模型每一转要嚼的字就越多。
prompt-diet 只干一件事：每顿饭端上桌前先减脂——不改任何工具能做什么，只改模型「看见」的文字：

- **系统提示面**：改写工具一行介绍、规则条目、section 文本、追加文本（就地改，不另发请求）；
- **工具声明面**：改写出站请求里的工具描述与参数描述，只动文字，schema 结构不动；
- **payload 文本面（promptText）**：按字面锚点裁 payload 里的系统提示文本（协议无关，不认 Anthropic/OpenAI/Google/Bedrock 字段名）；规则缺省数整个 payload，`scope:'system'` 只数系统提示词那一份，聊天历史里的同文引用不算命中；
- 每次减脂都带预算：全部文案先过契约校验，违规就整份配置被拒，不会出现「半套生效」。

「diet」这个名字就是类比本身：保留必需营养，砍掉多余热量。

## 挂载点与数据流

两个钩子是「厨房」，`/prompt-diet` 命令是「检查员」——命令只读上一轮的结果，不会自己回厨房重做。

**挂点一，`before_agent_start`（系统提示面）**：每转 agent 启动前，`loadConfig` 刷新配置（reloadOnly 闸门决定新文件采不采）→ `surfaceMap` 快照系统提示各字段现值 → `track` 与基线比对，上游文案变了就追漂移日志 → `applyDiet` 就地改 `event.systemPromptOptions` → `writeReport` 落结果。配置被拒时报告写 `mode: "rejected"`，其余原样不动。

**挂点二，`before_provider_request`（工具声明面）**：每次 provider 请求前，`payloadSurface` 从 payload 收工具描述现值 → `applyPromptText` 按字面锚点裁 payload 文本（promptText 面），命中片段以 `promptText:<规则名>` 进基线；`track` 比对基线 → `applyToolEdits` 改写文字。重试不会被记成两次漂移，靠的是改写之前的还原：`payloadEdits` 与 `promptTextEdits` 两张 WeakMap 记住自己写过的字段，同一 payload 对象再进来先把 after 退回 before，`payloadSurface` 取到的因此始终是上游原文。工具描述只在这个钩子里看得见，系统提示面没有它们。promptText 的幂等同工具描述：WeakMap 记住自己改过的字符串字段的 before/after，同一 payload 对象再次进来（provider 重试）先还原再重放，不被记成两次。

**预算怎么算**：`readLimits` 取上限——优先 `local/config/prompt-contract.json`（`bundlePath` 从本目录上溯两级找契约文件），缺文件或读坏时回落到 `CONTRACT_DEFAULTS` 常量。介绍行与规则条目共一个池子：单工具封顶加合计封顶；工具描述、参数描述各有独立的单条封顶；promptText 的 replace 合计字节另有独立池（`promptTextBytes`，默认 20000，缺契约文件时取默认）；校验按字节计。

**命令**是只读侧：不带参数时把「读现场 → 问人 → 再改」交给模型（`command.ts` 生成提示，经 `pi.sendUserMessage` 发出）；`status` 摘要上一份报告；`check` 只验盘上配置、不采纳（绕不过 reloadOnly）；`diff` 把前后对照表写进文件；`dump` 落最近一轮快照；`export` 把基线按旧 diet-orig 形态吐出；`on|off` 与 `rollback on|off` 只是会话级开关。

**整段覆盖压过逐行改写**：`sections` 里点名的那一段（`tools` / `rules` / `skills` / `addendum`）由我们整段换成新文本，同一段下的逐行规则（`toolSnippets` / `toolGuidelines` / `promptGuidelines` / `skillDescriptions` / `appendSystemPrompt`）一律让路，并在报告里记 `section override wins (<段名>)`——用户该看见是谁赢的，而不是莫名少了几条规则。

数据单向走：`prompt-diet.json`（agent 目录）→ `validateConfig` 闸门 → 载入内存 → 两个钩子各施各的面 → 结果落 agent 目录。扩展从不写回配置文件；唯一的自动写入是首次加载时把旧版包内配置搬到 agent 目录。手里的账本都在 agent 目录（路径常量在 `index.ts` 顶部）：

- `prompt-diet-report.json`——最近一次导出的应用结果，含 toolEdits 与 promptText 行。每个会话在内存中独立合并系统面和工具面统计；
- `prompt-diet-baseline.json`——各面的上游原文。各进程持锁合并本次见到的键，同一对象重试时沿用改写前的原文；`rollback` 由此重建配置。生成面（`codemode` 的 `Nested tools:` 目录、`models` 行、安装路径）不写这份共享文件：它们在会话内存里合并（`sessionBaseline`），比较用 `stableOf` 去掉生成部分，换会话/换目录不算漂移；
- `prompt-diet-drift.jsonl`——上游原文变化流水，追加＋超额时只保留最后 500 行（tmp→rename 原子重写），一个事件一行；每行的 `beforeText`/`afterText` 存差异窗口（首个差异点前后各一小段，短文本原样），不再把两侧各截成相同的长前缀；
- `prompt-diet-live.json` / `prompt-diet-diff.md` / `prompt-diet-orig.json`——dump / diff / export 三个命令的写出目标。

## 文件夹内容

只有十一个文件，入口登记在 `local/extensions/root.ts` 的 `PACKAGES`（`local/package.json` 的 `pi.extensions` 只指向 root.ts）：

- `index.ts` —— 入口：扩展注册、两个钩子、`/prompt-diet` 命令；五个职责模块经它 re-export，导出名不变。
- `validate.ts` —— 配置契约校验：`validateConfig` / `readLimits` / `hitCount`，字节口径（asText/bytes）也归这里统一。
- `surfaces.ts` —— 各面现值快照与基线合并：`surfaceMap` / `payloadSurface` / `eachTool` / `mergeBaseline` / `baselineConfig` / `stripSelfApplied`。
- `apply.ts` —— 就地改写：`applyDiet`（系统提示面）/ `applyToolEdits`（工具声明面），快照捕获 `capture` 也在这一侧。
- `report.ts` —— 报告与 check UI：`reportRow` / `savedOf` / `auditOf` / `diffMarkdown` / 闸门指针（`gatePointerLines` / `gatePointerScan`），也是全目录唯一碰 `../lib` 的一处——惰性动态 import，拿不到就回落 `[]`。
- `ledger.ts` —— 文件账本：`writeFileAtomic`（同目录 tmp→rename 原子写）/ `withBaselineLock`（基线 staging 锁）/ `capDriftLog`（漂移封顶，超额只保留最后 500 行）；只依赖 node 内建，不碰 `../lib`。
- `config-path.ts` —— 配置落哪一级：`resolveConfig` / `configCandidates` / `configWritePath` / `migrateLegacyConfig` / `packageDir`。示例与用户配置是两个文件（`prompt-diet.example.json` vs `<agentDir>/prompt-diet.json`）：以前只有一个，既是随包默认值又是用户调优，分不出「还没配」还是「配好了」，`pi update --extensions` 还会把它硬切回旧版。现在包内旧配置只作迁移来源，写位置固定在 agent 目录。
- `self-check.ts` —— 体检判据（纯函数）：配置被契约拒 / 键拼错 / 用户配置没了 / 上游漂移 / 已暂停改写。只判「用户能动手」的事。
- `stale.ts` —— 漂移暂停账本：哪个键的上游文案变了就暂停改写、什么时候自动恢复，判据与结算都在这里（纯函数 + 一次 JSON 读写）。
- `tail.ts` —— pi 追加的「Codemode: …」尾注：改写时接回，进基线前切掉。两处必须认同一段文字。
- `command.ts` —— 无参 `/prompt-diet` 发给模型那段提示词（纯函数），与 skill-latch 的 `/skill-latch` 同构。
- `prompt-diet.example.json` —— **随包示例**：只示范格式，几乎不省字节。只读，`/prompt-diet` 初始化不会改它。
- `<agentDir>/prompt-diet.json` —— **用户自己的配置**：`/prompt-diet` 初始化时写它（不在包内，升级不覆盖）。
- `prompt-diet.local.json` —— 本仓库的调优（gitignore，跟树走）。改了它不用动代码，`pi update` 也碰不到。

**配置落在哪一级**（先命中者生效，来自 `config-path.ts`）：

| 优先级 | 位置 | 用途 |
| --- | --- | --- |
| 1 | `PROMPT_DIET_CONFIG` | 测试与临时试配置。设了就用，哪怕文件不在——拼错路径该报错，不悄悄回落 |
| 2 | `<agentDir>/prompt-diet.json` | **用户自己的配置**。`/prompt-diet` 初始化写这里；`pi update --extensions` 不碰 agent 目录 |
| 3 | 包内 `prompt-diet.json` | 旧版位置，只读。首次加载会原子复制到 agent 目录，旧文件保留作备份 |
| 4 | 包内 `prompt-diet.local.json` | 仓库自己的调优（gitignore，随树走不进公开仓） |
| 5 | 包内 `prompt-diet.example.json` | 随包示例。落在这一级说明还没人配过——体检会提醒 |

第 2 级是唯一由 `/prompt-diet` 写入的位置：包目录会被 `pi update --extensions` 重置，不能存用户调优。旧版包内配置只在 agent 配置还不存在时迁移一次；迁移失败就继续读包内文件并提示手动搬。

**每会话一次体检**：第一个 `before_agent_start` 之后跑 `selfCheck`，只报一条（配置被拒 / 键上游没有 / 配置不见了 / 还在用随包示例 / 上游漂移），末尾让人说一句 `/prompt-diet`——那里会把现场交给模型，由它读配置与本文档、问你、再改。旧结论「死键交给 extension-doctor」已废：doctor 管仓库，不管运行时配置。

配置形状（键表不在这抄，`validate.ts` 的 `SCHEMA_KEYS` 是权威清单，认不出的键加载时整体被拒）：

- 顶层是一组布尔开关：是否启用、手改是否要走 /reload、可否动内置 section；
- 各面都是「工具名 → 新文本或 `null`（从工具列表移除）」；
- 规则条目是数组，空数组就是不给这个工具挂规则；
- `promptGuidelines` 用 set / replace / remove / append 四个动词描述规则列表的改写，match 部分接受子串或 `/正则/flags` 两种写法（**空或纯空白 match 整包拒**：它会被当成「匹配所有」）；
- 参数描述以点分路径（工具名加参数路径，可钻到嵌套参数）作键；
- `promptText` 是「规则名 → { start, end, replace, scope? }」：按字面锚点裁 payload 文本，start/end 都得是够长的字面量、且 end 必须出现在 start 之后，replace 非空；规则名用与 section 同口径的小写标识符，条数与 replace 合计字节都吃 `promptTextBytes` 预算池（阈值只写在 `validate.ts` 与契约文件里，这里不抄数字）；`scope` 缺省 = `'any'`（整个 payload 参与计数）；`scope:'system'` 只有系统提示词那一份参与计数与替换，判定写死在 `apply.ts` 的 `inSystemSurface`：路径段含 `system`/`systemInstruction`/`systemPrompt`/`system_prompt`/`instructions` 任一，或最近的外层对象 role 为 `system`/`developer`；路径段含 `tools`/`functions`/`function_declarations`/`toolConfig` 一律优先排除。整个 payload（作用域内）该规则恰 1 次命中才改（含端点区间整体替换）：0 次 → missing（文本不动、报警、基线值写空串），>1 次 → ambiguous（只报告、不动基线）；报告 `prompt-diet-report.json` 的顶层 `promptText` 数组带 `id/status/matched/saved/chars`，applied 行另有 `path`（命中处的点分路径，如 `system`、`messages.0.content`），ambiguous 行另有 `hits`（各宿主路径与命中数，最多 5 条、按命中数降序）；applied 行的（片段字节 − replace 字节）计入 bytesSaved；

**手改什么时候生效**：`reloadOnly` 默认为 true——`loadConfig` 给文件盖 mtime+size 戳，会话里发现戳变了也不采，只有 `/reload` 会重新读文件（代码注释把这道关叫「审核卡点」）。改文件时正在跑的会话继续用旧配置；配置读取或校验失败时继续用上一次有效配置。初次加载失败则停用改写。`check` 和 `status` 显示原因。

## 不变量与边界

- **整目录不 import `../lib/` 的静态引用**：十一个 .ts 文件顶层都没有 `import "../lib"`，唯一一处是 `report.ts` 的 guideline 来源汇总——惰性动态 import，解析失败就回落 `[]`（丢的只是报表来源列）。原因同拆前：整个目录要能单独拷出去加载（测试与回滚场景都是整目录拷走，不带 `../lib`）；`local/extensions/lib/README.md` 的「跨包协议」表里的 `prompt-guidelines` 一行也登记了这一条。
- **契约上限在哪**：`local/config/prompt-contract.json` 是上限数字的唯一来源，`CONTRACT_DEFAULTS` 只是文件缺/坏时的兜底。本文档不抄上限——抄下来的数字会自己过期。
- **什么改动会让模型可见文案漂移**，三条路都有代码可指：
  - 你改 `prompt-diet.json`：新文本直接顶掉上游文本，下一转即生效；
  - **上游自己改文案：漂移即暂停**。`track` 发现漂移后不会继续拿旧改写顶新文案——工具可能加了能力、改了返回形状，而我们的短描述还按旧语义写的。这一键当场退回上游原文（宁可胖，不要错），记进 `<agentDir>/prompt-diet-stale.json`（`tunedAgainst` = 当初改写时的原文、`seen` = 新文案、`configValue` = 我们写的什么），报告 `stale` 列出它、`skipped` 里写 `override suspended (upstream changed)`。两件自动行为：① 上游文案又回到 `tunedAgainst`（工具回滚）→ 下一轮自动恢复、接着省，不需要人工开关；② 人把这一键的配置改了（`configValue` 变了）→ 暂停也解除，让新文本自己去试一次，再漂就再暂停。`rollback` 是人显式要发回上游原文，不被暂停拦。漂移流水仍在 `DRIFT_PATH`（追加＋超额只保留末 500 行，tmp→rename 原子写）；
  - codemode 尾行接回：整段替换工具描述时 `codemodeTail` 会把 pi 拼上去的「Codemode: …」尾行原样接回——丢了它模型就不知道这些工具能从脚本里调用；这一行不计入你写的预算。能识别为调用尾注但格式变了时保留整段，在 `check` 显示跳过原因。
  - codemode 的描述是 pi 按本轮 loadout 现算的（`prepareCodemodeLoadout` → `createCodemodeDescription`），不是上游手写文案：`Nested tools:` 目录、`models` 行、安装路径都随会话变。`stableOf` 只比契约段，生成面按会话记账；只有开场/Globals 语义变化才记漂移。会话启动时清掉生成面的旧暂停条目（会话基线不落盘，跨会话无法验证）。
- `/prompt-diet off` 与 `rollback` 是会话级内存开关，不写盘；`rollback` 走 `baselineConfig` 回到「扩展自带」的原文。

## 怎么验证

- 从哪儿查：变更流水在仓库根 `LOCAL-CHANGES.md`；覆盖层的审计指引在 `docs/subagent-audit.md`（改托管工具描述时源码与 JSON 两侧要同步）。
- 改动后先跑 `node local/scripts/prompt-check.mjs`：本文档本身就在闸门扫的 prose 面里，措辞跟别的文档近重合会被跨文档重复检测算进 findings，目标是 0 findings。
- 行为由三份测试钉住：`tests/prompt-diet.test.mjs` 把入口与七个模块拷进临时目录、对着模拟宿主驱动钩子与命令（另有一项专门把目录拷到没有 `../lib` 的旁边，验惰性回落）；`local/test/prompt-diet-diet.test.ts` 拿生效中的配置（有 `.local.json` 就读它）逐项核对 `local/test/fixtures/acp-originals.json` 里的上游原文（上游升级后用 `local/scripts/capture-acp-originals.mjs` 重新捕获）；`tests/acp-diet-diff.test.mjs` 钉住 diff 脚本 `local/scripts/acp-diet-diff.mjs` 的基线三态契约。
- 运行态自查：先让会话产生一回合（命令读的是「上一轮」），再 `/prompt-diet status` 看结果报告、`check` 验盘上配置、`diff` 出对照表。
