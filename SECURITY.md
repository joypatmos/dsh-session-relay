# 安全说明 / Security policy

## 报告漏洞

请**不要**公开提交安全 Issue。

1. 优先使用 GitHub 的私密漏洞报告：仓库页 **Security → Report a vulnerability**。
2. 该功能尚未开启时，请通过仓库所有者 GitHub 主页所列的联系方式私下告知。

报告中请包含：

- 受影响的版本；
- 复现步骤或 PoC；
- 影响面：能否被远程触发，还是需要本机访问。

功能修复只针对最新版本；安全修复覆盖最新版本与上一 minor（0.2.x）。确认后会在 CHANGELOG 中致谢（除非你希望匿名）。

## 支持范围

| 版本 | 是否接收安全修复 |
| --- | --- |
| 0.3.x | 是 |
| 0.2.x | 是（仅安全修复） |
| < 0.2.0 | 否（随项目仓库维护的旧插件） |

## 数据与权限边界

插件运行在 DSH 宿主进程内，权限等同于 DSH 自身，因此刻意把每一项能力都收窄：

| 数据 | 用途 | 是否写入 | 是否外发 |
| --- | --- | --- | --- |
| 会话的工作目录、时间、token 压力、模型名 | 工作区匹配与统计 | 写入 `$DSH_HOME/session-relay/` | 否 |
| 会话日志（`$DSH_HOME/sessions`） | 历史回填，只读 | 否 | 否 |
| 工作区里的 `HANDOFF_*.md`、审批记录与复核回执 | 交接台账与 bootstrap 门禁校验，只读 | 否 | 否 |
| provider 的模型目录 | 复核方的「目录可见」 | 否 | 取决于 provider 适配器 |
| 配置 | 面板设置 | profile 配置或插件数据目录 | 否 |

- **不读取凭据，不记录对话正文。** 事件只存元数据；形如 `apiKey`、`token`、`secret`、`password`、`credential`
  的字段会被丢弃。
- **写入范围只有 `$DSH_HOME/session-relay/`**（目录 `0700`、文件 `0600`、原子替换）。在原生配置模式下，
  配置由 DSH 的 config editor 写入当前 profile。插件不修改工作区里的任何文件。
- **不发起模型推理调用。** 唯一对外部 provider 的调用是宿主的 `llm.listModels()` / `llm.listProviders()`。
- **会提权，但有门槛。** 只有 schedule 投递的 bootstrap 会话、且 handoff 文件、审批记录与复核回执三者按
  sha256 完整绑定（审批含 `review_file` 与完整 `review_sha256`；回执含被审 handoff 的完整 sha，终审块为
  `verdict: READY` / `p0: 0`）时，才会把该会话的权限预设切到 `danger-full-access`。
  路径做词法 + 实路径双重 containment 并拒绝符号链接；handoff / 审批 / 回执各有大小上限，打开规范路径时带
  `O_NOFOLLOW` 并核对 `dev` / `ino`，读取期间 size / mtime 变化会拒绝。手贴的标记、被改动的文件、缺失或不匹配的审批与回执都不会提权。
  **门禁拒绝的是自动提权，不是执行**：会话保持默认权限，只多一条说明原因的通知。
  门禁证明的是流程一致性，不是复核质量——审批与回执由同一封包会话写入。
- **HTTP 接口没有鉴权。** 它只适用于 DSH Web 服务监听本机回环地址的部署：跨站与异源请求一律 403；
  写请求要么带同源 `Origin`，要么必须经服务端自己的回环地址到达（Desktop 外壳转发面板请求时会删掉 `Origin`），
  Web 服务绑定非回环地址时所有写请求被拒绝。读接口不要求 `Origin`，
  凡能连上该端口的进程都能读，返回里包含会话工作目录的绝对路径。
- **错误信息脱敏。** 错误消息里的宿主路径会替换为占位符，非插件自有的错误只返回通用文案。

## 值得优先审查的代码

| 位置 | 关注点 |
| --- | --- |
| `src/handoff-gate.js` | bootstrap 门禁：路径三重校验、有界读取、回执绑定与终审块解析（`index.js` 的 `verifyBootstrap` 是其薄封装） |
| `src/http.js` | 同源门卫、请求体限制、错误脱敏 |
| `src/zstd-frames.js`、`src/backfill.js` | 对截断 / 损坏日志的解码与只读约束 |
| `src/handoffs.js` | 交接文件扫描的边界与不跟随符号链接 |
| `src/stats.js` | 落盘内容的字段白名单 |
