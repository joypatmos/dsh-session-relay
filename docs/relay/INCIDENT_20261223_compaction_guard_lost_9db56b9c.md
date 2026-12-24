# 事故报告：禁止压缩拦截器从未对准线上压缩服务，session-9db56b9c… 第 4 次被自动压缩（2026-12-23/24）

> 工作区：`the-problem-of-pain-v2-ds`（插件规则 `legacy-project`）。报告写于 2026-12-23 深夜至 12-24 早晨，时区 Asia/Shanghai。
> 证据：会话日志 `session.v4.jsonl.zstd`（zstd 解码后 5882 行）、插件台账 `~/.dsh/session-relay/events.jsonl`、
> 会话里注入的每回合决策规则文案（第 5 条编码了 `compactionWrap.engine` 的实时值）、`relay_status` 与插件管理器实测、
> 安装版 DSH 0.3.0-rc.2 的 composition（`@deepseek-ai/dsh-web-app/cordis.patch.yml` 与 `presets/standard.patch.yml`）、
> `@deepseek-ai/cordis` 4.2.0 源码、以及用真实 cordis + 同形引擎 + 本插件 `mount()` 做的受控复现（含隔离域复现）。
> 用户描述：「session-9db56b9c… 为什么又压缩了，而没有 handoff？插件功能故障吗？」

## 1. 结论

**是插件故障，且是结构性的：0.7.5 的拦截器对准了错误的压缩服务。** DSH 0.3.0-rc.2 的 web-app composition
**禁用了宿主平面的 `compaction-basic`**（`cordis.patch.yml` 664–678 行：token meter 留在宿主平面，「只把读它的压缩后端」搬走），
并把整个压缩栈挂在**每个 agent preset 的隔离域**里（`presets/*.patch.yml`：`group: true, isolate: { compaction: true, toolResultPruner: true }`，
内含 compaction-basic / command-compact / tool-result-pruner）。relay 挂在宿主平面，对 `compaction` 服务**不可见**：
`ctx.inject(['compaction'])` 的子 fiber 永远 PENDING、`ctx.get('compaction')` 为 `undefined`——拦截器从未装到任何真实引擎上。

- **实证（重挂载后新代码第一次把它说出来）**：12-24 07:17 重挂载 0.7.5+ 修复版，`relay_status.compaction = { engine:false,
  detail:{ inject:'pending', attempts:0, lastError:'engine-unavailable' } }`，台账 `compaction_guard#failed#…#engine-unavailable (inject: pending)`；
  插件管理器：`include:compaction-basic enabled:false`。
- **受控复现**：真实 cordis 下 `ctx.isolate('compaction')` 建隔离域、域内提供引擎、relay 挂在根上 → 与线上逐字一致
  （inject fiber state 0、`engine-unavailable`）；而 **`agent.ctx.get('compaction')` 能解析到域内引擎**（cordis `reflect.get` 经 traceable tracker
  用访问点 ctx 的隔离键查 store）。这就是修复路径：经 agent 自己的上下文解析引擎，按实例（每个 preset 域一个）管理包装。
- **08:17–08:50 为何曾是 true**：决策规则文案显示当时 `engine` 为 true——说明那一刻宿主平面存在可包的引擎；结合 composition 的禁用状态，
  只能是 0.7.5 开发期（08:09–08:57 迭代）**手动启用了宿主平面的 `compaction-basic` 做测试、随后停用**（推断，宿主日志不落盘无法直证）。
  停用后引擎消失，旧代码没有丢失记录，`engine` 从此永远 false——之后 14 小时、多次重挂载，再无服务可包。
- **后果**：台账 `compaction_blocked` 行为零、`statsSummary.compactionBlocked: 0`；该会话 12-22 以来被自动压缩 4 次
  （turn 21 / 39 / 67 / 88），第 4 次 12-23 22:30:33 遮蔽 seq 4498–5112、126,787 tokens，压力落回约 136k；`relay_due` 全局最后一次是 12-15。
- **顺带坐实并修掉的设计缺陷**（flash 复核两轮）：子 fiber 回调抛错一次即永久 FAILED 且无重试；失败不可见（`relay_status` 只报 `engine:false`，
  告警进不了磁盘）；决策规则第 5 条把锅甩给宿主（「宿主未接入压缩引擎」——这句话倒是歪打正着，但原因在插件自己的解析位置）；
  自愈钩子若放在本插件的主监听器里会晚于 compaction-basic 的监听器。这些在真实 cordis 回归测试里全部被钉住。

## 2. 时间线

| 时刻 (+08) | 事件 | 证据 |
| --- | --- | --- |
| 12-22 11:43:00 | **压缩 #1**（turn 21），遮蔽 seq 12–909，169,567 tokens | 会话日志 seq 1572–1575；拦截代码尚未存在（2352da2 于 21:23 提交） |
| 12-22 18:44:23 | **压缩 #2**（turn 39），遮蔽 seq 1574–2323，151,071 tokens | seq 2994–2997 |
| 12-23 08:17:44 – 08:50:40 | 决策规则第 5 条文案为「DSH 的自动压缩已被插件拦截」→ `engine = true`（推断：开发期临时启用了宿主平面 compaction-basic） | seq 4003 / 4055 / 4106 / 4163 / 4201 |
| 12-23 08:57:10 | 文案变为「当前宿主未接入压缩引擎」→ `engine = false`，此后**再未恢复** | seq 4248 起直到 seq 5880（22:39） |
| 12-23 09:06 / 09:17 | 0.7.5 迭代提交 a291a33 / 8e0b06b；之后至少一次重挂载 | git log；`relay_status.budget.reserve` |
| 12-23 11:27:49 | **压缩 #3**（turn 67），遮蔽 seq 2996–3840，134,116 tokens | seq 4496–4499 |
| 12-23 22:30:33 | **压缩 #4**（turn 88），遮蔽 seq 4498–5112，126,787 tokens——用户看到的「又压缩了」 | seq 5756–5759 |
| 12-23 22:37 | 用户报告；`relay_status`：`compaction {block:true, engine:false, methods:[]}` | 本会话 |
| 12-24 07:17 | 用户批准重挂载 → 新代码诊断：`inject:'pending'`, `engine-unavailable` → **结构性根因坐实** | 台账 `compaction_guard#failed#…#engine-unavailable` |

## 3. 为什么拦截器对不准

### 3.1 宿主的真实结构

`@deepseek-ai/dsh-web-app/cordis.patch.yml`：

```yaml
# The token METER stays on the host plane; only the compaction backend that
# reads it moves. …
- id: compaction-basic
  disabled: true
- id: command-compact
  disabled: true
- id: tool-result-pruner
  disabled: true
```

`presets/standard.patch.yml`（chat / ptc / minimal / cordis 同形）：

```yaml
- id: compaction
  name: cordis:group
  group: true
  isolate:
    compaction: true
    toolResultPruner: true
  config:
    - id: compaction-basic
      name: '@deepseek-ai/dsh-compaction-basic'
    - id: command-compact
      …
```

即：**压缩服务是 preset 域内私有服务**，宿主平面没有副本。cordis 4.2.0 的 `ReflectService._getImpl` 用**访问点 ctx 的隔离键**查 store
（traceable tracker 把 `this.ctx` 换成 use-site），所以宿主平面的 `ctx.get('compaction')` 落空、`ctx.inject(['compaction'])` 的子 fiber
`_checkImpl` 找不到 ACTIVE 的 impl 永远 PENDING——**而且完全静默**：fiber 不抛错、不 FAILED，只是永远不跑。

### 3.2 排查中排除的其他可能（均有实测）

- **`ctx.inject` 整体失效？** 否：`webServer` 同模式，面板路由实测 401（已注册需鉴权）而非 404。
- **traceable 代理 / 原型方法 / 冻结？** 否：`Symbol.for('cordis.original')` 一致，真实 `BasicCompactionEngine` 方法在原型上、实例未冻结；
  真实 cordis + 同形引擎（无隔离）七种加载/重挂载场景包装全部落地。
- **loader 对 relay 条目做 `isolate`？** 否：loader 只对声明了 `isolate:` 的条目重键服务。
- **DSH 拦截 `internal/get` 或冻结服务实例？** 否：扫描全部 `@deepseek-ai/*` 包。
- **代码回归？** 否：6151383（08:17 运行的版本）与 HEAD 之间包装机制一行未改。
- **cordis 子 fiber 一次抛错即永久 FAILED？** 机制属实（`fiber.ts` `_reload` / `_setEpoch`），但线上不是这条：`detail.inject === 'pending'`
  说明回调从未运行，而非运行后抛错。

## 4. 修复（本仓库，未发布版本；已本地提交 569a477，第四轮补隔离域支持）

| 改动 | 位置 |
| --- | --- |
| **按实例包装、经 agent 上下文解析**：`healCompactionGuard(agent, trigger)` 先 `agent.ctx.get('compaction', false)`（agent 所在 preset 域的引擎），再退到宿主平面 `ctx.get`；每个实例一份包装记录（WeakMap + liveInstances），`engines` 计数；决策规则的 `compactionEnforced` 按**该 agent** 的实例计算 | `index.js` |
| **自愈**：只做自愈的 `agent/pre-step` / `agent/request-error` 钩子用 cordis `prepend`（`ctx.on(name, fn, true)`）排在 compaction-basic 之前，宿主调 `this.compactIfNeeded` 时方法已被包装；`internal/service` 钩子覆盖宿主平面引擎重载；inject 回调永不抛出 | `index.js` |
| **可见**：`compactionWrap.detail`（`inject`、`attempts`、`lastAt`、`lastError`、`level`、逐方法 `failed`、`healed`、`lostAt`/`lostReason`）随 `relay_status.compaction` 暴露；面板概览 `engine: false — <原因>`；台账行 `compaction_guard`（`armed{trigger, realm}` / `lost{reason}` / `failed{reason}`，`failed` 按会话×原因去重）；`compactionGuardLost`（全局）/ `compactionGuardFailed` 计数 | `index.js`、`src/stats.js`、`client.js` |
| **措辞**：拦截未就位时决策规则第 5 条改为「拦截器正在自动重接」 | `src/protocol.js` |
| **真实 cordis 回归测试**：vendor `@deepseek-ai/cordis` 4.2.0 + `cosmokit`（MIT，逐字取自已安装 DSH，不进发布包）。八个用例 + 隔离域用例：引擎先装/后装/重载、inject fiber 死亡后由 pre-step 自愈、冻结引擎、真实 `this.compactIfNeeded` 被拦、溢出路径被拦、**preset 隔离域（线上结构）下经 agent.ctx 装上并拦下 390k**、多个域各装一份 | `test/compaction-cordis.test.mjs`、`test/vendor/` |

## 5. 今后如何排查「压缩没被拦」

1. `relay_status` → `compaction`：**隔离域布局（DSH Web 在 preset 内挂载并 `isolate: { compaction: true }`）下 `detail.inject: 'pending'` +
   `detail.host: 'engine-unavailable'` 是正常值**（宿主平面本就没有 `compaction`，注入子 fiber 停在 PENDING 属预期，不代表守卫失效）。
   判断守卫是否生效看 `engine`（是否有已包装实例）、`engines`（当前已包装实例数；同一 preset 下全体 agent 共享每 generation 一个引擎实例）与
   `detail.realm`（该 agent 引擎经哪个 realm 武装：`preset` / `agent` / `host`，无已武装引擎为 `null`）；宿主平面本身的状态才看 `detail.host`。
   `detail.lastError` 非空 = **当前命中的 agent 自身未受保护**（非空原因写在 `detail.lastError`，同一原因同时见 `failed` 行的 `meta.reason` / `meta.error`：
   域内逐方法包装失败汇总或三级解析全空时的 `engine-unavailable`；该 agent 已受保护时恒为 `null`）。
2. `relay_stats(action=ledger)` 搜 `compaction_guard`：`armed{trigger, realm}` 何时经哪条路径装上哪个域，`lost` 何时丢的，`failed` 自愈为何失败。
3. 被拦下时台账有 `compaction_blocked` 行、`statsSummary.compactionBlocked` 递增。

## 6. 验收、复核与上线

- **第一轮实现后验收（12-23 23:2x）**：482/482、check OK；独立探针：杀掉 inject 子 fiber → `lost{inject-cleanup}`，一次真实 `agent/pre-step` → 自愈。
- **复核**：ollama / deepseek-v4.1-flash 两轮（第一轮 CHANGES_REQUESTED：P0 自愈晚于宿主监听器、P1×2、P2×6、P3×3，13 条中 11 条采纳、1 条并入、1 条不改；
  第二轮 READY，P3×3 收尾），回执见 `INCIDENT_20261223_compaction_guard_lost_9db56b9c_FLASH_REVIEW.md`。
- **第二轮后验收（12-23 23:36）**：486/486、check OK；独立探针按**生产顺序**（引擎先装、钩子更早注册）验证丢失后 390k 一步与溢出路径均被拦。本地提交 `569a477`。
- **上线（12-24 07:17，用户批准）**：`include:session-relay` 禁用→启用均 applied；新代码诊断为 `inject:'pending'` / `engine-unavailable`，
  由此定位结构性根因（§3.1）。
- **第 4–5 轮（12-24 07:2x）**：按实例包装、经 `agent.ctx` 解析（§4 第一行），`detail.host` 与 `lastError` 分离；487/487、check OK；
  lead 隔离域探针：pre-step 后 `engine:true, engines:1, healed:1, lastError:null`，域内引擎已被包装。终审见回执文件。
- **待办**：终审 READY 后**再次重挂载**（profile 变更，须用户批准），验收 `relay_status.compaction.engines ≥ 1`、matched 会话下一步后台账出现
  `armed{realm:'agent'}`，其后到线时出现 `compaction_blocked` / `relay_due`。
