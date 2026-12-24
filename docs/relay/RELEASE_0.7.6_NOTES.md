## 0.7.6 — 禁止压缩拦截器真正对准线上的压缩服务，并能自愈、可诊断

### 修复

- **拦截器此前从未对准线上压缩服务（0.7.5 线上 `session-9db56b9c…`，12-23 22:30 第 4 次被自动压缩而非 handoff）。** DSH 0.3.0-rc.2 的 web-app 组合禁用宿主平面的 `compaction-basic`，把压缩栈挂在每个 agent preset 的 `isolate: { compaction: true }` 域里；relay 挂在宿主平面，`ctx.inject(['compaction'])` 的子 fiber 永远 `PENDING`、`ctx.get('compaction')` 为空——`relay_status` 只报 `engine:false`，台账没有任何 `compaction_blocked` 行，决策规则第 5 条却把责任推给「宿主未接入压缩引擎」。
  - `resolveAgentEngine(agent)` 三级解析：(a) `ctx.get('agentPresets', false).serviceFor(agent, 'compaction')`——DSH 把 preset 挂在 `createScope(owner, key).ctx.extend(…)` 下，agent 的 `agent.ctx` 只经 dsh-scope `bindScopeParent` 父键链关联（不是 cordis isolate 继承，`agent.ctx.get('compaction')` 在真实 DSH 上为 `undefined`）；只接受提供方 fiber ACTIVE 且至少有一个压缩方法的实例（`meta.realm: 'preset'`）；(b) 回退 `agent.ctx.get('compaction', false)`（`'agent'`）；(c) 回退宿主 `ctx.get`（`'host'`）。按实例包装（`WeakMap` + 已包装实例集），`compaction.engines` 为已包装实例数，每个 preset 域各一份；规则第 5 条的「已被插件拦截」按**该 agent** 解析到的实例计算。
  - **自愈**：`agent/pre-step` 与 `agent/request-error`（溢出恢复）各注册一个 cordis `prepend` 的只做自愈透明钩子，排在 compaction-basic 自己的监听器之前——宿主调 `this.compactIfNeeded` 时方法已被包装；`internal/service` 钩子覆盖宿主平面引擎重载；`ctx.inject` 回调永不抛出（cordis 4.2.0 的子 fiber 回调抛错一次即永久 FAILED）；每次解除武装（`inject-cleanup` / `service-unset` / `inject-reload` / `service-replaced` / `dispose`）都落 `lost` 行并清状态。
  - **措辞**：守卫开启但未就位时，规则第 5 条改为「拦截器正在自动重接」，不再归咎宿主。

### 新增

- `relay_status.compaction` / 面板 `/state` 新增 `engines`（已包装实例数）与 `detail`（`inject`、`attempts`、`lastAt`、`lastError`、`host`、`realm`、`level`、`failed[]`、`healed`、`lostAt`、`lostReason`）。`detail.lastError` 只在当前 agent **未受保护**时非空；`detail.host` 单独报宿主平面结果（`inject-pending` / `armed` / `engine-unavailable`），所以「`engine:true` + `host:'engine-unavailable'`」是 DSH 默认组合下的正常形态。
- 台账新增 `compaction_guard` 事件：`armed{trigger: inject|internal/service|pre-step|request-error, realm}`、`lost{reason}`、`failed{reason}`（按会话 × 原因去重）；`totals` 新增 `compactionGuardLost`（仅全局）与 `compactionGuardFailed`（全局 + 按会话）。面板概览显示守卫状态，台账页可筛选。
- 决策规则第 5 条在守卫已就位时写「DSH 的自动压缩已被插件拦截」，否则写「拦截器正在自动重接」——可从会话日志直接还原守卫随时间的状态。

### 升级注意

- **行为变化**：开启 `compaction.block` 的命中工作区，DSH 的三条自动压缩路径（步间压力 / 模型切换 / 溢出恢复）现在**真的**被拦下，上下文保留到接力线——到线必须 handoff，不再有压缩兜底。请确认硬线与紧急线落在目标模型的消息预算内（见 README「预算封顶」）。
- 修复对**已存在**的会话生效需重新加载插件 / 重启 DSH；之后 matched 会话的下一步会经 `agentPresets.serviceFor` 装上（台账 `armed{realm:'preset'}`）。
- `relay_status.compaction.detail.inject` 在 DSH 默认组合下会一直是 `pending`——这是宿主平面没有 `compaction` 服务的正常值，不代表故障；看 `engine` / `engines` / `detail.realm` 判断守卫是否就位。
- 安装：`plugin_manager install_bundle @joypatmos/dsh-session-relay@0.7.6`，然后重启 DSH；继续用 `link:` 指向本仓库时同样需要重启（或重新加载插件）。

### 已知遗留（复核 R3/R4 记录，不影响拦截功能）

- **P2** 生产布局下若域内引擎**存在但不可包装**（如冻结），`failed` 行的原因会被宿主平面探针覆盖成 `engine-unavailable`，真实逐方法原因只在 `detail.failed`。
- **P2** preset 重载换引擎后，旧实例的包装记录要到插件卸载才释放（`engines` 可能多计 1；新实例包装失败时 `engine` 可能仍为 true）。
- P3 `healed` 在新域首次装上时也会 +1（文档定义为丢失后的恢复）。
- P3 `armed` 行可能携带上一步残留的 `meta.error`（仅在紧接着一次失败后出现）。
- P3 文档中「每步核对实例并 `service-replaced`」仅对宿主平面成立（本版已限定表述；preset 域见上第二条）。

详见 handoff §3 与回执 R3/R4。

### 复核与检查

- 代码复核（`ollama/deepseek-v4.1-flash:1214`）：四轮，R1 `CHANGES_REQUESTED`（P0 1：自愈晚于宿主监听器 / P1 2 / P2 6 / P3 3）→ R2 `READY`（P3 3）→ R3 `READY`（P2 2 / P3 3，遗留）→ R4 `READY`（P0 0 / P1 0 / P2 2 遗留）。回执 `docs/relay/INCIDENT_20261223_compaction_guard_lost_9db56b9c_FLASH_REVIEW.md`。
- `npm test`：489 tests / 489 pass / 0 fail；`npm run check`：syntax 15 / tests 22 / package 0 problems / hygiene 0 findings。
- 真实 Cordis 4.2.0 + dsh-scope 回归测试（`test/compaction-cordis.test.mjs`，11 个用例，含 DSH 真实拓扑与生产监听顺序），vendored 仅测试使用、不进发布包。
- 线上验证（12-24 07:54，重挂载后）：`relay_status.compaction = { engine:true, engines:1, detail:{ realm:'preset', host:'engine-unavailable', lastError:null } }`，台账 `armed{trigger:'pre-step', realm:'preset'}`；本会话决策规则第 5 条渲染为「已被插件拦截」。**第一次真实拦截（到线出现 `compaction_blocked`）在发布时尚未发生**——matched 会话尚未到线。
