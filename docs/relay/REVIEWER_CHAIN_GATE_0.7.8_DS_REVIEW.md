# 0.7.8 复核方链门禁（`reviewers.enforce`）· DeepSeek 复核回执

- **复核方**：`ollama/deepseek-v4.1-flash:1214`（账号标签 `ollama`，effort `high`，只读、独立复核）
- **角色**：复核方（非实现方）；本文件只记复核结论与证据，不改写被审代码/文档。
- **复核时间**：2026-12-24（Asia/Shanghai）。
- **停止条件**：复核收尾时只读调用 `relay_status` 读到本会话 `pressureTokens = 193,850`、`projectedTokens = 194,318`（`contextWindow = 280,000`，`relayLineTokens = 214,464`），已越过派单的 **180k 停止线**；§1–§9 已在越线前逐项核验完毕，越线后未再做额外代码探测，仅落盘本回执。

## 被审范围

- diff：`/tmp/reviewer-chain-gate-0.7.8.diff`，1307 行，17 个文件（+581 / −54），**sha256 `0007b4567a1074d4643f6371a9fe73d865c2bc8cc55dff6f67045125fe54ba87`**。
- **HEAD**：`4718234`（完整 `471823446dc59c1b7fb18508b1c1a7b75c9baf8c`）。diff 是未提交工作树相对 HEAD 的改动；`git status --short` 的 17 个已修改文件与 diff 一致；`docs/relay/*` 下的未跟踪文件不在本次 diff 内。
- 覆盖文件：`CHANGELOG.md`、`README.md`、`README.en.md`、`docs/DETAIL.md`、`client.js`、`index.js`、`package.json`、`src/config.js`、`src/handoff-gate.js`、`src/protocol.js`、`src/reviewers.js`、`test/{api,bootstrap,client,config,handoff-gate,reviewers}.test.mjs`。
- 实跑：`npm test`、`npm run check`（计数见文末）。另用临时目录 + 直接调用导出函数的只读探针复核边界（未写仓库）。

## 结论

**CHANGES_REQUESTED（P0 1 / P1 3 / P2 4）**。

事故主路径已修好：K3.2 Flash 链外/已禁用审批被拒、链内 DeepSeek 放行、`enforce: false` 放行、`/state.reviewers.enforce`、面板开关、预检提示、只读边界与测试数量均成立。但**回执终审块显式写出的链外/禁用账号，在审批记录用裸模型名时不会过链核对**，仍可拿到提权（P0-1）；这与 2026-12-23 事故里项目工具写裸名 `--reviewer k3.2-flash` 的路径同形。另有两条应修（含 `/` 的裸模型名与自定义 id 误拒；门禁通知与 `enforce: false` / README 宣称不一致；既有链外提权会话重挂后失去故障转移识别而未文档化）与四条提示。

## §4 逐项核验

| # | 项 | 结论 | 证据（`文件:行`） |
| --- | --- | --- | --- |
| 1 | 事故复现 | **PASS（有保留）** | `test/bootstrap.test.mjs:218-259` 用真实链（`kimi-a/k3.2-flash` 禁用 + `ollama/deepseek-v4.1-flash:1214` 启用）复现 K3.2 审批：`assertDenied` 断言 `fullAccess=0`、无 `bootstrap_grant`、恰一条 `handoff_seen{gate:'deny',code:'approval-reviewer-disabled'}`、通知含链规则，并核对 `relay_handoff_check` 的 `next`；链内 DeepSeek 裸名 grant 与 `enforce:false` grant 分别断言；`test/handoff-gate.test.mjs:359-414` 覆盖 DeepSeek 裸名与 `provider/model` 两种拼写、`ollama-b` 同模型异 provider 仍链外、`kimi-a/k3.2-flash` 禁用账号、无链/`enforce:false`；`:416-470` 覆盖回执 `reviewer:` 行；`test/reviewers.test.mjs:506-559` 覆盖 `checkReviewerChain` 边界，`test/api.test.mjs:681-714` 覆盖预检提示与 `/state` HTTP 往返。**保留**：回执“同模型异 provider”用例误用了不同模型（`:457-468`）；裸审批 + 回执链外/禁用账号未覆盖（P0-1）；bootstrap 级只测了裸名 DeepSeek grant，provider/model 拼写只在 `checkApproval` 级。断言本身不松：`assertDenied` 同时卡授权调用、台账行数/码、通知来源与角色。 |
| 2 | 误放行 / 误拒绝 | **发现（P0-1、P1-1、P2-4）** | 链核对只作用于审批记录 `reviewer`：`src/handoff-gate.js:310-321`；回执仅与审批记录过 `sameReviewer`（`src/handoff-gate.js:366-368`、`:254-264`）。链内匹配：`src/reviewers.js:95-115`（裸名按 `candidate.model` 任一启用候选通过；禁用账号、`provider/model`、自定义 `id` 分支）。**链无已启用候选时 `enforced:false` 的判断：可接受**——`src/config.js:386-389` 拒绝全禁用候选，`index.js:368` 启动时 `sanitizeConfig` 会把非法 `reviewers` 组复位为默认链，生产路径到不了 fail-open；只有直接调用库函数或未来绕过校验的宿主路径会得到 0.7.7 字节绑定行为，这比“全禁用即全员拒绝”更不具破坏性。建议保留该行为但加一条可观测提示（非必改）。 |
| 3 | `sameReviewer` 语义 | **发现（P0-1、P2-4）** | `src/handoff-gate.js:254-264`：任一侧无 provider 即视为同一个；`sameReviewer('deepseek-account/deepseek-v4.1-flash:1214', 'deepseek-v4.1-flash:1214')` 与 `('kimi-b/k3.2-flash', 'k3.2-flash')` 都返回 `true`。两边都带 provider 时确实比较 provider（`kimi-a/...` vs `kimi-b/...` 为 mismatch）；大小写统一小写化。**真实误判路径**：审批写裸名、回执写带账号/带 provider 的另一个复核方，二者被判为同一个，且回执那个账号不再过链 → 见 P0-1。另：自定义 `id` 未被 `sameReviewer` 解析（P1-1）。 |
| 4 | 回归面 | **发现（P1-3）** | `parseReceiptVerdict` 无 `reviewer:` 行时不加键（`src/handoff-gate.js:225-235`）；`index.js` 不调用它，`checkBinding` 只用 `final.verdict/p0`，`proof` 形状不变（`src/handoff-gate.js:407-414`、`:485-492`）；`npm test` 511/511 通过。`verifyBootstrap` 两个调用点 `index.js:2401,2409` 均传 `cfg.reviewers`；`isBootstrapSession` 被故障转移（`index.js:2276`）与 `relay_status`（`index.js:2944`）使用。运行中会话若在 0.7.7 以链外复核拿过提权，升级/重挂后 `verifiedBootstrapSessions` 为空，`isBootstrapSession` 会按当前链重新验证失败 → 失去自动故障转移与 `bootstrapSession:true`（已授权限不回滚）；判断与文档缺口见 P1-3。 |
| 5 | 面板 | **PASS** | `client.js:161-166` `EDIT_GROUPS.reviewers` 含 `enforce`；`:3768-3772` 开关 `sr-reviewers-enforce`，`checked: reviewers.enforce !== false`；`:5389` 保存走 `setGroupField('reviewers','enforce')`；`:1032-1033` 与 `:1466-1467` 中英 `reviewers.enforceTitle` / `enforceHint` 均存在；`:375-387` `payloadOf` 与 `:320-326` `configOf` 含该字段；`test/client.test.mjs:1742-1768` 覆盖默认开、切换、整组保存、英文文案、旧版无字段视为开且不写回。 |
| 6 | 文档一致性 | **发现（P1-2、P1-3、P2-1）** | 三个拒绝码在 `README.md:227-231`、`README.en.md:266-271` 与 `CHANGELOG.md:16,24` 有；`enforce` 退出口径在 `README.md:229`、`README.en.md:271` 有；“门禁约束的是写的复核方、拦不住先跑一遍链外复核”的已知限制在 `README.md:821`、`README.en.md:953` 有且中英一致。**不一致处**：README/EN 称门禁通知“列出已启用候选”（`README.md:227`、`README.en.md:269`），实际 `buildHandoffGateMessage` 不列（`src/protocol.js:547-555`），只有 `relay_handoff_check.next` 列（`index.js:3297-3299`）；门禁通知的链硬性要求未随 `enforce:false` 关闭（见 P1-2）；`docs/DETAIL.md:17,21,24` 与 `docs/DETAIL.md:44-60` 未写三个码/退出口径/“写的复核方”限制，与 `CHANGELOG.md:19` 的宣称不符（见 P2-1）；安全段与故障转移段的证明清单（`README.md:454-456,795`、`README.en.md:545,914-915`、`docs/DETAIL.md:21,24`）仍只列 sha 绑定，漏了链核对（见 P1-3）。 |
| 7 | 安全 / 读写边界 | **PASS** | diff 对 `src/handoff-gate.js` 仅增加解析、`sameReviewer`、链核对与可选入参，未触碰 `resolveFile` / `readBounded` / 三重路径 containment（见 `/tmp/reviewer-chain-gate-0.7.8.diff:573-775`）；新代码纯函数，无 fs 写、无网络；`relay_handoff_check` 不 `stats.append`（`index.js:3274-3318`）；新导入 `src/handoff-gate.js:45 → src/reviewers.js → src/config.js` 无环、无副作用；`test/api.test.mjs:714` 断言链核对不写台账。 |
| 8 | 自测 | **PASS** | `npm test`：`# tests 511` / `# pass 511` / `# fail 0` / `# suites 9` / exit 0。`npm run check`：`PASS syntax 15 files (node --check)`、`PASS tests 22 files (node --test)`、`PASS package 0 problems`、`PASS hygiene 152 text files scanned, 0 findings`、`OK` / exit 0。两份日志均在落盘本回执**之前**跑出（当时 hygiene 152 个文本文件）。 |
| 9 | 其它 | **发现（P2-2、P2-3、P2-4）** | 测试缺口与一处误标、预检提示措辞、链核对大小写口径与超长 reviewer 回显见发现清单。 |

## 发现清单

### P0-1（提交前必须修）审批记录用裸模型名时，回执终审块显式写出的链外 / 已禁用账号不被核对，仍获提权

- **位置**：`src/handoff-gate.js:254-264`（`sameReviewer`）、`:311-321`（只对审批记录过链）、`:366-368`（回执只与审批记录比较）。
- **事实**：`sameReviewer` 在任一侧没有 `/` 时只比 `model`，而链核对只跑审批记录的字符串。审批写裸模型名（项目工具 `approve --reviewer k3.2-flash` 的写法，正是事故路径）时，回执里的 provider/账号完全不受链约束。
- **复现**（直接调用 `checkBinding` / `checkApproval`，临时目录）：
  - 链为 `ollama/deepseek-v4.1-flash:1214` 启用、`deepseek-account/deepseek-v4.1-flash:1214` 不在链：审批 `reviewer: deepseek-v4.1-flash:1214`，回执 `reviewer: deepseek-account/deepseek-v4.1-flash:1214` → `reasons = []`，**grant**。
  - 链为 `kimi-a/k3.2-flash` 启用、`kimi-b/k3.2-flash` 禁用：审批 `reviewer: k3.2-flash`，回执 `reviewer: kimi-b/k3.2-flash` → **grant**。
  - 对照：审批 `reviewer: ollama-b/deepseek-v4.1-flash:1214` 会 `approval-reviewer-not-in-chain`；即“同模型异 provider 仍链外”只在审批自己带 provider 时成立。
- **影响**：回执白纸黑字写了链外 provider 或已禁用账号，门禁仍发提权；这直接削弱“链外复核方拒绝提权 / 同模型异 provider 仍链外”的承诺，且用的就是生产项目工具的裸名写法。`test/handoff-gate.test.mjs:443-456` 只覆盖了“回执账号恰好启用”的一面，注释也明说“the receipt is checked against the record, not the chain”。
- **修法**（可执行）：
  1. 链核对开启时，对回执终审块的 `final.reviewer` 也过链（或至少在其带 provider / 是已知自定义 id 时过链）：在 `src/handoff-gate.js:366` 前取 `const receiptChain = checkReviewerChain(final.reviewer, reviewers)`；若 `receiptChain.enforced && !receiptChain.ok`，追加 `review-reviewer-mismatch`（复用现有码，避免第四个码；消息写明“回执指名的复核方不在已启用链内”）。
  2. 或把 `sameReviewer` 改为接收链并从链解析两侧：带账号的一侧必须命中已启用候选；裸名侧保持“任一同模型启用即通过”。两种修法都保留“审批裸名 + 回执启用账号 → 通过”的现有正例。
  3. 补测试：裸审批 + 回执 `deepseek-account/同模型` → 拒；裸审批 + 回执 `kimi-b/k3.2-flash`（禁用）→ 拒；裸审批 + 回执 `kimi-a/k3.2-flash`（启用）→ 过；两边都带 provider 的同模型异 provider → `review-reviewer-mismatch`。
  4. 若决定保留该行为：必须在 README/EN 的已知限制里明确“审批写裸名时，回执里的账号/另一 provider 不会被链核对”，不能只用“约束的是写的复核方”一句带过。

### P1-1（应修）含 `/` 的裸模型名与自定义 `id` 解析不一致：合法配置被误拒，文档/测试宣称过度

- **位置**：`src/reviewers.js:102-107`（首个 `/` 切分，只比 `candidate.model === model` 或 `candidate.id === text`）、`src/handoff-gate.js:254-264`；配置允许 `/`：`src/config.js:53`（`^[\p{L}\p{N}._:/@+-]{1,80}$`）；文档 `README.md:225`、`README.en.md:266`；测试宣称 `CHANGELOG.md:23`、`README.md:959`、`README.en.md:1122`；实际断言 `test/reviewers.test.mjs:542`。
- **事实**：
  - 链 `openrouter/meta-llama/llama-3.3-70b` 启用时，审批/回执裸名 `meta-llama/llama-3.3-70b` 被切成 provider `meta-llama` + model `llama-3.3-70b`，`checkReviewerChain` 返回 `reviewer-not-in-chain`，`sameReviewer` 也判为不同。0.7.7 不核对链，这类配置原本能过，属于对合法配置的回归；文档“裸模型名都行”不成立。
  - 自定义 id：`{ id: 'primary', provider: 'ollama', model: 'deepseek-v4.1-flash:1214' }` 时，审批 `primary` 能过链（`candidate.id === text`），但回执 `ollama/deepseek-v4.1-flash:1214` 会 `review-reviewer-mismatch`；`test/reviewers.test.mjs:542` 把 id 改成 `primary` 后传的仍是 `ollama/deepseek...`，**没有走到 `candidate.id === text` 分支**，CHANGELOG/README 的“自定义 id”覆盖不实。
- **修法**：抽一个 `resolveReviewerName(text, candidates)`：依次尝试 `id === text`、`provider/model`（只按首个 `/`）、整串 `model === text`（覆盖含 `/` 的裸名），`checkReviewerChain` 与 `sameReviewer` 共用；`sameReviewer` 在链上下文中先解析再比。补测试：含 `/` 模型裸名通过、自定义 id 作为审批/回执名称通过且与 `provider/model` 互通；同步修正 README/CHANGELOG 的覆盖宣称。若选择不支持含 `/` 的裸名，则把文档改为“裸名仅限不含 `/` 的模型”，并显式拒绝（不要静默当链外）。

### P1-2（应修）门禁拒绝通知与 `enforce:false` / README 的宣称不一致

- **位置**：`src/protocol.js:547-555`（`buildHandoffGateMessage` 无 enforce 入参），调用点 `index.js:2066`；`README.md:227`、`README.en.md:269`；退出口径 `README.md:229`、`README.en.md:271`。
- **事实**：
  - 关闭 `reviewers.enforce` 后，因其他原因（如 `approval-verdict-not-ready`）被拒时，通知的“硬性要求”仍写“reviewer 必须是 relay_reviewers 列出的已启用候选，审批记录与回执终审块写同一个”——与“关闭后退回只校验字节绑定”相反；`relay_due` 通知有 `reviewerEnforce` 条件（`src/protocol.js:464-466`），门禁通知没有。
  - README/EN 写“`relay_handoff_check` 与门禁通知……列出已启用候选”；实际门禁通知只给原因（“用 relay_reviewers(action=pick) 选定的已启用候选重新复核”），不列候选 id；只有预检 `next` 列（`index.js:3297-3299`）。
- **修法**：给 `buildHandoffGateMessage` 增加 `reviewerEnforce` 与（可选）已启用候选列表，`index.js:2066` 传 `cfg.reviewers.enforce !== false`；仅 enforce 开时输出链硬性要求，链拒绝时把启用候选拼入消息（与预检一致）。同步改 README/EN，或明确写“只有预检列出候选”。补测试：`enforce:false` + 非链拒绝 → 通知不含链硬性要求；链拒绝通知含候选列表（若采用该修法）。

### P1-3（应修）既有链外提权会话在重挂 / 重启 / 改链后失去 bootstrap 识别与自动故障转移，文档未说明；证明清单未同步

- **位置**：`index.js:2393-2409`（`isBootstrapSession` 每次用当前 `cfg.reviewers` 重验）、`:2276`（仅 bootstrap 会话故障转移）、`:2944`（`relay_status.bootstrapSession`）、`:2036`（本挂载内 `verifiedBootstrapSessions` 短路）；文档 `README.md:454-456,795`、`README.en.md:545,914-915`、`docs/DETAIL.md:21,24`。
- **事实**：会话已凭链外复核拿到 `bootstrap_grant` 后，本挂载内因 `verifiedBootstrapSessions` 仍被识别；但重挂 / 重启 / 升级 0.7.8 后，同一投递按当前链重验会失败，于是 `isBootstrapSession` 为 false：`agent/request-error` 不再触发自动故障转移，`relay_status.bootstrapSession` 变 false，而此前已经授予的完全权限不回滚。反过来，把旧复核方从链里禁用后，本挂载内已授权的会话仍能故障转移，直到重挂——同一会话在重挂前后行为不同。
- **判断**：方向可以接受（用同一份证明同时决定“是否自动提权”和“是否算已验证 bootstrap 会话”，避免再出现“链外复核却被当成 bootstrap 会话”），但这是升级/改链后的真实行为变化，README/EN 的“证据要求不变”、故障转移 proof 清单、安全段“提权有门槛”、DETAIL 的 bootstrap 条目都仍只写 sha 绑定，漏了链核对，读者无法预期。**应修（文档 + 测试）**：在 README/EN/DETAIL 的 bootstrap 门槛、故障转移 proof 清单、`relay_status.bootstrapSession` 处写明链核对；在 CHANGELOG 0.7.8 加一条“行为变化：链外复核的历史提权会话重挂后不再被识别为 bootstrap 会话（失去自动故障转移），已授权限不回滚”；补一个“授权后禁用复核方并重挂，`isBootstrapSession`/`relay_status` 变 false”的测试。若产品希望保留已授权会话的故障转移，则改为在历史 grant 命中时短路链核对，但需在文档说明与当前门禁口径的差异。

### P2-1（提示）`docs/DETAIL.md` 与 `CHANGELOG.md:19` 的文档宣称不符，DETAIL 措辞略过度

- **证据**：`CHANGELOG.md:19` 称 README/README.en/DETAIL 写明链的约束力、三个拒绝码、`enforce` 退出口径，并在已知限制注明“写的复核方”限制；实际 `docs/DETAIL.md:17` 只有一段概述，无 `approval-reviewer-not-in-chain` / `approval-reviewer-disabled` / `review-reviewer-mismatch`，无 `enforce:false` 退出口径；`docs/DETAIL.md:44-60` 的限制段没有“写的复核方 / 拦不住先跑重做”一条；`docs/DETAIL.md:21` 的 bootstrap 门槛仍只列 sha 绑定；`:24` 的“证据要求不变”未提链；`:17`“拿干活模型顺带复核的封包会在接力口被拦下”过度概括（门禁只能看记录/回执文字，且 P0-1 下表内显式账号也可能漏过）。
- **修法**：在 DETAIL 补三个拒绝码、`enforce:false` 退出口径、已知限制与链核对条件，或把 CHANGELOG 的宣称收窄为“README/README.en”；把“会被拦下”改为“记录/回执写明链外复核方的封包会被拦下”；把“证据要求不变”改为“与 surface 路径同一套证明（含链核对）”。

### P2-2（提示）测试缺口与一处误标

- `test/handoff-gate.test.mjs:457-468` 注释为“Another provider of the same model”，实际用的是 `ollama/kimi-k3.2-flash`（模型名已变成 `kimi-k3.2-flash`），该断言是靠**模型名不同**通过的，并未验证“同模型异 provider”；应改成 `ollama/k3.2-flash` 对审批 `kimi-a/k3.2-flash`（两边都带 provider）。
- `test/reviewers.test.mjs:542` 未走到 `candidate.id === text` 分支（见 P1-1）。
- 未覆盖 P0-1 的裸审批 + 回执链外/禁用账号（见 P0-1）。
- `test/decision.test.mjs:219` 只构造 `buildRelayDueMessage`，未断言 `reviewerEnforce` 开/关时的链规则句；门禁通知在 `enforce:false` 下的文案也无测试（P1-2）。
- 无“改链/重挂后 `isBootstrapSession` 失效”的测试（P1-3）。
- `test/bootstrap.test.mjs:218-259` 只测裸名 DeepSeek grant；建议在 `evaluateBootstrap`/`verifyBootstrap` 级补 `ollama/deepseek-v4.1-flash:1214` 拼写与同模型异 provider 拒绝。

### P2-3（提示）预检提示与 README 对 `approval-reviewer-disabled` 的措辞不准

- `index.js:3299` 对 `approval-reviewer-disabled` 仍说“这次复核用的模型不在当前复核方链”，实际模型在链中但候选被禁用；应区分“链外模型”与“候选已禁用 / 该账号已禁用”。
- `README.md:226` / `README.en.md:267-268` 只说“只剩已禁用候选的模型”，但带 provider 的禁用账号即使同模型另有启用账号也会被拒（`test/handoff-gate.test.mjs:394` 对应行为），建议写明“该写法命中的候选全部禁用”。

### P2-4（提示）链核对精确大小写 vs `sameReviewer` 小写化；超长 reviewer 原样回显

- `src/reviewers.js:105-107` 的 `candidate.model === model` / `candidate.provider === provider` 区分大小写，而 `src/handoff-gate.js:256-262` 的 `sameReviewer` 统一小写：审批 `Ollama/DeepSeek-V4.1-Flash:1214` 会被链拒，回执与审批的大小写差异又会被视为相同。建议统一策略并在 README 注明“按配置原样大小写”或两边都归一。
- `src/handoff-gate.js:317-320`、`:367` 把审批/回执的 `reviewer` 原样拼进原因消息，而 `reviewer` 来自最长 256 KiB 的审批记录（`src/handoff-gate.js:49`），超长字符串会放大门禁通知与 `relay_handoff_check` 输出。建议对回显值做上限（如 120 字符，与 `approval-schema-unsupported` 截断 60 字符的做法一致）。

## 复核方自测（实跑计数）

- `npm test`（`node --test test/*.test.mjs`）：**tests 511 / pass 511 / fail 0 / cancelled 0 / skipped 0 / todo 0 / suites 9**，exit 0。与预期 511 一致。
- `npm run check`（`node scripts/check.mjs`）：**PASS syntax 15 files**、**PASS tests 22 files**（内含 511 通过）、**PASS package 0 problems**、**PASS hygiene 152 text files scanned, 0 findings**、**OK**，exit 0。
- 说明：以上两次自测在落盘本回执之前运行；落盘后因本会话已越过 180k 停止线，未再复跑 `npm run check`（本文件为纯文本，未含宿主路径、完整 session id、凭据；hygiene 预期只多 1 个文件）。`npm test` 的 511 计数不含本回执文档。

## 边界合规声明

- 写面只有本文件：`docs/relay/REVIEWER_CHAIN_GATE_0.7.8_DS_REVIEW.md`（新建）。未改任何源码、测试、配置、其它文档；未执行 `git add` / `commit` / `push` / `checkout` / `stash` / `reset` 等写操作。
- 未触碰其它项目或 `~/.dsh` profile；未调用 `ask_user_question`；未做付费调用；未修改工作区文件。
- 允许的只读操作：`read` / `grep` / `glob`、只读 `git diff` / `git log` / `git rev-parse`、`shasum`、`npm test`、`npm run check`（仅临时目录），以及一次只读的 `relay_status` 读取本会话 pressure（未写任何状态）。边界探针只调用导出纯函数并使用系统临时目录，无仓库写入。
- 停止线：读到 `pressureTokens = 193,850`（`projectedTokens = 194,318`）后停止扩展核验；§1–§9 已覆盖。

```yaml
reviewer: ollama/deepseek-v4.1-flash:1214
verdict: CHANGES_REQUESTED
p0: 1
p1: 3
p2: 4
```
