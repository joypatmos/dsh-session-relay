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
