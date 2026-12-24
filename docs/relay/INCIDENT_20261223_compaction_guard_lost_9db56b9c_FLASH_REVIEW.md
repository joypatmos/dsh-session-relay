# 复核回执：禁止压缩拦截器自愈修复（session-9db56b9c… 事故，2026-12-23）

> 复核方：ollama / `deepseek-v4.1-flash:1214`（只读子代理）。被审对象：工作树未提交改动（17 个已跟踪文件 + 新增 `test/compaction-cordis.test.mjs`、`test/vendor/`），不含 `docs/relay/*`。
> 指纹算法：`{ git diff HEAD -- . ':(exclude)docs/relay'; for f in <sorted untracked, non-docs/relay>: echo "== $f"; cat "$f"; } | shasum -a 256`。

## 第 1 轮 — CHANGES_REQUESTED（P0=1，P1=2，P2=6，P3=3）

`diff_sha256: 6d464c0d5771d758b4d39e6345a33b61eb1c3532d09ff6079392a2da6740b54e`（与 lead 独立计算一致）。

| 级别 | 发现 | lead 处置 |
| --- | --- | --- |
| P0 | 自愈在生产监听顺序里来得太晚：`healCompactionGuard` 在本插件的 `agent/pre-step` 监听器里，而 compaction-basic 的同名监听器注册更早、先执行；丢失后的第一步仍会被宿主先压缩且无 `compaction_blocked` 行。复核方用真实 cordis 复现（引擎先装、销毁 inject 子 fiber、390k 一步 → 原方法被调用后才装上）。README/CHANGELOG/DETAIL 声称「引擎钩子看到的是已包装方法」不实；用例 6 先装 relay 掩盖了顺序 | **采纳**。cordis 4.2.0 `on(name, listener, true)` 支持 prepend：注册只做自愈的 `agent/pre-step` 监听器排到最前；补「引擎先装 + 丢失 + 390k」生产顺序用例；修正文档 |
| P1 | 面板概览 `engine: false — <lastError ?? inject>`：丢失后 `lastError` 为 null、`inject` 仍为 `called`，显示无意义的「called」 | **采纳**。改为 `lastError ?? lostReason ?? inject` |
| P1 | 溢出恢复路径：DSH 在 `agent/request-error`（context overflow）也会自动压缩，且其监听器更早；丢失后可能在自愈前溢出压缩 | **采纳**。同样注册 prepend 的只做自愈的 `agent/request-error` 钩子并补用例 |
| P2 | `lost` 行总是全局（无 agent），按会话的 `compactionGuardLost` 永远为 0 而文档承诺有值 | **采纳**。从按会话投影与文档中移除，保留全局计数与按会话的 `compactionGuardFailed` |
| P2 | 丢失/失败时 `detail.level` 未清空 | **采纳**。`markLost` 置 null |
| P2 | inject 回调重跑时若新包装失败，会把已装上的 `engine` 直接置 false 而无 `lost` 行 | **采纳**。改走 `markLost('inject-reload')` |
| P2 | inject 清理先 `restore()` 再 `markLost` 且无 try/finally；`restore()` 末尾 `delete` 在随后被冻结的引擎上会抛错 → `engine` 卡在 true、无 `lost` 行 | **采纳**。try/finally；`delete` 包 try/catch |
| P2 | inject 回调在直接 `dispose()` 后不检查 `disposed` | **采纳**。回调开头 `if (disposed) return` |
| P2 | FakeEngine 的 pre-step 钩子写成 `result ?? next()` 与 DSH（总是 `next()`）不符；缺引擎先装的丢失用例 | **采纳**（并入 P0 用例） |
| P3 | `detail.failed` 浅拷贝 | 不改（元素为不可变记录） |
| P3 | 注释说 `markLost` 在 `restore()` 之前，代码相反 | **采纳**。注释改为与代码一致 |
| P3 | `engine` 布尔不校验活动服务实例（`reflect.set` 换值后会包在陈旧实例上） | **采纳**。记录 `record.target`，已装上时每步核对 `ctx.get('compaction')` 的实例，不同则 `markLost('service-replaced')` 后重包 |

复核方自测：`npm test` 482/482；`npm run check` syntax/tests/package/hygiene 全 PASS、hygiene 142 文件 0 发现；`npm pack --dry-run` 26 文件、不含 `test/vendor`；vendored 文件哈希与已安装 DSH 0.3.0-rc.2 一致。

## 第 2 轮 — READY（P0=0，P1=0，P2=0，P3=3）

`diff_sha256: 289db145589ff2559f2d7e8d3b63d88f7fe8963d9c04f06dd4ef7e53494cbc35`（与 lead 独立计算一致；复核方在跑完测试后重算未变，未改任何文件）。

第一轮 13 条逐条核验：**12 条 RESOLVED**（P0 prepend 钩子 `index.js:1600–1608` / `1968–1976` 透明 `next()` 一次；生产顺序用例 `test/compaction-cordis.test.mjs:364–385` 与 `396–434`；面板 `lastError ?? lostReason ?? inject`；`markLost` 清 `level`/`record`；inject 回调 `disposed` 与 `inject-reload`；清理 try/finally 与受保护的 `delete`；按会话 `compactionGuardLost` 移除；FakeEngine 钩子总是 `next()`；stale-target 核对不能成环或抛入宿主钩子），**1 条按约定不改**（`detail.failed` 浅拷贝，元素不可变）。稳态成本：已装上时每步两次 `ctx.get`（prepend + 主监听器回退），无台账噪音。文档与代码一致。

新发现（均 P3）：

| 发现 | lead 处置 |
| --- | --- |
| `agent/request-error` 路径自愈时 `armed` 行的 `trigger` 写死为 `pre-step`（行为正确、标签不准） | **采纳**。`healCompactionGuard(agent, trigger)`，用例 8 断言 `request-error`，文档补 trigger 列表 |
| `test/compaction-cordis.test.mjs` 头注释仍写「six cases」 | **采纳** |
| CHANGELOG 说 `failed` 行「每挂载每种原因只写一行」，实际是每会话 × 原因一行、每挂载 × 原因告警一次 | **采纳** |

复核方自测：`npm test` 486/486；`npm run check` 全 PASS、hygiene 143 文件 0 发现。

## 第 3 轮 — P3 收尾

三条 P3 由 k3.2-flash 修正（`healCompactionGuard(agent, trigger)`：`agent/request-error` 钩子记 `trigger: 'request-error'`，用例 8 断言，文档补 trigger 列表；测试头注释改为八个用例；CHANGELOG 去重文案）。lead 逐行核对并重跑全量门禁：`npm test` 486/486、`npm run check` OK。指纹 `795935112190318d1f58d630842d62cd9b93c264b9a5a6bb9ca6e480a81d37c5`（相对 READY 轮只有标签 / 注释 / 文案改动，不再触发第四轮复核）。本地提交 `569a477`。

## 重挂载后的根因修正与第 4–5 轮（12-24 07:17 起）

用户批准重挂载（`include:session-relay` 禁用→启用）后，新代码的诊断字段第一次把线上真相说出来：`relay_status.compaction.detail = { inject:'pending', attempts:0, lastError:'engine-unavailable' }`，
台账 `compaction_guard#failed#…#engine-unavailable (inject: pending)`；插件管理器 `include:compaction-basic enabled:false`。
**结构性根因**：DSH 0.3.0-rc.2 的 web-app composition 禁用宿主平面 `compaction-basic`，把压缩栈挂在每个 agent preset 的 `isolate: {compaction: true}` 域里；
relay 在宿主平面看不见该服务（inject fiber 永远 PENDING、`ctx.get` 为空）。真实 cordis 隔离域复现与线上逐字一致；
`agent.ctx.get('compaction')` 能解析域内引擎（cordis `reflect.get` 经 traceable tracker 用访问点 ctx 的隔离键）。

- **第 4 轮（k3.2-flash）**：按实例包装——`healCompactionGuard` 先经 `agent.ctx.get('compaction')` 解析该 agent 所在域的引擎，再退到宿主平面；
  `wrapped` WeakMap + `liveInstances`，`engines` 计数，`armed{trigger, meta.realm:'agent'|'host'}`，决策规则的 `compactionEnforcedFor(agent)` 按 agent 实例计算；
  新增真实 cordis 隔离域用例（域内引擎 + DSH 式钩子先装、relay 宿主平面、inject PENDING、390k 被拦、第二个域各装一份 `engines === 2`）。487/487、check OK。
  lead 独立探针（隔离域结构）确认 pre-step 后 `engine:true, engines:1, healed:1`，域内引擎出现 own 包装。
- **第 5 轮（lead 探针发现 P3）**：agent 域装上后 `healHostCompaction` 落空把 `lastError` 写成 `engine-unavailable`，面板同时显示 engine:true 与错误。
  修正：`detail.lastError` 只在 `reportHealFailed`（受守卫保护却未受保护的会话）赋值，宿主平面结果拆到 `detail.host`（`inject-pending | armed | engine-unavailable | null`）；
  面板 `engine: true (engines: N)`。487/487、check OK。指纹 `4ca318df760524c88031095665b1b3cb518c729f33e73480b5c2174c20051156`。

## 第 3 轮复核（终审，绑定 4ca318df…）— READY（P0=0，P1=0，P2=2，P3=3）

`diff_sha256: 4ca318df760524c88031095665b1b3cb518c729f33e73480b5c2174c20051156`（与 lead 一致；复核方未改任何文件）。

按实例簿记（`isInstanceWrapped` 四表核对、`forgetInstance` 拒绝不匹配记录、inject 清理核对记录身份、dispose 全量还原）、解析路径（try/catch、无 ctx 的假 agent 退到宿主平面、已装上时每步一次 `agent.ctx.get` 即返回、无台账行）、`lastError`/`detail.host` 语义、prepend 顺序与透明性、`internal/service` 钩子只影响宿主平面（vendored cordis `ReflectService.notify` 按隔离域过滤）、隔离域用例的真实性（域内挂引擎、宿主不可见、inject fiber state 0、390k 原方法未运行、第二个域首次步才装）——均核验通过。

| 级别 | 发现 | 处置 |
| --- | --- | --- |
| P2-1 | 生产布局下（域内引擎存在但不可包装、宿主平面为空）`healHostCompaction` 把共享的 `lastWrapFailure` 覆盖成 `engine-unavailable`，`failed` 行与告警丢失真实的逐方法失败原因 | **采纳，交 handoff 新会话第 1 件事**：按 agent 尝试单独捕获原因（`ensureCompactionWrap` 返回 `{ ok, reason }`），宿主探针不得改写；补「域内引擎被冻结 + 宿主为空」用例 |
| P2-2 | preset 域换引擎后旧实例永不遗忘（仍在 `liveInstances`/`liveWraps`，直到 dispose）：持有旧引擎对象、`engines` 无界增长、新实例包装失败时 `engine` 仍为 true | **采纳，交 handoff**：按 agent（WeakMap）记住上次实例，变化时 `markLost('service-replaced', realm:'agent')` 并遗忘旧实例；补域替换用例 |
| P3-3 | 每个新域首次装上都 `healed++`，与文档「丢失后的恢复」定义不符 | 采纳，交 handoff |
| P3-4 | `armed` 行可能携带上一步的 `meta.error` | 采纳，交 handoff（记 `armed` 前先清 `lastError`，或 `armed` 行不带 `error`） |
| P3-5 | 文档仍称已装上时每步核对实例并 `service-replaced`（实际仅宿主平面）；事故报告 §5 让读者看 `detail.lastError`，而隔离域布局下应看 `detail.host` | 采纳，交 handoff |

复核方自测：`npm test` 487/487；`npm run check` 全 PASS、hygiene 143 文件 0 发现。

## 第 4 轮复核（绑定 commit 8f2e6c5）— READY（P0=0，P1=0，P2=2 遗留，P3=4）

被审：`8f2e6c5`——`resolveAgentEngine(agent)` 三级解析：(a) `ctx.get('agentPresets', false).serviceFor(agent, 'compaction')`（校验提供者 fiber ACTIVE + 至少一个压缩方法）→ (b) `agent.ctx.get('compaction')` → (c) 宿主平面；`meta.realm` / `detail.realm` = `preset | agent | host`；vendored `@deepseek-ai/dsh-scope`，测试复刻真实拓扑（`createScope` + `bindScopeParent`，引擎在 preset 子树的 `isolate('compaction')` realm 内，fake `agentPresets` 按 DSH 原样实现 `generationFor` / `serviceFor` / `serviceForMount` / `withinFiber`）。

复核方核验：**拦截器能在真实 DSH 上就位**——`agent.ctx` 由 `createScope(loopCtx, this)` 产生并经 `bindScopeParent` 绑定，`generationFor(agent.ctx)` 能解析，`serviceFor` 找到 preset 域内引擎；`agentPresets` 是宿主平面服务且在 web-app bundle 中启用。用真实 cordis 探针证实：`ctx.get('agentPresets').serviceFor` 返回 traceable 代理、`unwrapTraceable`（index.js:1637）正确解包；prepend 的自愈钩子在作用域分发下先于 preset 引擎自己的 pre-step 钩子执行。

遗留（R3 已有，交 handoff §3）：P2-1 共享 `lastWrapFailure` 被宿主探针覆盖；P2-2 preset 换引擎后旧实例永不遗忘。P3×4 含 `healed` 首次附着递增、`armed` 行携带旧 `error`、文档表述、行号漂移。

复核方自测：`npm test` 489/489；`npm run check` OK。

```yaml
verdict: READY
p0: 0
p1: 0
p2: 2
commit: 8f2e6c5
```

## 上线记录（12-24）

- 07:17 用户批准重挂载 → 第 3 轮代码，诊断出 `inject:'pending'` / `engine-unavailable`（结构性根因）。
- 07:33:34 用户改配置（阈值 380k/400k/430k）触发重挂载 → 第 5 轮代码，线上证伪 `agent.ctx.get` 路径（`attempts:0`）。
- **07:54 用户批准重挂载 → `8f2e6c5` 在线上**：`relay_status.compaction = { engine:true, engines:1, methods:[compactIfNeeded, compactPressure, compactRegion], detail:{ realm:'preset', inject:'pending', host:'engine-unavailable', lastError:null, healed:1 } }`，
  台账 `compaction_guard{ state:'armed', trigger:'pre-step', realm:'preset' }`（07:54:01），无 `lost` 行；本会话决策规则第 5 条自此渲染为「DSH 的自动压缩已被插件拦截」。
  **待观察**：matched 会话首次到线时出现 `compaction_blocked`（而非新的 `compaction/start`）与 `relay_due`——这是修复的最终验证。

