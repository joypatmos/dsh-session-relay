# 事故报告：压缩之后 bootstrap 会话不再自动切换 lead 账号（session-c1ed473b…，2026-12-19）

> 工作区：`the-problem-of-pain-v2`（插件规则 `legacy-project`）。报告写于 2026-12-19，时区 Asia/Shanghai。
> 证据：会话日志 `session.v4.jsonl.zstd`（多帧 zstd 解码后的 `seq` 号，共 2347 行）、插件台账 `~/.dsh/session-relay/events.jsonl`、
> 本仓库 `index.js` / `src/protocol.js`、安装版 DSH 0.3.0-rc.2 的 `@deepseek-ai/dsh-session`（README 与 `src/session.ts` / `src/surface.ts`）。
> 用户描述：「session-c1ed473b…（完整 id 见台账）又不自动切换 lead 账号了」。

## 1. 结论

该会话是经插件门禁自动提权的 bootstrap 接力会话（12-18 21:31:00 `bootstrap_grant`），12-18 23:12 的 429 曾正常进入额度订时并在 23:24 续跑；
但 **12-19 08:20:05 DSH 压缩（checkpoint）之后**，09:13:47 与 11:50:03 两次 `智谱-glm-a` 的 429 `RATE_LIMIT` 都没有触发故障转移，也没有订时，
台账里没有任何 `failover` / `failover_scheduled` 行，用户两次手工切到 B（11:49:27、12:31:56）。

- **根因（插件侧，本仓库）**：`isBootstrapSession()` 只认两处证据——挂载内存里的 `verifiedBootstrapSessions`（重新加载插件 / DSH 重启即清空）
  与**模型当前可见的 surface**（`agent.session.surface.nodes`）。DSH 的 surface 会刻意遮蔽被压缩替换的范围，投递（seq 12）被
  `shadowedRange 12–868` 遮蔽后，surface 上再无 `[DSH-RELAY-BOOTSTRAP]` 投递 → `isBootstrapSession()` 为 false → `agent/request-error`
  在入口处 `next()`，故障转移与 0.7.3 的额度订时一次都不触发（11:50 那次有直接证据，09:13 那次是同一机制的强推断，见 §3）。
  投递本身仍在会话日志里（append-only），只是插件没去那里找。
- **触发条件**：会话被压缩过 **且** 在 turn 1 / step 1 授权之后发生过一次重新挂载（插件重载、DSH 重启）。长时间接力会话两者都会遇到，
  所以这不是偶发：任何压缩过的 bootstrap 会话，在下一次重载后都永久失去自动切换。
- 修复（本仓库 `[Unreleased]`，0.7.5）：`isBootstrapSession()` 在 surface 没找到时，再从**会话日志开头**（`BOOTSTRAP_LOG_SCAN_EVENTS = 256` 个事件，
  当前投递链路下投递就在 turn 1 / step 1 的入批里）找 schedule 投递，走**完全相同**的 `isBootstrapPrompt` + `verifyBootstrap` 校验——证据门槛不变，
  只是多了一个读取位置。`relay_status.bootstrapSession` 同样恢复正确。
- 另有一个**放大损害**的既有行为（§5，本次不改、待用户决定）：重新挂载后 `applyLeadStrategy` 对已在运行的会话重选，11:49:46 把用户刚手工
  切到的 B 又搬回 A（`route_switch{source: auto}`），17 秒后 A 429。

## 2. 完整时间线

| 时刻 | 事件 | 证据 |
| --- | --- | --- |
| 12-18 21:31:00 | 会话以 `智谱-glm-a/glm-5.4` 起跑；turn 1 / step 1 门禁通过 → `verifiedBootstrapSessions.add` | seq 12 投递、seq 17 `request/header`；台账 `bootstrap_grant` 21:31:00 |
| 12-18 23:12:07 | A 429（1308「已达到 5 小时的使用上限」，重置 12-19 01:59:39）；B 当时也在限额窗口内（23:23:31 恢复）→ 插件订时到最早重置 + 30s | seq 778 / 780；台账 `failover_scheduled`（`waitMs` 713,088，`exhausted` 列出 A、B） |
| 12-18 23:24:01 | 订时到点：切 B、注入「等待结束」，turn 12 在 B 上续跑 | seq 800–810；台账 `failover_resume{trigger: timer}` |
| 12-19 08:06:17 | turn 14 step 3 → 4 之间 `model/selection` → A（单条、带 `high`、无 `tool/call`、此前 B 无任何失败）：形态是 Lead 策略的**重选**（`leadAttempted` 被清空：配置 resync 或重新挂载）。当时运行的代码还没有 `route_switch` 行（0.7.5 prep 于 11:46 提交），台账无记录 | seq 1174–1185；lead 随后的 `record-ack` 把它记成「guard failover B→A」——是误判，没有发生失败 |
| **12-19 08:20:05** | **DSH 压缩**：`compaction/summary` 的 `shadowedRange {start: 12, end: 868}`（286 个 seq，174,582 tokens）——**seq 12 的投递被遮蔽，不再在 surface 上** | seq 1432–1435 |
| 12-19 09:13:47 | turn 23 step 4：A 429（重置 12:05:09）→ turn 以错误结束。**没有故障转移、没有订时、台账无行** | seq 2206–2208；台账该会话 09:01:01 → 11:49:46 之间只有 `decision_nudge`，没有 `failover` / `failover_scheduled` |
| 12-19 11:06–11:46 | 本仓库装入 0.7.5 prep 代码并重新挂载（`verifiedBootstrapSessions` / `leadAttempted` 随之清空） | 本仓库会话 9e705166 的 `route_switch{auto}` 11:06:18；commit 5269023 11:46:55 |
| 12-19 11:49:27 | 用户在 GUI 手工切到 B（两条 `model/selection`，先无 effort 后带 `high`，中间无工具调用；紧随 `team/mode`） | seq 2210–2212 |
| 12-19 11:49:46 | 用户输入「j继续」→ turn 24。step 1 的 pre-step 上 `applyLeadStrategy` 把会话 **B → A**（`availability` 取首个候选），记 `route_switch{source: auto}`；step 1 的请求头仍是 B（在选择生效前已构建），step 2 起用 A | seq 2214–2235；台账 `route_switch` 11:49:46 |
| 12-19 11:50:03 | turn 24 step 2：A 429（重置 12:05:09）→ **再次没有故障转移**。lead 的 `record-ack` 又把它记成「guard failover A→B」——实际 B 是用户 36 秒前手工选的 | seq 2236–2238 |
| 12-19 12:31:56 | 用户再次手工切到 B；12:32:17 turn 25 在 B 上运行，12:34:20 完成（`leadAttempted` 已含该会话，不再重选） | seq 2240–2245、2345 |

## 3. 为什么 23:12 能切、09:13 与 11:50 不能

`agent/request-error` 监听器（`index.js` 1154–1241）在真正处理失败之前有一道闸：

```js
if (!isBootstrapSession({ ctx, agent, workspace, cfg }) || !isRouteFailure(failure)) return next()
```

`isBootstrapSession()`（1258–1268）只看两处：

1. `verifiedBootstrapSessions` —— 挂载内存里的 `Set`，只在 turn 1 / step 1 自动提权成功时加入（959 行）。**重新挂载 / DSH 重启即清空。**
2. `surfaceMessages(agent)` —— `readSurface()`（`src/protocol.js` 259–279）遍历 `agent.session.surface.nodes` 并 `eventAt(seq)`，
   即**模型当前可见的 surface**。DSH 的 surface 刻意遮蔽被替换的范围（安装版 `dsh-session` README：「a replacement removes the nodes it
   shadows from the surface」「The model-visible surface deliberately shadows replaced ranges」）。

- 23:12：同一挂载内，集合里有该会话，surface 上也有投递 → 通过 → 订时。
- 09:13（**强推断**）：08:20:05 的压缩已把 seq 12 遮蔽，surface 上没有投递；若集合也为空，则不通过 → `next()`。集合是否为空只能推断：
  21:31 的授权所在挂载若已被替换（重新挂载 / DSH 重启），集合必然为空；08:06:17 的重选形态说明 `leadAttempted` 在此前被清空（配置 resync
  或重新挂载——前者不清集合）。单凭日志无法把「重新挂载」与「只是 resync」严格区分开，也无法排除 handler 内异常委托（`index.js` 1242–1244）
  或 provider 不在链（1183）这类同样不落行的早退；但后者与 23:12 同链同 provider 成功订时矛盾，前者无任何告警可查、且 11:50 的直接证据
  （下一行）已证明该机制真实存在。
- 11:50：**证据确凿的同一机制**——11:49:46 的 `route_switch{auto}` 行只可能由 0.7.5 prep 代码写出，说明运行中的挂载晚于 21:31 的授权挂载
  （集合必然为空）；surface 自 08:20:05 起就没有投递 → 不通过 → `next()`。

其余入口条件的核对：`enabled` / `autoFailover` 为 true（`relay_status` 实测）；非子代理（`delegationDepth: 0`）；cwd 命中工作区；
`isRouteFailure` 对同形的 429 在 23:12 已证明为真。在这些前提下，11:50 那次能解释「无行」的入口早退只剩 `isBootstrapSession`。

## 4. 修复（本仓库，未发布版本 0.7.5）

| 改动 | 位置 |
| --- | --- |
| 新增 `BOOTSTRAP_LOG_SCAN_EVENTS = 256` 与 `logUserMessages(agent, limit)`：按 `session.readEvents(0, n)` → `snapshotEvents(0, n)` → `eventAt(seq)` 的顺序读会话日志**开头** n 个事件里的 `user/message` 载荷，不管它们是否仍在 surface 上；任何一步失败退到下一步 | `src/protocol.js` |
| `isBootstrapSession()` 改为 async：先按原逻辑查集合与 surface，surface 没找到时再 `bootstrapMessageOf(await logUserMessages(...))`，用**完全相同**的 `isBootstrapPrompt` + `verifyBootstrap` 校验；`agent/request-error` 与 `relay_status` 两个调用点改为 `await` | `index.js` |
| surface 读取函数（`readSurface` / `alreadyInjected` / `hasDecisionMessage` / `pendingFailover`）**不动**：它们要回答的正是「模型现在看得到什么」 | `src/protocol.js` |
| 假 session 补 `readEvents` / `snapshotEvents`；新增用例：投递只在日志不在 surface → 仍切 B；活授权 → 压缩 → 重新挂载 → 429 仍切 B；forged / 非 schedule 来源在日志里不切；无方括号变体在日志里照常；扫描有界（seq 300 不看）；`relay_status.bootstrapSession` 压缩后仍为 true | `test/helpers.mjs`、`test/failover.test.mjs`、`test/bootstrap.test.mjs` |

为什么读日志而不是把集合落盘：日志是投递的原始载体（append-only），一次读取就覆盖压缩、重新挂载、DSH 重启三种情形，不需要新的持久化状态，
也不受台账保留期裁剪影响；而证据要求（schedule 来源 + marker + handoff sha 与审批记录 / 复核回执核对）一字未改——「放宽的只是读取位置，不是证据」。
为什么有界：当前投递链路下，投递是 turn 1 / step 1 的入批，前面只有少量前导（线上样本在 seq 12，前 12 个事件）；256 是据此取的保守上界，
**不是宿主协议保证**——投递若落在上界之外，日志路径不识别（活授权与 surface 路径照常），这样又不必读整份日志。

## 5. 相关的第二个问题：重新挂载后的重选覆盖用户手工选择（用户 2026-12-19 已决定修改）

**用户决定（2026-12-19，13:4x）：保留当前路由，除非已不在链内或已知关闭。** 实现见 CHANGELOG `[Unreleased]` 的「变更」：
走过首个 step 的会话在重新挂载 / 配置热重载后保留当前路由，只有当该路由已不在链内（被删 / 禁用）或在本挂载内已知额度关闭时才按策略移动
（`route_switch{source: auto}`，`meta.trigger: route-off-chain | route-closed | route-unknown`，`meta.skipped` 列出跳过的关闭路由）；
首个 step 的选择照旧但跳过已知关闭的路由。下表保留为当时的选项记录。

11:49:46 的 `route_switch{source: auto}`：重新挂载后 `leadAttempted` 为空，`applyLeadStrategy` 在该会话下一步把它从用户 **36 秒前手工选的 B** 搬回链首 A，
而 A 当时仍在限额窗口内（12:05:09 才重置），17 秒后 429。这是 `INCIDENT_20261218_glm_jump_d1faa8bb.md` §4.2 已记录的「重新挂载会重新选择」，
只是这次代价更直观：重选**覆盖了用户的手工选择**，且**不考虑已知关闭的额度窗口**（09:13 的 A 关闭记录在被替换的挂载里，新挂载一无所知）。

| 选项 | 效果 | 后果 |
| --- | --- | --- |
| A. 重选时跳过已知关闭的路由（`exhaustionOf(route) !== null` 则不选） | 新挂载内若已有某路由的额度失败记录，重选不会再把会话搬上去 | 只对新挂载内观察到的关闭有效（09:13 → 11:49 这种跨挂载的关闭仍不知道）；不解决「覆盖用户手工选择」 |
| B. 运行中的会话保留当前路由，除非该路由已不在链内或已知关闭（**已采纳**） | 用户的手工选择与故障转移结果在重挂载后保持；配置删掉路由仍能对运行中会话生效；turn 1 的首选跳过已知关闭的路由 | `round-robin` 对运行中会话不再重选；「重新挂载会重新选择」的说明与 `route_switch{auto}` 重选样本相应变化；`lock` 下故障转移到 B 的会话重挂载后留在 B |
| C. 保持现状 | 行为不变 | 每次重载后，停在非链首路由上的会话都会被搬回链首，无论用户是否刚手工选过 |

## 6. 今后如何排查「429 后没自动切」

1. `relay_stats(action=ledger)`：该会话若**既无** `failover` **也无** `failover_scheduled`，说明没有完成切换或订时。优先排查入口条件
   （下一行的 `bootstrapSession`、`isRouteFailure`），同时核对失败的 provider 在链内、以及 DSH 日志里有无
   `session-relay: failover failed` 告警——handler 内异常同样委托且不落行。
2. `relay_status` 看 `bootstrapSession`：修复后压缩 / 重挂载过的 bootstrap 会话也应为 `true`；为 `false` 的会话不会自动切换。
3. 会话日志 grep `compaction/summary` 的 `shadowedRange`：若覆盖了投递所在 seq（首条 `source.kind: schedule` 的 `user/message`），
   修复前的插件就会把它当成非 bootstrap 会话。

## 7. 上线记录与注意

- 修复对已卡住的会话生效需要重新加载插件 / 重启 DSH，且该会话要在**下一次路由失败时**才会被认出；插件不会主动对闲置会话重放。
- **2026-12-19 13:35 用户同意后已重载**（`include:session-relay` 禁用 → 启用，均 applied；`relay_status` 的 `backfill.lastRunAt` 随之重置，证明是新挂载）。
  重载立刻触发了 §5 的重选：13:35:47 `route_switch{source: auto}` 把 c1ed473b 从用户 12:31 手选的 B 搬回 A（台账可查）——这是旧语义的最后一个样本；
  §5 的改动上线后，同类重载不再搬动运行中的会话。
