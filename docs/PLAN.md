# dsh-session-relay v0.2.0 — 实施方案（Lead 草案 r1）

> 状态：待 K3.1 Pro 审核
> 作者：lead（DeepSeek-V4.1-Flash）
> 日期：2026-12-10
> 目标仓库：`/path/to/dsh-session-relay` → `https://github.com/joypatmos/dsh-session-relay`（public）
> 运行环境：DeepSeek Harness 0.2.2-rc.5（Desktop 打包版，Web GUI 由本机 `dsh-host-webserver` 提供，当前地址 `http://127.0.0.1:54216`）

---

## 0. 一句话

把现有的「项目内 450k 上下文接力 guard」升级为**可配置、带图形界面、有统计台账的独立公开插件**：用户可以在侧边栏「会话接力」页面里选择生效工作区、调节交接阈值、勾选 handoff 复核方（如 kimi A / kimi B 的 K3.1 Pro，可任选其一），并查看按时间 / 会话 / 工作区 / 复核方拆分的交接统计与 handoff 台账；原有 guard、bootstrap 提权、A→B→C failover 行为全部保留并回归测试。

---

## 1. 背景与现状

现有插件位于 `/path/to/legacy-project/tools/dsh-session-relay/`（v0.1.0），已通过 profile `link:` 安装并生效（本会话的 `relay_status` / `relay_route` 工具即来自它）。它提供：

1. `agent/pre-step` 守卫：项目 cwd 命中 `project.yaml` 的 `project.id: the-problem-of-pain-v2` 且上下文压力 ≥ 450k 时，向进入 step 的消息批注入一条 `[SESSION-RELAY]` 指令；
2. bootstrap 会话校验（handoff sha256 + `.approval.json`）后自动授予 `danger-full-access`；
3. `agent/request-error` 上 A→B→C 路由 failover（最多 2 次）；
4. `relay_status` / `relay_route` 两个工具。

痛点：阈值、生效范围、复核方全部硬编码在代码/项目规则里；没有任何 GUI；没有统计（何时触发、哪些会话、运行多久、交接几次、谁复核的）。用户要求把它产品化并放到独立公开仓库维护。

参考实现（只读，已验证可运行）：

- 旧插件代码：`/path/to/legacy-project/tools/dsh-session-relay/{index.js,test.mjs,cordis.patch.yml,package.json}`
- 同机第三方插件范例（同版本 DSH、已验证 GUI + 同源 HTTP + 统计）：`/path/to/dsh-token-metrics/`（Host `index.js` 的 `ctx.inject(['webServer'], ...)` / `server.register({kind:'prefix'})` / `isTrustedRequest()`；Client `client.js` 的 `sidebar.panellist` + `main` slot / `ctx.locale.register` / 主题 token；测试 `test/client-test.mjs` 的 window+React 桩、`test/host-test.mjs` 的 fake ctx）
- DSH 0.2.2-rc.5 安装包文档：`/path/to/DSH.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/*/README.md`（`dsh-client-ui-layout`、`dsh-client-ui-settings`、`dsh-llm`、`dsh-session`、`dsh-host-webserver`、`dsh-token-meter`、`dsh-agent`）

---

## 2. 目标与非目标

### 2.1 目标（v0.2.0 必须交付）

- **G1 图形界面**：侧边栏出现「会话接力」入口，点击打开独立主面板（`main` slot，key `session-relay`），含 4 个页签：概览 / 统计 / 设置 / 台账。中英双语，亮暗主题自适应，纯手写 React（无构建步骤、无第三方图表库）。
- **G2 工作区选择**：可增删多条生效规则，支持两种匹配：①绝对路径前缀；②项目标记（向上查找 `project.yaml` 的 `project.id`，保留旧行为且配置里不出现绝对路径）。默认只含一条项目标记规则 `the-problem-of-pain-v2`，保证旧项目开箱即用。
- **G3 阈值可调**：硬线 / 软线 / 紧急线三条阈值可在 GUI 调整（默认 450k / 430k / 480k），带前端 + 后端双重校验；保存后**立即生效，无需重启插件**。
- **G4 复核方多选**：handoff 复核方候选可多选/启用/禁用（默认 kimi-a、kimi-b、kimi-c 的 `k3.1-pro`），策略可选「任意可用（自动探测）/ 固定优先级 / 轮询」；提供 `relay_reviewers` 工具让 lead 在交接时探测并选定实际复核方；注入的 `[SESSION-RELAY]` 指令文本必须列出当前生效的复核方链。
- **G5 统计**：按时间（日）、会话（运行时长、触发次数、峰值压力）、工作区、复核方拆分的统计；KPI 汇总；支持历史回填（扫描 `$DSH_HOME/sessions` 的会话日志）；支持导出 JSON / CSV。
- **G6 台账**：扫描生效工作区内 `HANDOFF_*.md` + `.approval.json`，显示 handoff 路径、sha256、审批人、verdict、时间、RELAY_STATUS；与实时事件流合并展示。
- **G7 保留旧行为**：注入去重、bootstrap 仅凭真实 approval sha 提权（手动粘贴 marker 不提权）、failover 最多 2 次且非路由错误不切换、子代理会话不参与接力。
- **G8 工程化**：`node --check` + 全量测试通过；MIT LICENSE；中英 README；`docs/DETAIL.md`（插件详情页）；原创 `icon.svg`；GitHub Actions CI；推送到 public 仓库 `joypatmos/dsh-session-relay`。
- **G9 安装验证**：用 `plugin_manager install_bundle` 安装到本机 `desktop` profile；能验证的项全部验证并留证，无法验证的（需重启/需人眼看页面）如实报告。

### 2.2 非目标（本版不做，写入 README/Backlog）

- 不替代 `tools/session_relay.py`（draft/validate/approve/bootstrap 仍由项目脚本完成）；不改造 the-problem-of-pain-v2 的规则文档。
- 不自动发起复核子代理：插件只提供候选、探测和注入指令，实际复核仍由 lead 用 `subagent` 工具完成。
- 不做文件系统浏览器（工作区通过「已见工作区下拉 + 手动输入路径」选择）。
- 不做多用户/远程鉴权（仅本机同源；沿用 token-metrics 的同源门卫）。
- 不改 DSH profile 的 `package.json` / `cordis.patch.yml`（安装走 `plugin_manager`）。
- 不写浏览器截图/mock 预览；UI 视觉验证按 `dsh-doc` 的 verification 限制如实报告。

---

## 3. 用户故事与验收场景

| ID | 场景 | 期望 |
|---|---|---|
| AC1 | 安装后打开 GUI | 侧边栏出现「会话接力」图标；点击进入主面板；4 个页签可切换；无控制台 slot 崩溃 |
| AC2 | 默认配置 | 首次运行自动生成 `$DSH_HOME/session-relay/config.json`：1 条项目标记规则 + 450k/430k/480k + kimi-a/b/c 三个复核方候选（全启用，策略 first-available） |
| AC3 | 工作区 | 在设置页新增路径工作区 `/tmp/foo` 并保存；`cwd=/tmp/foo/sub` 的会话被判定 in-scope，`/tmp/foobar` 不被误判；删除规则后立即不再生效 |
| AC4 | 阈值 | 把硬线改为 200000 保存；fake ctx 压力 210000 时注入一次、压力 190000 不注入；非法值（soft≥hard、hard>emergency、非整数）被 400 拒绝且不入库 |
| AC5 | 复核方 | 只启用 kimi-b 时，注入文本只列 kimi-b；`relay_reviewers {action:"pick"}` 返回可用项及理由；全部不可用时返回 `ok:false` 并列出原因；轮询策略按次数轮转 |
| AC6 | 统计 | `GET /stats?range=7d` 返回 totals / byDay / byWorkspace / byReviewer / sessions；手工构造 3 条 relay_due 后数字正确；`range` 过滤正确；会话运行时长=活跃时长（事件间隔 ≤5min 的累加） |
| AC7 | 回填 | `POST /backfill` 扫描本机真实 `$DSH_HOME/sessions` 后，在 the-problem-of-pain-v2 的会话上能统计出历史 `relay_due` 与 handoff（本机历史日志中确有）。重复回填不重复计数（去重） |
| AC8 | 台账 | `GET /handoffs` 扫描生效路径工作区，返回 `HANDOFF_*.md` + approval 的 reviewer/verdict/sha；文件不存在时返回空数组不报错 |
| AC9 | 安全 | 跨站 Origin 的请求 403；POST 非 JSON 400；超大 body 413；错误不泄露绝对路径细节（除用户自己配置的路径） |
| AC10 | 回归 | bootstrap sha 匹配 → 提权；sha 不匹配/缺 approval/手动 marker → 不提权；failover A→B→C 最多 2 次；非路由错误不切换；子代理会话不注入不 failover |
| AC11 | 工具 | `relay_status` 返回动态阈值、workspace 命中详情、reviewers、stats 摘要；`relay_route` 白名单行为不变 |
| AC12 | 工程 | `npm test` 全绿（≥ 9 个测试文件）；`node --check index.js client.js` 通过；manifest/locale/icon/files 校验通过；无绝对路径硬编码 |
| AC13 | 发布 | `joypatmos/dsh-session-relay` 公开仓库创建成功，`main` 分支推送成功，网页可访问；README 安装说明可用 |

---

## 4. 架构总览

```
┌──────────────────────────── Browser (client.js, ModuleLoader 手写 bundle) ────────────────────────────┐
│ sidebar.panellist  → 「会话接力」图标（order 30）                                                     │
│ main (key=session-relay) → React 面板：概览 / 统计 / 设置 / 台账                                        │
│        │ fetch 同源 /api/dsh-session-relay/*（GET 读、POST 写，JSON）                                  │
└────────┼───────────────────────────────────────────────────────────────────────────────────────────────┘
         ▼
┌──────────────────────────── Host (index.js, Loader plugin) ───────────────────────────────────────────┐
│ 配置仓 config.js   → $DSH_HOME/session-relay/config.json（原子写、校验、热生效）                       │
│ 统计仓 stats.js    → events.jsonl（追加 + 轮转）+ sessions.json（活跃会话索引，防抖落盘）              │
│ 回填   backfill.js → 扫描 $DSH_HOME/sessions/**/session.v*.jsonl[.zstd]，解析 relay/handoff 事件       │
│ 台账   handoffs.js → 扫描生效工作区 HANDOFF_*.md + *.approval.json                                    │
│ 复核方 reviewers.js→ 候选目录、ctx.llm.listModels 可用性探测（缓存 60s）、策略选择                     │
│ HTTP   http.js     → 同源门卫 + 路由表 + JSON 错误码                                                   │
│ 守卫   index.js    → agent/pre-step 注入/去重/提权；agent/request-error failover                      │
│ 工具   index.js    → relay_status / relay_route / relay_stats / relay_reviewers                       │
└───────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

数据流：

1. **实时**：guard 在 `agent/pre-step` 观察到会话活动 / 压力 ≥ 硬线 / 注入 / bootstrap 提权 / failover → 写 ledger 事件 + 更新 sessions 索引；
2. **按需**：GUI 打开 → `GET /state` 拿配置 + KPI + 最近会话 + 最近事件 + 复核方目录；切统计页 → `GET /stats`；
3. **历史**：启动后延迟 30s 与每 `stats.rescanMinutes` 分钟增量回填会话日志；GUI 也可手动触发 `POST /backfill`；
4. **写配置**：GUI 保存 → `POST /config`（全量文档）→ 校验 → 原子写 → 立即替换内存配置（不重启插件）→ 返回规范化后的配置与 warnings。

---

## 5. 配置模型

### 5.1 存储与优先级

- 路径：`$DSH_HOME/session-relay/config.json`（`DSH_HOME` 缺省回退 `~/.dsh`），文件权限 `0600`，原子写（同目录临时文件 + `rename`）。
- 首次启动（文件不存在）：用内置默认值 + `apply(ctx, config)` 收到的 cordis 行配置中**旧字段**做一次性迁移（`thresholdTokens/softThresholdTokens/autoFullAccess/injectOnThreshold/autoFailover/maxFailovers`），写盘并标记 `migratedFrom: "cordis-config"`。
- 优先级：`config.json` > cordis 行配置（仅迁移用途）> 内置默认。README 说明「cordis.patch.yml 里的旧字段只影响首次生成」。
- 配置文档带 `version: 1`；未来 `version` 升级走 `migrateConfig()`，未知字段丢弃并记录 warning。

### 5.2 完整默认值

```json
{
  "version": 1,
  "enabled": true,
  "workspaces": [
    { "id": "legacy-project", "match": "project-id", "projectId": "the-problem-of-pain-v2",
      "label": "the-problem-of-pain-v2（project.yaml）" }
  ],
  "thresholdTokens": 450000,
  "softThresholdTokens": 430000,
  "emergencyThresholdTokens": 480000,
  "injectOnThreshold": true,
  "autoFullAccess": true,
  "autoFailover": true,
  "maxFailovers": 2,
  "excludeSubagents": true,
  "reviewers": {
    "strategy": "first-available",
    "effort": "high",
    "candidates": [
      { "id": "kimi-a/k3.1-pro", "provider": "kimi-a", "model": "k3.1-pro", "label": "Kimi A · K3.1 Pro", "enabled": true },
      { "id": "kimi-b/k3.1-pro", "provider": "kimi-b", "model": "k3.1-pro", "label": "Kimi B · K3.1 Pro", "enabled": true },
      { "id": "kimi-c/k3.1-pro", "provider": "kimi-c", "model": "k3.1-pro", "label": "Kimi C · K3.1 Pro", "enabled": true }
    ]
  },
  "policy": {
    "policyPath": "docs/SESSION_RELAY_POLICY_2b9998bd.md",
    "bootstrapMarker": "[DSH-RELAY-BOOTSTRAP]",
    "approvalSuffix": ".approval.json"
  },
  "stats": { "retentionDays": 180, "maxSessions": 2000, "rescanMinutes": 5, "autoBackfill": true },
  "ui": { "refreshMs": 15000 }
}
```

### 5.3 校验规则（后端为准，前端镜像提示）

| 字段 | 规则 |
|---|---|
| `thresholdTokens` | 整数，10_000 ≤ 值 ≤ 1_000_000 |
| `softThresholdTokens` | 整数，< `thresholdTokens`，≥ 10_000 |
| `emergencyThresholdTokens` | 整数，> `thresholdTokens`，≤ 1_048_576 |
| 阈值警告（不阻断） | `thresholdTokens > 上下文窗口 × 0.9`（窗口取 `ctx.tokenMeter` 报告值，缺省 1_048_576） |
| `workspaces` | 数组长度 0–20；`match ∈ {path, project-id}`；path 规则必须有绝对路径且规范化后唯一；project-id 规则 `projectId` 匹配 `^[A-Za-z0-9._-]{1,64}$`；`label` ≤ 80 字符；id 缺失时由 host 生成 `w-<sha1(path|projectId) 前 8 位>` |
| `reviewers.candidates` | 1–8 项；provider/model 非空且 `^[A-Za-z0-9._:/@+-]{1,80}$`；`id` 唯一；至少 1 项 `enabled:true` |
| `reviewers.strategy` | `first-available` / `priority` / `round-robin` |
| `reviewers.effort` | 非空字符串（默认 `high`）；只用于注入文本，不参与模型调用参数 |
| `maxFailovers` | 0–5 整数 |
| `stats.retentionDays` | 7–3650 整数 |
| `stats.rescanMinutes` | 0–1440 整数（0 = 关闭自动回填） |
| `ui.refreshMs` | 5000–300000 |
| 其它 | 未知字段丢弃并给 warning；`enabled:false` 时 guard/failover 全部短路（工具仍可用） |

---

## 6. 工作区匹配

对会话 `cwd`（`agent.session.header.cwd`）：

1. `header.parentSession` 存在或 `header.origin === 'subagent'` 且 `excludeSubagents` → 不参与接力（旧行为）。
2. 遍历 `workspaces` 规则：
   - `match: 'path'`：`cwd === path` 或 `cwd` 以 `path + sep` 开头（按 `path.resolve` 规范化，大小写按平台；macOS 默认不忽略大小写，直接字符串比较即可）；**必须做前缀边界判断**，`/a/foobar` 不能命中 `/a/foo`。
   - `match: 'project-id'`：从 `cwd` 向上最多 6 层找 `project.yaml`，用 `^\s*id:\s*<projectId>\s*$`（m，`projectId` 正则转义）匹配；命中返回根目录。
3. 命中返回 `{matched: true, workspaceId, root, match, reason}`；不命中返回 `{matched:false, reason:'no-workspace-rule'}`。
4. 结果按 cwd 缓存（Map，最多 256 条，规则变更时清空）。
5. 子代理判定独立于工作区：即使 cwd 命中也不参与。

`GET /state` 额外返回 `workspaceSeen`：sessions 索引中出现过的 distinct cwd（按 lastSeen 倒序，最多 30 条），并在每条上标注当前是否命中规则，方便 GUI 下拉选择「添加此工作区」。

---

## 7. 阈值与注入行为

- 读取**当前内存配置**（GUI 保存后立即替换），不读每次磁盘。
- `agent/pre-step`（waterfall，必须先 `await next()` 再决定）：
  1. `enabled === false` → 原样返回；
  2. 非 root 会话 / 子代理 → 原样返回；
  3. 工作区不命中 → 原样返回；
  4. 记录活动（sessions 索引：firstSeen/lastSeen/activeMs/峰值压力/cwd）；
  5. `autoFullAccess && turn===1 && step===1`：解析本批消息里的 schedule bootstrap，校验 handoff sha + approval → `permissionPresets.set(...,'danger-full-access')`，记 `bootstrap_grant` 事件（若 approval 里有 reviewer/verdict/relay_id 一并记）；
  6. `injectOnThreshold === false` → 原样返回；
  7. 已注入过（surface 中存在 `source.kind === 'session-relay'`）→ 原样返回；
  8. 压力 ≥ `thresholdTokens` → 追加一条 user message（见下），记 `relay_due`；
  9. 压力 ∈ `[emergencyThresholdTokens, ∞)` 时注入文本使用「紧急版」措辞（最小自足 handoff、必要时 BLOCKED）。
- 注入文本（模板，随配置变化）：必须包含实测压力、三条阈值、策略文件路径、复核方链（`provider/model` + effort）、`relay_reviewers pick` 使用提示、RELAY_STATUS/只读旧会话提醒。**不得**再硬编码「K3.1 Pro」为唯一复核方。
- 现有 bootstrap 校验逻辑、failover 逻辑、`relay_status` / `relay_route` 参数与白名单保持兼容；仅在返回里新增字段。

---

## 8. 复核方选择

- 候选目录：`reviewers.candidates`（默认 kimi-a/b/c 的 `k3.1-pro`）。GUI 支持勾选启用、上下移动顺序（priority 策略用）、添加自定义 `provider/model`（文本），以及「探测可用性」按钮。
- 可用性探测：`ctx.llm.listModels(provider)` → 返回的模型数组中存在 `model` 即 available；throw 或不存在 = unavailable；结果缓存 60s。`ctx.llm.listProviders()` 用于 GUI 展示已注册 provider 名。
- 策略：
  - `first-available`（默认）：按候选顺序探测，取第一个 available；全部不可用 → `ok:false, reason:'no-reviewer-available'`。
  - `priority`：按顺序取第一个 `enabled`，不探测（可能失败，返回 `probed:false` 提示）。
  - `round-robin`：在 enabled 候选中按持久化计数器轮转（计数器存 sessions.json 的 `meta.reviewerRoundRobin`）。
- `relay_reviewers` 工具：`{action:'list'|'pick'}`；`pick` 成功时写 `reviewer_pick` 事件（sessionId、provider/model、strategy、reason），并在返回中给出「用该 provider/model 创建复核子代理，effort=high」的提示。无 agent 会话时 `pick` 仍可工作（只写全局事件，sessionId 为 null）。
- 注入文本里的复核方链：按候选顺序输出 `provider/model`，标注 enabled/disabled 与策略。

---

## 9. 统计与台账

### 9.1 数据文件（`$DSH_HOME/session-relay/`）

| 文件 | 内容 | 写入策略 |
|---|---|---|
| `config.json` | 见 §5 | 保存时原子写 |
| `events.jsonl` | 追加事件，单文件 ≥ 8MB 轮转为 `events.1.jsonl`（保留 2 份） | 追加 + `fsync` 尽力；加载时按 `retentionDays` 裁剪 |
| `sessions.json` | 活跃会话索引（≤ `stats.maxSessions`，超出按 lastSeen 淘汰） | 防抖 5s 原子写；退出时尽力 flush |
| `backfill.json` | 每个会话日志文件的 `{mtimeMs,size,lastSeq}` 处理水位 | 回填结束时原子写 |

### 9.2 事件模型（events.jsonl 一行一个 JSON）

```json
{ "v": 1, "at": 1765330000000, "kind": "relay_due", "sessionId": "session-…",
  "cwd": "/abs/path", "workspaceId": "legacy-project",
  "pressureTokens": 451234, "thresholdTokens": 450000, "soft": 430000, "emergency": 480000,
  "model": "deepseek-v4.1-flash:1017", "provider": "ollama", "meta": {} }
```

`kind` 枚举：`relay_due`（注入触发）、`bootstrap_grant`（提权成功，meta 含 handoff/sha/reviewer/verdict/relayId）、`failover`（from/to/code）、`reviewer_pick`（provider/model/strategy/reason）、`handoff_seen`（回填或台账扫描发现的 handoff，meta 含 path/sha/reviewer/verdict/approvedAt）。每条事件有稳定去重键（`kind + sessionId + at + meta.key`，回填事件 key 用 `sessionId#seq`）。

### 9.3 会话运行时长的定义

- `firstSeen`：sessions 索引首次观察到该会话的 `at`（回填时取日志首个事件的 `time`/`createdAt`）；`lastSeen`：最后活动时间。
- `activeMs`：相邻活动时间差 ≤ 5 分钟的间隔累加（回填时用日志事件时间序列同法计算）；`wallMs = lastSeen - firstSeen`。
- GUI 展示「运行时长」默认用 `activeMs`，tooltip 说明定义；`wallMs` 也返回。

### 9.4 聚合接口输出

`GET /stats?range=24h|7d|30d|all&limitSessions=200`：

```json
{
  "range": "7d", "generatedAt": 0,
  "totals": { "monitoredSessions": 0, "activeSessions": 0, "relayDue": 0, "handoffs": 0,
              "failovers": 0, "reviewerPicks": 0, "avgActiveMs": 0, "totalActiveMs": 0,
              "peakPressure": 0 },
  "byDay": [ { "date": "2026-12-10", "relayDue": 0, "handoffs": 0, "failovers": 0, "activeSessions": 0 } ],
  "byWorkspace": [ { "workspaceId": "legacy-project", "label": "…", "sessions": 0, "relayDue": 0, "handoffs": 0 } ],
  "byReviewer": [ { "provider": "kimi-a", "model": "k3.1-pro", "picks": 0, "handoffs": 0 } ],
  "sessions": [ { "id": "session-…", "cwd": "…", "workspaceId": "…", "firstSeen": 0, "lastSeen": 0,
                  "activeMs": 0, "wallMs": 0, "pressurePeak": 0, "relayDue": 0, "failovers": 0,
                  "bootstrap": false } ]
}
```

- `handoffs` 以 `handoffs.js` 扫描结果为准（按 approval 的 `approvedAt` 或文件 mtime 落 range）；`bootstrap_grant` 计数作为交叉校验。
- `byReviewer.handoffs` 来自 approval 的 `reviewer`；`picks` 来自 `reviewer_pick` 事件。
- 上限：`byDay` 最多 90 桶；`sessions` 最多 200 行；`byWorkspace` ≤ 20；`byReviewer` ≤ 16。聚合内存缓存 5s（事件追加即失效）。

### 9.5 回填（backfill.js）

- 扫描 `$DSH_HOME/sessions/<encoded-cwd>/session-<id>/session.v*.jsonl[.zstd]`，支持 `.jsonl` 与 `.jsonl.zstd`（`node:zlib.zstdDecompressSync`，Node 22.19 可用；失败则跳过并记录 warning）。
- 每个文件按 `backfill.json` 的 `{mtimeMs,size}` 判断是否变化，未变化跳过。
- 解析事件：取 cwd/createdAt（header 或 `session/created`）；`user/message` 且 `source.kind === 'session-relay'` → `relay_due`（用 `sessionId + seq` 作 key 去重）；`source.kind === 'schedule'` 且 prompt 含 bootstrap marker → `bootstrap_grant`（解析 handoff sha；若 handoff 文件与 approval 还在，读取 reviewer/verdict）；事件时间戳用于活动时间线（计算 activeMs）。
- 增量、非阻塞：每次最多处理 300 个文件或 8 秒，`setImmediate` 分片；进度写内存状态，`GET /state` 返回 `backfill: {running, processed, total, lastAt, imported}`；`POST /backfill` 可强制全量重扫（忽略水位，用于补历史）。
- 启动后延迟 30s 首次自动回填（`stats.autoBackfill`），之后每 `rescanMinutes` 分钟增量。
- 安全：只读取 `$DSH_HOME/sessions` 与生效工作区目录，不跟随工作区目录外的符号链接；文件读取上限单文件 64MB。

### 9.6 台账（handoffs.js）

- 扫描根：所有 `match:'path'` 工作区路径 + （`match:'project-id'` 规则对应的、近期命中过的 cwd 根，最多 5 个）。
- 候选文件：`<root>/docs/relay/HANDOFF_*.md`、`<root>/docs/evidence/*/HANDOFF_*.md`（深度 ≤ 4，目录数 ≤ 500，文件数 ≤ 500）。
- 每个 handoff：读前 64KB 解析 `RELAY_STATUS`、`旧会话` 行（尽力）；同目录 `<file>.approval.json` 解析 `reviewer/verdict/handoff_sha256/relay_id/approved_at`；实测 sha256（文件 ≤ 512KB 才计算）；结果按 sha 去重，按 `approvedAt ?? mtime` 倒序，最多 200 行。
- `GET /handoffs?range=&limit=`；GUI 台账页展示并支持复制路径。

---

## 10. Host HTTP API 契约

统一前缀 `/api/dsh-session-relay`。所有响应 `application/json; charset=utf-8`、`cache-control: no-store`。错误格式：

```json
{ "error": { "code": "invalid_config", "message": "人类可读中文/英文", "details": {} } }
```

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | `{ok:true, version, active:true, uptimeMs}`（不受门卫限制，只读自检） |
| GET | `/version` | `{name, version, repositoryUrl, buildId}`（不受门卫限制，无敏感信息） |
| GET | `/state` | 配置 + KPI 摘要 + 最近 20 会话 + 最近 30 事件 + 复核方目录 + workspaceSeen + backfill 状态 + 数据目录 |
| GET | `/stats?range=&limitSessions=` | 见 §9.4 |
| GET | `/ledger?limit=100&kind=&sessionId=` | 事件列表（倒序，limit ≤ 500） |
| GET | `/handoffs?range=&limit=` | 台账列表 |
| GET | `/config` | 当前配置 + 校验 warnings + 配置文件路径 |
| POST | `/config` | body = 完整配置文档；校验 → 保存 → 热生效 → `{ok, config, warnings}` |
| POST | `/config/reset` | body `{confirm:true}`；恢复默认（保留 version） |
| POST | `/probe` | 探测所有 enabled 复核方，返回 availability + providers |
| POST | `/backfill` | 启动一次全量/增量回填；返回 `{ok, started|summary}` |
| POST | `/stats/reset` | body `{confirm:true}` 清空 events/sessions（config 不动） |

安全与限制：

- 门卫（除 `/health`、`/version`）：`sec-fetch-site: cross-site` → 403；`Origin` 存在且 hostname 非 `127.0.0.1|localhost|::1|[::1]` → 403；无 Origin（同机 CLI/测试）放行。
- POST：必须 `content-type: application/json`（否则 415），body ≤ 64KB（超限 413），JSON 解析失败 400。
- 路由只允许上表；未匹配 404；方法不符 405。
- 所有 fs 写只发生在 `$DSH_HOME/session-relay/` 内；路径拼接前 `resolve` 并校验前缀。
- 响应字段中的路径是用户自己配置的工作区路径，允许回显。

---

## 11. Agent 工具

| 工具 | 参数 | 行为 |
|---|---|---|
| `relay_status` | `{}` | 兼容旧字段；新增 `configSource`、`workspace`（命中的规则与根）、`thresholds`、`reviewers`、`statsSummary`、`backfill` |
| `relay_route` | `{provider, model, reasoningEffort?}` | 白名单 A/B/C 不变 |
| `relay_stats` | `{action: 'summary'\|'sessions'\|'ledger', limit?}` | 返回聚合/会话/事件，供 lead 写 handoff 时引用 |
| `relay_reviewers` | `{action: 'list'\|'pick'}` | 见 §8 |

工具描述为英文（与现有风格一致），说明何时使用、返回含义、限制。

---

## 12. 客户端 UI 规格

### 12.1 注册与入口

- `dsh.client`: `{ platform: 'web', immediately: true, inject: ['@deepseek-ai/dsh-client-ui-layout', '@deepseek-ai/dsh-client-locale'] }`
- `sidebar.panellist`：id/key `session-relay`，order 30，`label` 走 locale；图标 18px 当前色。
- `main`：key `session-relay`，组件 `RelayPanel`。
- `ctx.locale.register(NS, { zh, en })`，NS = `plugin.sessionRelay`；所有可见文案走 `t()`。

### 12.2 页面结构

- 顶栏：标题、版本 chip、启用开关（写配置）、刷新按钮、自动刷新间隔下拉（5s/15s/30s/60s/关闭，默认取 `ui.refreshMs`）。
- 页签：**概览 / 统计 / 设置 / 台账**（选中状态仅内存，不持久化）。
- **概览**：4 个 KPI 卡片（监控会话、软/硬线触发、累计交接、平均活跃时长）；「最近会话」表（会话短 id、工作区、首见、活跃时长、峰值压力进度条 vs 硬线、触发次数、bootstrap 标记）；「最近事件」列表（时间、类型 badge、会话、摘要）；空/加载/错误三态。
- **统计**：时间范围 chips（24h / 7天 / 30天 / 全部）；两张纯 SVG 图（①按日柱状：relay_due vs handoff；②按工作区横向条：交接数）；三张表（按工作区、按复核方、会话明细）；导出 JSON / CSV 按钮（Blob 下载，文件名带时间）。
- **设置**：
  - 生效开关 + 三个阈值数字输入 + 滑杆（10k–900k，步进 10k）+ 三条预设按钮（450/430/480、400/380/430、600/560/640）+ 实时比例提示（占上下文窗口 %）+ 行内错误；
  - 工作区列表：每条显示匹配方式（路径/项目标记）、路径或 projectId、标签、命中态；可编辑/删除/上移下移；「添加路径工作区」「添加项目标记规则」「从已见工作区选择」；
  - 复核方：候选复选列表（启停）、顺序上下移动、添加自定义 provider/model、策略单选（任意可用/固定优先级/轮询）、effort 输入、「探测可用性」按钮（显示绿/红点与模型数）；
  - 高级：autoFullAccess / autoFailover / maxFailovers / excludeSubagents / 保留天数 / 自动回填间隔；
  - 底部粘性保存条：`保存`、`恢复默认`、未保存标记、保存结果 toast（成功/失败原因）。
- **台账**：表（时间、RELAY_STATUS、sha 前 12 位、审批人、verdict、路径可复制）；空态说明「未发现 handoff 或工作区未配置路径规则」。

### 12.3 视觉与实现约束

- 只使用主题 token（`--dsw-alias-*`，取 token-metrics 已验证集合），不写死颜色（图标/图表配色可用 `currentColor` 或 token + opacity）；亮暗自动适配。
- 不 import 任何 `@deepseek-ai/dsh-client-*` 包；只 `require('react')`；控件自写（button/input/switch/select/table/tabs/dialog），`role`/`aria-checked`/`tabIndex`/键盘 Enter-Space/Esc 关闭确认框。
- 样式通过 `ctx.effect` 向 `document.head` 插入 `<style>` 并在 cleanup 移除；组件内不直接操作 body。
- 所有 fetch 带 `{headers:{'content-type':'application/json'}}`，错误统一显示 `error.code/message`；写操作按钮 pending 禁用。
- 数字格式化：`toLocaleString`；时长格式化（<60s、m、h）；日期本地化。
- 无图表库：SVG 柱状/条形 + 坐标轴 + hover title。

### 12.4 兼容降级

- `ctx.get('layout')` 不存在时不自动切面板，仅 console.debug。
- 后端不可达时页面显示错误条 + 重试，不白屏。
- 配置保存失败保留用户输入。

---

## 13. 目录结构与文件清单

```
dsh-session-relay/
├── package.json               # name dsh-session-relay, v0.2.0, exports/files/dsh.bundle+dsh.client
├── cordis.patch.yml           # insert id session-relay（config 留空，默认值在代码里）
├── index.js                   # Host 入口：装配 + guard + failover + tools + webServer
├── client.js                  # Client 入口：slots + React 面板 + i18n + styles
├── locale/{zh,en}.json        # meta.title/description/detail + 文案键
├── icon.svg                   # 原创 64×64 图标
├── docs/{PLAN.md,DETAIL.md}   # 方案（保留）+ 插件详情文档
├── src/config.js              # 默认值/校验/迁移/原子读写
├── src/workspaces.js          # 匹配 + 缓存
├── src/stats.js               # ledger 追加/轮转/裁剪、sessions 索引、聚合
├── src/backfill.js            # 会话日志扫描解析
├── src/handoffs.js            # handoff 台账扫描
├── src/reviewers.js           # 候选/探测/策略
├── src/http.js                # 路由表 + 门卫 + JSON 工具
├── test/*.test.mjs            # ≥10 个测试（node:test）
├── test/fixtures/             # 假会话日志、假 handoff
├── scripts/check.mjs          # 一次性跑 node --check + 全部测试 + 打包静态校验
├── README.md / README.en.md   # 功能、安装、配置、API、统计口径、安全、开发
├── CHANGELOG.md
├── LICENSE                    # MIT (2026 joypatmos)
├── .gitignore
└── .github/workflows/ci.yml   # Node 22：npm run check
```

Host 只 import Node 内置模块与 `./src/*.js`（保持 profile 安装无需依赖解析）；Client 只 `require('react')`。

---

## 14. 兼容、迁移与部署

- 包名沿用 `dsh-session-relay`、行 id 沿用 `session-relay` → 新 bundle 覆盖旧 bundle 的 patch 行；profile 中旧的 `link:` 指向旧项目目录，安装新 bundle 会更新依赖链接。
- 旧 cordis 配置字段一次性迁移进 `config.json`（§5.1）。
- 安装：`plugin_manager install_bundle <abs path>`；若返回 `restart-required`，在 README 与交付报告中明确「重启 DSH 后生效」，并说明如何手动在 Plugins 页面确认。
- 不手改 profile 的 `package.json` / `cordis.patch.yml`。
- 推送：`gh repo create dsh-session-relay --public --source=. --push`（账号 joypatmos），仓库 topics：`dsh-plugin`、`deepseek-harness`、`session-relay`、`context-window`、`plugin`。

---

## 15. 安全、隐私与数据

- 只处理本机会话元数据（cwd、时间、token 数、模型名），不记录对话正文、不记录密钥；事件里禁止出现 `apiKey/token/secret` 样式字段。
- 复核方只记录 provider/model 名称，不记录 key。
- HTTP 仅本机同源；POST 写操作带同源校验；数据目录权限 0600（目录 0700）。
- 不修改 workspace 内的任何文件；只读扫描 handoff；写操作只在 `$DSH_HOME/session-relay/`。
- 回填读取会话日志前先做大小上限；不跟随可疑符号链接。

---

## 16. 测试矩阵与验收命令

| 测试文件 | 覆盖 |
|---|---|
| `config.test.mjs` | 默认值、迁移、校验（每条非法值）、原子写、reset、未知字段 |
| `workspaces.test.mjs` | path 前缀边界、project-id 向上查找、子代理排除、缓存失效 |
| `guard.test.mjs` | 阈值上/下、注入一次、enabled=false、非工作区、紧急文案、surface 去重（fake ctx） |
| `bootstrap.test.mjs` | sha 正常/篡改、缺 approval、手动 marker、turn/step 条件、事件记录 |
| `failover.test.mjs` | A→B、B→C、最多 2 次、非路由错误、未注册 provider、子代理 |
| `stats.test.mjs` | 事件追加/轮转/裁剪、聚合 totals/byDay/byWorkspace/byReviewer、range 过滤、activeMs 计算、sessions 淘汰 |
| `reviewers.test.mjs` | 策略选择、探测缓存、全不可用、round-robin 计数 |
| `backfill.test.mjs` | 解析 fixture（plain jsonl + 可选 zstd）、水位去重、重复回填不重复、cwd 归属 |
| `handoffs.test.mjs` | 扫描 fixture 目录、approval 解析、sha、去重、范围过滤、权限边界 |
| `api.test.mjs` | 每条路由 200/400/403/405/413/415、门卫、body 限制、错误格式 |
| `client.test.mjs` | window/React 桩驱动 apply：注册 main + sidebar.panellist、组件渲染不抛、locale zh/en 键一致、CSS 只用 token、无禁用 import |
| `packaging.test.mjs` | package.json 字段/exports/files、patch 可解析、locale meta、icon SVG 合法、无绝对路径/密钥样式、node --check |

验收命令：

```bash
cd /path/to/dsh-session-relay
npm run check        # node --check index.js client.js + scripts/check.mjs（全部测试）
```

安装后验证（本机）：

```bash
curl -s http://127.0.0.1:54216/api/dsh-session-relay/health
curl -s http://127.0.0.1:54216/api/dsh-session-relay/state | head -c 800
curl -s -X POST -H 'content-type: application/json' -d '{"thresholdTokens":200000,...}' http://127.0.0.1:54216/api/dsh-session-relay/config
```

（若安装返回 restart-required 导致 404，则记录为「待重启验证」，并用 fake-ctx 集成测试证明 host 行为。）

---

## 17. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| 安装同名包需重启才加载新代码 | GUI 不能立即人工验收 | 测试覆盖 host 行为；报告 restart-required；重启后 `/health` 可自检 |
| DSH Client slot 契约与文档有差异 | 页面不渲染 | 严格复用 token-metrics 已验证的 `sidebar.panellist` + `main` 写法；client 测试断言注册 |
| `zstd` 解压 API 在 Node 22 行为差异 | 回填失败 | 支持 plain jsonl；zstd 失败跳过并 warning，不影响实时统计 |
| 回填耗时/内存 | 启动卡顿 | 异步分片（300 文件/8s 上限）+ 水位增量 + 单文件 64MB 上限 |
| 大量历史事件导致聚合慢 | 页面卡 | 事件裁剪 180 天、会话 2000 上限、聚合缓存 5s、接口行数上限 |
| 配置热更与 guard 并发 | 读到半更新配置 | 配置替换为不可变对象（整体 swap），校验通过后才写内存 |
| 用户误把阈值设太低 | 频繁接力 | 前端 + 后端校验下限 10k；警告低阈值；README 说明 |
| 公开仓库泄露隐私 | 合规 | 仓库不含任何用户路径/密钥；默认配置用项目标记而非绝对路径；测试 fixture 用 fictional 路径 |

---

## 18. 交付物与完成定义（DoD）

1. `/path/to/dsh-session-relay` 为完整 git 仓库，`npm run check` 全绿；
2. 代码、测试、README（中英）、LICENSE、CHANGELOG、icon、DETAIL、CI 齐全；
3. public GitHub 仓库 `joypatmos/dsh-session-relay` 创建并推送成功；
4. 用 `plugin_manager install_bundle` 安装成功（或明确 restart-required 及后续动作）；
5. 交付报告：完成项、验收证据（命令与输出摘要）、未验证项与原因、旧插件迁移说明、后续 Backlog。

---

## 19. 待 K3 审核的问题清单

1. §4/§12 的 slot 选择（`sidebar.panellist` + `main` + locale）在 DSH 0.2.2-rc.5 上是否可行？是否应改用 `settings.section` 或 `conversation.view`？
2. §5「自有 config.json 优先、cordis 配置仅首次迁移」是否违反 `dsh-doc` 的配置持久化约定？是否必须改用 `Config + .volatile()` + `configEditor`？若必须，给出最小改法。
3. §9.5 回填扫描 `$DSH_HOME/sessions` 的格式假设（header/createdAt/事件 time）是否正确？zstd 读取是否可靠？
4. §10 同源门卫与 POST 校验是否足够？是否有更合适的现成服务（如 `ctx.remote`/`ctx.configForms`）应优先使用？
5. §16 测试矩阵是否覆盖了最关键的回归面？缺哪些？
6. 版本号、包名、迁移策略是否会造成 profile 冲突或旧插件双实例？
7. 有没有更简单/更稳的 GUI 承载点（避免自写大量控件）？
8. 工作量与风险是否可控（GLM-5.4 单代理实现）？需要拆成哪几个可并行的写入范围？

---

## 20. 评审记录

| 轮次 | 评审方 | verdict | P0 | P1 | 结论/修复 |
|---|---|---|---|---|---|
| r1 | K3.1 Pro | 待审 | - | - | - |
