# dsh-session-relay

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%5E22.15%20%7C%7C%20%3E%3D24-339933.svg)](package.json)

**中文** | [English](README.en.md)

一个 DeepSeek Harness（DSH）插件：上下文压力达到阈值时，提醒模型把当前会话「接力」到新会话，
并把生效范围、三条阈值与复核方候选做成可配置项，配一个带统计与台账的侧边栏面板。

- **守卫**：达到硬线时注入一条接力提醒；bootstrap 会话经 handoff、审批记录与复核回执的 sha256 绑定校验后
  自动授予完全访问，宿主授权文件里列出的工作区路径也可直接授予；路由失败时按 A → B → C 做有界故障转移，切换后自动继续。
- **一切可调**：生效工作区（路径前缀 / `project.yaml` 项目标记）、软线 / 硬线 / 紧急线、复核方候选与选择策略。
  保存后热生效，不用重启。
- **有据可查**：按日 / 会话 / 工作区 / 复核方的统计、事件台账、HANDOFF 文件台账，
  并能回填已有会话日志（含多帧 zstd 压缩日志）。
- **不越界**：只读本机数据，不记录对话正文与密钥，不发起模型推理调用，不修改工作区文件。

## 目录

- [功能](#功能)
- [安装](#安装)
- [快速开始](#快速开始)
- [工作原理](#工作原理)
- [配置](#配置)
- [HTTP 接口](#http-接口)
- [统计口径](#统计口径)
- [安全与隐私](#安全与隐私)
- [已知限制与 Backlog](#已知限制与-backlog)
- [从 0.4.0 升级](#从-040-升级)
- [从 0.3.2 升级](#从-032-升级)
- [从 0.3.1 升级](#从-031-升级)
- [从 0.3.0 升级](#从-030-升级)
- [从 0.4.2 之前的版本升级](#从-042-之前的版本升级包名改为带-scope)
- [从 0.1.0 迁移](#从-010-迁移)
- [开发](#开发)
- [许可](#许可)

## 功能

| 能力 | 说明 |
| --- | --- |
| 工作区规则 | 两种匹配方式：绝对路径前缀、`project.yaml` 的项目标记。0–20 条，按顺序匹配，保存即生效；路径可在宿主授权文件里获得「完全权限」（只读） |
| 决策交互约束 | 命中工作区的会话默认每回合首步注入约束（独立 `source.kind`），要求拍板事项调用 `ask_user_question` 给 2–4 个选项；回合终态不是规范化完成句「已完成，无需决策」时至多尝试催办一次，成功记 `decision_nudge` |
| 三条阈值 | 软线 / 硬线 / 紧急线均可调（默认 430k / 450k / 480k），前后端双重校验 |
| 禁止压缩 | 命中工作区的会话不再被 DSH 自动压缩（步间压力 / 模型切换 / 溢出恢复三条路径全部拦下），完整上下文保留到接力线并写 handoff；每次拦截记 `compaction_blocked`；手动 `/compact` 仍可用 |
| 复核方候选 | 多选、排序、自定义 provider/model；策略「任意已注册（自动探测）」或「固定优先级」；「链外复核方拒绝提权」开关（默认开）把审批门禁绑到已启用候选 |
| Lead 指挥链 | 继承 / 锁定 / 可用性 / 轮询四种策略；候选顺序即故障转移顺序，每条路由自带思考强度；命中工作区的非子代理会话每会话自动选择一次（失败不重试） |
| 干活模型（worker） | 默认开启：`relay_due` 写入分工行，建议把主实现交给目录可见的账号；`relay_worker` 只读探测，绝不创建子代理 |
| 面板 | 侧边栏「会话接力」：概览 / 统计 / 设置 / 台账四个页签，中英双语，跟随亮暗主题 |
| 检查更新 | 设置页的只读按钮：检查 GitHub 最新 Release，只展示、不下载；唯一的按需联网功能 |
| 统计 | 按日、按会话、按工作区、按复核方；CSV / JSON 导出 |
| 历史回填 | 读取 DSH 会话日志补齐历史，支持多帧 zstd；启动后自动执行，也可手动触发 |
| Agent 工具 | `relay_status`、`relay_route`、`relay_stats`、`relay_reviewers`、`relay_handoff_check`、`relay_lead`、`relay_worker` |

### 工作区规则

一条会话是否「参与接力」由它的工作目录（cwd）决定：

- **路径前缀**（`match: path`）：cwd 位于某个绝对路径之下即命中（含子目录）。
  判定用 `path.relative`，所以 `<workspace-root>/foo` 不会误命中 `<workspace-root>/foobar`。
- **项目标记**（`match: project-id`）：从 cwd 逐级向上查找 `project.yaml`，
  其中有独占一行的 `id: <project-id>` 即命中，命中的目录作为项目根。项目放在哪里都行，配置里不必出现绝对路径。

**0.3.1 起默认没有任何工作区规则**：先在「设置 → 工作区规则」里添加一条路径规则或项目标记规则，
否则不会有会话被监控。0.2.x / 0.3.0 内置过一条项目标记示例规则，依赖它的用户升级后需要自行补一条（见
[从 0.3.0 升级](#从-030-升级)）。

```yaml
# <workspace-root>/project.yaml
project:
  id: my-project
```

规则按顺序匹配：先看路径规则，再看项目标记；最近的祖先目录优先，同一目录下以规则顺序为准。
没有命中任何规则的会话不受插件影响，只会出现在设置页「从最近会话添加」的下拉候选里。

#### 「完全权限」（宿主授权文件）

完全权限**不是配置项**：`workspaces[].fullAccess` 不会从面板或 `POST /config` 接收，写了也会作为未知字段丢弃并告警。
授权只来自宿主侧一个只读文件：

```json
// $DSH_HOME/session-relay/full-access.json     默认 ~/.dsh/session-relay/full-access.json
{
  "version": 1,
  "paths": ["/absolute/path/of/a/trusted/workspace"]
}
```

文件由你在宿主侧创建，`chmod 600`，属主为当前用户；插件只读，从不创建或修改它。`paths` 里的**绝对路径**与某条
`match: path` 规则的 `path` 完全一致时，cwd 命中该规则的**非子代理**会话会在**下一个 step 开始时**被切到
`danger-full-access`——这是你为一个可信目录给出的常设授权，不需要 bootstrap 提示词，也不走审批门禁。约束：

- 只有 `path` 规则可以授权；`project-id` 规则永远不授权（它的 `project.yaml` 在工作区内可写，不能作为凭据）。
- **精确匹配**：授权的是规则自己的 `path`，不是它的父目录或子目录。
- 只对非子代理会话生效（不受 `excludeSubagents` 影响）；`enabled` 关闭时整个守卫短路，同样不授予。
- 同一次插件挂载内每个会话至多提权一次；会话已经是 `danger-full-access` 时只做标记，不重复记事件。
- **不回滚**：从文件移除路径只阻止之后的授予，已经提权的会话保持不变（需要时在宿主里手工调低）。
- 只切换权限预设：不注入消息，也不会让该会话获得 bootstrap 会话的路由故障转移。
- 工作目录包含授权文件的会话不会被提权：它可能自己写得了这份文件。
- 文件缺失 = 没有授权（正常状态）。非普通文件、符号链接、group/other 可访问、非当前用户属主、超大、JSON 或字段非法
  都 fail closed：不授予任何路径，设置页显示错误码。
- 修改文件后**下一个 step 生效**，不需要重载插件；设置页只展示状态与指引，不能修改文件。

> **这是不经审批门禁的提权路径，只对可信目录启用。** 此后凡是 cwd 落在该路径（含子目录）下的非子代理会话都以完全权限运行，
> 插件不再逐个判断它是否值得信任。详见[安全与隐私](#安全与隐私)。

### 决策交互约束（decision gate）

命中工作区规则的会话默认开启两段式决策交互约束（可在「设置 → 高级」分别调整 `decision.enabled` 与 `decision.enforce`，默认全开）：

1. **每回合首步注入规则（`agent/pre-step`）**：在每个回合首次见到该会话时（含插件在回合中途挂载时首次见到 `step > 1`），向本步追加一条 `[DSH-RELAY-DECISION]` 规则消息，要求凡需要用户拍板的事项必须调用 `ask_user_question` 给出 2–4 个选项，不得只在正文列出选项后结束回合；若确已完成或用户已明确停止，则显式回复「已完成，无需决策」。`compaction.block` 开启时规则还带第 5 条「禁止上下文压缩」：本工作区的会话不允许压缩，只允许到接力线后写 handoff，不得用摘要 / 子代理代记 / 删减历史等方式变相压缩（守卫关闭时该条不出现；开启但当前尚未包住引擎时写「拦截器正在自动重接」，既不宣称「已被插件拦截」也不归咎于宿主未接入引擎）。
2. **回合末终态催办（`agent/turn-stopping`）**：当 `decision.enforce` 开启、本回合即将结束时，从 `session.seq - 1` 向前扫描至 `turn/start` 或 `0`（安全上限 20,000 条事件），找到本回合最新一条 `assistant/message` 并读取其正文。只有规范化后的正文**恰好**是「已完成，无需决策」才免催；其他文本、含工具调用的消息、没有 assistant 消息的 turn 都通过 `agent.steer` 至多尝试催办一次，成功时在事件台账记一条 `decision_nudge`（key `decision_nudge#<sessionId>#<turn>`）。

关键约束与边界：

- **只校验终态，历史提问不再免疫**：本回合较早已经调用过 `ask_user_question`，不会让之后的普通文本收尾免催；判定只看当前 turn 最新一条 assistant 正文（0.4.0 的事故形态因此会得到一次催办）。
- **精确完成句**：固定常量「已完成，无需决策」，只匹配整个规范化正文（忽略所有空白与结尾的 `。．.!！`）。把该句埋在长总结、额外说明或选项正文里都不算合规；半角逗号等变体也不算。
- **接力/续作一律自动开新会话**：用 `schedule_create(target=new_once)` 自动开启下一会话，禁止要求用户手动新建/开启会话，也不得把「手动开新会话」写进 `ask_user_question` 选项；`relay_due` 交接第 4/5 步同此。
- **独立 `source.kind`**：规则与催办消息使用 `session-relay-decision`（`form: 'notice'`），绝不复用 `session-relay`，不会污染「已注入」判定，也不压制 `relay_due`。
- **同挂载快速去重 + 跨挂载/淘汰幂等**：同一挂载内由两张 5,000 条上限的 per-session Map 快速去重（超出后按顺序淘汰最旧条目）；跨重挂载或 Map 淘汰后，动作前会再查会话面的 `relay-meta` 标记（`decision_rule` / `decision_nudge` + 同 turn），已有则同步 Map 并跳过，不再重复注入或催办。
- **至多一次尝试**：判定为需要催办后即记录本回合已尝试；`agent.steer` 缺失或抛错只写告警日志、同回合不重试、不记台账。
- **安全扫描上限（只可能漏催、不会误催）**：若事件读取异常、扫描范围内有空洞、`session.seq` 不可用或在到达 `turn/start` 前触及 20,000 条安全上限，均判为未知并告警跳过（不 `steer`、不记台账、不消耗本回合的尝试标记）。
- **纯问答回合也至多尝试一次**：开启 `decision.enforce` 时，没有以精确完成句收尾的纯问答回合在回合末会被尝试催办一次；模型回复一行「已完成，无需决策」后结束。因此不保证一定出现这次确认。不需要催办时可关闭 `decision.enforce`（仅保留规则注入），或关闭 `decision.enabled` 整体停用。
- **仍是 best-effort，不是硬门禁**：`decision.enforce` 是提示词加每回合至多一次 `agent.steer`，不能阻止 `turn/end`；模型收到催办后仍可能再次输出长文本，也不能保证它一定给出合规终态。
- **防御式与作用域一致**：`enabled` 关闭、未命中工作区、被排除的子代理或已中止的回合不触发；任何异常均只写告警日志、不中断 step 或 turn。

### 三条阈值

| 线 | 默认 | 作用 |
| --- | --- | --- |
| 软线 `softThresholdTokens` | 430,000 | 只用于 `relay_status` 的 `state`（显示为 `SOFT`），不产生事件与统计 |
| 硬线 `thresholdTokens` | 450,000 | 达到即注入接力提醒，记一次「接力触发」 |
| 紧急线 `emergencyThresholdTokens` | 480,000 | 达到时提醒改用紧急措辞 |

约束：`软线 < 硬线 < 紧急线`，均为 1000 的倍数。设置页里拖动滑杆时相邻的线会自动让位，
直接输入的数字由行内提示校验，保存时主机再校验一次。页面上的「上下文窗口」只用来算占比与
「硬线超过窗口 90%」的提醒，不会保存。

### 禁止压缩（no-compaction guard）

DSH 自带的 `dsh-compaction-basic` 会在每个步间检查压力，达到它自己的阈值就自动把历史压成摘要。
这个阈值是 `min(contextWindow × thresholdRatio, contextWindow − 输出预留 − headroomTokens)`，
默认 `thresholdRatio 0.8` / `headroomTokens 65536`：glm-5.4 适配器 `contextWindow: 512000` /
`maxTokens: 65536` 下它是 **380,928**——比本插件的软线 430k 还低 49k。结果是会话一到 ~381k 就被压缩、
压力落回 ~136k，硬线 450k 永远到不了，`relay_due` 一次都不会注入（2026-12-22 线上 `session-9db56b9c…`
正是如此）。政策里的「不得用上下文压缩代替接力」此前只是对 lead 的要求，机器层面没有拦截。

`compaction.block`（默认开启）补上这一层：命中工作区的非子代理会话，DSH 的三条自动压缩路径全部被拦下——
步间压力（`compactIfNeeded('pressure')`）、供应商拒绝后的溢出恢复（`'context-overflow'`，连同它内部的
tool-result 剪枝）、以及 `agent/pre-step` 在路由切换时直接调用的 `compactPressure`（路由故障转移 A → B 就是
这样的切换）。被拦的调用对 DSH 表现为「无需压缩」，步与切换照常进行；会话保留完整上下文继续工作，
到接力线注入 `relay_due`，由 lead 写 handoff。其它工作区的会话、被排除的子代理、以及 `compaction.block: false`
或插件禁用时，一切如旧。

**守卫只拦 DSH 真正要压缩的那一次**：DSH 每一步都无条件询问压力入口、每次切换都无条件询问 `compactPressure`，
「压力是否到线」的判断在原方法内部。包装器复算后端自己的阈值算术（`engine.config` 的 `thresholdRatio` /
`headroomTokens`，含按路由的 `modelPolicies` 覆盖，缺省 0.8 / 65536；`resolveModelInfo` 的窗口与 `defaultMaxTokens`；
请求头的 `maxTokens` → `floor(min(窗口 × 比例, 窗口 − 输出预留 − headroom))`），并与后端比较**同一个量**——
`tokenMeter.measure(session, header).totalTokens`（上次请求的用量加本步新增的 surface，而非上一次 prompt 的滞后数字）：
未到后端阈值时原样放行、让 DSH 自己答 `null`、不记台账；到了才答 `null` 并记一条（带 `meta.threshold` / `meta.measured`）。溢出由供应商拒绝为证，直接拦并记。模型容量读不到时
fail-closed（照拦照记，`meta.threshold` 缺省）。

**接力线按模型消息预算封顶**：禁止压缩后硬线之上再没有溢出恢复，而默认硬线 450k / 紧急线 480k 都高于
glm-5.4 的消息预算 446,464（512k − 65,536 输出预留）——若供应商按「prompt + max_tokens ≤ 窗口」拒绝请求
（DSH 自己的阈值正是按此前提算的），会话在 ~446k 就会被拒绝，而 `relay_due` 要到 450k 才注入。`compaction.block`
开启时守卫用同式读出**目标模型**（本步 `modelSelection`，无切换则为持久化路由）的预算，`relay_due` 在 `min(硬线, 预算 − 余量)` 触发——余量默认 65,536（与后端自己的 headroom 同量级，glm-5.4 下生效线即 380,928），因为 `measure` 量的是上一步结束时的 surface，不含本步输入与通知本身，不留余量则带 handoff 的那次请求自己就会超窗（复核 K3.2 P1-1 / P1-2）；判定量是 `measure` 的下次请求预计量，通知里多一段「已按预算留出余量提前触发，溢出恢复不可用，
本步只做交接」；`relay_status.budget` / `/state.budget` 报出 `{ budget, reserve, line, over }`（仅在确有封顶时，否则为 `null`）。要让台账里的 `thresholdTokens`
与实际触发线一致，建议把三条线整体下移到**封顶线 380,928 之下**（例如软 320k / 硬 350k / 紧急 370k——旧的「380k / 400k / 430k」建议已失效：硬线 400k 仍会被封顶到 380,928，与软线只差 928 tokens），或把该模型的 `maxTokens` 降到 32768（预算 479,232、封顶线 413,696）。余量覆盖通知本身（约 1–2k tokens）、每回合规则与常规单步输入，**不覆盖单步超过 65k tokens 的超大输入**（一次粘贴超大日志 / 多张大图）——那一步仍可能先于 `relay_due` 超窗；遇此走更大窗口的路由，或手动 `/compact` 后交接。

- **引擎按 preset 隔离解析、按实例包装**：DSH Web 组合在宿主平面禁用了宿主级 `compaction-basic`（插件管理器 `include:compaction-basic enabled:false`），
  而把压缩栈挂在每个 agent preset 分组内并用 `isolate: { compaction: true }` 隔离——所以宿主 `ctx.get('compaction')` 为 `undefined`、宿主 `ctx.inject(['compaction'])`
  永远停在 `pending`；而且 agent 的 `agent.ctx` 是通过 dsh-scope 父键（`bindScopeParent`）挂到 preset 代的、并非 cordis isolate 继承子上下文，
  所以 `agent.ctx.get('compaction')` 也拿不到。守卫在每次 `agent/pre-step` 与 `agent/request-error` 的 **prepend 自愈钩子**里按序解析
  （`resolveAgentEngine`）：(a) 首选 `agentPresets.serviceFor(agent, 'compaction')`（`dsh-agent-preset-registry` 按 `withinFiber` 沿 fiber 父链找 preset 子树内的服务实例；
  守卫接受提供方 fiber 为 ACTIVE（`state === 2`）、LOADING（`state === 1`）或状态非数值且至少有一个压缩方法的实例——LOADING 必然走向 ACTIVE 且构造器已注册引擎钩子，提前包装才能覆盖 ACTIVE 前的保护窗口；`0`/`3`/`4`/`5` 仍拒绝），(b) 回退 `agent.ctx.get('compaction', false)`（供 agent 上下文直接继承 realm 的宿主），
  (c) 再回退宿主 `ctx.get('compaction', false)`（宿主钩子 `ctx.inject` / `internal/service` 也保留）。每个**在役 generation 各有一份引擎实例**，由绑定该 generation 的全体 agent 共享（不是每 agent 一份）；preset 重新注册会产生新的 generation，旧 generation 在仍有用户（`users > 0`）期间保留不 dispose，因此**同一 preset 可有多代实例并存并各自保持包装**，只有域内 compaction 插件在同一 generation 内重载才会换掉该 generation 的实例。包装按实例记账（`WeakMap` `wrapped` + 实例集合 `liveInstances`/`liveWraps`），每个已包装的实例各包一份、互不覆盖；
  规则第 5 条里的 `compactionEnforced` 按当前 agent 的实例是否已包好传入，不用全局布尔值。包装落在解开 `cordis.original` 的实例本身上，包住两个入口与汇点
  `compactRegion`；冻结实例拒包时告警一次并如实报 `engine: false`。`relay_status.compaction` 与 `/state` 的 `compaction` 报出 `{ block, engine, methods, engines, detail }`：
  `engine` 为 true 表示当前至少包着一个实例，`engines` 为已包装的引擎实例数，`detail.inject` 只反映宿主平面的注入回调（隔离 realm 下可一直为 `pending`）。
- **守卫自愈（self-heal）**：`ctx.inject` 子 fiber 回调一旦抛错，cordis 会把该子 fiber 永久标为 `FAILED` 而插件主 fiber 照常运行——
  因此守卫自带不依赖该子 fiber 的重接路径：注入回调本身永不向外抛错（异常只记 `detail.inject: 'threw'` 并告警）；
  订阅 `internal/service`（`compaction` 服务重载 / 出现即重包并记 `armed`、`trigger: 'internal/service'`，服务注销值 `undefined` 时标丢失原因
  `service-unset`）；并以 **prepend（`ctx.on(..., true)`）注册在最前面的只做自愈的监听器** 覆盖 `agent/pre-step` 与 `agent/request-error`——因为
  后端的 compaction-basic 先于本插件挂载，它自己的 `pre-step` 与上下文溢出恢复 `request-error` 监听器本来排在前面，只有把 `healCompactionGuard`
  **排在宿主监听器之前**（全程透明：不改 `payload` 或返回值，只调一次 `next()`，异常内部吞掉），才能在丢失后的第一步、在后端调用 `compactIfNeeded`
  之前把引擎重新包好；主监听器开头也保留一次内联 `healCompactionGuard`（已就位时是空操作）。`internal/service` 仍负责引擎重载时的重包。
  自愈优先经 `agentPresets.serviceFor(agent, 'compaction')`，再回退 `agent.ctx.get('compaction', false)`、宿主 `ctx.get('compaction', false)` 即时包裹尚未包装的引擎实例（`ensureCompactionWrap` 按实例判重、不注册 cordis effect，统一在 `dispose()` 还原全部 `liveWraps` 并记 `dispose`）。
  已就位时每步按提供方 fiber 状态维护实例（cordis 状态：0 PENDING、1 LOADING、2 ACTIVE、3 FAILED、4 DISPOSED、5 UNLOADING）：`healCompactionGuard` 开头先**清扫** `state` 为 **`0` / `3` / `4`** 的已包装实例——`3`/`4` 在 `_unload` 完成、`uid` 清空（DISPOSED）或 `_error` 置位（FAILED）后由 `_getState()` 给出，`0` 是卸载完成后 epoch 失活的 PENDING 态，三者监听器 disposer 均已执行——还原并遗忘、记 `lost`、原因 `service-disposed`（`meta.realm` 取 `record.realm`）。**`1` LOADING、`2` ACTIVE、`5` UNLOADING 一律不在这条清扫里处理**：`5` UNLOADING 期间 `_unload()` 还在逐个 `await` 执行 disposer，旧监听器可能仍在事件链上被触发，必须保持旧实例包装直到卸载完成（卸载完成后进入 `0`/`3`/`4` 自然被清扫）；`1` LOADING 期间引擎已构造并注册钩子，也已保持包装覆盖。随后做两层 `service-replaced` 替换：①**同 realm 自解析替换探测（不做跨实例身份记忆）**——对 `liveInstances` 中 `state` 为 **`2`（或非数值）** 的每个已包装实例 `inst`，在整体 try/catch 里以 `inst.ctx.get('compaction', false)`（`unwrapTraceable` 解包）探测其自身 realm 当前解析到的实例 `current`（`inst.ctx.get` 不存在或抛错视为无法判断、跳过）；若 `current` 是非 null 对象且 `!== inst`，`markLost('service-replaced', inst, record.realm)` 还原并遗忘旧实例。同 fiber `restart()` 重载时旧 O 与新 N 共享 `inst.ctx`，重载完成后 store 槽已指向 N → O 被退役、`engines` 不累加（若 N 冻结包不上，O 已退役，守卫如实 `engine: false`、`engines: 0`）；而多代 generation 并存时各自的 `inst.ctx` 在各自 `isolate('compaction')` 子树，`get` 返回各自实例自己 → 不动，`recompose`/重注册跨代永不误退役。只对 `2`（或非数值）探测，`1`/`5` 窗口一律不动旧实例。②**宿主平面单槽比对**——`realm === 'host'` 且 `hostTarget` 非空、与本次解析实例不同且仍在 `liveInstances` 时 `markLost('service-replaced', hostTarget, 'host')`（`markLost` 对已遗忘实例是 no-op，与自解析探测不会双写 `lost`），并在宿主已包装 / 新包装分支更新 `hostTarget`。清扫与探测都在解析之前执行，若退役使已包装集合归零（`lossOpen` 打开）随后再包上新实例，`healed` 按 `lossOpen` 口径 +1（仍有其他实例包装时不计）。`ensureCompactionWrap` 返回 `{ ok, reason }`，每次失败只带当次尝试自己的原因，宿主平面是否为空只写 `detail.host`，不再覆盖域内失败原因。
  丢失与重新就位都写 `compaction_guard` 台账行（`state` 为 `lost` / `armed` / `failed`，`meta.realm` 取 `preset` / `agent` / `host`：`preset` 表示经 `agentPresets.serviceFor` 找到的 preset 引擎 realm、`agent` 表示回退 `agent.ctx.get` 包装的 realm、`host` 表示宿主平面；例外是插件卸载 `dispose` 产生的 `lost` 行——当卸载时 `liveWraps` 中仍存活的包装同属一个 realm 时写该 realm，跨多个 realm 时省略 `meta.realm` 表示全局卸载）；`meta.error` 只在 `failed` 行携带（与 `meta.reason` 同为当次尝试原因，`engine-unavailable` 或逐方法 `name: message` 汇总，限台账标量长度上限 200 字符）。受保护的命中会话自愈失败时按会话 × 原因只写一条
  `failed` 并告警一次，下一步继续重试，守卫掉线（无任何已包装实例、`engines` 归零）后重新包装成功时 `detail.healed` 递增 1（首次附着、部分实例替换或清扫不计）。面板概览显示 `engine: true (engines: N)` 或 `engine: false — <lastError / lostReason / inject>`，
  台账可筛选「拦截守卫」。
  `detail` 字段：`inject`（`pending` / `called` / `threw` / `unavailable`）、`attempts`（尝试包装次数）、`lastAt`（最近尝试时间戳）、
  `lastError`（仅在守卫未保护该命中会话时由 `reportHealFailed` 写入：当次未受保护原因，`engine-unavailable` 或该方法失败汇总；已受保护时为 `null`）、`host`（宿主平面结果：宿主实例已包装为 `armed`、宿主平面无引擎为 `engine-unavailable`、宿主注入尚未回调且宿主未包装为 `inject-pending`，初始为 `null`）、`realm`（当前 agent 的引擎由哪个 realm 武装：`preset` / `agent` / `host`，无已武装引擎时为 `null`）、`level`（`instance` 表示实例级包装，丢失且无其他已包装实例时清空为 `null`）、`failed`（各未包住方法的
  `{ name, message }`）、`healed`（守卫掉线（无任何已包装实例）后重新包装成功的次数；部分实例替换/清扫与首次附着不计）、`lostAt` 与 `lostReason`（最近一次丢失时间与原因，恢复后保留作诊断）。统计口径新增
  `totals` 的 `compactionGuardLost`（引擎级丢失总数，仅全局计数）与会话行、`totals` 的 `compactionGuardFailed`。
- 每个会话 × 触发方式只记一条 `compaction_blocked`（带首次拦截时的压力、后端阈值与当前路由），压力线上停留
  一百步也只写一行；台账读写失败只告警一次，绝不向 DSH 抛出（模型切换路径会把异常升级成 `MODEL_SWITCH_COMPACTION_FAILED`）。
  面板台账可筛选「拦截压缩」。
- **手动 `/compact` 不在拦截范围**：那是用户亲手下的命令，作为逃生口保留（模型没有可调用的压缩工具）。
- 已被压缩过的会话不会恢复被遮蔽的上下文，拦截只对插件重新加载之后的压缩请求生效。

### 复核方候选

候选是一份有序的 `provider / model` 列表（默认 `kimi-a`、`kimi-b`、`kimi-c` 三个路由下的 `k3.1-pro`，
**它们只是示例**，请改成你环境里已注册的路由与模型名）。

| 策略 | 行为 |
| --- | --- |
| `first-available`（默认，界面叫「任意已注册（自动探测）」） | 按顺序取第一个已启用、且 provider 模型目录里登记了该模型的候选 |
| `priority`（「固定优先级」） | 直接取第一个已启用的候选，不读取目录 |

> **「探测」只表示目录可见。** `catalogAvailable: true` 仅说明 `llm.listModels(provider)` 的返回里有该模型，
> **不代表**额度、凭据或思考档位可用——插件从不发起真实调用去验证这一点，所有接口的 `probed` 恒为 `false`。
>
> 探测描述的是**面板当前列表**（包括尚未保存的候选），所以新增候选后不必先保存就能看到目录状态；
> 但 `relay_reviewers` / `relay_lead` 仍只读取已保存配置，未保存的候选在保存前不会进入接力链。

注入的接力提醒会按顺序列出当前生效的复核方链，并明确标注「目录可见仅表示模型目录已登记」。

**链是门禁，不只是建议（`reviewers.enforce`，默认开）。** `relay_reviewers` 的 `pick` 只是帮手：lead 完全可以不调用它、
直接用别的模型起一个复核子代理——这正是 2026-12-23 一次接力里发生的事（配置里已把 `k3.2-flash` 从复核链禁用、
只留 `ollama/deepseek-v4.1-flash:1214`，旧会话仍按项目政策派 K3.2 Flash 复核并封包）。门禁因此在**接力口**核对：
审批记录里的 `reviewer` 必须是当前链中**已启用**的候选，回执终审块若带 `reviewer:` 行，该复核方也必须在已启用链内、且与审批记录指同一个复核方：

- **名称解析顺序**（`provider` 与 `model` 匹配均忽略大小写，候选 `id` 精确匹配）：① 候选 `id` 精确相等（支持自定义 id 如 `primary`）→
  ② 按首个 `/` 切 `provider/model` 比对 → ③ 整串当裸模型名比对（因此 `meta-llama/llama-3.3-70b` 这类含 `/` 的裸模型 id 也能直接写）。
  裸模型名在该写法命中的任一候选启用时通过；带 `provider/model` 时只匹配该 provider 的候选。
- **四个链拒绝码**：审批写法未命中链内任何候选 → `approval-reviewer-not-in-chain`；审批写法命中的候选**全部禁用**
  （带 provider 的禁用账号即使同模型另有启用候选也拒）→ `approval-reviewer-disabled`；回执终审块指名的复核方不在已启用链内（链外或已禁用）→
  `review-reviewer-not-in-chain`；回执与审批记录不是同一个复核方（`sameReviewer`：两侧都解析到候选时按共享候选 `id` 判同，否则退回 `{provider, model}` 忽略大小写比较、裸名匹配任一 provider）→
  `review-reviewer-mismatch`。这些码都会让下一会话**不自动提权**。
- 链拒绝消息末尾附「已启用候选：a、b」，`relay_handoff_check`（`next`）与门禁通知（打印 reasons）都会写明原因并列出已启用候选；
  预检 `next` 还区分「模型不在链」「候选已禁用」「回执写的复核方不在已启用链内」。回显进消息的 `reviewer` 超过 120 字符时截为前 120 字符加 `…`。
- 关掉 `enforce`（`reviewers.enforce: false`）则退回 0.7.7 及以前的只校验字节绑定，门禁通知也不输出链硬性要求。

### Lead 指挥链与干活模型

「Lead 指挥链」决定本会话的主模型怎么选；候选顺序同时就是故障转移顺序，每条候选可单独设置思考强度：

| 策略 | 行为 |
| --- | --- |
| `inherit`（默认） | 插件不选，会话保持启动时的模型；升级前后行为一致 |
| `lock` | 首个 step 固定到第一个启用且未已知关闭的候选（全部关闭则不选）；`relay_route` 只放行第一个启用候选、拒绝其他，故障转移仍走整条链 |
| `availability` | 按顺序取第一个模型目录可见、且声明了该思考档的候选；找不到则保持原模型并只告警一次 |
| `round-robin` | 进程内游标按会话轮转起点，再向后取第一个目录可见候选；进程重启后归零 |

- 自动选择只在命中工作区的**非子代理**会话的 `agent/pre-step` 发生，**每会话最多一次**：目录没有可用候选、宿主没有
  `model.select`、选择被拒绝或抛错时都不会在后续 step 重试；改配置触发热重载后会重新尝试一次。
- `round-robin` 的游标按**会话**占用，不按 step 增长（失败或拒绝也不额外消耗）。
- 每条候选的 `effort` 是该路由的思考强度，`relay_route` 只接受链内候选，且 effort 必须与配置一致。
- **`relay_route` 与策略**：`lock` 只放行第一条启用候选；`inherit` / `availability` / `round-robin` 下链内任意候选随时可切——包括 lead 模型**自己**依据工作区的账号规则
  （例如「可用账号取实际重置最早者」的额度探针）发起的切换。工具描述要求这类自愿切换只在用户指令或工作区规则下调用；每次实际切换、每次被拒绝的调用都记一条
  `route_switch`（无 owning agent 的调用、重申当前路由、插件禁用 / 未命中工作区 / 被排除的子代理不记；见[事件类型](#事件类型)），路由失败触发的自动切换仍只记 `failover`。
- **重新挂载不搬动运行中的会话**（0.7.5）：配置热重载、插件重装或 DSH 重启后，「每会话一次」的标记清空，已在运行的会话（走过首个 step 的）下一步**保留当前路由**——
  首个 step 选的、故障转移切到的、用户手工选的都算——除非该路由已不在链内（被删 / 禁用）或本挂载内已知额度关闭；只有那时才按策略移动，记 `route_switch`
  （`meta.source: auto`，`meta.trigger` 为 `route-off-chain` / `route-closed` / `route-unknown`，`meta.skipped` 列出跳过的关闭路由）。`lock` 同理：故障转移到 B 的会话
  重挂载后留在 B（`lock` 仍只钉首个 step）。要让会话回链首，用 `relay_route` 或手工切换。
- **选择跳过已知关闭的路由**：首个 step 与上述移动都跳过本挂载内已知额度关闭的候选（`lock` 也跳过；全部关闭则不选、告警一次），台账 `meta.skipped` 与
  `relay_lead.skipped` 列出被跳过的路由。
- 选择 `availability` 或 `round-robin` 时，单选项下方多出一个勾选框**「额度耗尽自动切换」**（默认勾选）。它和「高级」里的
  「路由失败时自动切换」是同一个开关（`autoFailover`，两处联动）：勾选后，bootstrap 会话的路由遇到额度 / 限流 / 鉴权 / 传输 / 5xx
  失败时按候选顺序切到下一个可用路由（链尾环形回到链首）并自动继续（见[路由故障转移](#路由故障转移agentrequest-error)）；取消勾选则任何策略下都不切换。
  `inherit` 与 `lock` 下不显示该勾选框，但开关值保留且依旧生效（`lock` 只钉死 `relay_route` 的首选，故障转移仍走整条链）；要在这两个策略下改它，去「高级」卡片。

「干活模型（worker）」默认开启（`worker.enabled: true`），候选默认是 `智谱-glm-a`、`智谱-glm-b` 的 `glm-5.4`。
开启后 `relay_due` 会多一行「分工（Lead 指挥链）」，提示先调用 `relay_worker(action=pick)` 选账号，再用 `subagent`
显式指定 provider / model 创建实现子代理。没有这些 provider 时请在设置里改成自己的候选或关闭；`relay_worker`
只返回建议，**不会**创建子代理。目录可见仍不代表额度、凭据或思考档可用。

「Lead 指挥链」与「干活模型（Worker）」两张卡片各有「探测」按钮（`POST /probe-routes`）：和复核方一样只查询模型目录、不发起真实调用，
并且按**当前列表**（含未保存的候选）查询；`relay_lead` / `relay_worker` / `relay_route` 仍只读取已保存配置。

### 面板

侧边栏点击「会话接力」（Session Relay）打开主面板。顶栏有版本号、启用开关、手动刷新与自动刷新间隔（5 / 15 / 30 / 60 秒 / 关）。
选定的间隔会保存为 `ui.refreshMs`；「关闭」只在本次页面有效。

| 页签 | 内容 |
| --- | --- |
| 概览 | 4 个 KPI（监控会话、接力触发（硬线）、累计交接、平均活跃时长）、最近 20 个会话、最近 30 条事件、回填状态条与「回填历史」按钮 |
| 统计 | 范围切换（24 小时 / 7 天 / 30 天 / 全部）、按日柱状图（接力触发 / 交接）、按工作区 / 按复核方 / 会话明细三张表、导出 CSV（会话明细）或 JSON（完整统计结果） |
| 设置 | 常规、阈值、工作区规则、复核方候选（含「链外复核方拒绝提权」开关）、Lead 指挥链、干活模型（Worker）、高级选项；底部有粘性保存条（保存 / 放弃更改 / 恢复默认）。三张候选卡片各有「探测」按钮，逐行显示目录可见性 |
| 台账 | 交接文件台账（RELAY_STATUS、审批人、结论、sha256、审批时间、旧会话，可复制路径与 sha）与事件台账（可按类型筛选，最近 100 条） |

### 历史回填

DSH 把会话写在 `$DSH_HOME/sessions/**/session.v*.jsonl[.zstd]`。压缩日志是**多个 zstd 帧的拼接**
（每次 flush 追加一帧），而一次解压调用只解出第一帧。插件按帧结构定位边界逐帧解压
（结构走不通时退回「解到候选切点 vs 解到文件尾」的字节比对），并能容忍截断的尾帧与帧内伪魔数。

回填从日志里还原：会话活跃时长、历史上的接力提醒与故障转移（记为 `origin: backfill`）、
以及 `bootstrap_seen`。它是增量且幂等的：未变化的文件跳过，只处理新增的尾部，
同一条提醒不会被实时记录与回填重复计数。

## 安装

### 要求

- DeepSeek Harness `>=0.2.2-rc.5`
- Node.js `^22.15.0 || >=24.0.0`（多帧解压依赖内置 `node:zlib` 的 `zstdDecompressSync`）
- 零运行时依赖、无构建步骤。`@deepseek-ai/schemastery` 是可选 peer：能解析时使用原生配置，
  否则自动回退到文件配置（见[配置](#两种持久化模式)）。

### 安装

**方式 A：让 DSH 里的 agent 安装。** 在会话里给出本仓库的绝对路径，让它执行：

```
plugin_manager install_bundle <plugin-dir>
```

**方式 B：从界面安装。** 打开 **Plugins** > **Add plugin**，选择本仓库目录。

**方式 C：从 npm 安装。** 发布到 npm 的包名是 `@joypatmos/dsh-session-relay`（带 scope）。裸名
`dsh-session-relay` 是另一个不相关的插件，不要安装它。让 DSH 里的 agent 执行：

```
plugin_manager install_bundle @joypatmos/dsh-session-relay@0.7.9
```

从 0.4.2 起，npm 包名与仓库里的 `package.json` 一致；在此之前本地安装的包名是不带 scope 的
`dsh-session-relay`。两者是同一个插件行（id `session-relay`），升级步骤见[从 0.4.2 之前的版本升级](#从-042-之前的版本升级包名改为带-scope)。

安装结果里的 `application` 字段决定是否已生效：`applied` 表示已生效；`restart-required` 表示需要重启 DSH。
新安装有可能通过热加载直接生效（以上述结果为准）；**替换已安装的同名包（升级）需要重启 DSH** 才会加载新代码。

装好后在侧边栏找到「会话接力」。可以用下面的命令确认服务在线（把 `<gui-url>` 换成 DSH Web GUI 的地址）：

```bash
curl -s "<gui-url>/api/dsh-session-relay/health"
```

### 停用、升级与卸载

- **面板里的「启用」开关**（配置项 `enabled`）：关闭后不再注入接力提醒、不提权、不切换路由；
  面板、工具与已有统计仍然可用，但停用期间不再记录实时活动。
- **在 Plugins 页关闭插件**：侧边栏入口、工具与 HTTP 接口一并消失，直到重新启用。
- **升级**：覆盖安装同名包后重启 DSH。
- **卸载**：让 agent 执行 `plugin_manager remove_bundle`，或在 Plugins 页移除。
  卸载不会删除 `$DSH_HOME/session-relay/` 下的统计数据，需要时请手动清理。

## 快速开始

1. 打开「会话接力」→ **设置 → 工作区规则**，添加一条路径规则（如 `<workspace-root>`）
   或项目标记规则（配合 `project.yaml`），点「保存」。没有命中任何规则的会话不会被监控。
2. 按需要调整三条阈值。阈值设得太低会频繁触发接力，下限是 10,000。
3. 在 **复核方候选** 里把示例候选换成自己的 provider / model，选好策略与 effort；点「探测」查看目录可见性
   （探测包含当前未保存的修改，保存后这份列表才会进入接力链）。
4. 回到 **概览**，点「回填历史」导入已有会话日志；之后插件会在启动 30 秒后自动回填，并按重扫间隔增量执行。

## 工作原理

插件挂在宿主进程里，监听 `agent/pre-step`、`agent/turn-stopping` 与 `agent/request-error` 三个事件。任一环节出错都只写宿主日志，不影响模型的 step 或 turn。

### 守卫（`agent/pre-step`）

对每个进入 step 的会话，若它不是被排除的子代理、且 cwd 命中工作区规则：

1. 记录一次活动（活跃时长、峰值压力、工作目录）。
2. 若开启了 `autoFullAccess` 且这是第 1 轮的第 1 步：检查本步消息里有没有由 schedule 投递的 bootstrap 提示词；
   有则交给审批门禁校验 handoff、审批记录与复核回执的绑定，通过后才授予 `danger-full-access` 并记
   `bootstrap_grant`。门禁拒绝时记一条 `handoff_seen`（`meta.gate=deny`）、追加一条独立通知，
   **不阻断执行**：会话仍按默认权限运行。
3. 若本次挂载还没处理过这个会话，且命中的 `path` 规则精确列在宿主授权文件里：把权限预设切到
   `danger-full-access` 并记 `workspace_grant`。会话已经是 `danger-full-access`（例如上一步刚由 bootstrap 提权）时只做标记，
   不重复记事件；授权文件无效或授予失败时不记事件，下一个 step 重试。这一步不追加任何消息。
4. 若开启了 `injectOnThreshold`、会话表面还没有已注入的 `relay_due` 接力提醒、且上下文压力 ≥ 硬线：
   追加一条接力提醒，记 `relay_due`。压力 ≥ 紧急线时用紧急措辞。路由故障转移（failover）、门禁（gate）与决策规则（decision）
   通知都不会计为已注入 `relay_due`，因此不会吞掉后续的接力提醒。

命中工作区的会话还受[禁止压缩](#禁止压缩no-compaction-guard)守卫保护：DSH 的自动压缩在压缩引擎的入口被拦下，
上文第 4 步的硬线才真正到得了。

接力提醒是一条 `role: user` 的消息，内容包括：实测压力与三条阈值、策略文档路径、当前生效的复核方链、
「先调用 `relay_reviewers(action=pick)` 选定复核方」的提示（`reviewers.enforce` 开时另注明链外 / 已禁用模型的复核不会换来提权），以及「交接完成后旧会话转只读」。
如果工作区里有 `tools/session_relay.py`，提醒会建议用它起草与封包；没有则按项目约定起草。
每个会话通常只注入一次。

### bootstrap 自动提权（审批门禁）

自动提权由 `src/handoff-gate.js` 判定，**必须同时满足**以下条件：

- 提示词由 schedule 投递（`source.kind` 为 `schedule`），且以 `policy.bootstrapMarker`（默认 `[DSH-RELAY-BOOTSTRAP]`）开头；
  marker 为默认值时，同时接受去掉方括号的同词拼写 `【DSH RELAY BOOTSTRAP`（lead 手工起草 bootstrap 时的常见写法；其后须为 `】`、`·`、空白或提示词结尾）；
  自定义 marker 只认它自己（批量投递里也按配置 marker 挑选）；
- 提示词里有 `handoff sha256: <64 位十六进制>` 与 `交接文件: <路径>` 两行；两个标签都不存在时，也接受散文绑定
  `` `<路径>.md`（sha256 `<64 位十六进制>` …） ``（反引号内路径紧接括号，括号内无反引号地出现 `sha256` 与反引号内摘要，且全文恰一处）。
  任一标签出现即只按标签解析，缺一无效；两种写法只放宽**格式**：摘要仍须恰 64 位，handoff 文件、审批记录与复核回执照旧逐项核对；
- handoff 文件位于项目根（或会话 cwd）之内，实际 sha256 与提示词一致；
- 同目录下有 `<handoff 文件名><approvalSuffix>`（默认 `.approval.json`），其 `handoff_sha256` 等于该 sha，
  且 `verdict` 为 `READY`、`reviewer` 非空；
- 审批记录带 `review_file` 与**完整**的 `review_sha256`，绑定一份工作区内的复核回执；
- 复核回执的实际 sha256 等于 `review_sha256`，正文包含被审 handoff 的完整 sha256；
- 回执的**最后一个**带 `verdict:` 的 fenced 代码块为 `verdict: READY`、`p0: 0`（多轮复核取终审块，
  早期 `NEEDS_FIX` 不影响，更晚的 `NEEDS_FIX` 会覆盖）。
- `reviewers.enforce` 未关闭时，审批记录的 `reviewer` 与回执终审块的 `reviewer:` 行（如有）都是当前复核方链中**已启用**的候选（见[复核方候选](#复核方候选)：
  按候选 `id` → `provider/model` → 整串裸模型名解析，provider/model 忽略大小写；审批写法链外 → `approval-reviewer-not-in-chain`，
  该写法命中的候选全部禁用——含带 provider 的禁用账号即使同模型另有启用候选——→ `approval-reviewer-disabled`；
  回执终审块复核方链外或已禁用 → `review-reviewer-not-in-chain`），且回执 `reviewer:` 行与审批记录指同一个复核方（否则 `review-reviewer-mismatch`）。
  链拒绝消息末尾列出「已启用候选：…」。

路径校验是三重：词法 containment、实路径（realpath）containment、拒绝末段符号链接。三类文件各自有大小上限
（handoff 5 MiB、审批 256 KiB、回执 512 KiB），用 `open → fstat → read → fstat` 读取：打开规范路径并带
`O_NOFOLLOW`，`dev` / `ino` 必须与校验时一致，读取期间 size / mtime 变化即拒绝——被哈希的字节就是被检查的字节。
只接受完整 64 位十六进制，不接受缩写哈希。

审批记录示例（`docs/relay/HANDOFF_….md.approval.json`）：

```json
{
  "schema": "session-relay-approval/v2",
  "relay_id": "relay-202612111327-5d9d8ae0",
  "handoff": "docs/relay/HANDOFF_20261211_1322_5d9d8ae0.md",
  "handoff_sha256": "<64 位十六进制>",
  "relay_status": "CONTINUE",
  "reviewer": "kimi-a/k3.1-pro",
  "verdict": "READY",
  "review_file": "docs/relay/HANDOFF_20261211_1322_5d9d8ae0_K3_REVIEW.md",
  "review_sha256": "<64 位十六进制>",
  "approved_at": "2026-12-11 13:28:00",
  "approved_by": "session-5d9d8ae0"
}
```

复核回执里要有一段机器可读的终审块（通常放在文件末尾）：

````markdown
```yaml
verdict: READY
p0: 0
```
````

手贴的标记、被改动的 handoff、缺失或不匹配的审批记录都不会提权。审批记录里的 `reviewer`、`verdict`、`relay_id`
会写进 `bootstrap_grant` 事件。门禁拒绝时注入一条 `[DSH-RELAY-GATE]` 通知（只显示 handoff 的 basename），
列出原因与恢复路径，并记 `handoff_seen`（`meta.gate=deny`、`meta.code`）——**拒绝的是自动提权，不是执行**。

> **从 0.2.x 升级**：旧审批只有 `handoff_sha256` / `reviewer` / `verdict`，没有回执绑定，现在会以
> `approval-review-unbound` 拒绝自动提权。重新做一次复核、写入带 `review_file` 与 `review_sha256` 的审批即可恢复；
> 也可以由用户在会话里手工授权。插件不会为了让旧审批通过而放宽校验。

**门禁证明的是流程一致性，不是复核质量**：审批记录与回执由同一个封包会话写入，所以它提高的是「漏做或写得不一致」
的成本，无法证明复核真的发生过。详见[安全与隐私](#安全与隐私)。

#### 封包前预检（`relay_handoff_check`）

bootstrap 审批门禁只在**下一会话启动（turn 1 / step 1）时**才执行校验；若复核回执漏写 ` ```yaml ` 终审块、签批后又改动回执或审批记录缺失，直接排程会白跑一轮排程并产生一个未提权的废弃会话。

因此封包排程的推荐顺序为：`approve` → `relay_handoff_check`（可传 `rrule`，确认返回 `ok: true`）→ 复制 `suggested_rrule` 调 `schedule_create(target=new_once)`（`+1min` 政策，默认实现为 `suggested_rrule` 的 `now+2min`）。
`relay_handoff_check` 是纯只读 dry-run 工具，直接复用 `src/handoff-gate.js` 的路径、读取与绑定校验（与门禁同口径、不写文件/台账、不放宽门禁、不授权），门禁拒绝时按首个 reason code 给出可执行的修复建议。
可选参数 `rrule` 用于在排程前预检计划使用的两行 rrule（**DTSTART 与 RRULE 语法按 DSH 接受集校验**：必须一行 `DTSTART` + 一行精确大写 `RRULE:`；时间必须含 6 位 `HHMMSS`；`TZID` 只接受 `UTC` 或 IANA `Area/Location`，`EST`/`GMT` 等缩写会被 DSH 拒 `invalid_time_zone`；RRULE 键唯一且在 DSH `SUPPORTED_PARTS` 内、拒 `SECONDLY`/`COUNT>1000`/`COUNT`+`UNTIL` 并存，并按 DSH `startDefaults` 补默认部件后校验 `checkCost`/`BYSETPOS`）：核对年份（按 DTSTART 自身时区比较，年差 1 且 <24h 跨年宽限）、无 BY* 规则的 `COUNT=1` 过去（`dtstart-in-past-count1`）与简单 `COUNT`/`UNTIL` 耗尽（`rrule-no-future-occurrence`）、DST 春季跳时不存在的本地时刻（`rrule-malformed`）。**含 BY* 部件的出现次数/耗尽由 DSH 裁决，预检不判定**（BY* 规则不报 `rrule-no-future-occurrence` / `dtstart-in-past-count1`；跨 DST 转换的非 BY* COUNT 规则也退为非阻断提示）：DTSTART 过去时给非阻断 `dtstart-in-past`（`ok` 仍 `true`）。另有 `dtstart-too-close` 与非阻断 `by-impossible-date`（如 2 月 30 日，提示可能没有合法出现、DSH 会拒 `not_future`）。返回值中 `gate_ok` 为原审批门禁结果，`ok = gate_ok && rrule_check.ok`（未传 `rrule` 时 `rrule_check` 为 `{ ok: true, skipped: true }`）；无论门禁是否通过，都会按 host 时钟返回可直接复制的 `suggested_rrule`（本地时区 TZID，DST 回拨第二轮或缩写时区等自校验不通过时回退 UTC `Z` 并自检）。**注意：`ok: false` 可能与 `status: 'grant'` / `proof` 并存——这表示审批门禁已通过（`gate_ok: true`），但 rrule 预检未过，此时不可排程；门禁结果看 `gate_ok`，排程放行须 `ok: true`（即 `gate_ok && rrule_check.ok`）。** 自写 DTSTART 请用 `date '+%Y%m%dT%H%M%S'` 生成（必须含秒）并核对年份。`not_future` 只表示规则没有未来出现（先查年份），TZID 形式本身合法（历史 TZID 任务全部正常投递）。

### 路由故障转移（`agent/request-error`）

只对**已校验的 bootstrap 会话**生效：遇到路由类失败（配额、鉴权、限流、凭据、传输、5xx 等）时，
沿配置的 Lead 链向后找第一个已注册的路由并切换，记 `failover`；失败回合一关闭，就自动开启下一回合让模型按新路由继续，
记 `failover_resume`。每个会话最多切换 `maxFailovers` 次（默认 2）。非路由类错误不切换。
**链尾不是终点**：失败路由之后没有可用路由时，环形回到链首继续找（永不重选刚失败的那条；目录不可见的照旧跳过），台账 `failover`
事件的 `meta.wrap` 为 `true` 表示目标在失败路由之前。`maxFailovers` 仍是总上限：两条都耗尽的路由来回切到上限即停，不会无限续跑。
**压缩或重新挂载之后仍然认得 bootstrap 会话**（0.7.5）：DSH 压缩（compaction / checkpoint）会把被替换的范围从模型可见的 surface 上遮蔽掉，bootstrap 投递随之下 surface，
但仍在 append-only 的会话日志里；插件重新加载 / DSH 重启后，挂载内存里的活授权记录也没了。判定「已校验的 bootstrap 会话」时，除本挂载内的活授权与当前 surface 外，
还会读会话日志**开头 256 个事件**（`BOOTSTRAP_LOG_SCAN_EVENTS`；`readEvents` → `snapshotEvents` → `eventAt` 逐级回退）找 schedule 投递，校验与 surface 路径完全相同
（schedule 来源、配置 marker、handoff sha 与审批记录 / 复核回执一致——与 surface 路径同一套字节绑定证明；**复核方链只在 turn 1 / step 1 授予时核对，识别不核链**）。256 是按当前投递链路（投递是 turn 1 / step 1 的入批，前面只有少量前导事件）取的保守上界，
**不是宿主保证**：记在更后面的投递日志路径不识别，活授权与 surface 路径照常。日志识别不授予任何权限，只恢复识别；`relay_status.bootstrapSession` 同理
（`bootstrapSession` 也是授予时核链、识别不核链）：0.7.7 时期凭链外复核拿到提权的会话、被链拒绝未提权的会话，以及授权后复核方被禁用或移出链的会话，只要投递与字节绑定完整，
在重挂 / 重启后仍被识别为 bootstrap 会话并保留自动故障转移，已授予的权限不回滚；链外复核换不来的是下一次新的 turn 1 提权。

**额度全部打满：订时等待最早恢复的账号**（0.7.3）：额度类失败（`QUOTA` / `RATE_LIMIT` / 429 / 402，或消息含 quota / 使用上限 / 余额）会把该路由记为「已关闭」
（进程内、所有会话共享），冷却期内环形转移跳过它；失败消息里写了重置时刻的会解析出来（`retryAfter` 秒 / HTTP 日期、`2026-12-17 12:07:48` 这类墙上时钟、
`try again in 20s`）。一圈都不可切且至少一条写明重置时，给会话订时到**最早**的重置 + 30s（最长 8 小时），记 `failover_scheduled`；到点切到那条路由、
把「限额已恢复」通知交给 `whenIdle()` 续跑，记 `failover_resume`（`meta.trigger: timer`）。后到的更早重置会提前订时；订时续跑每会话每挂载最多 `maxFailovers` 次；
用户中途把会话切到链外路由则不动它；插件重新加载时从台账找回仍在等待的订时重新装上。

**切换后自动继续**：DSH 的 loop 只在驱动处于 maintenance 或已中止时才锁存唤醒，正在运行的驱动会在下一个回合边界自行领取队列——
而失败的回合到不了那个边界（监听器不返回 `{ kind: 'retry' }`，失败保持终端，`turn/end` 以 error 收尾），所以 0.7.0 在失败回合里
`followup()` 排队的那条通知只会停在 `next-turn` 收件箱里，会话就此卡住。`{ kind: 'retry' }` 也不行：重试复用 step 已固定的选择，
仍打到刚失败的路由。现在通知等待 `agent.whenIdle()`：驱动一空闲，就从空闲状态把**同一条**通知 `followup()` 进去——这会唤醒驱动
开启下一回合，领取通知并按新路由继续（宿主没有 `whenIdle()`、它同步抛错或返回的不是 promise 时退回立即排队）。失败回合被用户停止
（signal 已中止）时不续跑；挂载在失败回合关闭前被释放（插件卸载 / 升级）时，通知按 0.7.0 的方式排队且不记续跑，下一次挂载扫描仍能捞回。
插件挂载时与每个会话的 `agent/created` 各做一次扫描：此前卡住、收件箱里仍停着本插件的 `[DSH-RELAY-FAILOVER]` 通知的会话，
先移除再重新排队同一条通知（创建期间 DSH 会锁存唤醒并在创建完成后释放；空闲驱动立即开启回合），收件箱里其他消息不动；
扫描记的 `failover_resume` 以 `agent.model.current()`（切换时记下的 pending 选择）为续跑路由，取不到时才回退通知自带的 `relay-meta`
（0.7.0 写下的通知里 provider 被 ASCII `metaToken` 截成 `-glm-b`）。

**已知边界**：`failover_resume` 记的是「通知已交给 `followup()`」而不是「已被领取」——挂载扫描遇到仍在运行的会话时只排队，该回合若被用户
停止（收件箱被清空），通知随之丢失。续跑通知排在用户已排进 `next-turn` 的消息之后（每回合只领取一条）：若那一回合以非路由错误结束
或被停止，通知会再次停在收件箱，直到下一次输入才被领取。扫描的「先移除再排队」是两次独立的收件箱写入，中间崩溃会丢通知。

**与 `route_switch` 的区分**：本节说的都是路由**失败**触发的自动切换（`failover` / `failover_scheduled` / `failover_resume`）。
Lead 策略的选择（首个 step，或运行中会话的路由已不在链内 / 已知关闭时的移动）与 `relay_route` 调用造成的切换不属于本节，记 `route_switch`——
排查「账号自己跳了」时，先在台账里看这两类行各说了什么。

Lead 链来自「设置 → Lead 指挥链」（默认即下表三组，顺序可改）。同一 provider 配置多个模型时，按 `current()`
返回的实际失败 model 精确定位，**不会**重选刚失败的模型；只有当前 model 无法确定时才回退到该 provider 的第一条候选，
并在台账 `meta.fromModelKnown` / `meta.exactRoute` 里记录这次兼容回退。

| 顺位 | provider | model | effort |
| --- | --- | --- | --- |
| A | `ollama` | `deepseek-v4.1-flash:1017` | `high` |
| B | `ollama-b` | `deepseek-v4.1-flash:1017` | `high`（待定） |
| C | `deepseek-account` | `deepseek-flash` | `max` |

### Agent 工具

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| `relay_status` | 无 | 读取本会话的接力状态：压力与三阈值、`state`（`NORMAL` / `SOFT` / `RELAY_DUE` / `UNKNOWN`）、是否已注入、`bootstrapSession`（是否 bootstrap 会话：授予时核链、识别不核链）、权限预设、当前路由是否在白名单内、工作区命中详情、复核方目录、统计摘要、持久化模式与回填状态；禁止压缩开启时另报 `compaction: { block, engine, methods, engines, detail }`（`detail` 含自愈诊断 `inject` / `attempts` / `lastError` / `host` / `realm` / `failed` / `healed` / `lostAt` / `lostReason` 等）、生效接力线 `relayLineTokens`（硬线按模型消息预算封顶后的值）、判定用量 `projectedTokens`（后端同式的 `measure`，下次请求的预计量）与 `budget`（硬线 / 紧急线超出预算的发现，`null` 为无） |
| `relay_route` | `{provider, model, reasoningEffort?}` | 为下一步选择主模型路由。只接受配置的 Lead 链（默认上表 A / B / C；`lock` 只放行第一条启用候选）；`reasoningEffort` 省略或等于该路由的档位；provider 需已注册；每次实际切换与每次被拒绝的调用都记一条 `route_switch`（无 owning agent 的调用、重申当前路由、插件禁用 / 未命中工作区 / 被排除的子代理不记） |
| `relay_stats` | `{action: summary\|sessions\|ledger, range?, limit?}` | 聚合统计（默认 `summary` + `all`）、会话列表或最近事件，`limit` 1–500 |
| `relay_reviewers` | `{action: list\|pick}` | 列出候选及 `catalogAvailable`（含 `enforce` 标志）；`pick` 按策略选定一个，成功时记 `reviewer_pick` 并返回创建只读复核子代理的提示——`enforce` 开时注明审批记录与回执的 `reviewer` 必须写该候选 |
| `relay_handoff_check` | `{handoff, sha256?, approval_suffix?, rrule?}` | 纯只读封包前预检：复用 `src/handoff-gate.js` 与 bootstrap 门禁同口径校验 handoff、审批记录与复核回执绑定（含复核方链核对），不授权、不写台账；传 `rrule` 时按 DSH 语法另预检 DTSTART 年份/过去时刻/COUNT 与 UNTIL 耗尽/DST 跳时缺口/RRULE 严格性。返回 `gate_ok`（审批门禁结果）、`rrule_check`、`suggested_rrule`（host 时钟 now+2min，TZID 或回退 UTC `Z`），且 `ok = gate_ok && rrule_check.ok`；**`ok: false` 可与 `status: 'grant'`/`proof` 并存**（门禁已过但 rrule 未过，不可据此排程，看 `gate_ok` 区分）；门禁通过返回 `proof`，门禁拒绝返回 `reasons`（如 `review-verdict-block-missing`、`review-sha-mismatch`、`approval-missing`、`handoff-sha-mismatch`、`expected-sha-invalid`、`approval-reviewer-not-in-chain` 等）与 `next` 修复建议 |
| `relay_lead` | `{probe?}` | 只读查看 Lead 策略、候选（含目录事实）、当前会选中的候选、当前会话路由是否允许，以及 worker 角色；`probe: true` 先刷新目录缓存 |
| `relay_worker` | `{action: list\|pick}` | 只读探测干活模型候选；`pick` 返回第一个目录可见且 effort 受支持的账号，**不会**创建子代理 |

七个工具不受 `enabled` 开关影响。

## 配置

每个字段都有内置默认值，日常在「设置」页修改即可。完整默认值：

```json
{
  "enabled": true,
  "workspaces": [],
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
    "enforce": true,
    "candidates": [
      { "id": "kimi-a/k3.1-pro", "provider": "kimi-a", "model": "k3.1-pro", "label": "Kimi A · K3.1 Pro", "enabled": true },
      { "id": "kimi-b/k3.1-pro", "provider": "kimi-b", "model": "k3.1-pro", "label": "Kimi B · K3.1 Pro", "enabled": true },
      { "id": "kimi-c/k3.1-pro", "provider": "kimi-c", "model": "k3.1-pro", "label": "Kimi C · K3.1 Pro", "enabled": true }
    ]
  },
  "lead": {
    "strategy": "inherit",
    "candidates": [
      { "id": "ollama/deepseek-v4.1-flash:1017", "provider": "ollama", "model": "deepseek-v4.1-flash:1017", "label": "A · Ollama · DeepSeek V4.1 Flash", "effort": "high", "enabled": true },
      { "id": "ollama-b/deepseek-v4.1-flash:1017", "provider": "ollama-b", "model": "deepseek-v4.1-flash:1017", "label": "B · Ollama B · DeepSeek V4.1 Flash", "effort": "high", "enabled": true },
      { "id": "deepseek-account/deepseek-flash", "provider": "deepseek-account", "model": "deepseek-flash", "label": "C · DeepSeek Account · Flash", "effort": "max", "enabled": true }
    ]
  },
  "worker": {
    "enabled": true,
    "effort": "high",
    "candidates": [
      { "id": "智谱-glm-a/glm-5.4", "provider": "智谱-glm-a", "model": "glm-5.4", "label": "智谱 GLM A · GLM-5.4", "enabled": true },
      { "id": "智谱-glm-b/glm-5.4", "provider": "智谱-glm-b", "model": "glm-5.4", "label": "智谱 GLM B · GLM-5.4", "enabled": true }
    ]
  },
  "policy": {
    "policyPath": "docs/SESSION_RELAY_POLICY_2b9998bd.md",
    "bootstrapMarker": "[DSH-RELAY-BOOTSTRAP]",
    "approvalSuffix": ".approval.json"
  },
  "decision": { "enabled": true, "enforce": true },
  "compaction": { "block": true },
  "stats": { "retentionDays": 180, "maxSessions": 2000, "rescanMinutes": 5, "autoBackfill": true },
  "ui": { "refreshMs": 15000 }
}
```

### 字段表

| 字段 | 默认值 | 范围 | 含义 |
| --- | --- | --- | --- |
| `enabled` | `true` | 布尔 | 总开关。`false` 时不注入、不提权、不切换，也不记录实时活动；面板与工具仍可用 |
| `workspaces` | `[]`（0 条） | 0–20 条 | 工作区规则数组，按顺序匹配。为空时没有会话被监控 |
| `workspaces[].match` | `path` | `path` \| `project-id` | 匹配方式 |
| `workspaces[].path` | — | 绝对路径，≤ 4096 字符，不可重复 | `match: path` 时的路径前缀 |
| `workspaces[].projectId` | — | `^[A-Za-z0-9._-]{1,64}$`，不可重复 | `match: project-id` 时的项目标记 |
| `workspaces[].id` | 省略时由主机生成（`ws-` 前缀） | `^[A-Za-z0-9._-]{1,64}$`，不可重复 | 规则 id，会话与统计按它归属 |
| `workspaces[].label` | 路径末段或 `projectId` | ≤ 80 字符 | 显示名称 |
| `softThresholdTokens` | `430000` | 10,000–1,000,000，1000 的倍数 | 软线，仅用于状态展示 |
| `thresholdTokens` | `450000` | 10,000–1,000,000，1000 的倍数 | 硬线，达到即注入 |
| `emergencyThresholdTokens` | `480000` | 10,000–1,048,576，1000 的倍数 | 紧急线，达到改用紧急措辞 |
| `injectOnThreshold` | `true` | 布尔 | 达到硬线是否注入。`false` 时守卫只记录统计 |
| `autoFullAccess` | `true` | 布尔 | bootstrap 校验通过后是否授予完全访问 |
| `autoFailover` | `true` | 布尔 | 路由失败时是否自动切换 |
| `maxFailovers` | `2` | 0–5 的整数 | 每个会话最多切换次数 |
| `excludeSubagents` | `true` | 布尔 | 子代理会话不注入、不切换、不统计；Lead 自动选择也跳过子代理 |
| `lead.strategy` | `inherit` | `inherit` \| `lock` \| `availability` \| `round-robin` | Lead 选择策略；候选顺序即故障转移顺序；`lock` 下 `relay_route` 拒绝其他候选 |
| `lead.candidates` | 3 个默认候选（A/B/C） | 1–8 项，至少 1 项启用 | 有序候选列表，每项自带 `effort` |
| `lead.candidates[].effort` | 候选自带（A/B `high`，C `max`） | `off` \| `low` \| `medium` \| `high` \| `max` | 该路由的思考强度；`relay_route` 校验一致 |
| `lead.candidates[].provider` / `.model` | — | `^[\p{L}\p{N}._:/@+-]{1,80}$`（Unicode） | provider 路由名与模型 id |
| `lead.candidates[].id` / `.label` / `.enabled` | `provider/model` / `provider / model` / `true` | 同复核方候选 | 候选 id、显示名与启停 |
| `worker.enabled` | `true` | 布尔 | 是否启用干活模型分工；开启会改变 `relay_due` 文案 |
| `worker.effort` | `high` | `off` \| `low` \| `medium` \| `high` \| `max` | worker 统一思考档 |
| `worker.candidates` | `智谱-glm-a` / `智谱-glm-b` 的 `glm-5.4` | 1–8 项，至少 1 项启用 | 按顺序取第一个目录可见且 effort 受支持的账号 |

`fullAccess` **不是**配置字段：HTTP 写入会被语义校验器丢弃并告警；真实 schemastery 会保留未知字段，但插件挂载后的
`sanitizeConfig` 会把它清洗掉，所以 profile patch 也不能授权。完全权限只由
`$DSH_HOME/session-relay/full-access.json` 产生，格式与约束见[「完全权限」（宿主授权文件）](#完全权限宿主授权文件)。
| `reviewers.strategy` | `first-available` | `first-available` \| `priority` | 复核方选择策略 |
| `reviewers.effort` | `high` | `off` \| `low` \| `medium` \| `high` \| `max` | 写入接力提醒与 `relay_reviewers` 建议的思考档位 |
| `reviewers.enforce` | `true` | 布尔 | 审批门禁在 turn 1 授予时只接受链内**已启用**的复核方（审批记录与回执终审块都过链且一致），识别既有 bootstrap 会话不核链；关闭后授予也退回只校验字节绑定 |
| `reviewers.candidates` | 3 个示例候选 | 1–8 项，至少 1 项启用 | 有序候选列表 |
| `reviewers.candidates[].provider` / `.model` | — | `^[\p{L}\p{N}._:/@+-]{1,80}$`（Unicode，支持 CJK provider id） | provider 路由名与模型 id |
| `reviewers.candidates[].id` | `provider/model` | ≤ 160 字符，不可重复 | 候选 id |
| `reviewers.candidates[].label` | `provider / model` | ≤ 80 字符 | 显示名称 |
| `reviewers.candidates[].enabled` | `true` | 布尔 | 是否参与选择 |
| `policy.policyPath` | `docs/SESSION_RELAY_POLICY_2b9998bd.md` | 1–500 字符 | 接力提醒里引用的策略文档路径（工作区相对） |
| `policy.bootstrapMarker` | `[DSH-RELAY-BOOTSTRAP]` | 1–64 字符 | bootstrap 提示词的起始标记 |
| `policy.approvalSuffix` | `.approval.json` | 1–32 字符，以 `.` 开头 | 审批记录的文件后缀 |
| `decision.enabled` | `true` | 布尔 | 是否启用工作区决策交互约束（`false` 时不注入也不催办） |
| `decision.enforce` | `true` | 布尔 | 是否启用回合末终态催办（`false` 时仅注入规则、不催办） |
| `compaction.block` | `true` | 布尔 | 命中工作区的会话不再被 DSH 自动压缩（步间压力 / 模型切换 / 溢出恢复），只允许 handoff；手动 `/compact` 不受影响 |
| `stats.retentionDays` | `180` | 7–3650 | 事件保留天数，加载时裁剪 |
| `stats.maxSessions` | `2000` | 100–10000 | 会话索引上限，超出按最近活跃时间淘汰 |
| `stats.rescanMinutes` | `5` | 0–1440 | 自动回填间隔（分钟）。`0` 表示只在启动后回填一次 |
| `stats.autoBackfill` | `true` | 布尔 | 是否自动回填（启动 30 秒后首次执行） |
| `ui.refreshMs` | `15000` | 5000–300000 | 面板自动刷新间隔（毫秒） |

除 `policy.*` 外的字段都能在面板里修改；`policy.*` 只能手写或通过 `POST /config` 修改。

### 校验规则

- 三条阈值必须满足 `软线 < 硬线 < 紧急线`。
- `enabled: false` 只让守卫与故障转移短路，工具照常可用。
- 未知字段会被丢弃并给出 warning；`POST /config` 收到非法值时整体拒绝（400），已存的配置不变。
- 手写的配置有问题时，插件仍能启动：出错的字段组逐个回退为默认值，并在 `/state` 与 `/config` 的 `warnings` 里列出原因。

### 两种持久化模式

| 模式 | 保存位置 | 生效方式 |
| --- | --- | --- |
| `native`（原生） | 当前 profile 的配置（经 DSH 的 config editor） | 字段是 volatile 的，原地热生效，插件不重启 |
| `file`（回退） | `$DSH_HOME/session-relay/config.json`（目录 `0700`、文件 `0600`、原子替换） | 写盘后热替换内存中的配置 |

判定顺序——四项**全部**满足才是 `native`，否则是 `file`：

1. 可选 peer `@deepseek-ai/schemastery` 能解析，并成功构建出 `Config` schema；
2. DSH Loader 传入的行配置是 volatile 引用（即该行按 schema 加载）；
3. 宿主提供 `configEditor` 服务且有 `edit` 方法；
4. 插件由 Loader 管理（存在 `ctx.fiber.entry`）。

当前模式与原因可在 `GET /state`、`GET /config` 的 `persistence` 字段查看（面板顶栏也会显示）。
`file` 模式的 `reason` 取值：`schemastery-not-resolvable`、`schemastery-load-failed`、`schema-shape-unexpected`、
`schema-build-failed`、`no-volatile-refs`、`config-editor-unavailable`、`no-loader-entry`。

### 手写配置

想用文件固定某些值，可在自己 profile 的 `cordis.patch.yml` 里加一条同 id 的 override：

```yaml
- id: session-relay
  config:
    enabled: true
    thresholdTokens: 450000        # 硬线，1000 的倍数
    emergencyThresholdTokens: 480000
```

注意两点：

- 同 id 的 override 会**整体替换**该行的 `config`，不是逐字段合并。
- `native` 模式下这些值由 Loader 按 schema 校验，面板保存后由 config editor 重新写回该行；
  `file` 模式下行配置作为初值，**面板保存过一次后以 `config.json` 为准**。

## HTTP 接口

服务运行在 DSH 宿主进程里，端口随 DSH。前缀 `/api/dsh-session-relay`，全部返回 JSON 且 `Cache-Control: no-store`。

| 方法 | 路径 | 用途 | 参数 / 请求体 |
| --- | --- | --- | --- |
| `GET` | `/health` | 存活探测 | 返回 `{ok, version, active, uptimeMs}` |
| `GET` | `/version` | 名称、版本与仓库地址 | — |
| `GET` | `/state` | 面板首屏数据 | 配置、持久化模式、阈值、KPI、最近 20 个会话、最近 30 条事件、复核方目录、`workspace.seen`、回填与台账状态、`compaction`（守卫状态）、`budget`（最近一次命中步的预算发现，无则为 `null`） |
| `GET` | `/stats` | 聚合统计 | `range=24h\|7d\|30d\|all`（默认 `7d`）、`limitSessions`（1–200） |
| `GET` | `/ledger` | 事件台账，新的在前 | `limit`（0–500，默认 100）、`kind`（逗号分隔）、`sessionId` |
| `GET` | `/handoffs` | 交接文件台账，≤ 200 行 | — |
| `GET` | `/update-check` | 只读检查最新 Release（仅面板按钮触发） | `force=1` 跳过 10 分钟缓存；失败返回 502 与分类码 |
| `GET` | `/config` | 当前配置 | 另含 `warnings` 与 `persistence` |
| `POST` | `/config` | 保存配置 | 完整或**部分**配置对象；合并到已存配置上再校验、持久化、热生效。返回 `{ok, config, warnings, persistence}` |
| `POST` | `/config/reset` | 恢复默认配置 | 必须 `{"confirm": true}` |
| `POST` | `/probe` | 刷新候选的目录可见性 | `{"force": true}` 跳过 60 秒缓存；`reviewers` 可传面板当前的（未保存）候选块，返回体的 `source` 为 `draft` 或 `saved` |
| `POST` | `/probe-routes` | 刷新 Lead / worker 候选的目录可见性 | `{"force": true}` 跳过 60 秒缓存；`lead` / `worker` 可传面板当前的（未保存）配置块（按保存规则校验，失败返回 400 `invalid_routes`），返回 `lead?` / `worker?` 各自带 `candidates` 的目录事实，`source` 为 `draft` 或 `saved`；都不传则描述已保存的两段 |
| `POST` | `/backfill` | 立即回填 | `{"force": true}` 忽略水位（仍按 key 去重）。正在运行时返回 `started: false`、`reason: "already-running"` |
| `POST` | `/stats/reset` | 清空事件、会话索引与回填水位（配置不动） | 必须 `{"confirm": true}`。下一次回填会重新导入日志 |

请求规则：`sec-fetch-site: cross-site` 一律拒绝；带 `Origin` 的请求必须与服务端 origin 完全一致。
写请求（POST）必须二选一：带与服务端一致的 `Origin`，或经服务端自己的回环地址（`Host` 为
`127.0.0.1:<端口>` / `localhost` / `[::1]:<端口>`）到达 —— Desktop 应用的面板走 `dsh-app://app`，
Electron 外壳转发时会删掉 `Origin` 与 `Sec-Fetch-Site`，只保留回环 `Host`。
另外 `Content-Type: application/json`、请求体 ≤ 64 KB。GET 不要求 `Origin`，方便 curl 与脚本。
无 `Origin` 时 `Host` 必须与服务端 origin 精确同源：`localhost` / `127.0.0.1` / `[::1]` 不是可互换别名。

```bash
# 读：不需要 Origin
curl -s "<gui-url>/api/dsh-session-relay/state"

# 写：本机回环 curl 的 Host 已满足门卫；带 Origin 时必须与 GUI 地址一致
curl -s -X POST -H 'content-type: application/json' -H "Origin: <gui-url>" \
  -d '{"force": false}' "<gui-url>/api/dsh-session-relay/backfill"
```

### 错误码

出错时返回 `{"error": {"code": "...", "message": "...", "details": {}}}`。

| HTTP | `code` | 触发条件 |
| --- | --- | --- |
| 404 | `not_found` | 未知路由 |
| 403 | `cross_site` | `sec-fetch-site: cross-site` |
| 403 | `origin_required` | 写请求既没有 `Origin`，也不是经服务端自己的回环地址到达（例如外部 `Host` 或没有 `Host`） |
| 403 | `origin_unavailable` | 请求带了 `Origin`，但服务端 origin 无法确定 |
| 403 | `origin_mismatch` | `Origin` 与服务端不一致 |
| 405 | `method_not_allowed` | 该路由不支持此方法（响应带 `Allow` 头） |
| 403 | `non_loop_back` | Web 服务绑定在非 loopback 地址时的写请求 |
| 415 | `unsupported_media_type` | `Content-Type` 不是 `application/json` |
| 413 | `payload_too_large` | 请求体超过 64 KB |
| 400 | `invalid_json` | 请求体不是合法 JSON |
| 400 | `invalid_range` | `range` 不是四个取值之一 |
| 400 | `invalid_config` | 配置校验失败，`details` 按字段给出原因 |
| 400 | `invalid_routes` | `/probe-routes` 传入的 `lead` / `worker` 块未通过保存校验，`message` 为该块的第一条错误 |
| 400 | `confirmation_required` | 需要确认的接口没带 `confirm: true` |
| 409 | `config_edit_failed` | config editor 拒绝了写入（例如被更高优先级的层覆盖） |
| 502 | `update_check_*` | 「检查更新」失败：`timeout` / `network` / `rate_limited` / `refused` / `no_release` / `bad_response` / `failed` / `unavailable`，`message` 为简短、无路径的说明 |
| 500 | `internal_error` | 其它错误，细节只在宿主日志里 |

检查顺序：路由（404）→ 同源门卫（403）→ 方法（405）→ loopback 检查（403）→ 请求体（415 / 413 / 400）→ 处理函数。

## 统计口径

### 数据文件

都在 `$DSH_HOME/session-relay/` 下（目录 `0700`、文件 `0600`）：

| 文件 | 内容 |
| --- | --- |
| `events.jsonl` | 事件台账，只追加。≥ 8 MB 时轮转为 `events.1.jsonl`、`events.2.jsonl`（共保留 2 份），加载时按 `stats.retentionDays` 裁剪 |
| `sessions.json` | 会话索引（首见、最近活跃、活跃时长、峰值压力、按日活跃），防抖 5 秒原子写 |
| `backfill.json` | 回填水位：每个会话日志的 `{mtimeMs, size, lastSeq}`、跳过原因与最近 20,000 条去重 key |
| `config.json` | 仅 `file` 模式存在 |

### 事件类型

| `kind` | 含义 |
| --- | --- |
| `relay_due` | 注入了一条接力提醒（`origin: live` 或 `backfill`） |
| `bootstrap_grant` | **仅实时**：handoff、审批记录与复核回执按 sha256 完整绑定，并已授予完全访问 |
| `workspace_grant` | **仅实时**：命中的规则路径列在宿主授权文件里，会话被切到 `danger-full-access`。每会话首次一条（key `workspace_grant#<sessionId>`；remount 后再次授予会被同一 key 去重），`meta.ruleId` 是授予所依据的规则 id。会话已是完全权限时只标记、不记这一条 |
| `bootstrap_seen` | **仅回填**：日志里出现了 bootstrap 提示词。日志无法证明提权发生过，所以只记「看到」 |
| `failover` | 一次路由切换（`meta.resume`：`deferred` 等待失败回合关闭后续跑 / `immediate` 宿主无 `whenIdle()`，立即排队） |
| `failover_resume` | **仅实时**：切换后自动继续——通知已交给 `followup()` 一次即记一条（不代表已被领取；key `failover_resume#<通知 id>`；`provider` / `model` 为续跑所用路由：切换目标，或扫描时 `agent.model.current()` 的 pending 选择，取不到才回退通知的 `relay-meta`；`meta.trigger` 为 `idle` 失败回合结束后 / `created` 会话重新打开时 / `mount` 插件重新加载时；`meta.code` 为触发切换的失败码）。不计入「故障转移」次数 |
| `route_switch` | **仅实时**、不去重：插件在路由失败之外改动了会话路由。`meta.source: auto` 为 Lead 策略的选择（`meta.trigger`：`first-step` 首个 step；`route-off-chain` / `route-closed` / `route-unknown` 为运行中会话的路由已不在链内 / 已知关闭 / 不可知时的移动；0.7.5 之前的行没有 `trigger`，按首个 step 读；`meta.reason` 为 `<策略>:<选择原因>`；跳过了已知关闭的路由时 `meta.skipped` 以逗号列出），`meta.source: tool` 为 `relay_route` 调用。成功的切换带 `from`（原路由 provider）/ `to` / `meta.fromModel` / `meta.fromEffort` / `meta.effort`，计入「路由切换」次数 `routeSwitches`；被拒绝的调用只带 `provider` / `model`（所请求的路由）与 `meta.refused`（`locked` / `not-in-chain` / `effort` / `unregistered`），不计入次数。会话原本就在目标路由上的 `relay_route` 不算切换、不记；无 owning agent 的调用不记；插件禁用、未命中工作区或（`excludeSubagents` 开启时）子代理会话不记；`from` 在写行时读取，并发调用各记各自真正做出的变动 |
| `reviewer_pick` | `relay_reviewers pick` 成功一次 |
| `handoff_seen` | **仅实时**：bootstrap 审批门禁拒绝自动提权（`meta.gate=deny`、`meta.code`、`meta.reasons` 计数）。不参与交接 KPI |
| `decision_nudge` | **仅实时**：`agent/turn-stopping` 回合末催办成功一次（key `decision_nudge#<sessionId>#<turn>`，`meta.turn` 为回合号） |
| `compaction_blocked` | **仅实时**、按键去重：禁止压缩守卫拦下一次 DSH 真正要做的自动压缩（key `compaction_blocked#<sessionId>#<trigger>`，每个会话 × 触发一条；`meta.trigger` 为 `pressure` / `context-overflow` / `model-switch` / `region`，`meta.method` 为被拦的入口（`compactIfNeeded` / `compactPressure` / `compactRegion`），`meta.threshold` 为被拦时对照的后端阈值（溢出与容量未知时缺省），`meta.measured` 为判定所用的 `measure` 值（未实测时缺省），`meta.unverified: true` 标记 fail-closed 的未实测拦截（汇点行恒有）；带首次拦截时的 `pressureTokens` 与当前路由）。压力未到后端阈值的询问原样放行、不记。计入会话行与 `totals` 的 `compactionBlocked` |
| `compaction_guard` | **仅实时**：禁止压缩守卫自身的生命周期事件。`meta.state` 为 `lost`（包装丢失，`meta.reason`：`inject-cleanup` 子 fiber 清理 / `service-unset` 服务注销 / `dispose` 卸载 / `inject-reload` 注入回调重包失败 / `service-replaced` 实例在其 realm 中已被替换（宿主平面单槽比对，或同 realm 自解析发现 store 槽已换如同 fiber 重载） / `service-disposed` 已包装实例提供方 fiber 处于失活/终态（状态 0/3/4）的自愈清扫，`meta.realm` 为丢失引擎所属 realm：`preset` / `agent` / `host`；跨多个 realm 卸载的 `lost{dispose}` 省略 `meta.realm`）、`armed`（重新就位，`meta.trigger`：`inject` 注入回调包装 / `internal/service` 服务通知 / `pre-step` 步间自愈 / `request-error` 溢出恢复自愈，`meta.realm` 为 `preset` / `agent` / `host`）或 `failed`（自愈未就位，`meta.reason` 与 `meta.error` 为当次尝试原因——仅 `failed` 行带 `meta.error`，域内尝试原因不被宿主平面 `engine-unavailable` 覆盖）。除跨 realm 卸载的 `lost{dispose}` 外均带 `meta.realm`，另带 `meta.inject` / `meta.attempts` / `meta.level` 等标量诊断；`lost` / `armed` 不去重（键含时间与单调序号），`failed` 按 `compaction_guard#failed#<sessionId 或 global>#<reason>` 去重（每会话每原因至多一条）。守卫命中非子代理会话上下文时附 `sessionId` / `cwd` / `workspaceId` / 路由，否则不附会话字段。`lost`（引擎级，不带会话归属）只计入 `totals.compactionGuardLost`；`failed`（带会话归属）计入会话行与 `totals` 的 `compactionGuardFailed` |
| `relay_due`（预算封顶时） | 触发线为 `min(硬线, 模型消息预算 − 余量)` 时多带 `budgetTokens` / `relayLineTokens` 与 `meta.budgetCapped: true`（见[禁止压缩](#禁止压缩no-compaction-guard)） |

### 口径

- **监控会话**：cwd 命中工作区规则、且有活动记录的会话。未命中的会话不进统计。
- **活跃时长 `activeMs`**：把会话的每次活动按时间排序，**相邻间隔 ≤ 5 分钟的差值累加**。
  只有向前推进的观测才累加，所以迟到的回填不会把时间重复计入。`wallMs` 是首见到最近活跃的墙钟时长。
- **接力触发**：`relay_due` 事件的条数，也就是实际注入提醒的次数（不是越过硬线的次数）。
  实时与回填用同一个身份 `relay_due#<注入消息 id>`（没有 id 的旧日志回退为 `relay_due#<sessionId>#<seq>`），
  所以强制回填不会与实时记录重复计数。`failover` 同理。
- **路由切换 `routeSwitches`**：成功的 `route_switch` 条数（首个 step 的策略选择 + `relay_route` 切换），与「故障转移」（`failover`）
  分开计；`totals.routeSwitches` 与会话行的 `routeSwitches` 同口径，被拒绝的调用不计。
- **拦截压缩 `compactionBlocked`**：`compaction_blocked` 行数（每会话 × 触发至多一条），`totals` 与会话行同口径；
  旧版 `sessions.json` 没有该字段时从 0 起算，`totals` 始终按台账行统计。
- **拦截器丢失 / 未就位**：`totals.compactionGuardLost` 为 `compaction_guard` 中 `meta.state` 为 `lost` 的总条数（仅 `totals` 全局口径，
  含引擎注销与插件卸载，不设会话行字段）；`compactionGuardFailed` 为 `meta.state` 为 `failed` 的条数（按会话 × 原因去重），会话行与 `totals` 均有，
  旧 `sessions.json` 缺字段从 0 起算。
- **累计交接**：**只来自 HANDOFF 文件扫描**，按审批时间归入统计范围（没有审批记录则按文件修改时间）。
  `bootstrap_*` 事件不参与计数，避免重复。
- **按复核方**：`picks` 来自 `reviewer_pick` 事件；`handoffs` 来自交接文件审批记录里的 `reviewer` 字段。
- **聚合上限**：按日 ≤ 90 天（范围内补零）、按工作区 ≤ 20 行、按复核方 ≤ 16 行、会话明细 ≤ 200 行；聚合结果缓存 5 秒。
- **软线**不产生事件，也不出现在任何 KPI 里。

### HANDOFF 文件扫描

扫描根是所有路径规则对应的目录，加上项目标记规则最近命中的项目根（每条规则 ≤ 5 个）。
只扫描 `<根>/docs` 之下、文件名匹配 `HANDOFF_*.md` 的文件；遍历有上限（深度 ≤ 4、目录 ≤ 500、条目 ≤ 20,000、行 ≤ 500），
**不跟随符号链接**。每个文件读前 64 KB 取 `relay_status:`（取最后一次出现）与「旧会话」id，
sha256 只覆盖前 512 KB（超出时标为「部分哈希」）。同目录的 `<文件名><approvalSuffix>` 若存在，
会解析出审批人、结论、`handoff_sha256`、`relay_id` 与审批时间。内容相同的文件按 sha 合并为一条，最多保留 200 行，缓存 60 秒。

## 安全与隐私

- **同源与回环**：HTTP 接口挂在 DSH 自带的 Web 服务上，跨站与异源请求一律 403；写请求要求同源 `Origin`，
  或必须经服务端自己的回环地址到达（Desktop 外壳转发面板请求时会删掉 `Origin`）。
  如果 Web 服务绑定在非 loopback 地址，所有写请求都会被拒绝——本版本没有自己的鉴权。
  请让 DSH 的 Web 服务保持监听回环地址。
- **读接口没有鉴权**：GET 不要求 `Origin`，凡能连上该端口的进程都能读。`/state`、`/stats`、`/ledger`、`/handoffs`
  的成功响应里包含会话的工作目录绝对路径、会话 id、provider / model 名、交接文件的相对路径与 sha256
  （面板显示所需）。请勿把这些输出贴到公开场合。
- **错误脱敏**：错误消息里若出现数据目录、会话目录、`$DSH_HOME`、用户主目录、进程工作目录或路径工作区，
  会被替换成占位符；形如绝对路径的片段替换为 `<path>`；非插件自有的错误统一返回 500 的通用文案，原始信息只进宿主日志。
- **写入范围**：插件只写 `$DSH_HOME/session-relay/`（`native` 模式下配置由 DSH 的 config editor 写入 profile）。
  不修改工作区里的任何文件；扫描交接文件与读取会话日志都是只读，不跟随符号链接。
- **只存元数据**：事件只记录 cwd、时间、token 数、模型名、handoff 路径与 sha 等。不记录对话正文；
  形如 `apiKey`、`token`、`secret`、`password`、`credential` 的字段名会被丢弃，自由文本的值有长度上限。插件不读取凭据。
- **提权有门槛**：只有 schedule 投递、且 handoff、审批记录与复核回执按 sha256 完整绑定的 bootstrap 会话才会被授予完全访问；
  `reviewers.enforce` 开启时还在 turn 1 / step 1 授予时核对审批记录与回执终审块写的复核方均为链内已启用候选（识别已投递会话不核链，已授权限不回滚）。
  路径做词法 + realpath 双重 containment 并拒绝符号链接，三类文件都有大小上限且读取时校验 size / mtime 不变。
  **门禁拒绝的是自动提权，不是执行**：会话保持默认权限，只多一条说明原因的通知，台账记 `handoff_seen`。
- **第二条提权路径由你在宿主侧显式开启**：把可信目录的绝对路径写进 `$DSH_HOME/session-relay/full-access.json`
  （`0600`，属主为当前用户；root 运行同样要求属主一致，owner-only 的 `0400`/`0700` 也可）后，该路径规则命中的非子代理会话在下一个 step 开始时被切到 `danger-full-access`，
  **不经过上面的门禁**——这是你写下的常设授权，而不是插件替你做的判断。每个会话每次挂载至多授予一次；remount 后可能
  再次 `set`，但台账按会话 key 去重，**每个会话只记一条** `workspace_grant`。移除路径**只阻止之后的授予，不回滚**已经
  提权的会话；`enabled` 关闭后这条路也一并停止。
- **这条路径的信任边界是「谁能改这个文件」。** 插件从不写它，HTTP 配置也不接受 `fullAccess`，所以受限会话不能像改配置那样
  在下一 step 给自己提权。文件默认位于 `$DSH_HOME`（通常不在任何工作区内），沙箱内的工作区写权限够不到它；如果某个会话的
  工作目录包含该文件（例如以 `$HOME` 为 cwd），实现会拒绝给这个会话提权。`project-id` 规则永不授权，因为匹配用的
  `project.yaml` 在工作区内可写。文件无效时 fail closed：不授予任何路径，并在设置页给出错误码。`/state` 与 `/config`
  只返回与已配置 `path` 规则匹配的授权路径和文件内总数，文件里其余（未配置的）路径不会被回显。
- **写接口没有自己的鉴权这一点没有改变。** 本机能向回环端口发写请求的进程仍可修改其他配置，但不能再从 HTTP 打开完全权限；
  唯一能授权的是宿主侧文件。Web 服务绑定在非回环地址时所有写请求都被拒绝。
- **联网情况**：插件默认不发起网络请求。唯一的联网功能是设置页的「检查更新」：点击后宿主向
  `api.github.com` 请求本仓库的最新 Release（不带凭据、Cookie 或会话数据，失败不自动重试，结果缓存 10 分钟，
  受 GitHub 每小时 60 次的匿名限额约束）；不点击就不会有任何请求。其他联网只发生在「探测」调用宿主的
  `llm.listModels()` / `llm.listProviders()` 时，是否联网取决于对应 provider 的适配器；插件从不发起模型推理调用。
- **对会话的影响**：达到硬线时插件会向当前 step 追加一条提醒消息；故障转移后在失败回合关闭时把一条后续消息排进下一回合并自动开启它。关闭 `enabled` 或卸载插件后不再有这两种消息。

## 已知限制与 Backlog

### 已知限制（当前行为）

- 复核方、Lead 与 worker 的「探测」只是目录可见，额度、凭据、思考档位均未验证。
- 门禁约束的是**审批记录与回执里写的**复核方：它决定一次复核能否换来下一会话的提权，拦不住会话先用链外模型跑一遍复核再重做——那一次调用的成本由派单的会话自负。
- Lead 链与各路由的思考档在「设置 → Lead 指挥链」配置，默认即原来的 A / B / C；`lead.strategy` 默认 `inherit`，不会擅自改会话模型。
- 软线只用于 `relay_status` 的状态展示。
- **禁止压缩把一个此前被压缩掩盖的配置事实暴露出来**：glm-5.4 适配器 `contextWindow: 512000` / `maxTokens: 65536` 下，
  输入 + 输出预留必须落在 512k 内，消息预算为 446,464——默认硬线 450k 与紧急线 480k 都在预算之上。插件因此把接力线封顶到
  预算减去余量（`relay_due` 在 `min(硬线, 预算 − 65,536)` 触发，本机即 380,928），既避免会话在 ~446k 被供应商以超窗拒绝而 `relay_due` 尚未注入，也让带通知的那次请求放得下；
  `relay_status.budget` / `/state.budget` 报出超出预算的线。要让台账里的 `thresholdTokens` 与实际触发线一致，建议把三条线
  下移到封顶线 380,928 之下（例如软 320k / 硬 350k / 紧急 370k；旧的「380k / 400k / 430k」已失效）或把该模型的 `maxTokens` 降到 32768（预算 479k、封顶线 413,696）；余量不覆盖单步超过 65k tokens 的超大输入，遇此走更大窗口路由或手动 `/compact` 交接。手动 `/compact` 仍可用作逃生口。
- 禁止压缩的范围沿用插件既有的「子代理」判定（`isSubagentHeader`：`parentSession` 或 `origin: 'subagent'`），`side` / `rewind`
  与带 `parentSession` 的历史 fork 也在其中：`excludeSubagents: true`（默认）时这些会话不被拦截，仍由 DSH 自动压缩；要把它们
  一并纳入，关闭 `excludeSubagents`。
- 同一引擎上同时挂载两份插件（非常规）时，**后挂载的那份先卸载**会移除实例上的包装，让仍在运行的先挂载那份静默失去守卫（先挂载的那份先卸载则无事，它的还原函数已被后挂载者耗尽）；常规只挂载一份，不受影响。
- 故障转移只对已校验的 bootstrap 会话生效；同一 provider 多模型时按实际失败 model 定位，无法确定时才回退并记台账。切换后会自动开启下一回合并消耗新路由的额度；用户在失败回合里按下停止则不续跑。
- **`worker.enabled` 默认开启**：升级后命中工作区的 `relay_due` 会多一行分工提示；没有 `智谱-glm-a` / `智谱-glm-b` 时请改候选或关闭。
- 工作区「完全权限」只认宿主授权文件里的**精确路径**，且只能授权 `path` 规则；文件必须由用户维护，插件不提供
  创建或修改它的入口。它同样不经审批门禁，见[安全与隐私](#安全与隐私)。
- **0.2.x 的弱审批不再自动提权**：没有 `review_file` / `review_sha256` 的旧审批会以 `approval-review-unbound`
  被拒绝。重新复核并写入带绑定的审批，或由用户手工授权；插件不会为了兼容旧数据而放宽校验。
- 「累计交接」依赖工作区里有符合命名约定的 `HANDOFF_*.md`（及其审批记录），没有这些文件时为 0。
- 历史回填只能还原日志里有的内容：旧日志里若没有插件注入的提醒，就没有历史的「接力触发」。
- `enabled` 关闭期间不记录实时活动（回填仍可补上日志里的历史）。
- `policy.*` 只能手写或走 HTTP；`POST /stats/reset` 没有面板按钮。
- 注入的接力提醒与决策交互约束均为固定中文模板；开启回合末终态催办（`decision.enforce`）时，凡未以精确完成句「已完成，无需决策」收尾的 turn（包括曾提问后用普通文本收尾的 turn）都会至多尝试一次催办（扫描未知时跳过本次、`steer` 失败同回合不重试，均不保证出现）。该机制不能阻止 `turn/end`。
- 开发与测试在 macOS + Node 22 上完成，Windows / Linux 未实测。
- **界面未经真实浏览器目检**：开发环境没有浏览器自动化。侧边栏与面板的 slot 注册、四个页签的元素树、
  文案键一致性、样式只使用主题 token 等由桩测试覆盖，但图标、亮暗主题与窄屏下的实际观感仍待用户确认，文档也暂无截图。

### Backlog（尚未实现）

- 真实的额度 / 凭据探测（需要发起真实调用）。
- `round-robin` 复核方策略。
- 非 loopback 部署下的鉴权与显式放行。
- 复核方候选的 `round-robin` 策略（Lead 链已有 `round-robin`）。
- 可配置的复核 rubric（语义复核仍由外部复核子代理负责）；只读预检工具 `relay_handoff_check` 已于 0.5.0 实现。
- `handoff_seen` 的界面呈现与筛选；界面截图与亮暗主题细节的进一步打磨。

不会做（非目标）：替代项目脚本 `session_relay.py`、自动创建复核子代理、文件系统浏览器、多用户 / 远程鉴权、自更新。

## 从 0.5.0 升级

- **新增 `lead` / `worker` 配置段**：都有内置默认值，无需迁移；`lead.strategy` 默认 `inherit`，升级后主模型行为与 0.5.0 一致。
- **`worker.enabled` 默认开启**：命中工作区的 `relay_due` 会多一行「分工（Lead 指挥链）」，提示先 `relay_worker(action=pick)` 再派实现子代理。没有默认的 `智谱-glm-a` / `智谱-glm-b` 时，请在「设置 → 干活模型」改候选或关闭。
- **provider / model 正则放宽为 Unicode**：`智谱-glm-a` 这类 CJK provider id 现在可以保存；原有 ASCII 值不受影响。
- **新增只读工具 `relay_lead` / `relay_worker`** 与设置页两张卡片（Lead 指挥链 / 干活模型）；工具总数变为 7 个。
- **故障转移更精确**：同一 provider 配置多个模型时不再重选刚失败的 model，并在台账记录 `meta.fromModel` / `meta.exactRoute`。
- 从 0.4.5 或更早版本升级会同时获得 0.5.0 的 `relay_handoff_check`；安装后仍需重启 DSH。

## 从 0.4.0 升级

- **终态判定修正，历史 ask 不再免疫**：0.4.0 只要本 turn 曾调用 `ask_user_question` 就跳过回合末催办；0.4.1 改为检查本 turn 最新一条 `assistant/message` 的正文。只有整个规范化正文恰好是「已完成，无需决策」才免催（忽略所有空白与结尾的 `。．.!！`）；把该句埋在长总结、额外说明或选项正文里都不算。
- **可能多一次催办**：曾经提问、之后又继续多个步骤并以普通文本收尾的 turn，现在会收到一次 `decision_nudge`（0.4.0 的事故形态）。这是修复目标；模型回复一行精确完成句即可免催。机制仍是 best-effort：每 turn 至多一次 `agent.steer`，不能阻止 `turn/end`，也不保证模型一定配合。
- **relay_due 收口文案**：交接完成后的第 5 步改为：若还需要用户决定下一步（例如立即开新会话 / 先审阅 handoff / 暂停），必须调用 `ask_user_question` 给出 2–4 个选项；只有用户已明确停止时才直接转只读并报告 `RELAY-APPROVED`。
- **配置无需迁移**：`decision.enabled` / `decision.enforce` 的键名、默认值与作用域不变；事件台账里的 `decision_nudge` 语义不变。

## 从 0.3.2 升级

- **新增默认开启的决策交互约束（`decision: { enabled: true, enforce: true }`）**：升级后，命中已配置工作区规则的会话会在每回合首步注入 `[DSH-RELAY-DECISION]` 规则，并在回合末至多尝试催办一次（0.4.0 当时的条件是「本回合未调用 `ask_user_question`」；0.4.1 起改为终态判定，见[从 0.4.0 升级](#从-040-升级)，纯问答回合也同样至多尝试一次，均不保证出现）。若只想要规则注入而不想要回合末自动催办，可在「设置 → 高级」关闭「回合末催办（decision gate）」；若要完全关闭，关闭「工作区决策交互约束」即可。
- **新增事件类型 `decision_nudge`**：只在回合末催办成功时产生。若之后回滚到 0.3.2，旧版本加载台账时会把这类行当作未知类型丢弃，不影响其余统计与配置。

## 从 0.3.1 升级

- **新增宿主授权文件 `full-access.json`**：默认不存在 = 不授权，升级后行为与 0.3.1 完全一致。需要时创建
  `~/.dsh/session-relay/full-access.json`（或 `$DSH_HOME/session-relay/full-access.json`），写入
  `{"version":1,"paths":["/absolute/trusted/path"]}`，并 `chmod 600`；设置页只展示状态与指引。语义见
  [「完全权限」（宿主授权文件）](#完全权限宿主授权文件)与[安全与隐私](#安全与隐私)。
- **`workspaces[].fullAccess` 不是配置字段**：`POST /config` 会把它当未知字段丢弃并告警；profile patch 会被真实
  schemastery 保留，但插件挂载后的 `sanitizeConfig` 会清洗它。两条路径都不产生授权，授权只看上面的文件。
- **新增事件类型 `workspace_grant`**：只在宿主授权文件触发提权时产生。若之后回滚到 0.3.1，旧版本加载台账时会把这类行当作
  未知类型丢弃；已经被授予的会话权限不受插件版本影响。

## 从 0.3.0 升级

- **默认工作区规则已移除**：0.3.0 及更早版本内置一条项目标记示例规则（其中的内部项目代号已从仓库清除）；
  0.3.1 起 `workspaces` 默认为空。升级后若之前依赖默认规则，请在「设置 → 工作区规则」里添加一条路径前缀或
  项目标记规则并保存；已经保存过显式规则的配置不受影响。
- **新增「检查更新」**：设置页底部的只读按钮；联网口径见[安全与隐私](#安全与隐私)。

## 从 0.4.2 之前的版本升级（包名改为带 scope）

0.4.2 把 npm 包名从 `dsh-session-relay` 改成 `@joypatmos/dsh-session-relay`，因为裸名在 npm 上属于另一个插件。
仓库地址、HTTP 前缀 `/api/dsh-session-relay`、数据目录 `$DSH_HOME/session-relay/` 和插件行 id `session-relay`
都不变，`/version` 接口返回的 `name` 也仍是 `dsh-session-relay`；变的只有包名。

**开始之前**：迁移完成前不要重启 DSH，也不要触发 profile 重组。旧名目前能从 profile 的 `node_modules` 解析到，
scoped 名还解析不到（`MODULE_NOT_FOUND`）；而 profile 里 name 不匹配的覆盖行会被整段跳过。

1. 备份 profile 的 `cordis.patch.yml`、`package.json`、`pnpm-lock.yaml`（复制成带时间戳的副本）。
2. 移除旧包：`plugin_manager remove_bundle dsh-session-relay`。它**不会删除** profile `cordis.patch.yml` 里已有的
   `- id: session-relay` / `name: dsh-session-relay` / `config: …` 覆盖行，这一行通常会留在原地。
3. 按[安装](#安装)装上新包（方式 A/B 用本仓库目录，方式 C 用 npm 包名）。
4. **显式修改那条覆盖行**：保留 `id: session-relay`，把 `name:` 改成带双引号的 `"@joypatmos/dsh-session-relay"`，
   `config` 原样保留。DSH 对覆盖行做名称断言，`name` 与 bundle 插入的行不一致时会记录 name mismatch 并跳过，
   手写的阈值、工作区规则、复核方都不会生效。如果该行确实不存在，从第 1 步的备份里把整段 config 恢复回来。
5. 确认 profile 的 bundle 列表和依赖里只有 `@joypatmos/dsh-session-relay`，没有 `dsh-session-relay`。
6. 重启 DSH，核对：`session-relay` 只有一行；`/version` 返回 `0.4.4`；`/config` 读回的阈值、工作区规则、复核方与
   迁移前一致。
7. 统计数据在 `$DSH_HOME/session-relay/` 下，不受影响。

**回滚**：把第 1 步备份的 patch / manifest / lock 放回后，**必须重新安装依赖**以重建旧的 `node_modules` 链接，
只恢复文件不够；然后重启 DSH。

## 从 0.1.0 迁移

0.1.0 是随项目仓库维护的旧插件，通过 profile 的 `link:` 安装。0.2.0 是独立包，包名与插件行 id 不变
（`dsh-session-relay` / `session-relay`），默认值与旧的生产配置一致，行为不变。

1. 先移除旧的 bundle（`plugin_manager remove_bundle`），再按[安装](#安装)装上新包。
2. 确认 profile 里只有一份 `dsh-session-relay`，然后重启 DSH。
3. 旧版在 profile 行里手写的阈值（`thresholdTokens` 等）仍然有效；其余设置请到面板里确认一遍。
   新配置模型里不存在的旧字段会被忽略并记 warning。

详细变更见 [CHANGELOG](CHANGELOG.md)。

## 开发

```bash
npm run check   # 语法检查 + 全部测试 + 打包检查（CI 执行的就是它）
npm test        # 只跑测试：node --test test/*.test.mjs
```

测试基于 `node:test`，全部使用虚构数据：临时的 DSH Home、假的 cordis 上下文、运行时用 `zstdCompressSync`
生成的多帧日志，不接触真实的 `$DSH_HOME`。`native-schema.test.mjs` 在能解析到真实的
`@deepseek-ai/schemastery` 时校验 schema，解析不到时跳过。

| 文件 | 覆盖 |
| --- | --- |
| `test/config.test.mjs` | 默认值、逐字段与跨字段校验、合并、两种持久化模式的写入与拒绝路径 |
| `test/workspaces.test.mjs` | 路径边界、项目标记任意深度、子代理排除、缓存失效 |
| `test/full-access.test.mjs` | 宿主授权文件的格式、路径规范化、权限 / 属主 / 符号链接 / 大小 / 条数边界，无效文件 fail closed |
| `test/guard.test.mjs` | 阈值上下、只注入一次、停用短路、紧急文案、软线不产生事件、宿主授权文件的授予 / 不重复 / 不回滚 / 子代理与包含文件 cwd 的保护 |
| `test/decision.test.mjs` | 决策约束每回合首步注入与去重、中途挂载、跨挂载会话面幂等、独立 `source.kind` 不压制 `relay_due`、回合末终态催办（历史 ask 不免疫 / 精确完成句免催 / 完成句埋在长文不免催 / 至多一次尝试 / 无 assistant 与 20,000 安全上限、空洞、异常跳过告警 / 5,000 Map 淘汰）、配置与 `relay_status` / 原生 schema |
| `test/bootstrap.test.mjs` | 绑定提权与事件、多轮复核、篡改 / 伪造 sha / 审批不符 / 缺失 / 超大、回执负例、旧弱审批拒绝、复核方链（链外 K3.2 审批 deny / 链内 `provider/model` 与裸名 grant / `enforce: false` 放行且通知不含链硬性要求 / 授权后禁用该复核方并重挂仍识别 `bootstrapSession` 与故障转移而新投递拒提权）、handoff / 回执 / 审批的路径越界与 symlink、归档回退、deny 不抑制 `relay_due` |
| `test/handoff-gate.test.mjs` | 终审块解析（多轮 / 末块优先 / 无 fence / `reviewer:` 行）、完整 sha 校验、unbound、字段级多原因、`checkApproval` / `evaluateBootstrap` 的复核方链核对（裸审批配链外 / 禁用回执拒绝、启用账号放行、自定义 id 与 `provider/model` 互通、含 `/` 裸模型名、大小写不敏感、120 字符截断）与回执 reviewer 一致性 |
| `test/failover.test.mjs` | A → B → C、次数上限、非路由错误不切换、`relay_route` 白名单；切换后等待 `whenIdle()` 自动续跑、用户停止不续跑、`agent/created` 与挂载扫描解锁已卡住的会话、`relay-meta` Unicode |
| `test/stats.test.mjs` | 追加 / 轮转 / 裁剪、聚合与范围、`activeMs`、实时 + 强制回填不双计 |
| `test/zstd-frames.test.mjs` | 单帧 / 多帧 / 截断尾帧 / 伪魔数 |
| `test/backfill.test.mjs` | 多帧日志解析、水位、重复回填、`bootstrap_seen`、真实会话库只读抽样（没有时跳过） |
| `test/handoffs.test.mjs` | 台账扫描、审批解析、sha 去重、扫描边界 |
| `test/reviewers.test.mjs` | 两种策略、目录探测缓存、`catalogAvailable` / `probed` 语义、`checkReviewerChain` / `parseReviewerName`（禁用 / 链外 / 裸名 / 自定义 `id` 精确分支 / 含 `/` 裸模型名 / 大小写不敏感 / `enabledChainLabel` / 无链）、`enforce` 标志 |
| `test/lead.test.mjs` | Lead 四种策略、worker 选择、两个只读工具、`relay_due` 分工行、失败不重试与轮询游标、配置驱动故障转移 |
| `test/api.test.mjs` | 每条路由的状态码、同源门卫、请求体规则、错误脱敏、`fullAccess` 只读（HTTP 丢弃该字段，`/state` 报告宿主文件） |
| `test/host-wiring.test.mjs` | 路由注册与注销、config editor 接线、两种持久化模式的装配 |
| `test/native-schema.test.mjs` | 用真实 schemastery 校验 schema 的默认值、volatile 与取值范围 |
| `test/client.test.mjs` | 桩环境驱动客户端：slot 注册、四个页签、保存失败保留草稿、导出转义、文案键一致、「完全权限」只读状态与 `workspace_grant` 的呈现 |
| `test/helpers.mjs`、`test/fixtures/` | 共享的假 ctx、临时目录、会话日志与 handoff 样例 |

`node scripts/sample-backfill.mjs --limit 20` 可以只读抽样真实的会话日志并打印解析统计，
不写任何文件，输出里不含路径、用户名或会话 id。

### 目录

| 路径 | 作用 |
| --- | --- |
| `index.js` | 宿主入口：配置、守卫、bootstrap 提权、Lead 选择、故障转移、七个工具、HTTP 路由 |
| `client.js` | 客户端入口：侧边栏入口、主面板、文案与样式 |
| `src/config.js` | 默认值、语义校验、schema、文件回退 |
| `src/workspaces.js` | 工作区匹配与缓存 |
| `src/protocol.js` | 注入消息的标记、解码与构造（路由链由配置驱动） |
| `src/handoff-gate.js` | bootstrap 审批门禁：路径三重校验、有界读取、回执绑定、复核方链核对（`reviewers.enforce`） |
| `src/stats.js` | 事件台账、会话索引、聚合 |
| `src/backfill.js` | 会话日志扫描与解析 |
| `src/zstd-frames.js` | 多帧 zstd 解压 |
| `src/handoffs.js` | HANDOFF 文件扫描 |
| `src/reviewers.js` | 复核方候选、目录可见性、选择策略、`checkReviewerChain` 链约束 |
| `src/lead.js` | Lead 策略（继承 / 锁定 / 可用性 / 轮询）、候选目录与 worker 账号选择 |
| `src/http.js` | 同源门卫、路由表、统一的 JSON 与错误处理 |
| `locale/{zh,en}.json` | 插件管理里显示的标题与描述 |
| `docs/DETAIL.md` | 插件详情页 |
| `scripts/` | `check.mjs`（检查入口）、`sample-backfill.mjs`（只读抽样） |
| `test/` | 测试与样例 |

## 许可

[MIT](LICENSE) © 2026 joypatmos

第三方致谢见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)，安全问题的报告方式见 [SECURITY.md](SECURITY.md)。
