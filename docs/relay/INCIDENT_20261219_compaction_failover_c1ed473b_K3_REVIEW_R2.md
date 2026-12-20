# K3.1 Pro 复核回执：Lead 重选语义变更（事故 `session-c1ed473b…` §5 的处置）

> 复核方：`kimi-a/k3.1-pro`，reasoning effort **medium**（用户 2026-12-19 指定），只读子代理 `k3-review-compaction-fix`，独立上下文。
> 被审对象：工作树中基于 HEAD `007cb4d` 的未提交改动（`index.js`、`src/lead.js`、`src/stats.js`、`client.js`、`test/lead.test.mjs`、`test/helpers.mjs`、
> `test/client.test.mjs`、`CHANGELOG.md`、`README.md`、`README.en.md`、`docs/DETAIL.md`、`docs/relay/INCIDENT_20261219_compaction_failover_c1ed473b.md`），
> 两轮各绑定 12 个文件的 sha256。
> 本文件按 lead 转达归档复核方的原话（两轮），措辞不作改写；**仅把回执里指向本仓库的绝对路径链接改写为仓库相对路径**（hygiene 规则禁止提交宿主路径）。
> verdict 以各轮末尾的 yaml 块为准，以最后一轮为最终结论。
> 终审：**R2 READY，P0 0 / P1 0 / P2 0**。

## R1（2026-12-19 15:2x）：NEEDS_FIX，P0 0 / P1 3 / P2 1

**结论：NEEDS_FIX；P0=0、P1=3、P2=1。** 核心"运行中保留当前路由"设计已实现，主测试与两组变异声明均可复现；但两个受支持边界会破坏该语义或让新台账自相矛盾，另有几处现行文档仍保留旧说法。

### 逐项结论

#### 1. `applyLeadStrategy`

- 主体与规格一致：[`index.js:891-912`](../../index.js#L891-L912) 以 `(turn,step)` 判定 running；只有"运行中 + 当前可读 + 非 off-chain + 非 closed"才提前保留；effort 不参与 running 的链内判断；target 仍同 provider/model 且同 effort 时不 select、不记行。
- **(a) 禁用即 off-chain 合理**：[`index.js:899-905`](../../index.js#L899-L905) 明确区分"配置中可辨认"与"策略可选择的启用链"。禁用项即使同时 closed，报 `route-off-chain` 更能解释配置原因，closed 只用于启用路由也合理。
- **但 P1-1：重复 provider/model 会破坏上述判断。** [`index.js:904`](../../index.js#L904) 使用首个 `.find()`；配置只禁止重复 id，不禁止重复 provider/model（[`src/config.js:422-425`](../../src/config.js#L422-L425)）。前置的禁用重复项会遮蔽后面的启用项。
- 我实测 `[disabled B, enabled A, enabled B]`、当前在 B、turn 2，插件把 B 错判 off-chain 并搬到 A，写入 `route-off-chain`；这违反"启用 B 仍在链内则保留"及"effort 不符不搬动"。
- **(b)** `currentClosed` 与进入 `selectLead` 时的 `skip` 初始一致，`exhaustionOf` 会先清过期项（[`index.js:1595-1601`](../../index.js#L1595-L1601)）；但 catalog await 后还有快照问题，见第 2 项 P1-2。
- **(c)** `current===null` 两条路径正确：首步仍按 `first-step` 选择；运行中选为 `route-unknown`（[`index.js:908-909`](../../index.js#L908-L909)、[`index.js:946`](../../index.js#L946)）。缺失和抛错都由 `currentRouteOf` 归为 null。
- **(d)** 保留会话也消耗 `leadAttempted` 符合"每会话一次、失败不逐步重试"。生产配置保存会经过 `resync`，而该函数清空标记（[`index.js:343-352`](../../index.js#L343-L352)），所以之后删路由仍会在下一步重新评估；没有 resync 的同挂载后续 step 不重评，与既有语义一致。

#### 2. `RouteDirectory.selectLead`

- `open`、lock 取首个开放项、availability/round-robin 在 remaining 上选择、remaining 为空返回 `all-lead-candidates-closed`、rotation 对剩余数取模、candidates 描述全部路由，均与规格一致：[`src/lead.js:156-203`](../../src/lead.js#L156-L203)。`pickWorker` 未改。
- **P1-2：`skipped` 与最终选择在 catalog await 后可能不一致。** [`src/lead.js:173-175`](../../src/lead.js#L173-L175) 在 await 前生成 `skipped`，[`src/lead.js:185-190`](../../src/lead.js#L185-L190) 却在 await 后重新评估动态 `open`。
- 我用可控时钟让 p1 在 `listModels` 期间从 closed 变为 open，实际返回 **`selected:p1` 同时 `skipped:['p1/m1']`**。反向时序也会漏报 await 期间刚关闭的路由。
- 由于 `exhaustionOf` 使用实时时钟，这在真实 catalog 等待跨过期点时可达；新 `relay_lead.skipped`、台账及面板都可能因此错误。

#### 3. 台账、`relay_lead` 与面板

- auto 行才写 `meta.trigger`，`meta.skipped` 逗号连接，tool 行不带，符合既有 scalar 契约：[`index.js:1492-1512`](../../index.js#L1492-L1512)。
- `relay_lead` 返回 skipped 数组且 next 文案解释 running 保留规则：[`index.js:2001-2027`](../../index.js#L2001-L2027)。面板按 trigger 显示，旧行缺省 first-step，skipped 非空切到专用文案：[`client.js:2918-2950`](../../client.js#L2918-L2950)。中英 key 与新增 client 用例一致。
- **P2-1：长 skipped 会被截断在路由名中间。** [`src/stats.js:248-255`](../../src/stats.js#L248-L255) 将 meta 字符串截到 200 字符；我用两个合法的 80 字符 provider + 80 字符 model，输入 323 字符，落账仅 200 且末尾是半个 provider。面板随后 `split(',')` 无法知道数据已损坏。

#### 4. 测试

- 新增 10 条 host 用例覆盖保留、off-chain、closed、首步跳过、round-robin 游标、全关闭、lock、effort、unknown、配置重载及 `relay_lead`/台账，另有一条 client 文案用例；`seeded` / `selectionsMade` 正确区分预置当前路由与插件新选择：[`test/helpers.mjs:526-530`](../../test/helpers.mjs#L526-L530)。
- 我在 `/tmp` 副本独立复跑：**移除保留守卫 → 27 条 lead 测试中 4 败；令 `open` 忽略 skip → 5 败**，与 lead 声明一致。原树恢复态哈希始终未变。
- 现有测试未覆盖本回执的重复禁用项、skip 跨 await 变化及长 skipped；建议随对应修复各加一条回归。

#### 5. 文档

- README 新"重新挂载不搬动运行中的会话"/"选择跳过已知关闭的路由"两条、英文对应段、DETAIL、事故报告 §5/§7 与新设计一致；事故报告已明确 13:35 是最后一次旧语义重选。
- **P1-3：仍有现行文档矛盾及计数错误：**
  - [`CHANGELOG.md:12`](../../CHANGELOG.md#L12) 仍说 `applyLeadStrategy` 包含重新挂载后的重选；[`CHANGELOG.md:33`](../../CHANGELOG.md#L33) 仍说 README 补充"重新挂载会重新选择"。两处都应指向新"保留，off-chain/closed 例外"语义。
  - [`CHANGELOG.md:58`](../../CHANGELOG.md#L58) 写 **436 / 435 / 1**，独立实测是 **435 / 434 / 1**。
  - [`README.md:165`](../../README.md#L165) 与 [`README.en.md:186`](../../README.en.md#L186) 的策略表仍称 lock 首步固定"第一个启用候选"，与新 `first open` 实现冲突；应写"第一个启用且未已知关闭的候选"，并保留 `relay_route` 白名单仍取第一启用项的区分。

### 分级问题与可执行修复建议

#### P0

无。

#### P1

1. **按"是否存在任一启用的 provider/model 匹配项"判断在链。** 将首个 `.find()` 改为在所有匹配候选中寻找 `enabled` 项；只有全部匹配项都禁用或不存在时才 off-chain。增加"禁用 B 重复项在前、启用 B 仍在链，running B 不搬动"的回归。位置：[`index.js:899-912`](../../index.js#L899-L912)。
2. **让 open/remaining/skipped 共用同一时点的 closed 快照。** availability/round-robin 在 catalog await 之后一次性构造 closed set，再由该 set 推导 remaining 和返回的 skipped；lock 无 catalog await，可继续同步计算。增加时钟在 `listModels` 期间跨过 `expiresAt` 的正反两例，断言 selected 不在 skipped、刚关闭项被完整列出。位置：[`src/lead.js:172-203`](../../src/lead.js#L172-L203)。
3. **清理旧语义文案并修正计数。** 更新 CHANGELOG 第 12、33、58 行及 README 中英 lock 表格行，明确"运行中保留"和"lock 首步取第一 open 项"；测试计数改为实际 435 / 434 / 1（修后随新增用例再更新）。

#### P2

1. **不要静默截断 skipped 到半个路由。** 若坚持 scalar 契约，可在 200 字符内保留完整前缀项并显式追加 `…(+N)`；或为 `skipped` 设白名单数组序列化并限制项数/项长。增加长 provider/model 回归，确保面板不会把截断片段当完整路由。位置：[`index.js:1507-1512`](../../index.js#L1507-L1512)、[`src/stats.js:248-255`](../../src/stats.js#L248-L255)。

### 复核方独立验证过的事实

- `shasum -a 256 ...`：11 个文件全部匹配委派清单；全部命令后复跑仍一致，未修改工作树。
- `npm test`：**435 tests / 9 suites / 434 pass / 1 fail**；唯一失败为 packaging hygiene 的 8 条旧 host-path 基线。
- `npm run check`：syntax 15 files PASS、package 0 problems PASS；tests/hygiene 仅因同一基线失败。
- `git diff --check`：exit 0，无输出。
- `/tmp` 变异副本：guard 移除 4 败；skip 失效 5 败，精确复现声明。
- 独立 `node --input-type=module` 探针：禁用重复项在前时，运行中 B 被实际搬到 A，记 `route-off-chain`；catalog await 中关闭状态过期，结果同时为 selected p1 / skipped p1；两个合法长路由的 skipped 从 323 字符截到 200，未完整保留。

```yaml
verdict: NEEDS_FIX
p0: 0
p1: 3
p2: 1
reviewed:
  - "index.js:197ec3bf"
  - "src/lead.js:956a637d"
  - "client.js:4b67985d"
  - "test/lead.test.mjs:ba38a23c"
  - "test/helpers.mjs:48c18b06"
  - "test/client.test.mjs:e4e6b986"
  - "CHANGELOG.md:cec53477"
  - "README.md:9bdda0cd"
  - "README.en.md:fac27593"
  - "docs/DETAIL.md:3407bc14"
  - "docs/relay/INCIDENT_20261219_compaction_failover_c1ed473b.md:7a4e2859"
```

## R1 处置（lead）

| 项 | 处置 |
| --- | --- |
| P1-1 | `matches` 收集全部 provider/model 匹配项（含禁用），`currentRoute = matches.find(enabled)`；新增用例「a disabled duplicate listed first does not shadow the enabled route」 |
| P1-2 | `selectLead` 改为 catalog await 之后取一次 `snapshot()`，同一份 `skipped` 决定 `remaining` 与返回值；`lock` 就地同步快照；`makeCtx` 新增 `onListModels` 钩子；新增用例「the closed set is read once the catalog has answered」（重开 / 关闭两向） |
| P1-3 | CHANGELOG 两处旧语义改写；README 中英 `lock` 表行改写；计数修正 |
| P2-1 | `src/stats.js` 新增 `packMetaList`：整条路由优先、放不下即止、`…(+N)` 标明省略；单元 + 端到端（两条 161 字符路由）回归 |

## R2（2026-12-20 09:2x）：READY，P0 0 / P1 0 / P2 0

**结论：READY。P0=0、P1=0、P2=0。** 12 个文件 SHA-256 全部匹配。R1 的三项 P1 与一项 P2 均已关闭并有有效回归；三组变异各精确产生 1 条失败。未发现新的正确性、台账或文档问题。

### R1 四项关闭确认

1. **P1-1 — 禁用重复项遮蔽启用路由：已关闭。** [`index.js:899-910`](../../index.js#L899-L910) 先收集全部 provider/model 匹配项，再以 `matches.find(route => route.enabled)` 作为 currentRoute；前置禁用项不再遮蔽后续启用项，只有所有匹配项都禁用或不存在时才 off-chain。closed 仍只对启用路由计算，符合既定语义。回归同时覆盖"禁用 B 在前但启用 B 仍存在 → running B 不选不记行"和"全部 B 重复项禁用 → 搬 A、记 route-off-chain"：[`test/lead.test.mjs:692-705`](../../test/lead.test.mjs#L692-L705)。我把 currentRoute 改回首匹配优先，30 条 lead 测试中恰好该用例 1 败，证明回归有效。
2. **P1-2 — catalog await 前后 closed/skipped 快照不一致：已关闭。** [`src/lead.js:173-181`](../../src/lead.js#L173-L181) 的 `snapshot()` 一次生成 skipped，并用同一数组决定 open；不再有 open 动态重读 skip、skipped 使用另一时点的分裂状态。lock 在无 await 的同步路径就地快照：[`src/lead.js:187-193`](../../src/lead.js#L187-L193)。availability/round-robin 则在 catalog 返回后只取一次快照，再由同一 open 得 remaining：[`src/lead.js:195-218`](../../src/lead.js#L195-L218)。因此 selected 必然不在 skipped 中。回归覆盖 catalog 内重开和关闭两个方向：[`test/lead.test.mjs:707-741`](../../test/lead.test.mjs#L707-L741)。`onListModels` 确实在 fake 的 listModels 内被 await，能制造真实时序：[`test/helpers.mjs:338-345`](../../test/helpers.mjs#L338-L345)。我把快照移回 catalog 前，恰好 1 条回归失败。另用 R1 的可控时钟探针复测，结果已从矛盾的 `selected:p1 / skipped:p1` 变为 **`selected:p1 / skipped:[]`**。
3. **P1-3 — 旧语义文档与测试计数：已关闭。** CHANGELOG 对 applyLeadStrategy 的描述已改为"重挂载再评估，但运行中保留，off-chain/closed/unknown 才移动"：[`CHANGELOG.md:12`](../../CHANGELOG.md#L12)；文档条目同样改为新语义：[`CHANGELOG.md:34`](../../CHANGELOG.md#L34)。README 中英 lock 表格已明确"首个启用且未已知关闭的候选"，并区分 relay_route 仍只放行第一启用项：[`README.md:165`](../../README.md#L165)、[`README.en.md:186`](../../README.en.md#L186)。当前计数写为 **438 tests / 9 suites / 437 pass / 1 fail**：[`CHANGELOG.md:50`](../../CHANGELOG.md#L50)，与我的独立实测完全一致；R1 的 436 / 435 不在当前树。残留"重新挂载会重新选择"只在历史事故的旧行为/选项记录中，不是现行说明。
4. **P2-1 — 长 skipped 被截成半个路由：已关闭。** [`src/stats.js:73-98`](../../src/stats.js#L73-L98) 新增 `packMetaList`：按原顺序保留完整前缀项，超出即停，再以 `…(+N)` 计数；若后缀放不下则弹出末尾整项，绝不截路由名。recordRouteSwitch 已改走该函数：[`index.js:1507-1516`](../../index.js#L1507-L1516)。面板现有 `split(',')` 会把省略标记作为独立 token 显示，无需改动。单元覆盖恰好 200、194/195 边界、后缀放不下、首项过长、顺序和空表；端到端覆盖两条 161 字符路由落账：[`test/lead.test.mjs:743-779`](../../test/lead.test.mjs#L743-L779)。我把写账改回 `join(',')`，恰好 1 条端到端回归失败。独立探针得到 **167 字符**的 `<整条 A>,…(+1)`，经 `sanitizeMeta` 后原样保留。

### 新发现

- **P0：无。P1：无。P2：无。** packaging hygiene 的 8 条发现仍是未跟踪旧交接材料，不属于本次改动。

### 复核方独立验证过的事实

- `shasum -a 256 ...`：12 个文件全部匹配；测试后复跑仍完全一致，工作树未被复核方修改。
- `npm test`：**438 tests / 9 suites / 437 pass / 1 fail**；唯一失败为既有 packaging hygiene 基线。
- `npm run check`：syntax 15 files PASS、package 0 problems PASS；tests/hygiene 仅因同一 8 条旧基线失败。
- `git diff --check`：exit 0，无输出；`git status --short` 确认 hygiene 文件均未跟踪。
- `/tmp` 三份独立变异副本：首匹配优先、catalog 前快照、直接 `join(',')`，均在 30 条 lead 测试中 **29 pass / 1 fail**，与 CHANGELOG 声明一致。
- 独立 Node 探针：catalog 内过期后 selected/skipped 一致；长列表只保留整条路由和显式 `…(+N)`，sanitize 不再截断。

```yaml
verdict: READY
p0: 0
p1: 0
p2: 0
reviewed:
  - "index.js:363f6c6f"
  - "src/lead.js:9731bd30"
  - "src/stats.js:4a4c209e"
  - "client.js:4b67985d"
  - "test/lead.test.mjs:67965dfe"
  - "test/helpers.mjs:bbef2eed"
  - "test/client.test.mjs:e4e6b986"
  - "CHANGELOG.md:e8b14904"
  - "README.md:a6078c7f"
  - "README.en.md:d94142ef"
  - "docs/DETAIL.md:3407bc14"
  - "docs/relay/INCIDENT_20261219_compaction_failover_c1ed473b.md:7a4e2859"
```

## 文件 sha256（R2 所审终态）

| 文件 | sha256 |
| --- | --- |
| `index.js` | `363f6c6ff85303138b797d52c7fe974ee3413e52992be6240a8f933262b1c8b9` |
| `src/lead.js` | `9731bd30db61995963263b679a8e351b8c26a086c2e316018a0ec50379d56764` |
| `src/stats.js` | `4a4c209eb66d2486b096850a82ff46110dd700502c9d6cc9f43789877a8bab6f` |
| `client.js` | `4b67985dfe125e2411a928c98e081080a55dcd2dacb5900524380899d9a0bc82` |
| `test/lead.test.mjs` | `67965dfe81b25a30093b5f991afdb0d3887b8b9609b735e3f5f66a6203b70530` |
| `test/helpers.mjs` | `bbef2eed21f64bc2a00d96e6939025f3f1cece869a6af4904ac72f6ae74230a9` |
| `test/client.test.mjs` | `e4e6b98608c492a0ec2d025d79f496467c91a4aeabff94db441d633fadc7f4e8` |
| `CHANGELOG.md` | `e8b149047387b5fbc3c750cfd1a7182079c4d55fcb2eaf2b2f0c5d86564e0461` |
| `README.md` | `a6078c7fdb8e79ea09bee3de3b71e94f1cdf529eac36047167cd97dfc8f30375` |
| `README.en.md` | `d94142ef39124614ecbcf86b38a1405cc37f8b79aac69fcbb97014c98ef2c679` |
| `docs/DETAIL.md` | `3407bc1498b6ba96142841a0ab49528683dcd20fda3423329e0f938afac0375e` |
| `docs/relay/INCIDENT_20261219_compaction_failover_c1ed473b.md` | `7a4e2859c3951a74ee8ba9cc1c42469f9d1f6d4bb4c343872a672462ea5eeaaf` |

（`CHANGELOG.md` 的哈希在本记录写入后因补 R2 结论再变一次；以提交时为准。）
