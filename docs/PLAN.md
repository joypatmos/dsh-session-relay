# dsh-session-relay v0.2.0 — 实施方案（Lead 草案 r3，已按 K3 r1+r2 修订）

> 状态：**K3.1 Pro r3 READY / P0=0**（2026-12-10），进入施工
> 作者：lead（DeepSeek-V4.1-Flash）
> 日期：2026-12-10
> 目标仓库：`$HOME/work/dsh-session-relay` → `https://github.com/<account>/dsh-session-relay`（**先 private，稳定后再转 public**）
> 运行环境：DeepSeek Harness 0.2.2-rc.5（Desktop 打包版；Web GUI 由 `dsh-host-webserver` 提供，同机 loopback）

> 说明：本文档将随仓库公开。**不得**写入本机绝对路径、用户名、密钥或真实会话内容；示例一律用 `<workspace-root>`、`$HOME`、`<session-id>` 等占位符。

---

## 0. 一句话

把「项目内 450k 上下文接力 guard」升级为**可配置、带图形界面、有统计台账的独立公开插件**：侧边栏「会话接力」页面可选择生效工作区、调节交接阈值、勾选 handoff 复核方（如 kimi A / kimi B 的 K3.1 Pro，可任选其一），并查看按时间 / 会话 / 工作区 / 复核方拆分的交接统计与 handoff 台账；原有 guard、bootstrap 提权、A→B→C failover 行为全部保留并回归测试。

---

## 1. 背景与现状

现有插件（v0.1.0）随项目 `the-problem-of-pain-v2-ds` 的 `tools/dsh-session-relay/` 维护，已通过 profile `link:` 安装生效（本会话的 `relay_status` / `relay_route` 工具即来自它）：

1. `agent/pre-step` 守卫：cwd 命中 `project.yaml` 的 `project.id: the-problem-of-pain-v2` 且上下文压力 ≥ 450k 时，向进入 step 的消息批注入 `[SESSION-RELAY]` 指令；
2. bootstrap 会话校验（handoff sha256 + `.approval.json`）后自动授予 `danger-full-access`；
3. `agent/request-error` 上 A→B→C 路由 failover（最多 2 次）；
4. `relay_status` / `relay_route` 两个工具。

痛点：阈值、生效范围、复核方硬编码；无 GUI；无统计（何时触发、哪些会话、运行多久、交接几次、谁复核）。

参考实现（只读，均为本机同版本 DSH 上已验证可运行的代码/文档）：

- 旧插件：`<old-workspace>/tools/dsh-session-relay/{index.js,test.mjs,cordis.patch.yml,package.json}`（迁移时按本机路径只读引用，不写入本文档）
- 同机第三方插件范例：`<plugin-reference>/dsh-token-metrics/`（GUI slot + 同源 HTTP + 统计 + 测试桩；尤其 `index.js` 的 `ctx.inject(['webServer'])` / `server.register({kind:'prefix'})` / `isTrustedRequest()`、`client.js` 的 `sidebar.panellist` + `main` + `ctx.locale.register`、`src/zstd.js` 多帧解压、`test/*.mjs` 的 fake ctx 与 window/React 桩）
- 运行中 DSH 0.2.2-rc.5 的权威文档：`<dsh-install>/node_modules/@deepseek-ai/*/README.md`（`dsh-agent`、`dsh-session`、`dsh-llm`、`dsh-token-meter`、`dsh-client-ui-layout`、`dsh-client-ui-settings`、`dsh-host-webserver`、`dsh-config-editor`、`dsh-settings`、`dsh-app-boot`）

---

## 2. 目标与非目标

### 2.1 P0 目标（v0.2.0 必须交付、验收阻断）

- **G1 GUI 主入口**：侧边栏「会话接力」图标 + 独立主面板（`main` slot，key `session-relay`），首屏为概览；页面含 设置 页签（工作区 / 阈值 / 复核方）与 统计 页签（基础统计）。
- **G2 工作区选择**：两条规则：①绝对路径前缀；②项目标记（向上查找 `project.yaml` 的 `project.id`）。默认只有一条项目标记规则 `the-problem-of-pain-v2`，保证旧项目开箱即用且仓库无绝对路径。可增删改，保存后立即生效。
- **G3 阈值可调**：硬线 / 软线 / 紧急线三条阈值可调（默认 450k / 430k / 480k），前后端双重校验；保存后热生效（volatile 配置，不重启插件）。
- **G4 复核方多选**：候选可多选/启用/禁用（默认 kimi-a / kimi-b / kimi-c 的 `k3.1-pro`），策略「任意已注册（自动探测）/ 固定优先级」；`relay_reviewers` 工具供 lead 探测并选定；注入文本必须列出当前生效复核方链。**语义严格区分「目录已注册」与「额度/凭据已验证」**。
- **G5 基础统计**：按日、按会话（运行时长/触发次数/峰值压力）、按工作区、按复核方（picks/handoffs）聚合；KPI 汇总；历史回填（支持多帧 zstd 会话日志）；**P0 最小 handoff 扫描与聚合**（KPI「累计交接」的数据来源）；`relay_stats` 工具。
- **G6 保留旧行为**：注入去重、bootstrap 仅凭真实 approval sha 提权（手动 marker 不提权）、failover 最多 2 次且非路由错误不切换、子代理不参与。
- **G7 工程化**：`npm run check` 全绿；MIT LICENSE；中英 README；`docs/DETAIL.md`；原创 `icon.svg`；GitHub Actions CI；推送到 public 仓库。

### 2.2 P1（P0 测试全绿后按序做；做不完写入 Backlog，不阻断 P0 验收）

- 台账 **UI 页**（展示 P0 扫描结果）；
- 统计页 SVG 柱状/条形图、CSV/JSON 导出；
- `round-robin` 复核方策略；
- 更完整的双语润色、亮暗主题细节打磨。

### 2.3 非目标（本版不做，写入 README/Backlog）

- 不替代项目脚本 `session_relay.py`（draft/validate/approve/bootstrap）；不改该项目规则文档。
- 不自动发起复核子代理：插件只提供候选、探测和注入指令。
- 不做实时付费/额度探测（`listModels` 只能证明目录注册；真实额度探测列入 Backlog）。
- 不做文件系统浏览器、多用户/远程鉴权、浏览器截图或 mock 预览。
- 不改 profile 的 `package.json` / `cordis.patch.yml`（安装走 `plugin_manager`）。

---

## 3. 用户故事与验收场景

### 3.1 P0 验收（AC1–AC10）

| ID | 场景 | 期望 |
|---|---|---|
| AC1 | 安装后 GUI | 侧边栏出现「会话接力」图标；点击进入主面板；设置/统计页签可切换；无控制台 slot 崩溃。**视觉项在无浏览器控制时只能标记「待用户目检」**，不得虚报通过 |
| AC2 | 默认配置 | 首次运行：1 条项目标记规则 + 450k/430k/480k + kimi-a/b/c 三候选（启用，策略 first-available）；持久化模式在 `/state.persistence` 中报告为 `config-editor` 或 `file` |
| AC3 | 工作区 | 新增路径工作区 `<tmp>/foo` 保存后，`<tmp>/foo/sub` 命中、`<tmp>/foobar` 不命中（`path.relative` 边界）；删除后立即失效；project-id 规则可命中任意深度的 cwd |
| AC4 | 阈值 | 同时把软/硬/紧急改为 180000/200000/240000 保存后，fake ctx 压力 210000 注入一次、190000 不注入；非法值（soft≥hard、hard>emergency、非整数、越界）被 400 拒绝且持久层不变 |
| AC5 | 复核方 | 只启用 kimi-b 时注入文本只列 kimi-b；`relay_reviewers pick` 返回 `{probed:false, catalogAvailable:true}` 语义与原因；全部不可用返回 `ok:false`；effort 必须是枚举且若模型目录声明 efforts 则校验包含该值 |
| AC6 | 统计 | `/stats` 返回 totals/byDay/byWorkspace/byReviewer/sessions；手造 3 条 relay_due 数字正确；range 过滤正确；activeMs = 相邻活动间隔 ≤5min 的累加 |
| AC7 | 回填 | 多帧 zstd fixture（两次 `zstdCompressSync` 追加）能完整解析；真实 `$DSH_HOME/sessions` 能解析出会话与活动时间、不崩溃；重复回填不重复计数；live 注入后强制回填仍只计一次（统一 key=`relay_due#<message.id>`）；bootstrap 回填事件命名 `bootstrap_seen`（**不是** grant）。注：本机历史日志可能没有 relay_due，计数正确性以 fixture 为准 |
| AC7b | handoff 扫描（P0） | 路径工作区与 project-id 近期 cwd 根上找到 `HANDOFF_*.md`；无 approval 时仍返回行（reviewer/verdict 为 null）；fixture 断言 reviewer/verdict/sha/range；KPI「累计交接」来自该扫描而非 bootstrap 事件 |
| AC8 | 安全 | 跨站 Origin POST 403；非 JSON POST 415；超大 body 413；错误信息统一 sanitized，不回显 `DSH_HOME`/数据目录绝对路径 |
| AC9 | 回归 | bootstrap sha 匹配 → 提权并记 `bootstrap_grant`；sha 不匹配/缺 approval/手动 marker → 不提权；failover A→B→C 最多 2 次；非路由错误不切换；子代理会话不注入不 failover |
| AC10 | 工具 | `relay_status` 返回动态阈值、workspace 命中详情、reviewers、stats 摘要；`relay_route` 白名单行为不变；`relay_stats` 可用 |

### 3.2 P1 验收（AC11–AC13，不阻断 P0）

| ID | 场景 | 期望 |
|---|---|---|
| AC11 | 台账 UI | 台账页展示 P0 扫描结果（表 + RELAY_STATUS + 审批人 + verdict + sha + 路径复制） |
| AC12 | 导出/图表 | 统计页图与 CSV/JSON 导出可用；CSV 转义正确 |
| AC13 | 发布 | **private** 仓库创建、`main` 推送成功、账号可访问；`npm pack --dry-run` 文件清单符合 `files`；公开待稳定后由用户决定 |

### 3.3 验证状态规则（不虚报）

- 单元/集成测试通过 = 「逻辑验证通过」；
- `plugin_manager install_bundle` 返回 `applied` 且 `curl /health` 成功 = 「Host 在线验证通过」；
- native 持久化验证：插件在线时 `POST /config` 改阈值 → `GET /state` 读回 → 只读检查 profile patch 已写入（不手改）→ 恢复原值；若安装返回 restart-required 无法执行，记为「待重启验证」；
- 无浏览器控制时，侧边栏图标/页签渲染 = 「待用户目检」，不得记为通过；
- 若安装返回 `restart-required`，AC1 的在线部分记为「待重启验证」，交付报告明确写出。

---

## 4. 架构总览

```
┌──────────────────────── Browser (client.js, 手写 ModuleLoader bundle) ────────────────────────┐
│ sidebar.panellist → 「会话接力」图标                                                          │
│ main (key=session-relay) → React 面板：概览 / 统计 / 设置（P1 加台账）                        │
│        │ 同源 fetch /api/dsh-session-relay/*                                                  │
└────────┼──────────────────────────────────────────────────────────────────────────────────────┘
         ▼
┌──────────────────────── Host (index.js, Loader plugin) ──────────────────────────────────────┐
│ Config（原生首选）  → cordis Config + .volatile() + configEditor（热生效）                     │
│ 回退（若原生不可用）→ $DSH_HOME/session-relay/config.json（原子写，/state 报告模式）          │
│ 统计仓 stats.js     → events.jsonl（追加/轮转/裁剪）+ sessions.json（防抖落盘）               │
│ 回填   backfill.js  → $DSH_HOME/sessions/**/session.v*.jsonl[.zstd]（多帧解压、增量水位）     │
│ 台账   handoffs.js  → 路径工作区 HANDOFF_*.md + *.approval.json（P0 扫描/聚合）               │
│ 复核方 reviewers.js → 候选目录、ctx.llm.listModels 目录可见性探测（60s 缓存）、策略选择       │
│ HTTP   http.js      → 同源门卫 + 路由表 + 统一错误                                            │
│ 守卫   index.js     → agent/pre-step 注入/去重/提权；agent/request-error failover             │
│ 工具   index.js     → relay_status / relay_route / relay_stats / relay_reviewers              │
└───────────────────────────────────────────────────────────────────────────────────────────────┘
```

数据流：

1. **实时**：guard 在 `agent/pre-step` 观察会话活动 / 压力 ≥ 硬线 / 注入 / live bootstrap 提权 / failover → 写 ledger + 更新 sessions 索引；
2. **按需**：GUI 打开 → `GET /state`；统计页 → `GET /stats`；
3. **历史**：启动后延迟 30s、之后每 `stats.rescanMinutes` 分钟增量回填；GUI 可手动触发 `POST /backfill`；
4. **写配置**：GUI 保存 → `POST /config` → 校验 → 原生模式 `configEditor.edit(ctx.fiber.entry, ...)`（volatile 字段原地生效）；回退模式原子写 config.json 并热替换内存配置。

---

## 5. 配置模型（按 K3 P0-1 修订）

### 5.1 持久化：原生优先，回退明确

- **首选（native）**：声明 `export const Config`（schemastery schema），GUI 可编辑字段全部 `.volatile()`；`apply(ctx, config)` 中按 `config.<field>.get()` 读取当前值；`POST /config` 调用：

  ```js
  const editor = ctx.get('configEditor')
  if (!editor || !ctx.fiber?.entry) throw new Error('config editor unavailable')
  await editor.edit(ctx.fiber.entry, current => validateAndMerge(current, candidate))
  ```

  校验失败抛出带 `code` 的 Error；editor 拒绝/高优先层覆盖时原样报告给 GUI。volatile 字段更新**不重启插件**。
- **Config 导入**：`@deepseek-ai/schemastery` 通过 `peerDependencies` 声明为 peer（该版本 DSH 的 profile-resolution 对 linked 目录做 peer-aware 解析）；首行用 `try { const { default: z } = await import('@deepseek-ai/schemastery') } catch {}` 动态导入，**导入失败不阻塞插件激活**（此时 `Config` 不导出）。
- **回退（file）**：`configEditor` / `ctx.fiber.entry` / schemastery 任一不可用时，使用 `$DSH_HOME/session-relay/config.json`（`0600`、原子写）；`/state` 与 README 明确报告 `persistence: 'file'`，并在日志 warning 说明原因。
- `$DSH_HOME/session-relay/` 同时用于 events/sessions/backfill 等**数据文件**（数据不是配置；与 token-metrics 的 dataDir 做法同类）。
- 旧 cordis 行配置（`thresholdTokens` 等）**不再读取**：新默认值与旧生产值一一对应，行为不变；若有用户自定义旧值，README 说明在 GUI 重新设置。不写 profile patch，不做隐式迁移。

### 5.2 Config 字段（schemastery，全部 `.volatile()`，除只读元数据）

```js
Config = z.object({
  enabled:               z.boolean().default(true).volatile(),
  workspaces:            z.array(WorkspaceRule).default([...]).volatile(),
  thresholdTokens:       z.number().step(1000).min(10000).max(1000000).default(450000).volatile(),
  softThresholdTokens:   z.number().step(1000).min(10000).max(1000000).default(430000).volatile(),
  emergencyThresholdTokens: z.number().step(1000).min(10000).max(1048576).default(480000).volatile(),
  injectOnThreshold:     z.boolean().default(true).volatile(),
  autoFullAccess:        z.boolean().default(true).volatile(),
  autoFailover:          z.boolean().default(true).volatile(),
  maxFailovers:          z.number().step(1).min(0).max(5).default(2).volatile(),
  excludeSubagents:      z.boolean().default(true).volatile(),
  reviewers:             ReviewersConfig.volatile(),
  policy:                PolicyConfig.volatile(),
  stats:                 StatsConfig.volatile(),
  ui:                    UiConfig.volatile(),
})
```

（`WorkspaceRule` / `ReviewersConfig` / `PolicyConfig` / `StatsConfig` / `UiConfig` 为嵌套 schema；嵌套字段自身不再标 volatile。）

默认值：

```json
{
  "enabled": true,
  "workspaces": [ { "id": "legacy-project", "match": "project-id", "projectId": "the-problem-of-pain-v2", "label": "the-problem-of-pain-v2" } ],
  "thresholdTokens": 450000, "softThresholdTokens": 430000, "emergencyThresholdTokens": 480000,
  "injectOnThreshold": true, "autoFullAccess": true, "autoFailover": true, "maxFailovers": 2,
  "excludeSubagents": true,
  "reviewers": {
    "strategy": "first-available", "effort": "high",
    "candidates": [
      { "id": "kimi-a/k3.1-pro", "provider": "kimi-a", "model": "k3.1-pro", "label": "Kimi A · K3.1 Pro", "enabled": true },
      { "id": "kimi-b/k3.1-pro", "provider": "kimi-b", "model": "k3.1-pro", "label": "Kimi B · K3.1 Pro", "enabled": true },
      { "id": "kimi-c/k3.1-pro", "provider": "kimi-c", "model": "k3.1-pro", "label": "Kimi C · K3.1 Pro", "enabled": true }
    ]
  },
  "policy": { "policyPath": "docs/SESSION_RELAY_POLICY_2b9998bd.md", "bootstrapMarker": "[DSH-RELAY-BOOTSTRAP]", "approvalSuffix": ".approval.json" },
  "stats": { "retentionDays": 180, "maxSessions": 2000, "rescanMinutes": 5, "autoBackfill": true },
  "ui": { "refreshMs": 15000 }
}
```

### 5.3 语义校验（后端为准，前端镜像；在 editor/edit 回调或 file 写入前执行）

| 字段 | 规则 |
|---|---|
| 阈值 | 整数；10_000 ≤ soft < hard < emergency ≤ 1_048_576；warning（不阻断）：hard > 上下文窗口 × 0.9 |
| workspaces | 0–20 条；`match ∈ {path, project-id}`；path 必须绝对路径且唯一；project-id 必须匹配 `^[A-Za-z0-9._-]{1,64}$`；label ≤ 80 字符；缺 id 时 host 生成 |
| reviewers.candidates | 1–8；provider/model `^[A-Za-z0-9._:/@+-]{1,80}$`；id 唯一；至少 1 项 enabled |
| reviewers.strategy | `first-available` / `priority`（P1 增 `round-robin`） |
| reviewers.effort | 枚举 `off|low|medium|high|max`（大小写规整）；只用于注入文本/子代理建议 |
| maxFailovers | 0–5 整数 |
| stats.retentionDays | 7–3650；rescanMinutes 0–1440；maxSessions 100–10000 |
| ui.refreshMs | 5000–300000 |
| 其它 | 未知字段丢弃并给 warning；`enabled:false` 时 guard/failover 短路（工具仍可用） |

---

## 6. 工作区匹配（按 K3 P1-1 修订）

1. `header.parentSession` 存在或 `header.origin === 'subagent'` 且 `excludeSubagents` → 不参与接力。
2. 规则遍历：
   - `path`：`path.relative(rulePath, cwd)` 结果非 `..` 开头且非绝对路径 → 命中（正确处理 `/a/foo` vs `/a/foobar`）；路径先 `resolve` 规范化。
   - `project-id`：从 cwd 逐级向上**直到文件系统根**查找 `project.yaml`，用 `^\s*id:\s*<escaped>\s*$`（m）匹配；找到即命中并返回该根。缓存按 cwd（≤256 条，规则变更清空）。
3. 返回 `{matched, workspaceId, root, match, reason}`；不命中 `{matched:false, reason:'no-workspace-rule'}`。
4. `/state` 额外返回 `workspaceSeen`：sessions 索引中 distinct cwd（按 lastSeen 倒序，≤30），标注是否命中，供 GUI 下拉。

---

## 7. 阈值与注入行为

- 读当前内存配置（volatile ref `.get()` 或 file 热替换后的不可变对象），**每次 step 读取，不缓存旧值**。
- `agent/pre-step`（waterfall：先 `await next()` 再决定）：
  1. `enabled===false` / 非 root / 子代理 / 工作区不命中 → 原样返回；
  2. 记录会话活动（sessions 索引：firstSeen/lastSeen/activeMs/峰值压力/cwd）；
  3. `autoFullAccess && turn===1 && step===1`：解析本批 schedule bootstrap → 校验 handoff + approval → `permissionPresets.set(...,'danger-full-access')` 成功才记 `bootstrap_grant`（含 handoff/sha/reviewer/verdict/relayId，若 approval 可读）；
  4. `injectOnThreshold===false` / 已注入过（surface 内含 `source.kind==='session-relay'`）→ 原样返回；
  5. 压力 ≥ hard → 追加 user message，记 `relay_due`；压力 ≥ emergency 时用紧急版措辞。
- 注入文本必须含：实测压力、三条阈值、策略文件路径、生效复核方链（provider/model + effort）、`relay_reviewers pick` 提示、旧会话只读提醒。**不得**把「目录可见」写成「可用/已验证」，不得硬编码唯一复核方。
- **软线（soft）本版只用于 `relay_status.state` 展示，不产生事件/KPI**（K3 P0-4：不承诺「软线触发」统计）。
- 现有 bootstrap 校验、failover、`relay_status` / `relay_route` 参数保持兼容，仅新增返回字段。

---

## 8. 复核方选择（按 K3 P0-3 修订）

- 候选目录：`reviewers.candidates`（默认 kimi-a/b/c 的 `k3.1-pro`）。GUI 支持启停、上下移动、添加自定义 provider/model、探测。
- **探测语义**：`ctx.llm.listModels(provider)` 返回的模型中存在该 model → `catalogAvailable:true`，仅表示**模型目录已注册**；**不证明**额度、凭据、思考档、真实可调用。接口与 GUI 一律用 `catalogAvailable` + `probed:false` 表述，注入文本不得写「可用」。真实无付费探测列 Backlog。
- effort：默认 `high`；若 `listModels` 返回该模型的 `reasoning.efforts`，则校验 `effort` 在列表内；无法证明时不宣称已验证。
- 策略：
  - `first-available`（默认）：按候选顺序取第一个 `enabled && catalogAvailable`；全不可用 → `ok:false, reason:'no-reviewer-registered'`。
  - `priority`：按顺序取第一个 enabled，不探测，返回 `probed:false, catalogAvailable:null`。
  - `round-robin`：P1，持久化计数器。
- `relay_reviewers` 工具：`{action:'list'|'pick'}`；pick 成功记 `reviewer_pick`（sessionId、provider/model、strategy、reason），返回「用该 provider/model 创建复核子代理，effort=high」提示；无 agent 时 sessionId 记 null。
- 注入文本按候选顺序列出 `provider/model`，标注 enabled/禁用与策略。

---

## 9. 统计与台账（按 K3 P0-2/P0-5/P1-3 修订）

### 9.1 数据文件（`$DSH_HOME/session-relay/`，目录 0700、文件 0600）

| 文件 | 内容 | 写入 |
|---|---|---|
| `events.jsonl` | 追加事件；≥8MB 轮转 `events.1.jsonl`（保留 2 份） | 追加；加载时按 retentionDays 裁剪 |
| `sessions.json` | 活跃会话索引（≤ maxSessions，超出按 lastSeen 淘汰） | 防抖 5s 原子写 |
| `backfill.json` | 每个日志文件 `{mtimeMs,size,lastSeq}` 水位 + 已导入事件 key 集合（容量上限） | 回填结束原子写 |

### 9.2 事件模型

```json
{ "v":1, "id":"<uuid>", "at":1765330000000, "kind":"relay_due", "sessionId":"<session-id>",
  "cwd":"<workspace-root>", "workspaceId":"legacy-project",
  "pressureTokens":451234, "thresholdTokens":450000, "soft":430000, "emergency":480000,
  "model":"<model-id>", "provider":"<provider>", "meta":{} }
```

`kind`：`relay_due`（含 `origin:'live'|'backfill'`）、`bootstrap_grant`（**仅 live 校验+提权成功**）、`bootstrap_seen`（仅日志推断）、`failover`（含 origin）、`reviewer_pick`、`handoff_seen`（仅台账展示，不计数）。

**统一去重身份（跨 live/回填）**：`relay_due#<注入消息 message.id>` —— 注入消息由插件生成 id，live 记录该 id，回填从会话日志同一条 `user/message.id` 读出；无 id 的历史消息回退 `relay_due#<sessionId>#<seq>`。`failover` 同理用 failover 消息 id。写入前查全局 key 集合（容量上限 200k，LRU 淘汰最旧）；**强制回填不得与 live 事件双计**（K3 P0-6 回归测试）。

### 9.3 会话运行时长

- `firstSeen`（header.createdAt 或首个事件 time）、`lastSeen`；
- `activeMs` = 相邻活动时间差 ≤5min 的累加（回填写入同一算法）；
- `wallMs = lastSeen - firstSeen`；GUI 默认展示 `activeMs` 并 tooltip 说明。

### 9.4 聚合输出

`GET /stats?range=24h|7d|30d|all&limitSessions=200`：

```json
{ "range":"7d", "generatedAt":0,
  "totals": { "monitoredSessions":0, "activeSessions":0, "relayDue":0, "handoffs":0,
              "failovers":0, "reviewerPicks":0, "avgActiveMs":0, "totalActiveMs":0, "peakPressure":0 },
  "byDay": [ { "date":"2026-12-10", "relayDue":0, "handoffs":0, "failovers":0, "activeSessions":0 } ],
  "byWorkspace": [ { "workspaceId":"legacy-project", "label":"…", "sessions":0, "relayDue":0, "handoffs":0 } ],
  "byReviewer": [ { "provider":"kimi-a", "model":"k3.1-pro", "picks":0, "handoffs":0 } ],
  "sessions": [ { "id":"<session-id>", "cwd":"<workspace-root>", "workspaceId":"…", "firstSeen":0, "lastSeen":0,
                  "activeMs":0, "wallMs":0, "pressurePeak":0, "relayDue":0, "failovers":0, "bootstrap":false } ] }
```

- `handoffs` **只来自台账扫描结果**（按 approval `approvedAt` 或 mtime 落 range）；`bootstrap_*` 事件只作展示/交叉校验，不参与计数 → 避免双计。
- `byReviewer.handoffs` 来自 approval.reviewer；`picks` 来自 `reviewer_pick`。
- 上限：byDay ≤90；sessions ≤200；byWorkspace ≤20；byReviewer ≤16；聚合缓存 5s（事件追加失效）。

### 9.5 回填（K3 P0-2：多帧 zstd 必须正确）

- 路径：`$DSH_HOME/sessions/<encoded-cwd>/session-<id>/session.v*.jsonl[.zstd]`。
- **多帧解压**：DSH 每次 flush 追加独立 zstd frame；单次 `zstdDecompressSync` 只能解首帧。实现 `decompressZstdFrames(buffer)`：扫描每帧 magic/头，逐帧 `zstdDecompressSync` 后拼接；容忍伪 magic、损坏/截断尾帧（保留已解出部分并记 warning）。算法独立实现并加注释说明原因；测试用两次 `zstdCompressSync` 追加构造多帧 fixture，并含截断尾帧用例。**不可**以「整文件失败降级 warning」代替。
- 解析：header/首个事件取 cwd 与 createdAt（实际形状：`type:"session"`、`version:4`、`createdAt`、`cwd`；事件时间字段为 `time`——以真实日志与参考测试桩为准，实施时先抽样只读验证）；`user/message` 且 `source.kind === 'session-relay'` → `relay_due`（`origin:'backfill'`，key=`relay_due#<message.id>`，缺失时回退 `sessionId#seq`）；`source.kind === 'schedule'` 且 prompt 含 bootstrap marker → **`bootstrap_seen`**（不推断提权）；事件 `time` 序列用于 activeMs。真实日志形状已抽样确认：首行 `{type:'session',version:4,id,createdAt,cwd,...}`，其后事件含 `seq`/`time`/`data`，`user/message` 含 `data.id`。
- 增量水位：`backfill.json` 按 `{mtimeMs,size}` 跳过未变文件；`lastSeq` 只处理尾部新事件；已导入 key 集合去重（容量上限 200k，超出淘汰最旧）。retention 裁剪事件**不影响**去重（去重靠水位，不靠事件表）。
- 分片非阻塞：每次最多 300 文件或 8 秒；状态在 `/state.backfill`；`POST /backfill` 可强制全量（忽略水位，仍按 key 去重）。
- 启动延迟 30s 首次自动回填（`autoBackfill`），之后每 `rescanMinutes` 分钟增量。
- 安全：只读 `$DSH_HOME/sessions` 与生效工作区；单文件 ≤64MB；不跟随工作区外符号链接。

### 9.6 台账（P0 扫描/聚合 + P1 UI）

- **P0 必须交付** `src/handoffs.js` 扫描 + `/handoffs` 聚合 + 测试（KPI「累计交接」唯一数据源）；台账 UI 页/图表/导出为 P1。
- 扫描根：`match:'path'` 工作区 + project-id 规则近期命中 cwd 根（≤5）。
- 候选：`<root>/docs/relay/HANDOFF_*.md`、`<root>/docs/evidence/*/HANDOFF_*.md`（深度 ≤4，目录 ≤500，文件 ≤500）；读前 64KB 解析 `RELAY_STATUS`、`旧会话`（尽力）；同目录 `<file>.approval.json` 解析 reviewer/verdict/handoff_sha256/relay_id/approved_at；sha 实测（≤512KB）；按 sha 去重；按 `approvedAt ?? mtime` 倒序，≤200 条。

---

## 10. Host HTTP API（按 K3 P1-2 修订）

前缀 `/api/dsh-session-relay`；JSON、`no-store`。错误：

```json
{ "error": { "code": "invalid_config", "message": "...", "details": {} } }
```

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | `{ok:true, version, active:true, uptimeMs}`（无敏感信息） |
| GET | `/version` | `{name, version, repositoryUrl}`（无敏感信息） |
| GET | `/state` | 配置 + persistence 模式 + KPI 摘要 + 最近 20 会话 + 最近 30 事件 + 复核方目录 + workspaceSeen + backfill 状态 |
| GET | `/stats` | §9.4 |
| GET | `/ledger?limit=&kind=&sessionId=` | 事件倒序（≤500） |
| GET | `/config` | 配置 + warnings + 校验信息（不回显数据目录绝对路径） |
| POST | `/config` | 全量配置；校验 → 持久化 → 热生效 → `{ok, config, warnings, persistence}` |
| POST | `/config/reset` | `{confirm:true}` 恢复默认（保留 version） |
| POST | `/probe` | 候选 `catalogAvailable` + providers（缓存 60s） |
| POST | `/backfill` | 启动回填，返回 started/summary |
| POST | `/stats/reset` | `{confirm:true}` 清空 events/sessions（配置不动） |
| GET | `/handoffs` | 台账列表（P0 数据源） |

安全（本机 loopback 部署）：

- 门卫：`sec-fetch-site: cross-site` → 403；`Origin` 存在时与 `ctx.webServer.getOrigin()`（不可用时按协议+Host 推导 loopback）**完整比对 origin**，不匹配 403；
  写请求（POST）需要同源 `Origin`，**或**经本服务自己的回环 authority 到达（`Host` 解析为 WHATWG `http(s)` authority、hostname 为 loopback、且与 `getOrigin()` 完全同源）——
  Desktop 外壳把 `dsh-app://app` 的请求转发到本机服务时会删掉 `Origin` 与 `Sec-Fetch-Site`（与 DSH 自带 `/api` 门卫对「缺失 Origin」的处理一致）；
  两者都不满足则 403 `origin_required`；无 Origin 的 GET 仍放行（CLI/测试）。
- POST：`content-type: application/json` 否则 415；body ≤64KB 否则 413；JSON 解析失败 400。
- 错误统一 sanitized：返回 code + 人话 message；fs/llm 原始错误只写本地日志；不回显 `$DSH_HOME`、数据目录、宿主绝对路径。
- 写只发生在 `$DSH_HOME/session-relay/` 内；路径 `resolve` + 前缀校验。
- README 说明：若 webserver 绑定非 loopback，本插件默认拒绝写操作（需要显式配置扩展，当前版本不支持）。

---

## 11. Agent 工具

| 工具 | 参数 | 行为 |
|---|---|---|
| `relay_status` | `{}` | 兼容旧字段；新增 `persistence`、`configSource`、`workspace`、`thresholds`、`reviewers`、`statsSummary`、`backfill` |
| `relay_route` | `{provider, model, reasoningEffort?}` | 白名单 A/B/C 不变 |
| `relay_stats` | `{action:'summary'\|'sessions'\|'ledger', limit?}` | 聚合/会话/事件 |
| `relay_reviewers` | `{action:'list'\|'pick'}` | §8 语义（catalogAvailable/probed） |

工具描述英文，说明用途、返回含义与「仅目录可见，非额度验证」限制。

---

## 12. 客户端 UI 规格（按 K3 P1-4 修订）

### 12.1 注册

- `dsh.client`：`{ platform:'web', immediately:true, inject:['@deepseek-ai/dsh-client-ui-renderer','@deepseek-ai/dsh-client-locale'] }`（与已验证的 token-metrics 对齐）。
- `sidebar.panellist`：id/key `session-relay`，order 30，label 走 locale，图标 18px 当前色。
- `main`：key `session-relay`，组件 `RelayPanel`。
- `ctx.locale.register(NS, {zh, en})`，NS=`plugin.sessionRelay`；所有可见文案 `t()`。
- 不 import 任何 `@deepseek-ai/dsh-client-*`；只 `require('react')`。

### 12.2 页面

- 顶栏：标题、版本 chip、启用开关（写配置）、刷新按钮、自动刷新间隔（5/15/30/60s/关，取 `ui.refreshMs`）。
- 页签：**概览 / 统计 / 设置**（P1 加台账）；选中仅内存。
- 概览：4 KPI（监控会话、接力触发（硬线）、累计交接、平均活跃时长）；最近会话表（短 id、工作区、首见、活跃时长、峰值压力/硬线进度条、触发次数、bootstrap 标记）；最近事件列表；空/加载/错误三态。
- 统计：范围 chips（24h/7d/30d/全部）；一张 SVG 柱状（按日 relay_due / handoffs）；三张表（工作区/复核方/会话明细）；导出 JSON/CSV（P1）。
- 设置：启用开关；三阈值输入+滑杆+预设+比例提示+行内错误；工作区列表增删改与匹配方式；复核方复选/排序/自定义/策略/effort/探测（标注「目录可见，仅表示已注册」）；高级项（autoFullAccess/autoFailover/maxFailovers/excludeSubagents/保留天数/rescan）；底部粘性保存条（保存/恢复默认/未保存标记/结果 toast）。
- 台账（P1）：表格 + RELAY_STATUS + 审批人 + verdict + sha + 路径复制。

### 12.3 约束

- 只用主题 token（取 token-metrics 已验证的 `--dsw-alias-*` 集合），不写死颜色；亮暗自适应。
- 自写控件：button/input/switch/select/tab/table/dialog；`role`/`aria`/键盘（Enter/Space/Esc）。
- 样式经 `ctx.effect` 插入 `document.head` 并 cleanup；不写 DOM 外区域。
- fetch 统一 JSON 头；错误显示 `error.code/message`；写按钮 pending；保存失败保留草稿。
- 无图表库；数字 `toLocaleString`；时长格式化；日期本地化。
- 后端不可达显示错误条 + 重试；`ctx.get('layout')` 可选。

---

## 13. 目录结构

```
dsh-session-relay/
├── package.json               # name/version/exports/files/dsh.bundle+dsh.client/peerDependencies
├── cordis.patch.yml           # insert id session-relay（不写 config，默认值在 Config）
├── index.js                   # Host 入口：Config、guard、failover、tools、webServer
├── client.js                  # Client 入口：slots、React 面板、i18n、styles
├── locale/{zh,en}.json        # meta.title/description/detail
├── icon.svg
├── docs/{PLAN.md,DETAIL.md}
├── src/config.js              # 默认值/语义校验/合并/模式探测/文件回退
├── src/workspaces.js          # 匹配 + 缓存
├── src/stats.js               # ledger、sessions、聚合、裁剪
├── src/zstd-frames.js         # 多帧解压（独立实现）
├── src/backfill.js            # 会话日志扫描解析
├── src/handoffs.js            # P0 台账扫描/聚合
├── src/reviewers.js           # 候选/目录探测/策略
├── src/http.js                # 路由表/门卫/JSON 工具
├── test/*.test.mjs            # P0 ≥12 个测试
├── test/fixtures/             # 会话日志（含多帧 zstd）、handoff
├── scripts/check.mjs          # node --check + 测试 + 打包静态校验
├── scripts/sample-backfill.mjs# 只读抽样真实会话日志，打印解析统计（不写数据目录）
├── README.md / README.en.md
├── CHANGELOG.md / LICENSE / .gitignore
└── .github/workflows/ci.yml
```

Host 只 import Node 内置与 `./src/*.js`（`@deepseek-ai/schemastery` 为可选 peer，动态导入失败不阻塞）。

---

## 14. 兼容、迁移、发布与回滚（K3 P1-5）

- 包名 `dsh-session-relay`、行 id `session-relay` → 覆盖旧 bundle 行；旧 profile `link:` 指向旧项目目录。
- 迁移：新默认值与旧生产配置一致（450/430/480、注入开、提权开、failover 开/2、项目标记规则），行为不变；旧 cordis 自定义值需在 GUI 重设（README 说明）。
- 安装流程（lead 收口执行，全部记录）：
  1. 记录旧包路径/版本、profile 当前 bundle 列表、旧插件行配置（只读）；
  2. 备份 `$DSH_HOME/profiles/<profile>/package.json` 与 `cordis.patch.yml` 到 `<backup-dir>`（不改写，只备份）；
  3. `plugin_manager remove_bundle`（旧同名 bundle）→ `plugin_manager install_bundle <abs path>`；观察 `application` 值；
  4. 成功则 `curl /health`；若 `restart-required`，记录并在交付报告标注「待重启验证」；
  5. 核对 profile 中只有一份 `dsh-session-relay` bundle/row，无双实例；
  6. 失败回滚：恢复备份文件 + 重新 `install_bundle` 旧路径 +（如需要）重启。
- 仓库：`gh repo create dsh-session-relay --private --source=. --push`（用户 2026-12-10 指示：先私密，稳定后再公开）；稳定后 `gh repo edit --visibility public` 并加 topics：`dsh-plugin`、`deepseek-harness`、`session-relay`、`context-window`、`plugin`。
- 打包：`npm pack --dry-run --json` 核对 `files` 清单（本地目录安装不受 files 过滤，发布包必须核对）。
- 公开前扫描：本机绝对路径前缀、`$HOME` 实际值、密钥样式、真实 session id、内网地址 → 全部替换为占位符（具体匹配规则只放在 CI 扫描脚本与本地命令中，不写进公开文档正文）。

---

## 15. 安全、隐私与数据

- 只处理本机会话元数据（cwd、时间、token 数、模型名），不记录对话正文与密钥；事件字段禁用 `apiKey/token/secret/password` 样式。
- 复核方只记 provider/model 名。
- HTTP 仅本机 loopback + 同源；写请求需同源 `Origin` 或经本服务自己的回环 authority 到达（Desktop 外壳转发会删 `Origin`）；错误脱敏。
- 数据目录 0700/文件 0600；写只在 `$DSH_HOME/session-relay/`。
- 不修改 workspace 内文件；handoff 只读扫描；不跟随工作区外符号链接。
- 公开仓库零本机路径/密钥/真实会话标识（CI 增加敏感样式扫描脚本）。

---

## 16. 测试矩阵（按 K3 P0-2/P0-5/P1-4 修订）

| 测试 | 覆盖 |
|---|---|
| `config.test.mjs` | 默认值、字段校验逐条、跨字段、未知字段、合并、file 模式原子写/reset、**file 模式「写盘→新实例重新加载」读回**、非法写入后文件内容不变、native 模式 fake configEditor 调用与拒绝路径 |
| `workspaces.test.mjs` | path.relative 边界、`/a/foobar` 不命中、任意深度 project-id、子代理排除、缓存失效 |
| `guard.test.mjs` | 阈值上下、注入一次、enabled=false、非工作区、紧急文案、surface 去重、**穿过软线不产生事件/计数**（fake ctx） |
| `bootstrap.test.mjs` | sha 正常/篡改、缺 approval、手动 marker、turn/step 条件、grant 事件、**提权失败不写 bootstrap_grant** |
| `failover.test.mjs` | A→B、B→C、最多 2 次、非路由错误、未注册 provider、子代理 |
| `stats.test.mjs` | 追加/轮转/裁剪、totals/byDay/byWorkspace/byReviewer、range、activeMs、sessions 淘汰、**live 注入→强制回填仍只计一次**（统一 message.id key）、retention 裁剪后去重仍正确 |
| `zstd-frames.test.mjs` | 单帧/双帧/三帧/截断尾帧/伪 magic |
| `backfill.test.mjs` | 多帧 fixture 解析、水位去重、重复回填、cwd 归属、`bootstrap_seen` 命名、真实日志抽样（存在则跑，不存在则 skip 并打印原因） |
| `reviewers.test.mjs` | 策略、目录探测缓存、全不可用、effort 枚举与目录校验、catalogAvailable/probed 语义、**不出现「已验证可用」字样** |
| `api.test.mjs` | 每路由 200/400/403/405/413/415、GET 无 Origin 放行、写请求无 Origin 仅回环 Host 放行（外部/畸形 Host 仍拒绝）、桌面形态 5 写路由 + 真实 socket、错误脱敏 |
| `host-wiring.test.mjs` | `ctx.inject(['webServer'])` 注册 prefix/路由；effect cleanup 后路由注销；configEditor 接线（fake entry/editor）；Config 存在时 volatile 路径与不存在时 file 路径都能装配 |
| `handoffs.test.mjs`（**P0**） | 目录扫描、approval 解析（缺 approval 时 reviewer/verdict=null）、sha、去重、范围、fixture 工作区边界 |
| `native-schema.test.mjs` | 能加载真实 `@deepseek-ai/schemastery` 时：Config 默认值可解析、每个可编辑字段带 volatile 元数据、min/max 拒绝非法值、跨字段校验；加载不到时 **skip 并打印原因**（CI 仍跑 stub 方案） |
| `client.test.mjs` | window/React 桩驱动 apply：注册 main+sidebar.panellist；逐页签（概览/统计/设置，P1 台账）构造元素树；保存失败保留草稿；导出转义（P1）；locale zh/en 键一致；CSS 仅 token；`ctx.effect` 定时器/style cleanup |
| `packaging.test.mjs` | package.json/exports/files/patch、locale meta、icon、无绝对路径/密钥、node --check、`npm pack --dry-run` 清单 |

验收命令：

```bash
cd "$HOME/work/dsh-session-relay"
npm run check
```

安装后（有 GUI 地址时）：

```bash
curl -s "$DSH_GUI_URL/api/dsh-session-relay/health"
curl -s "$DSH_GUI_URL/api/dsh-session-relay/state"
# native 持久化（仅插件在线时）：改阈值 -> 读回 -> 恢复
curl -s -X POST -H 'content-type: application/json' -H "Origin: $DSH_GUI_URL" \
  -d '{"...":"完整配置"}' "$DSH_GUI_URL/api/dsh-session-relay/config"
```

真实数据只读抽样（回填正确性）：

```bash
npm run check
node scripts/sample-backfill.mjs --limit 20   # 只读，打印解析统计，不写入数据目录
```

---

## 17. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| schemastery peer 解析不确定 | 无法用原生 Config | 动态导入 + try/catch；失败自动降级 file 模式并明确报告；测试覆盖两模式 |
| 多帧 zstd 解析错误 | 回填统计失真 | 独立解码器 + 多帧/截断 fixture + 真实日志抽样只读验证 |
| 安装同名包需重启 | GUI 不能即时目检 | 先 remove 再 install 尝试 HMR；失败则报告待重启；逻辑验证靠测试 |
| Client slot 契约差异 | 页面不渲染 | 复用 token-metrics 已验证写法；client 测试断言注册；视觉项不虚报 |
| 回填耗时/内存 | 启动卡顿 | 分片 300 文件/8s、水位增量、64MB 上限、去重集合上限 |
| 聚合慢 | 页面卡 | 裁剪 180 天、sessions 2000、5s 缓存、行数上限 |
| 配置热更并发 | 读到半更新 | 整体不可变对象 swap；editor 串行化 |
| 阈值设太低 | 频繁接力 | 下限 10k + 前端警告 + README |
| 公开仓库隐私 | 合规 | 占位符 + CI 敏感扫描 + 打包前人工核对 |

---

## 18. 交付物与完成定义（DoD）

1. `$HOME/work/dsh-session-relay` 完整 git 仓库，`npm run check` 全绿；
2. P0 代码/测试/README（中英）/LICENSE/CHANGELOG/icon/DETAIL/CI 齐全；
3. P1 按序尽力，未完成项写入 README Backlog；
4. GitHub 仓库（先 private）创建并推送成功；
5. `plugin_manager` 安装完成并记录 `application` 状态；能在线验证的项留证，不能的明确标注；
6. 交付报告：完成项、验证证据、未验证项与原因、旧插件迁移/回滚说明、后续 Backlog。

---

## 19. K3 r1 意见采纳记录

| K3 项 | 采纳 | 本版改动 |
|---|---|---|
| P0-1 配置持久化 | 采纳 | §5 改为原生 Config/.volatile/configEditor 首选，file 仅回退，明确模式报告 |
| P0-2 多帧 zstd | 采纳 | §9.5 多帧解码器 + fixture + 真实日志验证；新增 `zstd-frames.test.mjs` |
| P0-3 复核方语义 | 采纳 | §8 改为 catalogAvailable/probed，effort 枚举与目录校验，禁止宣称已验证 |
| P0-4 软线 KPI | 采纳 | §7/§9 取消 soft_due 事件与「软线触发」KPI，soft 仅状态展示 |
| P0-5 bootstrap 回填 | 采纳 | 回填记 `bootstrap_seen`；`bootstrap_grant` 仅 live 提权成功；handoff 计数只来自台账扫描；安装后验证状态规则 §3.3 |
| P1-1 工作区匹配 | 采纳 | §6 搜索到根 + path.relative |
| P1-2 安全 | 采纳 | §10 完整 origin 比对、POST 强制 Origin、错误脱敏、非 loopback 拒绝写 |
| P1-3 去重 | 采纳 | §9.2/§9.5 回填 key=sessionId#seq#kind + 水位去重，handoff 只由扫描计数 |
| P1-4 client 测试 | 采纳 | §16 增加页签/保存失败/CSV/cleanup |
| P1-5 回滚 | 采纳 | §14 备份/回滚/单实例核对/npm pack |
| P1-6 范围 | 采纳 | §2 P0/P1 分层，P1 不阻断 |
| r2 P0-5 handoff 统计未闭环 | 采纳 | 最小 handoff 扫描/聚合/测试移入 P0（§2.1 G5、§9.6、AC7b）；仅 UI 页留 P1 |
| r2 P0-6 live/回填双计 | 采纳 | §9.2/§9.5 统一 key=`relay_due#<message.id>`（回填读 `user/message.id`），增加 live→强制回填回归 |
| r2 P0-7 验收不可执行 | 采纳 | AC4 改为合法三元组；§3.3/§16 增加 native 持久化、file 重载读回、非法写入不变、提权失败无 grant、soft 无事件、真实 schema 测试 |
| r2 P1-7 仓库清洁 | 采纳 | §14 改用 `<backup-dir>` 占位符，敏感匹配规则移入 CI 脚本 |

## 20. 评审记录

| 轮次 | 评审方 | verdict | P0 | P1 | 结论/修复 |
|---|---|---|---|---|---|
| r1 | K3.1 Pro | NEEDS_FIX | 5 | 6 | 见 §19，已全部修订 |
| r2 | K3.1 Pro | NEEDS_FIX | 3 | 1 | handoff 统计进 P0、统一去重、验收可执行性、仓库清洁；已修订 |
| r3 | K3.1 Pro | **READY** | 0 | 0 | 方案通过，可进入 GLM-5.4 施工 |
| r4 | K3.1 Pro（kimi-c） | **READY** | 0 | 0 | 成果复核：修复 2 个统计 P0 + 3 个 P1 后通过；`npm run check` 228/228；见 §21 |

## 21. 用户变更（2026-12-10）

- 仓库托管方式由 public 改为 **private**，待稳定后再公开；影响 §14、§18、AC13。实现与测试范围不变。

## 21. 交付验证记录（2026-12-10）

- 本机安装：`plugin_manager remove_bundle dsh-session-relay`（v0.1.0）→ `install_bundle link:/…/work/dsh-session-relay`，返回 `application: applied`，版本 **0.2.0**，profile 仅一条 `dsh-session-relay` bundle / `session-relay` row。
- 在线验证：`relay_status` 返回 `persistence: "native"`、`configSource: "profile patch (config editor)"`、workspace 命中判定、动态阈值、复核方目录、stats 摘要；`relay_stats` 已从真实会话日志回填（188 会话 / 29 handoffs / byDay·byWorkspace·byReviewer）；`relay_reviewers` 返回 kimi-a/b/c 的 `k3.1-pro` 候选（`probed:false`，仅目录可见）；数据目录 `$DSH_HOME/session-relay/` 已生成 events/sessions/backfill 数据文件（目录 0700、文件 0600）。
- 未验证：侧边栏图标/四页签/亮暗主题等**视觉项**需用户在浏览器目检；`configEditor` 的 GUI 保存→读回需在页面点一次保存确认（host 侧 native 路径已由在线 `persistence` 与单测覆盖）。
- 仓库：先创建 **private** 仓库（用户指示：稳定后再公开）。
