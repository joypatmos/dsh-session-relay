# K3.1 Pro 复核回执：压缩后 bootstrap 识别修复（事故 `session-c1ed473b…`）

> 复核方：`kimi-a/k3.1-pro`，reasoning effort **medium**（用户 2026-12-19 指定），只读子代理 `k3-review-compaction-fix`，独立上下文（`relay_reviewers(action=pick)` 选定）。
> 被审对象：工作树中基于 HEAD `5269023` 的未提交改动（`index.js`、`src/protocol.js`、`test/failover.test.mjs`、`test/bootstrap.test.mjs`、`test/helpers.mjs`、
> `CHANGELOG.md`、`README.md`、`README.en.md`、`docs/DETAIL.md`）与 `docs/relay/INCIDENT_20261219_compaction_failover_c1ed473b.md`，两轮各绑定 10 个文件的 sha256。
> 本文件按 lead 转达归档复核方的原话（两轮），措辞不作改写；**仅把回执里指向本仓库与 app.asar 的绝对路径链接改写为仓库相对路径 / `<app.asar>/dsh/node_modules/` 占位**
> （仓库 hygiene 规则禁止提交宿主路径）。verdict 以各轮末尾的 yaml 块为准，以最后一轮为最终结论。
> 终审：**R2 READY，P0 0 / P1 0 / P2 0**。

## R1（2026-12-19 13:0x）：NEEDS_FIX，P0 0 / P1 2 / P2 4

**结论：NEEDS_FIX；P0=0、P1=2、P2=4。** 核心修复方向与线上根因吻合，真实事故日志回放可通过现有门禁恢复识别；没有发现提权或证据门槛放宽。需要修的两项 P1 是：假 session 的非零 seq 仿真不符合 DSH，以及事故报告把 09:13 的推断写成了排除法证明。

### 逐项结论

#### 1. 正确性

- 主路径正确：[`src/protocol.js:318-349`](../../src/protocol.js#L318-L349) 计算 `end=min(seq,limit)`，优先 `await readEvents(0,end)`，非数组/抛错退到 `snapshotEvents`，再退到逐 seq `eventAt`；过滤后产生新数组再排序，因此宿主 frozen array 不会被原地 sort。安装版接口明确是半开区间、frozen array、seq 为日志长度：[`session.ts:80-99`](<app.asar>/dsh/node_modules/@deepseek-ai/dsh-session/src/session.ts#L80-L99)、[`session.ts:116-117`](<app.asar>/dsh/node_modules/@deepseek-ai/dsh-session/src/session.ts#L116-L117)。默认 limit 确为 256，eventAt 空洞会跳过。
- 三段识别顺序正确：[`index.js:1281-1297`](../../index.js#L1281-L1297) 为挂载内集合 → 当前 surface → 日志前缀；[`index.js:1809`](../../index.js#L1809) 的 `||` 会在活授权为 true 时短路，未命中工作区也不会读日志。
- [`index.js:1165-1169`](../../index.js#L1165-L1169) 先判 `isRouteFailure` 与原布尔结果等价；差别只是非路由失败不再做 surface/日志/handoff 文件读取，属于预期副作用缩减。
- 数值异常与 fork 有加固空间，见 P2-1、P2-3。

#### 2. 安全 / 证据门槛

**通过，未发现 P0。**

- 日志路径仍由 [`protocol.js:385-392`](../../src/protocol.js#L385-L392) 强制 `message.source.kind === 'schedule'`，再走 marker 解码；[`index.js:1294-1297`](../../index.js#L1294-L1297) 仍要求 `verifyBootstrap(...) !== null`。普通 `source.kind:'user'` 的粘贴文本不会通过。
- 我直接解码了真实事故日志：seq 12 是 schedule 投递；seq 1433 的 `shadowedRange={start:12,end:868}`、`shadowedSeqs.length=286`、`shadowedTokenCount=174582`；seq 1434 确为 `source.kind:'compact-checkpoint'`。另用同形状 synthetic checkpoint 跑 `bootstrapMessageOf`，结果为 `undefined`，不会被复述的 handoff 路径/sha 伪装成投递。
- 日志识别只返回布尔值；提权仍只在 turn 1 / step 1 的 [`index.js:949-973`](../../index.js#L949-L973)。[`test/bootstrap.test.mjs:488-501`](../../test/bootstrap.test.mjs#L488-L501) 也断言 preset 不变、fullAccess=0、无 bootstrap_grant。

#### 3. 256 有界扫描

- 对本次事故足够且合理：真实日志 seq 0–11 为前导，seq 12 即投递；runtime-context、decision、skill-catalog、time-context 在 seq 13–16，位于投递之后，不会把它推出扫描窗。
- 越界时行为是 fail-closed：日志路径不识别；活授权或 surface 路径仍可识别。[`test/failover.test.mjs:1200-1211`](../../test/failover.test.mjs#L1200-L1211) 明确覆盖 seq 300 的两种情况，CHANGELOG 也写明"开头 256 个事件"。
- 但"永远/固定前导/绰绰有余"不是宿主保证，见 P2-2。

#### 4. 测试充分性

- 新增 7 条用例确实覆盖"活授权 → surface 遮蔽 → 同 ctx/home 重新挂载 → 429 → B"，并覆盖 forged、manual、无方括号、自定义 marker、扫描边界、relay_status 和三条读取回退。
- **P1-1：假 session 对非零 surface seq 的仿真不符合 DSH。** [`test/helpers.mjs:509-519`](../../test/helpers.mjs#L509-L519) 用数组 index 作为 eventMap key 和 surface node，并用 `surface.length` 初始化 nextSeq；新读接口又按这些 key 做范围过滤（[`test/helpers.mjs:524-543`](../../test/helpers.mjs#L524-L543)）。因此一个 envelope `seq:12` 的 surface 事件会出现在 `eventAt(0)`、`eventAt(12)===undefined`、`session.seq===1`。新线上复现甚至以 `seq:1` 放入 surface 后断言 `eventAt(0)`（[`test/failover.test.mjs:1158-1166`](../../test/failover.test.mjs#L1158-L1166)），把偏差固定进测试。
- 变异声明真实：我在 `/tmp/dsh-session-relay-k3-mutation.FRltu2` 仅删除日志扫描，94 条目标测试中恰好 5 条失败，测试名与 CHANGELOG 一致；扫描有界和 logUserMessages 单元仍通过。

#### 5. 文档准确性

- [`README.md:369-372`](../../README.md#L369-L372)、[`README.en.md:431-436`](../../README.en.md#L431-L436)、[`docs/DETAIL.md:23`](../DETAIL.md#L23) 与实现基本一致：256、回退链、证据不变、不授权均有对应代码。当前安装版确有推荐 `readEvents`；0.2.2-rc.5 是否已有它仍无法离线确认，但最终回退到既有 surface 已依赖的 `eventAt`，所以无需提高 engines。
- **P1-2：事故报告 §3/§6 过度断言。** [`INCIDENT:58-64`](INCIDENT_20261219_compaction_failover_c1ed473b.md#L58-L64) 称 09:13 "只剩 isBootstrapSession 这一道闸"，[`INCIDENT:93`](INCIDENT_20261219_compaction_failover_c1ed473b.md#L93) 又称无 failover/failover_scheduled 行就说明入口 next。实际上 provider 不在链会在 [`index.js:1183-1184`](../../index.js#L1183-L1184) 返回，异常会在 [`index.js:1242-1244`](../../index.js#L1242-L1244) 委托，订时本身也有条件。原始证据强烈支持报告结论，11:50 的新挂载证据尤其强，但 09:13 的"重选形态 + 无台账"不是严格重挂载证明。

#### 6. 回归

- `npm test`：422 tests / 9 suites / 421 pass / 1 fail；唯一失败是 packaging hygiene 的 8 个既有 host-path 发现。
- `npm run check`：syntax 15 files PASS、package 0 problems PASS；tests/hygiene 因同一基线 FAIL。
- `git status --short` 证实 8 条发现全在未跟踪旧交接材料；被审 9 个修改文件加 1 份新事故报告。
- `git diff --check`：exit 0，无输出。
- 完整 diff 中 [`protocol.js:259-283`](../../src/protocol.js#L259-L283)、[`protocol.js:363-382`](../../src/protocol.js#L363-L382)、[`protocol.js:458-469`](../../src/protocol.js#L458-L469) 的 surface/inbox 读取逻辑未改。

#### 7. 性能、并发、异常

- 256 事件是内存切片，不触发整份磁盘日志解码；普通非 bootstrap 会话的 `relay_status` 每次会读前缀，但成本有界，且找到 marker 后才做 handoff 文件校验。当前实现可接受，不建议缓存正结果，以免改变文件撤销后重新校验的语义。
- **P2-4 并发：** 我用同一 log-only bootstrap 会话并发触发 3 个 request-error，实测 3 次 select、3 条 failover，超过 `maxFailovers=2`。该竞态并非本次独有（原有 `routeAvailable` await 已能形成），但新增 await 扩大窗口；宜后续明确宿主串行保证或加 per-session in-flight/串行化保护。

### 分级问题与可执行修复建议

#### P0

无。

#### P1

1. **修正假 session 的 seq 模型。** surface 与 extra events 一样优先采用合法 `event.seq`，surfaceNodes 也保存该 seq，nextSeq 取最大 seq+1；把线上复现断言改为真实 seq，并新增"seq 12 的 surface 事件由 eventAt(12)/readEvents 半开区间读到"的回归。依据：[`test/helpers.mjs:509-543`](../../test/helpers.mjs#L509-L543)。
2. **收紧事故报告措辞。** 将 09:13 改为"在入口配置、provider 在链且无异常等前提下，最符合证据的解释/强推断"；把 11:50 的直接证据分开；§6 改为"无行表示未完成切换/订时，优先排查入口条件，同时检查 provider 链和告警"，不要宣称必然入口早退。依据：[`INCIDENT:58-64`](INCIDENT_20261219_compaction_failover_c1ed473b.md#L58-L64)、[`INCIDENT:91-96`](INCIDENT_20261219_compaction_failover_c1ed473b.md#L91-L96)。

#### P2

1. **数值边界加固。** [`protocol.js:318-336`](../../src/protocol.js#L318-L336) 只检查 `typeof seq==='number'`；NaN、负数、0 会先向宿主发非法/空范围请求。真实宿主会抛错并最终返回 []，但我的探针确认调用确实发生；若显式 `limit=Infinity` 且仅有 eventAt，还可能形成无界循环。建议用 `Number.isSafeInteger` 验证 seq/limit、拒绝负值，`end<=0` 直接返回，并补 NaN/±Infinity/负数/0/非数组返回测试。
2. **去掉 256 的绝对保证措辞。** [`protocol.js:286-292`](../../src/protocol.js#L286-L292)、[`CHANGELOG.md:20`](../../CHANGELOG.md#L20)、[`INCIDENT:77`](INCIDENT_20261219_compaction_failover_c1ed473b.md#L77) 宜改为"当前投递链路/线上样本前导很少，256 是保守上界，不是宿主协议保证"；明确越界时只靠日志不会识别。
3. **定义并测试 fork 继承策略。** 当前从 seq 0 扫描，DSH fork 日志含继承前缀（[`session.ts:43-44`](<app.asar>/dsh/node_modules/@deepseek-ai/dsh-session/src/session.ts#L43-L44)），因此子会话可能借父会话投递恢复 status/failover；继承前缀超过 256 时又看不到子会话自己的投递。它不会自动提权，且 surface 路径本就有继承语义，所以列 P2。建议明确 side/rewind/subagent 的预期并加测试；若只允许自有投递，surface/log 两路要一致过滤。
4. **处理或声明同会话并发 request-error。** 增加 per-session in-flight guard，或串行化后重新读取 attempts/current route，并加"3 路并发不超过 maxFailovers"的回归。依据：[`index.js:1168-1229`](../../index.js#L1168-L1229)。

### 复核方独立验证过的事实

- `shasum -a 256 ...`：10 个文件全部与委派清单匹配；完成后复跑仍完全一致，工作树未被复核方修改。
- 只读 `git diff` / `git diff --check` / `git status --short`：审阅了完整差异，whitespace 检查通过，确认 hygiene 文件均未跟踪。
- `npm test`：422 / 9 / 421 / 1，失败详情与 lead 所述一致。
- `npm run check`：syntax、package 通过；同一 hygiene 基线导致总命令 exit 1。
- `/tmp` 副本变异后 `node --test test/failover.test.mjs test/bootstrap.test.mjs`：94 tests、89 pass、5 fail，精确复现声明。
- 真实事故日志只读解码并回放新函数：前 256 事件内 5 条 user/message，找到 seq 12 投递，现有 `verifyBootstrap` 返回 grant；seq 1434 来源为 compact-checkpoint。
- `node --input-type=module` 探针：synthetic compact-checkpoint 被拒绝；非零 surface seq 的假 session 偏差复现；NaN/负数的无效范围调用复现；3 路并发得到 3 次切换/3 条台账（cap=2）。

```yaml
verdict: NEEDS_FIX
p0: 0
p1: 2
p2: 4
reviewed:
  - "index.js:448772b8"
  - "src/protocol.js:b699d78c"
  - "test/failover.test.mjs:eea43b5f"
  - "test/bootstrap.test.mjs:67a99257"
  - "test/helpers.mjs:ed733313"
  - "CHANGELOG.md:23c1c879"
  - "README.md:9cc471ea"
  - "README.en.md:8499f476"
  - "docs/DETAIL.md:5976626a"
  - "docs/relay/INCIDENT_20261219_compaction_failover_c1ed473b.md:84846ea2"
```

## R1 处置（lead）

| 项 | 处置 |
| --- | --- |
| P1-1 | `makeAgent` 的 surface 事件与 `events:` 统一走 `log(event)`：合法 `seq` 按 seq 入 map / `surface.nodes`；线上复现投递改放 seq 12；新增「12 is read at 12, the ranges stay half-open」回归。既有用例无一需改期望 |
| P1-2 | 事故报告 §1 / §3 / §6 重写：09:13 标为强推断并列出无法排除的备选早退，11:50 单列直接证据 |
| P2-1 | `logUserMessages` fail-closed：seq / limit 须为非负 safe integer，`end <= 0` 直接 `[]`，三者都不调用宿主；单元补 NaN / ±Inf / 负数 / 0 / 小数 / 字符串 / null |
| P2-2 | JSDoc / 注释 / CHANGELOG / README 中英 / DETAIL 改为「按当前投递链路取的保守上界，不是宿主协议保证」 |
| P2-3 | JSDoc 与注释写明从 seq 0 扫、含 fork 继承前缀、与 surface 继承语义一致；新增 fork 继承用例 |
| P2-4 | lead 提出不在本次范围（宿主每会话单步串行），请复核方在 R2 核实 |

## R2（2026-12-19 13:2x）：READY，P0 0 / P1 0 / P2 0

**结论：READY。P0=0、P1=0、P2=0。** 10 个文件的 SHA-256 全部匹配。R1 两项 P1 与三项文档/边界 P2 均已关闭；R1 P2-4 经安装版 loop 源码核实，正常宿主同会话模型步确实串行，人工并发调用 handler 的探针不代表宿主可达路径，因此接受不作为本次缺陷或阻断项。

### R1 六项处置确认

1. **P1-1 — 假 session 非零 seq 模型：已关闭。** [`test/helpers.mjs:508-525`](../../test/helpers.mjs#L508-L525) 现在由统一 `log(event)` 处理 surface 与 extra events：合法非负整数 `event.seq` 决定 eventMap key，surfaceNodes 保存真实 seq，nextSeq 更新为 `max(nextSeq,eventSeq+1)`；无 seq 才取递增值。[`test/helpers.mjs:529-548`](../../test/helpers.mjs#L529-L548) 的 range read 按真实 key 过滤并排序，半开区间与 DSH 一致。线上复现改为 seq 12、日志长度 13，并检查 `eventAt(12)` 与 `readEvents(0,13)`：[`test/failover.test.mjs:1152-1178`](../../test/failover.test.mjs#L1152-L1178)。新回归完整钉住 `surface.nodes=[0,12]`、`eventAt(12)`、`eventAt(1)===undefined`、`readEvents/snapshotEvents` 的 `[from,to)` 及 limit 12/13 差别：[`test/failover.test.mjs:1320-1345`](../../test/failover.test.mjs#L1320-L1345)。我另跑独立探针，结果一致。
2. **P1-2 — 事故报告排除法过度断言：已关闭。** 结论页已区分"11:50 直接证据"与"09:13 同机制强推断"：[`事故报告:14-18`](INCIDENT_20261219_compaction_failover_c1ed473b.md#L14-L18)。§3 明确承认单凭日志不能区分 remount 与 resync，也不能排除 handler 异常或 provider 不在链，并解释为何仍倾向该判断：[`事故报告:58-68`](INCIDENT_20261219_compaction_failover_c1ed473b.md#L58-L68)。§6 改为"无行 = 未完成切换或订时"，同时要求核对入口、provider 链和 `session-relay: failover failed` 告警：[`事故报告:96-103`](INCIDENT_20261219_compaction_failover_c1ed473b.md#L96-L103)。不再宣称无行必然证明入口早退。
3. **P2-1 — 数值边界：已关闭。** [`src/protocol.js:331-336`](../../src/protocol.js#L331-L336) 在任何宿主读取前依次验证：seq 必须为非负 safe integer，limit 同样，`end<=0` 直接返回。NaN、±Infinity、负数、小数、非数字及空范围均 fail-closed；Infinity 不再可能进入 eventAt 循环。[`test/failover.test.mjs:1285-1317`](../../test/failover.test.mjs#L1285-L1317) 对列出的 seq/limit 集合同时断言结果 `[]` 和三个宿主方法计数全 0。我的独立探针另外覆盖 seq/limit 的 NaN、Infinity、-1、0，均为 `[]` 且零宿主调用。
4. **P2-2 — 256 的绝对化表述：已关闭。** 常量 JSDoc 明确"当前投递链路的保守上界，不是宿主协议保证；越界日志路径不识别，活授权和 surface 照常"：[`src/protocol.js:286-295`](../../src/protocol.js#L286-L295)。识别函数注释同步：[`index.js:1277-1283`](../../index.js#L1277-L1283)。README 中英均有同样的限制及越界行为：[`README.md:369-373`](../../README.md#L369-L373)、[`README.en.md:431-438`](../../README.en.md#L431-L438)。DETAIL、CHANGELOG 与事故报告也同步：[`docs/DETAIL.md:23`](../DETAIL.md#L23)、[`CHANGELOG.md:20`](../../CHANGELOG.md#L20)、[`事故报告:79-82`](INCIDENT_20261219_compaction_failover_c1ed473b.md#L79-L82)。未发现本修复段落残留 R1 所指绝对承诺。
5. **P2-3 — fork 继承语义：已关闭。** [`src/protocol.js:313-318`](../../src/protocol.js#L313-L318) 明确扫描从 seq 0 起、包含继承前缀，与 surface 继承一致；父投递可识别子 fork 但不授权，继承前缀超过 limit 时子会话更后面的投递看不到。[`index.js:1277-1283`](../../index.js#L1277-L1283) 与 [`CHANGELOG.md:20`](../../CHANGELOG.md#L20) 同步说明。新用例以 `inheritedEventCount=1`、父投递在 seq 0 验证 429 仍切 B：[`test/failover.test.mjs:1181-1192`](../../test/failover.test.mjs#L1181-L1192)。该行为现在是明示契约，而非未审视的副作用。
6. **P2-4 — 并发竞态留作后续：理由成立，本次关闭。** 安装版 `@deepseek-ai/dsh-agent-loop/src/agent.ts` 给出完整的同 Agent 串行保证：
   - 非 idle 时 `wakeDriver` 只记录/等待，不会另开 driver；只有 idle 才创建一个 running driver：[`agent.ts:224-254`](<app.asar>/dsh/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts#L224-L254)。
   - 唯一 driver 的 `kick()` 以 `while (await this.turn())` 串行推进：[`agent.ts:271-284`](<app.asar>/dsh/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts#L271-L284)；turn 内也逐步 `await this.step(...)`：[`agent.ts:332-358`](<app.asar>/dsh/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts#L332-L358)。
   - 模型失败后直接 `await this.dispatch.waterfall('agent/request-error',...)`，随后才决定 throw 或 retry：[`agent.ts:523-545`](<app.asar>/dsh/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts#L523-L545)。因此 handler 返回前，同 Agent 不会发出另一次模型请求。

   R1 的 3 路并发结果是测试直接同时调用同一个监听器，绕过了上述宿主调用契约；我没有在当前标准宿主中找到同会话并发 request-error 的可达路径。若未来出现自定义 Agent 实现、绕过 loop 的外部直接 dispatch 或同 session 多活跃 driver，可再加 in-flight 防御，但不应以此阻断本次压缩识别修复。

### 新发现

- **P0：无。P1：无。P2：无。** 既有 hygiene 失败仍是未跟踪旧交接材料，不计为新发现。

### 复核方独立验证过的事实

- `shasum -a 256 ...`：R2 的 10 个文件全部匹配；测试后复跑仍完全一致，复核方未改工作树。
- `npm test`：**424 tests / 9 suites / 423 pass / 1 fail**；新增 fork 与 seq 模型用例均通过，唯一失败仍是 packaging hygiene 的 8 条旧基线。
- `npm run check`：syntax 15 files PASS、package 0 problems PASS；tests/hygiene 仅因同一基线失败。
- `git diff --check`：exit 0，无输出；`git status --short` 仍确认 8 条 hygiene 发现都在未跟踪旧交接材料。
- 独立 `node --input-type=module` 探针：seq 12 的 `eventAt` / 半开区间正确；数值边界全部零宿主读取；真实 c1ed473b 日志前 256 事件回放仍找到 seq 12 投递并通过现有 `verifyBootstrap`。
- 直接阅读安装版 loop 源码，确认上述单 driver、turn/step await、request-error waterfall await 串行链路。

```yaml
verdict: READY
p0: 0
p1: 0
p2: 0
reviewed:
  - "index.js:ab644c33"
  - "src/protocol.js:299068ec"
  - "test/failover.test.mjs:2133e440"
  - "test/bootstrap.test.mjs:67a99257"
  - "test/helpers.mjs:657ac5b5"
  - "CHANGELOG.md:a539dc90"
  - "README.md:243dae7b"
  - "README.en.md:bcf36f03"
  - "docs/DETAIL.md:9bd0b625"
  - "docs/relay/INCIDENT_20261219_compaction_failover_c1ed473b.md:09f86ddd"
```

## 文件 sha256（R2 所审终态）

| 文件 | sha256 |
| --- | --- |
| `index.js` | `ab644c334845f81f4f6c20ed1835993e1c937ed39ead7f737456c0d320f3c85a` |
| `src/protocol.js` | `299068ecbdd4405caf63cae4a3ee600ad2a847f17cee2c875e4bab4814a06455` |
| `test/failover.test.mjs` | `2133e4405fd0526746a2b82251b02aa891e897ac177891f74c1edd48b413009b` |
| `test/bootstrap.test.mjs` | `67a9925757302216b5de5d14fa08e1ca7bccb068d7c99beb67500468d2f9977e` |
| `test/helpers.mjs` | `657ac5b5b9ecfe572df5e3ee053f08cd3955a2fa2796818ceb4fedeba0980134` |
| `CHANGELOG.md` | `a539dc90a179a94d2b353dcf5c39d951c55cf3d8e88b2bca3d748e1dfdbef4bf` |
| `README.md` | `243dae7b47a1c7ee28a69ace3b3293fbd0672f91ae355006ea55ac55d658c052` |
| `README.en.md` | `bcf36f03f01c3e3c8f254c577f99429bcd73475685643e55c2ce4979e553042c` |
| `docs/DETAIL.md` | `9bd0b625540040cc21a10af32457db16b4ed2c5ae29938830d98ef15ecf8bdcf` |
| `docs/relay/INCIDENT_20261219_compaction_failover_c1ed473b.md` | `09f86ddd275cd3ed55ad7d3a2377c79351d6275c740af6c4426d3f757a8e9641` |

（`CHANGELOG.md` 的哈希在本记录写入后因补 K3 复核结论再变一次；以提交时为准。）
