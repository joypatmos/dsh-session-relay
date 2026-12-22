# 0.7.5 禁止压缩守卫 · 复核回执

> 复核方：`ollama/deepseek-v4.1-flash:1214`（用户 2026-12-22 指定），只读、独立上下文。
> 被审对象：0.7.4 → 0.7.5 的「禁止压缩」改动（`index.js` 守卫、`src/config.js` `compaction.block`、`src/stats.js` `compaction_blocked`、`client.js`、测试、文档）。
> 本文件按轮次原文存档复核方的最终回执，不做改写；lead 的处理记在 CHANGELOG 0.7.5「测试」段。

## R1（2026-12-22 19:32 +08:00）

绑定（复核方复核时的文件 sha256）：

```
886cd2634b6fdab47214f452e6403113bf4f598e8a7749ec424950bbd2def8af  index.js
d5b9312568a277ea5772a883c9c7e169dd9854251d26e4b1ad34c2749048051f  src/config.js
e7d565e96669ecfc55df03e2bda3f04dc76020a1c4c77b1a74873f20c1c0d9d3  src/stats.js
138fab252ed5d6d4d2a63dbe95e0488d0e7a2ea50ae409a240d4fe906df21788  client.js
3b20754c3c7fd15505a8b05a2eec29a0d06cab46dbefd893782b91b536d3f47f  test/compaction.test.mjs
69aa7645c5dd7b086b19de37437605ef240f423feac73ce4a9fb84dfe3e76902  package.json
8cd10925c360010b361480e7861008006726959317a457b68d480894503a5eb1  CHANGELOG.md
```

### 结论

verdict: NEEDS_FIX（P0 0 / P1 3 / P2 5）

我沿真实 DSH 后端源码核实后确认：守卫能拦下三条自动压缩路径，手动 `/compact` 也仍可用。但台账写入时机、模型切换路径的异常隔离、默认阈值与 446,464 消息预算的冲突这三个问题，仍会直接影响"只允许 handoff"和台账可信度，因此暂不建议 READY。

### 发现

**1. [P1] `compaction_blocked` 在 DSH 真正决定压缩前就写入台账：低压力首步、每次模型切换都会写行**

真实后端 `agent/pre-step` 每一步都无条件调用 `this.compactIfNeeded(agent, 'pressure', signal)`，模型切换分支无条件调用 `this.compactPressure(agent, switched, signal, true)`；而 `requestHeader` 或目标缺失、压力未达阈值、无安全可压缩区间等判断都在原方法**内部**。插件 wrapper 在入口处就调用 `recordCompactionBlocked`，因此：命中工作区会话的第一个 pre-step（压力可能仅数 k tokens）就会写入一条 `pressure` 记录；每次真正发生模型切换或故障转移都会写一条 `model-switch` 记录；`totals.compactionBlocked` 约等于命中会话数，而非"被阻止的压缩次数"；面板会显示「…上下文 12,000 tokens 完整保留」，与事实不符。
修复：只在 DSH 本来会压缩时写入台账——用 `engine.config`、`ctx.tokenMeter`、`session.requestHeader()` 复算 `spec.thresholdTokens`；无 header / 压力低于阈值时不记；`context-overflow` 可视为已证实溢出直接记录；无法复算时宁可少记或标 `meta.unverified`，但保持拦截。补测试：低压力首步、低压力模型切换均不写记录。

**2. [P1] `recordCompactionBlocked` 未隔离台账异常：模型切换路径会把台账读错误升级为 `MODEL_SWITCH_COMPACTION_FAILED`**

`recordCompactionBlocked` 直接调用 `stats.has` / `stats.append`，未做 try/catch。若 `events.jsonl` 读失败，`append → ensureLoaded → load` 会再次抛错；模型切换的 pre-step 中任何从 `compactPressure` 抛出的异常都会被后端包装成 `LlmError('MODEL_SWITCH_COMPACTION_FAILED')`，直接使切换或故障转移失败——这正是该守卫要避免的失败模式。`recordRouteSwitch` 已按「只丢台账行」隔离，新函数没有。
修复：把 `stats.has` / `stats.append` 包在 try/catch 里，失败 `safeWarn` 一次；加回归：stub `stats.append` 抛错时仍返回 `null` 且后端调用次数为 0。

**3. [P1] 默认硬线 / 紧急线高于 446,464 消息预算，而溢出恢复压缩又被拦截：默认升级后 handoff 可能变成溢出错误**

数字核算正确（512,000 − 65,536 = 446,464）。但 `compaction.block` 默认开启且溢出恢复被拦下后，默认 450k / 480k 阈值会制造一个无法 handoff 的区间：压力在约 [446,464, 450,000) 时 `relay_due` 不会注入；若供应商按「prompt + max_tokens ≤ 窗口」拒绝请求（DSH 自己把 380,928 阈值按预留输出算出，正是基于这一前提），请求会在约 446.5k 起 `CONTEXT_WINDOW_EXCEEDED`，溢出恢复又被拦，回合以错误结束。压力 ≥ 450k 时注入的 `relay_due` 所对应的请求同样可能已超预算。「一个无视 450k `relay_due` 的会话会在 ~446k 得到溢出错误」的说法不准确：会话在到达 450k 之前就进入该区间，`relay_due` 从未触发。
修复：守卫开启时让 relay 触发线预算感知——算 `budget = contextWindow − 预留输出`，用 `min(cfg.thresholdTokens, budget)` 作为 `relay_due` 注入线，并在 `relay_status` / `/state` / 启动时对 `thresholdTokens >= budget` 给出 warning；同步修正文档措辞，补测试。

**4. [P2] `isSubagentHeader` 把 side / rewind / 历史 fork 归为子代理，守卫对它们按放行处理**

`Boolean(header?.parentSession) || header?.origin === 'subagent'` 会把 `origin: 'side'`、`origin: 'rewind'`、以及仍保留 `parentSession` 的历史普通 fork 都当子代理。DSH 的 `SessionHeader` 文档明确 `parentSession` 单独存在不构成子代理，应看 `origin`。该 helper 及其测试是 0.7.5 之前就有的，本 diff 把它复用成了守卫范围。
修复：向用户确认「所有 session」是否包含 side / rewind / 历史 fork；若包含，守卫单独用 `origin === 'subagent'` 判断；若不包含，在文档中明确写出例外。

**5. [P2] 多挂载所有权：后挂载者先释放会移除仍活跃挂载的包装，状态却仍报 engine:true**

挂载 A 包装引擎后，挂载 B 在 A 未释放时再包装；若 B 先 dispose，B 的 `restore()` 会删除引擎上的 wrapper，而 A 仍在运行、A 的 `compactionWrap.engine` 仍为 true——守卫静默失效。
修复：按引擎维护引用计数或所有者链；若产品只允许单挂载，在注释和文档中写明假定并加测试标注。

**6. [P2] Cordis traceable 代理、自有属性、冻结引擎路径未验证；缺 `compactPressure` 时静默降级**

对原型方法（当前真实形状）own-property 包装经代理转发落到 raw engine 上，生产路径没问题；但对自有属性方法，`engine[name] = wrapper` 经 traceable set trap 会构造 shadow 再 `Reflect.set(rawEngine, name, value, shadow)`，存在递归 / 抛错风险或把 shadow 代理而非原函数还原。若引擎被冻结，第一次赋值即抛，Cordis 只记日志，守卫静默保持 `engine: false`。若后端没有或改名 `compactPressure`，`methods` 只报 `['compactIfNeeded']`，模型切换压缩会绕过守卫且无任何告警。
修复：包装前对 traceable 代理解包到 raw 实例（`Symbol.for('cordis.original')`）或改用 `Object.defineProperty`；初始赋值 / 还原加 try/catch + `safeWarn`，失败时如实 `engine: false`；补 Proxy 引擎与冻结引擎测试；对缺失 `compactPressure` 的后端 `safeWarn` 一次。

**7. [P2] 测试覆盖缺口：现有用例不能发现上述 1、2、5、6 及"手动路径不被拦"**

缺：手动 `/compact` 不受影响；`compaction.block` 热切换；真实引擎替换；经 DSH `agent/pre-step` 真实时序的"首步就写入记录"与模型切换误记。现有断言本身有意义（后端调用次数、参数同一性、`this` 依赖、去重、会话行与 `totals`、无嵌套包装），不是同义反复。

**8. [P2] CHANGELOG 0.7.5 测试段完整套件计数过时；README 安装示例仍为 0.7.4（发布时需同步）**

实测 450 tests / 9 suites / 449 pass / 1 known fail；README 安装示例仍为 `@0.7.4`（0.7.5 尚未发布时是对的，属发布清单事项）。本次事故没有 `docs/relay/INCIDENT_*.md` 报告（可选，CHANGELOG 已有时间线）。

### 已核实

- `npm test`：450 tests / 9 suites / 449 pass / 1 fail（唯一失败为 `test/packaging.test.mjs` hygiene，8 条发现全在未跟踪交接材料，改动前即存在）；`npm run check` exit 1（同上）；`git diff --check` exit 0。
- 版本一致性：`package.json` / `index.js` 均为 0.7.5，CHANGELOG `[0.7.5] - 2026-12-22` 在 `[Unreleased]` 之下。
- 数字：`min(409,600, 380,928) = 380,928`；`430,000 − 380,928 = 49,072`；预算 `446,464`；`maxTokens` 降为 32768 时 `479,232`。
- 真实后端路径（安装版 asar `dsh-compaction-basic/src/index.ts`）：`agent/pre-step`（191–228）模型切换分支直调 `compactPressure`（202），否则每步调 `compactIfNeeded('pressure')`（217）；`compactIfNeeded`（322–343）无 header / 目标时 `null`（328），`pressure` 转 `compactPressure`（331），`context-overflow` 先 `pruneSession`（333）再 `compactRegion`（337）；`compactPressure`（346–401）阈值不足 `null`（372）。三条路径都经 `this.` 命中实例上的 wrapper；全量扫描只有 `dsh-compaction-basic` 与手动 `dsh-command-compact`（`compactNow` 直接调 `compactSurfaceRegion`）调用这些方法，手动 `/compact` 不被拦；`dsh-compaction-image-offload` 不构成第四条自动路径。模型切换路径的 catch（204–213）把异常包装成 `MODEL_SWITCH_COMPACTION_FAILED`，步间压力路径（219–226）告警继续，溢出路径（254–277）保留原错误。
- Cordis：`createTraceable` 的 set/get 与 `withProps` shadow 语义核实；`reflect.ts` 的 `notify` + `fiber._refresh` 证明引擎替换会先 `_unload` 再 `_reload`；旧 disposer 晚到受 `restores.splice(0)` 与 `engine[COMPACTION_WRAP] === record` 双重保护。配置对象被 deepFreeze，引擎实例未冻结。
- 配置兼容：`applyConfig()` 始终以 `sanitizeConfig(rawConfig()).config` 生成 `current`；缺 `compaction` 的 0.7.4 旧 patch 由 `validateCompaction` 补默认 `{ block: true }`。面板 `DEFAULTS` / `configOf` 覆盖默认值，`EDIT_GROUPS` / `payloadOf` 已接线。
- `isSubagentHeader` 对 `side` / `rewind` / 带 `parentSession` 的历史 fork 都返回 true（测试锁定该语义）。
- 文档一致性：zh/en README、DETAIL、policy、CHANGELOG 对三条路径、380,928、49k、446,464、`compaction_blocked` 字段、`relay_status.compaction` 形状、手动 `/compact` 例外均与代码一致。

```yaml
verdict: NEEDS_FIX
p0: 0
p1: 3
p2: 5
reviewed_files:
  - path: index.js
    sha256: 886cd2634b6fdab47214f452e6403113bf4f598e8a7749ec424950bbd2def8af
  - path: src/config.js
    sha256: d5b9312568a277ea5772a883c9c7e169dd9854251d26e4b1ad34c2749048051f
  - path: src/stats.js
    sha256: e7d565e96669ecfc55df03e2bda3f04dc76020a1c4c77b1a74873f20c1c0d9d3
  - path: client.js
    sha256: 138fab252ed5d6d4d2a63dbe95e0488d0e7a2ea50ae409a240d4fe906df21788
  - path: test/compaction.test.mjs
    sha256: 3b20754c3c7fd15505a8b05a2eec29a0d06cab46dbefd893782b91b536d3f47f
  - path: package.json
    sha256: 69aa7645c5dd7b086b19de37437605ef240f423feac73ce4a9fb84dfe3e76902
  - path: CHANGELOG.md
    sha256: 8cd10925c360010b361480e7861008006726959317a457b68d480894503a5eb1
```

## R2（2026-12-22 19:58 +08:00）

绑定（复核方复核时的文件 sha256）：

```
a861bef8c0c282e32840e8c0ad6f3dbe2ca44bcd778237aa076a276f75947d43  index.js
d5b9312568a277ea5772a883c9c7e169dd9854251d26e4b1ad34c2749048051f  src/config.js
fede2e47494180c2060a5e7d095c0fff1f1d435ad205570e06cb414b3bdf08e8  src/stats.js
b676e547001b4fd67769446b3288d3ac6eb0ac7fd71dd4354ab60f9b17653e13  src/protocol.js
138fab252ed5d6d4d2a63dbe95e0488d0e7a2ea50ae409a240d4fe906df21788  client.js
f9071a5484ae4040ef407a43469a0609aafea4471d06a21174290e37fe4e55cd  test/compaction.test.mjs
b67cfb2f9c02263d90f4a5fd4c5fe2998bfa1373c3354105d5eac575840cd436  test/helpers.mjs
69aa7645c5dd7b086b19de37437605ef240f423feac73ce4a9fb84dfe3e76902  package.json
b8091723a6761c44e7703166474f0c1402b1fcc476d9c1a9dc38555ae55e0d45  CHANGELOG.md
8b28b004e0666cf5cdaf72110f692fd19008cb595ecc4b421a16f2bc9f99fd71  README.md
f5f50cbfeec5dab63a858a1d889e40cf68b70dbf2888b49956bf7c3682f3f649  README.en.md
637742253014252c04d995db32cd8c543c47e47e3a0d5fad3203d5ec3fd6940c  docs/DETAIL.md
48bbda1a398222c3847fa4aa6cd445bf656f7ce629c543b604d7e52a01d68d71  docs/SESSION_RELAY_POLICY_2b9998bd.md
```

### 结论

verdict: NEEDS_FIX（P0 0 / P1 2 / P2 4；P1 = 新1（兼 R1 P1-1 残余）+ 新2（R1 P1-3 残余），P2 = 新3–新6；R1 的 P1-2 与 P2-6/7/8 已闭环，P2-4/5 按文档化范围说明延后）

### R1 逐项

| 编号 | 状态 | 证据 |
|---|---|---|
| P1-1 | PARTIAL | 门控已落地：低压力首步 / 低压力模型切换原样放行、不写行；但比较量用的是 `pressureOf`（`contextPressure().pressureTokens`），不是后端真正比较的 `meter.measure(session, header).totalTokens`（`dsh-compaction-basic/src/index.ts:355,372`）——仍会在 DSH 不会压缩时记行，并在真正跨越阈值那一步漏到 sink 误记为 `region`。残余即新1。 |
| P1-2 | CLOSED | `recordCompactionBlocked` 的 `stats.has` / `stats.append` 已包 try/catch、告警一次、block 仍返回 `null`；测试让 `append`/`has` 抛错，断言不 reject、后端 0 次调用、告警一次。 |
| P1-3 | PARTIAL | 预算读取、`relayLine = min(hard, budget)`、通知加句、`relay_due` 行字段、`relay_status.budget`/`/state.budget` 都已实现并有经 `preStep` 的端到端测试；但触发量仍是上次成功请求的 prompt，封顶线恰好落在预算处，handoff 那一步的请求本身仍可能超预算。残余即新2。 |
| P2-4 | DEFERRED | 仍沿用 `isSubagentHeader`；`side`/`rewind`/带 `parentSession` 的历史 fork 例外已文档化。可接受；但「关闭 `excludeSubagents`」会连真正的 worker 子代理一并纳入，用户确认仍值得做。 |
| P2-5 | DEFERRED | 未加引用计数；单挂载假定已文档化。可接受。 |
| P2-6 | CLOSED | `unwrapTraceable` 与 cordis `symbols.original` 一致；`Object.defineProperty` 包装并按原描述符还原；冻结引擎告警一次 + 如实 `engine:false`；缺 `compactPressure` 告警一次。 |
| P2-7 | CLOSED | 新增 24 条测试；不足：代理用例即使不解包也能过；手动路径用例只断言 fake 的 `compactNow` 未被包；缺「`measure` 与 `pressureTokens` 不一致」用例，见新1。 |
| P2-8 | CLOSED | CHANGELOG 测试计数已改为 462/461/1；README 安装示例仍 `@0.7.4` 属发布步骤。 |

### 新发现

**1. [P1] 守卫的阈值复算用错了「压力」口径：`contextPressure().pressureTokens` ≠ 后端 `measure(session, header).totalTokens`，导致模型切换/故障转移在阈值附近失败，并把首次拦截误记为 `region`**

`pressureOf` 是「上一次成功请求的 prompt 侧用量」——不含那次回答的 output，也不含本步新入队的输入/工具结果；而 DSH 的 `compactPressure` 比较的是 `measure(session, header).totalTokens`：同一 header 时 `measure` = usage（含 output）+ 自 anchor 以来的 surface 增量，必然 ≥ pressureTokens；模型切换时 `switched` header 与 anchor header 不等，`measure` 退回启发式。后果 A（跨越步）：`pressureTokens < threshold ≤ measure` 时入口判「未到线」→ 放行原方法 → 后端调用 `this.compactRegion` → 被 sink 拦成 `null` → `compactPressure` 的重试循环后抛 `compaction still above threshold after 2 compaction attempts`；步间路径被 pre-step catch 吞成告警，但模型切换路径会包装成 **`MODEL_SWITCH_COMPACTION_FAILED`**——这是本次修复引入的回归。同时台账先落一条 `region`、下一步才落 `pressure`。后果 B（过拦）：`pressureTokens ≥ threshold > measure` → 守卫返回 `null` 并记行，而后端原本会返回 `null`。已实测（`pressureTokens=370k / measure=390k`）：两者都以 `compaction still above threshold…` 拒绝，且只落 `[{"trigger":"region"}]`；反向守卫返回 `null`、后端 0 次调用、却落 `pressure` 行。
修复：`wouldBackendCompact` 改用 `ctx.tokenMeter.measure(agent.session, header).totalTokens`；补两条回归。

**2. [P1]（R1 P1-3 残余）预算封顶以「上次请求的 prompt」为触发量，封顶线落在预算本身，handoff 请求仍会超预算**

`pressureTokens` 是最近一次成功请求的 prompt；若供应商按「prompt + max_tokens ≤ 窗口 才接受」，成功请求的 prompt 必然 ≤ 446,464，封顶线只会在「上次请求恰好用满预算」时成立；而带 `relay_due` 的下一步请求 prompt = 上次 prompt + 上次输出 + 本步输入 + 通知本身，必然超过 446,464 → 仍被拒。测试里的 `pressure: 447_000` 在「成功请求之后」不可达。
修复：比较量改用 `contextPressure().projectedTokens` 或 `ctx.tokenMeter.measure(agent.session, header).totalTokens`；补用例。

**3. [P2] `budgetFinding` 是挂载级、只增不清；`relay_status.state` / `thresholdTokens` 不认封顶线；相等边界两处口径相反**

同一挂载里先跑过一个 447k 命中会话后，一个预算完全够用的会话调用 `relay_status` 仍得到同样的 `budget`；`relay_status.state` 按未封顶的硬线算（447k 时为 `SOFT`）；`budgetFindingOf` 用 `>=`、`relayLineOf` 用 `<`，预算 == 硬线时口径不一致。
修复：预算在 `relay_status` 里按 agent 现算；`state` 用生效线；相等边界统一。

**4. [P2] 面板对 `compaction_blocked` 的渲染永远显示「（—）」，且 `region` 没有本地化标签**

台账从不写 `meta.method`，文案里的 `{method}` 永远是 `—`；`region` 行没有 `compactionTrigger.region` 词条。

**5. [P2] 文档/注释与新语义不一致（含「每会话 × 触发 × 入口」残留、未用常量）**

README zh/en 的「每会话 × 触发 × 入口」残留；`index.js` 注释仍写「the row is written when the blocked chain actually reaches `compactRegion`」；`COMPACT_SPEC_DEFAULTS` 从未被引用。

**6. [P2] 容量未知 / 压力未知的边界语义：会记「拦截」行并吞掉 DSH 的配置告警；`resolveModelInfo` 未传 signal 且每步重复调用**

修复：容量/压力不可知时仍拦截但 `meta.unverified: true`；透传 signal 并做短 TTL 缓存。

### 已核实

- `npm test` → 462 tests / 9 suites / 461 pass / 1 fail（已知 hygiene）；`git diff --check` exit 0。
- 后端公式对照：`reservedCompletionTokens`、`resolveTargetPolicy`、`floor(min(window × ratio, window − reserved − headroom))` 与 wrapper 一致；唯一实质分歧是测量量。
- 首步（无 `requestHeader`）：不拦、不记行，行为正确。
- `compactRegion` 签名确认 `(start, end, agent, signal)`，wrapper 取 `args[2]` 正确；全量扫描 asar 源码，手动 `/compact` 不被拦。
- Cordis 代理：`symbols.original` 一致，`unwrapTraceable` 能拿到实例。

```yaml
verdict: NEEDS_FIX
p0: 0
p1: 2
p2: 4
r1:
  P1-1: PARTIAL
  P1-2: CLOSED
  P1-3: PARTIAL
  P2-4: DEFERRED
  P2-5: DEFERRED
  P2-6: CLOSED
  P2-7: CLOSED
  P2-8: CLOSED
reviewed_files:
  - path: index.js
    sha256: a861bef8c0c282e32840e8c0ad6f3dbe2ca44bcd778237aa076a276f75947d43
  - path: src/config.js
    sha256: d5b9312568a277ea5772a883c9c7e169dd9854251d26e4b1ad34c2749048051f
  - path: src/stats.js
    sha256: fede2e47494180c2060a5e7d095c0fff1f1d435ad205570e06cb414b3bdf08e8
  - path: src/protocol.js
    sha256: b676e547001b4fd67769446b3288d3ac6eb0ac7fd71dd4354ab60f9b17653e13
  - path: client.js
    sha256: 138fab252ed5d6d4d2a63dbe95e0488d0e7a2ea50ae409a240d4fe906df21788
  - path: test/compaction.test.mjs
    sha256: f9071a5484ae4040ef407a43469a0609aafea4471d06a21174290e37fe4e55cd
  - path: test/helpers.mjs
    sha256: b67cfb2f9c02263d90f4a5fd4c5fe2998bfa1373c3354105d5eac575840cd436
  - path: package.json
    sha256: 69aa7645c5dd7b086b19de37437605ef240f423feac73ce4a9fb84dfe3e76902
  - path: CHANGELOG.md
    sha256: b8091723a6761c44e7703166474f0c1402b1fcc476d9c1a9dc38555ae55e0d45
  - path: README.md
    sha256: 8b28b004e0666cf5cdaf72110f692fd19008cb595ecc4b421a16f2bc9f99fd71
  - path: README.en.md
    sha256: f5f50cbfeec5dab63a858a1d889e40cf68b70dbf2888b49956bf7c3682f3f649
  - path: docs/DETAIL.md
    sha256: 637742253014252c04d995db32cd8c543c47e47e3a0d5fad3203d5ec3fd6940c
  - path: docs/SESSION_RELAY_POLICY_2b9998bd.md
    sha256: 48bbda1a398222c3847fa4aa6cd445bf656f7ce629c543b604d7e52a01d68d71
```

## R3（2026-12-22 20:52–21:02 +08:00）— 未能取得复核方回执

R3 两次派发 `ollama/deepseek-v4.1-flash:1214`（`flash-review-r3` → `TRANSPORT`，重试 `flash-review-r3b` → `TIMEOUT`）均在结束前失败，没有回执；按工作区「自动开启失败先重试一次，仍失败才报告」的口径，不再第三次派发，三轮上限已到。

lead 对 R2 六项逐条自验（只读脚本，仓库未改；脚本与输出见 CHANGELOG「R3」条）：R2 六项全部按预期关闭。**R3 的结论是 lead 自验，不是复核方放行**；发布前如需独立复核方签字，可再派一轮。
