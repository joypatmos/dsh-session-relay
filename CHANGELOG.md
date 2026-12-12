# 更新日志

本文件记录本项目的显著变更，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Backlog

- 复核方的真实额度 / 凭据探测（需要发起真实调用）。
- `round-robin` 复核方策略。
- 非 loopback 部署下的鉴权与显式放行。
- 可配置的路由链。

## [0.3.2] - 2026-12-12

### 新增

- **工作区路径「完全权限」（宿主授权文件）**：完全权限**不是配置字段**。`workspaces[].fullAccess` 不再被语义校验器或
  schemastery schema 接受：HTTP 写入与 profile patch 都会把它当作未知字段丢弃并告警，因此受限会话不能像改其它配置那样
  从 `/config` 给自己提权。授权只来自宿主侧只读文件 `$DSH_HOME/session-relay/full-access.json`
  （默认 `~/.dsh/session-relay/full-access.json`，`0600`，属主为当前用户，非符号链接）：
  `{"version": 1, "paths": ["/absolute/trusted/path"]}`。插件只读该文件，从不创建或修改它。
- **精确路径授予**：文件里的绝对路径与某条 `match: path` 规则的 `path` 完全一致时，cwd 命中该规则的非子代理会话在
  下一个 `agent/pre-step` 把权限预设切到 `danger-full-access`（与 bootstrap 提权使用同一个
  `permissionPresets.set(session, 'danger-full-access')`），并记一条 `workspace_grant`。这是用户为可信路径给出的常设授权，
  不需要 bootstrap 提示词与审批链。设置页展示授权文件的状态、错误码、已授权路径与操作指引，但**不提供编辑入口**。
- **台账事件 `workspace_grant`**：仅实时、每会话首次一条（key `workspace_grant#<sessionId>`；remount 后的重复授予按同一 key
  去重），带 `sessionId` / `cwd` / `workspaceId` 与 `meta.ruleId`。面板台账可按该类型筛选，`relay_stats` 的事件类型列表
  也包含它。
- **`/state` 与 `/config` 的 `fullAccess` 视图**：`{ file, status: absent|ok|invalid, error, paths }`，不含宿主绝对文件路径；
  文件不存在是正常状态，任何无效状态都 fail closed（授予集合为空）。

### 行为边界

- **只有 `path` 规则可以授权**：`project-id` 规则的匹配依据是工作区内可写的 `project.yaml`，不能作为授权凭据；即使文件里
  列了根路径也不会提权。授权是规则的 `path` 本身，不做父目录 / 子目录的模糊匹配。
- **只对非子代理会话生效**，与 `excludeSubagents` 无关（该开关只影响守卫的其它行为）；`enabled: false` 时守卫整体短路；
  被循环拒绝的 step 也不授予。工作目录包含授权文件的会话不会被提权（它可能自己写得了这份文件）。
- **每个会话在一次挂载里至多提权一次**：会话已经是 `danger-full-access` 时只标记为已处理，不追加 `workspace_grant`；
  已被提权的会话若被手工调低，同一次挂载内不会被再次提权。授予失败（宿主没有 preset 服务、切换被拒绝）时不记事件，
  下一个 step 重试。
- **不回滚**：从文件移除路径只阻止之后的授予，已经拿到 `danger-full-access` 的会话保持不变；重新加入路径后，尚未处理过的
  会话在它的下一个 step 被授予。
- **不扩大故障转移的范围**：仅因授权文件被提权的会话不是 bootstrap 会话，路由切换仍只对已校验的 bootstrap 会话生效。
- **文件校验**：非普通文件、符号链接、group/other 可访问（非 `0600`）、非当前用户属主、超过 64 KiB、超过 50 条路径、
  JSON / version / 字段非法都使整个文件失效：不授予任何路径，日志只告警一次（同一错误签名），设置页显示错误码。
  修改文件后下一个 step 生效，不需要 remount。
- **回滚到 0.3.1**：0.3.1 不认识 `workspace_grant`，加载台账时会把这类行当作未知类型丢弃；已授予的权限不受插件版本影响。
  `fullAccess` 字段在任何版本都不会再被当作配置接受（0.3.1 本来也不认识它）。

### 测试

- 新增 29 例。`test/full-access.test.mjs` 6 例：缺省文件、合法文件的规范化 / 去重 / 未知字段、JSON / shape / version / path
  负例、大小与条数上限、符号链接 / 非普通文件 / 权限 / 属主、路径助手。`test/guard.test.mjs` 10 例：授权路径提权一次并记
  事件、缺省 / 其它路径 / `project-id` 不提权、无效文件 fail closed 且只告警一次、子代理（含 `excludeSubagents:false`）与
  `enabled:false` / 被拒绝 step 不提权、已是完全权限只标记且手工调低后不再提权、授予失败重试（含 `current()` 持续抛错）、运行时增删路径、cwd 包含
  授权文件不授予、remount 后台账仍每会话一条。`test/bootstrap.test.mjs` 3 例：与已校验 bootstrap 会合只记
  `bootstrap_grant`、门禁拒绝不取消文件授予、文件授予不 arm 故障转移。`test/config.test.mjs` 1 例（`fullAccess` 是未知字段、
  schema 不声明它）、`test/api.test.mjs` 1 例（HTTP 丢弃该字段、`/state` 报告宿主文件、只有文件能提权、插件不改文件）、
  `test/stats.test.mjs` 1 例（事件形态 / 白名单 / 去重 / 重启）、`test/client.test.mjs` 7 例（只读标签与指引、已授权/无效状态、
  中英文案、保存载荷不含该字段、台账标签 / 详情 / 筛选、恶意 `ruleId` 只按文本渲染、缺失 `ruleId` 兜底）。
- 测试夹具 `makeCtx` 的权限预设改为按会话记录（`calls.presets`），与宿主一致；`calls.preset` 保留旧语义（初值，之后是最近
  一次设置的值）。新增 `writeFullAccess(home, paths)` 夹具，统一以 `0600` 写入临时 home 的授权文件。
- 全量 `npm run check`：tests 293/293、package 0 problems、hygiene 0 findings。

## [0.3.1] - 2026-12-11

### 新增

- **检查更新**：设置页新增只读按钮。宿主按需请求 GitHub `releases/latest`，比较版本后只展示新版本与
  Release 链接，不下载、不安装、不修改任何文件。结果缓存 10 分钟；失败按分类码返回 502
  （`update_check_rate_limited` / `update_check_timeout` / `update_check_network` / `update_check_no_release` 等）。
  新增 `src/update-check.js` 与 `GET /api/dsh-session-relay/update-check`（`force=1` 跳过缓存）。
  这是插件唯一的联网功能：请求不带凭据、Cookie 或会话数据，只有点击按钮才会发出；README 的隐私口径已同步。

### 变更

- **默认工作区规则移除**：`defaultConfig().workspaces` 现在是空数组，0.3.1 的代码、测试与发布文档不再包含内部项目代号
  （`docs/relay` 下按审批 sha 绑定的历史审计记录保留原样，未改写）；
  默认的项目标记示例、文档、fixtures 全部改用中性 `demo-project`。0.2.x / 0.3.0 升级且依赖旧默认规则的
  用户，需要在「设置 → 工作区规则」补一条路径或项目标记规则并保存；已保存显式规则的配置不受影响
  （README 新增「从 0.3.0 升级」一节）。

### 测试

- 新增 `test/update-check.test.mjs` 15 例：semver 优先级与边界、响应解析、10 分钟缓存与 `force`、失败分类
  （404 / 403 限流 / 429 / 5xx / 坏 JSON / 坏 tag / 超时 / 断网 / 无 fetch / 超大响应）、非本仓库 URL 回退，
  以及路由的 200 / 502 / 405 映射。
- 默认配置测试改为空规则；项目标记相关用例显式传入规则，不再依赖内置示例。
- 全量 `npm run check`：tests 通过、package 0 problems、hygiene 0 findings。

## [0.3.0] - 2026-12-11

### 新增

- **bootstrap 审批门禁**：自动提权不再只看「handoff + 审批记录」两个 sha，还要求审批记录绑定
  **复核回执**（`review_file` + 完整 `review_sha256`），且回执里出现被审 handoff 的完整 sha、
  最后一个带 `verdict:` 的 fenced 代码块（约定用 `yaml`）为 `verdict: READY` / `p0: 0`。
  新增 `src/handoff-gate.js` 承担全部校验，`index.js` 的 `verifyBootstrap` 变成它的薄封装。
- **路径三重校验**：词法 containment + realpath containment + 拒绝末段符号链接；handoff / 审批 / 回执
  各自有大小上限（5 MiB / 256 KiB / 512 KiB）。读取走 `open → fstat → read → fstat`：打开规范路径并带
  `O_NOFOLLOW | O_NONBLOCK`，`dev` / `ino` 必须与校验时一致，读取期间 size / mtime 变化即拒绝，
  保证「被哈希的字节」就是「被检查的字节」，也堵住校验与打开之间的替换竞态。
- **门禁拒绝通知**：拒绝自动提权时额外注入一条 `[DSH-RELAY-GATE]` 通知（`source.kind` 为
  `session-relay-gate`，不参与「已注入」判定，因此不会抑制同一 step 的 `relay_due`），
  列出前 3 条原因与恢复路径，只显示 handoff 的 basename。

### 变更

- **旧审批不兼容**：0.2.x 的弱审批（只有 `handoff_sha256` / `reviewer` / `verdict`，没有
  `review_file` / `review_sha256`）**不再自动提权**，拒绝原因码为 `approval-review-unbound`；
  重新做一次复核并生成带绑定的审批即可恢复。审批记录支持
  `session-relay-approval/v1` / `v2` 两种 schema。
- **回执约定**：多轮复核取**最后一个**带 `verdict:` 的 fenced 代码块作为终审；审批的 `verdict`
  与回执终审必须一致。fence 按行识别（同一字符、不短于开栏、其后只有空白），行内反引号、未配对开栏与
  更长的嵌套 fence 都不会冒充分隔符。
- `relay_due` 文案加了一行硬性要求（回执 yaml 块 + 审批 `review_file` / `review_sha256`）。

### 测试

- `test/bootstrap.test.mjs` 重写为 22 例：绑定提权与事件、多轮 NEEDS_FIX→READY、篡改 / 伪造 sha /
  审批不符 / 缺失 / 超大、回执各项负例（verdict / p0 / 无块 / 缺 handoff sha / sha 不符 / 短 sha /
  schema）、legacy 弱审批迁移提示、handoff / review / approval 三类路径的绝对路径 / `..` / symlink、
  归档回退、grant 失败不写事件不 arm failover、deny 不抑制 `relay_due`。
- 新增 `test/handoff-gate.test.mjs` 7 例：`parseReceiptVerdict`（多轮 / 末块优先 / 无 fence / 大小写）、
  fence 欺骗回归（行内反引号、未配对开栏、4 反引号嵌套、CRLF、未闭合块）、`isSha256`、prompt 摘要边界、
  unbound、字段级多原因、descriptor 身份替换（`dev`/`ino` 不符）与 `O_NOFOLLOW`。
- 补充审批 / 回执的独立大小上限与「指向工作区内部的 symlink」负例，使末段符号链接检查可被变异验证。
- 全量 `npm run check`：tests 245/245、package、hygiene 均通过。

## [0.2.1] - 2026-12-11

### 修复

- **Desktop 应用里保存失败（403 `origin_required`）**：面板从 `dsh-app://app` 渲染，Electron 外壳
  （`forwardWebRequest`）把请求转发给本机 Web 服务时会删掉 `Origin` 与 `Sec-Fetch-Site`。
  同源门卫现在也接受「无 `Origin`、但 `Host` 是服务端自己的回环地址」的写请求（与 DSH 自带 `/api`
  门卫对「缺失 Origin」的处理一致）；外部 `Host` 或无 `Host` 的写请求仍然拒绝。
- **回环判断收紧**：`Host` 改为按 WHATWG `http(s)` authority 解析（拒绝 `[::1]evil.example`、
  `127.999.999.999`、userinfo、路径、非法端口），`::` 不再算 loopback（它是未指定地址，绑定即对所有网卡开放）。

### 测试

- `test/client.test.mjs` 新增「桌面外壳传输」桩：模拟外壳删除 `Origin` 与 `Sec-Fetch-Site`、仅保留回环
  `Host` 的转发形态，断言面板保存经真实路由返回 200 且假宿主配置状态实际更新（磁盘持久化仍由既有持久化测试覆盖）；此前该套件只覆盖浏览器形态。
- `test/api.test.mjs` 的真实 `node:http` socket 传输测试与 5 个写路由覆盖随 0.2.0 之后的修复一并发布。

## [0.2.0] - 2026-12-10

第一个作为独立包维护的版本：把原来的项目内守卫做成可配置、带图形界面与统计台账的插件。
守卫、bootstrap 提权与路由故障转移的行为保持不变。

### 新增

- **侧边栏面板**「会话接力」：概览 / 统计 / 设置 / 台账四个页签，中英双语，跟随宿主亮暗主题。
  - 概览：4 个 KPI、最近会话与最近事件、回填状态条。
  - 统计：范围切换（24 小时 / 7 天 / 30 天 / 全部）、按日柱状图、按工作区 / 按复核方 / 会话明细三张表，
    导出 CSV（含公式注入转义）与 JSON。
  - 设置：三阈值输入 + 滑杆 + 预设、工作区规则增删改与排序、复核方候选启停 / 排序 / 自定义 / 探测、
    高级选项，以及粘性保存条（保存 / 放弃 / 恢复默认）。保存失败时草稿保留。
  - 台账：交接文件台账（RELAY_STATUS、审批人、结论、sha256、审批时间、旧会话）与可按类型筛选的事件台账。
- **工作区规则**：绝对路径前缀与 `project.yaml` 项目标记两种匹配方式，0–20 条，按顺序匹配，保存即生效。
  默认只有一条为旧项目保留的项目标记规则。
- **三条阈值可调**：软线 / 硬线 / 紧急线（默认 430k / 450k / 480k），前后端双重校验，热生效。
- **复核方候选**：有序的 provider / model 列表，多选、排序、自定义；策略 `first-available` 与 `priority`；
  effort 枚举。**语义严格区分「模型目录已登记」与「额度 / 凭据已验证」**：`catalogAvailable` 只表示目录可见，
  所有接口的 `probed` 恒为 `false`。
- **统计与台账**：按日 / 会话 / 工作区 / 复核方聚合；事件台账、会话索引与 HANDOFF 文件扫描。
  「累计交接」只来自 HANDOFF 文件扫描，`bootstrap_*` 事件不参与计数。
- **历史回填**：读取 `$DSH_HOME/sessions` 下的会话日志补齐历史，支持多帧 zstd 压缩日志。
  增量水位 + 统一去重身份（`relay_due#<注入消息 id>`），强制回填不会与实时记录重复计数。
  启动 30 秒后自动执行，之后按重扫间隔增量运行。
- **多帧 zstd 解码器**（`src/zstd-frames.js`）：按帧结构定位边界逐帧解压，结构走不通时退回字节比对，
  容忍截断尾帧与帧内伪魔数。
- **HTTP 接口**（前缀 `/api/dsh-session-relay`）：同源门卫、POST 强制 `Origin`、请求体规则与统一的错误脱敏。
- **配置持久化**：原生模式（schemastery `Config` + volatile 字段 + config editor，热生效）与文件回退
  （`$DSH_HOME/session-relay/config.json`），接口与面板都会报告当前模式与原因。
- **新工具**：`relay_stats`（聚合 / 会话 / 事件）与 `relay_reviewers`（候选列表 / 选定）。
- **工程化**：`npm run check`、GitHub Actions CI、MIT 许可证、中英 README、插件详情页与图标。

### 变更

- 阈值、生效范围与复核方不再写死在代码里，全部可在面板中配置。
- `relay_status` 在保留原有字段的基础上新增：`persistence`、`configSource`、`workspace`、`thresholds`、
  `reviewers`、`statsSummary`、`backfill`。
- 注入的接力提醒现在列出实测压力、三条阈值与当前生效的复核方链，并明确标注「目录可见仅表示模型目录已登记」。
  提醒与故障转移消息都带插件生成的 id 与机器可读的 `relay-meta` 尾注，供回填识别与去重。

### 从 0.1.0 迁移

0.1.0 随项目仓库维护，通过 profile 的 `link:` 安装。0.2.0 是独立包，包名与插件行 id 不变
（`dsh-session-relay` / `session-relay`）。

1. 先移除旧 bundle（`plugin_manager remove_bundle`），再安装新包。
2. 确认 profile 里只有一份 `dsh-session-relay`；替换已安装的同名包后需要重启 DSH。
3. 新默认值与旧的生产配置一致（450k / 430k / 480k、注入开、提权开、故障转移开且上限 2、项目标记规则），
   行为不变。旧版在 profile 行里手写的同名阈值仍然有效；其余设置请到面板里确认一遍。
4. 旧配置模型里已不存在的字段会被忽略，并在 `/state` 与 `/config` 的 `warnings` 里列出。
5. 回滚：移除 0.2.0 的 bundle，重新安装旧路径即可；统计数据在 `$DSH_HOME/session-relay/` 下，不影响回滚。

### 已知限制

- 复核方「探测」仅为目录可见；路由链 A / B / C 为内置常量；软线只用于状态展示。
- 故障转移只对已校验的 bootstrap 会话生效。
- 接口没有鉴权，只适用于本机回环地址的部署。
- 界面的实际观感尚未在真实浏览器中目检，仅由桩测试覆盖结构与文案键。
- 开发与测试在 macOS + Node 22 上完成，Windows / Linux 未实测。

## [0.1.0]

随项目仓库维护的首个版本，未作为独立包发布。

- `agent/pre-step` 守卫：cwd 命中项目标记且上下文压力 ≥ 450k 时注入接力提醒。
- bootstrap 会话校验（handoff sha256 + 审批记录）后授予 `danger-full-access`。
- `agent/request-error` 上的 A → B → C 路由故障转移，每个会话最多 2 次。
- 工具 `relay_status` 与 `relay_route`。
