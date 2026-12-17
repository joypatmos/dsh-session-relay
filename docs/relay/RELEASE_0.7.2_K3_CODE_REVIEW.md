# Release 0.7.2 独立代码复核（2026-12-17）

- 复核身份：Kimi K3.1 Pro，effort high，只读复核。
- 被审基线：HEAD `60df68a`，叠加未提交的 0.7.2 scope diff。
- Scope diff sha256：`ab663d314a16c4a52304baadaf8101fe6923e321da1befd6264121aee7b1f806`
- 结论：**READY**；P0 = 0，P1 = 0，P2 = 1。唯一 P2 是后续避免立即切回 recently failed route 的硬化建议，不阻断本次事故修复。

## 被审文件 sha256

- `index.js`: `3635203a99e49726b34310dc9c42ff8c39f3e5d929ab56968874e90f89fb53ae`
- `test/failover.test.mjs`: `7d7dc1e0bc218d3560d34316ab9c6e2825aff263b348be4481ed4cf2a8d01892`
- `client.js`: `3763652a8f2cf001453ba58eaff5f4ce2b584ba2a7e966b4af5e07f8803d72e8`
- `package.json`: `6fed4b990bf66386e737bd69ac41df3f5c490f7fb3898a84b7716116f0a2da5d`
- `CHANGELOG.md`: `7a28fa02e8b93a173a501ceeefcabcba927c5e9cad0fd99f025fc480496ca353`
- `README.md`: `c4e7066f482ab612e6709fa1a1f8cc7fd61d57d45f22930192d7f65645f897ff`
- `README.en.md`: `d3cc090c98177b8612b983316a083ba5d713014cd3f6aac3cb4442490389c34d`
- `docs/DETAIL.md`: `01ece891049699c88bec9943779849814155233a89e70698fff4a92da162bf4f`

复核开始前与写回执前各计算一次，以上哈希及 scope diff 哈希均完全一致；`git diff --check` 通过。未触碰预先存在且排除在 scope 外的 policy 修改。

## §A — Walk 正确性、边界与有界性

核验位置：`index.js:1099-1170`，重点为 `1116-1144`。

- `failedModel` 只有在 `current()` 可读、provider 与失败 provider 相同且 model 为 string 时才被认为已知；随后优先按 provider + model 找精确 `fromIndex`。找不到精确路由、或 model 不可知时，回退到该 provider 的第一条候选；`exactRoute` 与此判定一致。
- `ordered = [...chain.slice(fromIndex + 1), ...chain.slice(0, fromIndex)]` 含且仅含其余候选一次：先向后，再从链首到失败路由之前。单条链得到空数组；不会显式把 `fromIndex` 自身放入 walk。
- model 已知时，`route.provider === provider && route.model === failedModel` 的排除覆盖整个 wrapped sequence，包括配置中 provider + model 相同但 id 不同的重复项，因此不会重选 exact failed route。
- `routeAvailable()` 失败会继续向后找；所有候选不可见时 `target === null` 并 `next()`。`maxFailovers` 在任何 catalog probe 与 walk 之前检查；成功切换后才递增计数。listener 不递归调用自身，续跑只能由后续真实失败回合再次进入；单次循环最多检查 `chain.length - 1` 项，计数达到上限即终止。
- `maxFailovers` 的 0 / 1 / 2 行为由现有测试覆盖并通过：0 不切换，1 只切换一次，默认 2 在第二次后 delegate。
- 除现有测试外，用不落盘的 inline host harness 实测了 5 组对抗边界，全部通过：
  1. `chain.length === 1`：不 probe、不选择、delegate；
  2. 重复 provider + model：失败路由的所有重复项均跳过，选择另一 provider；
  3. `failedModel === null` 且失败 provider 位于链尾：能 wrap 到链首，`fromModelKnown:false`、`exactRoute:false`、`wrap:true`；
  4. model 已知但不在链中、走 provider fallback 的 `exactRoute:false`：仍按回退位置向后选，不 wrapping 时 `wrap:false`；
  5. 链尾失败后所有 wrapped candidates 均不可见：依序 probe 后 delegate，无误选。

未发现 P0 级错选、死循环或无界 resume。

## §B — `meta.wrap` 语义与 off-by-one

核验位置：`index.js:1130-1141`，README 中英路由故障转移段、CHANGELOG 0.7.2。

- `forward = chain.length - 1 - fromIndex` 正好是 `ordered` 中位于失败路由之后的候选数。
- `ordered` 的 offset `0 .. forward - 1` 是 forward；从 offset `forward` 起才是 wrapped prefix，故 `wrap = offset >= forward` 无 off-by-one。
- 两条链 `[A, B]`：A → B 时 `forward = 1`、目标 offset 0，故 `wrap:false`；B → A 时 `forward = 0`、目标 offset 0，故 `wrap:true`。
- 失败路由本就在链尾时 `forward = 0`，任何可选目标都属于 wrap；单条链没有目标，不写 failover 事件。
- 新测试同时断言 forward false、wrap true；CHANGELOG、README zh/en 对“目标位于失败路由之前”的定义一致。

## §C — 两条路由都耗尽时的 ping-pong

**明确意见：0.7.2 接受当前 bounded ping-pong，但应记一个 P2 后续硬化项。**

`routeAvailable()` 只证明 provider catalog 可见，不证明 quota 已恢复。因此 B 额度耗尽后 B → A；若 A 也耗尽，下一次 A → B 在当前语义下合法。默认上限 2 保证不会无限往返，相比 0.7.1 的链尾死路，这能立即恢复“A 已可用”的真实事故形状，故不应为等待 recently-failed 机制而阻塞 0.7.2。

代价是多一次注定可能失败的 turn、通知与额度/限流错误。后续宜按 provider + model 记录 per-session 最近失败时间/cooldown（能解析 reset / Retry-After 时优先使用），walk 暂时跳过冷却中的候选；冷却过期、手动 `relay_route` 或有明确成功信号时再允许。必须保留总上限，并为“所有候选都在 cooldown”定义 delegate 行为。详见 P2-1。

## §D — Same-provider multi-model wrap

核验位置：`index.js:1116-1138`；`test/failover.test.mjs:215-249`。

- 修复前已允许同一 provider 的 forward model switch；现在仅把同一顺序规则扩展到 wrapped prefix，语义一致。
- `[p/m1, p/m2]` 上 p/m2 失败会选择 p/m1，事件目标 priority A 且 `wrap:true`。
- 精确排除使用 provider + model，不会因 provider 相同而误排其他 model，也不会因 wrapped walk 重选 p/m2。
- 额外重复项实测确认：只要 model 已知，同一 exact route 的其他配置项也不会成为目标。
- `failedModel === null` 时保留既有 provider fallback 和台账标记，没有伪称精确识别。

## §E — 测试有效性与稳定性

核验位置：`test/failover.test.mjs:63-249`、`437-458`。

- Mutation reasoning：若把 `ordered` 恢复成只有 `chain.slice(fromIndex + 1)`，以下 5 条会直接失败，而不是仅改变台账字段：
  1. `B → C, then C wraps to A`；
  2. 两账号线上形状的 `B → A` wrap；
  3. bounded A ⇄ B ping-pong（第一次 B 为链尾即失败）；
  4. wrap 途中跳过 unregistered candidate；
  5. provider 最后一个 model wrap 到同 provider 的较早 model。
- 线上形状用例对 `selections`、probe 顺序、`from`、`code`、`to`、完整 `meta`、`sessionId` 和 deferred follow-up 都有断言；完整 `deepEqual(event.meta, ...)` 能捕捉字段缺失、多余或布尔值反转。
- ping-pong 用例明确按 `stats.recent()` 的 newest-first 契约断言 `[false, true]`，不是依赖异步完成先后；两个失败调用均 await 后才读取，未见时序 flaky 点。
- 续跑测试对 newest-first 再 reverse 以还原理事顺序，语义明确。
- cap、unregistered、非路由错误、非 bootstrap、subagent、用户停止等原有防回归仍然通过。

## §F — Docs / UI / 版本与文案一致性

- `client.js` 修改的是 zh/en 共有的同一组 key：`lead.autoFailoverHint` 与 `settings.autoFailoverHint`，共 4 个字符串；中文“链尾回到链首/A”与英文“wrapping/then back to A”一致。
- `test/client.test.mjs:1110-1152` 对 zh/en key 集合做排序后的 `deepEqual`，并检查 placeholder、动态 key 与所有 tab 的 missing key；完整套件中这些测试均通过。
- README zh/en、`docs/DETAIL.md`、CHANGELOG 均说明 forward-first、链尾 wrap、跳过不可见候选、不重选刚失败路由及 `maxFailovers` 总上限，未发现互相矛盾。
- 在 README 中英、`docs/DETAIL.md`、`client.js`、`index.js`、`src/` 检索旧的“链尾不再切换 / end of the chain is terminal”等表述，未发现残留。CHANGELOG 旧版本条目和历史回执中的旧语义属于历史记录，不算当前文档残留。
- `package.json` 与 `index.js` 均为 `0.7.2`；README 中英安装命令均指向 `0.7.2`。
- CHANGELOG 的 380 / 378 / 2 与实跑一致；两条 baseline failure 的文件、8 条既有 hygiene findings、npm cache EPERM 原因均描述真实。Backlog 中已完成的环形回退项已移除。

## §G — Hygiene

- 对 8 个 scope 文件检索完整 `session-<uuid>`、宿主 home path、常见 credential/private-key 形状，均无命中。
- 线上案例仅保留截断形式 `session-283997e5…`，不满足 packaging 的完整 session UUID regex；测试中的 `session-283997e5` 也不是完整 UUID。
- 单跑 `node --test test/packaging.test.mjs` 的 hygiene 失败仍恰好是已知的 8 行，全部位于两组未跟踪的 2026-12-15 handoff/review 材料；没有新增 finding。
- 本回执不包含宿主绝对路径或完整 session UUID。

## §H — 实跑测试

1. `npm test`
   - 380 tests，9 suites；378 pass，2 fail，0 cancelled，0 skipped，0 todo。
   - 两个失败仅为声明的 baseline：packaging test 8 hygiene（恰好 8 条旧 findings）与 test 13 `npm pack --dry-run`（npm cache EPERM）。
2. `node --test test/failover.test.mjs`
   - 36 tests；36 pass，0 fail，0 cancelled，0 skipped，0 todo。
3. `node --test test/packaging.test.mjs`
   - 14 tests；12 pass，2 fail；即上述 test 8 与 test 13。
4. 额外 inline adversarial harness
   - 5 组边界全部通过，详见 §A；未修改仓库源码或测试文件。
5. `git diff --check -- . ':!docs/SESSION_RELAY_POLICY_2b9998bd.md'`
   - 通过，无 whitespace error。

## Findings

### P0

无。

### P1

无。

### P2

1. **P2 — `index.js:1131-1142`：wrapped walk 不区分“catalog 可见”与“本 session 最近已失败”，可能在另一条路由也失败时立即切回刚耗尽的 route。**
   - 问题：两账号场景中允许 B → A → B；当前 cap 使其有界，但第二次可能选择已知刚被 quota/rate-limit 拒绝的 B。
   - 影响：多一次失败 turn、自动通知与恢复延迟；不会无限循环，也不会绕过 `maxFailovers`。这是可用性硬化，不是本次链尾修复的阻断缺陷。
   - 具体建议：后续增加 per-session recently-failed 状态，key 为 provider + model，记录 failedAt 及可用的 reset/Retry-After；walk 在 cooldown 内跳过该 route，过期或明确成功后清除，并测试 cooldown 未过期、过期恢复、全部冷却中 delegate、与 `maxFailovers` 的交互。0.7.2 可先保持当前 bounded ping-pong。

## Verified OK

- Scope、HEAD、8 个文件哈希与任务绑定值完全一致，复核期间未漂移。
- 线上 `[智谱-glm-a, 智谱-glm-b]` 停在 B 的 429 / 1308 形状现在会只 probe A、选择 A，并记录完整 `meta.wrap:true`。
- Forward/wrap 顺序、wrap flag 边界、精确失败路由排除、重复候选、provider fallback、unknown model、单条链、全部不可用与 cap 均正确。
- 新测试对旧实现具有有效 mutation sensitivity；完整 meta 与 probe order 断言足够强。
- 同 provider 多 model 的 wrapped switch 与既有 forward 规则一致，不会重选 exact failed route。
- 中英文 UI key parity、版本号、安装命令、README/DETAIL/CHANGELOG 语义一致，无当前旧“链尾终端”文案。
- Hygiene findings 未增长；完整测试计数与 CHANGELOG 一致。
- 除本回执外未修改任何文件，未执行 git index/history 操作。

## 测试实跑结果汇总

| 命令 / 检查 | 精确结果 |
|---|---|
| `npm test` | 380 / 378 pass / 2 fail；9 suites；仅两个已知 baseline |
| `node --test test/failover.test.mjs` | 36 / 36 pass / 0 fail |
| `node --test test/packaging.test.mjs` | 14 / 12 pass / 2 fail；hygiene 恰好 8 条旧 findings |
| inline adversarial edge cases | 5 组全通过 |
| scope `git diff --check` | 通过 |

```yaml
verdict: READY
p0: 0
p1: 0
p2: 1
reviewer: kimi-a/k3.1-pro
effort: high
reviewed_head: 60df68a
scope_diff_sha256: ab663d314a16c4a52304baadaf8101fe6923e321da1befd6264121aee7b1f806
index_js_sha256: 3635203a99e49726b34310dc9c42ff8c39f3e5d929ab56968874e90f89fb53ae
```

## R2

### 改动摘要与新 sha

- `index.js` 未变，sha256 仍为 `3635203a99e49726b34310dc9c42ff8c39f3e5d929ab56968874e90f89fb53ae`。
- `test/failover.test.mjs` 新增重复 `(provider, model)`、不同 id 的防重选用例，新 sha256：`e215d7c43b2c34a49d2b01f7b0a843d604a529c107c1be85dd6e44005852ab37`。
- `CHANGELOG.md` 新增 recently-failed cooldown Backlog、变异验证记录及更新后的测试计数/沙箱条件说明，新 sha256：`f94d7e119cf4a085c20ebf6445ce9b6a4cc752759ec6d0c70ce13198302140f3`。
- R2 scope diff sha256：`6ba70f42e7d0b7e4706f14aed491d9d9d2222d3481b2c52755b2cd683786d960`。HEAD 仍为 `60df68a`；其余 scope 文件 sha 与 R1 一致。写 R2 前复算无漂移，`git diff --check` 通过。

### 新用例与 mutation sensitivity

核验位置：`test/failover.test.mjs:187-204`，对应 guard 为 `index.js:1137`。

- 新用例链为 `[a1=p/m1, b=p2/m3, a2=p/m1]`，`current()` 精确返回 p/m1，`p2` 无 adapter，只有 p 的 catalog 可用。
- 当前实现中 `fromIndex=0`，`ordered=[b,a2]`：b probe 失败；a2 虽与 a1 id 不同，但 provider + model 与失败路由相同，被 `continue` 排除，最终 `target=null`。用例断言 DELEGATED、无 selection、无 failover ledger row，三点均与实际行为一致。
- 静态变异核验：若删除该 `continue`，a2 会通过 p 的 catalog probe 并被选择，listener 返回 `undefined` 而非 DELEGATED，同时产生 selection 与 ledger row。因此第一条断言即失败，后两条也捕捉同一回归；该用例确实钉住了此前未被覆盖的 guard，不是冗余断言。
- 遵守 R2 只读约束，未在工作树做变异，也未另写 scratch；上述 mutation 结论来自逐行控制流核验。Lead 所报 scratch 实跑 37 / 36 pass / 1 fail 与此一致。
- 未变实现的 focused suite 实跑为 **37 tests / 37 pass / 0 fail**。

### CHANGELOG 核验

- Backlog 新项准确保留 R1 P2-1 的核心：按 session 记录 `(provider, model)` 失败时刻及可解析的重置时间，冷却期内跳过，避免 B → A → B 立即切回；该项仍是 P2 后续工作，没有伪装成已实现行为。
- 测试段新增重复 route 用例与三组 mutation 结果，和新测试控制流及 Lead 的 scratch 结果一致。
- `381 tests / 9 suites / 380 pass / 已知失败 1 条` 是不受限沙箱运行的计数；紧接的说明明确区分 `npm pack --dry-run` 在受限沙箱因 `~/.npm` cache EPERM 失败、不受限时通过，表述条件清楚且真实。
- 本 R2 reviewer 的运行权限仍是受限文件沙箱，故本环境完整实跑为 **381 tests / 9 suites / 379 pass / 2 fail**：唯一 hygiene 基线加同一个 npm cache EPERM。与 CHANGELOG 的受限沙箱分支完全吻合；不把它误报为代码回归，也不要求修改 380/1 的不受限计数。
- hygiene 仍恰好是原来的 8 条 findings，没有新增。

### R2 Findings

- P0：无。
- P1：无。
- P2：仍为 R1 的 P2-1 一项，已正确纳入 Backlog；R2 无新增发现。
- R2 verdict：**READY**。

### R2 测试实跑结果

| 命令 / 检查 | 精确结果 |
|---|---|
| `npm test`（本 reviewer 受限沙箱） | 381 / 379 pass / 2 fail；9 suites；hygiene 基线 + npm cache EPERM |
| `node --test test/failover.test.mjs` | 37 / 37 pass / 0 fail |
| hygiene findings | 恰好 8 条旧 findings，未增长 |
| R2 scope/file hashes、`git diff --check` | 全部匹配；whitespace 检查通过 |

```yaml
verdict: READY
p0: 0
p1: 0
p2: 1
reviewer: kimi-a/k3.1-pro
effort: high
reviewed_head: 60df68a
round: 2
scope_diff_sha256: 6ba70f42e7d0b7e4706f14aed491d9d9d2222d3481b2c52755b2cd683786d960
index_js_sha256: 3635203a99e49726b34310dc9c42ff8c39f3e5d929ab56968874e90f89fb53ae
test_failover_sha256: e215d7c43b2c34a49d2b01f7b0a843d604a529c107c1be85dd6e44005852ab37
changelog_sha256: f94d7e119cf4a085c20ebf6445ce9b6a4cc752759ec6d0c70ce13198302140f3
```