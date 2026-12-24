# 0.7.8 复核方链门禁（`reviewers.enforce`）· DeepSeek R3 delta 复核回执

- **复核方**：`ollama/deepseek-v4.1-flash:1214`（账号标签 `ollama`，effort `high`；只读、独立；R2 由同路由另一实例完成）。
- **角色**：R3 复核方（delta 复核，非实现方）；本文件只记复核结论与证据，不改写被审源码 / 测试 / 文档 / R1 / R2 回执。
- **被审修订**：执行方 `k32-chain-gate-fix-r3` 对 R2 回执两条 P2（P2-1、P2-2）的收尾。
- **复核时间**：2026-12-24（Asia/Shanghai）。
- **停止条件**：收尾读数 `pressureTokens = 102,064`、`projectedTokens = 102,465`（落盘本回执时读数 `86,124` / `89,235`；`contextWindow = 280,000`，`relayLineTokens = 214,464`），全程远低于派单的 180k 停止线，未触发截断。

## 被审范围

- **R2→R3 interdiff**：`/tmp/reviewer-chain-gate-0.7.8-r2-to-r3.interdiff`，208 行，**sha256 `d97d8edd574b202f0230010ee9ca39a13fa0f0d5e778231d99a6504c7b859341`**（与派单一致）。
- **R3 全量 diff**：`/tmp/reviewer-chain-gate-0.7.8-r3.diff`，2072 行，**sha256 `c4a5e55c15c1e238b8c7619808d1ca995b6ffbb94a7d73904d41d3cf59b6623a`**。复核时重新生成 `git diff` 并比对，sha256 与文件长度完全一致，确认该 diff 就是当前工作树相对 HEAD 的全量改动（18 个文件，+1230 / −74）。
- **R2 全量 diff（基线）**：`/tmp/reviewer-chain-gate-0.7.8-r2.diff`，1933 行，sha256 `173b6e44d9b0d3c82ea0575532a6052ffc3be5cb729e1cf22480ecefc31bb2da`（与 R2 回执记录一致）；按文件切段逐段比对 R2 与 R3 差异，用于确认「interdiff 之外无改动」。
- **HEAD**：`471823446dc59c1b7fb18508b1c1a7b75c9baf8c`（`4718234`）；工作树未提交。
- **R2 回执**：`docs/relay/REVIEWER_CHAIN_GATE_0.7.8_DS_REVIEW_R2.md`（145 行，`READY`，P0×0 / P1×0 / P2×4）；本回执只针对其 P2-1、P2-2 的修订与增量。
- **方法**：通读 interdiff 与 R2 回执 P2-1 / P2-2；读 `index.js:3290-3335`、`src/protocol.js:530-573`、`src/handoff-gate.js` 相关段、新增测试与 `CHANGELOG.md:38-44`；按文件比对 R2/R3 两版 diff；在 `/tmp/r3probe` 用 `node` 直接调用 `checkApproval` / `buildHandoffGateMessage` 及 `test/helpers.mjs` 做只读探针；实跑 `npm test`、`npm run check` 与三条新增用例的定向运行。

## 结论

**READY（P0 0 / P1 0 / P2 2，P2 为提示不阻塞提交）**。

- R2 **P2-1 实质闭合**：预检 `next` 的链码优先分支与门禁通知的稳定排序均按声称落地；R2 的两条探针（`mismatch` + 回执链外；approval verdict 非 READY + 审批链外）现在都给出链修复提示并列出已启用候选；R2 的 5 条 reasons 探针（仅第 4 条为链码）现在在通知中把链码排到首位并保留「另有 2 项」。仅剩 **P2-A**：`REASON_LIMIT=8` 在排序 / `next` 之前截断，极端 9 因并存时回执侧链码仍可能被挤掉（行为不变量未变，仅提示完整性）。
- R2 **P2-2 行为闭合**：新增两面用例均通过且断言不松；面 1 完整断言「拒绝提权 + 仍识别 + 仍故障转移 + 不提权」；面 2 保留了「`enforce:false` 链外提权 + 重挂 + 故障转移」，但**重挂用同一 `enforce:false` 配置**，未按 R2 建议切到 `enforce:true`（**P2-B**，仅回归防护偏弱；探针证实 `enforce:true` 重挂行为正确）。
- 增量之外无改动；`src/handoff-gate.js` / `src/reviewers.js` 判定逻辑未动；版本仍 `0.7.8`；CHANGELOG 对 P2-3 / P2-4 如实标注为已知遗留。

## R2 P2-1 闭合表

R2 的 P2-1（R2 回执 `:46-58`）事实为：多因并存时回执侧链原因排在最后导致门禁通知前 3 条不含 reviewer 原因、不列候选；预检 `next` 只按 `reasons[0]` 分支。执行方选择 R2 修法 1 + 排序（未做修法 3 的文档收窄），核验如下：

| 子项 | 状态 | 证据（`文件:行`） |
| --- | --- | --- |
| 预检 `next` 链码优先 | **闭合** | `index.js:3308-3310`：`chainCodeOrder = ['approval-reviewer-not-in-chain','approval-reviewer-disabled','review-reviewer-not-in-chain','review-reviewer-mismatch']`，`chainCode = chainCodeOrder.find(code => result.reasons.some(...))`，`firstCode = chainCode ?? result.reasons[0]?.code`；命中后走 `index.js:3311-3319` 三条链分支（审批链外 / 候选禁用 / 回执链外，各带「已启用候选：…」），`review-reviewer-mismatch` 仍走 `:3320-3321` 原分支，无链码才退回首码分支 `:3322-3332`。测试：`test/api.test.mjs:719-731`（首码 `approval-handoff-sha-mismatch` + `approval-reviewer-disabled` 并存 → `next` 含「已启用候选：ollama/deepseek-v4.1-flash:1214」「候选已禁用」）。探针 D1（复现 R2 探针 A：`review-reviewer-mismatch` + `review-reviewer-not-in-chain`）`next` = 「复核回执终审块写的复核方不在已启用链内（已启用候选：kimi-a/k3.2-flash、ollama/deepseek-v4.1-flash:1214）：用链内候选重新复核，回执与审批记录写同一个，再 approve。」；探针 D2（复现 R2 探针 B：审批 verdict `DRAFT` + 禁用审批复核方）`next` = 候选已禁用分支并列出已启用候选 |
| 门禁通知链码排前 | **闭合** | `src/protocol.js:551-559`：`chainCodes` 四码、`rank`（链码 0–3，非链码 4）、`ordered = [...allReasons].sort((l, r) => rank(l) - rank(r))`，取 `ordered.slice(0, 3)` 展示；`allReasons` 副本，不修改入参。测试：`test/decision.test.mjs:271-291`（5 条 reasons，链码第 4 → 展示链原因 + 非链 1/2，隐藏非链 3/5，`另有 2 项`，并断言入参数组顺序未变）。探针 A（复现 R2 探针 C：审批在链、回执 reviewer 链外、回执缺 handoff sha、p0=1、review sha 被改）：`reasons` 5 码 `review-sha-mismatch → review-handoff-sha-missing → review-p0-not-zero → review-reviewer-mismatch → review-reviewer-not-in-chain`；通知展示首条为回执链原因、含「已启用候选：」、`另有 2 项` |
| 排序稳定 / 非链码保持原序 | **闭合** | `Array.prototype.sort` 在 Node 22.22.3 稳定（`package.json:67-69` engines `^22.15.0 \|\| >=24.0.0`），`rank` 相同项保持入参相对序。探针 B：`[N1, C-disabled, N2, C-review, N3, N4, C-approval]` → 展示 `C-approval, C-disabled, C-review`（链码按 `chainCodeOrder` 优先级），`另有 4 项`；非链码 N1→N2→N3→N4 相对序保持；入参数组与调用前逐项相同 |
| 「另有 N 项」计数 | **闭合** | `src/protocol.js:559`：`more = allReasons.length > 3 ? allReasons.length - 3 : ''`，按总条数而非排序后序号计算，与 R2 行为一致。探针 A（5 条 → 2）、探针 B（7 条 → 4）、探针 C（8 条 → 5）、`test/decision.test.mjs:282`（5 条 → 2）均正确 |
| `REASON_LIMIT` 未改 | **闭合** | `src/handoff-gate.js:56` 仍为 `export const REASON_LIMIT = 8`；按文件比对 R2/R3 两版 diff，`src/handoff-gate.js` 与 `src/reviewers.js` 整段哈希一致（未改）；`src/protocol.js` 仅 `buildHandoffGateMessage` 段变化 |
| 残留：截断先于排序 | **P2-A**（见新发现） | 探针 C / D4：9 因并存时回执侧链码被 `REASON_LIMIT` 截掉，排序与 `next` 都看不到它 |

> 说明：R2 P2-1 的可执行修法 3（收窄 README 绝对措辞）未做；因修法 1 + 排序后，只要链码进入 `reasons` 就会进通知前 3（真实 `checkBinding` 最多产生 3 条链码：审批侧 1 + 回执侧 2），文档措辞在非截断场景已成立，唯一例外见 P2-A。

## R2 P2-2 闭合表

R2 的 P2-2（R2 回执 `:60-68`）指出 P1-3 只测了一面，修法要求补两面：① 给 `fresh` 加 `surface`，拒提权后断言 `relay_status.bootstrapSession === true` 且仍故障转移、`fullAccess` 不变；② 增一条 `enforce:false` 链外提权 → 以 `enforce:true` 重挂仍识别的用例。

| 面 | 状态 | 证据与断言强度 |
| --- | --- | --- |
| 面 1：被链拒绝的新投递不提权、仍识别、仍故障转移 | **闭合** | `test/bootstrap.test.mjs:347-389`。`surface` 带真实投递（`:365-368`）；断言链拒绝通知（`:370`）、`fullAccess === 0`（`:371`）、无 `bootstrap_grant`（`:372`）、`handoff_seen` 恰 1 条且 `[gate, code] = ['deny','approval-reviewer-disabled']`（`:373-375`）；`relay_status.bootstrapSession === true` 且 `permissionPreset === 'workspace-write'`（`:377-379`）；`requestError` 后 `own.selections` 为 `['ollama-b/deepseek-v4.1-flash:1017']`、`failover` 台账 1 条（`:381-383`）；故障转移后仍 `bootstrapSession`、仍默认 preset、`fullAccess` 仍 0（`:384-387`）。断言不松：故障转移台账行与 `selections` 都查了，且「不附带提权」由 `fullAccess === 0` 与 preset 双证 |
| 面 2：`enforce:false` 链外提权后重挂仍识别、保留权限与故障转移 | **行为闭合；测试面 P2-B** | `test/bootstrap.test.mjs:391-428`：`enforce:false` 下凭禁用 `k3.2-flash` 提权（`:413-415`：`fullAccess === 1`、1 条 grant）；重挂（`:417-419`）后 `bootstrapSession === true`、`permissionPreset === 'danger-full-access'`（`:421-423`）、`requestError` 后故障转移到 `ollama-b` 且 `remounted.stats` 的 `failover` 1 条（`:424-426`）。**但** `:419` 重挂用的仍是同一 `chain`（`enforce:false`），未按 R2 修法 ② 切到 `enforce:true`；因此「重挂时链已开始强制、旧链外提权仍被识别」这一最相关回归场景未被该用例直接守护（行为正确由探针 D3 与既有 P1-3 用例证实，见 P2-B） |

## 增量之外无意外改动

- **按文件切段比对 R2 与 R3 两版全量 diff**：两版都是 18 个文件、文件集合相同；**只有 6 个文件的 diff 段变化**：`CHANGELOG.md`、`index.js`、`src/protocol.js`、`test/api.test.mjs`、`test/bootstrap.test.mjs`、`test/decision.test.mjs`——与 interdiff 涉及的 6 个文件完全一致，无其它文件、无其它 hunk 变化。
- `src/handoff-gate.js`、`src/reviewers.js`、`src/config.js`、`client.js`、`README.md`、`README.en.md`、`docs/DETAIL.md`、`package.json` 的 diff 段哈希与 R2 完全一致：判定逻辑（链码产生顺序、`checkReviewerChain`、`parseReviewerName`、`sameReviewer`、`clipReviewer`、`REASON_LIMIT`）未动，文档未在 R3 追加改动。
- `package.json:3` 版本仍为 `0.7.8`（与 R2 相同）；`git diff` 重新生成后 sha256 与 `/tmp/reviewer-chain-gate-0.7.8-r3.diff` 一致，确认增量全部在 interdiff 内。
- `src/protocol.js` 的 R3 变化只在 `buildHandoffGateMessage`（`reviewerEnforce`、`REASON_LIMIT` 等其它段与 R2 一致）。

## CHANGELOG 如实性

- `CHANGELOG.md:38-44`「R2（READY，P2×4）→ R3」：R2 结论与计数（`READY`，P0×0 / P1×0 / P2×4）与 R2 回执 `:17,140-145` 一致。
- P2-1 描述（`:42`）与实现一致：`next` 的链码查找顺序与 `index.js:3308-3310` 逐项相同；稳定排序与 `src/protocol.js:551-559` 一致；测试清单与 `test/api.test.mjs:719-731`、`test/decision.test.mjs:271-291` 对应。残留见 P2-A（描述本身未宣称「永不被截断」）。
- P2-2 描述（`:43`）与用例一致：面 1 的 `fullAccess` 0 次、`handoff_seen{gate:'deny'}`、无 `bootstrap_grant`、`bootstrapSession`、默认 preset、故障转移不提权均有断言；面 2 写「同配置重挂」，与 `test/bootstrap.test.mjs:419` 实际一致（未夸称 `enforce:true` 重挂），但因此未覆盖 R2 修法 ②，见 P2-B。
- **P2-3 遗留描述（`:44`）**：与 R2 `:70-76` 一致——`checkApproval` / `checkBinding` / `evaluateBootstrap` / `verifyBootstrap` 直接传候选数组或 `{}` 时链核对静默跳过；生产路径传校验过的 `cfg.reviewers` 对象、不受影响。**未宣称已修**。
- **P2-4 遗留描述（`:44`）**：与 R2 `:78-85` 一致——候选 `id` 精确优先于忽略大小写的 provider/model 匹配、仅大小写不同的候选可能让禁用候选遮蔽启用候选、自定义 `id` 大小写错写只报普通链外 / 不一致、精确 `id` 区分大小写已在 README 注明、未发现误放行。**未宣称已修**。
- 两项均明确标为「**已知遗留（本轮不修）**」，无「已修复」措辞，也无与 R2 回执相反的表述。

## 新发现

### P0

无。

### P1

无。

### P2

#### P2-A（提示）`REASON_LIMIT` 在排序 / `next` 之前截断：极端 9 因并存时回执侧链码仍被挤掉，通知再次不列候选

- **位置**：`src/handoff-gate.js:56`（`REASON_LIMIT = 8`）、`:389-397`（`review-reviewer-not-in-chain` 在回执侧最后追加）、`:400`（`reasons.slice(0, REASON_LIMIT)`，先于任何排序）、`:467` / `:404`（`checkApproval` / `deny` 再截一次）；`src/protocol.js:551-559` 只对已截断的 `result.reasons` 排序；`index.js:3308-3310` 只在已截断的 `result.reasons` 里找链码。
- **事实**：R2 P2-1 的修法（链码优先排序 + `next` 优先）作用于截断**之后**的 `reasons`，因此当非链原因达到 8 条时，排在第 9 的回执侧链码在进入排序 / `next` 之前已被 `REASON_LIMIT` 丢弃。可复现构造（探针 C / D4，临时工作区）：链启用 `kimi-a/k3.2-flash` + `ollama/deepseek-v4.1-flash:1214`；审批记录 `schema: 'session-relay-approval/v9'`（不支持）、`handoff_sha256` 与 handoff 不符、`verdict: 'DRAFT'`、`reviewer: 'k3.2-flash'`（在链）、`review_sha256` 与回执不符；回执缺实际 handoff 的完整 sha、终审块 `reviewer: kimi-b/k3.4-pro`（链外、且与审批不一致）、`verdict: READY`、`p0: 1`。`checkBinding` 依次产生 9 码：`approval-schema-unsupported → approval-handoff-sha-mismatch → approval-verdict-not-ready → review-sha-mismatch → review-handoff-sha-missing → review-p0-not-zero → review-verdict-mismatch → review-reviewer-mismatch → review-reviewer-not-in-chain`；返回时只剩前 8 码，`review-reviewer-not-in-chain` 被丢弃。
- **探针结果**：
  - `checkApproval` 返回 8 条、无 `review-reviewer-not-in-chain`；`buildHandoffGateMessage` 通知无「已启用候选：」（`已启用候选` 命中 false），`另有 5 项`。
  - 插件级 `relay_handoff_check`：`next` 落在 `review-reviewer-mismatch` 分支（「审批记录与复核回执终审块写的复核方不一致：以实际复核的模型统一两处…」），而不是链修复；这正是 R2 P2-1 描述的「可能先引导把审批改成链外模型」的同一形态，只是触发条件更极端。
- **影响**：不改变拒绝结果；仅在 9 因并存的极端封包上影响提示完整性（不列候选、`next` 不指向链修复）。文档绝对表述 `README.md:234`、`README.en.md:281-282`、`docs/DETAIL.md:17`、`CHANGELOG.md:31,42` 仍有这一窄例外。
- **可执行修法**（任选）：① 在 `checkBinding` 截断前为链码预留位置（如先保留链码再补非链码，或把回执侧链码提前到 `:389` 之前 / 在 `:400` 处按链码优先截断）；② 让 `relay_handoff_check` 与门禁通知拿到未截断的完整 `reasons`（`checkBinding` 另返回完整数组，`REASON_LIMIT` 只用于输出 / 台账）；③ 收窄文档为「链拒绝码未被 reason 上限截断时」。不阻塞提交。

#### P2-B（提示）P2-2 面 2 以 `enforce:false` 重挂，未覆盖 R2 修法 ② 的 `enforce:true` 重挂回归面

- **位置**：`test/bootstrap.test.mjs:419`（`mountPlugin(run.made.ctx, demoConfig(run.root, { reviewers: chain }), { home: run.home })`，`chain.enforce` 仍为 `false`）；对照 R2 回执 `:68` 的修法 ②「增一条 `enforce:false` 链外提权 → 以 `enforce:true` 重挂仍识别的用例」，以及既有 P1-3 用例 `test/bootstrap.test.mjs:322-328`（以 `enforce:true` 的 `disabledChain` 重挂）。
- **事实**：新用例确实覆盖了「`enforce:false` 链外提权 → 同配置重挂仍识别、保留 `danger-full-access`、故障转移」；但重挂时 `enforce` 仍为 `false`，若将来有人在 `isBootstrapSession` 的识别路径重新传入 `reviewers`（P1-3 裁决回退），该用例不会失败，而真实场景（0.7.7 链外提权 → 升级 0.7.8 后 `enforce` 默认开）恰恰是 `enforce:true` 重挂。
- **探针（行为正确）**：探针 D3 把重挂配置改为 `{ ...chain, enforce: true }`：`fullAccess` 1 次、1 条 `bootstrap_grant`；重挂后 `relay_status.bootstrapSession === true`、`permissionPreset === 'danger-full-access'`；`requestError` 后 `selections` 为 `['ollama-b/deepseek-v4.1-flash:1017']`、`failover` 1 条；重挂后再来的新投递未被提权（`fullAccess` 仍 1）。既有 P1-3 用例也在 `enforce:true` 下验证了「授权后禁用 + 重挂仍识别」。
- **影响**：实现行为正确、CHANGELOG 措辞（「同配置重挂」）未夸大；仅回归防护偏弱。
- **可执行修法**：把 `:419` 的重挂配置改为 `{ ...chain, enforce: true }`（探针 D3 证明用例仍通过），或在该用例后再补一段 `enforce:true` 重挂断言。不阻塞提交。

## 复核方自测（实跑计数）

- **`npm test`**（`node --test test/*.test.mjs`，落盘本回执前）：**tests 523 / pass 523 / fail 0 / cancelled 0 / skipped 0 / todo 0 / suites 9**，exit 0。与派单预期的 523 一致（R2 时 520，+3：`test/bootstrap.test.mjs` 2 例 + `test/decision.test.mjs` 1 例；`test/api.test.mjs` 为既有用例内追加断言，不增计数）。
- **定向运行**：`node --test --test-name-pattern 'P2-2 face|R2 P2-1' test/bootstrap.test.mjs test/decision.test.mjs` → **tests 3 / pass 3 / fail 0**；两条 P2-2 用例与 `buildHandoffGateMessage` 排序用例均实际执行并通过。
- **`npm run check`**（落盘本回执前）：**PASS syntax 15 files**、**PASS tests 22 files**（内含 523 通过）、**PASS package 0 problems**、**PASS hygiene 154 text files scanned, 0 findings**、**OK**，exit 0。
- **落盘本回执后复跑**：`npm test` 仍为 **523/523**；`npm run check` 为 **PASS syntax 15 files / PASS tests 22 files / PASS package 0 problems / PASS hygiene 155 text files scanned, 0 findings / OK**，exit 0（较落盘前多出的 1 个文本文件即本回执；hygiene 0 发现）。
- 插件级探针全部在 `/tmp/r3probe` 与系统临时 home 中运行，未写入仓库文件。

## 边界合规声明

- 写面只有本文件：`docs/relay/REVIEWER_CHAIN_GATE_0.7.8_DS_REVIEW_R3.md`（新建）。未修改任何源码、测试、配置、其它文档、R1 或 R2 回执；未执行 `git add` / `commit` / `push` / `checkout` / `stash` / `reset` 等写操作；复核结束时 `git diff` 的 sha256 仍为 `c4a5e55c…`，与复核开始时一致。
- 未触碰其它项目或 `~/.dsh` profile；未调用 `ask_user_question`；未做付费调用；未启动后台服务。
- 允许的只读操作：`read` / `grep` / `glob`、只读 `git diff` / `git rev-parse` / `git status`、`shasum` / python 只读比对、`npm test`、`npm run check`、只读 `relay_status`，以及 `/tmp/r3probe` 下调用导出函数与临时 home 的只读探针（无仓库写入）。
- 停止线：收尾读数 `pressureTokens = 102,064`（`projectedTokens = 102,465`；落盘前 `86,124`），远低于 180k，未触发停止。

```yaml
reviewer: ollama/deepseek-v4.1-flash:1214
verdict: READY
p0: 0
p1: 0
```
