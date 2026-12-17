## 0.7.2 — 链尾不再是死路：额度耗尽自动切换环形回到链首

上一个 GitHub Release 是 0.6.0；本页合并 0.7.0 / 0.7.1 / 0.7.2 三版（0.7.1 未单独发 npm）。

### 修复

- **0.7.2 故障转移环形回到链首**：bootstrap 会话若正停在 Lead 链的**最后一条**路由上，它失败时此前后面没有候选，`target === null` 直接保持终端——「额度耗尽自动切换」看起来像没生效（线上：会话停在 `智谱-glm-b`，B 返回 429 `RATE_LIMIT` 5 小时上限，A 已恢复，台账 `failovers: 0`）。现在从失败路由向后找，找不到就环形回到链首继续找：失败 model 已知时按 provider + model 排除刚失败的那条（含同 provider/model 换 id 重复的候选）；model 不可知时按 provider 回退到该 provider 的首个候选再向后找，并在台账记 `fromModelKnown: false`。目录不可见的候选照旧跳过，`failover` 事件新增 `meta.wrap`。`maxFailovers`（默认 2）仍是每会话总上限，两条都耗尽的路由来回切到上限即停。
- **0.7.1 路由切换后自动继续，不再卡住**：0.7.0 在失败回合内 `followup()` 的通知叫不醒正在运行的驱动，会话停在失败路由上直到用户再输入。现在通知等待 `agent.whenIdle()`，失败回合一关闭就开启下一回合并记 `failover_resume`；`agent/created` 与插件挂载时各扫一次，把仍停在收件箱里的本插件通知重新排队。
- **0.7.1 `relay-meta` 保留 Unicode provider**：`智谱-glm-a` 不再被写成 `-glm-a`。
- **0.7.0 探测按钮**：Lead / 干活模型 / 复核方三张卡片可「探测」当前（含未保存）候选的目录可见性；`relay_*` 工具仍只读已保存配置。

### 新增

- **0.7.2 「额度耗尽自动切换」勾选框**：`availability` / `round-robin` 下显示，默认勾选，与「高级」里的「路由失败时自动切换」是同一个开关（`autoFailover`）。
- **0.7.1 事件类型 `failover_resume`**（仅实时）：切换后通知已交给 `followup()` 一次即记一条，`meta.trigger` 为 `idle` / `created` / `mount`。
- **0.7.0 只读接口 `POST /probe-routes`**。

### 升级注意

- **行为变化（0.7.2）**：停在链尾的 bootstrap 会话遇到额度 / 限流 / 鉴权 / 传输 / 5xx 时，若链上别的候选目录可见，会自动切到它（包括链首）并自动续跑；此前保持终端等用户手动 `relay_route` 切回。
- **行为变化（0.7.1）**：bootstrap 会话在路由故障转移后会自动开启下一回合并消耗新路由额度；用户在失败回合里按下停止则不续跑；插件重新加载或 DSH 重启后，此前卡住且仍开着的会话会自动续跑一次。
- 台账 `failover` 事件新增 `meta.resume` / `meta.wrap`；旧版本读取含这些字段的台账时忽略未知字段。回滚到 0.7.0 时旧版本会把 `failover_resume` 行当作未知类型丢弃。
- 安装：`plugin_manager install_bundle @joypatmos/dsh-session-relay@0.7.2`，然后重启 DSH；继续用 `link:` 指向本仓库时同样需要重启（或重新加载插件）。

### 复核与检查

- K3.1-pro 代码复核（`kimi-a/k3.1-pro`，effort high）：R1 + R2 READY，P0 0 / P1 0 / P2 1（按会话「最近失败」冷却，记入 Backlog）。
- 完整套件 `npm test`：381 tests / 380 pass / 1 fail（既有 hygiene 基线：8 条宿主路径发现全部落在未跟踪、受审批 sha 绑定的交接材料，不进包）；failover 套件 37/37。变异验证：环形改回只向后 → 5 条失败；`meta.wrap` 恒真 → 2 条失败；去掉「不重选失败路由」→ 1 条失败。
- 发布包 26 文件 / 236,219 字节，hygiene 0 findings。
