# 0.7.8 复核方链门禁（`reviewers.enforce`）· DeepSeek R2 复核回执

- **复核方**：`ollama/deepseek-v4.1-flash:1214`（账号标签 `ollama`，effort `high`；只读、独立；R1 由同路由另一实例完成）。
- **角色**：R2 复核方（非实现方）；本文件只记复核结论与证据，不改写被审源码 / 测试 / 文档 / R1 回执。
- **复核时间**：2026-12-24（Asia/Shanghai）。
- **停止条件**：收尾时只读调用 `relay_status` 读到 `pressureTokens = 191,268`、`projectedTokens = 191,411`（`contextWindow = 280,000`，`relayLineTokens = 214,464`），已越过派单的 **180k 停止线**；全量 diff 核验与全部复现 / 回归探针均在越线前完成，越线后只做了行号定位、落盘本回执与自测复跑，未再扩展核验范围。

## 被审范围

- **R2 diff**：`/tmp/reviewer-chain-gate-0.7.8-r2.diff`，1933 行，18 个文件（+1091 / −71），**sha256 `173b6e44d9b0d3c82ea0575532a6052ffc3be5cb729e1cf22480ecefc31bb2da`**。复核时重新生成 `git diff` 并比对，sha256 与派单一致，确认该 diff 就是当前工作树相对 HEAD 的全量改动。
- **HEAD**：`471823446dc59c1b7fb18508b1c1a7b75c9baf8c`（`4718234`）；工作树未提交。
- **R1 回执**：`docs/relay/REVIEWER_CHAIN_GATE_0.7.8_DS_REVIEW.md`（117 行，结论 `CHANGES_REQUESTED`，P0×1 / P1×3 / P2×4；其被审 diff 为 sha256 `0007b456…` 的 1307 行版本）。R1 回执是未跟踪文件，不在 R2 diff 内。
- **方法**：通读 R2 全量 diff；按需读整文件（`src/reviewers.js`、`src/handoff-gate.js`、`src/protocol.js`、`index.js`、`src/config.js`、相关测试与文档）；在系统临时目录 `/tmp/r2probe` 用 `node` 直接调用导出函数做只读探针（`checkApproval` / `checkBinding` / `parseReviewerName` / `checkReviewerChain` / `enabledChainLabel` / `parseReceiptVerdict` / 两个消息构造器），并用 `test/helpers.mjs` 在临时 home 中做插件级探针；实跑 `npm test`、`npm run check`。

## 结论

**READY（P0 0 / P1 0 / P2 4，P2 为提示不阻塞提交）**。

R1 的 P0-1 与两条 P1（P1-1、P1-2）均已实质闭合，P1-3 按 lead 裁决（链只在授予时核对、识别不核链）落地且文档到位；P2-1~4 均已处理。逐条复现 R1 的复现步骤后，现在均得到预期结果。新发现只有 4 条 P2 级边界 / 测试补充项（见下），未发现误放行、崩溃、回归或文档与实现相反。

## R1 发现闭合表

| R1 编号 | 状态 | 证据（`文件:行`） |
| --- | --- | --- |
| P0-1 回执链外 / 禁用账号漏检 | **闭合** | `src/handoff-gate.js:385-396`：`chainEnforced` 且终审块带非空 `reviewer` 时，先 `sameReviewer` 判一致性（`:386-387`），再对 `final.reviewer` 调 `checkReviewerChain`，链外 / 禁用均追加新码 `review-reviewer-not-in-chain`（`:389-396`，消息区分「不在当前复核方链中」/「在复核方链中已被禁用」并附已启用候选）。审批侧链核对在 `:329-338`，`sameReviewer` 在 `:265-282`。`index.js:3309-3319` 为新码与 mismatch 给出 `next`。测试：`test/handoff-gate.test.mjs:494-547`（裸审批 + 链外 provider / 禁用账号 / 启用账号 / 两端带 provider 的 mismatch）、`:418-492`、`test/api.test.mjs:708-717`、`test/bootstrap.test.mjs:218-269`。探针：R1 两个复现均 `ok:false` 且分别得 `['review-reviewer-not-in-chain']`；正例（裸审批 + 启用账号）`ok:true`；`kimi-a/k3.2-flash` 对 `kimi-b/k3.2-flash`（都启用）只得 `['review-reviewer-mismatch']` |
| P1-1 含 `/` 裸模型名与自定义 id | **闭合** | `src/reviewers.js:88-104` 新增导出 `parseReviewerName`：① `id === text` 精确 → ② 首个 `/` 切 provider/model（忽略大小写）→ ③ 整串当裸模型名（忽略大小写，覆盖含 `/` 的模型 id）；`checkReviewerChain` 改用它（`:133-156`）；`sameReviewer` 两侧先解析、都解析到候选时按共享候选 `id` 判同，否则退回 `{provider, model}`（`:265-282`）；`checkBinding` 给它传 `normalizeCandidates(reviewers)`（`:386`）。测试：`test/reviewers.test.mjs:506-564`、`:566-621`、`:607-620`（含 id 优先级碰撞）、`test/handoff-gate.test.mjs:549-589`。探针：`meta-llama/llama-3.3-70b` 裸名（记录侧 / 回执侧 / 两侧）全部 `ok:true`；自定义 id `primary` 与 `ollama/deepseek-v4.1-flash:1214` 互通；大小写变体全部 `ok:true` |
| P1-2 通知与 `enforce:false` / README 不一致 | **闭合（有 P2-1 边界）** | `src/protocol.js:550-560` 新增 `reviewerEnforce = true`，仅开启时输出链硬性要求句；`index.js:2068-2073` 传 `cfg.reviewers.enforce !== false`；`src/protocol.js:434,464-467` 的 `relay_due` 同理（`index.js:2152-2156` 传参）。`enabledChainLabel`（`src/reviewers.js:106-110`）追加到四个链拒绝码消息末尾（`src/handoff-gate.js:337-338,393-395`），门禁通知经 reasons 列出候选。`relay_reviewers` pick 提示随 `enforce` 切换（`index.js:3258-3263`）。测试：`test/decision.test.mjs:251-270`、`test/bootstrap.test.mjs:271-293`、`test/api.test.mjs:690-706`、`test/reviewers.test.mjs:409-412`。探针：门禁通知默认 / true 含链规则、false 不含；`relay_due` 默认含、false 不含；`enforce:false` 时预检 `next` 只可能是「预检通过」或非链分支，不再宣称链要求 |
| P1-3 既有链外提权 / 识别与文档 | **闭合（按 lead 裁决；测试面见 P2-2）** | `index.js:2413,2421` 两处识别调用均不再传 `reviewers`；授予 `index.js:2029-2035` 传 `cfg.reviewers`，预检 `index.js:3303` 传 `cfg.reviewers`。`verifyBootstrap` 保留可选 `reviewers` 参数（`index.js:226-236`）。文档：`README.md:461-467,508,807-808`、`README.en.md:563,620,936-939`、`docs/DETAIL.md:21,24,49,81,86,107`、`CHANGELOG.md:33`。测试：`test/bootstrap.test.mjs:295-347`。探针见「对 P1-3 裁决的判断」 |
| P2-1 DETAIL 补齐与措辞 | **闭合** | `docs/DETAIL.md:17`（四码 / 顺序 / 退出口径 / 候选列表）、`:21`（授予时核链）、`:24`（同一套证明、授予时另核链 / 识别不核链）、`:49`（写的复核方限制）、`:76,81,86,107`（英文同步）。`README.md:833`、`README.en.md:978` 的已知限制已加「写的复核方」一条；`CHANGELOG.md:20` 的宣称与实际一致 |
| P2-2 测试缺口与误标 | **闭合** | 误标用例改为 `ollama/k3.2-flash` 回执对 `kimi-a/k3.2-flash` 审批、两者都启用、只断言 mismatch（`test/handoff-gate.test.mjs:458-465`）；自定义 id 用例真正走到 `candidate.id === text`（`test/reviewers.test.mjs:545-548`、`:572-574`）；P0-1 四例（`test/handoff-gate.test.mjs:494-547`）；`reviewerEnforce` 开关（`test/decision.test.mjs:251-270`）；P1-3 重挂（`test/bootstrap.test.mjs:295-347`）；bootstrap 级 `provider/model` 拼写与同模型异 provider（`test/bootstrap.test.mjs:253-259`）。`npm test` 511→520 |
| P2-3 预检提示与 disabled 措辞 | **闭合** | `index.js:3309-3319` 将 `approval-reviewer-disabled` 说成「写法命中的候选已禁用」、`approval-reviewer-not-in-chain` 说成「不在当前复核方链」、回执侧单独指引；`README.md:229-230`、`README.en.md:273-275`、`docs/DETAIL.md:17,76` 写明「命中的候选全部禁用（带 provider 的禁用账号即使同模型另有启用候选也拒）」。测试断言 `doesNotMatch(/不在当前复核方链/)`：`test/api.test.mjs:689-695`、`test/bootstrap.test.mjs:229-231` |
| P2-4 回显截断与大小写 | **闭合（残留边界见 P2-4）** | `src/handoff-gate.js:251-254` `clipReviewer`（120 字符 + `…`），用于 `:337-338,387,394-395` 所有 reviewer 回显；`parseReviewerName` 统一 provider/model 大小写不敏感（`src/reviewers.js:97-100`），README 注明候选 `id` 精确（`README.md:228`、`README.en.md:268`）。测试：`test/handoff-gate.test.mjs:591-623`（含 120 / 121 边界）、`:549-589`。探针：130 字符 reviewer 回显长度 227~281 且不含原文；120 字符原样回显 |

## 新发现清单

### P0

无。

### P1

无。

### P2

#### P2-1（提示，文档绝对化措辞 / 预检优先级）多因并存时，链拒绝可能不在门禁通知前 3 条、预检 `next` 也可能不按链码分支

- **位置**：`src/handoff-gate.js:327-338`（审批侧链原因排在 schema / handoff sha / verdict 之后）、`:385-396`（回执侧链原因最后追加）；`src/protocol.js:550-551`（通知只展示前 3 条 reasons）；`index.js:3307-3319`（预检只按 `reasons[0]` 分支）。
- **事实**：README / EN / DETAIL / CHANGELOG 声称「链拒绝消息末尾列候选」「预检 `next` 与门禁通知都会列出已启用候选并区分链码」。常规单因 / 链因在前 3 的路径成立（探针 D：`approval-reviewer-disabled` 首码，`next` 正确且列候选），但多因并存时不成立：
  - 回执侧链原因被排在最后：探针 C（审批在链、回执 reviewer 为禁用 `kimi-a/k3.2-flash`，同时回执缺 handoff sha、p0=1、review sha 被改）得 5 码 `review-sha-mismatch → review-handoff-sha-missing → review-p0-not-zero → review-reviewer-mismatch → review-reviewer-not-in-chain`；门禁通知只展示前 3 码（末尾「另有 2 项」），**不含任何 reviewer 原因、不列候选**；预检 `next` 为「回执在签批后又被改过：重新 approve 绑定新 sha」。
  - 审批侧链原因也可能落到第 4 条以后（schema + handoff sha + verdict 三错并存时）；回执 `mismatch` 与 `not-in-chain` 并存时，`next` 先给「以实际复核的模型统一两处」（探针 A），可能先引导把审批改成链外模型，需再跑一次预检才看到 `approval-reviewer-disabled`。
  - 审批 verdict 非 READY + 记录链外时，预检首码为 `approval-verdict-not-ready`，`next` 回落为「按 reasons 修复后重新 approve，再预检」，不列候选（探针 B；`reasons` 数组仍完整含 `approval-reviewer-disabled`）。
- **影响**：不改变拒绝结果（门禁仍拒、预检 `reasons` 完整返回、候选列表仍在链码 message 内），仅影响多因场景的提示完整性与修复顺序；与 `README.md:234`、`README.en.md:281-282`、`docs/DETAIL.md:17,76`、`CHANGELOG.md:24,31` 的绝对表述有出入。
- **可执行修法**（任选其一或组合）：
  1. `index.js:3307` 前先判 `const chainCode = result.reasons.find(r => CHAIN_CODES.includes(r.code))`，存在时优先用链码对应的 `next`（`mismatch` + 回执链外并存时同时提示「先按链内候选重做复核」）；或
  2. `buildHandoffGateMessage` 增加可选 `enabledCandidates`，`enforce` 开且存在链码时追加一行「已启用候选：…」并把链码排到展示前 3；或
  3. 收窄文档：把「都会列出已启用候选 / 区分」改为「链拒绝为通知前 3 条或预检首码时」。
  - 建议顺手做 1 + 3；若 lead 认为 README 的绝对措辞必须字面成立，则本项可升为 P1。

#### P2-2（提示）P1-3 的两面只测了一面：「新投递被链拒绝但被识别」与「0.7.7 链外提权后重挂」未断言

- **位置**：`test/bootstrap.test.mjs:295-347`（P1-3 用例）；`:339-346` 的 `fresh` agent 未带 `surface`；`index.js:2405-2422`。
- **事实**：用例覆盖了「授权时复核方启用 → 禁用 → 重挂仍识别 `bootstrapSession` 且故障转移」与「新投递拒提权（通知、无新 grant、台账码）」，覆盖了「识别不核链」的机制；但没有断言新投递被拒后仍被识别，也没有覆盖「`enforce:false` 下链外复核提权、之后 `enforce:true` 重挂」。
- **探针（行为正确）**：
  - 新投递（`surface` 含该 schedule 投递，真实宿主形态）+ 记录复核方被禁用：`granted = 0`、台账码 `approval-reviewer-disabled`、通知存在、**`relay_status.bootstrapSession = true`**、`requestError` 仍故障转移到 `ollama-b`、台账 `failover` 1 条；权限预设保持默认。
  - `enforce:false` 下凭链外 `kimi-a/k3.1-pro` 提权 → `enforce:true` 重挂：`bootstrapSession = true`、故障转移成功；新投递仍被拒。
  - 说明：提交用例的 `fresh` 未带 `surface`，在该夹具下直接查 `relay_status` 会得 `bootstrapSession: false`（不代表实现矛盾，真实宿主投递在 surface 上）。若只补「新投递被识别」断言而不补 `surface`，会误报。
- **可执行修法**：在 P1-3 用例补两条：① 给 `fresh` 加 `surface`（同 `:309-312` 的 `own`），拒提权后断言 `relay_status.bootstrapSession === true`，再 `requestError` 断言仍故障转移且 `fullAccess` 不变；② 增一条 `enforce:false` 链外提权 → 以 `enforce:true` 重挂仍识别的用例。`CHANGELOG` / README 测试表未夸称覆盖这两面，无文档矛盾。

#### P2-3（提示）`reviewers` 形状不一致：直接调用库函数传候选数组或空对象时链核对静默跳过

- **位置**：`src/handoff-gate.js:329-330`（只要 `reviewers` 非空且 `enforce !== false` 即视为启用）；`src/reviewers.js:29-40`（`normalizeCandidates` 只读 `.candidates`）、`:88-89`（`parseReviewerName` 却同时接受数组）、`:106-110`、`:133-156`。
- **事实**：`checkBinding` / `checkApproval` / `evaluateBootstrap` / `verifyBootstrap` 的文档把 `reviewers` 定为配置块；但若调用方传 `cfg.reviewers.candidates`（数组）或 `{}`，`chainEnforced` 仍为 true，而 `checkReviewerChain` / `enabledChainLabel` 解析出 0 候选 → `enforced:false`，审批侧与回执侧链核对一起跳过。
- **探针**：审批记录为链外 `deepseek-account/deepseek-v4.1-flash:1214`、回执终审块**无** `reviewer:` 行、链 `kimi-a/k3.2-flash` + `ollama/deepseek-v4.1-flash:1214`：传配置块 → `ok:false`、`['approval-reviewer-not-in-chain']`；传候选数组或 `{}` → **`ok:true`、`codes:[]`**（静默 fail-open）。带 `reviewer:` 行的场景则仍因 `sameReviewer` mismatch 被拒，但审批侧链码缺失。
- **影响**：插件内所有生产路径（授予 `index.js:2029-2035`、预检 `:3303`）都传校验过的 `cfg.reviewers` 对象，配置校验保证至少 1 个启用候选（`src/config.js:388-390`），生产路径不受影响；仅影响直接调用库函数 / 未来宿主绕过的调用方。R1 已接受「无启用候选即不 enforced」的取舍，此项是该取舍旁的形状陷阱。
- **可执行修法**：让 `normalizeCandidates(config)` 同时接受数组（`Array.isArray(config) ? config : config?.candidates`），并在 `checkBinding` 开头统一 `const chain = Array.isArray(reviewers) ? { candidates: reviewers } : reviewers`，`enabledChainLabel` / `checkReviewerChain` 复用；补一例「数组形状也过链」的测试。

#### P2-4（提示）大小写不敏感 + 精确 id 的边界：仅大小写不同的候选可能让禁用候选遮蔽启用候选；自定义 id 大小写错写无提示

- **位置**：`src/reviewers.js:91-100`（`id` 精确、provider/model 忽略大小写、裸模型忽略大小写）；`src/config.js:352-360`（id 仅按精确大小写判重）；`src/handoff-gate.js:337-338,393-395`（消息未提示 id 大小写）。
- **探针**：候选 `{id:'a/m', provider:'a', model:'m', enabled:true}` 与 `{id:'a/M', provider:'a', model:'M', enabled:false}`：
  - `a/M` → ① 精确命中禁用候选 → `reviewer-disabled`；`A/M` → ① 未命中、② 忽略大小写同时命中两候选、其中有启用项 → `ok`。即同一模型仅大小写不同的两个候选会出现「精确 id 命中禁用、大小写变体反而放行」。
  - 自定义 id `Primary`：`Primary` 通过；`primary` / `PRIMARY` 不解析（id 精确），报 `reviewer-not-in-chain` / `review-reviewer-mismatch`；而 provider/model 与裸模型的大小写变体均通过。
- **影响**：极端 / 病态配置才会出现；未发现由此产生的误放行（放行时确有一个启用候选被忽略大小写命中），且 README 已写明「候选 `id` 精确」。仅提示性。
- **可执行修法**：在 `validateReviewers` 拒绝「仅大小写不同的重复 id」（必要时也拒绝仅大小写不同的 provider/model 对）；或至少在 README 的解析顺序处补一句「精确 `id` 优先于忽略大小写匹配，即使另有仅大小写不同的候选」；并在 `reviewer-not-in-chain` 消息里提示「候选 id 区分大小写」。

## 对 P1-3 裁决的判断

- **是否自洽**：**自洽，接受**。链规则的定位是「拒绝授予」而非「撤销识别」：授予在 turn 1 / step 1 由 `evaluateBootstrap({ reviewers: cfg.reviewers })` 核链（`index.js:2029-2035`）；识别只证明「schedule 投递 + 配置 marker + handoff/审批/回执字节绑定」，surface 与日志两处 `verifyBootstrap` 均不传 `reviewers`（`index.js:2413,2421`）。这与 `README` 的「a lift is never rolled back」以及「已凭当时规则取得提权的运行中会话不应在重挂 / 升级后悄悄失去故障转移」一致。代价是 `relay_status.bootstrapSession: true` 不再蕴含「链核对通过」；被链拒绝未提权的会话仍会被识别并可故障转移（仅换路由、不提权），此代价在文档中已写明，属可接受取舍。
- **文档是否写清**：**基本写清**。`README.md:461-467` 明确列出「0.7.7 凭链外复核提权的、被链拒绝未提权的、授权后复核方被禁用或移出链的会话，字节绑定完整时重挂后仍识别并保留故障转移，已授权限不回滚；链外复核换不来的是新的 turn 1 提权」；`README.en.md:560-571` 同义；`docs/DETAIL.md:21,24,49,81,86,107` 写明「授予时另核链；识别不核链」；`README.md:508` / `README.en.md:620` 的 `relay_status.bootstrapSession` 说明与 `CHANGELOG.md:33` 一致。建议（非阻塞）在 `relay_status` 行或 README 补一句直白提醒：「`bootstrapSession: true` 不再等价于链核对通过，只表示投递与字节绑定完整」；当前文字已可推出该结论。
- **测试是否覆盖两面**：**只覆盖一面**（见 P2-2）。机制面（不核链）由「授权后禁用 + 重挂仍识别与故障转移」覆盖；「新投递被链拒绝但被识别」与「0.7.7 链外提权后重挂」未断言，探针证实行为正确。建议按 P2-2 补齐。
- **与 R1 建议的关系**：R1 的 P1-3 给了两条路（文档化行为变化 + 测试，或识别时短路链核对）；lead 选了后者（识别不核链）并同步文档，属于 R1 的选项二，闭合了「未文档化的行为变化」这一原始问题。

## 回归面核对（派单 §3.2）

1. **`parseReviewerName` 优先级 / 误命中**：
   - 链同时有 `{id:'a/b', provider:'a', model:'b', enabled:false}` 与 `{id:'x/a/b', provider:'x', model:'a/b', enabled:true}`：裸名 `a/b` 精确命中候选 `a/b`（disabled → `reviewer-disabled`）；`x/a/b` 精确命中启用候选 → 放行；若链里只有 `x/a/b`（provider `x`、model `a/b`），裸名 `a/b` 走步骤 ③ 命中 `x/a/b` → 放行。优先级确定、与文档一致；测试亦故意覆盖了「精确 id 遮蔽」：`test/reviewers.test.mjs:607-620`。
   - 含 `/` 的自定义 id：精确 id 优先（`test/reviewers.test.mjs:607-620` 的 `kimi-a/k3.2-flash` 自定义 id 命中 disabled backup 候选）。
   - 仅大小写不同的候选：见 P2-4；未发现由此误放行。
2. **`sameReviewer` 带 candidates**：未发现把两个不同复核方判成同一个或反之的现实路径。探针：`kimi-a/k3.2-flash` 对 `kimi-b/k3.2-flash`（都启用）→ 仅 `review-reviewer-mismatch`；裸审批 + 回执启用账号 → grant；自定义 id `primary` ↔ `ollama/deepseek-v4.1-flash:1214` ↔ 裸模型 → grant；大小写变体 → grant；回执链外 / 禁用时 `sameReviewer` 与回执链核对并存：同模型异 provider 且回执链外 → 仅 `review-reviewer-not-in-chain`（回退比较视为同一复核方，符合「裸名匹配任一 provider」），不同模型且回执链外 → 同时 `review-reviewer-mismatch` + `review-reviewer-not-in-chain`（两事实都成立，不矛盾；仅 `next` 优先级见 P2-1）。
3. **`enabledChainLabel` 消息长度**：8 个候选、每个 provider/model 取近上限长度时，label 1079 字符；单条链原因约 1203 字符；门禁通知整体 3151 字符（JSON 计）。有界（最多 8 候选、最多展示 3 条原因、provider/model 各 ≤ 80 字符），无崩溃或无限放大；仅每条原因重复整串候选，属可选优化。
4. **`reviewerEnforce:false` 三处**：
   - 门禁通知：`buildHandoffGateMessage` 仅在 `reviewerEnforce` 真时输出链硬性要求（`src/protocol.js:559`）；探针与 `test/bootstrap.test.mjs:277-282`、`test/decision.test.mjs:251-270` 均验证关时不含链规则句。
   - `relay_due`：`src/protocol.js:464-467`；`index.js:2152-2156` 传 `cfg.reviewers.enforce !== false`；关时不输出链句。
   - `relay_handoff_check`：`enforce:false` 时 `checkApproval` 不做链核对，四个链码不可能成为 `reasons[0]`，`next` 只会走「预检通过」或非链分支（`index.js:3305-3331`）；`test/api.test.mjs:718-728` 验证关闭后链外记录 `ok:true`。`relay_reviewers` 的 `pick` 提示与描述同样按开关切换（`index.js:3227-3229,3258-3263`；`test/reviewers.test.mjs:424-430`）。三处均未再宣称链要求（P2-1 的多因 `next` 是开启 `enforce` 时的另一问题）。
5. **P1-3**：见上节与 P2-2。
6. **文档一致**：见下节。

## 文档一致性核对

- **四个拒绝码**：`README.md:230-233`、`README.en.md:274-279`、`docs/DETAIL.md:17,76`、`CHANGELOG.md:15,29` 均有；无残留「三个拒绝码」表述。
- **disabled 口径**：「该写法命中的候选全部禁用（带 provider 的禁用账号即使同模型另有启用候选也拒）」见 `README.md:229-230`、`README.en.md:273-274`、`docs/DETAIL.md:17,76`、`CHANGELOG.md:36`，与 `checkReviewerChain` + `parseReviewerName` 行为一致。
- **授予 / 识别区分**：`README.md:398-402,461-467,508,605,807-808`、`README.en.md:483-490,560-571,620,715,936-939`、`docs/DETAIL.md:17,21,24`、`CHANGELOG.md:16,33` 均写明「授予（turn 1 / step 1）核链、识别不核链"。
- **「门禁通知列出已启用候选」**：常规链拒绝路径成立（`test/bootstrap.test.mjs:273-275` 与探针 D）；多因并存边界见 P2-1，与 `README.md:234`、`README.en.md:281-282`、`docs/DETAIL.md:17,76`、`CHANGELOG.md:24,31` 的绝对表述略有出入。
- **CHANGELOG「复核修订（DeepSeek R1 → R2）」**：逐条对照代码与测试，P0-1 / P1-1 / P1-2 / P1-3 / P2-1 / P2-2 / P2-3 / P2-4 的描述均与实现、测试一致（P1-2 的「门禁通知与预检均列出候选」有 P2-1 边界）；`CHANGELOG.md:23` 的测试清单与新增用例一一对应，无夸大。
- **中英同步**：README 中英、DETAIL 中英在四码、解析顺序、disabled 口径、`enforce` 退出口径、限制、bootstrap / 故障转移证明清单上对等；未发现单边漏写。
- **锚点**：`README.md:398` 的 `#复核方候选` 对应 `README.md:204`，`README.en.md:485` 的 `#reviewer-candidates` 对应 `README.en.md:240`，有效。

## 安全 / 读写边界

- diff 未触碰 `src/handoff-gate.js` 的 `resolveFile` / `readBounded` / 三重路径 containment / 大小上限与 `dev`/`ino` 校验（改动只在导入、终审块解析、`checkBinding` 链核对、`evaluateAt`/`checkApproval`/`evaluateBootstrap` 透传可选 `reviewers`）；`test/handoff-gate.test.mjs:331-333` 的越界路径用例仍在。
- 新函数 `parseReviewerName` / `enabledChainLabel` / `checkReviewerChain` / `sameReviewer` / `clipReviewer` 均为纯函数；`src/reviewers.js` 只导入 `src/config.js` 的 `EFFORTS`，`src/handoff-gate.js → src/reviewers.js → src/config.js` 无循环、无副作用。
- `checkBinding` / `checkApproval` 只读文件，不写文件、不写台账；`relay_handoff_check` 不 `stats.append`（`test/api.test.mjs:729` 断言链核对后无台账行；新增链核对不改变这一点）。门禁仍只写一条 `handoff_seen`（既有行为）。
- 探针只调用导出函数并使用系统临时目录；未触碰仓库文件。

## 复核方自测（实跑计数）

- **`npm test`**（`node --test test/*.test.mjs`）：**tests 520 / pass 520 / fail 0 / cancelled 0 / skipped 0 / todo 0 / suites 9**，exit 0。与预期 520 一致（R1 时 511，+9）。
- **`npm run check`**（`node scripts/check.mjs`，落盘本回执前）：**PASS syntax 15 files**、**PASS tests 22 files**（内含 520 通过）、**PASS package 0 problems**、**PASS hygiene 153 text files scanned, 0 findings**、**OK**，exit 0。
- **落盘本回执后复跑**：`npm test` 仍为 **520/520**；`npm run check` 为 **PASS syntax 15 files / PASS tests 22 files / PASS package 0 problems / PASS hygiene 154 text files scanned, 0 findings / OK**，exit 0（多出的 1 个文本文件即本回执，hygiene 0 发现）。
- `npm test` 的 520 计数不含本回执文档；插件级探针全部在临时 home 中运行，无仓库写入。

## 边界合规声明

- 写面只有本文件：`docs/relay/REVIEWER_CHAIN_GATE_0.7.8_DS_REVIEW_R2.md`（新建）。未修改任何源码、测试、配置、其它文档或 R1 回执；未执行 `git add` / `commit` / `push` / `checkout` / `stash` / `reset` 等写操作。
- 未触碰其它项目或 `~/.dsh` profile；未调用 `ask_user_question`；未做付费调用。
- 允许的只读操作：`read` / `grep` / `glob`、只读 `git diff` / `git rev-parse` / `git status`、`shasum`、`npm test`、`npm run check`、只读 `relay_status`，以及 `/tmp/r2probe` 下调用导出函数与临时 home 的只读探针（无仓库写入）。
- 停止线：收尾读数 `pressureTokens = 191,268`（`projectedTokens = 191,411`），越过 180k 后停止扩展核验，仅落盘与复跑自测。

```yaml
reviewer: ollama/deepseek-v4.1-flash:1214
verdict: READY
p0: 0
p1: 0
```
