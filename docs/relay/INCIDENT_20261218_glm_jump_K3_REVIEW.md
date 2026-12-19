# K3.1 Pro 复核回执：route_switch 台账（事故 `session-d1faa8bb…` 的修复）

> 复核方：`kimi-a/k3.1-pro`，reasoning effort **medium**（用户 2026-12-19 指定），只读子代理 `k3-route-switch-review`，独立上下文。
> 被审对象：`git diff`（`index.js`、`src/stats.js`、`client.js`、`README.md`、`README.en.md`、`docs/DETAIL.md`、`CHANGELOG.md`、
> `test/lead.test.mjs`、`test/stats.test.mjs`、`test/api.test.mjs`、`test/client.test.mjs`）与
> `docs/relay/INCIDENT_20261218_glm_jump_d1faa8bb.md`。
> 本文件按 lead 转达归档复核方的原话（三轮），不作改写；verdict 以各轮末尾的 yaml 块为准，以最后一轮为最终结论。

## R1（2026-12-19 11:3x）：NEEDS_FIX，P0 0 / P1 3 / P2 4

## 结论

主事故的核心判断成立：07:57:51 的 A→B 是 lead 自己调用 `relay_route`，符合当时探针与项目规则；后续故障转移、订时切回也与台账一致。
但当前实现仍有并发重复记账、禁用/子代理统计边界两处缺陷，事故报告还有一处后续会话时间线错误。
结论：**NEEDS_FIX**，P0=0、P1=3、P2=4。全程只读，未修改仓库文件。

## 发现

### P0

无。

### P1

**P1-1 并发同目标调用会重复记录一次实际路由变化**

- 位置：`index.js:1848`、`index.js:1881-1887`
- 问题：`current` 在 `await routeAvailable()` 之前取得。并发调用可以同时缓存旧路由，随后都通过"当前路由不同"的判断，造成重复 `route_switch` 和错误的 `from` / `fromModel`。
- 依据 / 复现：在 `/tmp/` 用延迟 `listModels()` 的探针并发执行两次相同的 A→B `relay_route`。最终第二次只是重申 B，却得到两条完全相同的 `route_switch{from:p1,to:p2}`，会话 `routeSwitches=2`；按顺序执行则只记一条。
- 建议：目录检查完成后、调用 `agent.model.select()` 前重新读取 `current`，记录闭包使用这份最新值；增加并发同目标及并发不同目标的回归用例。

**P1-2 插件禁用及排除子代理时仍新增实时会话统计**

- 位置：`index.js:1844-1854`；既有口径见 `README.md:475`、`README.md:489`、`README.en.md:561`
- 问题：工具记录闭包只检查 `workspace.matched && session?.id`，没有检查 `cfg.enabled` 和 `excludeSubagents && isSubagentHeader(...)`。
- 依据 / 复现：
  - `enabled:false` 时调用 `relay_route`，仍写入一条 `route_switch`。
  - 默认 `excludeSubagents:true` 下，`origin:'subagent'` 的会话被 `preStep` 跳过，但直接调用 `relay_route` 后生成了 `matched:true、routeSwitches:1` 的子代理统计行。
  - 这与"总开关关闭时不记录实时活动"及"子代理不统计"的现有文档不一致。
- 建议：明确设计后统一实现与中英文档。若保持既有排除语义，应只跳过台账记录，不必改变既有手动工具选择行为；补禁用、子代理及 `autoFailover:false` 的独立用例。

**P1-3 事故报告对后续四个会话的概括有两个反例**

- 位置：`docs/relay/INCIDENT_20261218_glm_jump_d1faa8bb.md:67-69`
- 问题：报告称四个会话"都在首个请求或开工不久撞 A 的 429，自动转到 B，再订时切回"，实际只有两个是 A→B→A。
- 依据 / 复现：
  - `session-e9695a8e…`、`session-b41c86de…` 符合所述顺序。
  - `session-32fd25f8…` 没有初始 `failover`；13:19:22 记录 `failover_scheduled`，13:19:26 订时切到 **B**，日志 seq 1001–1007 同样是等待 A 恢复后转 B。
  - `session-c1ed473b…` 也没有初始 `failover`；23:12:07 订时，23:24:01 切到 **B**，日志 seq 780、800、805 一致。
- 建议：改成四类实际路径的准确概括，不要把后两类写成"A→B 后再切回 A"；主事故 #1 的结论不受此错误影响。

### P2

**P2-1 "两条 selection 且无工具调用"不足以单独证明 GUI 操作**

- 位置：`docs/relay/INCIDENT_20261218_glm_jump_d1faa8bb.md:18`、`:96`
- 问题：证据强烈支持 GUI，但不能作为普遍、充分的判定规则；其他宿主路径或插件理论上也能写 `model/selection`。
- 依据 / 复现：seq 703 是 `wait_agent`，seq 704/705 之间确无工具调用，seq 708 才返回等待结果；本插件四个 `model.select()` 调用点都传 `reasoningEffort`，无法解释 seq 704 的无 effort 形式。因此直接插件路径基本可排除，GUI 是最可能来源，但不是日志中的显式 actor。
- 建议：正文改为"高度符合 GUI 手动切换"，§6 改成排查线索而非充分条件。seq 706 随后的 `team/mode` 变化可作为用户正在操作 GUI 的辅助线索。

**P2-2 "每次成功/拒绝都记录"的文案超出实际覆盖范围**

- 位置：`index.js:1829`、`index.js:1843`、`CHANGELOG.md:30`
- 问题：无 owning agent 的 `{ok:false}` 早退不写台账；成功但重申当前路由也不写。CHANGELOG 的"每次调用（成功或被拒）"与前一节"原本就在目标路由上不记"互相矛盾。
- 建议：统一表述为"命中工作区时，每次实际切换及四种工具内校验拒绝各记一条"，并单列无 owning agent、无操作成功等例外。

**P2-3 "台账写入失败只告警"没有覆盖真实磁盘写失败**

- 位置：`CHANGELOG.md:12`、`index.js:1451-1454`、`src/stats.js:537-549`
- 问题：`recordRouteSwitch()` 只会捕获并告警向外抛出的异常；`StatsStore.append()` 自己静默吞掉目录、轮转及 append 磁盘错误，仅保留内存状态。
- 依据 / 复现：注入 `stats.append = () => { throw ... }` 时，工具仍返回成功、选择已生效且出现告警，这部分正确；但真实 `appendFileSync` 失败不会进入该告警路径。
- 建议：澄清文档为"向外抛出的记录异常只告警"；若希望磁盘失败也告警，需要改 `StatsStore` 的错误报告机制。

**P2-4 新测试尚未覆盖若干公开行为分支**

- 位置：`test/lead.test.mjs:296-353`、`test/client.test.mjs:1132-1140`
- 问题：现有用例覆盖 lock/availability、四类拒绝、未命中工作区及统计重载，但没有覆盖 round-robin/inherit 的工具调用、子代理、插件禁用、`autoFailover:false`、记录异常、并发调用；客户端只校验字典键和筛选项，未直接渲染 `route_switch` 的成功/拒绝详情。
- 建议：至少为两个 P1 缺陷补回归测试，并补客户端两个 `eventDetail` 分支的中英文断言。

## 已核对项

- **起跑与 07:57 自切**：seq 17–18 为 07:56:03 的 `智谱-glm-a/glm-5.4/high`；seq 77/80 探针为 A 41% / 10:54:46、B 1% / 08:18:55、`CHOICE B`。seq 86 是 07:57:51 的 `relay_route(B/high)`，seq 87 随即选择 B，seq 88 返回成功，seq 99 是 A→B 通知，seq 103 的 `record-ack` 理由与探针一致。
- **07:57 台账缺口**：该会话现有 7 条台账行中，07:56 只有 `bootstrap_grant/bootstrap_seen`，07:57:51 没有任何行，也没有后续补写的 `route_switch`。
- **09:04 切回 A**：seq 704/705 分别为 09:04:53 的无 effort A 和 09:04:57 的 high A；前一条工具调用是 seq 703 的 `wait_agent`，结果在 seq 708。期间无 `relay_route` 或其他工具调用。
- **09:27 故障转移**：seq 781 选择 B，seq 783 为 A 的 `RATE_LIMIT`，seq 784/788 注入故障转移通知；台账 09:27:36 同时有 `failover A→B` 与 `failover_resume(trigger:idle)`。
- **10:54–10:56 订时切回**：seq 1329 为 B 的 429；台账 10:54:46 `failover_scheduled` 指向 A，`waitMs=29853`。10:55:16 seq 1331 选择 A、seq 1336 注入通知，台账为 `failover_resume(trigger:timer)`；seq 1384 于 10:56:59 完成 turn 3。
- **之后未再自切**：全日志唯一的 `relay_route` 是 seq 86；seq 1001/1072/1121/1282 均为后续探针调用，seq 706 之后 `relay_route` 数为 0。
- **项目规则解释成立**：§2 确实规定可用账号按实际 `nextResetTime` 升序；07:57 应选 B，而 B 后续重置变为 13:18:56 后，同一规则答案变为 A。规则仅高峰条款明确"起跑后锁号"，报告对非高峰时点决策的解释成立。
- **实现其余重点**：`applyLeadStrategy` 在异步选路之后读取 `current`，选择异常分支已 `return`，不会在失败后补记；`recordRouteSwitch` 向外抛错时不影响已做选择。`normalizeEvent` 对拒绝行同时裁掉 `from/to`，成功计数、旧索引缺省 0、有效重启不重复计数及 `totals.routeSwitches` 均符合实现。
- **客户端与回归**：类型、筛选、语气色及中英详情分支均已接线；既有 failover、配额订时与 `leadAttempted` 测试未出现新失败。
- **真实新样本**：台账确有 2026-12-19 11:06:18 的 `route_switch{source:auto, from:智谱-glm-b, to:智谱-glm-a}`，与事故报告 §5 一致。
- **`lock` 方案边界**：默认已在 A/high 时首个 step 不重复选择；A 开工即满仍会先失败一次再故障转移。故障转移和订时使用完整启用链，不受 `lock` 的工具白名单限制。需要注意配置重载会清空 `leadAttempted`，运行中会话仍可能重新执行策略选择；该风险不能仅靠台账消除。当前文档记录用户选择继续保持 `availability`，本次未改配置。

## 测试与检查

- `npm test`：**412 tests / 9 suites / 411 pass / 1 fail**。唯一失败为 `test/packaging.test.mjs` 的 hygiene，8 条发现全部位于未跟踪的 `docs/relay/HANDOFF_20261215_*` 旧材料；本次事故报告和 CHANGELOG 未产生新增发现。
- `npm run check`：syntax 15 文件通过、package 0 problems；同样因上述测试及 hygiene 失败而退出 1。
- `git diff --check`：通过。
- 额外 `/tmp/` 探针：复现并发重复记账、禁用及子代理统计；确认 `autoFailover:false` 不影响手动工具记录，注入台账异常不会回滚选择。

```yaml
verdict: NEEDS_FIX
p0: 0
p1: 3
p2: 4
reviewed: index.js, src/stats.js, client.js, README.md, README.en.md, docs/DETAIL.md, CHANGELOG.md, test/lead.test.mjs, test/stats.test.mjs, test/api.test.mjs, test/client.test.mjs, docs/relay/INCIDENT_20261218_glm_jump_d1faa8bb.md
```

## lead 的整改（R1 → R2 之间）

| 发现 | 处置 |
| --- | --- |
| P1-1 | `relay_route`：删除跨 `await routeAvailable()` 缓存的 `current`；`record` 在写行时读取 `from`；成功路径在 `await` 之后、`select()` 之前重读 `current`。新增并发同目标 / 相反目标用例 |
| P1-2 | `relay_route`：新增 `tracked`（`cfg.enabled`、命中工作区、有 session id、非被 `excludeSubagents` 排除的子代理），只跳过台账记录，选择 / 拒绝行为不变。新增禁用 / 子代理 / `excludeSubagents:false` / `autoFailover:false` / 台账抛错用例 |
| P1-3 | 事故报告 §4-3 按台账重写为两种真实路径 |
| P2-1 | 事故报告 §1 / §2 / §6：改为「高度符合 GUI」「线索而非充分条件」，补 seq 706 / 708 |
| P2-2 | 工具描述、CHANGELOG、README zh/en、DETAIL：改为「每次实际切换 / every applied switch」并列出例外 |
| P2-3 | CHANGELOG：区分「记录函数向外抛出的异常」与「`StatsStore` 自行吞掉的磁盘错误」 |
| P2-4 | 新增 lead 两个用例与 client 渲染用例；round-robin / inherit 未另测（记录路径与策略无关，理由已交复核方） |

## R2（2026-12-19 11:5x）：READY，P0 0 / P1 0 / P2 2

## 结论

R2 的 **3 条 P1 已全部关闭**，P2-1、P2-3、P2-4 也已关闭；P2-2 尚有工具描述与 README 的文案残留。
新增发现仅为 2 条 P2，无 P0/P1，故 verdict 为 **READY**。全程只读，探针仅写 `/tmp/`。

## R1 逐项关闭确认

| 项目 | 结论 | 实际验证 |
|---|---|---|
| **P1-1 并发重复记账** | **已关闭** | `index.js:1855-1861` 的默认 `from` 在写行时读取；成功路径在 `await` 后重新读取，并通过 `record({to, from})` 显式覆盖。聚焦测试中的同目标、相反目标并发用例均通过。重跑 R1 原始并发探针：两次并发 A→B 现在只落 **1 条** `p1→p2`，不再重复计数。 |
| **P1-2 禁用 / 子代理仍记** | **已关闭** | `tracked` 同时检查 `cfg.enabled`、工作区、session id 和子代理排除项，选择与拒绝共用该范围。新增用例通过；原探针复测 `enabled:false` 与 `origin:'subagent'` 均为 **0 行**，手动选择仍成功。`excludeSubagents:false`、`autoFailover:false` 的覆盖也在聚焦套件中通过。 |
| **P1-3 四个后续会话概括错误** | **已关闭** | 事故报告 `:68-74` 已拆成两种真实路径。重新查询台账确认：e9695a8e、b41c86de 是 A→B 后订时回 A；32fd25f8 只有 `failover_scheduled(waitMs=3594)` 和切到 B 的 timer 续跑；c1ed473b 为 `waitMs=713088`，同样切到 B。 |
| **P2-1 GUI 判定过强** | **已关闭** | 报告 `:18-19`、`:36` 改为"高度符合 GUI"，补入 seq 706/708；`:101-103` 明确"线索而非充分条件"、日志无显式操作者，并说明排除本插件的依据。 |
| **P2-2 文案超出覆盖范围** | **部分关闭，残留见新 P2-1** | CHANGELOG 已准确列出实际切换、工具内拒绝、无操作重申及无 owning agent 等边界；但工具描述和 README 仍有绝对化表述。 |
| **P2-3 写入失败告警口径** | **已关闭** | CHANGELOG 已区分记录函数向外抛出的异常与 `StatsStore` 自行吞掉的磁盘错误，与实现一致。原异常探针仍确认选择不回滚、告警一次。 |
| **P2-4 测试覆盖不足** | **已关闭** | 新增并发、guard、异常和客户端中英渲染/语气色/筛选测试。聚焦运行 `node --test test/lead.test.mjs test/client.test.mjs`：**90/90 通过**。接受不另测 round-robin/inherit 的理由：记录路径与策略无关，策略差异仅在已由 lock/availability 覆盖的候选白名单。 |

## 新发现

### P0

无。

### P1

无。

### P2

**P2-1 "每次拒绝都记录"的绝对化文案仍未完全消除**

- 位置：`index.js:1829`、`README.md:174`、`README.md:410`、`README.en.md:195-199`、`README.en.md:482`、`docs/DETAIL.md:18,73`
- 问题：这些位置仍写 `every refusal` / "每次被拒绝的调用都记"，但 `index.js:1844` 的无 owning agent 拒绝直接返回，不写台账；CHANGELOG 已正确说明该例外，形成文档间不一致。
- 依据：`if (!agent) return { ok:false, ... }` 位于 `tracked` 和 `record` 建立之前。
- 建议：统一限定为"在可跟踪的 owning session 中，每次实际切换及工具内校验拒绝各记一条"，或在上述位置同样列出无 owning agent 例外。

**P2-2 事故报告仍使用 R1 的测试数量**

- 位置：`docs/relay/INCIDENT_20261218_glm_jump_d1faa8bb.md:87`
- 问题：仍写 `npm test 412 tests / 411 pass`，与当前实现及 CHANGELOG 的 415/414 不一致。
- 依据：本轮实测为 415 tests、414 pass、1 个既有 hygiene 失败。
- 建议：更新为 **415 tests / 414 pass / 1 个已知 hygiene 失败**。

## 测试与检查

- `npm test`：**415 tests / 9 suites / 414 pass / 1 fail**；唯一失败仍是 `test/packaging.test.mjs` hygiene。
- `npm run check`：syntax、package 通过；hygiene 139 文件、8 条发现，仍全部位于未跟踪的 `docs/relay/HANDOFF_20261215_*`。
- 聚焦套件：**90 tests / 90 pass**。
- `git diff --check`：通过。
- R1 原始探针复测：同目标并发 1 行；禁用和排除子代理均 0 行；记录异常不影响选择且告警一次。

```yaml
verdict: READY
p0: 0
p1: 0
p2: 2
reviewed: index.js, src/stats.js, client.js, README.md, README.en.md, docs/DETAIL.md, CHANGELOG.md, test/lead.test.mjs, test/stats.test.mjs, test/api.test.mjs, test/client.test.mjs, docs/relay/INCIDENT_20261218_glm_jump_d1faa8bb.md
```

## lead 的整改（R2 → R3 之间）

| 发现 | 处置 |
| --- | --- |
| R2 P2-1 | `relay_route` 工具描述、README zh/en 的 Lead 小节 / 工具表行 / 事件类型表行、DETAIL zh/en：统一补上「无 owning agent 的调用不记」，并把禁用 / 未命中 / 被排除子代理 / 重申当前路由的例外列全 |
| R2 P2-2 | 事故报告 §5 的测试计数更新为 415 / 414 |

## R3（2026-12-19 11:4x）：READY，P0 0 / P1 0 / P2 1

## 复核结论

- **R2 P2-1：未完全关闭**。README 与 DETAIL 已补齐例外，但 `relay_route` 工具描述仍遗漏"无 owning agent 不记"。
- **R2 P2-2：已关闭**。事故报告计数已与当前测试一致。
- 无新增代码问题；仅剩 1 条 P2 文案残留，因此 verdict 为 **READY**。

## 实际核对

### P2-1 文案例外

已确认修复的位置：

- `README.md:174-175`、`:410`：均列出无 owning agent、重申当前路由、插件禁用、未命中工作区及被排除子代理不记。
- `README.md:651`：`route_switch` 事件行已补无 owning agent 例外。
- `README.en.md:198-200`、`:483`、`:726`：三处英文口径同步。
- `docs/DETAIL.md:18`、`:73`：中英文均已补无 owning agent 及其他例外。

**残留**：

- `index.js:1829-1830` 仍写 `Every applied switch and every refusal is written...`，括号例外只有重申当前路由、插件禁用、未命中工作区及被排除子代理。
- `index.js:1845` 的无 owning agent 路径直接返回 `{ok:false}`，不会进入记录逻辑，因此工具描述仍与实现不完全一致。
- 建议在该括号中加入 `a call without an owning agent`。

### P2-2 测试计数

- `docs/relay/INCIDENT_20261218_glm_jump_d1faa8bb.md:87` 已改为 **415 tests / 414 pass**。
- 本轮实际运行 `npm test`：**415 tests / 9 suites / 414 pass / 1 fail**，与报告一致；唯一失败仍是既有 hygiene，8 条发现全在未跟踪的 `HANDOFF_20261215_*`。
- `git diff --check`：通过。

## 新发现

### P0

无。

### P1

无。

### P2

仅上述 **P2-1 的工具描述残留**，无其他新发现。

```yaml
verdict: READY
p0: 0
p1: 0
p2: 1
reviewed: index.js, src/stats.js, client.js, README.md, README.en.md, docs/DETAIL.md, CHANGELOG.md, test/lead.test.mjs, test/stats.test.mjs, test/api.test.mjs, test/client.test.mjs, docs/relay/INCIDENT_20261218_glm_jump_d1faa8bb.md
```

## lead 的整改（R3 之后，未再送审）

工作区政策「最多 3 轮复核」已到上限；R3 唯一残留是工具描述里的一个短语，lead 按复核方的建议原样补上：

```text
- … as route_switch (a call that re-affirms the route the session is already on,
- or that finds the plugin disabled, the session off its workspaces or an excluded subagent, writes nothing);
+ … as route_switch (a call without an owning agent, one that re-affirms
+ the route the session is already on, or one that finds the plugin disabled, the session off its workspaces or an excluded subagent, writes nothing);
```

改后 `npm test` 415 / 414 pass / 1 fail（既有 hygiene），`npm run check` hygiene 仍为 139 文件 8 条旧发现，`git diff --check` 干净。
该改动只涉及给模型看的工具描述文本，不改变任何代码路径。
