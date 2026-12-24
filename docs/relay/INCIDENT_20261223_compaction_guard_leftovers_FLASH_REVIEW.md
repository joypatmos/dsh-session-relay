# 复核回执：禁止压缩守卫终审遗留五项（R3/R4 P2×2 + P3×3，2026-12-24）

> 接力会话（lead，`session-8b07dad4…`，bootstrap 08:10）。分工（用户指令）：实现 kimi-a/k3.2-flash（子代理 `k32-guard-leftovers`）；
> 复核一律 ollama/deepseek-v4.1-flash:1214（子代理 `flash-review-guard-leftovers`，只读）；lead 拆解、验收、提交、收口。
> 全程在独立 git worktree 完成（主工作树同期由上一会话执行 0.7.6 发版流程，未触碰）；基线 `main` = `1c1642f`（0.7.6 发布记录）。

## 0. 结论

**READY**（第 3 轮，P0=0 P1=0 P2=0 P3=0），绑定 commit `dbafb46`，`git diff main..HEAD | shasum -a 256` =
`770566b8f3d768be730b7eeae3c7e29c5cd87541f07d97b4570b8481c95d43b6`。三轮：R1 `CHANGES_REQUESTED`（P1 1 / P2 1 / P3 2）→ R2 `CHANGES_REQUESTED`（P1 2 / P2 1 / P3 1）→ R3 `READY`。
门禁（`dbafb46`，lead 与复核方各自实测一致）：`npm test` 504/504；`npm run check` syntax 15 / tests 22 / package 0 problems / hygiene 104 文件 0 findings / OK。

分支 `fix/guard-leftovers-r3` = `main` + `56d9a78`（hygiene 扫描跳过 `.git` 文件）+ `dbafb46`（修复）。**未 push、未发版、未改版本号、未重挂载。**

## 1. 落地内容（`dbafb46`）

| 项 | 行为 | 测试（`test/compaction-cordis.test.mjs`，真实 cordis 4.2.0 + dsh-scope） |
| --- | --- | --- |
| P2-1 | `ensureCompactionWrap(engine, realm)` 返回 `{ ok, reason }`，原因为该次尝试自己的；`healHostCompaction` 不再覆盖（宿主结果只写 `detail.host`）；`reportHealFailed(agent, realm, reason)` 显式接收；原因统一截到台账标量上限 200 字符，`meta.reason` / `meta.error` / `detail.lastError` 严格同值 | 12：冻结 preset 引擎 + 宿主为空 → 一条 `failed{realm:'preset'}`，原因为逐方法汇总 |
| P2-2 | `healCompactionGuard` 在解析前：(1) 清扫 provider fiber 落在卸载后状态（`0` PENDING-after-unload / `3` FAILED / `4` DISPOSED）的实例 → `lost{service-disposed, meta.realm}`；`1` LOADING、`5` UNLOADING **保持包装**（5 期间旧监听器仍在事件链）；(2) 身份无关的同 realm 自解析探测——ACTIVE 实例若 `unwrapTraceable(inst.ctx.get('compaction', false))` 已是另一个实例（同 fiber `restart()`）→ `service-replaced`；多代 generation 各在独立 isolate 域、各自解析回自己，互不退役；(3) 宿主平面 `hostTarget` 单槽替换保留。`resolveAgentEngine` (a) 同时接受 LOADING（构造器已注册钩子，提前包装覆盖 ACTIVE 前窗口）。`markLost(reason, inst, realm)` 的 `lost` 行带 realm；`lost{dispose}` 单一 realm 写该 realm、多 realm 省略 | 13/14（旧 provider 已 dispose → 清扫后新实例包装 / 冻结则 `engine:false`）、15、16（回退 (b) 旧实例并存、dispose 后清扫）、18（两代同 presetId 并存零 lost/零新 armed/`engines:2`/双向拦截）、20（真实 state 1 不清扫、state 4 清扫）、21（dispose 行 realm）、22（preset 域 LOADING 提前包装、0 failed、390k 被拦）、23（UNLOADING 期间仍包装仍拦截，重启完成后替换）、24（同 fiber restart → 旧实例退役、`engines:1`）、25（restart 到冻结实例 → `engine:false`、真实原因）；`test/compaction.test.mjs` 钉住 0/3/4 清扫、1/2/5 保留 |
| P3-3 | `healed` 只计「引擎级掉线后的恢复」：`markLost` 仅在遗忘后 `liveInstances` 归零时打开 `lossOpen`，下一次全新包装成功消费；首次附着与部分丢失不计 | 17（丢失→失败→恢复 `healed:1`、armed 无 `meta.error`）、19（部分丢失 `healed:0`）；用例 1/3/4/7/8/9 断言收紧 |
| P3-4 | `armed` 行不带 `meta.error`（只有 `failed` 带）；写 `armed` 前先清 `detail.lastError` | 17 |
| P3-5 | README / README.en / DETAIL / CHANGELOG `[Unreleased]` / 事故报告 §5：每个在役 generation 一份共享引擎、重注册后多代可并存（旧代 `users > 0` 期间保留）；状态语义（0 清扫、1 接受并包装、5 保活）；同 fiber 自解析替换；`healed` 口径；`detail.host` vs `detail.lastError` 的判读 | — |

附带：`56d9a78` `scripts/check.mjs` hygiene 扫描跳过 `.git` **文件**（linked worktree 的 gitdir 指针含绝对宿主路径，不是仓库内容）；复核方比对全部常规文件确认未漏扫。

## 2. 三轮复核的关键纠偏（均已采纳）

1. **R1 P1 — 按 preset 身份记忆会跨代误杀。** lead 批准的「`composedPreset` 单槽」方案不成立：DSH registry 重注册只把旧 generation 标 `retired`，`collect()` 在 `users > 0` 时不 dispose，旧 agent 不自动 rebind——同一 presetId 两代实例**同时存活并各自服务不同 agent**是常态。处置：彻底撤掉 preset / agent 域的身份替换，改为「终态清扫 + 同 realm 自解析探测」。
2. **R1 P2 — 清扫判据 `!== 2` 把 LOADING 当已死。** vendored cordis：`_setEpoch` → `_reload()` 期间 `return 1`，异步 `apply` 的服务已在 store。
3. **R2 P1 — (a) 仍拒绝 LOADING，域内重载窗口里新引擎钩子已注册却未包装；清扫把 UNLOADING(5) 当终态，反而解除了旧实例的保护。** 处置：(a) 接受 1；清扫只取 0/3/4。
4. **R2 P2 — 同 fiber `restart()` 后新旧实例 state 都回到 2，旧包装永不回收（`engines` 累加、新实例冻结时 `engine` 仍 true）。** 处置：身份无关的自解析探测。
5. **R2 P3 — 文档「每个 preset 定义只建一个 generation」表述错误**（源于 lead brief 的不精确前提）。

R3 复核方另做独立复现：3 个同 presetId generation + 宿主引擎 + traceable 读，交替步进零 lost；真实依赖丢失进入 state 0 后清扫安全；用例 22–25 连跑 5/5。两项观察不计 finding：(a) UNLOADING 那一步会记一条 `failed{engine-unavailable}`（按会话×原因去重、不解除包装、下一步清除，规则第 5 条该步渲染为「拦截器正在自动重接」）；(b) 用例 24 的 `healed +1` 符合「包装集合归零后恢复」口径（与宿主平面既有口径一致）。

## 3. lead 对线上的核对（第一件事）与 §4 待查项

- 线上拦截器就位（08:10）：`relay_status.compaction = { engine:true, engines:1, realm:'preset', inject:'pending', host:'engine-unavailable', lastError:null, healed:1, attempts:1, lastAt:07:54:01 }`，台账 `compaction_guard{state:'armed', trigger:'pre-step', realm:'preset'}`（07:54:01），无 `lost` 行。本会话（新 agent）首步规则第 5 条即为「DSH 的自动压缩已被插件拦截」而 `attempts` 未增——印证 realm `'preset'` 引擎实例由绑定该 generation 的全体 agent 共享，稳态 `engines:1`。
- **第一次真实拦截仍未发生**（`compactionBlocked: 0`）：`session-9db56b9c…` 约 190k 空闲，线上 `relay_due` 线为 400k（预算封顶未触发），后端阈值 380,928——到线时应出现 `compaction_blocked` 而非新的 `compaction/start`。这是修复的最终验证，需持续观察。
- **`relay_status.budget: null` 是设计内行为，非故障**：该字段是 `budgetFindingOf(cfg, budget)` 的**发现**（`index.js:2911`，仅当硬线/紧急线超出「预算 − 65,536」上限时非 null），不是原始预算。glm-5.4 配置 `contextWindow: 1000000` / `maxTokens: 65536` → 预算 934,464、上限 868,928 > 400k/430k → 无发现。证据：`projectedTokens (16192) !== pressureTokens (16168)`，而 `projected = budget?.measured ?? pressure`——`messageBudgetOf` 确实返回了有效预算。旧值 446,464 = 512,000 − 65,536 对应 07:33 前的 512k 窗口。无需改码改文档（`README.md:169/485` 已如此定义）。
- 线上阈值 380k/400k/430k 与政策 §1（430k/450k/480k）仍不一致，待用户拍板。

## 4. 路由记录

- 本会话首步：`route_switch` 智谱-glm-b → 智谱-glm-a（`availability:first-enabled-candidate-present-in-provider-catalog`，`trigger: first-step`，08:10:00）。
- 09:1x 用户指令「优先用 glm b」→ `relay_route` 智谱-glm-a → **智谱-glm-b/glm-5.4**（effort high，账本 `route_switch`）。无其它切换。
