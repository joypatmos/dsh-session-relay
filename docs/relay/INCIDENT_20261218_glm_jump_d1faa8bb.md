# 事故报告：GLM A/B「突然跳转」（session-d1faa8bb…，2026-12-18）

> 工作区：`the-problem-of-pain-v2`（插件规则 `legacy-project`）。报告写于 2026-12-19，时区 Asia/Shanghai。
> 证据：会话日志 `session.v4.jsonl.zstd`（多帧 zstd 解码后的 `seq` 号）、插件台账 `~/.dsh/session-relay/events.jsonl`、
> 项目规则 `docs/ACCOUNT_DISPATCH_POLICY_2b9998bd.md`（v3.5.0）与 `tools/glm_reset_probe.py` 的当场输出。
> 用户描述：「出现了 glm a/b 突然跳转的情况，按照其项目 glm 使用规则，a 重置时间早，应该锁定 a，但是中途会跳到 b；之前也出现过这种自己跳账号的情况。」

## 1. 结论

该会话在 2026-12-18 上午共发生 **三次** 账号变动，来源各不相同，**没有一次是插件选错账号**：

| # | 时刻 | 变动 | 谁改的 | 性质 |
| --- | --- | --- | --- | --- |
| 1 | 07:57:51 | A → B | **lead 模型自己调用 `relay_route`**（按项目账号规则与探针当场输出） | 自愿切换；`availability` 策略允许；**台账无记录** |
| 2 | 09:27:36 | A → B | 插件（A 返回 429 后的自动故障转移） | 设计行为（`autoFailover`，0.7.1–0.7.3） |
| 3 | 10:55:16 | B → A | 插件（A 的限额窗口重置后订时切回） | 设计行为（0.7.3 额度等待） |

另有 09:04:53 一次 A ← B 的切回，高度符合 GUI 的手动模型选择（两条 `model/selection` 之间没有任何工具调用，lead 当时阻塞在
`wait_agent`；日志里没有显式的操作者，判定依据见 §6）。

- 用户看到的「突然跳转」是 #1：开工 2 分钟后 lead 自己把会话切到了 B。
- 用户看到的「中途跳到 b」是 #2：手动切回 A 之后约 23 分钟，A 撞 429，插件按设计转到 B。
- 插件侧的真正缺口不是「跳错」，而是 **#1 完全没有台账痕迹**：0.7.4 的台账只有 `failover`，
  `relay_stats` 里该会话 `failovers: 0`，面板无法解释这一跳。本次修复补上 `route_switch` 事件（§5）。
- 「应该锁定 A」在插件里对应的配置是 `lead.strategy = lock`（`relay_route` 拒绝切到 B，故障转移照常）。
  当前 profile 是 `availability`；**用户 2026-12-19 决定保持 `availability`**，只接受台账与工具描述层面的改动（§7）。
  因此在 `availability` 下 lead 仍可能按项目探针规则自切，区别是现在每一次都有 `route_switch` 可查。

## 2. 完整时间线

| 时刻 | 事件 | 证据 |
| --- | --- | --- |
| 07:56:03 | 新 lead 会话以 `智谱-glm-a/glm-5.4`（high）起跑；bootstrap 门禁通过 | seq 17–18 `request/header` / `request/context`；台账 `bootstrap_grant` 07:56:03 |
| 07:57:36 | lead 运行 `glm_reset_probe.py`：**A 已用 41%、重置 10:54:46；B 已用 1%、重置 08:18:55** → `MODE nonpeak_actual_reset_earliest / CHOICE B` | seq 77 调用、seq 80 结果 |
| 07:57:51 | lead 调用 `relay_route(智谱-glm-b/glm-5.4/high)` → `model/selection` 变为 B | seq 86–88、99；`record-ack --route B` seq 103，理由栏写明「probe live: CHOICE B (pct 1, reset 08:18) vs A (pct 41, reset 10:54); ACCOUNT v3.5.0 §2」 |
| 09:04:53 | 会话被切到 A（`model/selection` 两条：先无 effort，4 秒后带 `high`；期间无 `tool/call`，lead 在 `wait_agent` 中）——高度符合 GUI 手动切换 | seq 704–705（前一条 `tool/call` 是 09:02:08 的 `wait_agent`，结果到 seq 708 才返回）；紧随其后的 seq 706 `team/mode` 说明有人正在操作界面 |
| 09:27:36 | A 返回 429 `RATE_LIMIT`（1308「已达到 5 小时的使用上限」，10:54 重置）→ 插件 `failover` A → B，`failover_resume(idle)`，注入 `[DSH-RELAY-FAILOVER]` 通知，turn 2 在 B 上继续 | seq 781–789；台账 09:27:36 |
| 09:58–10:47 | lead 又运行 4 次探针（为 Kimi 派单等），**未再调用 `relay_route`** | seq 1001 / 1072 / 1121 / 1282 |
| 10:54:46 | B 返回 429（B 的上限，13:18:56 重置）；两条路由都在限额内且写明重置 → 插件订时到最早重置 A 10:54:46 + 30s | seq 1329；台账 `failover_scheduled`（`waitMs` 29,853） |
| 10:55:16 | 订时到点，切回 A 并注入「等待结束……已等待约 88 分钟」，turn 3 在 A 上运行 | seq 1331–1336；台账 `failover_resume(timer)` |
| 10:56:59 | turn 3 完成 | seq 1384 |

## 3. 为什么 lead 会选 B，而用户认为应该是 A

项目规则（`ACCOUNT_DISPATCH_POLICY` §2）只看**探针当场**的数字：可用账号（已用 < 90%）里取**实际重置最早**者。

- 07:57 时：B 重置 08:18 早于 A 重置 10:54 → 规则的答案是 **B**。lead 的选择在那一刻符合规则，
  且项目交接单 §2 明确要求「GLM 以 probe live 为唯一决策源」。
- 08:18 B 的窗口翻滚后，B 的下一次重置变成 13:18:56，晚于 A 的 10:54:46 → 同一规则的答案变成 **A**。
  用户 09:04 手动切回 A，与当时的规则一致。
- 09:27 A 撞上限：07:57 时 A 只剩 59% 的 5 小时窗口，本会话（lead + 多个 K3 / 执行方子代理的调度）在 90 分钟内把它用完。
  规则 §2-4 写的是「429：先切另一账号」——插件的故障转移与之一致。

也就是说，探针是一个**时点决策**，而规则没有规定「起跑之后是否换号」（仅高峰期写了「起跑后锁号不换」）。
lead 只在它自己决定跑探针时评估一次；插件不执行、也不该执行项目规则。

## 4. 根因（插件侧）

1. **`availability` / `round-robin` / `inherit` 下 `relay_route` 随时接受链内任意候选**，包括 lead 模型凭自己对
   工作区额度规则的判断发起的切换；0.7.4 的工具描述只要求「在交接 / 台账登记实际路由」，没有提示这类切换会移动整个会话、
   应当只在用户指令或工作区规则下调用。用户的意图「锁定 A」对应的配置是 `lock`，但 profile 里一直是 `availability`。
2. **非失败造成的路由变动没有台账事件**。台账只有 `failover`（路由失败触发），于是：
   - lead 的自愿切换（#1）无记录；
   - 重新挂载后的策略重选也无记录——`leadAttempted` 是挂载内的内存集合，配置热重载 / 插件重装 / DSH 重启后清空，
     已在运行的会话下一步会再按策略选一次，停在非首选候选上的会话被移回。**本仓库自己的会话在 2026-12-19 11:06:18
     就发生了这一幕**（`availability` 把它从 B 移回 A），此前同样只能从会话日志回看。
   这正是「之前也出现过这种自己跳账号」却无从解释的原因。
3. 12-18 当天后续四个接力会话的限额处理全由插件的自动机制完成，台账里 `failover` / `failover_scheduled` / `failover_resume` 齐全，
   路径有两种：
   - `session-e9695a8e…`（13:30:00 首个请求撞 A 的 429）、`session-b41c86de…`（18:51:12）：故障转移 A → B 续跑，
     之后 B 也撞限额、订时等 A 的重置，定时切回 A（15:56:55 / 20:58:31）；
   - `session-32fd25f8…`（13:19:22 订时，等 3.6 秒）、`session-c1ed473b…`（23:12:07 订时，等约 12 分钟）：没有 `failover` 行，
     只有一条订时与一次定时续跑，续跑目标都是 B。
   这些会话在修复前发生的任何 lead 自切同样没有台账行，只能从各自的会话日志回看。

## 5. 处置（本仓库，未发布版本 0.7.5）

| 改动 | 位置 |
| --- | --- |
| 台账新增 `route_switch`：成功的切换带 `from` / `to` / `meta.source`（`auto` 首个 step 的策略选择，含重新挂载后的重选；`tool` 为 `relay_route`）、`meta.fromModel` / `meta.fromEffort` / `meta.effort`；被拒绝的调用只带 `provider` / `model` 与 `meta.refused`（`locked` / `not-in-chain` / `effort` / `unregistered`），不计入次数 | `src/stats.js` |
| `applyLeadStrategy` 在策略真正改动会话路由后记一条；`relay_route` 的每次成功切换与每种拒绝各记一条；会话原本就在目标路由上时不记；插件禁用、未命中工作区或（`excludeSubagents` 开启时）子代理会话不记（手动选择本身照常生效）；`from` 在写行时读取，并发调用各记各自真正做出的变动（K3 R1 P1-1 / P1-2） | `index.js`（新增内部函数 `recordRouteSwitch`） |
| `relay_route` 工具描述：`lock` 之外的策略随时接受链内候选，自愿切换会移动整个会话，只在用户指令或工作区规则下调用，不要凭自己对额度的判断切换；`relay_stats` 描述列出 `route_switch` 及其用途 | `index.js` |
| 面板台账新增「路由切换」类型、筛选与详情（中英同步） | `client.js` |
| 会话行与 `totals` 新增 `routeSwitches`（只数成功的切换，与 `failover` 分开） | `src/stats.js` |
| README / README.en / DETAIL：`relay_route` 与策略的关系、重新挂载会重新选择、事件类型与统计口径 | 文档 |

验证：`npm test` 415 tests / 414 pass（唯一失败是改动前即存在的未跟踪交接材料 hygiene 项，与本改动无关）。
新增用例见 CHANGELOG `[Unreleased]`。上线后第一个真实样本：2026-12-19 11:06:18 本仓库会话的
`route_switch{source: auto, from: 智谱-glm-b, to: 智谱-glm-a}`。

**修复不回溯**：`route_switch` 仅实时产生、不回填，12-18 07:57 那一跳不会补记；要回看修复前的自愿切换，
查会话日志里的 `tool/call relay_route` 与随后的 `model/selection`。

## 6. 今后如何排查「账号自己跳了」

1. `relay_stats(action=ledger)`，看 `route_switch` 与 `failover` 两类行：
   - `failover` / `failover_resume` / `failover_scheduled`：路由失败后的自动转移与切回（设计行为）；
   - `route_switch{source: tool}`：某次 `relay_route` 调用——是 lead（或用户让它）主动切的；
   - `route_switch{source: auto}`：Lead 策略在首个 step（或重新挂载后）的选择；
   - `route_switch{meta.refused: …}`：被策略拒绝的调用尝试。
2. 会话日志里 `model/selection` 成对出现（先无 effort、数秒后带 effort）且中间没有 `tool/call`，是 **GUI 手动切换的线索，不是充分条件**：
   日志不记录操作者；本插件的每个 `agent.model.select()` 调用点都带 `reasoningEffort`、只产生单条事件，所以这种形态可以排除本插件，
   但其他宿主路径理论上也能写 `model/selection`。

## 7. 待用户决定

**用户决定（2026-12-19）：C —— 保持 `availability`，不改配置。** 下表保留为当时的选项记录。

| 选项 | 效果 | 后果 |
| --- | --- | --- |
| **A. `lead.strategy = lock`，B 保留为故障转移（推荐）** | 首个 step 钉在 A；lead 的 `relay_route(…B)` 被拒绝并记 `route_switch{refused: locked}`；A 撞 429 时仍自动转 B 并继续 | 符合「锁定 A」，且与项目规则 §2-4「429 先切另一账号」一致；开工时 A 若已满，会先失败一次再转 B；转 B 后会话停在 B 上，只有 B 也撞限额时才按最早重置订时切回（事故会话 10:55 即此路径）。设置对本机所有命中工作区生效（含本仓库） |
| B. `lock` 且把 B 停用 | 永不使用 B；A 撞 429 时订时等 A 的重置再续跑 | A 满额期间工作停摆（可能数小时） |
| C. 保持 `availability` | 行为不变：lead 仍可按项目探针规则自切 | 现在每次切换都有台账可查，但「自切」本身不会消失 |

项目侧（本仓库不代改，仅建议）：若希望 lead 开工后不换号，`the-problem-of-pain-v2` 的交接 / bootstrap 应把探针写成
「只用于开工选号；起跑后不换号，429 交给插件故障转移」，否则在 `availability` 下 lead 会继续按探针结果切换。
