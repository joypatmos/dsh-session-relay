## 0.7.4 — 手写的 bootstrap 重新被所有门禁认出

### 修复

- **手写 bootstrap 不再被当作「不是 bootstrap」**（0.7.3 线上 `session-283997e5…`）。上一任 lead 手工起草的投递以 `【DSH RELAY BOOTSTRAP · relay-…】` 开头（配置的 marker 是 `[DSH-RELAY-BOOTSTRAP]`），并用散文 `` `path.md`（sha256 `<digest>` …） `` 绑定 handoff（gate 只认 `交接文件：` / `handoff sha256：` 两个标签）。两处都对不上 → `isBootstrapSession()` 恒 false → `agent/request-error` 直接放行：六个回合全以 429 `RATE_LIMIT` 终止，每次靠用户「继续」并手动切 A/B；台账 `failovers: 0`，故障转移与 0.7.3 的额度窗口订时一次都没触发。
  - `isBootstrapPrompt(prompt, marker)`（新导出）：默认 marker 下同时接受去掉方括号的同词拼写 `【DSH RELAY BOOTSTRAP`（其后须为 `】` / `·` / 空白 / 结尾；`BOOTSTRAP-FORGED`、`BOOTSTRAPPING` 不算）；自定义 marker 不继承。`bootstrapMessageOf`、`isBootstrapSession`、回填的 `bootstrap_seen`、`scheduledPrompt` 的批量分支全部走它；`scheduledPrompt(text, marker)` 新增第二参数并透传配置 marker——顺带修了一个预存缺口：自定义 marker 的 bootstrap 若与其他 reminder 同批投递，此前会被拼进正文而漏掉。
  - `bootstrapInfo()` 按**标签是否存在**决定分支（显式写出的非法标签不会被别处的散文绑定顶替）；两个标签都无时读散文绑定，且全文恰一处（诱饵在前、两处并存都判 null）。摘要严格度不变（恰 64 位、第 65 位 hex 即无效、大写归一）；handoff 文件、审批记录、复核回执照旧逐项核对——**放宽的只是写法，不是证据**。
  - 真实 prompt 回放：`isBootstrapPrompt` → true，`bootstrapInfo` → 被绑定的 handoff 与 sha，`evaluateBootstrap` → grant。

### 边界（已逐条由复核方探针验证）

- 自动提权仍要求 `source.kind === 'schedule'`；`isBootstrapSession` 仍要求 schedule 来源 + marker + `verifyBootstrap !== null`；粘贴的 user 消息两种拼写都不算投递。
- 真实 prompt 把摘要换成另一个 64 位 hex → deny；文件 sha / 审批记录 / 回执校验无绕过。
- 单条 `reminder_prompt_json` 的解码路径与旧 `trimStart().startsWith(marker)` 完全等价。

### 升级注意

- **行为变化**：以 `【DSH RELAY BOOTSTRAP · …】` 开头或用散文绑定 handoff 的 schedule 投递，现在会被认作 bootstrap：turn 1 / step 1 走自动提权门禁（此前这类会话只能靠工作区路径规则提权），之后进入故障转移与额度窗口订时（此前一次都不触发）。
- 修复对**已存在**的会话生效需重新加载插件 / 重启 DSH，且该会话要在**下一次路由失败时**才会被认出；插件不会主动对闲置会话重放。
- 回填对新拼写同样生效，历史会话的 `bootstrap_seen` 会在下次回填补上。
- 安装：`plugin_manager install_bundle @joypatmos/dsh-session-relay@0.7.4`，然后重启 DSH；继续用 `link:` 指向本仓库时同样需要重启（或重新加载插件）。

### 复核与检查

- K3.1-pro 代码复核（`kimi-a/k3.1-pro`，effort high）：四轮，R1 `NEEDS_FIX`（P0 0 / P1 2 / P2 3）→ R2 `NEEDS_FIX`（P2 1，README）→ R3 `NEEDS_FIX`（P2 1，测试源码补丁残留）→ **R4 `READY`（P0 0 / P1 0 / P2 0）**。R1 的五条逐条关闭并各加回归：标签存在性、batch 内自定义 marker、多散文绑定、ALT 边界、表述修正。
- `npm test`：410 tests / 409 pass / 1 fail（既有 hygiene 基线：8 条宿主路径发现全在未跟踪交接材料，不进包）。
- 发布包 26 文件 / 254,858 字节，hygiene 0 findings，无 install lifecycle 脚本。
