# 更新日志

本文件记录本项目的显著变更，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.7.9] - 2026-12-25

### 修复

- **接力排程防复发（A′+B）：排程前预检 DTSTART 年份并提供可直接复制的 `suggested_rrule`，纠正「`not_future` = TZID 失准」的误诊。**（事故报告：`docs/relay/INCIDENT_20261225_schedule_gap_c5d98baf.md`）
  - 根因回顾：2026-12-25 旧会话三次把 `DTSTART` 年份写成 `2025`（系统时间为 2026），`COUNT=1` 无未来出现被 DSH 正确拒绝 `not_future`；第四次恰好写对年份（同时改用 UTC `Z`）成功，旧 lead 误归因 TZID 形式并把错误经验写进新会话 bootstrap。TZID 语法/时区错误在 DSH 走 `invalid_time_zone` / `invalid_rule`，`not_future` 只代表规则无未来出现；快照中 46 个历史 TZID 任务全部被接受并投递（45 个误差 ≤2 s，1 个晚 27.4 s）。
  - 新增 `src/rrule-precheck.js`（纯函数、零依赖、仅用内置 `Intl`）：**DTSTART 与 RRULE 语法按 DSH 接受集校验**（`parseDTstart` 强制 6 位 `HHMMSS` 秒位、TZID 限 `UTC` 或 IANA `Area/Location`、年份 0100–9999；两行结构与精确大写 `RRULE:` 前缀、`SUPPORTED_PARTS` 键唯一、拒 `SECONDLY`/`COUNT>1000`/`COUNT`+`UNTIL` 并存，含 `startDefaults` 默认部件后的 `checkCost`/`BYSETPOS` 校验；DST 跳时不存在的本地时刻报 `rrule-malformed`，其余 `unknown` 不猜）。`wallToInstantMs`（两趟偏移 + 候选校验，秋季重复取较早者；春季跳后映射仅作通用换算）。**出现次数/耗尽的本地预检刻意收窄：含 BY* 部件的出现次数/耗尽由 DSH 裁决，预检不判定**（不报 `rrule-no-future-occurrence` 或 `dtstart-in-past-count1`，过去时给非阻断 `dtstart-in-past` 提示）；无 BY* 的 `COUNT=1` 过去报 `dtstart-in-past-count1`，无 BY* 且不跨 DST 转换的简单 `COUNT`/`UNTIL` 耗尽才报 `rrule-no-future-occurrence`，跨 DST 转换的 `COUNT` 规则也保守给非阻断提示。另输出按 DTSTART 自身时区比对的 `dtstart-year-mismatch`（年差 1 且 <24h 跨年宽限，past-count1 照常报）、`dtstart-too-close` 与非阻断 `by-impossible-date`（如 `BYMONTH=2;BYMONTHDAY=30` 在任意年份都无日期，提示可能 `not_future`）。`suggestRRule` 与 `suggestLeadMs`（默认 120,000 ms 即政策 `+1min` 的安全实现；DST 回拨第二轮、缩写时区或 `leadMs` 过小自校验不过时回退 UTC `Z` 并自检）。
  - `index.js`：`relay_handoff_check` 新增可选参数 `rrule`，返回 `gate_ok`（原审批门禁结果）、`rrule_check`、`suggested_rrule`，`ok = gate_ok && rrule_check.ok`（不传 `rrule` 时 `rrule_check` 为 `{ ok: true, skipped: true }`；注意 `ok: false` 可与 `status: 'grant'`/`proof` 并存，排程以 `ok`/`gate_ok` 区分）；门禁通过时的 `next` 改为引导优先原样复制 `suggested_rrule`（自写兜底用 `date '+%Y%m%dT%H%M%S'` 含秒格式并核对年份），rrule 预检失败时逐条列出原因；门禁失败分支 `next` 保持原样。
  - `src/protocol.js`：`relay_due` 第 4 步与每回合 `decision_rule` 第 4 条同步写入「先 `relay_handoff_check`（可传 `rrule`）→ 优先复制 `suggested_rrule`（仅当无法调用预检工具时用 `date '+%Y%m%dT%H%M%S'` 生成含秒时间）并核对年份、`not_future` 先查年份严禁归因 TZID、只按政策重试一次不放大余量」，不再只依赖排程成功后才注入的 `relay_due`。
  - 文档与测试：`docs/SESSION_RELAY_POLICY_2b9998bd.md`、`README.md` / `README.en.md`、`docs/DETAIL.md` 同步；事故报告按复核回执链修订至 **r4**（r2 历史 P2×8 → r3 第一轮代码复核 P1×3+P2×8 → r4 第二轮代码复核 P1×1+P2×4 与观察项收口）；新增 `test/rrule-precheck.test.mjs`，更新 `test/api.test.mjs`、`test/decision.test.mjs`、`test/guard.test.mjs`。
  - 第三轮终审（READY）后收口两处 P2：`by-impossible-date` 的负 `BYMONTHDAY` 上限改用该月闰年最大日（2 月 `-29` 在闰年合法、`-30` 不可能）；无 BY* 规则下 `DTSTART` 晚于 `UNTIL` 时即使 `UNTIL` 尚在未来也判 `rrule-no-future-occurrence`（对齐 DSH `scanWindow` 取 `min(now, UNTIL)`）。

## [0.7.8] - 2026-12-24

### 修复

- **复核方链从「建议」变成「门禁」：审批门禁核对审批记录里的复核方是否在已启用链内（`reviewers.enforce`，默认开）。**
  - 根因（2026-12-23 22:46 的一次接力）：profile 已把 `kimi-a/b/c` 的 `k3.2-flash` 从复核链禁用、只留 `ollama/deepseek-v4.1-flash:1214`，但 `relay_reviewers(action=pick)` 只是帮手——旧会话从未调用它（台账无 `reviewer_pick`），而是按项目自己的 `SESSION_RELAY_POLICY` §5 / `ACCOUNT_DISPATCH_POLICY` §3-8（明文写着「handoff 复核方仍 K3.2 Flash 不变」）派了 `kimi-a/k3.2-flash` 复核子代理，再用项目工具 `session_relay.py approve --reviewer k3.2-flash` 封包；`relay_handoff_check` 与 bootstrap 门禁只校验字节绑定，对 `reviewer` 字段只查非空，于是 `bootstrap_grant` 带着错误的复核方放行。链外复核方之所以能一路通过，是因为插件此前**没有任何一处**拿配置的链去核对实际复核方。
  - `src/reviewers.js`：新增 `checkReviewerChain(reviewer, config)`——名称经 `parseReviewerName` 解析（候选 `id` 精确 → `provider/model` → 整串裸模型名，provider/model 忽略大小写）后须命中已启用候选；裸模型名在命中集**任一**候选启用时通过、命中候选全部禁用时拒绝（带 `provider/model` 只匹配该 provider 候选）；链里没有 → `reviewer-not-in-chain`，命中候选全禁用 → `reviewer-disabled`；链无已启用候选或未传配置 → `enforced: false`（交给字节绑定）。另导出 `parseReviewerName`、`enabledChainLabel`；`list()` 输出新增 `enforce`。
  - `src/handoff-gate.js`：`checkBinding` / `checkApproval` / `evaluateBootstrap` 新增可选 `reviewers` 入参；`enforce !== false` 时审批记录的 `reviewer` 与回执终审块的 `reviewer:` 行（如有）都过链核对，拒绝码 `approval-reviewer-not-in-chain` / `approval-reviewer-disabled`（回执侧链外或禁用为 `review-reviewer-not-in-chain`；消息列出 `relay_reviewers(action=pick)` 的修复路径与「已启用候选：…」，回显 reviewer 截到 120 字符加 `…`）。`parseReceiptVerdict` 另读终审块的 `reviewer:` 行（无则不添加该键，老调用方的 `{ verdict, p0 }` 深比较不受影响）；回执终审块与审批记录指的不是同一个复核方（先按候选解析共享 `id` 判同，否则退回 `{provider, model}` 忽略大小写比较、裸名匹配任一 provider）→ `review-reviewer-mismatch`。
  - `index.js`：bootstrap 门禁与 `relay_handoff_check` 传入 `cfg.reviewers`（turn 1 / step 1 授予与预检核链），`isBootstrapSession` 识别不传 `reviewers`（识别不核链，既有提权与故障转移识别不受改链 / 禁用影响）；预检对四个链拒绝码给出 `next`（区分模型不在链 / 候选已禁用 / 回执复核方不在已启用链内，列出已启用候选并要求用链内候选重做复核、重新 approve）；`relay_reviewers` 的 `pick` 提示在 `enforce` 开时写明审批记录与回执的 `reviewer` 必须写该候选；`/state.reviewers` 新增 `enforce`。
  - `src/protocol.js`：接力提醒（`reviewerEnforce` 开时）写明「审批门禁只接受链内已启用候选，拿干活模型复核不会换来提权」；门禁拒绝通知的硬性要求加入复核方链规则。
  - `src/config.js` / 面板 `client.js`：`reviewers.enforce`（默认 `true`，严格布尔，`reviewers.enforce:not_boolean`）；复核方卡片新增「链外复核方拒绝提权 / Refuse off-chain reviewers」开关，随 `reviewers` 组保存。
  - 文档：`README.md` / `README.en.md` / `docs/DETAIL.md` 写明链的约束力、四个拒绝码、`enforce` 的退出口径，并在已知限制里如实注明：门禁约束的是审批记录与回执里**写的**复核方（决定一次复核能否换来提权），拦不住会话先用链外模型跑一遍复核再重做。

### 测试

- `test/config.test.mjs`：`reviewers.enforce` 默认 / 严格布尔 / 两种返回路径都带该字段；`test/reviewers.test.mjs`：`checkReviewerChain` / `parseReviewerName` 以用户 2026-12-24 的真实链（K3.2 Flash 三账号禁用 + DeepSeek 启用）覆盖禁用 / 链外 / 裸名 / 自定义 `id`（`id === text` 精确分支及优先级）/ 含 `/` 裸模型名 / 大小写不敏感 / `enabledChainLabel` / 单账号启用 / 无链 / `enforce: false`，`pick` 提示随 `enforce` 变化、`list` 回报标志；`test/handoff-gate.test.mjs`：`checkApproval` / `evaluateBootstrap` 过链（含 2026-12-23 那张 `k3.2-flash` 审批被拒、DeepSeek 两种拼写放行、同模型异 provider 仍链外、裸审批配链外或禁用回执拒绝、自定义 id 与 `provider/model` 互通、含 `/` 模型裸名、大小写不敏感、120 字符截断、无链 / `enforce: false` 不 enforced）、终审块 `reviewer:` 行读取与一致性；`test/bootstrap.test.mjs`：门禁对 K3.2 审批 deny（台账码 `approval-reviewer-disabled`、无 `bootstrap_grant`、通知含链规则与已启用候选）、链内重审 grant、`enforce: false` 放行且非链拒绝通知不含链硬性要求、授权后禁用复核方并**重挂**仍识别 `bootstrapSession` 与故障转移而新 turn-1 投递拒提权；`test/api.test.mjs`：`relay_handoff_check` 的链提示（区分「不在链」「候选已禁用」与回执链外提示）与 `/state.reviewers.enforce` 经 HTTP 配置往返；`test/decision.test.mjs`：`reviewerEnforce` 开 / 关时 `relay_due` 与门禁通知的链规则句断言；`test/client.test.mjs`：开关渲染 / 保存 / 英文标签 / 旧版无字段视为开。

### 复核修订（DeepSeek R1 → R2）

针对独立复核回执 `docs/relay/REVIEWER_CHAIN_GATE_0.7.8_DS_REVIEW.md`（结论 `CHANGES_REQUESTED`，P0×1 / P1×3 / P2×4）逐项修订：

- **P0-1（回执终审块复核方也过链）**：`checkBinding` 在 `chainEnforced` 且回执终审块带非空 `reviewer` 时另调 `checkReviewerChain`——链外或已禁用均拒绝并追加新码 `review-reviewer-not-in-chain`（消息区分「不在当前复核方链中」与「在复核方链中已被禁用」，末尾附「已启用候选：…」），修复「审批写裸模型名 + 回执写链外 provider 或禁用账号」漏检；保留 `sameReviewer` 一致性检查（`review-reviewer-mismatch`）。`relay_handoff_check` 为该码新增 `next`（列已启用候选、要求回执与审批记录写同一个链内候选后重新 approve）。
- **P1-1（名称解析统一）**：`src/reviewers.js` 新增导出 `parseReviewerName(text, candidates)`，按 ① 候选 `id === text` 精确 → ② 首个 `/` 切 `provider/model`（大小写不敏感）→ ③ ② 为空或无 `/` 时整串当 model（大小写不敏感，覆盖含 `/` 的模型 id）解析；`checkReviewerChain` 与 `sameReviewer(left, right, candidates)` 共用。`sameReviewer` 在两侧都解析到候选时按共享候选 `id` 判同，否则退回 `{provider, model}` 比较；`checkBinding` 传 `normalizeCandidates(reviewers)`，使自定义 `id`（如 `primary`）与 `provider/model` 互通、含 `/` 裸模型名与大小写差异不再误判。
- **P1-2（门禁通知与 `enforce` 一致、列已启用候选）**：`buildHandoffGateMessage` 新增 `reviewerEnforce = true` 入参，仅开启时输出链硬性要求句；`index.js` 传入 `cfg.reviewers.enforce !== false`。新增导出 `enabledChainLabel(config)`，两个 `approval-reviewer-*` 码与新码 `review-reviewer-not-in-chain` 的消息末尾都追加「已启用候选：…」（无则「无」），门禁通知与预检均列出候选，与 README 宣称一致。
- **P1-3（链核对只管授予、不管识别）**：`isBootstrapSession` 的两处 `verifyBootstrap` 去掉 `reviewers` 入参（恢复 0.7.7 字节绑定识别语义；`verifyBootstrap` 保留可选 `reviewers` 参数供授予 / 预检使用）。链核对只在 turn 1 / step 1 授予时生效；0.7.7 凭链外复核提权的、被链拒绝未提权的、以及授权后复核方被禁用的会话，字节绑定完整时重挂 / 重启后仍被识别为 bootstrap 会话、保留自动故障转移与 `relay_status.bootstrapSession`，已授权限不回滚。
- **P2-1（DETAIL 补齐与措辞收窄）**：`docs/DETAIL.md` 中英两段补四个拒绝码、`enforce: false` 退出口径、「约束的是记录 / 回执里写的复核方」已知限制及 bootstrap 链核对门槛；L17 改为「记录或回执写明链外 / 已禁用复核方的封包会被拦下」，故障转移条目改为「与 surface 路径同一套证明（授予时另核链；识别不核链）」。
- **P2-2（测试修正与补齐）**：修正原「同模型异 provider」误标用例为 `ollama/k3.2-flash`（回执）对 `kimi-a/k3.2-flash`（审批，两边带 provider）；修正自定义 id 用例真正走 `id === text`；补 P0-1 四用例、P1-1 解析用例、P1-2 通知文案与 `decision.test.mjs` 开关断言、P1-3 禁用重挂识别 + 新投递拒提权用例。
- **P2-3（预检提示措辞）**：`relay_handoff_check` 对 `approval-reviewer-disabled` 的 `next` 改说「候选已禁用」而非「不在链」（`approval-reviewer-not-in-chain` 仍说「不在当前复核方链」）；README 中英把 disabled 口径写明为「该写法命中的候选全部禁用（带 provider 的禁用账号即使同模型另有启用候选也拒）」。
- **P2-4（回显截断与大小写统一）**：`src/handoff-gate.js` 所有把审批 / 回执 `reviewer` 回显进原因消息处统一截到 120 字符加 `…`（provider/model 匹配大小写不敏感已随 P1-1 统一）。

#### R2（READY，P2×4）→ R3

针对 R2 回执 `docs/relay/REVIEWER_CHAIN_GATE_0.7.8_DS_REVIEW_R2.md`（结论 `READY`，P0×0 / P1×0 / P2×4）：

- **P2-1（多因并存时链提示不被挤掉）**：`relay_handoff_check` 的 `next` 先在 `result.reasons` 中按 `approval-reviewer-not-in-chain` → `approval-reviewer-disabled` → `review-reviewer-not-in-chain` → `review-reviewer-mismatch` 顺序找链码，命中则用对应链提示，无链码才退回首码分支；`buildHandoffGateMessage` 展示前对 `reasons` 做稳定排序把链码排前，再按前 3 条显示（「另有 N 项」计数不变）。补预检多因并存 `next` 断言与通知 5 条 reasons 截断断言；另补齐 P2-2 两面测试（见下）。
- **P2-2（P1-3 裁决两面断言补齐）**：`test/bootstrap.test.mjs` 新增两例——① `surface` 带投递的新 turn-1 会话被链拒绝（`fullAccess` 0 次、`handoff_seen{gate:'deny'}`、无 `bootstrap_grant`）后，`relay_status.bootstrapSession` 仍为 `true`、`permissionPreset` 保持默认，路由失败仍故障转移且不附带提权；② `enforce:false` 下凭禁用复核方 `k3.2-flash` 提权后同配置重挂，仍识别 `bootstrapSession`、保留已授权限且路由失败仍故障转移。
- **已知遗留（本轮不修）**：**P2-3**——库函数（`checkApproval` / `checkBinding` / `evaluateBootstrap` / `verifyBootstrap`）若被直接调用并传候选数组或空对象 `{}` 作为 `reviewers`，链核对会静默跳过（生产路径均传校验过的 `cfg.reviewers` 对象，不受影响）；**P2-4**——候选 `id` 精确匹配优先于忽略大小写的 provider/model 匹配，仅大小写不同的候选（如 `a/m` 启用与 `a/M` 禁用）可能让禁用候选遮蔽启用候选，且自定义 `id` 大小写错写只报普通链外 / 不一致（精确 `id` 区分大小写已在 README 注明，未发现误放行）。

## [0.7.7] - 2026-12-24

### 修复

- **禁止压缩守卫复核遗留五项（P2×2 + P3×3，`index.js`）**：
  - **域内包装失败保留当次真实原因（P2-1）**：`ensureCompactionWrap(engine, realm = 'host')` 由返回布尔改为返回 `{ ok, reason }`（成功 `{ ok: true, reason: null }`；失败 `reason` 为该次尝试自己的原因——入参或宿主 `ctx.get('compaction', false)` 为空才为 `'engine-unavailable'`，否则为 `detail.failed` 的逐方法 `name: message` 汇总或抛错的 `error.message`，无方法可替换时 `'no-method-replaced'`；统一截到 200 字符以符合台账标量上限，保证 `meta.reason` / `meta.error` 与 `detail.lastError` 完全同值）。删除模块级共享变量 `lastWrapFailure`；`healHostCompaction` 不再写入或覆盖域内原因（宿主平面结果只写 `detail.host`）；`reportHealFailed(agent, realm, reason)` 改为显式接收原因（`healCompactionGuard` 域内包装失败处传 `attempt.reason`，三级解析全空处仍传 `'engine-unavailable'`）。`ctx.inject` 回调与 `internal/service` 钩子同步改用 `.ok` 判断。
  - **按 cordis fiber 状态的实例清扫、同 realm 自解析替换与 LOADING 提前包装（P2-2 + 二轮复核 A/B/C）**：`resolveAgentEngine` 路径 (a) 接受提供方 fiber `state` 为 **`2`（ACTIVE）或 `1`（LOADING）或非数值**且至少有一个压缩方法的实例（LOADING 必然走向 ACTIVE 且构造器已注册引擎钩子，提前包装才能覆盖 ACTIVE 前窗口；`0`/`3`/`4`/`5` 拒绝）。`healCompactionGuard` 开头（解析之前）依次做两步维护：①清扫 `state` 为 **`0` / `3` / `4`**（卸载完成后的 PENDING 失活态 / FAILED / DISPOSED，监听器 disposer 已执行）的已包装实例，`markLost('service-disposed', inst, record.realm)` 还原并遗忘；`1` LOADING、`2` ACTIVE 与 `5` UNLOADING **不清扫**——`5` 期间 `_unload()` 仍在逐个 await disposer、旧监听器可能仍在事件链上，保持旧实例包装直到卸载完成（随后进入 `0`/`3`/`4` 被清扫）。②**同 realm 自解析替换探测**（不做跨实例身份记忆）：对 `liveInstances` 中 `state` 为 `2`（或非数值）的实例 `inst` 在整体 try/catch 里探测 `current = unwrapTraceable(inst.ctx.get('compaction', false))`（`ctx.get` 非函数或抛错跳过），当 `current` 为非 null 对象且 `!== inst` 时 `markLost('service-replaced', inst, record.realm)`——覆盖同 fiber `restart()` 后 O 与 N 共享 `inst.ctx`、store 槽已换导致旧包装永远滞留的问题（N 若冻结不可包，O 已退役，`engine`/`engines` 归零），而多代 generation 并存时各自 `inst.ctx` 在各自 `isolate` 子树、`get` 返回各自实例自己，不误退役（`1`/`5` 窗口不探测）。同时保留**宿主平面 `hostTarget` 单槽** `service-replaced` 判断并在宿主分支更新 `hostTarget`（`markLost` 对已遗忘实例为 no-op 不双写）。退役若使 `liveInstances` 归零则按 `lossOpen` 口径在下一成功新包装计 `healed` +1。包装记录带 `record.realm`；`markLost` 的 `lost` 行 `meta.realm` 用传入 realm，`lost` 行仍为引擎级、不带会话归属。
  - **卸载 `lost{dispose}` 行的 `meta.realm` 口径**：`dispose()` 按卸载前 `liveWraps` 中存活记录的 realm 集合写 `meta.realm`——同属一个 realm 时写该 realm（如 `'preset'` / `'host'` / `'agent'`），跨多个 realm 时省略 `meta.realm`（表示全局卸载而非某一 realm 掉线）。
  - **`healed` 只计守卫掉线后的恢复（P3-3）**：新增挂载内状态 `let lossOpen = false`——`markLost` 在遗忘存活实例后**仅当 `liveInstances.size === 0`**（守卫层面已无任何已包装实例、真正掉线）时置 `true`；`ensureCompactionWrap` 新包装成功且 `lossOpen` 为 `true` 时 `detail.healed += 1` 并置回 `false`。`healed` 口径即「守卫掉线（无任何已包装实例）后重新包装成功的次数」，首次附着与部分实例替换/清扫均不计。删除 `healCompactionGuard` 里的 `healedBefore` 补偿与 `ensureCompactionWrap` 里基于 `detail.lostAt !== null` 的递增；`detail.lostAt` / `lostReason` 保留最近一次丢失诊断不清零。
  - **`armed` 行不再携带上一步 `error`（P3-4）**：`recordCompactionGuard` 只在 `state === 'failed'` 时附带 `meta.error`；`healCompactionGuard` 与 `healHostCompaction` 在写 `armed` 行之前先把 `detail.lastError` 清为 `null`（`lastError` 仍仅由 `reportHealFailed` 赋非空值）。
  - **文档同步**：`README.md` / `README.en.md` / `docs/DETAIL.md` 写明每个在役 generation 一份引擎实例（重注册多代可并存各自保持包装，而非每 preset 定义仅一代）、`0`/`3`/`4` 清扫与 `1`/`5` 不清扫及 `5` 保活原因、LOADING（`state` 1）接受并提前包装、同 fiber 重载经同 realm 自解析检测退役为 `service-replaced`、`lost` 行 `meta.realm` 与 `dispose` 省略口径、`meta.error` 仅 `failed` 与 `healed` 掉线恢复口径；事故报告 `docs/relay/INCIDENT_20261223_compaction_guard_lost_9db56b9c.md` §5 第 1 条更正为隔离域下 `inject: 'pending'` + `detail.host: 'engine-unavailable'` 属正常值，判断守卫看 `engine` / `engines` / `detail.realm`，`detail.lastError` 非空才表示当前命中 agent 未受保护。

### 测试

- 既有 `test/compaction-cordis.test.mjs` 用例 1/3/4/7/8/9 的 `healed` 断言同步收紧为首次附着 `0`、丢失恢复后 `1`，第 12–25 个 cordis 用例与 `test/compaction.test.mjs` 状态边界用例覆盖上述全部行为（含冻结 preset 域内原因保留、`service-disposed` 的 `meta.realm`、回退 (b) 活旧实例保持包装且卸载完成后才清扫、丢失→失败→重装后 `armed` 无 `meta.error`、同一 presetId 两代实例并存交替步进零 `lost`/零新增 `armed` 且两个 agent 压缩都被拦、部分丢失不计 `healed`、真实 cordis state 1 保持包装与 state 4 清扫、`0`/`3`/`4` 清扫而 `1`/`2`/`5` 保留、卸载 `lost{dispose}` 单 realm 带 `meta.realm` / 多 realm 省略、preset 域 state 1 LOADING 提前包装拦 390k 且 0 `failed`、state 5 UNLOADING `restart()` 中途保持包装拦 390k、同 fiber `await restart()` 经自解析 `service-replaced` 替换与新实例冻结后的真实 `failed` 原因）。

## [0.7.6] - 2026-12-24

### 修复

- **禁止压缩守卫自愈：不再因 `ctx.inject` 子 fiber 失效而静默断线，也不再在规则第 5 条里把断线归咎于「当前宿主未接入压缩引擎」。**
  - 根因（cordis 4.2.0）：`ctx.inject(['compaction'], cb)` 在独立子 fiber 中运行，回调一旦抛错该子 fiber 永久停在 `FAILED` 不再重跑；子 fiber 被卸载或依赖断供时包装被 `effect` 清理还原，而插件主 fiber 继续运行——此前主状态里 `compaction.block` 仍为 `true`，命中工作区的会话却已裸奔。
  - `index.js`：
    - `ctx.inject` 回调永不向外抛错：`detail.inject` 记为 `'called'`（进入即记；外层调用抛错也兜底记 `'threw'`），回调体 try/catch 包住，异常写 `detail.lastError` 并告警，绝不把异常扔回 cordis 导致子 fiber `FAILED`。`cCtx.effect` 清理时先 `record.restore()`（内部 `delete` 已包 try/catch，冻结引擎也不抛），再在 `finally` 中 `markLost('inject-cleanup')`（记录 `lostAt` / `lostReason`，清 `engine` / `methods` / `level = null`）并落 `compaction_guard{state:'lost'}`；回调开头 `if (disposed) return`；回调重跑且原先已就位、本次包装失败时走 `markLost('inject-reload')` 留 `lost` 行。
    - 新增 `ctx.on('internal/service', ...)` 监听 `compaction` 服务变化（值非 `undefined` 即 `ensureCompactionWrap(value)` 尝试重包并记 `armed`、`trigger: 'internal/service'`；值为 `undefined` 表示服务注销，调 `markLost('service-unset')`）。监听回调内部同样吞错告警，不通过 cordis `emit` 的聚合异常干扰引擎 fiber 状态迁移。
    - 新增 `ensureCompactionWrap(engine?)`：不依赖 `ctx.inject` 子 fiber——直接用入参引擎实例或 `ctx.get('compaction', false)`（非 strict，容忍 traceable 代理并在 `wrapCompaction` 内经 `cordis.original` 解包）即时包装；按实例（`WeakMap` `wrapped` + `liveInstances` / `liveWraps`）判重并登记：已包装实例幂等返回 `true`，新实例包装成功置 `compactionWrap.engine = true`（至少包了一个实例）、`compactionWrap.engines = liveInstances.size`、`level: 'instance'`、不直接写 `lastError`，实例从丢失后恢复时 `detail.healed += 1`；失败原因暂存局部变量，仅在 `reportHealFailed` 确认命中会话未受保护时写入 `detail.lastError`（无引擎 `'engine-unavailable'`，部分/全部方法未包住则汇总 `detail.failed` 中各方法的 `name: message`），宿主平面结果另记 `detail.host`（`armed` / `engine-unavailable` / `inject-pending`，初始 `null`）。不注册 cordis effect，包装记录统一进挂载级 `liveWraps`，由 `dispose()` 统一还原，并在卸载时 `markLost('dispose')`。
    - 以 `ctx.on(name, async (payload, next) => { ... healCompactionGuard(payload?.agent) ... return next() }, true)` 为 `agent/pre-step` 与 `agent/request-error`（宿主溢出恢复也会调 `compactIfNeeded`）各注册一个 **prepend 在宿主所有监听器之前**的只做自愈透明钩子（compaction-basic 先于本插件挂载、监听器排在前面；钩子 try/catch 包住自愈、绝不改 `payload` 或结果、只调一次 `next()`），保证后端监听器调压缩前已重包；主监听器开头保留内联 `healCompactionGuard` 兜底（就位时为空操作），`internal/service` 仍覆盖引擎重载。**解析顺序**（抽出 `resolveAgentEngine(agent)` 供 `healCompactionGuard` 与 `compactionEnforcedFor(agent)` 共用）：(a) 先 `ctx.get('agentPresets', false).serviceFor(agent, 'compaction')`——DSH Web 组合禁用宿主平面 `compaction-basic`、在各 preset 内以 `isolate: { compaction: true }` 挂载压缩栈，且 `agent.ctx` 由 dsh-scope `bindScopeParent` 父键链（非 cordis isolate 继承）挂到 preset 代，`agent.ctx.get('compaction')` 在真实 DSH 上为 `undefined`；只接受 `serviceFor` 返回值非空、提供方 fiber ACTIVE（`unwrapTraceable(svc).ctx?.fiber?.state === 2` 或 `state` 非数值）且至少有一个压缩方法的实例（记 `meta.realm: 'preset'`）；(b) 回退 `agent?.ctx?.get?.('compaction', false)`（`meta.realm: 'agent'`）；(c) 回退宿主 `ctx.get('compaction', false)`（`meta.realm: 'host'`，宿主 `ctx.inject` / `internal/service` 钩子保留）。每次 `detail.realm` 记为武装该 agent 引擎的 realm（无则 `null`）；非 `host` 解析同时仍尝试补齐不同的宿主平面实例，`service-replaced` 仅对宿主平面实例判断。规则第 5 条 `compactionEnforced` 改用 `compactionEnforcedFor(agent)`（按该 agent 解析到的实例是否已包装，回退宿主实例）。未就位时仅当 `compaction.block` 开启且 `!disposed` 时触发；失败且当前 agent 确为守卫承诺保护的非排除命中会话（`compactionGuardOf(agent) !== null`）时记 `failed`（key `compaction_guard#failed#<sessionId>#<reason>`，按会话 × 原因去重：每个会话 × 每种原因只写一行（每个挂载每种原因告警一次）），下一步自动重试。
    - `wrapCompaction` 每次调用自增 `detail.attempts`、刷新 `detail.lastAt`、清空 `detail.failed`；非函数方法记 `{ name, message: 'not-a-function' }`，`Object.defineProperty` 抛错（如冻结实例）记 `{ name, message: String(error?.message ?? error) }`，`methods` 为空仍返回 `null`（不在冻结实例上写 Symbol 属性）。重复包装先还原旧记录时同步从 `liveWraps` 移除旧记录，避免残留。
    - `relay_status.compaction` 与 `/state` 的 `compaction` 在 `{ block, engine, methods }` 之外新增 `engines`（已包装实例数）与 `detail`（含 `host` / `realm` / `inject` / `attempts` / `lastAt` / `lastError` / `level` / `failed` / `healed` / `lostAt` / `lostReason`，数组与对象拷贝返回，外部改不动内部状态）；`detail.host` 报宿主平面结果，`detail.lastError` 只在当前 agent 未受保护时非空（仅 `reportHealFailed` 写入），`detail.realm` 记录武装当前 agent 引擎的 realm（`preset` / `agent` / `host`）。
  - `src/protocol.js` 规则第 5 条：守卫开启但未就位时的措辞由「插件设置已开启拦截，但当前宿主未接入压缩引擎，模型不得自行触发任何压缩」改为「插件设置已开启拦截，拦截器正在自动重接，模型不得自行触发任何压缩」（守卫已就位仍写「DSH 的自动压缩已被插件拦截」）。
  - 面板 `client.js`：概览在 `state.compaction` 存在时显示禁止压缩守卫状态（`engine: true (engines: N)` 或 `engine: false — <lastError ?? lostReason ?? inject>`），台账新增「拦截守卫 / Compaction guard」类型、筛选与 `lost` / `failed` / `armed` 中英详情。

### 新增

- 台账新增 `compaction_guard` 事件类型（`src/stats.js` `EVENT_KINDS`）：记录守卫生命周期行——`meta.state` 为 `lost`（`meta.reason`：`inject-cleanup` / `service-unset` / `dispose` / `inject-reload` / `service-replaced`）、`armed`（`meta.trigger`：`inject` / `internal/service` / `pre-step` / `request-error`）或 `failed`（`meta.reason` / `meta.error` 为未就位原因），并带 `inject` / `attempts` / `level` / `realm`（`preset` / `agent` / `host`）等标量诊断 `meta`；`armed` / `lost` 键含时间与单调序号不会被去重，`failed` 按 `compaction_guard#failed#<sessionId|global>#<reason>` 去重；带 agent 且命中守卫时附 `sessionId` / `cwd` / `workspaceId` / 路由，否则不伪造会话归属。`totals` 新增 `compactionGuardLost`（`state === 'lost'`，仅全局，`lost` 为引擎级行不挂会话）计数，会话行与 `totals` 新增 `compactionGuardFailed`（`state === 'failed'`）计数（旧 `sessions.json` 缺字段从 0 起算）。台账写入全程 try/catch 只告警一次、绝不抛出。

### 测试

- 新增 `test/compaction-cordis.test.mjs`：在纯 Node 中运行**真实 Cordis 4.2.0**（`@deepseek-ai/cordis` 及其唯一运行时依赖 `@deepseek-ai/cosmokit` 1.10.0 原始 `lib/index.js` / `package.json` / `LICENSE` 内嵌于 `test/vendor/node_modules/`；另内嵌 `@deepseek-ai/dsh-scope` 0.3.0-rc.2（`lib/index.js` / `package.json` / `LICENSE` 原样复制，MIT，Copyright (c) 2026 DeepSeek），三者均仅测试使用、不进入 `package.json` `files` 发布包，`THIRD_PARTY_NOTICES.md` 附声明，`.gitignore` 对 `test/vendor/node_modules/` 显式放行）。十一个用例覆盖（其中第 9 个用例用内嵌真实 `@deepseek-ai/dsh-scope` 按 DSH 真实拓扑建 preset scope 与 agent scope（`bindScopeParent` 关联，`agent.ctx.get('compaction')` 为 `undefined`、宿主注入子 fiber 停在 state 0 `pending`，`agentPresets.serviceFor` 按 `withinFiber` 扫 `reflect.store`）：第一个 agent 390k 一步原方法 0 次执行、写 `compaction_blocked` 与 `armed{trigger:'pre-step', realm:'preset'}`、规则文案为「已被插件拦截」、`engines === 1`、`detail.realm === 'preset'`、`detail.lastError === null`、`detail.host === 'engine-unavailable'`，第二个 preset 在第二个 agent 首步再包一份、`engines === 2`；第 10 个用例覆盖回退 (b) `agent.ctx.get` 路径；第 11 个用例覆盖 `serviceFor` 返回已销毁 provider（fiber state ≠ 2）不包装且只记一条 `failed{realm:'preset'}`；其中两个用例采用**生产监听顺序**：先装引擎并注册其 `pre-step` / `request-error` 钩子再挂插件，销毁注入子 fiber 后在 390,000 压力下一步原 `compactIfNeeded` 0 次执行且记 `compaction_blocked` 与 `armed{pre-step}`，以及 `CONTEXT_WINDOW_EXCEEDED` 的 `request-error` 溢出压缩被拦、自愈记 `armed{trigger: 'request-error'}` 且下游 `next()` 恰好一次）：引擎先于插件、插件先于引擎（`internal/service` 就位）、引擎卸载换新实例（`lost` → `armed`、旧实例还原、新实例被包）、仅销毁 `compaction` `inject` 子 fiber 后下一次 `agent/pre-step` 自愈、冻结实例三方法进 `detail.failed` 且两次失败步间只记一条 `failed`、引擎自带 `preStepHook` 在 390,000（阈值 380,928）触发时原方法体一次未跑且记 `compaction_blocked`、低于阈值（120,000）原方法正常放行。既有 `compaction` / `stats` / `api` / `client` / `guard` / `host-wiring` 测试同步更新并补齐 `detail`、`compaction_guard` 计数与概览展示断言。

## [0.7.5] - 2026-12-23

### 新增

- **命中工作区的会话不再自动压缩：DSH 的三条压缩路径全部拦下，完整上下文保留到接力线并写 handoff**（用户 2026-12-22 指令「会话接力工作区范围内的所有 session 都不允许压缩，只允许 handoff」；线上 `session-9db56b9c…`，the-problem-of-pain-v2）。该会话 10:40:58 上下文 381k，10:44:23 在 turn 39 的步间被 `dsh-compaction-basic` 自动压缩（`compaction/summary`，`shadowedRange {start: 1574, end: 2323}`，约 151k tokens），压力落回 136k，之后一路工作到 155k——软线 430k / 硬线 450k 再也没有到过，`relay_due` 一次都没注入，台账里该会话没有 `relay_due` 行。根因不在插件阈值，而在 DSH 自己的压缩线：`compaction-basic` 的压力阈值是 `min(contextWindow × thresholdRatio, contextWindow − 输出预留 − headroomTokens)`，本机 glm-5.4 适配器 `contextWindow: 512000` / `maxTokens: 65536`，默认 `thresholdRatio 0.8` / `headroomTokens 65536` → `min(409,600, 380,928)` = **380,928**，比插件软线还低 49k；只要会话逼近这条线，DSH 就在下一个步间压缩，接力永远轮不到。政策文档里「不得用上下文压缩代替接力」此前只是对 lead 的要求，机器层面没有任何拦截。
  - `src/config.js`：新增配置组 `compaction: { block: true }`（默认开启，与用户指令一致）。`validateConfig` / `sanitizeConfig` / `validateAndMerge` 同步：非对象 → `compaction:invalid_type`，`block` 非布尔 → `compaction.block:not_boolean`，未知字段告警后丢弃；原生 schema 以 volatile 顶层组 `compaction` 暴露给配置编辑器。
  - `index.js` 新增「禁止压缩」守卫：通过 `ctx.inject(['compaction'], …)`（与 `webServer` 同一可选服务模式，引擎先于 / 晚于插件加载都能接上，引擎重载时恢复旧包装再包新的）拿到压缩引擎实例（先经 `Symbol.for('cordis.original')` 解开 cordis traceable 代理，包装落在实例上——后端的 `this.<method>` 查找才命中最外层），包住三处——公开的 `compactIfNeeded(agent, trigger, signal)`（步间压力 `'pressure'` 与供应商拒绝后的溢出恢复 `'context-overflow'` 都走它，连带它内部的 tool-result 剪枝一并拦下）、后端私有、被 `agent/pre-step` 模型切换分支直接调用的 `compactPressure(agent, header, signal, requireBelowThreshold)`（路由故障转移 A → B 就是这样的切换；若不拦，切换时压力在线上就会压缩，压不下去还会抛 `MODEL_SWITCH_COMPACTION_FAILED` 让故障转移失败），以及所有真实压缩的汇点 `compactRegion(start, end, agent, signal)`（兜住后端将来不经上述入口直接压缩的路径，记为 `region`）。包装用 `Object.defineProperty`，冻结的引擎拒包时告警一次并如实报 `engine: false`；包装幂等：实例上以全局 `Symbol.for('dsh-session-relay.compaction.wrap')` 记录 `{ methods, restore }`，重新挂载先 `restore()` 再包，绝不叠第二层；`ctx.effect` 的 disposer 把原型方法 / 自有属性按原描述符各自还原。后端没有 `compactPressure` 时只包公开入口与汇点并告警一次（`relay_status.compaction.methods` 如实报出）。**手动 `/compact` 不在拦截范围**：那是用户亲手下的命令，作为逃生口保留（模型没有可调用的压缩工具）。
  - **守卫只拦 DSH 真正要压缩的那一次**（复核 R1 P1-1）。DSH 的 `agent/pre-step` 每一步都无条件调用 `compactIfNeeded('pressure')`、每次模型切换都无条件调用 `compactPressure`，而「压力是否到线」的判断在原方法**内部**。包装器复算后端自己的阈值算术（`wouldBackendCompact`：`engine.config` 的 `thresholdRatio` / `headroomTokens`（含 `modelPolicies` 按路由的覆盖，缺省取 0.8 / 65536）+ `ctx.llm.resolveModelInfo` 的 `contextWindow` / `defaultMaxTokens` + `requestHeader().config.maxTokens` → `floor(min(窗口 × 比例, 窗口 − 输出预留 − headroom))`，与 `compactPressure` 同式），比较量也与后端相同——`tokenMeter.measure(session, header).totalTokens`，而非上一次 prompt 的滞后压力（复核 R2 P1-1）：**未到**后端阈值时原样放行，让 DSH 自己的 `null` 流回去、不记台账；**到了**才答 `null` 并记一条。`context-overflow` 由供应商拒绝请求为证，不看压力直接拦并记。模型容量读不到（无 adapter / 无 `contextWindow` / 压力不可知）时 fail-closed：照拦照记，`meta.threshold` 缺省。守卫按**当前配置**判定：插件启用、`compaction.block` 开启、非被排除的子代理、会话 cwd 命中某条工作区规则；其余会话原样到达原方法（参数与 receiver 不变）。
  - 台账新增 `compaction_blocked` 类型（`src/stats.js` `EVENT_KINDS`）：每个会话 × 触发方式只落一条（键 `compaction_blocked#<session>#<trigger>`，`append` 按键去重，压力线上停留一百步也只写一行），带首次拦截时的 `pressureTokens` 与当前路由 `provider` / `model`，`meta.trigger`（`pressure` / `context-overflow` / `model-switch` / `region`）与 `meta.threshold`（后端阈值，溢出与容量未知时缺省）。会话行与 `totals` 新增 `compactionBlocked`（旧索引缺字段从 0 起算）。台账读写失败只告警一次、绝不向调用方抛出（复核 R1 P1-2：模型切换路径把 `compactPressure` 的任何异常都包装成 `MODEL_SWITCH_COMPACTION_FAILED`，一个读错的 `events.jsonl` 不能让故障转移失败）。面板台账新增「拦截压缩」类型、筛选与详情（中英同步）。
  - **接力线按模型消息预算封顶**（复核 R1 P1-3）。禁止压缩后硬线之上再没有溢出恢复，而默认硬线 450k / 紧急线 480k 都高于 glm-5.4 的消息预算 446,464（512k − 65,536 输出预留）：一个在 ~446k 继续工作的会话会在 `relay_due` 注入之前就被供应商以超窗拒绝。`compaction.block` 开启时，步间守卫用与后端同式的 `messageBudgetOf`（`resolveModelInfo` 的窗口 − `maxTokens` / `defaultMaxTokens`）读出预算，`relay_due` 的触发线取 `min(硬线, 预算)`（**已由下文 K3.2 P1-1 更新为 `min(硬线, 预算 − 65,536 余量)`**），**判定量是后端同式的 `measure(session, header).totalTokens`（下次请求的预计量，含上次输出与本步输入），不是上一次 prompt 的滞后压力**（复核 R2 P1-2：封顶是为请求本身留空间，用滞后数字会让 handoff 那一步照样超预算）；`measure` 不可用时退回压力数字。触发时通知里多一段说明「已按预算提前触发，溢出恢复不可用，本步只做交接」，台账 `relay_due` 行带 `budgetTokens` / `relayLineTokens` 与 `meta.budgetCapped`。`relay_status` 的 `state` 按生效线（封顶后的值）判定，并报 `relayLineTokens` / `projectedTokens`；`relay_status.budget` **按本会话现算**（复核 R2 P3：不是挂载级的陈旧发现），`/state.budget` 报最近一次命中步的发现，形如 `{ budget, over: { hard?, emergency? } }`（**K3.2 后为 `{ budget, reserve, line, over }`，且仅在确有封顶时产生**），三条线都在封顶线内时为 `null`；预算读不到时按配置线，不猜。边界为「配置线高于封顶线即封顶；配置线等于封顶线则按配置线、不算封顶」（**已由 K3.2 更新**，原「≥ 预算即封顶」作废）。`compaction.block` 关闭时不读预算、行为与之前完全一致。
  - `relay_status` 与 `/state` 新增 `compaction: { block, engine, methods }`：开关、是否接到了压缩引擎、当前包住了哪些入口；`relay_status` 工具描述注明命中工作区的会话不会被自动压缩，到线后必须 handoff。设置面板「高级」新增开关「禁止上下文压缩（只允许 handoff）」。
  - **每回合规则写明「禁止压缩」**（用户 2026-12-23 问「有没有文字体现」后的补充）：此前新规则只落在政策文档、`relay_status` 描述、到线通知与设置开关里，而模型**每回合**都读到的 `[DSH-RELAY-DECISION] 工作区决策约束` 一个字没提——到线之前 lead 可能自己用摘要 / 子代理代记「省上下文」，违背指令精神。现在 `buildDecisionRuleMessage` 在 `compaction.block` 开启时多注入第 5 条：「禁止上下文压缩：本工作区的会话不允许压缩（DSH 的自动压缩已被插件拦截），只允许到接力线后写 handoff 交给新会话；不得用摘要、子代理代记、删减历史等方式变相压缩上下文来延长本会话。」守卫关闭时该条不出现；括号内的「已被插件拦截」**自 K3.2 起仅在压缩引擎确已接入并包上（`compactionWrap.engine`）时出现**，否则改写为「插件设置已开启拦截，但当前宿主未接入压缩引擎，模型不得自行触发任何压缩」（规则不宣称未在执行的拦截）；规则仍每回合首步注入一次、按 `relay-meta` 去重。README / README.en / DETAIL 的决策约束节同步。
  - **预算封顶留余量、按目标模型读预算**（复核 K3.2 P1-1 / P1-2）。此前封顶线取 `min(硬线, 预算)`（glm-5.4 下 446,464）且零余量，而 `measure` 量的是上一步结束时的 surface——不含本步输入、也不含到线注入的通知本身——带 `relay_due` 的那次请求会在模型读到通知前就被供应商以超窗拒绝，而溢出恢复已被拦下。现在生效线为 `min(硬线, 预算 − 余量)`，余量默认 65,536（`BUDGET_RESERVE_TOKENS`，与后端自己的 `headroomTokens` 同量级；glm-5.4 下生效线 380,928），通知写明「已按预算留出 65,536 tokens 余量后、以 380,928 提前触发——余量是给本步输入与这条通知本身留的」；`relay_due` 行与 `relay_status.budget` / `/state.budget` 的发现改为 `{ budget, reserve, line, over }`，且只在确有封顶时产生（4M 窗口的路由不再因紧急线高于硬线而误报）。预算改按**目标模型**读：新增 `targetHeaderOf(agent, payload.modelSelection)`，与后端 `switchedHeader` 同式（删 `reasoningEffort` 缺省项、`adapterDefaults.maxTokens === true` 时删 `maxTokens`、删 `adapterDefaults`），本步切换到更小窗口的路由（如 1M → glm-5.4）那一步就按目标预算封顶，而不是按离开的模型放行。
  - **守卫收口**（复核 K3.2 P2）。后端 `compactIfNeeded('pressure')` 内部会再调 `this.compactPressure`：外层判定「未到线」放行时按 agent 记重入标记，内层直达原方法——不再二次测量，也不会把一次步间拦截误记成 `model-switch` 并消耗掉该会话唯一的去重键。汇点 `compactRegion` 的包装改为 `async`（与 seam 同为 Promise，链式 `.then()` 的调用方不再拿到 `TypeError`）。包装器主体加 try/catch：守卫自身异常时命中会话 fail-closed 答 `null`、未命中会话直达原方法，两种情况都不向 DSH 抛出（模型切换路径会把异常升级成 `MODEL_SWITCH_COMPACTION_FAILED`）。`mount().dispose()` 现在还原所有活动包装并清空 `compactionWrap`，`compactionGuardOf` 在 `disposed` 后直接放行——不经 cordis fiber 卸载的嵌入方不会留下守卫在引擎上继续跑。每回合规则第 5 条与 `relay_status` 描述不再无条件宣称「DSH 的自动压缩已被插件拦截」：`compactionWrap.engine` 为 false（引擎未接入 / 冻结拒包）时改写为「插件设置已开启拦截，但当前宿主未接入压缩引擎，模型不得自行触发任何压缩」，工具描述改为以 `compaction.engine` 为条件并补「无论引擎状态，模型不得自行压缩或缩短上下文」。
- **台账新增「路由切换」/「Route switch」（`route_switch`）类型：插件在路由失败之外改动会话路由的每一次都有据可查**（线上 `session-d1faa8bb…`，the-problem-of-pain-v2，2026-12-18）。该会话 07:56 以 `智谱-glm-a` 起跑，07:57:51 被切到 `智谱-glm-b`：不是 Lead 策略，也不是故障转移，而是 lead 模型按项目账号规则**自己调用了 `relay_route`**（`glm_reset_probe` 当时给出 A 已用 41% / 10:54 重置、B 已用 1% / 08:18 重置 →「可用账号取实际重置最早者」= B；项目交接单要求「以 probe live 为唯一决策源」）。`availability` 本就允许链内任意候选随时切换，但台账里只有 `failover`，这一跳没有任何记录——会话「突然自己跳了账号」，而 `relay_stats` 里该会话 `failovers: 0`，无从解释。此前 `session-283997e5…`（12-17）的多次 lead 自切与重新挂载后的策略重选同样没有台账行。完整时间线见 `docs/relay/INCIDENT_20261218_glm_jump_d1faa8bb.md`。
  - `src/stats.js`：`EVENT_KINDS` 新增 `route_switch`。成功的切换带 `from` / `to`（与 `failover` 同形）；被拒绝的调用只带 `provider` / `model`（所请求的路由）与 `meta.refused`，无论写入方传了什么都不落 `from` / `to`。会话行与 `totals` 新增 `routeSwitches`（只数成功的切换；旧版 `sessions.json` 没有该字段时从 0 起算，`totals` 始终按台账行统计）。该类型不去重、不回填。
  - `index.js`：新增内部函数 `recordRouteSwitch(...)`。`applyLeadStrategy` 在策略真正改动会话路由后记一条（`meta.source: auto`，`meta.reason` 为 `<策略>:<选择原因>`；「每会话一次」的标记是挂载内的，重新挂载后会再评估一次——运行中的会话保留当前路由，只有路由已不在链内 / 已知关闭 / 不可知时才移动，见下文「变更」）；`relay_route` 的每次成功切换记一条（`meta.source: tool`，带原路由 model / effort 与新 effort；会话原本就在目标路由上时不算切换、不记），四种拒绝（`locked` / `not-in-chain` / `effort` / `unregistered`）各记一条带 `meta.refused` 的行。插件禁用、未命中工作区或（`excludeSubagents` 开启时）子代理会话不记（手动选择本身照常生效，与「总开关关闭不记实时活动」「子代理不统计」的既有口径一致）；`from` 在写行时读取，并发调用各自只记自己真正做出的变动；记录函数向外抛出的异常只告警、不影响已做的选择（磁盘写入失败由 `StatsStore` 自行吞掉、仅保留内存态，与其它事件类型一致）。
  - `relay_route` 工具描述补充：`lock` 之外的策略随时接受链内候选，自愿切换会移动整个会话，只在用户指令或工作区规则下调用，不要凭自己对额度的判断切换；每次切换与拒绝都写入台账。`relay_stats` 工具描述列出 `route_switch` 并说明「用它解释没有 failover 行的那一跳」。
  - 面板台账新增「路由切换」类型、筛选与详情（中英同步）：成功的切换显示「路由 <from> → <to>（首个 step 自动选择 | relay_route）」，被拒绝的显示「请求切到 <路由> 被拒绝：<原因>」。

### 修复

- **被压缩遮蔽的 bootstrap 会话重新被识别，故障转移与额度订时恢复触发**（线上 `session-c1ed473b…`，the-problem-of-pain-v2，2026-12-19；完整时间线见 `docs/relay/INCIDENT_20261219_compaction_failover_c1ed473b.md`）。该会话是 bootstrap 接力会话，turn 1 / step 1 已记 `bootstrap_grant`。08:20:05 DSH 对它做了一次压缩（`compaction/summary`，`shadowedRange {start: 12, end: 868}`），把 seq 12 的 `[SCHEDULE REMINDER]` + `[DSH-RELAY-BOOTSTRAP]` 投递从模型可见的 surface 上遮蔽掉——投递本身仍在 append-only 的会话日志里，只是不在 surface 上。之后 09:13:47 与 11:50:03 两次 `智谱-glm-a` 返回 429 `RATE_LIMIT`（「已达到 5 小时的使用上限」），插件的自动故障转移**一次都没触发**：台账里没有 `failover` 也没有 `failover_scheduled` 行，`relay_stats` 里该会话 `failovers: 0`；用户只能回来手工切到 B（11:49:27、12:31:56 各一次）。这与 0.7.4 修的「手写 bootstrap」是同一层症状、不同根因：那次是 marker 不认，这次投递连看都看不到。
  - 根因：`index.js` 的 `isBootstrapSession()` 只有两处证据来源——`verifiedBootstrapSessions`（**只存在于挂载内存**，插件重新加载 / DSH 重启后清空）与 `surfaceMessages(agent)`（`session.surface.nodes` + `eventAt(seq)`，读的是模型**当前可见**的 surface；DSH 的 surface 刻意遮蔽被替换的范围）。压缩后投递不在 surface 上 → `isBootstrapSession()` 恒为 false → `agent/request-error` 监听器直接 `next()`。
  - `src/protocol.js` 新增导出常量 `BOOTSTRAP_LOG_SCAN_EVENTS = 256` 与 `async logUserMessages(agent, limit)`：读会话日志**开头** `min(session.seq, limit)` 个事件里所有 `user/message` 的 `data`（按 seq 升序，不管它们是否仍在 surface 上）。读取顺序 `session.readEvents(0, end)`（宿主推荐 API，`await`）→ 失败或不存在则 `session.snapshotEvents(0, end)` → 再失败则 `session.eventAt(seq)` 从 0 走到 `end`（缺失的 seq 跳过）；任何一步抛错都退到下一步；无 session → `[]`。数值边界 fail-closed：`session.seq` 与 `limit` 都必须是非负安全整数，否则 `[]` 且**不调用任何宿主方法**（防 `Infinity` 边界落到 `eventAt` 循环上）；`end <= 0` 同样直接 `[]`。上界 256 的依据是当前投递链路（schedule 投递是 turn 1 / step 1 的入批，前面只有少量前导事件；线上样本在 seq 12），是一个保守上界，**不是宿主协议保证**：记在上界之外的投递日志路径不识别（活授权与 surface 路径照常）。扫描从 seq 0 开始，因此包含 fork 会话继承的前缀，与 surface 路径的继承语义一致（fork 自 bootstrap 会话的子会话会凭父会话的投递被识别，不授予任何权限；继承前缀本身超过上界时，子会话自己在上界之外的投递日志路径看不到）。surface 读取函数（`readSurface` / `surfaceMessages` / `alreadyInjected` / `hasDecisionMessage`）**未动**——它们刻意只看模型当前可见的 surface（问的是「模型现在看到什么」）。
  - `index.js` 的 `isBootstrapSession()` 改为 `async`：先按原逻辑查 `verifiedBootstrapSessions` 与 `surfaceMessages(agent)`（最快的短路，原样保留），surface 上没找到时再 `logUserMessages()` 读日志开头，用既有的 `bootstrapMessageOf(messages, marker)` 挑出投递（已处理 `[SCHEDULE REMINDER]` 单条 / 批量框架与无方括号变体），然后走**完全相同**的 `isBootstrapPrompt` + `verifyBootstrap({ root, cwd, prompt, approvalSuffix })` 校验。**证据门槛不变**：仍必须是 schedule 来源、带配置 marker、handoff sha 与审批记录 / 复核回执对得上；日志识别本身不授予任何权限（不提权、不写 `bootstrap_grant`），只恢复识别。两个调用点随之 `await`：`agent/request-error` 监听器先判 `isRouteFailure(failure)`（省一次读日志）再判 bootstrap；`relay_status` 的 `bootstrapSession` 在 return 前先算好。结果：压缩过 / 重新挂载过的 bootstrap 会话，路由失败时照常 A → B 切换、全部打满时照常订时，`relay_status.bootstrapSession` 也恢复为 `true`。

### 变更

- **Lead 策略重选不再搬动运行中的会话**（用户 2026-12-19 决定；线上动机 `session-c1ed473b…` the-problem-of-pain-v2 11:49:46：重新挂载后的重选把用户 36 秒前手工选的 B 搬回链首 A，17 秒后 A 429，见 `docs/relay/INCIDENT_20261219_compaction_failover_c1ed473b.md` §5）。此前配置热重载 / 插件重装 / DSH 重启后「每会话一次」的标记清空，已在运行的会话下一步会再按策略选一次，停在非链首路由上的都被搬回链首。
  - `index.js` `applyLeadStrategy()`：走过首个 step 的会话（`turn !== 1 || step !== 1`）**保留当前路由**——首个 step 选的、故障转移切到的、用户手工选的都算——除非 (a) 该路由已不在链内（候选被删或 `enabled: false`；「在链内」按 provider/model 对**全部**配置候选判定，禁用的算「不在链内」）或 (b) 本挂载内已知额度关闭（`exhaustionOf`）。只有那时才按策略移动，记 `route_switch{source: auto}`，新增 `meta.trigger`（`first-step` / `route-off-chain` / `route-closed` / `route-unknown`，最后一个是当前路由读不到时）。effort 与配置不一致**不**构成搬动理由（`relay_status.currentRouteAllowed` 仍如实报 false）。
  - 首个 step 的选择照旧，但**跳过已知关闭的路由**：`src/lead.js` `RouteDirectory.selectLead(config, { rotation, skip })` 新增 `skip(route)`，各策略（`lock` 也）在启用候选上先剔除被跳过的，结果新增 `skipped`（`provider/model` 列表，按配置顺序）；全部被跳过 → `ok: false`、`reason: 'all-lead-candidates-closed'`（告警一次）；`round-robin` 的 rotation 按剔除后的数量取模，游标仍按会话消耗一次。
  - `lock`：故障转移到 B 的会话重挂载后留在 B；`lock` 仍只钉首个 step、`relay_route` 仍只放行第一条启用候选。
  - 台账 `route_switch{source: auto}` 新增 `meta.trigger`，跳过了关闭路由时带 `meta.skipped`（台账只存标量 meta，`skipped` 以逗号连接的字符串落账；面板 `split(',')` 显示）。`relay_route` 的行不带这两个字段。`relay_lead` 新增 `skipped`，`next` 文案改为描述新规则，`description` 注明跳过已知关闭的路由。面板台账「路由切换」详情按 `meta.trigger` 细分（中英同步）：「首个 step 自动选择」/「运行中会话的路由已不在链内，自动移到」/「…已知限额关闭，自动移到」/「…当前路由不可知，按策略选到」，有 `meta.skipped` 时追加「跳过已知关闭的 …」；没有 `meta.trigger` 的旧行按首个 step 显示。
  - `meta.skipped` 经 `src/stats.js` 新增导出 `packMetaList(names, limit)` 打包：台账只存标量、单个 meta 值上限 200 字符，配置允许 provider / model 各 80 字符（一条路由 161），多条关闭路由会超限；打包保留**整条**路由（按配置顺序，放不下即止）再以 `…(+N)` 标明省略条数，绝不落半个路由名（面板按 `split(',')` 读，分不清截断）。

### 文档

- README / README.en / DETAIL：明确 `relay_route` 与策略的关系——`lock` 只放行第一条启用候选，其余策略下链内任意候选随时可切（包括 lead 按工作区账号规则自切）；补充重新挂载后对运行中会话的处理（保留当前路由，除非已不在链内或已知关闭）及其 `route_switch` 记录；故障转移一节说明与 `route_switch` 的区分；事件类型表与统计口径加入 `route_switch` / `routeSwitches`，与 `failover` 分开计。
- 事故报告 `docs/relay/INCIDENT_20261218_glm_jump_d1faa8bb.md`：三类切换来源（lead 自切 / 自动故障转移 / 订时切回）与手动切回的时间线、探针时点决策为何先 B 后 A、插件侧根因、排查方法与待用户决定的策略选项。

### 测试

- 新增 `test/compaction.test.mjs`（禁止压缩守卫，24 条）：配置默认 / 校验 / 修复 / 合并、0.7.4 旧 patch 升级后默认开启；线上阈值之上（390k）命中会话 `compactIfNeeded('pressure')` / `('context-overflow')` / `compactPressure` 三路都答 `null` 且后端一次未被调用；**阈值之下（120k）原样放行、DSH 自己的 `null` 流回、不记台账**（复核 R1 P1-1）；溢出按证据拦、不看压力；后端阈值由 `engine.config`（含 `modelPolicies` 覆盖）与模型容量复算、覆盖生效；容量未知 fail-closed 照拦照记（无 `meta.threshold`）；未命中会话原样到达后端（参数一致）；`compaction.block: false` / 插件禁用 / 被排除子代理不拦，`excludeSubagents: false` 时子代理同样被拦；直接 `compactRegion` 落到汇点被拦记 `region`；台账每会话 × 触发一条、带首次压力 / 后端阈值 / 路由、重复不写、会话行与 `totals` 计数、390k 不写 `relay_due`；**台账读写抛错不向调用方传播**（复核 R1 P1-2：`stats.append` / `stats.has` 抛错时仍答 `null`、后端 0 次调用、告警一次）；`relay_status` 与 `/state` 的 `compaction` 视图；后端无私有方法时只包公开入口与汇点并告警一次；cordis traceable 代理经 `cordis.original` 解包、包装落在实例上；引擎晚于插件加载时出现即包、完全没有引擎时守卫空闲且 step 不受扰；dispose 还原原型方法与自有属性描述符、重挂载不叠第二层；冻结引擎拒包、`engine: false`、告警一次；`compaction.block` 热切换下一次调用即生效；手动 `compactNow` 不受影响；**预算封顶**（复核 R1 P1-3）：447k 低于硬线 450k、高于预算 446,464 → 注入 `relay_due` 且通知含「已按预算提前触发」，台账行带 `budgetTokens` / `relayLineTokens` / `meta.budgetCapped`，`relay_status.budget` 与 `/state.budget` 报 `{ budget: 446,464, over: { hard: 450,000, emergency: 480,000 } }`；三条线在预算内时无发现、不封顶；`compaction.block: false` 时不读预算；**线上形状复现**：390k 被拦后上下文继续长到 452k，下一步注入 `relay_due`（handoff 而非压缩）；`StatsStore` 对该类型的落账、去重、标量 meta 与计数。`test/native-schema.test.mjs` 补 `compaction.block` 的 schema 拒绝与接受；`test/helpers.mjs` 的假 ctx 新增 `compaction` 服务与 `llm.resolveModelInfo`（默认按假 `contextWindow`、预留 65,536），假 session 新增 `requestHeader()`；`test/api.test.mjs` / `test/stats.test.mjs` / `test/client.test.mjs` / `test/host-wiring.test.mjs` / `test/config.test.mjs` 的形状断言随之更新（`compactionBlocked`、`拦截压缩` 筛选项、`inject` 记录、volatile 字段数 18）。
- 完整套件 `npm test`（含禁止压缩守卫与 R1 修复）：462 tests / 9 suites / 461 pass / **已知失败 1 条**（`test/packaging.test.mjs` hygiene，发现全在未跟踪交接材料，改动前即存在）。
- **R2 修复**（`test/compaction.test.mjs` 增至 26 条）：阈值判定改用后端同式的 `tokenMeter.measure(session, header).totalTokens`——两条回归：`pressureTokens` 370k / `measure` 390k（跨越步）在**入口**拦下、后端 0 次调用、不抛、只落 `pressure` / `model-switch` 两行且带 `meta.threshold` / `meta.measured`、无 `region` 行；`pressureTokens` 390k / `measure` 370k（surface 收缩后）原样放行、不记行。台账行新增 `meta.method`（被拦的入口）与 `meta.unverified`（fail-closed、未实测；汇点行恒为 true），面板详情显示入口与阈值、`region` 有中英词条。`relay_status.state` 按封顶后的生效线判定并报 `relayLineTokens` / `projectedTokens`，`budget` 按会话现算（同挂载下预算充裕的另一会话为 `null`）。`resolveModelInfo` 按 `provider/model` 缓存 60 s（守卫 + 预算每步各问一次，DSH 自己每步也问一次，不再重复打适配器）。`test/helpers.mjs` 的假 `tokenMeter` 新增 `measure()`（默认等于 `pressure`，可按测试拆开）。
- 完整套件 `npm test`（含 R2 修复）：464 tests / 9 suites / 463 pass / **已知失败 1 条**（同上）。
- `test/decision.test.mjs`：规则注入用例新增断言——守卫开启时每回合规则含第 5 条「禁止上下文压缩」及其「不得用摘要、子代理代记、删减历史等方式变相压缩」；`compaction.block: false` 时该条不出现、规则 1–4 照旧；不带 compaction 的 `buildDecisionRuleMessage` 仍输出四条。
- **K3.2 修复的测试**（`test/compaction.test.mjs` 增至 32 条，`test/client.test.mjs` 新增 1 条）：预算封顶按 `pressure: 381_000` 触发、通知含「留出 65,536 tokens 余量后、以 380,928 提前触发」、台账行 `relayLineTokens 380_928`、`budget` 发现含 `reserve` / `line`；380k 不触发；4M 窗口路由无发现；硬线 / 紧急线都在封顶线内无发现；硬线 381k > 封顶线 → 封顶且紧急线一并报出（边界）；守卫关闭不读预算。跨窗口切换：持久化路由 1M 窗口、本步 `modelSelection` 切到 glm-5.4 → 同一步按目标预算注入 `relay_due`。首步无 `requestHeader()`：原样放行、不记行、不封顶。嵌套后端：390k 外层拦下、内层未触达、只落 `pressure` 行；120k 放行且内层 `compactPressure(false)` 原样到达。汇点返回 Promise；守卫异常（header / measure 抛错）时命中会话仍答 `null` 不抛、后端 0 次调用。`mount().dispose()` 后包装消失、`relay_status.compaction.engine === false`。带 `defineProperty` 陷阱的代理：包装落在原始实例、从未经代理。面板渲染 `compaction_blocked` 中英各两行（含 `meta.method` 词条、阈值、缺省 `—`、`unverified` 后缀）。完整套件 `npm test`：471 tests / 9 suites / 470 pass / **已知失败 1 条**（hygiene，改动前即存在）；K3.2 第二轮收尾后 474 tests / 473 pass / 同一条已知失败。
- 复核 R2（`ollama/deepseek-v4.1-flash:1214`，只读，独立上下文，绑定 13 个文件的 sha256）：**NEEDS_FIX，P0 0 / P1 2 / P2 4**——R1 P1-2 与 P2-6/7/8 闭环，P2-4/5 按范围说明延后；P1-1 残余（新 1）：阈值复算用了 `contextPressure().pressureTokens`（上一次 prompt），后端比较的是 `measure(session, header).totalTokens`，跨越阈值那一步入口判「未到线」放行 → 后端走到 `compactRegion` 被汇点拦成 `null` → 重试循环抛错，模型切换路径变成 `MODEL_SWITCH_COMPACTION_FAILED`（R1 的无条件拦截反而不会）——这是 R1 修复引入的回归，复核方以等价 fake engine 复现；P1-3 残余（新 2）：预算封顶同样用滞后的 prompt 数字判定，handoff 那一步照样可能超预算；P2：`budgetFinding` 挂载级只增不清、`relay_status.state` 不认封顶线、`>=` 边界两处不一致（新 3）；面板详情永远显示「（—）」且 `region` 无词条（新 4）；「每会话 × 触发 × 入口」等文案残留与未用常量 `COMPACT_SPEC_DEFAULTS`（新 5）；容量 / 压力未知时记行未标 `unverified`、`resolveModelInfo` 不传 signal 且每步重复调用（新 6）。六项全部修复并各加回归（见上「R2 修复」）；`meta.unverified` 标记 fail-closed 的行，汇点行恒为 true；`resolveModelInfo` 改为 60 s 路由缓存（signal 透传留作后续：宿主 `pre-step` 的 `signal` 不在守卫调用链上，缓存后每步至多一次真实解析）。回执原文存档：`docs/relay/RELEASE_0.7.5_FLASH_REVIEW.md`（R2 段）。
- **R3（三轮上限）**：两次派发 `ollama/deepseek-v4.1-flash:1214` 均在结束前以工具故障告终（`TRANSPORT`、重试 `TIMEOUT`），**没有取得复核方回执**。lead 以只读脚本对 R2 六项逐条自验：首步无 `requestHeader` → 原样放行、不记行、不封顶；跨越步（prompt 370k / `measure` 390k）→ `compactIfNeeded('pressure')` 与 `compactPressure` 都在入口拦下、后端 0 次调用、只落 `pressure` / `model-switch` 两行（`meta.threshold 380928`、`meta.measured 390000`）、无 `region` 行；直接调 `compactRegion` → 汇点拦下、`meta.unverified: true`；`resolveModelInfo` 60 s 缓存 → 跨两步 + 一次 `relay_status` 只解析 1 次；`relay_status.state` / `relayLineTokens` / `projectedTokens` 与步间判定一致（390k → `NORMAL`，生效线 446,464）。另经源码核实手动 `/compact`（`compactNow`）直接调模块级 `compactSurfaceRegion`，不经被包的 `compactRegion`，逃生口不受影响。**R3 是 lead 自验、不是复核方放行**；完整套件 464 tests / 463 pass / 已知失败 1 条（hygiene，改动前即存在）。
- **复核 K3.2**（`kimi-a/k3.2-flash`，用户 2026-12-23 指定，只读，独立上下文，绑定 15 个文件的 sha256；回执原文存档：`docs/relay/RELEASE_0.7.5_K3_FLASH_REVIEW.md`）：**NEEDS_FIX，P0 0 / P1 2 / P2 6**。复核方用 app.asar 内**真实的 cordis `Context` 与 `BasicCompactionEngine`**（带 traceable 代理）挂载本插件做了在线集成实测：390k 步间压力不压缩、切路由无 `MODEL_SWITCH_COMPACTION_FAILED`、`context-overflow` 入口拦截且 `pruneSession` 0 次、台账恰好 3 行、fiber dispose 后原型方法还原——拦截正确性与包装安全均通过。P1-1：预算封顶零余量且 `measure` 不含本步输入与通知，带 handoff 的请求自身超窗（已用仓库代码复现）；P1-2：预算读上一次持久化 `requestHeader()`，跨窗口切换那一步按旧模型放行（已复现）。P2 六项：嵌套 `compactPressure` 二次测量并可能误记 `model-switch`；汇点同步返回非 Promise 且守卫无外层 try/catch；`mount().dispose()` 不还原包装；多挂载卸载顺序与文档写反；`meta.*` 字段表与规则第 5 条的宣称条件不实；测试缺口（预算回归无 `measure` 拆分用例、首步无单测、假后端不嵌套、代理用例无 `defineProperty` 陷阱、面板从未渲染该类事件）。六项 P2 全部修复并各加回归（见「R2 修复」之后的条目与测试段）。
- **复核 K3.2 第二轮**（同上复核方，对 `a291a33` 重审，绑定修复后 16 个文件的 sha256）：**READY，P0 0 / P1 0 / P2 4**。上轮 P1-1 / P1-2 / P2-3 / P2-4 / P2-5 / P2-6 / P2-7 全部 CLOSED，P2-8 PARTIAL；复核方独立在 `/tmp` 以旧版 `index.js` 验证 P1-1 / P1-2 两条回归测试**确实失败**（非凑数），`targetHeaderOf` 与后端 `switchedHeader` 7 组用例逐字段相等、同路由返回同一引用，一条生效线在 `relayLineOf` / `budgetFindingOf` / 步间判定 / `relay_status.state` 四处一致，重入标记无 verdict 泄漏路径，`dispose()` 幂等且 remount 为新闭包。四项 P2 当轮即修：(1) 包装器 try 内调原方法、catch 再调 → 后端抛错时 `original.apply` 被执行两次（**lead 的 try/catch 引入**）——改为「先判定、后执行」：守卫 try/catch 只包裁决，原方法在 try 之外**只调一次**，错误原样抛给 DSH（补「未命中会话原方法抛错只调 1 次」用例）；(2) 余量措辞——65,536 对通知（约 1–2k tokens）与常规单步输入富余 >20 倍，但不覆盖单步 >65k tokens 的超大输入（一次粘贴超大日志 / 多图），`index.js` 注释与 README / DETAIL 写明该边界与出路；(3) 文档残留——台账行公式改 `min(硬线, 预算 − 余量)`，DETAIL `budget` 形状补 `reserve` / `line`，**改线建议「380k / 400k / 430k」已失效**（硬线 400k 仍被封顶到 380,928、与软线只差 928 tokens）改为「软 320k / 硬 350k / 紧急 370k」，CHANGELOG 三处旧句加勘误；(4) 测试——补 `pressure` 370k / `measure` 381k 触发、反向不触发（此前把 `projected` 改回 `pressure` 全套测试仍通过），配置硬线等于封顶线不算封顶，规则第 5 条在引擎已包 / 未包两种措辞各一断言（含经 pre-step 无压缩服务时的实际注入）。`test/compaction.test.mjs` 增至 35 条。
- 复核（`ollama/deepseek-v4.1-flash:1214`，用户 2026-12-22 指定，只读，独立上下文，绑定 7 个文件的 sha256）：**R1 NEEDS_FIX，P0 0 / P1 3 / P2 5**——P1-1 台账在 DSH 真正决定压缩前就写入（每步无条件调用入口 → 每个命中会话至少一行、每次切换一行，`totals.compactionBlocked` ≈ 命中会话数）；P1-2 `recordCompactionBlocked` 未隔离台账异常，模型切换路径会把读错升级成 `MODEL_SWITCH_COMPACTION_FAILED`；P1-3 默认硬线 / 紧急线高于 446,464 消息预算且溢出恢复被拦，`[446k, 450k)` 区间无从 handoff；P2 四项：`isSubagentHeader` 把 side / rewind / 历史 fork 当子代理（守卫沿用既有口径，见「升级注意」）、多挂载「先挂后卸」的所有权、traceable 代理 / 冻结引擎 / 缺 `compactPressure` 的静默降级、测试覆盖缺口，以及 CHANGELOG 计数 / README 安装版本。P1 三项与 P2 的代理解包、`defineProperty` 包装、冻结引擎告警、缺 `compactPressure` 告警、手动路径 / 热切换 / 代理引擎 / 冻结引擎测试全部修复并各加回归；`isSubagentHeader` 口径与多挂载所有权按「升级注意」里的说明处理、不在本次范围。回执原文存档：`docs/relay/RELEASE_0.7.5_FLASH_REVIEW.md`。
- 新增 host 用例（`test/lead.test.mjs`）：`lock` 下首个 step 的自动选择记一条 `route_switch`（`source: auto`，带 `to.priority`），被拒的 `relay_route` 记一条 `meta.refused: locked` 且不计入次数，重申当前路由不记；`availability` 下会话已在首选候选时首个 step 不记，自愿 `relay_route` 切换记一条（`source: tool`，含原路由 model 与新 effort），对同一目标重复调用不记，effort 不符 / 链外 / provider 未注册各记一条拒绝且不做选择；未命中工作区的会话不记。
- 新增 store 用例（`test/stats.test.mjs`）：`route_switch` 的落盘形状、拒绝行不落 `to`、不去重、会话行与 `totals` 只数成功切换、重启后台账与索引都保留计数、旧索引缺字段时从 0 起算而 `totals` 仍按台账行。
- K3 R1 回归（`test/lead.test.mjs`）：并发的同目标 `relay_route` 只记一条 A → B（第二条只是重申）；并发的相反目标各记一条（B → A、A → B），`from` 不是缓存值。插件禁用 / 被排除的子代理下选择照常生效但不记任何行（拒绝也不记）、会话索引无条目；`excludeSubagents: false` 时子代理照记；`autoFailover: false` 不影响手动切换的记录；台账 `append` 抛错时选择不回滚、告警一次。
- K3 R1 回归（`test/client.test.mjs`）：台账里成功切换 / 被拒调用两类 `route_switch` 行的中英文详情、`brand` 语气色与按类型筛选。
- 更新 `test/api.test.mjs` / `test/stats.test.mjs` 的 `totals` 与会话行断言（新增 `routeSwitches`）、`test/client.test.mjs` 的类型筛选列表与键覆盖组（`kind.route_switch`、`routeSource.*`、`routeRefused.*`）。
- 完整套件 `npm test`：415 tests / 9 suites / 414 pass / **已知失败 1 条**（`test/packaging.test.mjs` hygiene，8 条发现全在未跟踪交接材料，改动前即存在）。
- K3.1-pro 复核（`kimi-a/k3.1-pro`，effort medium，只读，独立上下文）：R1 NEEDS_FIX，P0 0 / P1 3 / P2 4——P1-1 并发同目标调用重复记账（`from` 跨 `await` 缓存）、P1-2 插件禁用 / 被排除子代理仍记行、P1-3 事故报告对后续四个会话的概括有误，连同四条 P2（GUI 判定过强、「每次都记录」与「写入失败只告警」文案超出实现、覆盖不足）全部修复并加回归；R2 READY，P0 0 / P1 0 / P2 2（文案残留、报告计数），已修；R3 READY，P0 0 / P1 0 / P2 1（`relay_route` 工具描述漏列「无 owning agent 不记」），三轮上限已到，R3 后按建议补齐、未再送审（仅为描述文本补一个短语）。回执原文（三轮）存档：`docs/relay/INCIDENT_20261218_glm_jump_K3_REVIEW.md`。
- 新增 host 用例（`test/failover.test.mjs`，压缩修复）：投递只在日志、不在 surface（压缩后的形状）→ `request-error` A → B 且记一条 `failover`；线上复现（会话 c1ed473b）：turn 1 / step 1 活授权 → 清空 surface 并推入 `compaction/summary` → 同 ctx、同 home 重新挂载 → 429 `RATE_LIMIT` 仍切 B（新挂载台账 1 条 `failover`、会话 `failovers: 1`）；同样的摆放下 forged（sha 全 0）与 manual（非 schedule 来源）不切换、台账无行，无方括号变体在默认 marker 下仍切 B、自定义 marker 不继承；投递放在 `seq: BOOTSTRAP_LOG_SCAN_EVENTS + 44` 时日志扫描看不到（不切换）、同一投递放在 surface 上仍识别；`relay_status.bootstrapSession` 压缩后为 `true`、forged 在日志里为 `false`。`logUserMessages` 单元：按 seq 升序、受 `limit` 约束、surface 与否都读；无 `readEvents` 退到 `snapshotEvents`、再退到 `eventAt`（空洞跳过）；读取抛错退到下一步；无 session → `[]`；K3 R1 P2-1 回归：`seq` 为 NaN / ±Infinity / 负数 / 0 / 非整数 / 非数字、`limit` 为 NaN / ±Infinity / 负数 / 小数 / 非数字、`limit` 为 0 → `[]` 且宿主 `readEvents` / `snapshotEvents` / `eventAt` 调用次数均为 0。K3 R1 P1-1 回归：假 session 里 `seq: 12` 的 surface 事件由 `eventAt(12)` 读到、`eventAt(0)` 是前导事件、`readEvents(0, 13)` 含它 / `readEvents(0, 12)` 不含、`snapshotEvents` 同形，无 `seq` 的事件取下一个空位；`logUserMessages(own, 13)` 看到它、`(own, 12)` 看不到。K3 R1 P2-3 回归：`inheritedEventCount = 1`、投递在继承前缀内 → 仍被识别、429 切 B。
- `test/bootstrap.test.mjs` 补：投递只在日志、不在 surface 时 `relay_status.bootstrapSession === true` 且 `permissionPreset` 仍为 `workspace-write`（日志识别不授予任何权限）；forged 在日志里 → `false`。`test/helpers.mjs` 的假 session 补 `readEvents(from, to)`（async）与 `snapshotEvents(from, to)`，与 DSH `Session` 同形：覆盖 `events:` 参数加入、不在 `surface.nodes` 里的事件；surface 事件改为优先采用自身合法 `seq`（非负整数）入日志、`surface.nodes` 记 seq、`nextSeq` 取最大值 +1（K3 R1 P1-1：此前按数组 index 入 map，`seq: 12` 的事件会在 `eventAt(0)`，与 DSH 的 `seq = log.length` 契约不符；全量套件无既有用例因此需要改期望——`test/guard.test.mjs` 带 `seq: 3` 的 surface 事件现在按 3 入 map，断言不变仍通过）。线上复现用例的投递改放 seq 12（真实形状）。
- 变异验证（压缩修复）：去掉 `isBootstrapSession()` 新增的日志扫描后，failover 新用例「压缩后仍故障转移」「线上复现：活授权 → 压缩 → 重新挂载 → 429 切 B」「证据门槛不变」（无方括号变体半段）「relay_status 一致」与 bootstrap 新用例共 **5 条失败**；「扫描有界」与 `logUserMessages` 单元如预期不受影响；恢复后全绿。
- 完整套件 `npm test`（含压缩修复）：424 tests / 9 suites / 423 pass / **已知失败 1 条**（`test/packaging.test.mjs` hygiene，发现全在未跟踪交接材料，改动前即存在）。
- 完整套件 `npm test`（含重选语义变更与 K3 R1 回归）：438 tests / 9 suites / 437 pass / **已知失败 1 条**（同上）。
- 新增 host 用例（`test/lead.test.mjs`，重选语义）：availability 下 turn 2 的会话留在 p2、不选不记行，而 turn 1 / step 1 的新会话仍选 p1（`trigger: first-step`）；运行中会话的路由被禁用 / 被从链里删掉 → 搬到 p1（`route-off-chain`）；运行中会话的路由已知关闭 → 搬到 p1（`route-closed`，`meta.skipped: 'p2/m2'`）；首个 step 跳过已知关闭的 p1 直接落 p2（`first-step` + `skipped`），round-robin 三候选关一条时按剩余两条取模、每会话仍消耗一个游标、冷却过后第三个会话从 index 2 起步；全部候选关闭 → 新会话不选、告警一次，运行中会话原地不动；`lock` 下运行中会话留在 p2、首个 step 仍钉 p1、p1 关闭时首个 step 落 p2 且 `relay_route(p2)` 仍被拒（`locked`）；运行中会话 effort 不符 → 不动、`relay_status.currentRouteAllowed === false`；`model.current` 不可读 → 按策略选（`route-unknown`）；配置热重载（`loader/volatile-update` 清空标记）后运行中会话仍不动——线上 c1ed473b 的形状（turn 1 选 A → `relay_route` 到 B → 重载 → turn 2 仍在 B）；`relay_lead.skipped` 与 `next` 文案。K3 R1 回归：禁用的重复 provider/model 排在前面不遮蔽后面的启用项（运行中会话留在原路由，全部重复项禁用才算 off-chain）；关闭集合在目录读取**之后**取一次快照——读取期间重开的路由被选中而不列入 `skipped`、读取期间关闭的路由被列入（`makeCtx` 新增 `onListModels` 钩子，在 `listModels` 内移动时钟 / 让另一会话撞限额）；`packMetaList` 边界（恰好 200、放不下后缀、保持顺序、两条 161 字符路由经台账落账为 `<整条>,…(+1)`）。`test/helpers.mjs` 的假 agent 新增 `seeded`（`selected:` 预置的条数，便于断言「插件没有新选」）。
- 新增 client 用例（`test/client.test.mjs`）：`route_switch` 行按 `meta.trigger` 细分的中英详情、`meta.skipped` 的逗号串渲染、无 `trigger` 的旧行按首个 step 显示；键覆盖组加 `routeTrigger.*`。
- K3.1-pro 复核（重选语义变更；`kimi-a/k3.1-pro`，effort medium，只读，独立上下文，绑定 11 个文件的 sha256）：R1 NEEDS_FIX，P0 0 / P1 3 / P2 1——P1-1 首个 `.find()` 让排在前面的禁用重复项遮蔽启用项（配置只禁重复 id，不禁重复 provider/model）；P1-2 `skipped` 在 catalog `await` 前快照、`open` 在 await 后重算，读取期间重开的路由会同时出现在 `selected` 与 `skipped`；P1-3 CHANGELOG 两处仍写「重新挂载后的重选」旧语义、README 中英策略表 `lock` 行仍写「第一个启用候选」；P2-1 长 `skipped` 被 `sanitizeMeta` 截到半个路由名。四项全部修复并各加回归（见上）。变异验证（修复后）：首个匹配优先 → 1 条失败；`skipped` 改回 await 前快照 → 1 条失败；`packMetaList` 改回 `join(',')` → 1 条失败；恢复后 byte-identical。**R2 READY，P0 0 / P1 0 / P2 0**，R1 四项逐条确认关闭，复核方独立复跑三组变异各精确 1 条失败。回执原文（两轮）存档：`docs/relay/INCIDENT_20261219_compaction_failover_c1ed473b_K3_REVIEW_R2.md`。
- K3.1-pro 复核（压缩修复；`kimi-a/k3.1-pro`，effort medium——用户 2026-12-19 指定，只读，独立上下文，两轮各绑定 10 个文件的 sha256）：R1 NEEDS_FIX，P0 0 / P1 2 / P2 4——P1-1 假 session 把数组 index 当 seq（`seq: 12` 的 surface 事件落在 `eventAt(0)`），新用例把偏差固化；P1-2 事故报告把 09:13 的推断写成排除法证明；P2 数值边界（NaN / Infinity / 负数仍会调用宿主）、「永远在首批 / 绰绰有余」的绝对化措辞、fork 继承前缀语义未定义、同会话并发 request-error 竞态。前三项 P2 与两项 P1 全部修复并加回归；并发竞态经复核方读安装版 `dsh-agent-loop` 源码核实：同 Agent 单 driver、turn / step / `agent/request-error` waterfall 均 `await` 串行，人工并发调用 handler 不是宿主可达路径，记为后续项、不在本次范围。**R2 READY，P0 0 / P1 0 / P2 0**，R1 六项逐条确认关闭。回执原文（两轮）存档：`docs/relay/INCIDENT_20261219_compaction_failover_c1ed473b_K3_REVIEW.md`。

### 升级注意

- **行为变化（禁止压缩）**：此前命中工作区的会话与其它会话一样由 DSH 自动压缩，而 DSH 的压缩线（本机 380,928）低于插件软线，接力实际从未有机会触发；现在这些会话的三条自动压缩路径全部被拦下，上下文完整保留到接力线注入 `relay_due`、由 lead 写 handoff。**由此暴露一个此前被压缩掩盖的配置事实**：glm-5.4 适配器 `contextWindow: 512000` / `maxTokens: 65536` 下，输入 + 输出预留必须落在 512k 内，即消息预算 446,464——默认硬线 450k 与紧急线 480k 都在预算之上；若供应商按「prompt + max_tokens ≤ 窗口」拒绝请求（DSH 自己的阈值正是按此前提算的），会话在 ~446k 就会被拒绝，而 `relay_due` 要到 450k 才注入，中间这段区间原本无从 handoff。插件因此把接力线封顶到预算：`relay_due` 实际在 `min(硬线, 预算)` 触发（本机即 446,464），`relay_status.budget` / `/state.budget` 报出「硬线 / 紧急线超出预算」（**勘误：K3.2 P1-1 后生效线为 `min(硬线, 预算 − 65,536)`，本机 380,928；发现形如 `{ budget, reserve, line, over }`**）。要让台账里的 `thresholdTokens` 与实际触发线一致，建议把三条线整体下移到预算之内（例如 380k / 400k / 430k）或把 glm-5.4 的 `maxTokens` 降到 32768（预算 479k）（**勘误：该组数值已失效——硬线 400k 仍会被封顶到 380,928、与软线只差 928 tokens；应取封顶线之下的组合，例如软 320k / 硬 350k / 紧急 370k**）。手动 `/compact` 仍可用作逃生口。
- **行为变化（拦截口径）**：守卫只在 DSH 真正要压缩时拦下并记台账——压力未到后端阈值（本机 380,928）的 `compactIfNeeded('pressure')` / `compactPressure` 原样放行，由 DSH 自己答 `null`；所以 `compaction_blocked` 行数就是「被拦下的真实压缩次数」，不是「被检查的步数」。
- **范围说明（复核 R1 P2，未改）**：禁止压缩沿用插件既有的「子代理」判定 `isSubagentHeader`（`parentSession` 或 `origin: 'subagent'`），`side` / `rewind` 与带 `parentSession` 的历史 fork 也在其中——`excludeSubagents: true`（默认）时这些会话不被拦截，仍由 DSH 自动压缩。用户指令「所有 session」是否包含它们需用户确认；要一并纳入关闭 `excludeSubagents` 即可，本次不改判定口径（统计与决策门沿用同一 helper）。同一引擎上挂两份插件（非常规）时先卸载的一份会移除另一份的包装，`relay_status` 仍报 `engine: true`；常规只挂一份，不受影响。
- **勘误（复核 K3.2 P2-6）**：上文「先卸载的一份会移除另一份的包装」说反了。后挂载者包装时会先调用前一份的 `restore()`，而 `restore` 用 `restores.splice(0)` 把自己的还原函数清空耗尽；因此**先挂载的那份先卸载是无害的空操作**，真正出问题的是**后挂载的那份先卸载**——它删掉实例上的自有包装回到原型方法，让仍在运行的先挂载那份静默失去守卫，且其 `relay_status` 仍报 `engine: true`。README / DETAIL 已改为如实描述；常规只挂载一份，不受影响。
- 台账 `compaction_blocked` 仅实时产生、不回填；回滚到 0.7.4 时该版本把这类行当作未知类型丢弃，不影响其余统计。安装：以 `link:` 指向本仓库时重新加载插件 / 重启 DSH 后生效；**已被压缩过的会话（如 9db56b9c）不会恢复被遮蔽的上下文**，拦截只对重新加载之后的压缩请求生效。
- **行为变化**：命中工作区（且插件启用、非被排除的子代理）的会话里，`relay_route` 的每次实际切换与每种工具内拒绝、以及 Lead 策略的每次实际选择，现在都会写台账 `route_switch` 行；会话已在目标路由上的重申、无 owning agent 的调用不记。`relay_stats` 的 `totals` 与会话行多出 `routeSwitches` 字段，依赖旧 `totals` 形状的消费方需容忍新字段。
- 该类型仅实时产生、不回填：修复上线前发生的自愿切换（如 12-18 07:57 那一跳）不会补记，只能从会话日志的 `tool/call relay_route` 与随后的 `model/selection` 回看。
- 台账可查不等于禁止：要让 lead 不能自行切到 B，需把 `lead.strategy` 设为 `lock`（故障转移不受影响）。用户 2026-12-19 决定保持 `availability`，本次不改配置。
- 回滚到 0.7.4 时，该版本把 `route_switch` 行当作未知类型丢弃，不影响其余统计。
- 安装：以 `link:` 指向本仓库时重新加载插件 / 重启 DSH 后生效；`plugin_manager install_bundle <仓库目录>` 或已发布的包需先发布 0.7.5。
- **行为变化（压缩 / 重新挂载后的 bootstrap 会话）**：此前只有在当前挂载内活授权过、或投递仍在模型可见 surface 上的会话才算「已校验的 bootstrap 会话」；现在投递被 DSH 压缩（compaction / checkpoint）遮蔽、或插件重新挂载 / DSH 重启之后，只要会话日志开头 256 个事件（`BOOTSTRAP_LOG_SCAN_EVENTS`；按当前投递链路取的保守上界，不是宿主保证，记在更后面的投递日志路径不识别）里仍有通过校验的 schedule 投递，就同样被识别——`agent/request-error` 会自动故障转移与额度订时，`relay_status.bootstrapSession` 恢复为 `true`；fork 自 bootstrap 会话的子会话凭继承前缀里的父投递同样被识别（与 surface 路径一致）。证据要求不变（schedule 来源、配置 marker、handoff sha 与审批记录 / 复核回执对得上）；日志识别不授予任何权限。对已经卡住的会话（如 c1ed473b）需重新加载插件 / 重启 DSH，并在**下一次路由失败时**生效；插件不会主动对闲置会话重放。
- **行为变化（重新挂载后的 Lead 重选）**：此前配置热重载 / 插件重装 / DSH 重启后，已在运行的会话下一步会按策略重选，停在非链首路由上的（含用户手工选的、故障转移切到的）被搬回链首；现在运行中的会话保留当前路由，除非该路由已不在链内或本挂载内已知额度关闭。要让会话回链首，用 `relay_route` 或手工切换。首个 step 的选择与运行中会话的移动都会跳过本挂载内已知关闭的路由（`lock` 也跳过；全部关闭则不选并告警一次）。台账 `route_switch{source: auto}` 新增 `meta.trigger` / `meta.skipped`；回滚到更早版本时这两个 meta 字段被忽略。

- **发布记录（2026-12-23）**：复核 `kimi-a/k3.2-flash` 第二轮 READY（P0 0 / P1 0 / P2 4，四项 P2 当轮收掉）后全量发布：`main` 推至 `c07df93`（8 个提交），tag `v0.7.5`，GitHub Release `v0.7.5`（Notes 取本段）并**补建漏掉的 `v0.7.4` Release**（tag 与 npm 早已存在，只缺 Release 页）；npm `@joypatmos/dsh-session-relay@0.7.5`（26 个运行时文件、308.3 kB、shasum `8d2b7a67c0d56b87f4724da4d1e89756ff8e6b7c`）。发布门禁首次全绿：此前卡住 `prepack` 的 8 条 hygiene 发现全在 4 个**未跟踪**的 12-15 交接草稿里，已移至仓库外归档目录（不删），474 tests / 474 pass / 0 findings。两个发布时的坑，下次注意：① 后建 `v0.7.4` Release 时 GitHub 把「Latest」徽章给了它——补建旧版本后必须 `gh release edit <新版本> --latest` 指回；② `npm publish` 退出 0 后 registry 在 **90 秒**内仍报旧 latest（「Your package is being processed」）；验证传播要查 registry HTTP API 而不是只看 CLI 缓存。③ 直接对 `dist.tarball` 发裸 `curl` 可能得到 404——CDN 要求 npm 客户端发送的 `Accept` 头；以真实 `npm install` 的结果为准（本次实装 26 个文件与 `c07df93` 逐字节一致）。

## [0.7.4] - 2026-12-17

### 修复

- **手写 bootstrap 不再被所有门禁当作「不是 bootstrap」**（0.7.3 线上 `session-283997e5…`，the-problem-of-pain-v2）。该会话由上一任 lead 手工起草投递，正文以 `【DSH RELAY BOOTSTRAP · relay-20261217094715-0bc4e706】你是…` 开头，且把 handoff 绑定写成散文 `` `docs/relay/HANDOFF_20261217_0930_a4b98b47.md`（sha256 `0bc4…`，16,120 B；…） ``——两处都与插件认的形态不同（配置的 `policy.bootstrapMarker` 是 `[DSH-RELAY-BOOTSTRAP]`；gate 只认 `交接文件：<path>` + `handoff sha256：<64 hex>` 标签）。于是：`bootstrapMessageOf()` 找不到投递 → 不走 `bootstrap_grant`（该会话的 danger-full-access 来自工作区路径规则 `workspace_grant`）；`isBootstrapSession()` 恒为 false → `agent/request-error` 直接 `next()`，**故障转移与 0.7.3 的额度窗口订时一次都没触发**。09:49–19:15 六个回合全以 429 `RATE_LIMIT`（1308「已达到 5 小时的使用上限」）终止，每次都是用户回来说「继续」并手工切 A/B；台账里该会话 `failovers: 0`。0.7.2 把同一会话记作「链尾死路」的复现，但那是另一层：当时真正的卡点在这里。
  - `src/protocol.js` 新增导出 `isBootstrapPrompt(prompt, marker)`：先按配置 marker 精确前缀匹配；**仅当配置 marker 是默认值** `[DSH-RELAY-BOOTSTRAP]` 时，同时接受去掉方括号的同词拼写 `【DSH RELAY BOOTSTRAP`（新增导出 `BOOTSTRAP_MARKER_ALT`；其后必须是 `】`、`·` 或空白/结尾，`BOOTSTRAP-FORGED` / `BOOTSTRAPPING` 不算）。自定义 marker 不继承该变体（`[MY-RELAY-START]` 仍只认自己）。`bootstrapMessageOf()`、`index.js` 的 `isBootstrapSession()`、`src/backfill.js` 的 `bootstrap_seen` 回填，以及 `scheduledPrompt()` 批量框架里挑选 bootstrap 的硬编码（此前只认默认 marker，无视配置——自定义 marker 的 bootstrap 若与其他 reminder 同批投递，会被拼进正文而漏掉）全部改走它；`scheduledPrompt(text, marker)` 新增第二参数并由上述三处透传配置 marker。
  - `bootstrapInfo()` 按**标签是否存在**（`handoff sha256[：:]` / `交接文件[：:]`）决定分支：任一标签出现就只走标签分支，缺任一有效值即 null（显式写出的非法标签不会被别处的散文绑定顶替）；两个标签都不存在时，回退读散文绑定：反引号内的 `.md` 路径紧接一个括号（全角 / 半角），括号内无反引号地出现 `sha256` 与反引号内的 64 位 hex，且**全文恰一处**（诱饵在前或两处并存都判 null）。摘要的严格度不变（恰 64 位、第 65 位 hex 即无效、大写归一为小写）；handoff 文件照旧按审批记录与复核回执核对——**放宽的只是写法，不是证据**。
  - 真实 prompt 回放：`isBootstrapPrompt` → true；`bootstrapInfo` → `{ sha: 0bc4e706…, handoff: docs/relay/HANDOFF_20261217_0930_a4b98b47.md }`（散文绑定恰一处）；`evaluateBootstrap` → **grant**（reviewer `kimi-a/k3.1-pro`、READY、relayId 取自审批记录 `relay-20261217094715-0bc4e706`）。
- 修复上线后，该会话在下一次 429 时会被认作 bootstrap 会话并进入故障转移；但它**仍需一次失败**来触发——插件不会主动对闲置会话重放。要让会话立刻继续，仍需一次用户输入（或排程唤醒）。

### 测试

- 新增 host 用例（`test/failover.test.mjs`）：`【DSH RELAY BOOTSTRAP · …】` + 散文绑定的投递在表面 → `request-error` A → B 且记一条 `failover`；同一投递在 turn 1 / step 1 → `bootstrap_grant`（非 `workspace_grant`，relayId 取自审批记录）、之后 failover 照常；自定义 marker 下无方括号拼写不算 bootstrap；粘贴的 user 消息两种拼写都不算投递。`isBootstrapPrompt` 单元：默认与变体、前导空白、缺左括号 / 小写 / 更长方括号 tag / `BOOTSTRAP-FORGED` / `BOOTSTRAPPING` / 不在开头 → false，`】` / 空白 / `·` / 结尾作分隔 → true、自定义 marker 不继承变体、批量框架挑出变体投递。K3 R1 P1-2 回归：自定义 marker 的 bootstrap 位于 batch 第二项时被挑出（默认 marker 不认它），无 bootstrap 的 batch 仍拼接。
- 新增 host 用例（`test/handoff-gate.test.mjs`）：`bootstrapInfo` 读散文绑定；标签形式优先；单独标签 → null；63 位 / 65 位 hex → null；大写摘要归一；路径去反引号 / 非 `.md` / 路径与摘要间夹反引号 / 缩略摘要 → null；括号内尺寸可先于 sha。K3 R1 P1-1 回归：非法摘要标签（65 位 / 63 位 / 非 hex / 空）或单独路径标签与合法散文绑定并存 → null。K3 R1 P2-1 回归：诱饵绑定在前、同一绑定出现两次 → null，恰一处才读。
- `test/helpers.mjs` 新增 `bootstrapTextBracketless(digest, file, relayId)`；`failover.test.mjs` 的 `setup({ surface: 'bracketless' })`。`test/backfill.test.mjs` 补：自定义 marker 的 bootstrap 藏在 batch 第二项时回填也记 `bootstrap_seen`；无方括号拼写在默认 marker 下回填记 `bootstrap_seen`。`isBootstrapPrompt` 补全角空格 U+3000（接受）与 astral 字符（拒绝）两例。
- 完整套件 `npm test`：410 tests / 9 suites / 409 pass / **已知失败 1 条**（`test/packaging.test.mjs` hygiene，8 条发现全在未跟踪交接材料，改动前即存在）。
- K3.1-pro 代码复核（`kimi-a/k3.1-pro`，effort high，只读）：R1 NEEDS_FIX，P0 0 / P1 2 / P2 3，全部修复并加回归（见上）；R2 NEEDS_FIX，P0 0 / P1 0 / P2 1（README 漏写「提示词结尾」可为 ALT 分隔，已补），R1 五项逐条确认关闭，并独立验证真实 prompt 恰 1 处散文绑定、收紧后仍 grant；R3 NEEDS_FIX，P0 0 / P1 0 / P2 1（测试源码两行行首残留补丁 `+`，已清除；R2-1 与两个补强逐条确认关闭）；**R4 READY，P0 0 / P1 0 / P2 0**（R3-1 确认关闭，全量 410 / 409，无新发现）。回执存档：`docs/relay/RELEASE_0.7.4_K3_CODE_REVIEW.md`。

### 升级注意

- **行为变化**：以 `【DSH RELAY BOOTSTRAP · …】` 开头、或用散文 `` `<path>.md`（sha256 `<digest>` `` 绑定 handoff 的 schedule 投递，现在会被认作 bootstrap：turn 1 / step 1 走自动提权门禁（此前这类会话只能靠工作区路径规则提权），之后进入故障转移与额度窗口订时（此前一次都不触发）。证据要求不变：非 schedule 来源、sha 与审批记录 / 回执不符的，照旧拒绝。
- 修复对**已存在**的会话生效需要重新加载插件 / 重启 DSH，且该会话要在**下一次路由失败时**才会被认出；插件不会主动对闲置会话重放。
- 回填对新拼写同样生效：历史会话的 `bootstrap_seen` 会在下次回填补上。
- 安装：`plugin_manager install_bundle <仓库目录>` 或 `@joypatmos/dsh-session-relay@0.7.4`，然后重启 DSH；继续用 `link:` 指向本仓库时同样需要重启（或重新加载插件）。

## [0.7.3] - 2026-12-17

### 新增

- **额度全部打满时订时等待最早恢复的账号，到点自动切回并继续**。0.7.2 的环形转移把链走完一圈就停：所有候选都在限额里时，会话保持终端等用户。现在每条路由只要因**额度类**失败（`QUOTA` / `ACCOUNT_QUOTA` / `RATE_LIMIT` / `HTTP_429` / `HTTP_402`，或消息含 quota / rate limit / 使用上限 / 余额 / balance / credit）而关闭，就按进程记住「`provider/model` 已关闭、何时恢复」——所有会话共享（账号额度本来就共享），在窗口内环形转移**跳过**它而不是再撞一次；`maxFailovers` 的来回上限仍在，只是来回的每一跳不再打到已知关闭的账号。失败说明里写了重置时刻的，就解析出来：结构化 `retryAfter`（秒 / HTTP 日期）、消息里的墙上时钟（`2026-12-17 12:07:48`，智谱写法，按宿主本地时区读）、相对提示（`try again in 20s` / `1.5m` / `2m30s`）；过期、超过 24h 的（周限额）或不合用的当作未知。一圈都不可切且至少一条写明重置时刻时，给该会话**订时**到最早的那个重置 + 30s 缓冲（最长等 8 小时），记台账 `failover_scheduled`（`meta.at` 触发时刻、`meta.resetAt`、`meta.waitMs`、`meta.rearmed`、`meta.seq`、`meta.exhausted` 关闭路由列表）；到点由 `ctx.get('agents')` 找到仍在的会话，**按当前 Lead 链重新解析**目标（等待期间被删除 / 禁用的候选不再选中，effort 取当前配置；已不在链内则告警放弃、不计数不续跑）、重查续跑预算，切到那条路由并把「等待结束」通知（trailer 带 `resumeTrigger=timer`）交给 `whenIdle()` 续跑，记 `failover_resume`（`meta.trigger: timer`，不计入切换次数；回填按同一 key 记 `failover_resume`，不再伪增一次 `failover`）。后到的失败若给出**更早**的重置就提前订时（记新行，`rearmed: true`），更晚的不动。边界：订时续跑每会话每挂载最多 `maxFailovers` 次，用完留给用户；用户中途把会话切到链外路由则不动它（记一条告警；台账 `failover_scheduled.meta.fromProvider/fromModel` 持久化等待前的失败路由，重新挂载后守卫依旧成立）；等待期间用户停止该会话的任一回合即取消订时（台账记 `meta.cancelled: user-stop`，到点与重新挂载都不再续跑）；插件禁用 / `autoFailover` 关 / 子代理 / 未命中工作区不订时；挂载释放清掉全部订时，而配置 resync（即使 `autoBackfill=false`）不再误清订时；**重新挂载**时从台账找回仍在等待、会话仍活着、且其后没有再切换 / 续跑 / 取消的订时重新装上（按台账顺序判断，不按时间戳）；同一时刻并列时优先链首，刚失败的那条只在它严格更早时才等。
- 台账新增「等待额度恢复」/「Quota wait scheduled」类型、筛选与详情（中英同步）；`failover_resume` 的 `meta.trigger` 新增 `timer`（「额度恢复订时到点」）。
- `src/protocol.js` 新增导出 `isQuotaFailure(failure)`、`parseResetAt(failure, now)`、`RESET_AT_PARSE_HORIZON_MS`、`buildQuotaResumeMessage(...)`；`index.js` 新增导出 `QUOTA_RESUME_BUFFER_MS`（30s）、`QUOTA_RESUME_MAX_WAIT_MS`（8h）；`mount()` 接受可注入的 `options.setTimeout` / `clearTimeout`（测试用确定性计时器）。

### 修复

- 已知关闭的额度窗口在冷却期内不再被环形转移重选（此前 B 刚 429、A 也 429 时会立刻切回 B 再撞一次，白白多烧一个失败回合；这正是 0.7.2 K3 复核 P2-1）。未写重置时刻的额度失败按 5 分钟冷却。

### 测试

- 新增 host 用例（`test/failover.test.mjs`，59/59 = HEAD 37 条 − 改写 1 条 + 新增 23 条；K3 R1–R6 回归 14 条见下）：两账号 B → A 后 A 也打满 → 订时到 B（`failover_scheduled` 全字段、`resetAt` / `at` / `waitMs`、`exhausted` 列表）、到点前不动、到点切 B 并续跑（通知文案「等待结束：智谱-glm-a 限额打满后等待了额度恢复（RATE_LIMIT，已等待约 91 分钟），智谱-glm-b/glm-5.4 声明的限额窗口已恢复」——恢复的是目标 B、来源是 A、等待时长单列、`failover_resume` `trigger: timer`、不计切换次数、计时器用尽）；后到的更早重置提前订时（`rearmed: true`、`seq: 2`），更晚的不动；边界（未写重置 → 只冷却不订时；重置超 8h 不等；`autoFailover` / `enabled` 关不记不订）；每会话订时续跑最多 `maxFailovers` 次、用完不再订；用户切到链外路由则到点不切换不续跑并告警；挂载释放清计时器、之后不续跑；重新挂载只重装「仍在等待、会话仍活、其后无切换 / 续跑」的订时（已手动切换 / 会话已消失的不装）；同一 provider 多 model 按路由记关闭、兄弟 model 先试；`isQuotaFailure` / `parseResetAt` 分类与解析（结构化秒 / 小数秒 / HTTP 日期、墙上时钟、`20s` / `1.5m` / `500ms` / `2m30s`、过期 / 超期 / 不可用为 `null`）。原「A ⇄ B 来回到上限」用例改写为「已知关闭的窗口不再重选」。K3.1-pro R1 回归：P0-1 手工切到链外 → 重挂载 → 到点不切不续跑（守卫按台账持久化的失败路由）；P0-2 等待期间从链里删除 / 禁用目标 → 到点不选中并告警、effort 改动取当前值、配置 resync 不清订时；P1-3 `autoBackfill=false` 下保存配置订时仍在且到点续跑；P1-4 续跑通知回填为 `failover_resume`（同 key 去重），普通切换通知仍回填为 `failover`；P1-5 等待期间用户停止回合 → 取消订时（`meta.cancelled`），到点与重挂载均不续跑；R2 回归：P0 用户手工切到**第三条**链内路由（非来源 / 非目标）→ 到点同样不切不续跑；P1 订时已到点、通知尚在等 `whenIdle()` 时用户停止 → 续跑通知不再投递（无 timer resume 行）。R3 回归：到点后 `whenIdle()` 拒绝（通知 park）→ 已到点条目释放，其后更晚重置的关闭窗口仍能重新订时；已取消的到点通知的旧 idle 回调兑现时既不投递、也不碰同会话的新订时（每次到点带 generation，回调按 generation 核对）；取消行的键取该会话台账最大 seq + 1（`#cancel#<seq>`），同一 tick 内乃至跨重挂载都不与订时行或更早的取消行撞键。R4 回归：已取消的到点通知在 `whenIdle()` 拒绝时同样不 park（直接丢弃）；两次重挂载之间各自取消的等待两行都保留、第三次重挂载不会把已被取消的等待装回。R5 / R6 回归：旧到点通知的 `whenIdle()` 拒绝时，只要它已被取消、或该会话已有更新的等待（按每次到点分配的 generation 比较——即便新一代已投递并释放条目；或仅装上计时器），就不 park；先释放自己的条目再判定。新增 client 用例：`failover_scheduled` 中英渲染（含触发时刻）、`trigger: timer` 标签、筛选列表含新类型；`kind.` / `resumeTrigger.` 字典键同步。`test/helpers.mjs` 新增 `fakeTimers()`。
- 变异验证（scratch 副本）：去掉「跳过已知关闭窗口」→ 6 条失败；去掉用户接管守卫 → 2 条；去掉并列时链首优先 → 1 条；释放不清订时 → 2 条；订时续跑不设上限 → 1 条；去掉到点重校验链 → 1 条；去掉用户停止取消 → 1 条；接管守卫放宽为「仍在链内」→ 1 条；去掉到点后待投递登记 → 1 条；`whenIdle()` 拒绝分支不释放已到点条目 → 1 条；去掉 generation 核对 → 1 条；已取消的到点通知在拒绝时仍 park → 1 条；取消键改回每挂载重置的计数器 → 1 条；拒绝守卫只认已到点的新等待 → 1 条；拒绝守卫去掉 generation 比较 → 1 条；去掉链外接管守卫 → 2 条；去掉回填 timer 分支 → 1 条；backfill 清计时器时连带清订时 → 1 条。
- 完整套件 `npm test`：404 tests / 9 suites / 403 pass / **已知失败 1 条**（`test/packaging.test.mjs` hygiene 基线，8 条发现全在未跟踪交接材料）。

### 升级注意

- **行为变化**：所有候选都在限额里且至少一条写明重置时刻时，bootstrap 会话会在最早重置 + 30s 后自动切到那条路由并开启下一回合（消耗该账号额度），不再等用户输入；不想这样就把「额度耗尽自动切换」取消勾选（订时随之关闭），或把 `maxFailovers` 设为 0。
- **已知边界**：用户手工切到**目标**路由后到点，会再 select 一次（等价 no-op）并发一条续跑通知——路由不会切错，下一回合仍会开（K3 R1 评为 P2-accepted）。重置时刻只在失败消息说了的时候才解析；宿主本地时区读墙上时钟（智谱为 +08:00，异地运行需注意）。额度恢复由提供方声明的时刻决定，不额外探测——到点若仍限额，会按普通切换再走一圈（受 `maxFailovers` 与订时续跑上限约束）。`failover_scheduled` 行不进回填（仅实时），重新挂载靠它重装订时。
- 安装：`plugin_manager install_bundle <仓库目录>` 或 `@joypatmos/dsh-session-relay@0.7.3`，然后重启 DSH；继续用 `link:` 指向本仓库时同样需要重启（或重新加载插件）。

## [0.7.2] - 2026-12-17

### 修复

- **链尾不再是死路：故障转移环形回到链首**。0.7.1 及之前的故障转移只沿 Lead 链向**后**找（`chain.slice(fromIndex + 1)`）：会话若正停在链的最后一条路由上，它失败时后面没有候选，`target === null` 直接 `next()`，「额度耗尽自动切换」看起来像没生效。线上 `session-283997e5…`（the-problem-of-pain-v2，链 `[智谱-glm-a, 智谱-glm-b]`）复现：会话按用户提示改用 glm-b 后，10:28 glm-b 返回 429 `RATE_LIMIT`（1308「已达到 5 小时的使用上限」），DSH 自己重试 5 次后 `turn/end error`；台账里该会话 `failovers: 0`，没有任何切换——而同时 glm-a 已恢复可用。现在从失败路由向后找，找不到就环形回到链首继续找：永不重选刚失败的那条（model 已知时按 provider + model 精确排除），provider 目录不可见的候选照旧跳过；台账 `failover` 事件新增 `meta.wrap`（`true` = 目标排在失败路由之前，两条路由的链里 B → A 为环形、A → B 仍是向后）。`maxFailovers`（默认 2）仍是每会话总上限：两条都耗尽的路由来回切到上限即停，不会无限续跑。
- 顺带修正文案：README 中英「路由故障转移」、`docs/DETAIL.md` 与设置页两处提示由「链尾不再切换」改为说明环形回退与上限。

### 新增

- **「额度耗尽自动切换」勾选框**：设置页「Lead 指挥链」卡片在选择 `availability`（按可用性顺序）或 `round-robin`（按会话轮询）时，单选项下方多出一个勾选框「额度耗尽自动切换」，默认勾选。它复用既有的全局开关 `autoFailover`，与「高级」里的「路由失败时自动切换」是同一个开关，两处联动；勾选后 bootstrap 会话的路由遇到额度 / 限流 / 鉴权 / 传输 / 5xx 失败时按候选顺序切到下一个可用路由（链尾环形回到链首）并自动继续。`inherit` / `lock` 下不显示勾选框（前者插件不选路由；后者只钉死 `relay_route` 的首选，故障转移仍走整条链——该开关在这两个策略下依旧生效，可在「高级」卡片修改），但开关值保留。

### Backlog

- 复核方的真实额度 / 凭据探测（需要发起真实调用）。
- `round-robin` 复核方策略（Lead 链已有 `round-robin`）。
- 非 loopback 部署下的鉴权与显式放行。
- 故障转移续跑的收尾（0.7.1 复核 P2 #5 / #6 与线上观察）：挂载扫描跳过仍在运行的会话（需要宿主公开 running 指示器）；扫描改为单次收件箱写入（替换而非「移除 + 排队」），避免中间崩溃丢通知与一次并不存在的「取消」事件；续跑通知因用户已排队消息而再次滞留时，于下一次 idle 复核补发（按通知 id 去重）。
- 故障转移的「最近失败」冷却（0.7.2 K3 复核 P2-1）：环形回退后 B → A → B 的来回靠 `maxFailovers` 兜底，每来回一次多烧一个失败回合；后续按会话记录 (provider, model) 的失败时刻与（可解析时的）重置时间，冷却期内跳过刚失败的路由，避免立即切回仍在上限里的那条。

### 测试

- 新增 host 用例：B → C 后 C 环形回到 A（`meta.wrap` 真 / 假、`to.priority`、达到上限后 A 自身失败保持终端）；线上形状 `[智谱-glm-a, 智谱-glm-b]` 会话停在 B、B 返回 429 `RATE_LIMIT` 时切到 A，只探测被环绕到的候选、从不重探刚失败的那条，`meta` 全字段断言、续跑 `deferred`；A ⇄ B 来回最多到 `maxFailovers` 即 `next()`（两条路由的链里 A → B 为向后、B → A 为环形）；环形途中跳过目录不可见的候选且永不重选失败路由；同一 provider 多 model 的链尾 model 环形到该 provider 更早的 model；同一 (provider, model) 以另一个 id 重复出现时不得被用来重选刚失败的路由（校验只拒重复 id）。原「C 为链尾保持终端」「provider 最后一个 model 保持终端」两条用例按新语义改写；「A → B → C 续跑」用例的链尾终端改为「上限已到」。变异验证：把环形改回只向后 → 5 条失败；`meta.wrap` 恒真 → 2 条失败；去掉「不重选失败路由」的 continue → 1 条失败。
- 新增 client 用例：勾选框只在 `availability` / `round-robin` 下显示、默认勾选、取消后「高级」里的开关同步变为关、切换策略隐藏勾选框时开关值保留、保存时写入全局 `autoFailover`。
- 完整套件 `npm test`：381 tests / 9 suites / 380 pass / **已知失败 1 条**（`test/packaging.test.mjs` 的 hygiene 断言「仓库不携带宿主路径…」：8 条发现全部落在未跟踪、受审批 sha 绑定的交接材料 `docs/relay/HANDOFF_20261215_1100_a2e8b608*.md` 与 `docs/relay/HANDOFF_20261215_1218_5adb3e6d*.md`，改动前即存在）。同文件的 `npm pack --dry-run` 用例取决于沙箱能否写 `~/.npm` 缓存：受限沙箱下以 `npm error path …/_cacache` 失败（复核时如此），不受限沙箱下通过；与代码无关。
- K3.1-pro 代码复核（`kimi-a/k3.1-pro`，effort high，只读）：`docs/relay/RELEASE_0.7.2_K3_CODE_REVIEW.md`，verdict READY，P0 0 / P1 0 / P2 1（P2-1 记入 Backlog）。

### 升级注意

- **行为变化**：停在链尾的 bootstrap 会话遇到额度 / 限流 / 鉴权 / 传输 / 5xx 时，若链上别的候选目录可见，会自动切到它（包括链首）并自动续跑；此前这种情况保持终端，等用户手动 `relay_route` 切回。
- 台账 `failover` 事件新增 `meta.wrap`（布尔）；`meta` 为经 `sanitizeMeta` 过滤的自由对象，旧版本读取时只是不显示该字段。
- 安装：`plugin_manager install_bundle <仓库目录>` 或 `@joypatmos/dsh-session-relay@0.7.2`，然后重启 DSH；继续用 `link:` 指向本仓库时同样需要重启（或重新加载插件）。

## [0.7.1] - 2026-12-15

### 修复

- **路由切换后自动继续，不再卡住**：0.7.0 的故障转移在 `agent/request-error` 里切换路由后立刻 `agent.followup()` 排队通知。但 DSH 的 loop 只在驱动处于 maintenance 或已中止时才锁存唤醒，正在运行的驱动会在下一个回合边界自行领取队列——而失败的回合到不了那个边界：监听器不返回 `{ kind: 'retry' }`，失败保持终端，`turn/end` 以 error 收尾，驱动带着停在 `next-turn` 收件箱里的通知进入空闲，会话就此卡住，直到用户再输入一条消息。两个 bootstrap 会话（`session-6590126c…`、`session-17093366…`）在 `智谱-glm-a` 触发 429 `RATE_LIMIT`（5 小时用量上限）后同时复现。`{ kind: 'retry' }` 也救不了：重试复用 step 已固定的选择，仍会打到刚失败的路由。现在切换路由后通知等待 `agent.whenIdle()`：失败回合一关闭，就从空闲状态把同一条通知 `followup()` 进去——这会唤醒驱动开启下一回合，领取通知并按新路由继续；宿主没有 `whenIdle()`、它同步抛错或返回的不是 promise 时退回 0.7.0 的立即排队（无法证明驱动已静默，就不在可能仍在失败的回合上续跑），`whenIdle()` 拒绝时通知仍排队但记为未续跑。失败回合被用户停止（signal 已中止）时不续跑；挂载在失败回合关闭前被释放（插件卸载 / 升级）时，通知同样按 0.7.0 的方式排队、不记续跑，而不是被静默丢弃——下一次挂载扫描仍能捞回。
- **已知边界（记录在案，Backlog 跟进）**：`failover_resume` 记的是「通知已交给 `followup()`」而非「已被领取」——挂载扫描遇到仍在运行的会话时只排队，该回合若被用户停止（收件箱被清空）通知随之丢失；续跑通知排在用户已排进 `next-turn` 的消息之后（每回合只领取一条），若那一回合以非路由错误结束或被停止，通知会再次停在收件箱直到下一次输入；扫描的「先移除再排队」是两次独立的收件箱写入，中间崩溃会丢通知。
- **已卡住的会话自动解锁**：`agent/created`（会话恢复 / 重新打开）与插件挂载时各做一次扫描：已命中工作区、已启用故障转移的会话，若 `next-turn` 收件箱里仍停着本插件的 `[DSH-RELAY-FAILOVER]` 通知，就先移除再用 `followup()` 重新排队同一条（创建期间 DSH 会锁存唤醒并在创建完成后释放；空闲驱动则立即开启回合）；收件箱里其他消息、没有 id 的消息、他人写的带标记消息一律不动；重新排队失败时把通知放回原位。子代理与其他工作区不扫描。
- **`relay-meta` 保留 Unicode provider**：`metaToken` 的 `\w` 只认 ASCII，`智谱-glm-a` 被写成 `-glm-a`，回填得到的台账 `from` / `to` 因此失真；现改为保留任意文字的字母与数字（`\p{L}\p{N}`），标点白名单与 80 字符上限不变。

### 新增

- **事件类型 `failover_resume`**（仅实时）：切换后自动继续——通知已交给 `followup()` 一次即记一条（不代表已被领取），key `failover_resume#<通知 id>`，`provider` / `model` 为续跑所用路由（切换目标，或扫描时 `agent.model.current()` 的 pending 选择，取不到才回退通知的 `relay-meta`），`meta.trigger` 为 `idle`（失败回合结束后）/ `created`（会话重新打开时）/ `mount`（插件重新加载时），`meta.code` 为触发切换的失败码；不计入「故障转移」次数。`failover` 事件新增 `meta.resume`（`deferred` / `immediate`）。
- 台账新增「切换后续跑」/「Failover resume」标签、筛选与详情文案（中英同步；未知 `meta.trigger` 原样显示）。

### 测试

- 新增 host 用例：切换后通知在 `whenIdle()` 前不排队、空闲后同一条通知唤醒并记 `failover_resume`；A → B → C 每次切换各续跑一次、链尾保持终端；用户停止 / 已中止信号不续跑；无 `whenIdle` / 同步抛错 / 返回非 promise（`undefined`、`null`）退回立即排队，裸 thenable 仍按 promise 等待；`whenIdle` 拒绝时通知停在队列且不记续跑；`followup` 抛错只告警；挂载释放后（`whenIdle` 兑现或拒绝）通知排队、不记续跑；`relay-meta` Unicode；`agent/created` 与挂载扫描（只动本插件通知、无 id / 他人消息不动、重新排队失败放回原位、`enabled` / `autoFailover` / 工作区 / 子代理排除、无注册表不告警；扫描台账的路由取自 `agent.model.current()`，0.7.0 写下、provider 被 ASCII `metaToken` 截成 `-glm-b` 的旧格式通知不再污染台账，取不到时回退 `relay-meta`）；`failover_resume` 为已知类型。
- 新增 client 用例：`failover_resume` 中英渲染、`meta.trigger` 标签与未知 trigger 回退；`kind.` / `resumeTrigger.` 字典键同步；host-wiring 监听器列表加入 `agent/created`。
- 完整套件 `npm run check`：376 tests / 20 files，**已知失败 1 条**（`test/packaging.test.mjs` 的 hygiene 断言「仓库不携带宿主路径…」），其余 0 fail。该失败来自 8 条宿主路径发现，全部落在未跟踪、受审批 sha 绑定的交接材料 `docs/relay/HANDOFF_20261215_1100_a2e8b608*.md`（5 条）与 `docs/relay/HANDOFF_20261215_1218_5adb3e6d*.md`（3 条），改动前即存在，与本次代码无关。

### 升级注意

- **行为变化**：命中工作区的 bootstrap 会话在路由故障转移后会自动开启下一回合并消耗新路由额度，不再等待用户输入；用户在失败回合里按下停止则不续跑。
- **插件重新加载或 DSH 重启后**，此前卡住且仍开着（或被重新打开）的会话会自动续跑一次（台账记 `failover_resume`，`meta.trigger` 为 `mount` / `created`）。
- **新增事件类型 `failover_resume`**：回滚到 0.7.0 时旧版本加载台账会把这类行当作未知类型丢弃，不影响其余数据。
- 安装：`plugin_manager install_bundle <仓库目录>` 或 `@joypatmos/dsh-session-relay@0.7.1`，然后重启 DSH；继续用 `link:` 指向本仓库时同样需要重启（或重新加载插件）。

## [0.7.0] - 2026-12-15

### 新增

- **「Lead 指挥链」与「干活模型（Worker）」卡片新增「探测」按钮**：新增只读接口 `POST /probe-routes`，按面板当前草稿的 `lead` / `worker` 块（含未保存的候选，按保存规则校验，失败返回 400 `invalid_routes`）逐行报告 provider 目录登记情况——启用或未启用的路由都会查询，`source` 为 `draft` / `saved`；探测只读取目录、从不写入，`relay_lead` / `relay_worker` / `relay_route` 仍只读取已保存配置。两张卡片的探测答案各自独立：编辑某张卡片只清空该卡片的答案，保存、放弃、恢复默认或重新加载配置会清空三张卡片的答案；界面文案中英同步，并补 host / client 测试（含迟到响应不得回填已清空答案的回归用例）。

### 修复

- **「探测」改为描述面板当前列表（含未保存候选）**：`POST /probe` 此前只读取已保存配置，新增候选后点「探测」，新行永远停在「未探测」，看起来像探测失效。现在面板把当前 `reviewers` 草稿随请求提交（仍然只读，并走保存校验），返回 `source: 'draft'`；`relay_reviewers` / `relay_lead` 仍只读取已保存配置，未保存的候选在保存前不会进入接力链。界面文案改为说明这一区别（中英同步），并补 host / client 测试。

### 测试

- 新增 host 用例：`/probe-routes` 的草稿 lead / worker 描述、只读证明、空 body 回落到已保存配置、非法块 400 `invalid_routes`、`force` 绕过缓存，以及 lead-only / worker-only 只读取各自 provider。
- 新增 client 用例：三张卡片的探测请求体（含未保存草稿）、逐行目录标签、未保存标记、按卡片清空、失败路径，以及「迟到的探测响应不得回填已清空答案 / 不得阻塞下一次探测」的令牌回归（去掉守卫或用例失败）。
- 完整套件 `npm run check`：358 tests / 20 files / 0 fail，hygiene 0 findings。

### 升级注意

- **新增只读接口 `POST /api/dsh-session-relay/probe-routes`**，只用于面板三张候选卡片的「探测」；配置格式不变，无需迁移。
- 面板刷新后会多出 Lead / 干活模型两张卡片的「探测」按钮；探测按当前（含未保存）列表返回目录可见性，`relay_lead` / `relay_worker` / `relay_route` 仍只读取已保存配置，保存后才进入接力链。
- 安装：`plugin_manager install_bundle <仓库目录>` 或 `@joypatmos/dsh-session-relay@0.7.0`，然后重启 DSH；继续用 `link:` 指向本仓库时同样需要重启。

## [0.6.0] - 2026-12-15

### 新增

- **Lead 指挥链**：新增 `lead` 配置段与 `src/lead.js`。四种策略——`inherit`（默认，插件不选，保持会话模型）、`lock`（首个 step 固定到第一个启用候选，`relay_route` 只放行它）、`availability`（按顺序取第一个目录可见且思考档受支持的候选）、`round-robin`（进程内游标按会话轮转起点）。候选顺序同时是故障转移顺序，每条候选自带 `effort`；自动选择只在命中工作区的非子代理会话的 `agent/pre-step` 发生，每会话最多一次，子代理与未命中会话不受影响；配置热重载会清空标记，使策略改动对已处理会话重新生效。新增只读工具 `relay_lead`（策略、候选目录事实、当前会选中的候选、当前路由是否允许、worker 角色）。设置页新增「Lead 指挥链」卡片（策略单选、行内 effort、增删改排序）。
- **干活模型（worker）**：新增 `worker` 配置段，默认开启，候选默认 `智谱-glm-a` / `智谱-glm-b` 的 `glm-5.4`（统一 `effort: high`）。开启后 `relay_due` 多一行「分工（Lead 指挥链）」，提示先 `relay_worker(action=pick)` 再创建实现子代理；新增只读工具 `relay_worker(action=list|pick)`，只做目录探测，**绝不创建子代理**。设置页新增「干活模型（Worker）」卡片（启停、全局 effort、候选行内编辑）。
- **provider / model 正则放宽为 Unicode**：`PROVIDER_MODEL_PATTERN` 由 ASCII 改为 `/^[\p{L}\p{N}._:/@+-]{1,80}$/u`，使 `智谱-glm-a` 这类 CJK provider id 可以保存（host 与 client 两处同步）；原有 ASCII 值不受影响。
- **路由链改为配置驱动**：`relay_status` / `relay_route` / 故障转移都读取 `lead` 配置的启用候选；`src/protocol.js` 删除硬编码 `ROUTES`，`[DSH-RELAY-FAILOVER]` 通知与 `relay_due` 文案按配置构造。

### 修复

- **Lead 自动选择失败时不再逐 step 重试（K3 复核 P1-1）**：此前只有部分成功路径写入「已选择」标记，目录无可用候选、宿主缺 `model.select`、选择被拒绝时会在每个 step 重新探测并告警，`round-robin` 游标还会按 step 增长。现新增 `leadAttempted` 标记，在子代理判断之后、首次异步选择**之前**原子记录：每会话只尝试一次，失败/拒绝/抛错都不重试；只有真正的 `round-robin` 会话消耗一次游标，且按会话而非 step 推进。
- **同一 provider 多模型时故障转移不再重选刚失败的 model（K3 复核 P1-2）**：`agent/request-error` 的 `fromIndex` 原只按 provider 匹配第一条候选，`p/m1 → p/m2 → p2/m3` 链上 `p/m2` 失败会再次选中 `p/m2` 直至耗尽 `maxFailovers`。现优先用 `currentRouteOf(agent)` 的 provider + model 精确定位失败路由，并在候选循环里排除该路由；只有当前 model 无法确定时才回退到该 provider 的第一条候选，回退事实写入台账 `meta.fromModel` / `meta.fromModelKnown` / `meta.exactRoute`。

### 测试

- 新增 `test/lead.test.mjs`：四种策略、`lock` 白名单、worker 选择、`relay_lead` / `relay_worker`、`relay_due` 分工行、配置驱动故障转移。
- 新增 K3 P1-1 回归：availability 无候选时跨 60 秒目录缓存 TTL 的两个 step 仍只探测一次、只告警一次；选择被拒绝时不重试，且失败的 round-robin 会话只消耗一个游标槽。
- 新增 K3 P1-2 回归：`p/m1 → p/m2 → p2/m3` 链上 `p/m2` 失败切到 `p2/m3` 而非重选 `p/m2`；`p/m2` 为链尾时保持终端；当前 model 不可知时走 provider 回退并在台账记录 `fromModelKnown:false` / `exactRoute:false`。
- 完整套件 `npm run check`：351 tests / 20 files / 0 fail，hygiene 0 findings。

### 升级注意

- **新增 `lead` / `worker` 配置段**，都有内置默认值，无需迁移；`lead.strategy` 默认 `inherit`，升级后主模型行为与 0.5.0 一致。事件类型与数据格式不变。
- **`worker.enabled` 默认开启**：升级后命中工作区的 `relay_due` 会多一行「分工（Lead 指挥链）」；没有默认的 `智谱-glm-a` / `智谱-glm-b` 时，请在「设置 → 干活模型」改候选或关闭，否则该行只是建议、不会失败。
- **provider / model 正则放宽为 Unicode**：CJK provider id 现在可以保存；原有 ASCII 值不受影响。
- **工具数变为 7 个**（新增 `relay_lead` / `relay_worker`），设置页新增两张卡片。
- **故障转移更精确**：同一 provider 多模型时不再重选刚失败的 model，并在台账记录 `meta.fromModel` / `meta.exactRoute`。
- 从 0.5.0 升级的安装步骤：`plugin_manager install_bundle <仓库目录>` 或 `@joypatmos/dsh-session-relay@0.6.0`，然后重启 DSH；继续用 `link:` 指向本仓库时同样需要重启。从 0.4.5 或更早版本升级会同时获得 0.5.0 的 `relay_handoff_check`。
- 旧会话里已经注入的 `relay_due` / gate 文案不变；新文案只对升级后新注入的通知生效。

## [0.5.0] - 2026-12-14

### 新增

- **只读预检工具 `relay_handoff_check`**：bootstrap 审批门禁只在下一会话启动时才校验「handoff + 审批记录 + 复核回执」的绑定；回执格式错误（`verdict:` / `p0:` 写在 ```yaml 围栏外）此前要浪费一轮排程 + 一个废弃会话才暴露。新工具在 `src/handoff-gate.js` 新增导出 `checkApproval({ root, handoff, sha256, approvalSuffix })`，复用既有的路径解析、有界读取与 `checkBinding`，不写文件、不写台账、不授权、不放宽门禁（`parseReceiptVerdict` 语义不变）。拒绝码包括 `expected-sha-invalid`、`handoff-sha-mismatch`、`approval-missing`、`approval-unreadable`、`review-verdict-block-missing`、`review-sha-mismatch` 等；`index.js` 注册同名工具，并按首个 reason code 返回可执行的 `next` 修复建议。
- **流程文案**：`relay_due` 交接第 4 步改为「approve 后先调 `relay_handoff_check` 预检（必须 `ok=true`），再用 `schedule_create(target=new_once, +1min)` 自动开启下一会话」；`[DSH-RELAY-GATE]` 门禁通知的「下一步」补充「先在当前会话运行 `relay_handoff_check` 预检，通过再重新排程」。

### 测试

- `test/handoff-gate.test.mjs` 新增 `checkApproval` 用例：合法 fenced READY/0 回执 → `grant`；裸行回执（本次事故形态）→ `review-verdict-block-missing`；审批记录缺失 → `approval-missing`；错误 `sha256` → `handoff-sha-mismatch`、非法格式 → `expected-sha-invalid`；handoff 路径越界（`../x`）→ 拒绝且不抛异常。
- `test/api.test.mjs` 断言 `relay_handoff_check` 已注册、未命中工作区时返回 `ok:false` 且 reason 含 `no workspace rule`，并对命中工作区的 fixture 断言一次 `grant` 与一次 `deny`。

### 升级注意

- 本版不改配置键与数据格式；从 0.4.5 升级无需迁移配置。
- 重装插件并重启 DSH 后新工具与新文案才生效（`plugin_manager install_bundle <仓库目录>` 或 `@joypatmos/dsh-session-relay@0.5.0`，然后重启 DSH；继续用 `link:` 指向本仓库时同样需要重启）。
- 旧会话里已经注入的 `relay_due` / gate 文案不变；新文案只对升级后新注入的通知生效。

## [0.4.5] - 2026-12-14

### 修复

- **路由故障转移通知不再抑制 `relay_due` 接力提醒**：`src/protocol.js` 的 `alreadyInjected()` 过去只检查会话表面是否存在 `source.kind === 'session-relay'` 的消息；由于路由故障转移通知（`[DSH-RELAY-FAILOVER]`）为兼容历史日志回填也共用该 `source.kind`，一旦会话触发过 failover，后续上下文越过硬线时 `relay_due` 会被永久抑制、不会注入，只能人工提醒。现改为同时校验 `source.kind === RELAY_SOURCE` 且 `classifyRelayText(textOf(message)) === 'relay_due'`（与 `src/backfill.js` 同源按 marker 分类），使 failover / gate / decision 等非接力通知均不再抑制 `relay_due`，且保留 `source.kind` 守卫防止普通消息误判。

### 测试

- `test/decision.test.mjs` 新增 `alreadyInjected` 单元测试，覆盖仅含 failover 通知（`false`）、仅含 `relay_due` 通知（`true`）、两者共存（`true`）以及非 `RELAY_SOURCE` 来源伪造 `[SESSION-RELAY]` 文本（`false`）；同步更新 gap surface 用例的 fixture 携带 `RELAY_DUE_MARKER`。
- `test/guard.test.mjs` 新增回归测试：模拟 failover 通知已落到 surface 后驱动高于硬线的 `agent/pre-step`，断言 `relay_status.relayInjected` 先为 `false`、本步折叠出一条 `relay_due` 且台账仅追加一条 `relay_due`；`relay_due` 落面后再走一步高于硬线的 `pre-step`，断言 `relayInjected` 为 `true` 且不再重复注入。

### 升级注意

- 本版只改 `alreadyInjected()` 的判定，不改配置键与数据格式；从 0.4.4 升级无需迁移配置。
- npm 发布后：`plugin_manager install_bundle @joypatmos/dsh-session-relay@0.4.5`，然后重启 DSH 才会加载；继续用 `link:` 指向本仓库时同样需要重启。
- 已经在旧版本错过 `relay_due` 的存量会话不会补注入；它们下一次越过硬线时按新逻辑正常注入。

## [0.4.4] - 2026-12-14

### 变更

- **接力一律自动开新会话**：决策规则新增第 4 条，`relay_due` 交接第 4/5 步改为强制用 `schedule_create(target=new_once)` 自动开启下一会话；禁止要求用户手动新建/开启会话，也不得把「手动开新会话」写进 `ask_user_question` 选项。已自动排程后不得重复排程；自动开启失败先重试一次，仍失败才只读报告并给出可执行的重试参数。

### 升级注意

- 本版只改注入文案与文档，不改配置键与数据格式；从 0.4.3 升级无需迁移配置。
- 本地安装：`plugin_manager install_bundle <仓库目录>`；npm 发布后用 `plugin_manager install_bundle @joypatmos/dsh-session-relay@0.4.4`。安装后需重启 DSH 才会加载新文案。
- 升级后，命中工作区的会话会在每回合首步看到决策规则第 4 条：接力/续作一律自动开启新会话。

## [0.4.3] - 2026-12-13

### 修复

- **客户端 ModuleLoader 注册 id 对齐 scoped 包名**：`client.js` 中 `window.__ModuleLoader__.load({ id })` 由裸名 `dsh-session-relay` 改为 `@joypatmos/dsh-session-relay`（与 `package.json` 的 `name` 一致）。0.4.2 改为 scoped 包名后该 id 未同步更新，导致 DSH 0.2.2-rc.5 的 client-modules 报 `loaded without registering "@joypatmos/dsh-session-relay"`，Web GUI 左侧「会话接力」侧边栏入口与面板不出现（宿主侧接口与工具不受影响）。

### 测试

- `test/client.test.mjs` 新增回归测试，断言客户端通过 `window.__ModuleLoader__.load` 注册的 `id` 与源码字面量均严格等于 `package.json` 的 `name`（且不再等于裸名）。
- `test/host-wiring.test.mjs` 与 `test/config.test.mjs` 中的宿主 loader fixture 的 `entry.options.name` 同步为 `@joypatmos/dsh-session-relay`，与真实 scoped profile 对齐。

### 升级注意

- npm 上已发布的 0.4.2 的 `client.js` 带有同一缺陷，建议直接升级到 0.4.3（`plugin_manager install_bundle @joypatmos/dsh-session-relay@0.4.3` 后重启 DSH）。
- 仅从 0.4.2 升级无需改动 profile `cordis.patch.yml`；从 0.4.2 之前的裸名版本升级请按 README「从 0.4.2 之前的版本升级」步骤迁移并直接安装 0.4.3。

## [0.4.2] - 2026-12-13

### 变更

- **npm 包名改为带 scope**：`dsh-session-relay` → `@joypatmos/dsh-session-relay`，并以 public 发布（`publishConfig.access`）。裸名 `dsh-session-relay` 在 npm 上属于另一个不相关的插件，本账号无法发布。仓库地址、HTTP 前缀 `/api/dsh-session-relay`、数据目录 `$DSH_HOME/session-relay/`、插件行 id `session-relay`、`/version` 返回的 `name` 均不变。
- **`cordis.patch.yml`**：插入行的 `name:` 改为带双引号的 `"@joypatmos/dsh-session-relay"`（YAML 裸标量不能以 `@` 开头）。
- **README**：新增 npm 安装方式（`plugin_manager install_bundle @joypatmos/dsh-session-relay@0.4.2`）与升级迁移步骤（含覆盖行 `name:` 必须显式修改）。
- **检查与测试**：`npm run check` 的包名、仓库名、行 id 拆成不同常量，新增 scoped 形式、`publishConfig` 与 patch 引号行断言；`packaging.test.mjs` 的 tarball 文件名断言绑定当前 `package.json` 版本。

### 行为边界

- 0.4.2 是打包/命名发布：运行时代码（守卫、bootstrap 提权、路由故障转移、决策交互约束、面板、HTTP 接口）与 0.4.1 相同，只有 `index.js` 导出的 `version` 变为 `0.4.2`。

### 升级注意

- 已安装旧包（裸名 `dsh-session-relay`）的 profile 必须迁移：先 `plugin_manager remove_bundle dsh-session-relay`，再安装新包；`remove_bundle` 不会删除 profile `cordis.patch.yml` 里已有的 `- id: session-relay` 覆盖行，必须把该行的 `name:` 显式改为 `"@joypatmos/dsh-session-relay"` 并保留 `config`，否则 DSH 会因 name mismatch 跳过整段覆盖配置。
- 迁移完成前不要重启或触发重组：此时 bundle 要解析 scoped 名，profile 的 `node_modules` 里还没有，会 `MODULE_NOT_FOUND`。
- 回滚：恢复 profile 的 patch / manifest / lock 文件后必须重装依赖以重建旧的 `node_modules` 链接，只恢复文件不够。
- 详细步骤见 README「从 0.4.2 之前的版本升级」。

## [0.4.1] - 2026-12-12

### 修复

- **终态判定修正**：`agent/turn-stopping` 不再把「本 turn 任意历史位置调用过 `ask_user_question`」当作终态合规。现在反向扫描当前 turn 的最新 `assistant/message`：只有规范化正文恰好是「已完成，无需决策」才免催，本 turn 较早的提问不再提供整回合免疫。修复场景：先提问、用户回答、继续执行多个步骤、最后用长文本收尾的 turn（0.4.0 事故形态）。
- **relay_due 收口文案**：交接完成后的第 5 步改为：若还需要用户决定下一步（例如立即开新会话 / 先审阅 handoff / 暂停），必须调用 `ask_user_question` 给出 2–4 个选项；只有用户已明确停止时才直接转只读并报告 RELAY-APPROVED。

### 行为边界

- 仍是 best-effort：每 turn 至多一次 steer，模型收到催办后仍可能再次输出长文本；`decision.enforce` 不是宿主硬门禁。
- 精确完成句只匹配整个规范化正文（忽略空白与结尾句号/感叹号）；把它埋在长总结里不算合规。
- 读取异常、事件 hole、非法 `session.seq`、20,000 上限仍按 unknown 告警跳过；surface/Map 幂等、作用域与 0.4.0 相同。

### 升级注意

- **0.4.0 → 0.4.1 行为变化**：在曾提问的 turn 里，若最后以普通文本收尾（不是精确完成句），现在会收到一次催办；模型若确认完成，回复一行「已完成，无需决策」即可免催。
- 配置键与默认值不变，无需迁移。

## [0.4.0] - 2026-12-12

### 新增

- **决策交互约束（decision gate）**：命中工作区规则的会话默认启用两段式决策约束：
  1. **每回合首步规则注入（`agent/pre-step`）**：在每个回合首次见到该会话时追加一条 `[DSH-RELAY-DECISION]` 规则消息，要求凡需要用户拍板的事项必须调用 `ask_user_question` 给出 2–4 个选项，不得仅在正文列出选项后停在回合末；若确已完成或用户已明确停止，则显式声明「已完成，无需决策」。使用独立 `source.kind = 'session-relay-decision'`（`form: 'notice'`），绝不复用 `session-relay`，因此不会压制 `relay_due`。
  2. **回合末催办（`agent/turn-stopping`）**：当本回合即将结束且从 `session.seq - 1` 向前扫描至 `turn/start` 或 `0`（安全上限 20,000 条事件）确认本回合未调用 `ask_user_question` 时，通过 `agent.steer` 至多尝试催办一次；成功时记录 `decision_nudge` 台账事件（key `decision_nudge#<sessionId>#<turn>`）。
- **配置项 `decision: { enabled: true, enforce: true }`**：默认全开；纳入语义校验、`sanitizeConfig` 与 schemastery 原生 schema（顶层 `.volatile()`）。`decision.enabled = false` 时关闭注入与催办；`decision.enforce = false` 时仅注入规则、不催办。
- **`relay_status` 与面板支持**：`relay_status` 输出新增 `decision: { enabled, enforce }` 并在描述末尾说明该约束；设置页「高级」卡片新增两个开关；`EVENT_KINDS` 与台账筛选新增 `decision_nudge`（中「决策催办」/ 英「Decision nudge」）。

### 行为边界

- **跨挂载与淘汰的幂等去重**：同一挂载内由两张 5,000 条上限的 per-session Map 快速去重（超出后按顺序淘汰最旧条目）；跨重挂载或 Map 淘汰后，动作前会再查会话面（`surfaceMessages`）是否已有本 turn 的 `decision_rule` / `decision_nudge` `relay-meta` 消息，已有则同步 Map 并跳过，不再重复注入或催办。
- **至多一次尝试**：通过全部跳过条件后即记入本回合已尝试；`agent.steer` 缺失或抛错只写告警日志、同回合不重试、不记台账。
- **插件在回合中途挂载时**（首次见到 `step > 1`）若会话面尚未有本 turn 的规则消息，也会为该回合注入一次，随后同回合不再重复注入。
- **安全扫描边界（宁漏催、不误催）**：若本回合已经调用过 `ask_user_question`，回合末催办直接跳过；扫描设 20,000 条安全上限，触顶、`session.seq` 不可用或事件读取异常时均视为「未知」并写告警跳过催办（只可能漏催，不会误催）。
- **纯问答回合也至多尝试一次**：在命中工作区且 `decision.enforce` 开启时，未调用 `ask_user_question` 的纯问答回合在回合末会被尝试催办一次，要求回复一行「已完成，无需决策」后结束；扫描未知时跳过本次、`agent.steer` 失败同回合不重试，因此不保证出现。如不需要催办，可在「设置 → 高级」关闭「回合末催办」。
- **防御式隔离**：事件读取异常/未知跳过且告警、`agent.steer` 缺失或抛错告警不重试不记事件，均不阻断 step 或 turn；`enabled = false`、未命中工作区、被排除的子代理、已中止信号均不触发。

### 升级注意

- **0.4.0 默认开启决策交互约束与回合末催办**（`decision: { enabled: true, enforce: true }`），命中已配置工作区规则的会话升级后立即生效。若只想保留规则注入而不希望回合末自动 `steer`，可在「设置 → 高级」关闭「回合末催办（decision gate）」；若要完全关闭该约束，关闭「工作区决策交互约束」即可。
- **新增事件类型 `decision_nudge`**：若回滚到 0.3.2 及更早版本，旧版本加载台账时会把这类行当作未知类型丢弃，不影响其余数据。

## [0.3.2] - 2026-12-12

### 新增

- **工作区路径「完全权限」（宿主授权文件）**：完全权限**不是配置字段**。`workspaces[].fullAccess` 不再被语义校验器
  接受；真实 schemastery 会保留未知字段，但挂载后的 `sanitizeConfig` 会清洗它，HTTP 写入则直接丢弃并告警。因此受限会话
  不能像改其它配置那样从 `/config` 给自己提权。授权只来自宿主侧只读文件 `$DSH_HOME/session-relay/full-access.json`
  （默认 `~/.dsh/session-relay/full-access.json`，`0600`，属主为当前用户；root 运行同样要求属主一致，owner-only 的
  `0400`/`0700` 也被接受，group/other 不可访问，非符号链接）：
  `{"version": 1, "paths": ["/absolute/trusted/path"]}`。插件只读该文件，从不创建或修改它。
- **精确路径授予**：文件里的绝对路径与某条 `match: path` 规则的 `path` 完全一致时，cwd 命中该规则的非子代理会话在
  下一个 `agent/pre-step` 把权限预设切到 `danger-full-access`（与 bootstrap 提权使用同一个
  `permissionPresets.set(session, 'danger-full-access')`），并记一条 `workspace_grant`。这是用户为可信路径给出的常设授权，
  不需要 bootstrap 提示词与审批链。设置页展示授权文件的状态、错误码、已授权路径与操作指引，但**不提供编辑入口**。
- **台账事件 `workspace_grant`**：仅实时、每会话首次一条（key `workspace_grant#<sessionId>`；remount 后的重复授予按同一 key
  去重），带 `sessionId` / `cwd` / `workspaceId` 与 `meta.ruleId`。面板台账可按该类型筛选，`relay_stats` 的事件类型列表
  也包含它。
- **`/state` 与 `/config` 的 `fullAccess` 视图**：`{ file, status: absent|ok|invalid, error, pathCount, paths, hiddenCount }`，
  不含宿主绝对文件路径；`paths` 只含与已配置 `path` 规则匹配的授权路径，文件里其余路径只以 `hiddenCount` 计数，不回显。
  文件不存在是正常状态，任何无效状态都 fail closed（授予集合为空）。

### 行为边界

- **只有 `path` 规则可以授权**：`project-id` 规则的匹配依据是工作区内可写的 `project.yaml`，不能作为授权凭据；即使文件里
  列了根路径也不会提权。授权是规则的 `path` 本身，不做父目录 / 子目录的模糊匹配。
- **只对非子代理会话生效**，与 `excludeSubagents` 无关（该开关只影响守卫的其它行为）；`enabled: false` 时守卫整体短路；
  被循环拒绝的 step 也不授予。工作目录包含授权文件的会话不会被提权（它可能自己写得了这份文件）。
- **每个会话在一次挂载里至多提权一次**：会话已经是 `danger-full-access` 时只标记为已处理，不追加 `workspace_grant`；
  已被提权的会话若被手工调低，同一次挂载内不会被再次提权。授予失败（宿主没有 preset 服务、切换被拒绝）时不记事件，
  下一个 step 重试。
- **不回滚**：从文件移除路径只阻止之后的授予，已经拿到 `danger-full-access` 的会话保持不变；重新加入路径后，尚未处理过的
  会话在它的下一个 step 被授予。
- **不扩大故障转移的范围**：仅因授权文件被提权的会话不是 bootstrap 会话，路由切换仍只对已校验的 bootstrap 会话生效。
- **文件校验**：非普通文件、符号链接、group/other 可访问（非 owner-only）、非当前用户属主（root 运行也检查）、超过 64 KiB、超过 50 条路径、
  JSON / version / 字段非法都使整个文件失效：不授予任何路径，日志只告警一次（同一错误签名），设置页显示错误码。
  修改文件后下一个 step 生效，不需要 remount。
- **回滚到 0.3.1**：0.3.1 不认识 `workspace_grant`，加载台账时会把这类行当作未知类型丢弃；已授予的权限不受插件版本影响。
  `fullAccess` 字段在任何版本都不会再被当作配置接受（0.3.1 本来也不认识它）。

### 修复（第二轮 K3 复核 P1）

- **P1-1 读接口最小化**：`/state` 与 `/config` 不再返回授权文件里的原始路径列表，只返回与已配置 `path` 规则精确匹配的
  路径，外加文件内总数 `pathCount` 与未展示数 `hiddenCount`；未配置的私有路径不会被无鉴权读接口回显。
- **P1-2 schema / Loader 文案**：真实 schemastery 3.19.0 会保留未知 `fullAccess`，真正清洗发生在挂载后的 `sanitizeConfig`；
  修正中英 README、CHANGELOG 与测试注释，并在 `test/native-schema.test.mjs` 用真实 peer 固定“schema 保留、运行配置清洗”
  两层行为，防止以后误删清洗步骤。
- **P1-3 remount 文案**：中英 README 安全段改为“remount 后可能再次 `set`，但台账按会话 key 去重，每个会话只记一条”。
- **P1-4 root / 权限口径**：root（uid=0）运行也不再跳过属主检查；文档明确 owner-only 的 `0400`/`0600`/`0700` 均接受、
  group/other 不可访问。
- **P1-5 更新响应上限**：改为有界流式读取，超过 1 MiB 立即 `cancel()` 并返回 `update_check_bad_response`；上限按 UTF-8
  字节而非 JS 字符串长度计算，`content-length` 超限仍在读取前拒绝。
- **P1-6 客户端负例**：补全 7 个分类错误码 + 未知码兜底；恶意 `javascript:` / 外域 / 非默认端口 URL 不再渲染成链接；
  卸载后才返回的检查结果不会写状态；重开设置页不残留结果、不自动请求。

### 测试

- 新增 37 例。`test/full-access.test.mjs` 7 例：缺省文件、合法文件的规范化 / 去重 / 未知字段、JSON / shape / version / path
  负例、大小与条数上限、符号链接 / 非普通文件 / 权限 / 属主（含 root 属主检查与 owner-only 模式）、路径助手。`test/guard.test.mjs` 10 例：授权路径提权一次并记
  事件、缺省 / 其它路径 / `project-id` 不提权、无效文件 fail closed 且只告警一次、子代理（含 `excludeSubagents:false`）与
  `enabled:false` / 被拒绝 step 不提权、已是完全权限只标记且手工调低后不再提权、授予失败重试（含 `current()` 持续抛错）、运行时增删路径、cwd 包含
  授权文件不授予、remount 后台账仍每会话一条。`test/bootstrap.test.mjs` 3 例：与已校验 bootstrap 会合只记
  `bootstrap_grant`、门禁拒绝不取消文件授予、文件授予不 arm 故障转移。`test/config.test.mjs` 1 例（`fullAccess` 是未知字段、
  schema 不声明它）、`test/native-schema.test.mjs` 1 例（真实 schema 保留、`sanitizeConfig` 清洗）、`test/api.test.mjs` 1 例
  （HTTP 丢弃该字段、`/state` 报告宿主文件、只有文件能提权、插件不改文件、读接口不回显未配置路径）、
  `test/update-check.test.mjs` 2 例（流式有界读取 / 取消、按字节计数）、`test/stats.test.mjs` 1 例（事件形态 / 白名单 / 去重 / 重启）、
  `test/client.test.mjs` 11 例（只读标签与指引、已授权/无效状态、未配置路径只计数、全部错误码与未知码兜底、恶意链接与文本、
  卸载后返回、重开不残留、中英文案、保存载荷不含该字段、台账标签 / 详情 / 筛选、恶意 `ruleId` 只按文本渲染、缺失 `ruleId` 兜底）。
- 测试夹具 `makeCtx` 的权限预设改为按会话记录（`calls.presets`），与宿主一致；`calls.preset` 保留旧语义（初值，之后是最近
  一次设置的值）。新增 `writeFullAccess(home, paths)` 夹具，统一以 `0600` 写入临时 home 的授权文件。
- 全量 `npm run check`：tests 301/301、package 0 problems、hygiene 0 findings。

## [0.3.1] - 2026-12-11

### 新增

- **检查更新**：设置页新增只读按钮。宿主按需请求 GitHub `releases/latest`，比较版本后只展示新版本与
  Release 链接，不下载、不安装、不修改任何文件。结果缓存 10 分钟；失败按分类码返回 502
  （`update_check_rate_limited` / `update_check_timeout` / `update_check_network` / `update_check_no_release` 等）。
  新增 `src/update-check.js` 与 `GET /api/dsh-session-relay/update-check`（`force=1` 跳过缓存）。
  这是插件唯一的联网功能：请求不带凭据、Cookie 或会话数据，只有点击按钮才会发出；README 的隐私口径已同步。

### 变更

- **默认工作区规则移除**：`defaultConfig().workspaces` 现在是空数组，0.3.1 的代码、测试与发布文档不再包含内部项目代号
  （`docs/relay` 下按审批 sha 绑定的历史审计记录保留原样，未改写）；
  默认的项目标记示例、文档、fixtures 全部改用中性 `demo-project`。0.2.x / 0.3.0 升级且依赖旧默认规则的
  用户，需要在「设置 → 工作区规则」补一条路径或项目标记规则并保存；已保存显式规则的配置不受影响
  （README 新增「从 0.3.0 升级」一节）。

### 测试

- 新增 `test/update-check.test.mjs` 15 例：semver 优先级与边界、响应解析、10 分钟缓存与 `force`、失败分类
  （404 / 403 限流 / 429 / 5xx / 坏 JSON / 坏 tag / 超时 / 断网 / 无 fetch / 超大响应）、非本仓库 URL 回退，
  以及路由的 200 / 502 / 405 映射。
- 默认配置测试改为空规则；项目标记相关用例显式传入规则，不再依赖内置示例。
- 全量 `npm run check`：tests 通过、package 0 problems、hygiene 0 findings。

## [0.3.0] - 2026-12-11

### 新增

- **bootstrap 审批门禁**：自动提权不再只看「handoff + 审批记录」两个 sha，还要求审批记录绑定
  **复核回执**（`review_file` + 完整 `review_sha256`），且回执里出现被审 handoff 的完整 sha、
  最后一个带 `verdict:` 的 fenced 代码块（约定用 `yaml`）为 `verdict: READY` / `p0: 0`。
  新增 `src/handoff-gate.js` 承担全部校验，`index.js` 的 `verifyBootstrap` 变成它的薄封装。
- **路径三重校验**：词法 containment + realpath containment + 拒绝末段符号链接；handoff / 审批 / 回执
  各自有大小上限（5 MiB / 256 KiB / 512 KiB）。读取走 `open → fstat → read → fstat`：打开规范路径并带
  `O_NOFOLLOW | O_NONBLOCK`，`dev` / `ino` 必须与校验时一致，读取期间 size / mtime 变化即拒绝，
  保证「被哈希的字节」就是「被检查的字节」，也堵住校验与打开之间的替换竞态。
- **门禁拒绝通知**：拒绝自动提权时额外注入一条 `[DSH-RELAY-GATE]` 通知（`source.kind` 为
  `session-relay-gate`，不参与「已注入」判定，因此不会抑制同一 step 的 `relay_due`），
  列出前 3 条原因与恢复路径，只显示 handoff 的 basename。

### 变更

- **旧审批不兼容**：0.2.x 的弱审批（只有 `handoff_sha256` / `reviewer` / `verdict`，没有
  `review_file` / `review_sha256`）**不再自动提权**，拒绝原因码为 `approval-review-unbound`；
  重新做一次复核并生成带绑定的审批即可恢复。审批记录支持
  `session-relay-approval/v1` / `v2` 两种 schema。
- **回执约定**：多轮复核取**最后一个**带 `verdict:` 的 fenced 代码块作为终审；审批的 `verdict`
  与回执终审必须一致。fence 按行识别（同一字符、不短于开栏、其后只有空白），行内反引号、未配对开栏与
  更长的嵌套 fence 都不会冒充分隔符。
- `relay_due` 文案加了一行硬性要求（回执 yaml 块 + 审批 `review_file` / `review_sha256`）。

### 测试

- `test/bootstrap.test.mjs` 重写为 22 例：绑定提权与事件、多轮 NEEDS_FIX→READY、篡改 / 伪造 sha /
  审批不符 / 缺失 / 超大、回执各项负例（verdict / p0 / 无块 / 缺 handoff sha / sha 不符 / 短 sha /
  schema）、legacy 弱审批迁移提示、handoff / review / approval 三类路径的绝对路径 / `..` / symlink、
  归档回退、grant 失败不写事件不 arm failover、deny 不抑制 `relay_due`。
- 新增 `test/handoff-gate.test.mjs` 7 例：`parseReceiptVerdict`（多轮 / 末块优先 / 无 fence / 大小写）、
  fence 欺骗回归（行内反引号、未配对开栏、4 反引号嵌套、CRLF、未闭合块）、`isSha256`、prompt 摘要边界、
  unbound、字段级多原因、descriptor 身份替换（`dev`/`ino` 不符）与 `O_NOFOLLOW`。
- 补充审批 / 回执的独立大小上限与「指向工作区内部的 symlink」负例，使末段符号链接检查可被变异验证。
- 全量 `npm run check`：tests 245/245、package、hygiene 均通过。

## [0.2.1] - 2026-12-11

### 修复

- **Desktop 应用里保存失败（403 `origin_required`）**：面板从 `dsh-app://app` 渲染，Electron 外壳
  （`forwardWebRequest`）把请求转发给本机 Web 服务时会删掉 `Origin` 与 `Sec-Fetch-Site`。
  同源门卫现在也接受「无 `Origin`、但 `Host` 是服务端自己的回环地址」的写请求（与 DSH 自带 `/api`
  门卫对「缺失 Origin」的处理一致）；外部 `Host` 或无 `Host` 的写请求仍然拒绝。
- **回环判断收紧**：`Host` 改为按 WHATWG `http(s)` authority 解析（拒绝 `[::1]evil.example`、
  `127.999.999.999`、userinfo、路径、非法端口），`::` 不再算 loopback（它是未指定地址，绑定即对所有网卡开放）。

### 测试

- `test/client.test.mjs` 新增「桌面外壳传输」桩：模拟外壳删除 `Origin` 与 `Sec-Fetch-Site`、仅保留回环
  `Host` 的转发形态，断言面板保存经真实路由返回 200 且假宿主配置状态实际更新（磁盘持久化仍由既有持久化测试覆盖）；此前该套件只覆盖浏览器形态。
- `test/api.test.mjs` 的真实 `node:http` socket 传输测试与 5 个写路由覆盖随 0.2.0 之后的修复一并发布。

## [0.2.0] - 2026-12-10

第一个作为独立包维护的版本：把原来的项目内守卫做成可配置、带图形界面与统计台账的插件。
守卫、bootstrap 提权与路由故障转移的行为保持不变。

### 新增

- **侧边栏面板**「会话接力」：概览 / 统计 / 设置 / 台账四个页签，中英双语，跟随宿主亮暗主题。
  - 概览：4 个 KPI、最近会话与最近事件、回填状态条。
  - 统计：范围切换（24 小时 / 7 天 / 30 天 / 全部）、按日柱状图、按工作区 / 按复核方 / 会话明细三张表，
    导出 CSV（含公式注入转义）与 JSON。
  - 设置：三阈值输入 + 滑杆 + 预设、工作区规则增删改与排序、复核方候选启停 / 排序 / 自定义 / 探测、
    高级选项，以及粘性保存条（保存 / 放弃 / 恢复默认）。保存失败时草稿保留。
  - 台账：交接文件台账（RELAY_STATUS、审批人、结论、sha256、审批时间、旧会话）与可按类型筛选的事件台账。
- **工作区规则**：绝对路径前缀与 `project.yaml` 项目标记两种匹配方式，0–20 条，按顺序匹配，保存即生效。
  默认只有一条为旧项目保留的项目标记规则。
- **三条阈值可调**：软线 / 硬线 / 紧急线（默认 430k / 450k / 480k），前后端双重校验，热生效。
- **复核方候选**：有序的 provider / model 列表，多选、排序、自定义；策略 `first-available` 与 `priority`；
  effort 枚举。**语义严格区分「模型目录已登记」与「额度 / 凭据已验证」**：`catalogAvailable` 只表示目录可见，
  所有接口的 `probed` 恒为 `false`。
- **统计与台账**：按日 / 会话 / 工作区 / 复核方聚合；事件台账、会话索引与 HANDOFF 文件扫描。
  「累计交接」只来自 HANDOFF 文件扫描，`bootstrap_*` 事件不参与计数。
- **历史回填**：读取 `$DSH_HOME/sessions` 下的会话日志补齐历史，支持多帧 zstd 压缩日志。
  增量水位 + 统一去重身份（`relay_due#<注入消息 id>`），强制回填不会与实时记录重复计数。
  启动 30 秒后自动执行，之后按重扫间隔增量运行。
- **多帧 zstd 解码器**（`src/zstd-frames.js`）：按帧结构定位边界逐帧解压，结构走不通时退回字节比对，
  容忍截断尾帧与帧内伪魔数。
- **HTTP 接口**（前缀 `/api/dsh-session-relay`）：同源门卫、POST 强制 `Origin`、请求体规则与统一的错误脱敏。
- **配置持久化**：原生模式（schemastery `Config` + volatile 字段 + config editor，热生效）与文件回退
  （`$DSH_HOME/session-relay/config.json`），接口与面板都会报告当前模式与原因。
- **新工具**：`relay_stats`（聚合 / 会话 / 事件）与 `relay_reviewers`（候选列表 / 选定）。
- **工程化**：`npm run check`、GitHub Actions CI、MIT 许可证、中英 README、插件详情页与图标。

### 变更

- 阈值、生效范围与复核方不再写死在代码里，全部可在面板中配置。
- `relay_status` 在保留原有字段的基础上新增：`persistence`、`configSource`、`workspace`、`thresholds`、
  `reviewers`、`statsSummary`、`backfill`。
- 注入的接力提醒现在列出实测压力、三条阈值与当前生效的复核方链，并明确标注「目录可见仅表示模型目录已登记」。
  提醒与故障转移消息都带插件生成的 id 与机器可读的 `relay-meta` 尾注，供回填识别与去重。

### 从 0.1.0 迁移

0.1.0 随项目仓库维护，通过 profile 的 `link:` 安装。0.2.0 是独立包，包名与插件行 id 不变
（`dsh-session-relay` / `session-relay`）。

1. 先移除旧 bundle（`plugin_manager remove_bundle`），再安装新包。
2. 确认 profile 里只有一份 `dsh-session-relay`；替换已安装的同名包后需要重启 DSH。
3. 新默认值与旧的生产配置一致（450k / 430k / 480k、注入开、提权开、故障转移开且上限 2、项目标记规则），
   行为不变。旧版在 profile 行里手写的同名阈值仍然有效；其余设置请到面板里确认一遍。
4. 旧配置模型里已不存在的字段会被忽略，并在 `/state` 与 `/config` 的 `warnings` 里列出。
5. 回滚：移除 0.2.0 的 bundle，重新安装旧路径即可；统计数据在 `$DSH_HOME/session-relay/` 下，不影响回滚。

### 已知限制

- 复核方「探测」仅为目录可见；路由链 A / B / C 为内置常量；软线只用于状态展示。
- 故障转移只对已校验的 bootstrap 会话生效。
- 接口没有鉴权，只适用于本机回环地址的部署。
- 界面的实际观感尚未在真实浏览器中目检，仅由桩测试覆盖结构与文案键。
- 开发与测试在 macOS + Node 22 上完成，Windows / Linux 未实测。

## [0.1.0]

随项目仓库维护的首个版本，未作为独立包发布。

- `agent/pre-step` 守卫：cwd 命中项目标记且上下文压力 ≥ 450k 时注入接力提醒。
- bootstrap 会话校验（handoff sha256 + 审批记录）后授予 `danger-full-access`。
- `agent/request-error` 上的 A → B → C 路由故障转移，每个会话最多 2 次。
- 工具 `relay_status` 与 `relay_route`。
