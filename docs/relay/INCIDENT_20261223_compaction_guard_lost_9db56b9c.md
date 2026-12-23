# 事故报告：禁止压缩拦截器静默失效，session-9db56b9c… 第 4 次被自动压缩（2026-12-23）

> 工作区：`the-problem-of-pain-v2-ds`（插件规则 `legacy-project`）。报告写于 2026-12-23 深夜，时区 Asia/Shanghai。
> 证据：会话日志 `session.v4.jsonl.zstd`（zstd 解码后 5882 行）、插件台账 `~/.dsh/session-relay/events.jsonl`、
> 会话里注入的每回合决策规则文案（第 5 条编码了 `compactionWrap.engine` 的实时值）、`relay_status` 实测、
> 安装版 DSH 0.3.0-rc.2 的 `@deepseek-ai/cordis` 4.2.0 源码（`src/fiber.ts` / `src/reflect.ts` / `src/utils.ts`）与
> `@deepseek-ai/dsh-compaction-basic` 源码，以及用真实 cordis + 同形引擎 + 本插件 `mount()` 做的受控复现（七种加载/重挂载场景）。
> 用户描述：「session-9db56b9c… 为什么又压缩了，而没有 handoff？插件功能故障吗？」

## 1. 结论

**是插件故障，且是设计缺陷而不是偶发。** 0.7.5 的「禁止压缩」拦截器靠一个 cordis 子 fiber
（`ctx.inject(['compaction'], …)`）把包装装到宿主压缩引擎上；cordis 4.2.0 规定**子 fiber 回调只要抛错一次就永久 FAILED**
（`_reload` 写入 `_error`，`_setEpoch` 对 `_error` 直接返回，不再重试），而父插件的其余部分照常运行——
`relay_status`、面板、接力提醒全部正常，唯独拦截器静默死亡。它没有任何自愈路径，失败也不落任何台账行；
`relay_status` 只报 `engine: false`，决策规则第 5 条更把它说成「当前宿主未接入压缩引擎」，**把插件的故障归咎于宿主**。

- **实证**：会话日志里每回合注入的决策规则文案显示，`engine` 在 12-23 **08:17–08:50 为 true**（包装曾在真实引擎上成功落地），
  **08:57 起永远为 false**，直到 22:30 第 4 次压缩、直到本报告写成时（22:39）。DSH 进程自 12-16 12:40 起未重启，
  期间 0.7.5 迭代至少重挂载过两次（`relay_status` 已含 09:06 提交才有的 `budget.reserve` 字段），**没有一次重新装上**。
- **后果**：台账里 `compaction_blocked` 行为零、`statsSummary.compactionBlocked: 0`；该会话 12-22 以来被 DSH 自动压缩 4 次
  （turn 21 / 39 / 67 / 88），第 4 次 12-23 22:30:33 遮蔽 seq 4498–5112、126,787 tokens，压力落回约 136k；
  450k 硬线从未到达，`relay_due` 全局最后一次触发是 12-15。
- **08:57 的具体触发点不可证**：DSH Desktop 不把宿主日志落盘，`safeWarn` 的告警无处可查；用真实 cordis 复现的七种场景
  （引擎先装/后装/异步 init/正常重挂/风暴重挂/双重重挂）包装都能落地——说明触发点是宿主当时的瞬态状态，而不是包装逻辑本身。
  但**无论触发点是什么，设计上「一次失败即永久失效且不可见」都必须修**；修复同时带诊断，下次再丢能在 `relay_status` 里直接看到原因。
- 第 1–3 次压缩（12-22 11:43 / 18:44、12-23 11:27）发生在拦截代码写入或重挂载之前，属预期；第 4 次是本事故。

## 2. 时间线

| 时刻 (+08) | 事件 | 证据 |
| --- | --- | --- |
| 12-22 11:43:00 | **压缩 #1**（turn 21），遮蔽 seq 12–909，169,567 tokens | 会话日志 seq 1572–1575；拦截代码尚未存在（2352da2 于 21:23 提交） |
| 12-22 18:44:23 | **压缩 #2**（turn 39），遮蔽 seq 1574–2323，151,071 tokens | seq 2994–2997 |
| 12-23 08:17:44 – 08:50:40 | 决策规则第 5 条文案为「DSH 的自动压缩已被插件拦截」→ `engine = true`，包装在真实引擎上落地 | seq 4003 / 4055 / 4106 / 4163 / 4201 |
| 12-23 08:57:10 | 文案变为「当前宿主未接入压缩引擎」→ `engine = false`，此后**再未恢复** | seq 4248 起直到 seq 5880（22:39） |
| 12-23 09:06 / 09:17 | 0.7.5 迭代提交 a291a33 / 8e0b06b；`index.js` 09:15 落盘；之后至少一次重挂载（`relay_status.budget.reserve` 存在） | git log；`relay_status` 实测 |
| 12-23 11:27:49 | **压缩 #3**（turn 67），遮蔽 seq 2996–3840，134,116 tokens | seq 4496–4499 |
| 12-23 22:30:33 | **压缩 #4**（turn 88），遮蔽 seq 4498–5112，126,787 tokens——用户看到的「又压缩了」 | seq 5756–5759 |
| 12-23 22:37 | 用户报告；`relay_status`：`compaction {block:true, engine:false, methods:[]}`，`compactionBlocked: 0` | 本会话 |

## 3. 为什么会静默失效

`index.js` 1344–1362 行：

```js
if (typeof ctx.inject === 'function') {
  ctx.inject(['compaction'], (cCtx) => {
    const record = wrapCompaction(cCtx.compaction)
    compactionWrap.engine = record !== null
    ...
    cCtx.effect(() => () => { record.restore(); ...; compactionWrap.engine = false })
  })
}
```

cordis 4.2.0（`@deepseek-ai/cordis/src/fiber.ts`）的三条事实叠加成了陷阱：

1. `_reload()`（703–732 行）：回调抛错 → `this.ctx.logger.error(reason)` → `_error = reason`、`_runner.epoch = INACTIVE`。
2. `_setEpoch()`（652–668 行）：`if (this._error) return`——FAILED 的 fiber **只有 `update()` 能救**，而 `ctx.inject` 创建的子 fiber 没人对它调 `update()`。
   服务重载的 `notify()` 对它无效。
3. 父 fiber 不受影响：`mount()` 的其余注册（工具、监听、面板路由）早已完成，`relay_status` 继续工作。

同时排查过的其他可能，均被排除：

- **`ctx.inject` 整体失效？** 否：`webServer` 用同一模式，面板路由 `/api/dsh-session-relay/*` 实测返回 401（已注册、需鉴权）而非 404。
- **cordis traceable 代理导致包装落不到实例？** 否：`symbols.original = Symbol.for('cordis.original')` 与插件一致，`proxy[cordis.original]` 就是真实例；
  真实 `BasicCompactionEngine` 的 `compactIfNeeded` / `compactPressure` / `compactRegion` 都在原型上、实例未冻结；
  受控复现（真实 cordis + 同形引擎 + 本插件 `mount()`）七种场景包装全部落地，实例上出现三个 own 属性。
- **服务隔离？** 否：loader 只对声明了 `isolate:` 的条目重键服务，relay 条目没有；`locate()` 沿 isolate 表原型链解析到同一 key。
- **DSH 拦截 `internal/get` 或冻结服务实例？** 否：扫描全部 `@deepseek-ai/*` 包，`internal/get` 只在 cordis 自身出现；
  `Object.freeze` 只用于 manifest / UI 常量。
- **代码回归？** 否：6151383（08:17 时运行的版本）与 HEAD 之间，inject/unwrap/replace 的机制一行未改，改动都在包装函数体内的判定逻辑。

因此 08:57 的触发点只能是当时宿主的瞬态（例如重挂载风暴中引擎 fiber 的瞬时不 ACTIVE，使回调里 `cCtx.effect` 的 `assertActive` 抛错，
或回调里某次读取抛错）——磁盘上没有能区分它们的记录。这也正是要修的点：**拦截器的生死不该取决于一次不可重试、不可见的回调**。

## 4. 修复（本仓库，未发布版本）

| 改动 | 位置 |
| --- | --- |
| **自愈**：`ensureCompactionWrap()` 用 `ctx.get('compaction', false)` 直接读引擎并包装（不经 `locate()` 的 inject 校验，服务隔离也不怕）；每个 `agent/pre-step` 监听器开头（`healCompactionGuard`，在 `await next()` 之前）以及 cordis 的 `internal/service`（compaction 变更）事件都会在 `engine` 为 false 时重试——一次失败的 inject fiber 不再是终局。inject 回调改为永不抛出（cordis 不会把它标成 FAILED），失败原因记入 `detail` | `index.js` |
| **可见**：`compactionWrap.detail`（`inject` 状态、`attempts`、`lastAt`、`lastError`、`level`、逐方法 `failed`、`healed`、`lostAt` / `lostReason`）随 `relay_status.compaction.detail` 暴露，面板概览页显示 `engine: false — <原因>`；新增台账行 `compaction_guard`：`armed{trigger: inject \| internal/service \| pre-step}`、`lost{reason: inject-cleanup \| service-unset \| dispose}`、`failed{reason}`（按会话×原因去重）；`statsSummary.compactionGuardLost` / `compactionGuardFailed` 计数 | `index.js`、`src/stats.js`、`client.js` |
| **措辞**：拦截未就位时决策规则第 5 条改为「插件设置已开启拦截，拦截器正在自动重接」，不再归咎宿主 | `src/protocol.js` |
| **真实 cordis 回归测试**：vendor `@deepseek-ai/cordis` 4.2.0 + `cosmokit` 1.10.0（MIT，逐字取自已安装 DSH 0.3.0-rc.2，`test/vendor/`，不进发布包）。六个用例跑真实 `Context` / `Service` / fiber：引擎先装、后装（`internal/service` 装上）、引擎卸载重装（`lost` → `armed`）、**直接销毁 inject 子 fiber 后由下一次 `agent/pre-step` 自愈**、引擎被 `Object.freeze` 时 `detail.failed` 三条且 `failed` 行只记一次、真实 `this.compactIfNeeded` 在阈值上被拦下并写 `compaction_blocked`（阈值下放行作对照） | `test/compaction-cordis.test.mjs`、`test/vendor/` |

**顺序问题（flash 复核第一轮 P0，已关掉）**：cordis 的监听器按注册顺序执行，compaction-basic 的 `agent/pre-step` / `agent/request-error`（溢出恢复）监听器先于本插件注册；若自愈放在本插件的主监听器里，丢失后的**第一步**仍会被宿主先压缩。修复：另注册**只做自愈**的两个钩子（`agent/pre-step`、`agent/request-error`），用 cordis 4.2.0 的 `ctx.on(name, fn, true)`（prepend）排到所有监听器之前，透明地 `next()` 一次——宿主的 `this.compactIfNeeded` 执行时方法已被包装。独立探针按生产顺序（引擎先装、钩子更早注册）验证：销毁 inject 子 fiber 后 390k 一步，宿主钩子看到的 `this.compactIfNeeded` 已被包装、原方法 0 次调用、`armed{pre-step}` 落账；溢出路径同样拦下。

## 5. 今后如何排查「压缩没被拦」

1. `relay_status` → `compaction.engine`：`false` 即拦截器未就位；看 `compaction.detail.lastError` / `inject` / `failed` 直接得到原因。
2. `relay_stats(action=ledger)` 搜 `compaction_guard` 行：`lost` 记录何时丢的与原因，`failed` 记录自愈为何失败，`armed` 记录何时（经 inject / internal/service / pre-step）装上。
3. 被拦下时台账有 `compaction_blocked` 行、`statsSummary.compactionBlocked` 递增；两者都为零而会话又被压缩，先看第 1 条。

## 6. 验收、复核与上线

- **验收（lead，12-23 23:2x）**：`npm test` 482/482 通过（改前 474，+6 真实 cordis 用例 +2 统计/客户端用例）；`npm run check` 四步 PASS（hygiene 142 文件 0 发现）。
  独立探针（真实 cordis + 同形引擎 + 本插件 `mount()`）：挂载 → `engine:true`（`armed` 由 inject 装上）；销毁 inject 子 fiber → `lost{inject-cleanup}`、`engine:false`；
  投递一次真实 `agent/pre-step` 瀑布 → **自愈** `engine:true`、`healed:1`、`armed{pre-step}`，死 fiber 保持 DISPOSED 不再影响。
- **复核**：ollama / deepseek-v4.1-flash 只读复核，两轮，回执绑定 diff sha256（见 `INCIDENT_20261223_compaction_guard_lost_9db56b9c_FLASH_REVIEW.md`）。
  第一轮 CHANGES_REQUESTED（P0=1：自愈晚于宿主监听器；P1=2；P2=6；P3=3），13 条中 11 条采纳、1 条并入、1 条不改；
  第二轮 **READY（P0=0，P1=0，P2=0，P3=3）**，三条 P3 收尾后 lead 核对并重跑门禁，最终指纹 `79593511…`。
- **第二轮后验收（lead，12-23 23:36）**：`npm test` 486/486（+4 用例：生产顺序下 pre-step / 溢出两路拦截、stale-target、冻结后 dispose 不抛且落 `lost` 行）；`npm run check` OK（hygiene 143 文件 0 发现）。
  独立探针（真实 cordis，**引擎先装且钩子更早注册**）：装上时 390k 一步被拦；销毁 inject 子 fiber → `lost{inject-cleanup}`；再 390k 一步 → 宿主钩子看到 `wrapped:true`、原方法 0 次、`armed{pre-step}`；再次丢失后 `CONTEXT_WINDOW_EXCEEDED` → 同样被拦，`compaction_blocked` 共 2 行。
- **上线**：修复需重挂载插件才生效（profile 变更，政策 §6 须用户批准）；重挂载后以 `relay_status.compaction.engine === true`、`methods` 三项、`detail.inject === 'called'` 验收，并观察下一次 matched 会话 pre-step 后台账出现 `armed` 行。

## 5. 今后如何排查「压缩没被拦」

1. `relay_status` → `compaction.engine`：`false` 即拦截器未就位；看 `compaction.detail.lastError` / `inject` / `failed` 直接得到原因。
2. `relay_stats(action=ledger)` 搜 `compaction_guard` 行：`lost` 记录何时丢的与原因，`failed` 记录自愈为何失败，`armed` 记录何时重新装上。
3. 被拦下时台账有 `compaction_blocked` 行、`statsSummary.compactionBlocked` 递增；两者都为零而会话又被压缩，先看第 1 条。

## 6. 验收、复核与上线

（待 worker 交付与 flash 复核后补齐。）
