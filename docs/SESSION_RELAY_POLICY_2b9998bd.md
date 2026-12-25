# 会话接力政策（dsh-session-relay 工作区）

> **适用**：cwd 命中本仓库（插件工作区规则 `dsh-session-relay`）的所有 lead 会话。
> **性质**：`relay_due` 提醒指向本文；机制细节以 README 的「会话接力」章节与 `docs/DETAIL.md` 为准，
> 本文只写本工作区的执行口径与用户常设授权（含 2026-12-14 指令）。

## 1. 阈值

| 线 | 值 | 动作 |
|---|---|---|
| 软线 | 430k tokens | 只提示，不强制 |
| 硬线 | 450k tokens | 立即停止扩大工作，起草自足 handoff |
| 紧急线 | 480k tokens | 本步只做交接 |

- 锚点：glm-5.4 原生窗口 1M，智谱建议编码场景客户端窗口取 512k；三条线均压在 512k 内（硬线 88%、紧急线 94%），
  面板「上下文窗口」栏填 `512000` 以得到正确占比与「硬线 > 90%」警戒。2026-12-15 随 lead 从 deepseek-v4.1-flash（180k/220k/250k）切换而调整。
- 不得用上下文压缩代替接力；交接发生在「步骤之间」。
- **禁止压缩（用户 2026-12-22 指令）**：会话接力工作区范围内的所有 session 都不允许压缩，只允许 handoff。
  插件 0.7.5 起以 `compaction.block`（默认开启）在压缩引擎入口拦下 DSH 的三条自动压缩路径（步间压力 / 模型切换 / 溢出恢复），
  命中工作区的会话保留完整上下文到接力线并写 handoff；只拦 DSH 真正要压缩的那一次（复算后端同式阈值，未到线原样放行），
  每次拦截记台账 `compaction_blocked`。接力线按目标模型的消息预算减余量封顶（glm-5.4 下 `relay_due` 实际在 380,928 触发）。
  手动 `/compact` 不拦（用户亲手的逃生口）。
  动机：`session-9db56b9c…` 在 381k 被 DSH 自动压缩（其阈值 380,928 低于软线 430k），压力落回 136k，硬线从未到达。
- 压力以 `relay_status` / usage 实测为准；无实测时按最近一次保守估计，并在 handoff 注明。

## 2. 接力流程

1. **handoff**：写到 `docs/relay/HANDOFF_<YYYYMMDD_HHMM>_<session8>.md`，自足（新会话只读 handoff 与被引用文件即可继续），
   含冻结事实与 sha、测试与证据、唯一第一件事、授权边界、禁止事项。
2. **复核**：交 k3.1-pro（`relay_reviewers(action=pick)` 选定，只读子代理）；回执末尾必须有 ```yaml 代码块
   （`verdict: READY` / `p0: 0`），并给出被审 handoff 的完整 sha256。
3. **审批记录**：`.approval.json` 绑定 handoff 的 sha256，含 `review_file` 与完整 `review_sha256`；缺一不可。
4. **最多 3 轮复核**；3 轮仍 `P0>0` → `WAIT_USER`，不自动开新会话，列 2–4 个选项交用户裁决。
5. **开启新会话**：approve + bootstrap 后先调 `relay_handoff_check`（可传 `rrule` 让其预检 DTSTART，必须 `ok=true`）→ 优先原样复制返回的 `suggested_rrule`（`+1min` 政策，默认实现为 `suggested_rrule` 的 `now+2min`；本地时区 TZID 或回退 UTC `Z`，年份已核对；仅当无法调用预检工具时用 `date '+%Y%m%dT%H%M%S'` 程序生成含秒 DTSTART 并核对年份=当前年份）→ `schedule_create(target=new_once)` 自动开启；旧会话转只读。TZID 形式合法；`not_future` = 规则没有未来出现，先查年份/日期，严禁归因 TZID 形式（历史 TZID 任务全部正常投递）。

## 3. 新会话一律自动开启（用户 2026-12-14 指令）

- **唯一常规方式**：`schedule_create(target=new_once)` 投递带 `[DSH-RELAY-BOOTSTRAP]` 的 bootstrap；
  新会话首个 `agent/pre-step` 满足门禁时自动获得 `danger-full-access`（sandbox `danger-full-access` + approval `never`）。
- **禁止**（常规路径）：要求用户手动新建/开启会话、手动切 Full access、手动粘贴 bootstrap；
  也禁止把「手动开新会话」写成 `ask_user_question` 的选项。
- **唯一例外**：门禁拒绝且无法自动修复，或插件未安装/未生效时，才允许只读报告并请用户在知情下决定重装/重启或手工授权；
  这属故障恢复，不得作为常规接力路径或默认选项。
- **自动开启失败**：先重试一次——重新调 `relay_handoff_check`（可传 `rrule`）取新的 `suggested_rrule` 原样排程，不自行放大余量（不把 +2min 改成 +12min/+13min）；仍失败则本会话只读，报告失败原因与可执行的重试参数（附最新 `suggested_rrule`）并停止。
  这是工具故障，不属常规路径；不得因此改回让用户手动开。TZID 形式合法；`not_future` = 无未来出现，先查年份。
- **`WAIT_USER` 恢复**：用户答复后若本会话仍可用则继续；否则按同一机制自动开新会话，
  bootstrap 里带上待决项与用户答复。

## 4. 模型路由（lead）

| 优先级 | 路由 | 思考档 |
|---|---|---|
| A（首选） | `智谱-glm-a` / `glm-5.4` | high |
| B | `智谱-glm-b` / `glm-5.4` | high |

- 2026-12-15 起 lead 由 `ollama` / `deepseek-v4.1-flash` 切换为 glm-5.4；切换用 `relay_route`（默认只接受上表各组），
  并在 handoff / 台账登记实际路由与切换原因。
- 路由链与选择策略在插件设置「Lead 指挥链」配置（当前 `lead.strategy` = `availability`，自动选择可用候选）；默认候选与上表一致，
  改动只影响本机插件，不改变本政策的执行口径。
- 不得用低档思考省成本。

## 5. 分工（用户 2026-12-14 指令）

- **lead**：拆解、指挥、验收、收口；不包办主力实现。
- **执行**：智谱 glm-5.4（`智谱-glm-a` 优先，`智谱-glm-b` 备用），用 `subagent` 显式指定 provider / model。
  候选默认值同上，可在插件设置「干活模型（Worker）」修改或关闭；`relay_worker(action=pick)` 只做目录探测，不创建子代理。
- **复核**：k3.1-pro（`kimi-a` / `kimi-b` / `kimi-c`，只读），复核代码、文档与接力包；
  P0 未清不得封包或发布。
- 复核结论以回执 yaml 为准；lead 不得替复核方放行。

## 6. 发布门禁

`git push`、`git tag`、GitHub Release、`npm publish`、修改 profile 安装或权限，每次单独请示用户；
未经明确同意不得执行。

## 7. 终止条件

- **COMPLETE**：任务完成并记录证据；不接力。
- **WAIT_USER**：需要用户裁决（范围、预算、放行、跨阶段取舍）；不接力，列 2–4 个选项问用户。
- **BLOCKED**：外部硬阻塞；报告阻塞点与恢复条件。
