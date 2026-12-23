# 0.7.5 复核回执 — kimi-a/k3.2-flash（2026-12-23，发布门禁复核）

用户指令：「派 kimi-a/k3.2flash 复核一下，然后维护 github」。只读、独立上下文；复核对象为 `d8a47f7..6151383`（两次提交：`2352da2` 禁止压缩守卫、`6151383` 每回合规则第 5 条）。以下为复核方回执原文，lead 仅做一处脱敏——「已核实」段中的主机路径 `<home>` 替换了本机绝对路径（与此前各份回执存档一致，仓库不携带主机路径），其余未改动一字；lead 的处置见文末「lead 处置」。

## 结论
verdict: NEEDS_FIX（P0 0 / P1 2 / P2 6）

## 发现

P0：无。

1. **[P1] `index.js:1060`、`index.js:1086`、`index.js:1470-1496` — 预算封顶线零预留，且判定量 `measure` 不含本步尚未落盘的 `decision.messages` 与通知自身，导致「携带 handoff 的那次请求」本身仍超预算。** 依据 `dsh-agent-loop/src/agent.ts:286-311,335-348,423-459`：`agent/pre-step` 在 `inbox.claim` 之后、但 `decision.messages`（claimed 用户输入 + `runtime-context`）和插件 `folded` 通知写入 `session.surface` 之前执行（它们在 `step()` 的 `agent.ts:446-459` 才 append）。而 `messageBudgetOf` 用 `measure(session, requestHeader()).totalTokens` 只量了上一步结束时的 surface；封顶线 `relayLineOf` 直接取 `min(硬线, budget)`，在 `budget = 窗口 − 输出预留`（glm-5.4 默认配置 512,000 − 65,536 = **446,464**，低于默认硬线 450k，封顶默认生效）下没有任何余量。按预算封顶自身的设定前提（供应商按 `prompt + max_tokens ≤ window` 拒绝请求，见 `index.js:1053-1055`）：① `projected ≥ 446,464` 触发时，带 `relay_due` 的通知（实测 1,300 字符，中文实词约 1k–1.5k token，叠加规则文本更多）与本步输入一起发出，实际 prompt 必然 > 446,464，handoff 请求自身就会在模型读到通知前被 `CONTEXT_WINDOW_EXCEEDED` 拒绝；② 在 `[budget − 本步增量, budget)` 区间，`relay_due` 尚未注入，请求却先超预算——而 `context-overflow` 已被守卫拦截（`index.js:1189`），`isRouteFailure`（`src/protocol.js:45-49,186-195`）也不含 `CONTEXT_WINDOW_EXCEEDED`，回合直接报错且无交接通知。已用仓库真实代码复现：`measure = 445,000`、本步附 16,000 字符输入时 `relay_due` 不触发但外发 prompt 已超预算；`measure = 447,000` 触发时外发 prompt 亦超出 446,464。文档还建议 446,464 触发（`docs/SESSION_RELAY_POLICY_2b9998bd.md:21`）。
   **修复**：封顶后的生效线改为 `budget − reserve`（`reserve` 需覆盖单步输入、通知正文与中文启发式计量误差，建议默认取 32k–65,536 量级、可配置，而非 0），并让 `relayLineOf`、`budgetFindingOf`、`relay_due` 判定与 `relay_status` 共用同一生效线/封顶判定条件；同步更新 README zh/en、DETAIL、政策文档、CHANGELOG 中「在 446,464 触发」的数值表述。补「`measure` 接近预算 + 大步输入时 handoff 请求仍在预算内」的测试。

2. **[P1] `index.js:1060-1079`（调用点 `index.js:1470`、`:2265`）— 预算与判定量读的是上一次持久化 `session.requestHeader()`，忽略本步 `payload.modelSelection`；跨窗口模型切换时按旧模型预算放行且不封顶。** 后端模型切换分支（`dsh-compaction-basic/src/index.ts:196-202`）用 `switchedHeader(previous, modelSelection)` 算阈值并交给 `compactPressure`，守卫的 `compactPressure` 包装也正确用了 `args[1]`（新 header）拦截压缩；但同一步的预算封顶 `messageBudgetOf` 仍用 `requestHeader()`（旧模型）。若从 1M 窗口路由切到 glm-5.4（预算 446,464），切换压缩被拦下，而预算却按旧路由 ~934k 计算 → `relayLine` 仍为 450,000、`relay_status.budget` 为 `null`。已复现：旧 `big/model-x`（1M）切到 `glm/glm-5.4`、当前 `measure` 为 446,800 时 `relay_due` 不注入、`relayLineTokens = 450000`，新模型首个请求直接在自身预算 446,464 之上且无交接提醒。
   **修复**：`messageBudgetOf` 增加本步目标 header 参数：pre-step 传入按后端 `switchedHeader` 同式由 `session.requestHeader()` 与 `payload.modelSelection` 构造的 header（`previous.adapterDefaults?.maxTokens === true` 时删 `maxTokens`、删 `reasoningEffort` 缺省项、`delete adapterDefaults`），`resolveModelInfo`、预算与 `measure` 都用该目标 header；`relay_status` 用当前 `agent.model.current()` / `session.requestHeader()` 对齐。补跨预算窗口切换测试。

3. **[P2] `index.js:1183-1203`（配合后端 `dsh-compaction-basic/src/index.ts:331`）— `compactIfNeeded` 放行后嵌套调用 `this.compactPressure` 会再进一层包装器：重复测量，且在极小时间窗内若 `measure` 增长会把步间压缩记成 `model-switch`。** 外层 `compactIfNeeded` 判 `compact: false` 后调 `original.apply` → 真后端 `return this.compactPressure(...)` → 命中内层被包装的 `compactPressure`（`name !== 'compactIfNeeded'` 故 `asked` 硬编码为 `'model-switch'`）。实测真实后端下一步间未到线路径 `measure` 共被调用 **4 次**（外层 wrapper、内层 wrapper、后端 line 355、`messageBudgetOf` 各 1 次）。`measure` 只是 O(n) 价格求和 + 节点映射克隆（`surface-fold.ts` 预计算 `heuristicTokens`）且 `resolveModelInfo` 有 60s 缓存，单次开销毫秒级、不构成性能问题；但若两次 `await` 微任务间隙 surface 增长使内层判到线，内层会以 `trigger: 'model-switch'` 拦截并消费该会话唯一的 `model-switch` 去重键（`index.js:1107-1109`），导致之后真正的切换被拦时不再记行。
   **修复**：`compactIfNeeded` 完成判定后让内部直达的 `compactPressure` 不再重复评估（例如按引擎/session 设重入标记或透传本次裁决，内层直接 `original.apply`），既保 `trigger: 'pressure'` 口径，也把 `measure` 次数降下来。

4. **[P2] `index.js:1206-1212`（另 `:1184-1187`）— 汇点包装器同步返回非 Promise 的 `null`，且守卫前置判断未包进 `try/catch`。** `CompactionEngine.compactRegion` 声明返回 `Promise<CompactionResult>`（`dsh-compaction/src/index.ts:188-193`），本包装是非 `async` 函数返回 `null`；在真实 cordis 下实测返回值 `instanceof Promise === false`、`typeof res.then === 'undefined'`。任何不经 `await` 而直接 `.then()/.catch()` 调 `ctx.compaction.compactRegion()` 的调用方都会拿到 `TypeError`。另外 `compactionGuardOf`（内部 `matcher.match` 等）与 `agent?.session?.requestHeader?.()` 在 wrapper 内均无外层 `try/catch`，一旦未来某 helper 抛出仍会沿模型切换路径变成 `MODEL_SWITCH_COMPACTION_FAILED`（台账、`measure`、`resolveModelInfo` 已分别隔离，做得好的部分保留）。
   **修复**：汇点包装改为 `async function`（或 `return Promise.resolve(null)`）；包装器主体外层加 `try/catch`，守卫自身异常时 fail-safe 且不向 DSH 抛异常。

5. **[P2] `index.js:2667-2673`（对照 `index.js:1238-1244`）— `mount()` 返回的 `dispose()` 不还原包装，守卫也不检查 `disposed`。** 还原只挂在 `ctx.inject` 内的 `cCtx.effect` disposer 上。经真实 cordis `apply`/`ctx.plugin` 卸载时会正确还原（已实测 `pluginFiber.dispose()` 后实例自有 `compactIfNeeded` 消失），但直接调用 `mount()` 返回对象的 `dispose()`（`index.js:2711` 导出）的嵌入方只会停表和 flush 台账，引擎上的守卫仍在运行并继续写台账。
   **修复**：`mount` 内收集活动的 `record`（或统一一个 `restoreCompactions()`），在 `dispose()` 中调用并清空 `compactionWrap`；`compactionGuardOf` 开头加 `if (disposed) return null`。补 `plugin.dispose()`（非仅 `runEffects()`）后原方法恢复的测试。

6. **[P2] 多挂载卸载顺序与文档写反 — `README.md:793`、`README.en.md:919-920`、`docs/DETAIL.md:53,101`（及 `CHANGELOG.md:78`）对照 `index.js:1149-1150,1176-1177,1214-1218`。** 第二份 B 包装时会先调 `previous.restore()`，而 `record.restore` 用 `restores.splice(0)` 把 A 的还原函数**清空耗尽**；随后 B 记录的 `original` 已是原型方法。实际行为是：先挂载的 A 后卸载时，A 的 `restore()` 为空操作，**不会**移除 B 的包装（文档称会移除）；真正出问题的是**后挂载的 B 先卸载**——B 的 `undo` 把实例自有属性删掉回到原型方法，引擎对仍在运行的 A 静默失去守卫，且 A 闭包里的 `compactionWrap.engine` 仍为 `true`。
   **修复**：三处用户文档改为如实描述实际顺序（或实现按引擎的所有者栈/引用计数彻底消除顺序敏感）；`CHANGELOG.md:78` 可加一句勘误说明。

7. **[P2] 文档/注释与实际 `meta.*` 字段及守卫状态不一致。**
   - `CHANGELOG.md:15` 与 `index.js:1198` 注释称「压力不可知 → `meta.threshold` 缺省 / `(unverified, no threshold/measured)`」；但 `index.js:1024` 返回 `{ ...unknown, threshold: thresholdTokens }`：**容量已知而 `measure` 失败时 `meta.threshold` 会写入**，只有 `meta.measured` 缺省、带 `meta.unverified: true`；只有容量/阈值未知才缺 `threshold`（汇点 `index.js:1210` 也不传 `threshold`）。
   - `CHANGELOG.md:15` 把阈值公式的 `maxTokens` 统一写成 `requestHeader().config.maxTokens`；`compactPressure` 切换路径实际用 `args[1]`（`switched` header，`index.js:1187`，可能因 `adapterDefaults.maxTokens` 被删而落到目标适配器 `defaultMaxTokens`）。
   - 台账字段表 `README.md:713`、`README.en.md:808` 及 `docs/DETAIL.md:9,66` 未列全代码实际写入的 `meta.method`（恒定写入）与 `meta.measured` / `meta.unverified`（条件写入）。
   - 规则第 5 条（`src/protocol.js:576`，注入于 `index.js:1532` 只传 `cfg.compaction`）与 `relay_status` 描述（`index.js:2243`）只凭 `compaction.block` 开启就宣称「自动压缩已被插件拦截」，但冻结引擎/引擎未加载导致 `compactionWrap.engine === false`（或缺 `compactPressure` 使切换路径未包）时该宣称不成立，与同条规则注释「规则不宣称未在执行的拦截」相悖。
   **修复**：逐处改文案/注释对齐代码；字段表补齐三个 `meta` 字段；规则 5 与工具描述在 `compactionWrap.engine === false` 时改用不宣称已拦截的措辞（或注入处带上实际生效标志）。

8. **[P2] 测试缺口（现有 26 条非凑数，但关键回归线未锁住）。** `test/compaction.test.mjs` 共 26 条，R1/R2 的多项回归（阈值感知记录、`measure` 双向分歧、台账抛错隔离、`modelPolicies`、冻结拒包、热开关）断言具体、非重言式；`test/decision.test.mjs:99-114` 的 rule 5 开关断言也有效。但有以下漏洞：
   - **R2 P1-2 无回归保护**：预算封顶测试（`test/compaction.test.mjs:514-555`）只设 `pressure: 447_000`，`measure` 默认等于 `pressure`；若把 `index.js:1481` 的 `projected` 改回 `pressure`，全部测试仍通过。应补 `pressure: 410_000, measure: 447_000` 必触发、`pressure`/`measure` 反向不触发预算线的用例，以及 `budget === hard` 的 `≥` 等号边界与上述两条 P1 用例。
   - **首步无 `requestHeader()` 无单测**：`test/helpers.mjs` 支持 `requestHeader: () => undefined`，全仓无任何测试传入；R3 只靠临时脚本自验，应固化成单测。
   - **假后端不嵌套**：`FakeEngine`（`test/compaction.test.mjs:47-61`）三个方法互不调用，测不到真后端 `compactIfNeeded → this.compactPressure` 嵌套路径（第 3 条 P2）；汇点用例均 `await`，测不到非 Promise 返回（第 4 条 P2）。
   - **代理用例形同虚设**（`test/compaction.test.mjs:406-418`）：假 Proxy 无 `defineProperty` 陷阱，`Object.defineProperty(proxy, …)` 按 JS 规范默认落到 `target`，删掉 `unwrapTraceable` 测试照样全绿；手动 `/compact` 用例（`:499`）只断言 fake 的 `compactNow` 属性未换；`client.test.mjs` 只测了 `compaction_blocked` 词典键与筛选下拉文案（`:1135-1138`、`:2345`），从未渲染一条该类型事件（`meta.method`、缺失 `threshold` 显示 `—`、`unverified` 后缀分支均无断言）。
   **修复**：补齐上述针对性用例（代理用例改用真实 cordis `createTraceable` 或自定义 `defineProperty` 断言 `target !== proxy`）。

## 已核实

- **测试与检查（本人亲自运行）**：
  - `npm test`：**tests 464 / suites 9 / pass 463 / fail 1**（duration ~3.0s）。唯一失败经单独重跑 `node --test test/packaging.test.mjs` 确认为第 8 项 `"the repository carries no host path, credential, private key or real session id"`，其余 13 项 packaging 测试（含 `npm pack --dry-run` 发布内容检查）全部通过。
  - `npm run check`：`tests` FAIL（同一个失败）、`package` **PASS（0 problems）**、`hygiene` FAIL（扫描 145 个文本文件，**8 findings**）。
  - `git diff --check d8a47f7..HEAD` 退出码 0。全程未改动任何仓库文件（`git status --porcelain` 非 `??` 项为空），临时脚本目录均在 `/tmp` 下创建并已清理。
- **卫生失败确系 pre-existing / untracked，不计入缺陷**：8 处主机路径（`<home>`，存档时脱敏）全部位于 `docs/relay/HANDOFF_20261215_1100_a2e8b608.md`（:9,:47,:51）、`_K3_REVIEW.md`（:20,:28）、`docs/relay/HANDOFF_20261215_1218_5adb3e6d.md`（:9,:38）及其 `_K3_REVIEW.md`（:7）这 4 个文件中；`git status` 显示均为 Untracked，`git log -- <path>` 无提交记录，文件 mtime 为 12 月 15 日（早于 `d8a47f7` 的 12 月 20 日），不在本 diff 内，也不会进入 `npm pack`。
- **拦截正确性（与 `dsh-compaction-basic` 逐行核对）**：
  - 阈值公式：`wouldBackendCompact`（`index.js:1019-1022`）与 `resolveCompactSpec`（`config.ts:162-195`）完全一致：`messageBudget = contextWindow − reserved`、`pressureBudget = messageBudget − headroomTokens`、`floor(min(contextWindow × thresholdRatio, pressureBudget))`；`headroomTokens ≥ 0` 时 `pressureBudget ≤ 0` 已蕴含 `messageBudget ≤ 0` 拒绝分支。`reserved` 在合法整数配置下与 `header.config.maxTokens ?? defaultMaxTokens ?? 0`（`index.ts:86-88`）一致（非整数/负数后端会抛 `TargetPressureConfigError` 而非压缩，插件走兜底/unknown 分支，不产生误放行压缩）。`modelPolicies` 按 `provider`+`model` 精确匹配（`backendPolicyOf` `index.js:973-983`）同 `resolveTargetPolicy`。
  - 测量与 header：均为 `tokenMeter.measure(session, header).totalTokens`（后端 `index.ts:355`），与 `tokenMeter` 实现（`dsh-token-meter/src/index.ts:150-195`）同式；`compactIfNeeded` 用 `requestHeader()`（同后端 line 327），`compactPressure` 用 `args[1]`（即切换分支的 `switched` header，同后端 line 202）。包装器 `await wouldBackendCompact` 结束后到原 `compactPressure` 入口 line 355 之间同步无 `await`，且 line 372 用的是 line 355 的前快照 `measurement`、剪枝只减不增，故 `measure < threshold` 放行时原方法不会到达 `compactRegion`。
  - 首步无 `requestHeader` / `provider`/`model` 非字符串：`wouldBackendCompact` 返回 `compact: false`（`index.js:1004`）→ 原 `compactIfNeeded` 在 line 328 自行返回 `null`（唯 `provider`/`model` 空字符串边界未查 `.length`，后端 `completeRoute` 会视为无路由；正常 durable header 不会出现，不另列缺陷）。
  - 真实压缩汇点可达性：在 `app.asar` 内用 `ELECTRON_RUN_AS_NODE` 扫描了**所有** `@deepseek-ai/*/src` 树，`ctx.compaction.*` 调用只有 `dsh-command-compact` 的 `compactNow`（手动 `/compact`）和后端内部的 `compactIfNeeded` / `compactPressure`；`compactRegion` 仅在 `compactIfNeeded`（line 337）与 `compactPressure`（line 392）内部经 `this.` 调用（命中实例自有包装属性）。手动 `compactNow`（line 437-489）直接调模块级 `compactSurfaceRegion`（line 454），不经 `this.compactRegion` 或内部剪枝，确认保留为逃生口。
- **真实后端 + 真实 cordis 在线集成实测（只读，不写仓库）**：用 `ELECTRON_RUN_AS_NODE` 加载 app.asar 内真实的 `cordis` `Context` 与 `BasicCompactionEngine`（带 traceable 代理），再以真实 `ctx.plugin` 挂载本插件：
  - `Symbol.for('cordis.original')` 正确解包，包装落在 raw 实例上；`agent/pre-step` waterfall 下 390k（高于后端 380,928、低于软线 430k）步间压力不调用 summarize、不压缩，切换路由到 `glm-5.4-b` 时**无 `MODEL_SWITCH_COMPACTION_FAILED`、error = null**；`context-overflow` 在入口拦截且 `toolResultPruner.pruneSession` 调用数为 **0**。
  - 台账 `compaction_blocked` 恰好 3 行：`pressure`/`compactIfNeeded`（`threshold: 380928, measured: 390000`）、`model-switch`/`compactPressure`、`context-overflow`/`compactIfNeeded`（无 `threshold`）。
  - `pluginFiber.dispose()` 后 `Object.hasOwn(engine, 'compactIfNeeded') === false`，原型方法还原。
  - 补充细节：后端 `compactPressure` 在达到阈值后若仅靠 `toolResultPruner` 剪枝就能降回线下，原本不会写摘要；插件因有意连剪枝一起拦（CHANGELOG 已写明「连带内部的 tool-result 剪枝」），此时也会记一条 `compaction_blocked`——行为符合「不变相删减历史」的设计，但与 README「只拦 DSH 真正要做的压缩」的字面口径略有张力，修复第 7 条文档时可顺带一句说明（不单列级别）。
- **包装安全与开销**：冻结引擎 `defineProperty` 逐个捕获异常、3 个全失败返回 `null` 并如实报 `engine: false`；`cCtx.effect` disposer 按原描述符/删除自有属性还原，幂等且先 `restore` 再重包；台账 `has`/`append` 均在 `try/catch` 内且 `safeWarn` 自隔离。`resolveModelInfoCached` 60s TTL、上限 64 条、失败不缓存、不传 `signal`（CHANGELOG 已注明留后续）；每步 `measure` 为预计算价格的线性求和与浅节点映射，非重新分词，开销可接受（冗余调用见 P2 第 3 条）。包装器 `set` 交互、`src/config.js` 校验与 native schema `.volatile()` 均有测试覆盖。
- **文档与版本 grep**：`package.json` `"version": "0.7.5"`、`index.js:72` `version = '0.7.5'`、`CHANGELOG.md:8` 最新版本段 `## [0.7.5]`（`## [Unreleased]` 之下）三者一致；`package.json` `files` 只发布运行时文件（`docs/relay` 不在发布包内）。规则第 5 条正文与 CHANGELOG 引文逐字一致；`client.js` `configOf` 对 `DEFAULTS` 对象组做浅合并（`compaction.block` 不会 undefined 崩溃）、`EDIT_GROUPS` 与 `payloadOf` 包含 `compaction.block`，GUI 开关链路闭环。CHANGELOG `[0.7.5]` 其余关于 `region`、`meta.method`/`unverified`/`measured`、`budgetCapped`、预算封顶意图、规则 5 开关行为的描述与代码相符（出入处已列 P2 第 7 条）。README 安装示例仍为 `@0.7.4`（`README.md:284`、`README.en.md:333`）按要求列入发布清单，不计缺陷。`docs/relay/RELEASE_0.7.5_FLASH_REVIEW.md:217-221` 如实写明 R3 两轮未返回回执、结论系 lead 自验而非复核方放行，未伪造签字。

## 发布清单

- 发布时把 `README.md:284` 与 `README.en.md:333` 安装示例中的 `@0.7.4` 改为 `@0.7.5`。
- 若实际发布日为 2026-12-23（或之后），把 `CHANGELOG.md:8` 的 `## [0.7.5] - 2026-12-22` 改为实际发布日期。
- 确认本次两项 P1 修复后重跑 `npm test` 与 `npm run check`，并在不含那 4 个 untracked `HANDOFF_20261215_*` 文件的干净检出（或本机整理这些未跟踪草稿后）确认 hygiene 8 findings 归零。
- 按本工作区发布政策确认是否要求**独立复核方**签发一份绑定修复后文件 sha256、`verdict: READY` 且 `p0: 0` 的回执（目前 R3 仅为 lead 自验；本次复核为 `NEEDS_FIX`，修复后也需一轮复核放行）。
- 当前本地 `main` 领先 `origin/main` **5 个提交**（含 3 个 `(0.7.5 prep)` 提交与本次 2 个守卫提交），发布时一并按仓库流程推送远端、创建并推送 `0.7.5` 对应 tag、发布 npm/bundle，安装后核对 `/version` 为 `0.7.5` 且 `relay_status.compaction` 报 `block: true, engine: true`。

## 绑定

```text
f64b3af4604699686c7a03bcc8a394b9cf45a9d7417d4bbe114e69e5597d22d9  index.js
d5b9312568a277ea5772a883c9c7e169dd9854251d26e4b1ad34c2749048051f  src/config.js
fede2e47494180c2060a5e7d095c0fff1f1d435ad205570e06cb414b3bdf08e8  src/stats.js
036d2a52b20da448671627f2d2ad4b8fc7db75ff6bc53800c2e5bc95bd0c55ec  src/protocol.js
9d9462ad5579fa3b7858d41577d9549bcf1cc7705cac7b7c252a2d5d699d110e  client.js
ca1bd2662ab5ed3c4eabba24c1472567ca71af3f8a38bba2ef1169e927454c3a  test/compaction.test.mjs
71fa41d8e663b885b9620fa0e46ce8cf151a37457135a24792c63615917df237  test/decision.test.mjs
3c66cd3aa2c8e1a68dd50c76466c843654d69dc80be3deaa98fdee21470792ed  test/helpers.mjs
69aa7645c5dd7b086b19de37437605ef240f423feac73ce4a9fb84dfe3e76902  package.json
c57e277d0dc2813098bd1adec516a250cbccfb53688773191e49db54838072ae  CHANGELOG.md
1271b3df9ef65c4ec8dfbd47c8e9e0928e42c6f98ecb8790d8e2982c9151b8de  README.md
0dd5e0ec367d753d198b7b2a05a13011ba688ff9dce8bd7b72a0e97f9562f9b0  README.en.md
57e90fb79b0de00f598734f1c42d7cfc9328e1f26c4cfbfafbe289092e9ade7d  docs/DETAIL.md
48bbda1a398222c3847fa4aa6cd445bf656f7ce629c543b604d7e52a01d68d71  docs/SESSION_RELAY_POLICY_2b9998bd.md
40de12fad4d6226a0f7381731067074af39dea7c9c3909fd43531ccba50a41aa  docs/relay/RELEASE_0.7.5_FLASH_REVIEW.md
```

```yaml
verdict: NEEDS_FIX
p0: 0
p1: 2
p2: 6
reviewer: kimi-a/k3.2-flash
reviewed_files:
  - path: index.js
    sha256: f64b3af4604699686c7a03bcc8a394b9cf45a9d7417d4bbe114e69e5597d22d9
  - path: src/config.js
    sha256: d5b9312568a277ea5772a883c9c7e169dd9854251d26e4b1ad34c2749048051f
  - path: src/stats.js
    sha256: fede2e47494180c2060a5e7d095c0fff1f1d435ad205570e06cb414b3bdf08e8
  - path: src/protocol.js
    sha256: 036d2a52b20da448671627f2d2ad4b8fc7db75ff6bc53800c2e5bc95bd0c55ec
  - path: client.js
    sha256: 9d9462ad5579fa3b7858d41577d9549bcf1cc7705cac7b7c252a2d5d699d110e
  - path: test/compaction.test.mjs
    sha256: ca1bd2662ab5ed3c4eabba24c1472567ca71af3f8a38bba2ef1169e927454c3a
  - path: test/decision.test.mjs
    sha256: 71fa41d8e663b885b9620fa0e46ce8cf151a37457135a24792c63615917df237
  - path: test/helpers.mjs
    sha256: 3c66cd3aa2c8e1a68dd50c76466c843654d69dc80be3deaa98fdee21470792ed
  - path: package.json
    sha256: 69aa7645c5dd7b086b19de37437605ef240f423feac73ce4a9fb84dfe3e76902
  - path: CHANGELOG.md
    sha256: c57e277d0dc2813098bd1adec516a250cbccfb53688773191e49db54838072ae
  - path: README.md
    sha256: 1271b3df9ef65c4ec8dfbd47c8e9e0928e42c6f98ecb8790d8e2982c9151b8de
  - path: README.en.md
    sha256: 0dd5e0ec367d753d198b7b2a05a13011ba688ff9dce8bd7b72a0e97f9562f9b0
  - path: docs/DETAIL.md
    sha256: 57e90fb79b0de00f598734f1c42d7cfc9328e1f26c4cfbfafbe289092e9ade7d
  - path: docs/SESSION_RELAY_POLICY_2b9998bd.md
    sha256: 48bbda1a398222c3847fa4aa6cd445bf656f7ce629c543b604d7e52a01d68d71
  - path: docs/relay/RELEASE_0.7.5_FLASH_REVIEW.md
    sha256: 40de12fad4d6226a0f7381731067074af39dea7c9c3909fd43531ccba50a41aa
```

## lead 处置（2026-12-23，非复核方文字）

- P1-1 / P1-2：修复（`BUDGET_RESERVE_TOKENS = 65,536`，`relayLineOf(cfg, budget, reserve)`、`budgetFindingOf` 返回 `{ budget, reserve, line, over }` 且仅在确有封顶时产生；`targetHeaderOf(agent, modelSelection)` 与后端 `switchedHeader` 同式）。
- P2-3 / P2-4 / P2-5：修复（`WeakSet` 重入标记；汇点 `async` + 包装器 try/catch，命中会话 fail-closed、未命中会话直达原方法；`mount().dispose()` 还原所有活动包装，`disposed` 后守卫放行）。
- P2-6：文档改为如实描述，CHANGELOG 加勘误。
- P2-7：字段表补齐 `meta.method` / `meta.measured` / `meta.unverified`；规则第 5 条按 `compactionWrap.engine` 分措辞；`relay_status` 描述以 `compaction.engine` 为条件。
- P2-8：补 6 条用例 + 面板渲染用例（见 CHANGELOG「K3.2 修复的测试」）。
- 未做：`reserve` 未做成可配置项（复核方建议「可配置」；当前为常量 65,536，与后端 `headroomTokens` 默认同量级，待有需要再开配置）；多挂载顺序敏感未做引用计数（按文档化范围延后，同 R1 P2-5）。

---

# 第二轮（2026-12-23，对 `a291a33` 重审）

复核方原文，lead 仅做两处脱敏：`/tmp` 前的本机绝对路径与已核实段中的主机路径替换为 `<home>`（存档一致性），其余未改一字。lead 的处置见文末「lead 处置（第二轮）」。

## 结论
verdict: READY（P0: 0 / P1: 0 / P2: 4；上轮两项 P1 均已闭环，余下 4 项全为非阻断 P2 收尾项，不挡 0.7.5 发布）

## 上轮逐项

| 编号 | 状态 | 证据 |
|---|---|---|
| P1-1 | CLOSED | `index.js:923` `BUDGET_RESERVE_TOKENS = 65_536`（= `BASIC_DEFAULT_HEADROOM_TOKENS`）；`relayLineOf`（`1132–1136`）`capped > 0 && capped < cfg.thresholdTokens ? capped : cfg.thresholdTokens`；`budgetFindingOf`（`1144–1155`）仅在 `ceiling = budget − reserve > 0` 且某线 `> ceiling` 时返回 `{ budget, reserve, line, over }`（`line` 取 `relayLineOf`）。通知 `src/protocol.js:436–439` 写明余量与生效线；pre-step（`1565–1597`）与 `relay_status`（`2360–2393`）共用 `relayLineOf` 与 `budget`/`measured`。`meta.budgetCapped`（`1588`）= `finding !== null && relayLine < cfg.thresholdTokens`。测试 `K3.2 P1-1`（`test/compaction.test.mjs:514`）覆盖 381k→380,928 触发、380k 不触发、4M→`null`、370k/375k 无发现、硬线 381k 封顶且紧急 400k 同报、守卫关不读预算，全绿。余量对病态超大单步输入的残余风险见新发现 2（残余 P2）。 |
| P1-2 | CLOSED | `targetHeaderOf`（`index.js:1070–1083`）与后端 `switchedHeader`（`dsh-compaction-basic/src/index.ts:64–73`）逐字段一致：仅换路时 `{ ...previous.config, ...selection }`、`selection.reasoningEffort === undefined` 删 `reasoningEffort`、`previous.adapterDefaults?.maxTokens === true` 删 `maxTokens`、`delete header.adapterDefaults`；同路由直接返回 `previous` 引用本身（零 churn）。`messageBudgetOf`（`1098–1114`）的 `resolveModelInfo`、`reserved`、`measure` 全用 `targetHeader`；pre-step 传 `targetHeaderOf(agent, payload?.modelSelection)`（`:1565`），`relay_status` 用持久化 header（`:2360`）。测试 `K3.2 P1-2`（`test/compaction.test.mjs:577`）1M 持久路由切 glm-5.4 当步即按 380,928 注入。在 `<tmp>` 用 `git show 6151383:index.js` 实测该测试与 P1-1 测试**双双失败**（`expected: 1, actual: 0`），是真实回归测试。 |
| P2-3 | CLOSED | `WeakSet` `reentrant`（`index.js:935,1256,1271–1277`）：外层 `compactIfNeeded` 判 `compact: false` 放行时按 `agent` 加标记、`try/finally` 必删，内层 `compactPressure` 见标记直达 `original`。测试 `K3.2 P2-3`（`test/compaction.test.mjs:655`）390k 外层拦下（仅 1 条 `pressure` 行）、120k 内层 `compactPressure(false)` 原样到达。后端源码核对无 verdict 泄漏路径（见「已核实」重入论证）。 |
| P2-4 | CLOSED | 汇点包装已改 `async`（`index.js:1299`），测试同步调用先断言 `typeof sink?.then === 'function'` 再 `await`；入口主体包在 `try/catch`（`1247–1293`）内、`let guard = null` 外提，命中会话异常 `return null`（`:1291`）、未命中走 `original`。测试 `K3.2 P2-4`（`:689`）header 读取抛错与 `measure` 抛错均不 reject、后端 0 调用。该 try/catch 引入的「原方法抛错被重跑」副作用属新缺陷，列入新发现 1（P2，不翻案本条原要求）。 |
| P2-5 | CLOSED | `liveWraps`（`index.js:937,1331–1334`）、`dispose()` 还原并清空 `liveWraps`、`compactionWrap.engine/methods` 归零（`2768–2775`）、`compactionGuardOf` 首行 `if (disposed) return null`（`963`）。测试 `K3.2 P2-5`（`:708`）通过；本人另实测重复 `dispose()`、与 cordis `runEffects()` 交错执行均幂等且方法引用精确还原，remount 为新闭包（见「已核实」）。 |
| P2-6 | CLOSED | `README.md:793`、`README.en.md:923–925`、`docs/DETAIL.md:53,101` 均已改为「后挂载先卸载使先挂载失守卫；先挂载先卸载无害」，`CHANGELOG.md:83` 加了指向第 82 行的勘误；与 `wrapCompaction` 先调 `previous.restore()`（`1210`）且 `restores.splice(0)` 耗尽（`1308`）的实际一致（多挂载失守卫未做引用计数属 lead 已声明的范围外延后项）。policy 文档无多挂载表述。 |
| P2-7 | CLOSED | README zh `:713` / en `:811` 已列 `meta.method`、`meta.measured`、`meta.unverified`（与 `recordCompactionBlocked` `1180–1184` 实际写入一致；容量已知 `measure` 失败时带 `threshold` 见 `1037`，README「阈值（溢出与容量未知时缺省）」对实测失败略宽，属措辞细节不单列）。规则 5（`src/protocol.js:569,578`）按 `compactionEnforced` 分措辞，`index.js:1627` 传 `compactionWrap.engine`；`relay_status` 描述（`2337–2338`）改为 `compaction.block` + `compaction.engine` 双条件并补无条件「never compact or shorten the context yourself」。实测晚接引擎后下一轮翻转正确（缺这两个新文案的测试断言，并入新发现 4）。 |
| P2-8 | PARTIAL | 已补并核实有效：首步无 header（`:635`）、嵌套后端（`:655`）、汇点 Promise + 守卫异常（`:689`）、`plugin.dispose()`（`:708`）、带 `defineProperty` 陷阱代理（`:718`）、面板中英渲染 2 行含 `—`/`unverified`/无 `missingKeys`（`test/client.test.mjs:2517`）。其中 P1-1/P1-2 对 `6151383` 实测失败；代理用例在 `<tmp>` 将 `unwrapTraceable` 变异为恒等后**如期失败**，非重言式。未完成的是我上轮 P2-8 第 1 小条：预算封顶的 `measure`/`pressure` 拆分用例与等号边界（详见新发现 4），故标 PARTIAL（P2，不阻断）。 |

## 新发现

1. **[P2] 包装器 `try` 内调用原方法、`catch` 中重调，后端自身抛错时 `original.apply` 被执行两次** — `index.js:1250,1274,1279` 的 `return await original.apply(this, args)` 都在外层 `try`（`:1247`）内，`catch`（`:1283–1292`）在 `guard === null` 时再次 `return await original.apply(this, args)`。
   - **问题与实测**：用内联脚本实测未命中会话 `compactIfNeeded` / `compactPressure` 原方法抛错时，**后端被调用 2 次**而非 1 次；命中会话低于阈值放行时原方法抛错则被吞成 `null`（后端调 1 次）。真实后端 `compactPressure` 在模型切换 `requireBelowThreshold: true` 且无安全区间时必抛（`dsh-compaction-basic/src/index.ts:387`），重试耗尽也会抛（`:397`，此前已执行过 `pruneSession` 与 `compactRegion`）——未命中会话每次这类失败都会把剪枝/压缩重做一遍，且若第二次返回 `null` 会把原异常吞成「无需压缩」。附带小一致性项：汇点包装（`:1301`）的 `compactionGuardOf(agent)` 未包 try/catch（入口已包）。
   - **为何是 P2 而非 P1**：只发生在守卫不管辖的会话（或未排除子代理/守卫关闭）且原方法本已抛错的异常路径；命中会话「不压缩」与预算封顶线均不受影响，不会导致 `MODEL_SWITCH_COMPACTION_FAILED` 之外的静默错路由（第二次抛错仍会抛给 DSH）。
   - **修复**：`try` 内只做守卫判定与台账，把结论存局部变量（如 `block` 布尔值，`catch` 中 `guard !== null` 时置 `block = true`）；把 `original.apply(this, args)` 移到 `try/catch` **之外**调用且只调一次（`reentrant` 用独立 `try { return await original.apply(...) } finally { reentrant.delete(agent) }` 包裹，外层不再 catch 它）。汇点可将 `compactionGuardOf` 单独 try/catch 后把 `original.apply` 放在 try 外。补一条「未命中会话原方法抛错只调 1 次且错误原样抛出」测试。

2. **[P2] 65,536 余量对通知与常规单步输入充足，但单步新增输入 >65,536 tokens 时仍可先于触发超预算——判定为残余 P2（非 P1），文档措辞需写明边界** — `index.js:922–923,1128`；`README.md:168–169,787`、`README.en.md:193–195,914`、`docs/DETAIL.md:9,65`。
   - **估算依据**：实测 `buildRelayDueMessage`（含 budget 段、reviewer/worker 行）1,335 字符（2,481 UTF-8 字节，约 0.95k–2k tokens），规则 5 全文 569 字符（约 0.5k–1k tokens），两者合计约 1.5k–3k tokens，仅为 65,536 余量的 ~3–5%。`measure` 确实不含本步 `claimed` 输入与 `runtime-context`（`dsh-agent-loop/src/agent.ts:299,305` 在 pre-step 内构造，`:446–459` 才 append 到 session surface；`folded` 也在 `index.js:1632` 才并入 decision）。普通文本步甚至有 ~50k tokens 富余。
   - **仍可超窗的路径**：当 `measure` 为 375k（< 380,928，`relay_due` 未触发）时，下一步一次性从 inbox 提交 >71k tokens 的新输入（约 25 万+ 字节英文/代码粘贴，或大量高分辨率图片），外发请求即 >446,464 预算而 `context-overflow` 已被拦；已触发 `relay_due` 的那步若新增输入 >65,536 tokens 同理。固定封顶线无法对任意大的单步输入兜底（`tokenMeter.measure` 只按 session surface 计价，不直接测未落盘 `payload.messages`），故属**有界病态输入下的残余 P2**，不需要为此再拦发布或加大默认常量。
   - **修复（文档/注释）**：`index.js:1128` 注释 `"an order of magnitude above a notice plus a step's input"` 改为 `"well above the notice and typical step inputs"`；README zh/en、DETAIL zh/en、政策文档写明「余量覆盖通知（约 1–2k tokens）、规则与常规步输入，不覆盖单步超 65k tokens 的超大输入（如一次粘贴超大日志/多图）；遇此可用更大窗口路由或手动 `/compact` 交接」。

3. **[P2] 文档仍残留旧公式 `min(hard, budget)`、旧 `budget` 形状与已失效的改线数值建议；CHANGELOG 部分旧句未加勘误** —
   - **旧触发公式**：`README.md:714`、`README.en.md:812`（`relay_due`（预算封顶时）行）仍写 `min(硬线, 模型消息预算)` / `min(hard line, model message budget)`。改为 `min(硬线, 预算 − 余量)` / `min(hard line, budget − reserve)`。
   - **旧 `budget` 形状**：`docs/DETAIL.md:9` 与 `:65` 末尾仍写 `budget: { budget, over } | null`。改为 `{ budget, reserve, line, over } | null`（与 `README.md:169` 及 `budgetFindingOf` 一致）。
   - **改线建议数值已失效（较有实际误导性）**：`README.md:170,789`、`README.en.md:199,917`、`docs/DETAIL.md:52,100`、`CHANGELOG.md:80` 仍建议把三条线移到「预算之内（例如 380k / 400k / 430k）」。三条线顺序是**软/硬/紧急**（`src/config.js:79,94–96`，强制 `soft < hard < emergency` 于 `:622–626`）：现在封顶线是 380,928，硬线 400k、紧急线 430k 仍在其上，用户照做后硬线照样被压到 380,928，与软线 380k 只差 **928 tokens**！改为均低于 380,928 的间距组合（如软 320k / 硬 350k / 紧急 370k），或把 `maxTokens` 降到 32,768（预算 479,232 − 65,536 = 413,696，此时 380k/400k 可用但仍需 <413,696 说明）。
   - **CHANGELOG `[0.7.5]`（未发布段）内旧句缺勘误指向**：`CHANGELOG.md:80` 仍以现在时写「**`relay_due` 实际在 `min(硬线, 预算)` 触发**（本机即 446,464）」（第 83 行只给多挂载加了勘误，漏了本行）；`:17`（R1 条）留有 `min(硬线, 预算)`、`{ budget, over: { hard?, emergency? } }` 与「边界统一为『≥ 预算即封顶』」（现行为 `capped > 0 && capped < threshold`、`value > ceiling`）；`:19` 把规则 5 引文固定为「已被插件拦截」并称「规则不宣称未在执行的拦截」。给这三行各加一句「（已由下文 K3.2 修复更新为…）」或直接改成现行口径即可。

4. **[P2] 测试收尾缺口（对应上轮 P2-8 第 1 小条未做 + 规则 5 新分支无断言）** — `index.js:1576`（及 `relay_status` 同式 `:2364`）、`src/protocol.js:578`、`test/decision.test.mjs:86–88`。
   - **实测变异存活**：在 `<tmp>` 副本中把 `const projected = budget !== null && budget.measured !== null ? budget.measured : pressure` 变异回退为 `const projected = pressure`（即预算线退回用滞后 prompt 压力），跑 `node --test test/compaction.test.mjs test/decision.test.mjs` 结果 **0 fail（全部通过）**。原因：所有预算封顶测试都让 `pressure === measure`（`:618` 也一起改成 452k）。上轮 P2-8 明确要求的 `pressure: 410_000, measure: 447_000` 压线触发与反向（如 `pressure: 447_000, measure: 379_000`）不因预算线触发两条用例未补；`thresholdTokens === budget − reserve`（如硬线恰为 `380_928` 时不算 capped、不附 budget 段）等号用例也未补（现测 381k 差 72）。
   - **规则 5 新分支 0 断言**：`grep "未接入压缩引擎\|已被插件拦截" test/` 无任何命中；`test/decision.test.mjs:86–88` 只断言两个变体共有的 `'5) 禁止上下文压缩'` 与 `'不得用摘要…'`，把 `index.js:1627` 的 `compactionEnforced` 改回写死 `false` 测试也全绿。
   - **修复**：补 1 个 `pressure`/`measure` 双向用例 + 1 个硬线 `380_928` 等号断言 + 1 个规则 5 在 `compactionWrap.engine` false/true 下分别含「未接入压缩引擎」/「已被插件拦截」的断言（约 30 行测试代码）。

## 已核实

- **测试与检查（本人亲跑）**：
  - `npm test`：**tests 471 / suites 9 / pass 470 / fail 1**（duration ~10.5s / ~5.2s 各跑一次一致）。唯一失败为 `test/packaging.test.mjs:103` `"the repository carries no host path, credential, private key or real session id"`（`not ok 317`），不计。
  - `npm run check`：`tests` FAIL（同一失败）、`package` **PASS（0 problems）**、`hygiene` FAIL（扫描 146 个文本文件，**8 findings**），8 处全部是 `docs/relay/HANDOFF_20261215_1100_a2e8b608.md`（:9,:47,:51）、其 `_K3_REVIEW.md`（:20,:28）、`HANDOFF_20261215_1218_5adb3e6d.md`（:9,:38）及其 `_K3_REVIEW.md`（:7）中的主机路径；`git status` 确认这 4 个文件全部 Untracked、不在 diff 内。单独跑 `test/compaction.test.mjs` 为 **32/32 pass**；`test/client.test.mjs` + `test/decision.test.mjs` 合计 **94/94 pass**。
  - `git diff --check 6151383..HEAD` 退出码 0；全程未改任何仓库文件（`git status --porcelain` 非 `??` 项为空），`<tmp>` 验证目录均已删除。
- **`targetHeaderOf` 对比与边界**：
  - 与后端 `switchedHeader`（`dsh-compaction-basic/src/index.ts:64–73`）在换路时逐行同式；差异仅在「`previous` 缺失/同路由」时 `switchedHeader` 返回 `undefined` 而后端走 `requestHeader()`，本函数直接返回 `previous`（或 `undefined`），语义等价。本人用 pre-step + `measure` spy 对 7 组用例（同路由、换路无/有 `reasoningEffort`、`adapterDefaults.maxTokens: true`、仅 `reasoningEffort` 默认、`selection` 带额外 `maxTokens` 字段、`previous` 深冻结）与参考 `switchedHeader` 差分比对全部相等，同路由时返回**同一个 `previous` 引用**。
  - `measure` 并不靠对象引用判身份：`dsh-token-meter/src/index.ts:152–162` 先 `canonicalHeader` 再 `optionalHeaderEquals` → `headerEquals`（`dsh-session-store/src/request-header.ts:23–54`）做**结构相等**比较（`callConfigEquals` + `adapterDefaults` + `tools`），且 `canonicalHeader` 只取 `config`/`adapterDefaults`/`tools` 普通字段，故非 plain 实例浅拷贝也不破坏比较。真实 `requestHeader()` 返回深冻结 plain 对象（`dsh-session-store/src/index.ts:513–522`）。`previous.config` 为 undefined 且有合法 `selection` 时 `{ ...undefined, ...selection }` 正常得到 `config: { provider, model }` 不抛错（此时后端 `switchedHeader` 因 `completeRoute` 为空返回 undefined 走旧 header，插件按本步 `modelSelection` 估预算反而更贴近 `agent.ts:432` 即将用 `decision.selection` 发的请求）。
  - `reasoningEffort` 出现在 `selection` 中时被 `...selection` 覆盖并保留（与后端一致）；同 provider/model 仅 effort 不同两边都视为未换路由（与后端 line 66 一致）。空字符串 `provider: ''`/`model: ''` 插件未查 `.length`（后端 `completeRoute` 查），但 `resolveModelInfo` 会失败或查不到有效 `contextWindow` 而落入 `budget = null`，不误封顶。
- **一条生效线一致性**：`relayLineOf`、`budgetFindingOf`、`relay_due` 判定 `projected >= relayLine`（`index.js:1577`）与 `relay_status.state`（`2367`）共用同一 `relayLine` 与同一 `projected` 公式。`relayLineOf` 用 `capped < threshold`、`budgetFindingOf` 用 `value > ceiling`：当 `threshold === ceiling` 时 `relayLine` 数值等于 ceiling 且 `capped` 为 `false`（不提前触发、不报 `budgetCapped`，正确）；当 `capped <= 0`（预算 ≤65,536 的极小窗）两者同时不封顶（`relayLineOf` 回退 `threshold`、`budgetFindingOf` 返回 `null`），无分叉。硬线在 ceiling 下、紧急线在其上时 `finding.line` 仍是实际生效硬线、`over` 只列紧急线，`budgetCapped` 为 false（未因预算提前），自洽。
- **余量充足度**：见新发现 2（常规 ~1.5k–3k tokens vs 65,536，富余 >20 倍；仅单步 >65k tokens 新输入为残余 P2）。
- **重入与 try/catch 推理**：
  - 后端 `compactIfNeeded('pressure')`（`index.ts:327–331`）从 `requestHeader()` 到 `return this.compactPressure(...)` **没有任何 `await`**；`compactPressure` 从入口到 `meter.measure`（`:352–355`）也**没有 `await`**。因此外层判 `measured < threshold` 放行到内层后端重测之间同步无间隙，surface 不可能变化，内层必在 `:372` 返回 `null`，不会进入剪枝（`:376`）或 `compactRegion`。后端重试循环在 `compactPressure` 内部、调的是 `this.compactRegion`（`:392`）而非 `compactPressure`，不会复用/泄漏 `reentrant` 判定；`'context-overflow'` 在外层 line 1259–1263 直接拦截，从不加 `reentrant`。`finally` 保证异常也删标记；标记键为 `agent` 对象本身（后端 `:331` 原样传同一个 `agent`），别的 agent 并发 `await` 交错不会命中该标记。即使假想内层跳过包装直达 `original`，后端自身 `:372` 阈值判断仍在，放行不等于强制压缩——除「非标准后端在 `compactIfNeeded` 内先 `await` 让 surface 暴涨、再连调 `compactPressure`」外不存在跳过应拦截决策的路径，真实后端无此路径。
  - `compactionGuardOf` 抛错时 `guard` 停在 `null` → catch 走 `original.apply`（fail-open）：**判定 acceptable（可接受，附说明即可，不列缺陷）**。理由：① `compactionGuardOf` 现实中几乎不会抛——`get` 是 `() => current` 纯闭包读（`index.js:371`）、`isSubagentHeader` 是纯字段布尔运算（`src/workspaces.js:53–55`）、`matcher.match` 中 `readManifest` 已自带 try/catch 把 IO 错误吞为 `null`（`workspaces.js:69–79`）、正则已在 `normalizeRules` 预编译；② 若 `compactionGuardOf`（如 `matcher.match`）真发生全局性抛错，此时根本无法区分命中与未命中会话——在该分支改 fail-closed（答 `null`）会把**全宿主未命中会话**的自动压缩也一并封死，危害更大；③ `readManifest` 读 `project.yaml` 失败返回 `null` 时 `project-id` 规则本就判 `NO_MATCH`（返回未命中而非抛错），该会话在 pre-step 守卫眼里同样不是命中会话，口径一致。
- **dispose / remount 与规则 5 翻转**：`record.restore` 用 `restores.splice(0)` 且仅 `target[COMPACTION_WRAP] === record` 时删 Symbol（`index.js:1308–1313`），天然幂等；`dispose()` 内每个 `record.restore()` 与 `stats.flush()` 各自 try/catch。实测 `p1.dispose()` 连调两次后再跑 `made.runEffects()`，原型方法 `engine.compactIfNeeded === orig`、自有属性为 false。`disposed` 声明在 `mount` 闭包内（`:320`），`disposed = true` 只在 `dispose()`（`:2763`）设置，重挂载走新 `mount()` 得到全新 `disposed=false`/`compactionWrap`/`liveWraps`/`reentrant`——实测 `p1.dispose()` 后 `p2` 在同一引擎上独立包装并正常工作。规则 5 的 `compactionEnforced` 取自注入当下的 `compactionWrap.engine`：实测引擎未加载时 turn 1 文案为「当前宿主未接入压缩引擎」；`services.compaction` 后至并 `flushInjects()` 后 `compactionWrap.engine` 立即变 true，当回合因「每回合一次 + `decisionRuleTurns`」设计不重注（当回合已注入的旧文案仍明确禁止压缩及一切变相压缩），下一 turn（turn 2）自动变为「DSH 的自动压缩已被插件拦截」。`relay_status` 描述是恒真的条件式表述，不受中途挂载/卸载影响。
- **文档 grep 与版本一致性**：多挂载反序表述在 README/DETAIL/policy 已无残留（仅 `CHANGELOG.md:82` 保留原文并由紧邻 `:83` 勘误更正）；预算旧句残留见新发现 3 清单；policy 文档 `docs/SESSION_RELAY_POLICY_2b9998bd.md:21` 已正确改为「目标模型…减余量…380,928」。版本三处一致：`package.json:3` `"0.7.5"`、`index.js:72` `export const version = '0.7.5'`、`CHANGELOG.md:8` `## [0.7.5]`。`client.js` 未读取 `budget.over` 等旧字段，不受 `budgetFinding` 形状变化影响。

## 发布清单

- 把 `README.md:284` 与 `README.en.md:336` 安装示例的 `@0.7.4` 改为 `@0.7.5`（上轮已列、本次仍在）。
- 把 `CHANGELOG.md:8` 的 `## [0.7.5] - 2026-12-22` 改为实际发布日期（当前日期已是 2026-12-23）。
- 在干净检出（或先把 4 个 untracked `HANDOFF_20261215_*` 文件及其 `.approval.json` / `_K3_REVIEW.md` 归档移出仓库目录）重跑 `npm test` 与 `npm run check`，确认 471 全过、hygiene 8 findings 归零；它们不进 `npm pack`，纯为本机工作区整洁。
- 若顺手处理新发现 1–4（均为小改），改后重跑测试并重新生成绑定新 sha256 的回执再走交接审批门禁；若不改代码直接发，本回执 sha256 已绑定当前 HEAD 工作区状态，可直接用于门禁校验。
- 本地 `HEAD` 领先 `origin/main` **6 个提交**（`5269023`…`a291a33`），按仓库流程 commit 收尾项（如有）、push `main`、创建并推送 `v0.7.5`（或仓库惯用命名）tag、发布 npm / bundle（`plugin_manager install_bundle`）。
- 安装后在线核对 `/version` 为 `0.7.5`、`relay_status.compaction` 为 `{ block: true, engine: true }`（命中会话）、`relayLineTokens` 为 `380928`，以及 `relay_status.budget` 含 `reserve: 65536`；重启 DSH 后再确认一次引擎包装仍生效。

## 绑定

```text
c9b3a9b2ac8d69b4211bc22be69f63153c6e5a0e39488095e05e60b13520aa34  index.js
d5b9312568a277ea5772a883c9c7e169dd9854251d26e4b1ad34c2749048051f  src/config.js
fede2e47494180c2060a5e7d095c0fff1f1d435ad205570e06cb414b3bdf08e8  src/stats.js
7bee99aa3e56b284a77b747978f717a8511bf4f30d2e5e192216b2140271cc04  src/protocol.js
9d9462ad5579fa3b7858d41577d9549bcf1cc7705cac7b7c252a2d5d699d110e  client.js
ef53b1522cc10715a58f5302e0c7bfd5331b2389efbbbd3a9ad942c0df0e394a  test/compaction.test.mjs
71fa41d8e663b885b9620fa0e46ce8cf151a37457135a24792c63615917df237  test/decision.test.mjs
ed853b55028d145787f07a8c09257a33c768b4398d0eeab211cbc03a6147ba9c  test/client.test.mjs
3c66cd3aa2c8e1a68dd50c76466c843654d69dc80be3deaa98fdee21470792ed  test/helpers.mjs
69aa7645c5dd7b086b19de37437605ef240f423feac73ce4a9fb84dfe3e76902  package.json
e4c2e7cd5afe0451ea3912bdf6b999ad72bcb7eb375068e4a2b46d877564b68d  CHANGELOG.md
25ca89458535d3ccfffd2903900484f4a88bd92b1e966b607d52a3f8433cb26e  README.md
5761e2272ad59c9e4b6665bce675fa4a9863eb762c080126220753743222fe49  README.en.md
825e3ef1e853a972bfb94c3e6e0fc56965c5a41653c9cdb2edb888500b70b48a  docs/DETAIL.md
c03b6ae5d8e3431a9a19543f49496d164c524807e64e0afc0d0cf77d05b78c4b  docs/SESSION_RELAY_POLICY_2b9998bd.md
143a36e77e5c9e06c6e48f1938a85e334e77601dfd817521cdd76bcba7a48f35  docs/relay/RELEASE_0.7.5_K3_FLASH_REVIEW.md
```

```yaml
verdict: READY
p0: 0
p1: 0
p2: 4
reviewer: kimi-a/k3.2-flash
round: 2
previous:
  P1-1: CLOSED
  P1-2: CLOSED
  P2-3: CLOSED
  P2-4: CLOSED
  P2-5: CLOSED
  P2-6: CLOSED
  P2-7: CLOSED
  P2-8: PARTIAL
reviewed_files:
  - path: index.js
    sha256: c9b3a9b2ac8d69b4211bc22be69f63153c6e5a0e39488095e05e60b13520aa34
  - path: src/config.js
    sha256: d5b9312568a277ea5772a883c9c7e169dd9854251d26e4b1ad34c2749048051f
  - path: src/stats.js
    sha256: fede2e47494180c2060a5e7d095c0fff1f1d435ad205570e06cb414b3bdf08e8
  - path: src/protocol.js
    sha256: 7bee99aa3e56b284a77b747978f717a8511bf4f30d2e5e192216b2140271cc04
  - path: client.js
    sha256: 9d9462ad5579fa3b7858d41577d9549bcf1cc7705cac7b7c252a2d5d699d110e
  - path: test/compaction.test.mjs
    sha256: ef53b1522cc10715a58f5302e0c7bfd5331b2389efbbbd3a9ad942c0df0e394a
  - path: test/decision.test.mjs
    sha256: 71fa41d8e663b885b9620fa0e46ce8cf151a37457135a24792c63615917df237
  - path: test/client.test.mjs
    sha256: ed853b55028d145787f07a8c09257a33c768b4398d0eeab211cbc03a6147ba9c
  - path: test/helpers.mjs
    sha256: 3c66cd3aa2c8e1a68dd50c76466c843654d69dc80be3deaa98fdee21470792ed
  - path: package.json
    sha256: 69aa7645c5dd7b086b19de37437605ef240f423feac73ce4a9fb84dfe3e76902
  - path: CHANGELOG.md
    sha256: e4c2e7cd5afe0451ea3912bdf6b999ad72bcb7eb375068e4a2b46d877564b68d
  - path: README.md
    sha256: 25ca89458535d3ccfffd2903900484f4a88bd92b1e966b607d52a3f8433cb26e
  - path: README.en.md
    sha256: 5761e2272ad59c9e4b6665bce675fa4a9863eb762c080126220753743222fe49
  - path: docs/DETAIL.md
    sha256: 825e3ef1e853a972bfb94c3e6e0fc56965c5a41653c9cdb2edb888500b70b48a
  - path: docs/SESSION_RELAY_POLICY_2b9998bd.md
    sha256: c03b6ae5d8e3431a9a19543f49496d164c524807e64e0afc0d0cf77d05b78c4b
  - path: docs/relay/RELEASE_0.7.5_K3_FLASH_REVIEW.md
    sha256: 143a36e77e5c9e06c6e48f1938a85e334e77601dfd817521cdd76bcba7a48f35
```

## lead 处置（第二轮，2026-12-23，非复核方文字）

四项 P2 在收到 READY 当轮全部收掉（复核方建议「若顺手处理…重新生成回执」；四项均为小改，lead 选择收掉再发，并已用全套测试验证）：

- P2-1：包装器改为「先判定、后执行」——守卫 try/catch 只包裁决，`original.apply` 在 try 之外只调一次，错误原样抛给 DSH；汇点的 `compactionGuardOf` 单独 try/catch。补「未命中会话原方法抛错只调 1 次且错误原样抛出」用例。
- P2-2：`index.js` 注释与 README zh/en、DETAIL zh/en 写明余量覆盖通知与常规单步输入、不覆盖单步 >65k tokens 的超大输入及出路。
- P2-3：台账行公式改 `min(硬线, 预算 − 余量)`；DETAIL `budget` 形状补 `reserve` / `line`；失效的「380k / 400k / 430k」改为「软 320k / 硬 350k / 紧急 370k」并说明原因；CHANGELOG 三处旧句加勘误。
- P2-4：补 `pressure` / `measure` 双向用例、配置硬线等于封顶线不算封顶、规则第 5 条两种措辞（含经 pre-step 无压缩服务时的实际注入）。

本节之后代码再次变动（`index.js` 包装器结构、注释；测试；文档），因此上面第二轮的 sha256 绑定的是 `a291a33` 的工作区，而不是收尾后的 HEAD；发布前如需对收尾提交再取一份回执，应重新派发。
