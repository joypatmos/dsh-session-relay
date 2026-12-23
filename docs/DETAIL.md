# 会话接力 / Session Relay

上下文压力达到阈值时，提醒模型把当前会话「接力」到新会话的 DeepSeek Harness 插件。
A DeepSeek Harness plugin that tells the model to hand a session over to a fresh one when the context pressure reaches a threshold.

## 功能

- **守卫**：会话的工作目录命中工作区规则、且上下文压力达到硬线时，向当前步骤注入一条接力提醒；每个会话通常只注入一次。
- **禁止压缩（no-compaction guard）**：`compaction.block` 默认开启。DSH 自带的 `dsh-compaction-basic` 的压力阈值（`min(contextWindow × 0.8, contextWindow − 输出预留 − 65536)`，glm-5.4 的 512k / 65536 下为 380,928）低于本插件的软线 430k，命中工作区的会话一到 ~381k 就被自动压缩、接力线永远到不了。插件通过 `ctx.inject(['compaction'])` 拿到压缩引擎（经 `cordis.original` 解开 traceable 代理，包装以 `Object.defineProperty` 落在实例上）并包住两个入口——公开的 `compactIfNeeded`（步间压力与溢出恢复，连带内部的 tool-result 剪枝）与 `agent/pre-step` 模型切换分支直接调用的 `compactPressure`（路由故障转移即此类切换）——以及真实压缩的汇点 `compactRegion`。**只拦 DSH 真正要压缩的那一次**：DSH 每步都问入口、到线判断在原方法内部，包装器复算后端同式的阈值（`engine.config` 含 `modelPolicies` 覆盖、`resolveModelInfo`、请求头 `maxTokens`），并与后端比较同一个量 `tokenMeter.measure(session, header).totalTokens`，未到线原样放行不记账，到了才答 `null`（DSH 视为无需压缩，步与切换照常）并记一条；溢出按供应商拒绝为证直接拦；容量未知 fail-closed。命中工作区的非子代理会话之外一律原样放行。包装幂等（引擎实例上的全局 Symbol 记录，重挂载先还原再包，不叠层；disposer 按原描述符还原原型方法 / 自有属性；冻结引擎拒包告警一次、如实报 `engine: false`），引擎晚于插件加载时出现即包，没有引擎时守卫空闲，缺 `compactPressure` 时只包公开入口与汇点并告警一次。每次拦截按会话 × 触发记一条 `compaction_blocked`（带首次压力、后端阈值与路由；台账读写失败只告警、不向 DSH 抛出），计入 `compactionBlocked`。**接力线按模型消息预算封顶**：禁止压缩后硬线之上无溢出恢复，`compaction.block` 开启时按**目标模型**（本步 `modelSelection`，否则持久化路由）读预算，`relay_due` 在 `min(硬线, 窗口 − 输出预留 − 余量)` 触发（余量默认 65,536；glm-5.4 下即 380,928 而非 450k——`measure` 不含本步输入与通知本身，不留余量则带 handoff 的请求自己就会超窗），通知注明「已按预算留出余量提前触发」，台账 `relay_due` 行带 `budgetTokens` / `relayLineTokens` / `meta.budgetCapped`。`relay_status` 与 `/state` 报 `compaction: { block, engine, methods }` 与 `budget: { budget, reserve, line, over } | null`（仅在确有封顶时产生）。**手动 `/compact` 不拦**（用户亲手的逃生口）。已被压缩的会话不会恢复被遮蔽的上下文。
- **决策交互约束（decision gate）**：命中工作区规则的会话默认启用两段式约束——每回合首步注入一条独立 `source.kind`（`session-relay-decision`）的规则，要求需要用户拍板的事项调用 `ask_user_question` 给出 2–4 个选项；`compaction.block` 开启时规则第 5 条写明「禁止上下文压缩：不允许压缩，只允许到接力线后 handoff，不得用摘要 / 子代理代记 / 删减历史变相压缩」（守卫关闭时不出现）；回合末在 `agent/turn-stopping` 检查本 turn 最新一条 `assistant/message`，只有整个规范化正文恰好是「已完成，无需决策」才免催，否则至多尝试催办一次，成功时记 `decision_nudge`（同挂载由 5,000 上限 Map 快速去重，跨重挂载/淘汰由会话面 `relay-meta` 保持幂等）。本 turn 较早是否提问不再提供免疫；机制仍是 best-effort，不是硬门禁。可在「设置 → 高级」分别开关规则注入（`decision.enabled`）与回合末催办（`decision.enforce`）。
- **工作区规则**：绝对路径前缀，或 `project.yaml` 里的项目标记。0.3.1 起默认没有规则，需要自己添加一条后才会有会话被监控。
  完全权限不是配置字段，而是宿主侧只读文件 `$DSH_HOME/session-relay/full-access.json`（`{"version":1,"paths":[...]}`，
  `0600`，属主为当前用户；root 运行同样要求属主一致，owner-only 的 `0400`/`0700` 也可）：路径与某条 `path` 规则精确匹配时，命中的非子代理会话在下一个 step 开始时自动获得 `danger-full-access`，
  并记一条 `workspace_grant` 事件。这是不经审批门禁的提权路径，**只对可信路径启用**；移除路径只阻止之后的授予，
  已提权的会话不回滚。`project-id` 规则不可授权，cwd 包含该文件的会话也不会被提权。
- **三条阈值**：软线 / 硬线 / 紧急线均可调，保存后热生效。
- **复核方候选**：可选、可排序、可自定义 provider / model；支持「任意已注册（自动探测）」与「固定优先级」两种策略。
- **Lead 指挥链**：继承 / 锁定 / 可用性 / 轮询四种策略；候选顺序即故障转移顺序（向后找，链尾环形回到链首，永不重选刚失败的那条，跳过已知在限额里的路由），每条路由自带思考强度；命中工作区的非子代理会话每会话自动选择一次，失败不按 step 重试，轮询游标按会话而非 step 推进；走过首个 step 的会话在重新挂载后保留当前路由，除非该路由已不在链内或已知关闭；选择跳过已知关闭的路由。额度全部打满且写明重置时刻时订时到最早恢复并自动续跑（`failover_scheduled` → `failover_resume` `trigger: timer`）。
- **路由变动的两类台账**：路由失败触发的自动切换记 `failover`（及 `failover_scheduled` / `failover_resume`）；Lead 策略的选择（首个 step；运行中会话的路由已不在链内 / 已知关闭 / 不可知时的移动带 `meta.trigger` 与 `meta.skipped`）与 `relay_route` 的每次切换 / 被拒都记 `route_switch`（`meta.source: auto` / `tool`，拒绝带 `meta.refused` 且不计入次数），成功次数计入 `routeSwitches`。`lock` 之外的策略下 `relay_route` 随时接受链内任意候选，包括 lead 依据工作区账号规则的自切。无 owning agent 的调用、插件禁用、未命中工作区或被排除的子代理会话不记，重申当前路由不记。
- **干活模型（worker）**：默认开启；`relay_due` 会写入分工行，建议先 `relay_worker(action=pick)` 再派实现子代理。`relay_worker` 只读，绝不创建子代理。
- **bootstrap 提权**：由 schedule 投递、且 handoff 文件、审批记录与复核回执按 sha256 完整绑定的会话，才会自动授予完全访问。
  路径做词法 + 实路径双重 containment 并拒绝符号链接；三类文件都有大小上限，打开时核对 `dev` / `ino`、读取时校验未变化。拒绝的只是自动提权。
  判定逻辑集中在 `src/handoff-gate.js`。
- **路由故障转移**：路由失败时沿配置的 Lead 链有界切换（仅对已校验的 bootstrap 会话）；同一 provider 多模型时按实际失败 model 定位，不重选刚失败的模型。失败回合关闭后自动开启下一回合按新路由继续（等待 `whenIdle()`，用户停止则不续跑）；插件加载与会话重新打开时解锁收件箱里仍停着切换通知的会话。「已校验的 bootstrap 会话」除本挂载的活授权与当前 surface 外，还从会话日志开头 256 个事件（`BOOTSTRAP_LOG_SCAN_EVENTS`；按当前投递链路取的保守上界，不是宿主保证，记在更后面的投递日志路径不识别）里找投递，所以被 DSH 压缩遮蔽、或插件重新挂载 / DSH 重启之后仍能识别；证据要求不变，日志识别不授予任何权限。
- **统计与台账**：按日 / 会话 / 工作区 / 复核方的统计，事件台账与 HANDOFF 文件台账，可回填已有会话日志。
- **检查更新**：设置页的只读按钮，按需请求 GitHub 最新 Release 并与当前版本比较；只展示、不下载，结果缓存 10 分钟。
- **Agent 工具**：`relay_status`、`relay_route`、`relay_stats`、`relay_reviewers`、`relay_handoff_check`（只读封包前预检，与 bootstrap 门禁同口径，不授权、不写台账）、`relay_lead` 与 `relay_worker`（只读查看 Lead 策略与干活模型候选）。

## 用法

1. 在侧边栏点击「会话接力」打开面板。
2. 在「设置 → 工作区规则」里添加自己的路径规则或项目标记规则，保存。
3. 按需调整阈值；在「复核方候选」里把示例候选换成自己已注册的 provider / model，保存后点「探测」。
   「Lead 指挥链」与「干活模型（Worker）」卡片同样有「探测」按钮，按当前列表（含未保存的候选）查询目录登记。
4. 在「Lead 指挥链」选择策略（默认 `inherit` 不改会话模型）与每条路由的思考强度；选「按可用性顺序」或「按会话轮询」时下方多出
   「额度耗尽自动切换」勾选框（默认勾选，与「高级」里的「路由失败时自动切换」是同一个开关）；没有默认的
   `智谱-glm-a` / `智谱-glm-b` 时，在「干活模型」里改候选或关闭。
4. 在「概览」点「回填历史」导入已有会话日志。启动 30 秒后也会自动回填。

## 关闭后

面板顶部的「启用」开关关闭后：不再注入接力提醒、不提权、不切换路由；面板、工具与已有统计仍可使用。
在插件管理里停用或卸载本插件，则侧边栏入口、工具与接口一并消失。统计数据保留在插件数据目录中，不会自动删除。

## 限制

- 复核方、Lead 与 worker 的「探测」只表示模型目录里登记了该模型，**不代表额度或凭据可用**；插件从不发起真实调用来验证。
- 0.2.x 的旧审批没有回执绑定，不再自动提权（`approval-review-unbound`）：重新复核并写入带绑定的审批，或由用户手工授权。
- 「完全权限」只认宿主授权文件里的精确路径，且只能授权 `path` 规则；HTTP 配置不接受 `fullAccess`。它不经审批门禁，且文件必须由用户维护。只对可信路径启用。
- Lead 链在「设置 → Lead 指挥链」配置，默认仍是 A / B / C；`lead.strategy` 默认 `inherit`。软线只用于状态展示。
  故障转移只对已校验的 bootstrap 会话生效，同一 provider 多模型时按实际失败 model 定位。
- 禁止压缩暴露了一个此前被压缩掩盖的配置事实：glm-5.4 适配器 `contextWindow: 512000` / `maxTokens: 65536` 下输入 + 输出预留必须落在 512k 内（消息预算 446,464），默认硬线 450k 与紧急线 480k 都在预算之上；插件因此把接力线封顶到预算减余量（`relay_due` 实际在 380,928 触发，`relay_status.budget` / `/state.budget` 报出 `{ budget, reserve, line, over }`）。要让台账里的 `thresholdTokens` 与实际触发线一致，建议三条线下移到封顶线 380,928 之下（如软 320k / 硬 350k / 紧急 370k；旧的「380k / 400k / 430k」已失效）或把该模型 `maxTokens` 降到 32768（封顶线 413,696）；余量不覆盖单步超过 65k tokens 的超大输入，遇此走更大窗口路由或手动 `/compact` 交接；手动 `/compact` 仍是逃生口。
- 禁止压缩的范围沿用既有的 `isSubagentHeader`（`parentSession` 或 `origin: 'subagent'`），`side` / `rewind` 与带 `parentSession` 的历史 fork 也在其中：`excludeSubagents: true`（默认）时这些会话不被拦截；要一并纳入请关闭 `excludeSubagents`。同一引擎上挂两份插件（非常规）时，后挂载的一份先卸载会移除包装、让先挂载的一份静默失去守卫（先挂载的一份先卸载则无事）。
- `worker.enabled` 默认开启，升级后 `relay_due` 会多一行分工提示；没有对应 provider 时请改候选或关闭。
- 「累计交接」来自工作区里 `docs` 下的 `HANDOFF_*.md` 文件扫描，没有这些文件时为 0。
- 接口没有鉴权，只适用于本机回环地址的部署；写请求需带同源 `Origin` 或经服务端自己的回环地址到达
  （Desktop 外壳转发时会删掉 `Origin`）；Web 服务绑定非回环地址时所有写操作都会被拒绝。
- 读接口的返回里包含会话的工作目录路径、会话 id 与模型名，请勿公开粘贴。
- 注入的接力提醒与决策约束文案目前为固定中文模板；开启回合末催办（`decision.enforce`）时，任何没有以精确完成句「已完成，无需决策」收尾的 turn（包括曾提问后改用普通文本收尾的 turn）都会在回合末至多尝试一次催办（扫描未知时跳过本次、`agent.steer` 失败同回合不重试，不保证出现）。完成句只匹配整个规范化正文（忽略空白与结尾 `。．.!！`），埋在长文中不算；该机制不能阻止 `turn/end`。回合事件扫描设 20,000 条安全上限，触顶、空洞或读取异常时视为未知并告警跳过（只可能漏催，不会误催）。
- 界面的实际观感（图标、亮暗主题、窄屏）尚待在真实浏览器中确认。

## Features (English)

- **Guard**: injects one relay notice into the current step when the context pressure of a monitored session reaches the hard line.
- **Never compact (no-compaction guard)**: `compaction.block`, on by default. DSH's own `dsh-compaction-basic` pressure threshold (`min(contextWindow × 0.8, contextWindow − reserved output − 65536)`; 380,928 for glm-5.4 at 512k / 65536) sits below this plugin's 430k soft line, so a matched session was compacted at ~381k and the relay line was never reached. The plugin takes the engine through `ctx.inject(['compaction'])` (unwrapping cordis's traceable proxy via `cordis.original` so the wrap lands on the instance, installed with `Object.defineProperty`) and wraps its two entry points — the public `compactIfNeeded` (step-boundary pressure and overflow recovery, pruning included) and `compactPressure`, which the model-switch branch of `agent/pre-step` calls directly (a route failover is such a switch) — plus `compactRegion`, the sink every real compaction ends in. **It blocks only the compaction DSH was actually about to do**: DSH asks on every step and decides "is the pressure there?" inside the original, so the wrapper reproduces the backend's own threshold (`engine.config` with `modelPolicies` overrides, `resolveModelInfo`, the header's `maxTokens`) and compares the same quantity the backend does (`tokenMeter.measure(session, header).totalTokens`), lets the original run below it with no ledger row, and only at or above it answers `null` (DSH reads it as "no compaction needed"; the step and the switch proceed) and records one row; overflow is a compaction by proof and is blocked at once; unknown capacity fails closed. Every session outside a matched workspace (or an excluded subagent) passes through untouched. The wrap is idempotent (a global-symbol record on the engine; a remount restores before re-wrapping, never stacking; the disposer restores prototype methods and own properties by their original descriptors; a frozen engine refuses the wrap, warns once and reports `engine: false`), an engine that loads after the plugin is wrapped when it appears, no engine leaves the guard idle, and a backend without `compactPressure` is wrapped on its public seam and the sink only, with a warning. Each block is one `compaction_blocked` row per session × trigger (pressure, backend threshold and route at the first block; a ledger failure warns once and never reaches DSH), counted as `compactionBlocked`. **The relay line is capped by the model's message budget**: with no overflow recovery behind the hard line, `relay_due` fires at `min(hard line, window − reserved output − reserve)` for the **target** model (this step's `modelSelection`, else the durable route; reserve 65,536, so 380,928 rather than 450k for glm-5.4 — `measure` omits this step's input and the notice itself, so without a reserve the handoff request would itself overflow), the notice says it was triggered early by the budget with a reserve, and the `relay_due` row carries `budgetTokens` / `relayLineTokens` / `meta.budgetCapped`. `relay_status` and `/state` report `compaction: { block, engine, methods }` and `budget: { budget, reserve, line, over } | null`, only when a cap is in effect. **A manual `/compact` is not blocked** (the user's own command, the escape hatch). An already-compacted session does not get its shadowed context back.
- **Decision gate**: enabled by default for sessions matching a workspace rule. It works in two stages — injecting a rule on the first step of each turn under an independent `source.kind` (`session-relay-decision`, never suppressing `relay_due`) requiring `ask_user_question` with 2–4 options whenever user sign-off is needed (with `compaction.block` on, a fifth point states the no-compaction rule — no compaction, hand off at the relay line, no summary / subagent-remembering / history-trimming workarounds; absent with the guard off), and, on `agent/turn-stopping`, reading the turn's newest `assistant/message`: only the whole normalized text exactly `已完成，无需决策` is exempt, otherwise it attempts at most one nudge (recorded as `decision_nudge` on success; deduped in-mount by bounded 5,000-entry maps and kept idempotent across remount/eviction via session-surface `relay-meta`). An earlier ask in the same turn no longer grants immunity, and the mechanism remains best-effort, not a hard gate. Both `decision.enabled` and `decision.enforce` can be toggled under Settings → Advanced.
- **Workspace rules**: an absolute path prefix or the `project.yaml` project marker. 0.3.1 ships no default rule: add one first, or no session is monitored.
  Full access is not a configuration field but a read-only host file, `$DSH_HOME/session-relay/full-access.json`
  (`{"version":1,"paths":[...]}`, mode `0600`, owned by the current user; a root-run Host still requires the same owner,
  and owner-only `0400`/`0700` are accepted too): when a path matches a `path` rule exactly, a matching non-subagent session
  gets `danger-full-access` when its next step starts, recorded as one `workspace_grant` event. This is a way to full access
  that bypasses the approval gate — **enable it for trusted paths only**; removing the path only stops later grants and never
  rolls a lifted session back. `project-id` rules cannot be authorized, and a cwd containing the file is never lifted.
- **Three lines**: soft / hard / emergency, adjustable, applied without a restart.
- **Reviewer candidates**: enable, reorder, add your own provider / model; strategies "first available (probed)" and "fixed priority".
- **Lead command chain**: inherit / lock / availability / round-robin; the candidate order is also the failover order, each route carries its own reasoning effort, and a matched non-subagent session is auto-selected at most once (no per-step retry; the round-robin cursor advances per session, not per step); a session past its first step keeps its route across a remount unless that route left the chain or is known closed, and routes known closed are skipped.
- **Two ledgers of route changes**: a failure-driven switch is `failover` (with `failover_scheduled` / `failover_resume`); the lead strategy's selection (the first step; the move of a running session whose route left the chain / is known closed / cannot be read, with `meta.trigger` and `meta.skipped`) and every `relay_route` switch or refusal are `route_switch` (`meta.source: auto` / `tool`; a refusal carries `meta.refused` and does not count), and the applied ones make up `routeSwitches`. Under every strategy but `lock`, `relay_route` accepts any chain candidate at any time, including a switch the lead makes on a workspace account rule. Nothing is recorded for a call without an owning agent, while the plugin is disabled, off the workspace or for an excluded subagent, nor for a call that re-affirms the current route.
- **Worker model**: enabled by default; `relay_due` adds a division-of-labour line suggesting `relay_worker(action=pick)` before spawning the implementation subagent. `relay_worker` is read-only and never creates a subagent.
- **Bootstrap grant**: a scheduled bootstrap whose handoff, approval record and reviewer receipt bind completely by
  sha256 is granted full access. Paths pass lexical and realpath containment and may not be a symlink; all three
  files have a size cap and the read verifies they did not change. Only the auto-grant is denied, never execution.
  The decision lives in `src/handoff-gate.js`.
- **Route failover**: bounded switching along the configured lead chain on a route failure, for verified bootstrap sessions only; with several models under one provider it locates the actual failing model and never reselects it. Once the failed turn closes, the next turn opens by itself on the new route (it waits for `whenIdle()`; a turn the user stopped is not resumed), and a session whose inbox still parks the switch notice is unstuck when it is reopened or the plugin reloads. A "verified bootstrap session" is also looked up in the first 256 events of the session log (`BOOTSTRAP_LOG_SCAN_EVENTS`, a conservative upper bound taken from the delivery path in use today — not a host guarantee; a delivery logged beyond it is not found on the log path), besides the mount's own live grant and the current surface, so a delivery that a DSH compaction shadowed — or a plugin reload / DSH restart — is still recognised; the proof is unchanged and recognising it from the log grants nothing.
- **Update check**: a read-only Settings button asks GitHub for the latest release only when pressed; it displays the result and caches it for 10 minutes, and never downloads or installs anything.
- **Statistics and ledgers**: by day / session / workspace / reviewer, an event ledger, a handoff document ledger, and a backfill of the existing session logs.
- **Agent tools**: `relay_status`, `relay_route`, `relay_stats`, `relay_reviewers`, `relay_handoff_check` (a read-only pre-flight check that shares the bootstrap gate's binding rules; it grants nothing and writes no ledger entry), plus `relay_lead` and `relay_worker` (read-only views of the lead strategy and the worker candidates).

## Usage (English)

1. Click "Session Relay" in the sidebar.
2. Under Settings → Workspace rules add a path rule or a project-marker rule of your own and save.
3. Adjust the lines; replace the example reviewer candidates with your own registered provider / model, save, then press "Probe".
   The "Lead command chain" and "Worker model" cards carry the same button and probe the list the card shows, unsaved candidates included.
4. Under "Lead command chain" choose the strategy (the default `inherit` leaves the session model alone) and the per-route effort; with "First available" or "Round-robin per session" a "Switch on quota exhaustion" checkbox appears below (checked by default; the same switch as "Fail over on route errors" under Advanced); when the default `智谱-glm-a` / `智谱-glm-b` are absent, change the worker candidates or turn the role off.
4. Press "Backfill history" on the Overview tab. A backfill also runs automatically 30 seconds after start.

## Limitations (English)

- The "Probe" on the reviewer, lead and worker cards only shows that the model is listed in the provider catalog; quota and credentials are **not** verified.
- The no-compaction guard exposes a configuration fact that compaction used to hide: with the glm-5.4 adapter's `contextWindow: 512000` / `maxTokens: 65536`, input plus the reserved output must fit in 512k (a 446,464 message budget), so the default 450k hard line and 480k emergency line sit above it; the plugin caps the relay line at the budget less a reserve (`relay_due` actually fires at 380,928; `relay_status.budget` / `/state.budget` report `{ budget, reserve, line, over }`). To keep the ledger's `thresholdTokens` equal to the line that actually fires, move them below the capped line 380,928 (soft 320k / hard 350k / emergency 370k; the earlier "380k / 400k / 430k" no longer holds) or lower that model's `maxTokens` to 32768 (capped line 413,696); the reserve does not cover a single step adding more than ~65k tokens — use a larger-window route or run `/compact` manually and hand off; a manual `/compact` remains the escape hatch.
- The no-compaction guard reuses the existing `isSubagentHeader` (`parentSession` or `origin: 'subagent'`), which also covers `side` / `rewind` sessions and historical forks that keep `parentSession`: with `excludeSubagents: true` (the default) those sessions are not blocked; turn `excludeSubagents` off to include them. With two copies of the plugin mounted on the same engine (not the normal setup), the one mounted last, unloaded first, removes the wrap and silently disarms the still-running earlier mount (the earlier one unloading first is harmless).
- A legacy 0.2.x approval carries no receipt binding and no longer auto-grants (`approval-review-unbound`): re-run the
  review with a bound approval, or let the user grant access by hand.
- Full access only honours exact paths in the host authorization file and only for `path` rules; the HTTP config does not
  accept `fullAccess`. It bypasses the approval gate, and the file must be maintained by the user. Trusted paths only.
- The lead chain is configured under Settings → Lead command chain (the default is still A / B / C); `lead.strategy` defaults to `inherit`. The soft line is display only. The failover applies to verified bootstrap sessions only, and with several models under one provider it locates the actual failing model.
- `worker.enabled` defaults to on, so after upgrading `relay_due` gains a division-of-labour line; change the candidates or turn the role off when the providers are absent.
- "Handoffs" comes from a scan of `HANDOFF_*.md` files under `docs` in the workspace; without them it is 0.
- The API has no authentication and is meant for a loopback deployment; writes are refused on a non-loopback address.
- Read responses contain working-directory paths, session ids and model names; do not paste them in public.
- The injected relay notice and decision-gate prompts are fixed Chinese templates; with turn-end nudging (`decision.enforce`) enabled, any turn that does not end with the exact completion line `已完成，无需决策` (including a turn that asked earlier but ended with plain prose) gets at most one end-of-turn nudge attempt, which is not guaranteed to appear. The completion line is matched against the whole normalized text (whitespace and trailing `。．.!！` ignored); burying it in prose does not count, and the mechanism cannot block `turn/end`. The backward event scan has a 20,000-event safety cap and treats cap hits, holes or scan errors as unknown (skip with warning — may under-nudge, never false-nudge); a failed `agent.steer` is not retried within the same turn.
- The rendered look of the UI (icon, light/dark theme, narrow screens) still awaits a check in a real browser.
