## 0.7.3 — 额度全部打满时订时等待最早恢复的账号，到点自动切回并继续

### 新增

- **订时等待额度恢复**：环形探测一圈后所有候选都在限额里时，不再停在终端等用户。额度类失败（`QUOTA` / `ACCOUNT_QUOTA` / `RATE_LIMIT` / `HTTP_429` / `HTTP_402`，或消息含 quota / rate limit / 使用上限 / 限额 / 余额 / balance / credit）会把该路由记为「已关闭」（进程内、所有会话共享），冷却期内环形转移跳过它。失败说明里写了重置时刻的会解析出来：结构化 `retryAfter`（秒 / HTTP 日期）、消息里的墙上时钟（`2026-12-17 12:07:48`，智谱写法，按宿主本地时区读）、相对提示（`try again in 20s` / `1.5m` / `2m30s`）；过期、超过 24h（周限额）或不合用的当作未知。
- **到点自动切回并续跑**：一圈都不可切且至少一条写明重置时，给会话订时到**最早**的重置 + 30s（最长 8 小时），记台账 `failover_scheduled`（`meta.at` / `resetAt` / `waitMs` / `rearmed` / `seq` / `exhausted` / `fromProvider` / `fromModel`）；到点按**当前** Lead 链重新解析目标（等待期间被删除 / 禁用的候选不再选中，effort 取当前配置），切过去并把「等待结束」通知交给 `whenIdle()` 续跑，记 `failover_resume`（`meta.trigger: timer`，不计入切换次数）。
- 台账新增「等待额度恢复」/「Quota wait scheduled」类型、筛选与详情（中英同步）；`failover_resume` 的 `meta.trigger` 新增 `timer`。
- 导出：`isQuotaFailure` / `parseResetAt` / `RESET_AT_PARSE_HORIZON_MS` / `buildQuotaResumeMessage`（`src/protocol.js`），`QUOTA_RESUME_BUFFER_MS` / `QUOTA_RESUME_MAX_WAIT_MS`（`index.js`）；`mount()` 接受可注入的 `setTimeout` / `clearTimeout`。

### 修复

- 已知关闭的额度窗口在冷却期内不再被环形转移重选（此前 B 刚 429、A 也 429 时会立刻切回 B 再撞一次）。
- 续跑通知回填按同一 key 记 `failover_resume`，不再伪增一次 `failover`。

### 边界（已逐条由复核方探针验证）

- 后到的更早重置会提前订时（记新行 `rearmed: true`），更晚的不动；同一时刻并列时优先链首，刚失败的那条只在它严格更早时才等。
- 订时续跑每会话每挂载最多 `maxFailovers` 次，用完留给用户。
- 到点时会话必须仍停在等待前的失败路由或订时目标上；用户中途切到其他任何路由（含链内第三条）则不切换、不续跑（告警）。切到目标路由则到点等价 no-op 再 select 并发一条续跑通知（路由不会切错）。台账持久化等待前的失败路由，重挂载后守卫依旧成立。
- 等待期间用户停止该会话任一回合即取消订时（台账 `meta.cancelled: user-stop`）；到点后通知尚在等 `whenIdle()` 时停止，通知不投递、不 park；旧一代的 idle 回调按 generation 核对，既不投递也不碰新一代的订时。
- 配置 resync（即使 `autoBackfill=false`）不再误清订时；挂载释放清掉全部订时；重新挂载从台账找回仍在等待、会话仍活、其后无切换 / 续跑 / 取消的订时重新装上。
- 重置时刻只在失败消息说了时才解析；墙上时钟按宿主本地时区读。到点若仍限额，按普通切换再走一圈（受 `maxFailovers` 与订时续跑上限约束）。

### 升级注意

- **行为变化**：所有候选都在限额里且至少一条写明重置时，bootstrap 会话会在最早重置 + 30s 后自动切到那条路由并开启下一回合（消耗该账号额度），不再等用户输入；不想这样就取消「额度耗尽自动切换」，或把 `maxFailovers` 设为 0。
- `failover_scheduled` 行仅实时（不进回填），重挂载靠它重装订时。
- 安装：`plugin_manager install_bundle @joypatmos/dsh-session-relay@0.7.3`，然后重启 DSH；继续用 `link:` 指向本仓库时同样需要重启（或重新加载插件）。

### 复核与检查

- K3.1-pro 代码复核（`kimi-a/k3.1-pro`，effort high）：七轮，R1 `CHANGES_REQUESTED`（P0 2 / P1 3 / P2 1）→ R7 `READY`（P0 0 / P1 0 / P2 0）。逐轮闭合：接管守卫台账持久化、到点重校验链、用户停止取消（含到点后待投递与 reject 路径）、到点通知 generation 跟踪、回填计为 resume、resync 不清订时、取消键跨重挂载唯一、文案修正。
- `npm test`：404 tests / 403 pass / 1 fail（既有 hygiene 基线：8 条宿主路径发现全在未跟踪交接材料，不进包）；failover 59/59；client 72/72。CHANGELOG 列出的 18 组变异探针全部被对应用例捕获（另有一组旧式时钟键变异在修后不可达，0 失败，复核方已接受）。
- 发布包 26 文件 / 249,782 字节，hygiene 0 findings。
