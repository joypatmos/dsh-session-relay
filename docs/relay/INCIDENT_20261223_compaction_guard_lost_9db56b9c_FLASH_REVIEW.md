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

三条 P3 由 k3.2-flash 修正（`healCompactionGuard(agent, trigger)`：`agent/request-error` 钩子记 `trigger: 'request-error'`，用例 8 断言，文档补 trigger 列表；测试头注释改为八个用例；CHANGELOG 去重文案）。lead 逐行核对并重跑全量门禁：`npm test` 486/486、`npm run check` OK。最终指纹 `795935112190318d1f58d630842d62cd9b93c264b9a5a6bb9ca6e480a81d37c5`（相对 READY 轮只有标签 / 注释 / 文案改动，不再触发第四轮复核）。

