# 事故报告：接力排程间隔过长（session-c5d98baf… 三次把年份写成 2025 被判 `not_future`，误归因 TZID 后改排 08:25）

> 工作区：`the-problem-of-pain-v2-ds`（插件规则 `legacy-project`）。
> 事故会话：`session-c5d98baf…`；新会话：`session-9335347a…`。
> 事故日期：2026-12-25 早晨。**本报告所有叙述与表格中的时间统一为 Asia/Shanghai（UTC+8，写作 `+08`）**；凡逐字引用 JSON 原文中的 `Z` 字段，均紧随其后括注对应的 +08 时刻。
> 本报告 r1 为只读取证后唯一新建文件（未修改任何日志、`the-problem-of-pain-v2-ds` 项目文件、插件代码或配置）；r2 据复核回执与落地实现修订并清洗宿主机路径/完整会话 UUID；r3 据第一轮代码复核回执（`INCIDENT_20261225_schedule_gap_c5d98baf_FIX_REVIEW.md`）修订 §7；r4 据第二轮代码复核回执（`INCIDENT_20261225_schedule_gap_c5d98baf_FIX_REVIEW_R2.md`）与修后实现修订 §7。
> **r2（2026-12-25）**：据复核回执（`INCIDENT_20261225_schedule_gap_c5d98baf_REVIEW.md`）修订 P2×8（复核 P0=0、P1=0，未推翻根因与主要量化结论）；r1 复核绑定 sha `a277e8c9c615f326bca2525855f31dbd181b42c4b26f03e968dbe7b694a49c22`（`a277e8c9…`）。会话 id 统一缩写为 `session-xxxxxxxx…`，DSH 安装目录路径写为包内相对路径以满足仓库卫生规则。
> **r3（2026-12-25）**：代码复核回执（`INCIDENT_20261225_schedule_gap_c5d98baf_FIX_REVIEW.md`，绑定 r2 sha `4de11a5cbcd6cfc09d9f3717981368347b43d7c469d92976e91321946dd7976c`）判定 `CHANGES_REQUESTED`（P1×3、P2×8），据此在 r3 修订：① 年份按 DTSTART 自身时区比对并对跨年宽限；② `suggestRRule` 对 DST 回拨重复时段/非 IANA 缩写时区自校验并回退 UTC `Z`；③ DTSTART 强制 6 位秒、TZID 限 `UTC` 或 IANA `Area/Location`，`date` 文案统一 `date '+%Y%m%dT%H%M%S'`；④ 引入春季跳时缺口拒绝、COUNT/UNTIL 耗尽码与 RRULE 严格化（其中 BY*/跨 DST 耗尽推算过宽的问题由 r4 收窄，见下）。
> **r4（2026-12-25）**：第二轮代码复核回执（`INCIDENT_20261225_schedule_gap_c5d98baf_FIX_REVIEW_R2.md`，绑定 r3 sha `9902e24fc9636a3c932a083c0907619d43cf021d7a43deeb09f14c1b41d0749f`）判定 `CHANGES_REQUESTED`（P0=0、P1×1、P2×4，第一轮 P1×3 已 CLOSED）。r4 按回执修订：① **P1-1 收窄耗尽预检**：含 BY* 部件的规则一律不报 `rrule-no-future-occurrence` / `dtstart-in-past-count1`（过去时给非阻断 `dtstart-in-past` 并说明由 DSH 计算）；跨 DST 转换的非 BY* COUNT 规则也退为保守非阻断提示；② **P2-1 `startDefaults`**：`checkCost`/`BYSETPOS` 前先按 DSH `startDefaults` 补默认 BYDAY/BYMONTHDAY/BYMONTH/BYHOUR/BYMINUTE/BYSECOND（C1–C4 拒、B1 放），并给 2 月 30 日等不可能月份-日组合加非阻断提示 `by-impossible-date`；③ **P2-2 测试**正则兼容 `TZ=GMT` 下 `suggested_rrule` 回退 UTC `Z`；④ **P2-3/P2-4** 收敛「严格对齐」过度声明为「DTSTART 与 RRULE 语法按 DSH 接受集校验；含 BY* 部件的出现次数/耗尽由 DSH 裁决，预检不判定」，并统一协议两处「优先复制 `suggested_rrule`，仅当无法调用预检工具时用 `date`」的顺序与措辞（注：仓库 `reviewers.test.mjs` 的 `claims` 不变量禁止 `relay_due` 文本含子串「可用」，故将回执措辞中的「工具不可用时」写为「无法调用预检工具时」，语义不变）；⑤ 观察项：跨年宽限对称覆盖过去侧（<24h 且年差 1，past-count1 照常报）、`suggestRRule` 对 `leadMs` 过小及 UTC `Z` 回退也自检。详见 §7。

## 1. 摘要

用户问题：旧会话在 2026-12-25 08:13:31 创建了定时任务 `schedule-c2747e52-2f06-446d-bf1b-8037b6d98fbf`（标题「RELAY FAL-REF R2 2026-12-25 08:25」），却定在 08:25 触发，为什么间隔这么长？

**独立核实结论：lead 的核心判断成立，且原始证据比初步结论更硬——根因是旧 lead 连续三次把 `DTSTART` 的年份写成了 `2025`（系统实际时间是 2026-12-25），而 `RRULE:FREQ=DAILY;COUNT=1` 只有这一个已过去近一年的 occurrence，调度器按规则返回 `not_future`。第四次成功不是因为「UTC `Z` 形式优于 `TZID` 形式」，而是第四次恰好把年份写回了 `2026`。**

同时，独立取证对初步结论与任务预设做出五处重要修正/补充（详见 §2、§5、§6）：

1. **第四次成功与格式的差异混淆了两个变量**：前三次 `TZID=Asia/Shanghai` 全部写 `20251225T…`（2025 年），第四次 `DTSTART:20261225T002500Z` 同时换了「格式（TZID→Z）」和「年份（2025→2026）」两个变量。源码 `domain.js` 证明 `TZID` 语法/时区错误会报 `invalid_time_zone` 或 `invalid_rule`，只有 `prepared.next(now)` 找不到严格未来 occurrence 时才报 `not_future`。
2. **旧 lead 不是「不知道当前时间」**：第 2 次被拒后它在推理里幻觉「08:15 已经过了」（seq 933，实际才 08:12:36）；随后主动运行 `date`（seq 939–942）拿到了正确输出 `2026-12-25 08:12:46 CST` 和 `20261225T0815`（**明确含 2026 年**），却在紧接着的第 3 次 `schedule_create`（seq 946）里依然写出 `20251225T083000`。这是抄写/锚定自身上一个错误参数，而非时钟真的不准。
3. **`relay_due` 注入时，排程已经成功、重试已经结束**：`relay_due`（压力 401,463 > 硬线 400,000）台账落盘于 **08:13:31.812**、会话消息 seq 960 落盘于 **08:13:31.814**；而 `schedule_create` 记录已于 **08:13:31.782** 落库、成功结果 seq 957 于 **08:13:31.800** 返回。即 `relay_due` 在排程成功**之后 12–32 ms** 才产生/注入，并非在前三次失败重试期间打断旧会话（修正任务预设中的第 5 条时间关系假设，下文简称「预设 T5」，即「`relay_due` 在三次失败重试期间到达并干扰重试」这一假设的措辞）。
4. **「空等 11 分 29 秒」的精确含义**：`target=new_once` 在首次投递时才真正创建新会话——新会话 `session-9335347a…` 的日志和目录都在 **08:25:00** 才出现。因此不是「一个已启动的新会话内部干等」，而是排程落库（08:13:31.782）到计划触发（08:25:00.000）相隔 **688.218 s（11 min 28.218 s；按整数秒 08:13:31→08:25:00 即 11 min 29 s）**，期间项目工作停摆。
5. **错误结论传播范围已精确圈定**：补注⑦（`TZID 形式本会话实测被判 not_future`）写进了定时任务 `prompt`（seq 956/957），并于 08:25:00 原样投递为新会话首条消息（新会话日志 seq 12），与项目政策 `docs/SESSION_RELAY_POLICY_2b9998bd.md:261` 推荐的 `DTSTART;TZID=Asia/Shanghai:<now+1min>` **直接冲突**。但它**没有**进入 handoff、`.approval.json`、项目政策文件或插件仓库文档；截至取证时（08:25:28，seq 57）以及复核时（08:31，seq 374），新会话日志（仍在增长）中均尚未见新会话复述或执行这条错误经验。

基线对照（`schedule_list` 最新前 50 条快照中 prompt 含 `relay_id：` 的 39 项样本，**非 167 个历史任务全量**）：`scheduledAt − relay_id 时刻` 的中位数为 **138 s（2 min 18 s）**，本次事故为 **783 s（13 min 03 s）**；按「每个 `relay_id` 保留最早排程」去重后，在**本快照可见样本内**的 38 个独立 `relay_id` 中本次是**最大值**（去重中位数 135.5 s 的 5.78 倍）。快照另有 1 个旧格式任务 `schedule-07303c7b…`（prompt 写 `【DSH RELAY BOOTSTRAP · relay-…】` / `relayId`，gap=130 s）被上述筛选排除；纳入后样本为 40 项 / 39 个独立 `relay_id`，原始中位数 135.5 s，去重后最大仍为 783 s（详见 §5.1）。相对首次选定的 08:15 目标多等 **600 s（10 分钟）**；四次排程重试从首次调用到成功结果耗时 **68.489 s（约 68.5 秒）**。

## 2. 时间线

### 2.1 事故前关键锚点（turn 7 背景）

- **08:06:40.102**（seq 855）：turn 6 开始（系统采样时间 08:06:40 后来成为旧 lead 估算「现在」的锚点，到真正排程时已过去 5 分多钟）。
- **08:07:57.861**（seq 906）：turn 6 结束。
- **08:11:49.452**（seq 908）：turn 7 开始，触发源是复核子代理 `ds-handoff-r2` 发来 r2 delta 复核结果 `verdict: READY / p0: 0`（seq 907、911）。
- **08:11:57.109–08:11:57.328**（seq 915–918）：旧 lead 执行 `session_relay.py approve`（生成 `relay_id relay-20261225081157-5b3b411b`，批准文件落盘）与 `bootstrap`（生成 3768 字节的 `/tmp/bootstrap_c5d98baf.txt`），并测得当前压力 `pressure 389122`（已过软线 380,000，尚未到硬线 400,000；seq 918）。按政策此时应调 `relay_handoff_check` 后用 **+1min**（约 **08:12:57**）排程。

### 2.2 seq 925–961 逐条清单（时间均为 +08）

| seq | 时间 (+08) | 类型 | 内容与证据细节 |
| --- | --- | --- | --- |
| 925 | 2026-12-25 08:12:06.343 | `tool/result` | `read` 返回 `/tmp/bootstrap_c5d98baf.txt` 27 行（原始 bootstrap 不含 ⑦ 或 TZID） |
| 926 | 2026-12-25 08:12:06.344 | `step/end` | `{"turn": 7, "step": 2}` |
| 927 | 2026-12-25 08:12:06.370 | `step/start` | `{"turn": 7, "step": 3}` |
| 928 | 2026-12-25 08:12:23.309 | `assistant/message` | turn 7 step 3；tool-call=schedule_create；推理写 `DTSTART;TZID=Asia/Shanghai:20261225T081400`（此处年份是 2026），随后说「Use 08:15 to be safe」，title 定为 08:15 |
| 929 | 2026-12-25 08:12:23.311 | `tool/call` | `schedule_create` target=`new_once` title=`RELAY FAL-REF R2 2026-12-25 08:15`<br>rrule 原文：<br>`DTSTART;TZID=Asia/Shanghai:20251225T081500`<br>`RRULE:FREQ=DAILY;COUNT=1`<br>年份 = **2025（2025 年，错误年份）**；prompt 含补注⑦ = 否 |
| 930 | 2026-12-25 08:12:23.325 | `tool/result` | `schedule_create` 拒绝：`code="not_future"`，`message="rrule must contain an occurrence strictly in the future."` |
| 931 | 2026-12-25 08:12:23.326 | `step/end` | `{"turn": 7, "step": 3}` |
| 932 | 2026-12-25 08:12:23.336 | `step/start` | `{"turn": 7, "step": 4}` |
| 933 | 2026-12-25 08:12:36.499 | `assistant/message` | turn 7 step 4；tool-call=schedule_create；推理误判 `08:15 has passed (it's now ≥08:15)`（实际才 08:12:36） |
| 934 | 2026-12-25 08:12:36.501 | `tool/call` | `schedule_create` target=`new_once` title=`RELAY FAL-REF R2 2026-12-25 08:19`<br>rrule 原文：<br>`DTSTART;TZID=Asia/Shanghai:20251225T081900`<br>`RRULE:FREQ=DAILY;COUNT=1`<br>年份 = **2025（2025 年，错误年份）**；prompt 含补注⑦ = 否 |
| 935 | 2026-12-25 08:12:36.510 | `tool/result` | `schedule_create` 拒绝：`code="not_future"`，`message="rrule must contain an occurrence strictly in the future."` |
| 936 | 2026-12-25 08:12:36.510 | `step/end` | `{"turn": 7, "step": 4}` |
| 937 | 2026-12-25 08:12:36.518 | `step/start` | `{"turn": 7, "step": 5}` |
| 938 | 2026-12-25 08:12:46.459 | `assistant/message` | turn 7 step 5；tool-call=bash；推理 `maybe now is past 08:19?` 决定用 date 查当前时间 |
| 939 | 2026-12-25 08:12:46.460 | `tool/call` | `bash` command=`date '+%Y-%m-%d %H:%M:%S %Z'; date -v+3M '+%Y%m%dT%H%M'` |
| 940 | 2026-12-25 08:12:46.470 | `job/registered` | `{"jobId": "bash-b8b368bc3c15442c", "owner": "session-c5d98baf…", "kind": "bash", "label": "date '+%Y-%m-%d %H:…` |
| 941 | 2026-12-25 08:12:46.480 | `job/settled` | `{"jobId": "bash-b8b368bc3c15442c", "owner": "session-c5d98baf…", "kind": "bash", "label": "date '+%Y-%m-%d %H:…` |
| 942 | 2026-12-25 08:12:46.481 | `tool/result` | `date` 输出原文两行：`2026-12-25 08:12:46 CST` 与 `20261225T0815`（明确给出 2026 年与 08:15） |
| 943 | 2026-12-25 08:12:46.482 | `step/end` | `{"turn": 7, "step": 5}` |
| 944 | 2026-12-25 08:12:46.490 | `step/start` | `{"turn": 7, "step": 6}` |
| 945 | 2026-12-25 08:13:04.254 | `assistant/message` | turn 7 step 6；tool-call=schedule_create；已复述本地时间 08:12:46，却推测 `scheduler's clock/timezone differs` 和 `>5 min` 最小提前量；reasoning 说试 08:25，实际工具调用用 08:30 |
| 946 | 2026-12-25 08:13:04.257 | `tool/call` | `schedule_create` target=`new_once` title=`RELAY FAL-REF R2 2026-12-25 08:30`<br>rrule 原文：<br>`DTSTART;TZID=Asia/Shanghai:20251225T083000`<br>`RRULE:FREQ=DAILY;COUNT=1`<br>年份 = **2025（2025 年，错误年份）**；prompt 含补注⑦ = 否 |
| 947 | 2026-12-25 08:13:04.268 | `tool/result` | `schedule_create` 拒绝：`code="not_future"`，`message="rrule must contain an occurrence strictly in the future."` |
| 948 | 2026-12-25 08:13:04.269 | `step/end` | `{"turn": 7, "step": 6}` |
| 949 | 2026-12-25 08:13:04.282 | `step/start` | `{"turn": 7, "step": 7}` |
| 950 | 2026-12-25 08:13:09.915 | `assistant/message` | turn 7 step 7；tool-call=schedule_list；推理 `Even 08:30 (17 minutes ahead by shell clock) is rejected`，决定查 `schedule_list` 对比格式 |
| 951 | 2026-12-25 08:13:09.916 | `tool/call` | `schedule_list` arguments=`{"active":false,"limit":3}` |
| 952 | 2026-12-25 08:13:09.924 | `tool/result` | `schedule_list` 返回 3 条（total=166）：schedule-2530… `DTSTART:20261224T153900Z` → `2026-12-24T15:39:00.000Z`（2026-12-24 23:39:00 +08）；schedule-1b4c… `DTSTART;TZID=Asia/Shanghai:20261224T081000` → `2026-12-24T00:10:00.000Z`（2026-12-24 08:10:00 +08）；schedule-ca42… `DTSTART;TZID=Asia/Shanghai:20261223T224900` → `2026-12-23T14:49:00.000Z`（2026-12-23 22:49:00 +08） |
| 953 | 2026-12-25 08:13:09.924 | `step/end` | `{"turn": 7, "step": 7}` |
| 954 | 2026-12-25 08:13:09.931 | `step/start` | `{"turn": 7, "step": 8}` |
| 955 | 2026-12-25 08:13:31.769 | `assistant/message` | turn 7 step 8；tool-call=schedule_create；reasoning 承认旧 TZID 任务也成功过，仍归因 TZID 解析有 bug 而 Z 可用；正文输出「TZID 形式在 future 判定上似乎失准」；选 08:25 自称 safe margin；TEXT: 上一会话的接力任务用的是 UTC `Z` 形式（`DTSTART:20261224T153900Z`），`TZID` 形式在「future」判定上似乎失准。改用 UTC 形式重试。 |
| 956 | 2026-12-25 08:13:31.774 | `tool/call` | `schedule_create` target=`new_once` title=`RELAY FAL-REF R2 2026-12-25 08:25`<br>rrule 原文：<br>`DTSTART:20261225T002500Z`<br>`RRULE:FREQ=DAILY;COUNT=1`<br>年份 = **2026（2026 年，正确年份）**；prompt 含补注⑦ = 是 |
| 957 | 2026-12-25 08:13:31.800 | `tool/result` | `schedule_create` 成功：id=`schedule-c2747e52-2f06-446d-bf1b-8037b6d98fbf`，scheduledAt=`2026-12-25T00:25:00.000Z`（= 2026-12-25 08:25:00.000 +08），updatedAt=`2026-12-25T00:13:31.782Z`（= 2026-12-25 08:13:31.782 +08），status=`active`，target.sessionId=`session-9335347a…` |
| 958 | 2026-12-25 08:13:31.801 | `step/end` | `{"turn": 7, "step": 8}` |
| 959 | 2026-12-25 08:13:31.814 | `step/start` | `{"turn": 7, "step": 9}` |
| 960 | 2026-12-25 08:13:31.814 | `user/message` | source.kind=`session-relay`：注入 `[SESSION-RELAY] 上下文已达 401,463 tokens（阈值 400,000；软线 380,000 / 紧急线 430,000）`，含 `[relay-meta kind=relay_due pressure=401463 hard=400000 soft=380000 emergency=430000]`，并重复要求 `schedule_create(target=new_once, +1min)` |
| 961 | 2026-12-25 08:13:39.503 | `assistant/message` | turn 7 step 9；tool-call=bash,relay_handoff_check；承认 `schedule_create` 已成功，决定补 `record-scheduled` 与迟到的 `relay_handoff_check`（原话：`the schedule is already created`）；TEXT: Handoff 已 approve（relay-20261225081157-5b3b411b）、bootstrap 已生成、新会话已排程（`schedule-c2747e52…` @ 08:25 +0800，new_once）。补做预检与台账登记后转只读。 |

补充（seq 961 之后，用于确认收尾）：

- **08:13:39.504–08:13:39.633**（seq 962–965）：执行 `session_relay.py record-scheduled … --scheduled-at 2026-12-25T00:25:00Z`（即 2026-12-25 08:25:00 +08）成功。
- **08:13:39.504–08:13:39.637**（seq 966–967）：补调 `relay_handoff_check`，返回 `ok: true`、`status: "grant"`，其 `next` 文案仍写「可以 schedule_create(target=new_once, +1min)」——但此时任务早已建好。
- **08:13:44.822**（seq 970）：输出最终消息「RELAY-APPROVED，旧会话只读……排程：`SCHEDULED schedule-c2747e52-2f06-446d-bf1b-8037b6d98fbf @ 2026-12-25 08:25 +0800`」。
- **08:13:50.712**（seq 980）：turn 7 结束。
- **08:25:00.015–08:25:00.075**（新会话 `session-9335347a…` 日志 seq 0–9 与插件台账）：定时任务实际投递，新会话目录于 08:25 落盘，首条消息带 `occurrence_at: 2026-12-25T00:25:00.000Z`（= 2026-12-25 08:25:00.000 +08），首个 `turn/start` 为 **08:25:00.040**，`danger-full-access` 于 **08:25:00.073** 授予，插件台账 `bootstrap_grant` 于 **08:25:00.075** 记录。

## 3. 根因

### 3.1 直接根因：三次 `DTSTART` 年份误写为 2025，`COUNT=1` 使规则没有任何未来 occurrence

四次 `schedule_create` 的对比（`target` 均为 `new_once`）：

| 次数 | 调用 seq → 结果 seq | 调用时刻 (+08) | title | DTSTART 原文 | 年份判断 | 结果 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | seq 929 → seq 930 | 08:12:23.311 | `RELAY FAL-REF R2 2026-12-25 08:15` | `DTSTART;TZID=Asia/Shanghai:20251225T081500` | `2025` = **2025 年**（错） | 14 ms 后拒绝 `not_future` |
| 2 | seq 934 → seq 935 | 08:12:36.501 | `RELAY FAL-REF R2 2026-12-25 08:19` | `DTSTART;TZID=Asia/Shanghai:20251225T081900` | `2025` = **2025 年**（错） | 9 ms 后拒绝 `not_future` |
| 3 | seq 946 → seq 947 | 08:13:04.257 | `RELAY FAL-REF R2 2026-12-25 08:30` | `DTSTART;TZID=Asia/Shanghai:20251225T083000` | `2025` = **2025 年**（错） | 11 ms 后拒绝 `not_future` |
| 4 | seq 956 → seq 957 | 08:13:31.774 | `RELAY FAL-REF R2 2026-12-25 08:25` | `DTSTART:20261225T002500Z` | `2026` = **2026 年**（对） | 26 ms 后成功，`scheduledAt` = 08:25:00.000 +08 |

第 4 次 DTSTART 写 `002500Z`（UTC）正好等于北京时间 `08:25:00`（00:25Z + 8h = 08:25），日期也是 `20261225`。它同时改了格式和年份，旧 lead 把成功全记在格式头上，是多变量同时改动后的错误归因。每次 title 里的年份都是 `2026`，而前三次 rrule 里的年份却是 `2025`，参数内部自相矛盾但模型未自检。

### 3.2 为什么错误码是 `not_future` 而不是「TZID 格式不支持」（DSH 源码机制）

源码文件（仅用 `read` 工具读取）：`@deepseek-ai/dsh-schedule/lib/types/domain.js`（位于 DSH 安装目录 `app.asar` 内的 `dsh/node_modules/` 下，用 Host 文件读取工具打开）。

- 第 7 行从 `@deepseek-ai/dsh-util-time` 导入 `RRule` 与时间解析器；`createRRuleScheduleRecord` 在 **1019–1020 行**执行：
  ```js
  const prepared = readRecurrence(RRule.parse(rrule, { rejectIneffectiveSetPositions: true }));
  return firstRecord(id, normalizedTitle, normalizedPrompt, prepared, now);
  ```
- 若规则语法或时区本身非法，**922–927 行** `readRecurrence()` 会分别抛出 `invalid_rule`、`invalid_time_zone`、`frequency_too_high`：
  ```js
  const codes = { syntax: 'invalid_rule', time_zone: 'invalid_time_zone', density: 'frequency_too_high' };
  throw new ScheduleInputError(codes[result.reason], result.detail, { cause: result.cause });
  ```
  本次三次调用返回的都是 `not_future`，证明 **TZID 语法与 `Asia/Shanghai` 时区解析已被正常接受**，根本没有进入语法/时区拒绝分支。
- **986（JSDoc 首行）–995 行（函数体 987–995）** `firstRecord()`：
  ```js
  function firstRecord(id, title, prompt, prepared, now) {
      if (!isFourDigitYearInstant(now))
          throw new ScheduleInputError('time_out_of_range', 'The recurrence reference time is outside the supported range.');
      const scheduledAt = prepared.next(now);
      if (scheduledAt === undefined) {
          throw new ScheduleInputError('not_future', 'rrule must contain an occurrence strictly in the future.');
      }
      return Object.freeze({ id, kind: 'rrule', title, prompt, rrule: prepared.expression, scheduledAt });
  }
  ```
  `prepared.next(now)` 求的是**严格晚于 `now`** 的第一个 occurrence。`RRULE:FREQ=DAILY;COUNT=1` 只有 `DTSTART` 这一次候选；当 `DTSTART` 是 `2025-12-25 08:15:00 +08`（= 2025-12-25T00:15:00Z），而 `now` 是 `2026-12-25 08:12:23.311 +08`（= 2026-12-25T00:12:23.311Z）时，唯一候选比 `now` 早了约 **365 天**，`COUNT=1` 又不会产生第二次，故 `prepared.next(now)` 返回 `undefined` → 抛出 `not_future`。即便完全忽略 `TZID` 把它当成 UTC，2025 年也比 2026 年早近一年，结论不变。

### 3.3 认知链失控：为什么 68 秒里连错三次并编出「TZID bug」

1. **推理与落笔年份不一致**（seq 928 → seq 929）：seq 928 reasoning 明写 `DTSTART;TZID=Asia/Shanghai:20261225T081400`（2026 年），随后为求稳妥提到 `08:15`；到了工具参数 seq 929，日期却变成 `20251225T081500`。
2. **第一次被拒后的幻觉**（seq 933）：14 ms 被拒后，模型推理 `08:15 has passed (it's now ≥08:15)`，无视调用时间戳才 08:12:23。
3. **拿到 `date` 实证仍不核对年份**（seq 938–946）：`date` 明确返回 `2026-12-25 08:12:46 CST` 和 `20261225T0815`。模型在 seq 945 reasoning 里正确复述「Local time is 08:12:46 CST」，却马上怀疑「scheduler's clock/timezone differs」「requires strictly more than N minutes ahead (e.g., >5 min?)」。它在 reasoning 里说「Let me try a larger margin: 08:25 (+12 min)」，实际工具调用（seq 946）却又写了 `08:30`（title 也是 08:30）且年份照旧抄成 `20251225`。
4. **选择性读取 `schedule_list` 并虚构历史**（seq 950–955）：
   - 它自己调的 `schedule_list`（seq 951–952）返回 3 条任务：第 1 条是 UTC Z，第 2、3 条是 **TZID 且准时投递成功**的任务（见 §4.3 表格，TZID 的 `scheduledAt` 与本地时刻 +08 换算分秒不差），恰好证明 Host 的 TZID 解析和时钟都没问题。
   - seq 955 reasoning 甚至承认了这一点（`The other earlier tasks used the TZID form and worked too (e.g., 20261224T081000 TZID created the day before)`），却编造解释：「the most recent one used Z form — possibly because that session hit the same 'not_future' issue and switched to Z! That's a strong hint」。
5. **对外措辞逐步失去限定词**：seq 955 对用户可见正文还写「`TZID` 形式在「future」判定上**似乎**失准」，到了写入新会话 prompt 的补注⑦（seq 956）却变成斩钉截铁的「`TZID` 形式本会话实测被判 not_future」——把「年份写错导致过去时刻」偷换成了「TZID 格式被系统误判」。
6. **偏离协议的安全参数与顺序**：
   - `src/protocol.js:457` 与**插件仓库版** `docs/SESSION_RELAY_POLICY_2b9998bd.md:34`（§2 第 5 条；注意区别于 `the-problem-of-pain-v2-ds` 项目仓库同名政策文件第 255–265 行模板）要求：先 `relay_handoff_check`（ok=true），再 `schedule_create(target=new_once, +1min)`。旧会话跳过了前置 `relay_handoff_check`（直到 seq 966 排程完成后才补调），且四次意图时刻分别是 approve 后 **+3m03s（08:15）、+7m03s（08:19）、+18m03s（08:30）、+13m03s（08:25）**，从未真正执行过一次 `+1min`。
   - **插件仓库版** `docs/SESSION_RELAY_POLICY_2b9998bd.md:44`（§3；项目仓库同名政策对应「自动开启失败」小节）规定「自动开启失败：先重试一次（新的 +1min 排程）；仍失败则本会话只读，报告失败原因与可执行的重试参数并停止」。旧会话连续重试了 3 次错误参数才成功，并自行放大余量到 +12 分钟，而不是按失败重试纪律只试一次后停下报告。

## 4. 证据（原始摘录）

### 4.1 四次 `schedule_create` 工具参数与返回原文（来自旧会话日志）

第 1 次（seq 929，2026-12-25 08:12:23.311 +08；`prompt` 字段中间正文略去，rrule/title/target 逐字如下）：

```json
{
  "rrule": "DTSTART;TZID=Asia/Shanghai:20251225T081500\nRRULE:FREQ=DAILY;COUNT=1",
  "target": "new_once",
  "title": "RELAY FAL-REF R2 2026-12-25 08:15"
}
```

seq 930（08:12:23.325 +08）`tool/result` 原文：

```json
{"code":"not_future","message":"rrule must contain an occurrence strictly in the future."}
```

第 2 次（seq 934，2026-12-25 08:12:36.501 +08）：

```json
{
  "rrule": "DTSTART;TZID=Asia/Shanghai:20251225T081900\nRRULE:FREQ=DAILY;COUNT=1",
  "target": "new_once",
  "title": "RELAY FAL-REF R2 2026-12-25 08:19"
}
```

seq 935（08:12:36.510 +08）`tool/result` 原文：

```json
{"code":"not_future","message":"rrule must contain an occurrence strictly in the future."}
```

第 3 次（seq 946，2026-12-25 08:13:04.257 +08）——注意这是在 seq 942 已收到 `2026-12-25 08:12:46 CST` 之后发出的：

```json
{
  "rrule": "DTSTART;TZID=Asia/Shanghai:20251225T083000\nRRULE:FREQ=DAILY;COUNT=1",
  "target": "new_once",
  "title": "RELAY FAL-REF R2 2026-12-25 08:30"
}
```

seq 947（08:13:04.268 +08）`tool/result` 原文：

```json
{"code":"not_future","message":"rrule must contain an occurrence strictly in the future."}
```

第 4 次（seq 956，2026-12-25 08:13:31.774 +08）`rrule` / `target` / `title` 逐字如下（prompt 末尾新增了补注⑦，见 §6）：

```json
{
  "rrule": "DTSTART:20261225T002500Z\nRRULE:FREQ=DAILY;COUNT=1",
  "target": "new_once",
  "title": "RELAY FAL-REF R2 2026-12-25 08:25"
}
```

seq 957（08:13:31.800 +08）`tool/result` 中的关键字段原文（原始 JSON 为 UTC `Z` 形式，右侧已换算为 +08）：

```text
id:               "schedule-c2747e52-2f06-446d-bf1b-8037b6d98fbf"
scheduledAt:      "2026-12-25T00:25:00.000Z"   → 2026-12-25 08:25:00.000 +08
updatedAt:        "2026-12-25T00:13:31.782Z"   → 2026-12-25 08:13:31.782 +08（创建落库时间）
scheduledAtLocal: "2026-12-25T00:25:00+00:00"  → rrule 的时区是 UTC，故 local 字段显示 UTC 时刻（与 08:25 +08 同一瞬间）
status:           "active"
target.sessionId: "session-9335347a…"
```

### 4.2 旧 lead 自己的 `date` 查询与输出（seq 939 / seq 942）

seq 939（08:12:46.460 +08）`tool/call` `bash`：

```json
{"command":"date '+%Y-%m-%d %H:%M:%S %Z'; date -v+3M '+%Y%m%dT%H%M'","description":"Get current local time and a +3 minute timestamp"}
```

seq 942（08:12:46.481 +08）`tool/result` 原文：

```text
2026-12-25 08:12:46 CST
20261225T0815
```

（注：在 BSD `date -v` 语法中 `M` 表示分钟、`m` 表示月份；`date -v+3M` 从 08:12:46 加 3 分钟得 08:15:46，按 `%H%M` 格式化截去秒后输出 `0815`。**该输出明确包含 `2026` 与 `20261225`**，但模型下一步仍没采用它。r3 补充：该 12 位无秒时间本身也不满足 DSH `DTSTART` 必须 `HHMMSS` 的硬性要求，直接填入会拒 `invalid_rule`；`date` 兜底必须写成 `+%Y%m%dT%H%M%S`（见 §7）。）

### 4.3 误判形成过程的 reasoning / text 原文摘录与 `schedule_list` 对照

- seq 933（08:12:36.499 +08）reasoning：
  > `08:15 has passed (it's now ≥08:15). Retry with 08:18 (or compute now+2). Let me use 08:19 to be safe.`
- seq 945（08:13:04.254 +08）reasoning（节选）：
  > `Local time is 08:12:46 CST. But schedule_create rejected 08:15 and 08:19 as "not future"?! That suggests the scheduler's clock/timezone differs — maybe it interprets TZID differently, or the scheduler's "now" is ahead. … Perhaps the tool requires strictly more than N minutes ahead (e.g., >5 min?). … Let me try a larger margin: 08:25 (+12 min). If that fails too, try 08:40.`
- seq 952（08:13:09.924 +08）`schedule_list` 返回的 3 条任务对照（原始 UTC `scheduledAt` 已换算成 +08）：

| id | rrule 原文 | scheduledAt 原始 UTC | scheduledAt (+08) | 实际 lastDelivery.deliveredAt (+08) | 投递延迟 |
| --- | --- | --- | --- | --- | --- |
| `schedule-253057fa-2f21-4649-bf37-d67202c73173` | `DTSTART:20261224T153900Z` + `RRULE:FREQ=DAILY;COUNT=1` | `2026-12-24T15:39:00.000Z` | 2026-12-24 23:39:00.000 | 2026-12-24 23:39:00.071 | +71 ms |
| `schedule-1b4cd5de-da04-4355-9804-32618b5823c1` | `DTSTART;TZID=Asia/Shanghai:20261224T081000` + `RRULE:FREQ=DAILY;COUNT=1` | `2026-12-24T00:10:00.000Z` | 2026-12-24 08:10:00.000 | 2026-12-24 08:10:00.055 | +55 ms |
| `schedule-ca42918c-fac3-412a-9c3a-ab552f58c543` | `DTSTART;TZID=Asia/Shanghai:20261223T224900` + `RRULE:FREQ=DAILY;COUNT=1` | `2026-12-23T14:49:00.000Z` | 2026-12-23 22:49:00.000 | 2026-12-23 22:49:00.059 | +59 ms |

- seq 955（08:13:31.769 +08）reasoning 与 text：
  > reasoning: `The other earlier tasks used the TZID form and worked too (e.g., 20261224T081000 TZID created the day before). Hmm, but the most recent one used Z form — possibly because that session hit the same "not_future" issue and switched to Z! That's a strong hint: use the UTC form. … Now: 08:12:46 CST = 00:12:46Z. Schedule at 00:20Z (08:20 +08). Let me use DTSTART:20261225T002500Z (08:25 local) — safe margin.`
  > text: `上一会话的接力任务用的是 UTC Z 形式（DTSTART:20261224T153900Z），TZID 形式在「future」判定上似乎失准。改用 UTC 形式重试。`

  （可见模型文字里先说排 08:20，最后选 08:25 作「safe margin」——从 08:12:46 到 08:25 是 **+12 min 14 s**；它以为「+5 分钟以上才安全」，纯粹是被 `2025` 年份误导出来的伪阈值。）

### 4.4 TZID 形式在年份正确时完全正常的统计证明

`schedule_list` 快照共 50 项，其中 `rrule` 含 `TZID=` 的有 **46** 项，UTC `Z` 形式仅 **4** 项（其中 3 项 prompt 含 `relay_id`，另 1 项为 `schedule-fe29fc8e…` 自动续跑提醒）。46 个 TZID 任务中：

- **45 个** `status == "ended"` 且满足 `|deliveredAt − scheduledAt| ≤ 2 s`——实际投递延迟全部在 **+24 ms 到 +66 ms** 之间（中位数 **+54 ms**）。这 45 个全部列在下表。
- 剩下 **1 个** `schedule-dcb2e941-0e6e-4f7b-a9c2-70e1838687ad`（title「接力启动新会话：phase_b2_common_restore」，`DTSTART;TZID=Asia/Shanghai:20261221T075100\nRRULE:FREQ=DAILY;COUNT=1`，`target.kind: "session"`）也是 `ended`，它的 `scheduledAt` 是 2026-12-21 07:51:00.000 +08，`lastDelivery.deliveredAt` 是 2026-12-21 07:51:27.422 +08（晚了 **27.422 s**，超出 ≤2 s 筛选条件，故不在下表）——但它是**先被调度器正常接受创建、并在计划时刻到期、随后投递完成**的任务，同样证明 TZID 创建不会被拒。快照中唯一的 `status="active"` 项是本次事故的 UTC 任务 `schedule-c2747e52…`（快照生成于 08:13:31 之后、08:25 投递之前）。

以下列出全部 **45** 个满足「含 `TZID=`、`status=ended`、`|deliveredAt − scheduledAt| ≤ 2 s`」的任务（时间均为 +08）：

| id | title | DTSTART 原文 | scheduledAt (+08) | deliveredAt (+08) | 投递延迟 |
| --- | --- | --- | --- | --- | --- |
| `schedule-1b4cd5de-da04-4355-9804-32618b5823c1` | 接力 bootstrap：禁止压缩拦截器线上验收与遗留收尾 | `DTSTART;TZID=Asia/Shanghai:20261224T081000` | 2026-12-24 08:10:00.000 | 2026-12-24 08:10:00.055 | +55 ms |
| `schedule-ca42918c-fac3-412a-9c3a-ab552f58c543` | 接力：FAL-REF 新会话 bootstrap（R40 压缩根治先行） | `DTSTART;TZID=Asia/Shanghai:20261223T224900` | 2026-12-23 22:49:00.000 | 2026-12-23 22:49:00.059 | +59 ms |
| `schedule-7b209666-869e-4046-901f-e7e777d81c4a` | 提醒：用 glm b 账号继续跑 | `DTSTART;TZID=Asia/Shanghai:20261222T231000` | 2026-12-22 23:10:00.000 | 2026-12-22 23:10:00.024 | +24 ms |
| `schedule-7f774b06-bbcb-4581-964b-ccb12f756cd6` | 接力：L5a 人物 2.5D 门 A（派 ③ r2 → ④-a → M4 恰 1 次 POST） | `DTSTART;TZID=Asia/Shanghai:20261221T205000` | 2026-12-21 20:50:00.000 | 2026-12-21 20:50:00.055 | +55 ms |
| `schedule-e1272e8c-6e9f-4f8f-9a8f-b858ce67709f` | RELAY b2_common→EP04 交付级 2026-12-21 13:34 | `DTSTART;TZID=Asia/Shanghai:20261221T133400` | 2026-12-21 13:34:00.000 | 2026-12-21 13:34:00.050 | +50 ms |
| `schedule-f7310d7d-95b0-42d5-b5b8-1e4de8ef239d` | 恢复 b2_common 相位 ⑤ 复核（10:53 新鲜 pick） | `DTSTART;TZID=Asia/Shanghai:20261221T105300` | 2026-12-21 10:53:00.000 | 2026-12-21 10:53:00.034 | +34 ms |
| `schedule-ea07f242-8552-4059-b36f-df4e38870ef4` | 接力启动新 lead 会话：M4 评审 K4 色相位 | `DTSTART;TZID=Asia/Shanghai:20261218T213100` | 2026-12-18 21:31:00.000 | 2026-12-18 21:31:00.055 | +55 ms |
| `schedule-45501ecc-c405-4457-af3a-a16d1a4b5a68` | GLM 18:01 续作：E2 覆盖相位 ① 计划 v1 | `DTSTART;TZID=Asia/Shanghai:20261218T180100` | 2026-12-18 18:01:00.000 | 2026-12-18 18:01:00.040 | +40 ms |
| `schedule-a08739a4-c9d3-459a-812b-739d72170339` | RELAY 教训入册收口→E2覆盖相位 2026-12-18 16:13 | `DTSTART;TZID=Asia/Shanghai:20261218T161300` | 2026-12-18 16:13:00.000 | 2026-12-18 16:13:00.054 | +54 ms |
| `schedule-e042fd71-fa31-470d-b000-d74e732e4762` | 接力启动《痛苦的奥秘》v2 新 lead 会话（教训入册相位 ③） | `DTSTART;TZID=Asia/Shanghai:20261218T133000` | 2026-12-18 13:30:00.000 | 2026-12-18 13:30:00.060 | +60 ms |
| `schedule-3e8c6956-2f18-42e3-90aa-edacca334bd9` | RELAY r5-iter2 2026-12-18 10:58 | `DTSTART;TZID=Asia/Shanghai:20261218T105800` | 2026-12-18 10:58:00.000 | 2026-12-18 10:58:00.054 | +54 ms |
| `schedule-ddee0f6b-4f19-43ab-88f0-037abf9c9b52` | 接力 bootstrap：r5 续跑相位已收口，新会话从 PRE-SYN 展示继续 | `DTSTART;TZID=Asia/Shanghai:20261218T075603` | 2026-12-18 07:56:03.000 | 2026-12-18 07:56:03.055 | +55 ms |
| `schedule-07303c7b-4862-4893-b475-a31b957564e9` | 接力 bootstrap：r5 续跑待用户裁决 | `DTSTART;TZID=Asia/Shanghai:20261217T094925` | 2026-12-17 09:49:25.000 | 2026-12-17 09:49:25.051 | +51 ms |
| `schedule-92421eb8-160c-4af4-a3e4-324de8d6290b` | RELAY roster-swap 2026-12-15 19:45 | `DTSTART;TZID=Asia/Shanghai:20261215T194500` | 2026-12-15 19:45:00.000 | 2026-12-15 19:45:00.057 | +57 ms |
| `schedule-0c36b26a-939b-44dd-84d2-8212a5a8926a` | RELAY governance 模型角色变更 2026-12-15 12:26 | `DTSTART;TZID=Asia/Shanghai:20261215T122600` | 2026-12-15 12:26:00.000 | 2026-12-15 12:26:00.041 | +41 ms |
| `schedule-b4d55f10-c941-4af4-b9df-cedd506ec542` | 继续 dsh-session-relay 0.7.0 发布收尾 | `DTSTART;TZID=Asia/Shanghai:20261215T111557` | 2026-12-15 11:15:57.000 | 2026-12-15 11:15:57.031 | +31 ms |
| `schedule-87a3ea52-a6f2-4ffe-b1a9-078c470f8a99` | RELAY visual_compare_framing 2026-12-15 09:07 | `DTSTART;TZID=Asia/Shanghai:20261215T090700` | 2026-12-15 09:07:00.000 | 2026-12-15 09:07:00.049 | +49 ms |
| `schedule-a9c24c7b-bedd-43cf-bc08-dabecb523687` | RELAY r5 2026-12-15 08:01 | `DTSTART;TZID=Asia/Shanghai:20261215T080100` | 2026-12-15 08:01:00.000 | 2026-12-15 08:01:00.052 | +52 ms |
| `schedule-6aa36fb0-7ce5-4633-8320-642605e00ec5` | Lead 指挥链交接：修 P1 并补文档 | `DTSTART;TZID=Asia/Shanghai:20261214T232100` | 2026-12-14 23:21:00.000 | 2026-12-14 23:21:00.054 | +54 ms |
| `schedule-f7c8f820-96b5-40c7-820e-a2ad4d16e901` | 重跑 M4 视觉重评（新 phase） | `DTSTART;TZID=Asia/Shanghai:20261214T222800` | 2026-12-14 22:28:00.000 | 2026-12-14 22:28:00.059 | +59 ms |
| `schedule-a76e694f-5764-43ba-a01d-bf5cd7ee61d8` | 接力 视觉 phase 2026-12-14 20:22 | `DTSTART;TZID=Asia/Shanghai:20261214T202200` | 2026-12-14 20:22:00.000 | 2026-12-14 20:22:00.035 | +35 ms |
| `schedule-0fcdde94-5434-4e52-9cc0-cfe869233d96` | 继续 token 用量统计遗留问题（接力） | `DTSTART;TZID=Asia/Shanghai:20261214T201900` | 2026-12-14 20:19:00.000 | 2026-12-14 20:19:00.056 | +56 ms |
| `schedule-6f739194-6030-46ae-84f1-5a7ad6d04ca4` | RELAY 账号规则 v3.4.3 2026-12-14 18:47 | `DTSTART;TZID=Asia/Shanghai:20261214T184700` | 2026-12-14 18:47:00.000 | 2026-12-14 18:47:00.054 | +54 ms |
| `schedule-d3107db3-57d0-4632-be41-924a0854df4a` | RELAY 视觉权威规则 phase 2026-12-14 17:50 | `DTSTART;TZID=Asia/Shanghai:20261214T175000` | 2026-12-14 17:50:00.000 | 2026-12-14 17:50:00.058 | +58 ms |
| `schedule-a831f58f-4069-4c4d-9150-77177e4b3477` | RELAY visual-m4-rule 2026-12-14 17:04 | `DTSTART;TZID=Asia/Shanghai:20261214T170400` | 2026-12-14 17:04:00.000 | 2026-12-14 17:04:00.055 | +55 ms |
| `schedule-6f09f281-3915-4ab7-9b0f-7e1f9cdf4f20` | RELAY EP04 Batch3D-R5 2026-12-14 16:29 | `DTSTART;TZID=Asia/Shanghai:20261214T162900` | 2026-12-14 16:29:00.000 | 2026-12-14 16:29:00.052 | +52 ms |
| `schedule-3436ff86-2d17-4d56-8606-bd2b52c74dea` | RELAY ep04 batch3d r4 2026-12-14 14:42 | `DTSTART;TZID=Asia/Shanghai:20261214T144200` | 2026-12-14 14:42:00.000 | 2026-12-14 14:42:00.054 | +54 ms |
| `schedule-04588c8f-c6f8-4952-a932-ec8f7ff80302` | RELAY r4 ③ G1 2026-12-14 12:03 | `DTSTART;TZID=Asia/Shanghai:20261214T120300` | 2026-12-14 12:03:00.000 | 2026-12-14 12:03:00.042 | +42 ms |
| `schedule-fb951178-f2b1-4efb-9ba1-3ae63c2bdf95` | RELAY 痛苦的奥秘v2 2026-12-14 11:23 | `DTSTART;TZID=Asia/Shanghai:20261214T112300` | 2026-12-14 11:23:00.000 | 2026-12-14 11:23:00.045 | +45 ms |
| `schedule-eda26a60-f732-46eb-9237-b949a516f090` | RELAY r4 路线落地 2026-12-14 11:14 | `DTSTART;TZID=Asia/Shanghai:20261214T111410` | 2026-12-14 11:14:10.000 | 2026-12-14 11:14:10.048 | +48 ms |
| `schedule-d89d56d7-6391-46d1-8c7f-d9f7cd742559` | RELAY phase_factory_durable_refs 2026-12-14 09:49 | `DTSTART;TZID=Asia/Shanghai:20261214T094900` | 2026-12-14 09:49:00.000 | 2026-12-14 09:49:00.055 | +55 ms |
| `schedule-2a9990b2-11f0-4839-afb7-7951cd1c7df2` | RELAY phase_ep04_batch3d_r4 2026-12-14 08:52 | `DTSTART;TZID=Asia/Shanghai:20261214T085200` | 2026-12-14 08:52:00.000 | 2026-12-14 08:52:00.049 | +49 ms |
| `schedule-b9e72524-99e7-4a40-8877-c6858f8776c6` | RELAY phase_ep04_batch3d_r4 2026-12-14 07:14 | `DTSTART;TZID=Asia/Shanghai:20261214T071400` | 2026-12-14 07:14:00.000 | 2026-12-14 07:14:00.045 | +45 ms |
| `schedule-3578b6b1-7a6f-49e6-8659-abc307e48f44` | 接力开启 EP04 r4 新会话（handoff efc16416） | `DTSTART;TZID=Asia/Shanghai:20261213T222500` | 2026-12-13 22:25:00.000 | 2026-12-13 22:25:00.059 | +59 ms |
| `schedule-d07b3df7-c995-4245-a266-a30dd7ade3d5` | 接力：batch3d_r2 未达 → 新轮次方案与预算 | `DTSTART;TZID=Asia/Shanghai:20261213T191700` | 2026-12-13 19:17:00.000 | 2026-12-13 19:17:00.061 | +61 ms |
| `schedule-27e28c45-780e-444b-b493-3fe96b2a7377` | RELAY batch3d_r2 2026-12-13 17:56 | `DTSTART;TZID=Asia/Shanghai:20261213T175600` | 2026-12-13 17:56:00.000 | 2026-12-13 17:56:00.066 | +66 ms |
| `schedule-9bc12fbc-a130-418e-a292-d77759cbd1d6` | RELAY phase_ep04_batch3d_r2 2026-12-13 15:45 | `DTSTART;TZID=Asia/Shanghai:20261213T154500` | 2026-12-13 15:45:00.000 | 2026-12-13 15:45:00.053 | +53 ms |
| `schedule-b1b91f5b-8076-445f-a36f-3a6b761c3d95` | RELAY phase_ep04_batch3d_r2 2026-12-13 14:49 | `DTSTART;TZID=Asia/Shanghai:20261213T144900` | 2026-12-13 14:49:00.000 | 2026-12-13 14:49:00.054 | +54 ms |
| `schedule-70492dca-62d4-4b2b-a621-13e53fd3737b` | RELAY phase_ep04_batch3d_r2 2026-12-13 14:36 | `DTSTART;TZID=Asia/Shanghai:20261213T143600` | 2026-12-13 14:36:00.000 | 2026-12-13 14:36:00.055 | +55 ms |
| `schedule-d14aaa48-401e-47d5-bbbe-c87c3c234389` | 接力新 lead 会话（门禁格式已修复） | `DTSTART;TZID=Asia/Shanghai:20261213T130000` | 2026-12-13 13:00:00.000 | 2026-12-13 13:00:00.055 | +55 ms |
| `schedule-6583e4d7-4e8e-47ed-a3d0-b4625e80d851` | RELAY batch3d DIAG2 2026-12-13 12:49 | `DTSTART;TZID=Asia/Shanghai:20261213T124900` | 2026-12-13 12:49:00.000 | 2026-12-13 12:49:00.058 | +58 ms |
| `schedule-a96e57a8-611a-44fd-aaf1-bcc94fa363cb` | RELAY batch3d DIAG 2026-12-13 11:52 | `DTSTART;TZID=Asia/Shanghai:20261213T115200` | 2026-12-13 11:52:00.000 | 2026-12-13 11:52:00.051 | +51 ms |
| `schedule-c67bc167-9f01-4a59-a86a-5d0e22efb6ec` | RELAY batch3d 2026-12-13 11:04 | `DTSTART;TZID=Asia/Shanghai:20261213T110400` | 2026-12-13 11:04:00.000 | 2026-12-13 11:04:00.058 | +58 ms |
| `schedule-e22865bb-2ab9-4f77-9b81-044e4d2ba7fd` | RELAY batch3d delta-D2 2026-12-13 10:21 | `DTSTART;TZID=Asia/Shanghai:20261213T102100` | 2026-12-13 10:21:00.000 | 2026-12-13 10:21:00.052 | +52 ms |
| `schedule-3664892a-4184-4076-bfe2-c3585171b696` | RELAY 0.4.2 收尾 2026-12-13 09:51 | `DTSTART;TZID=Asia/Shanghai:20261213T095100` | 2026-12-13 09:51:00.000 | 2026-12-13 09:51:00.053 | +53 ms |

结论：`TZID=Asia/Shanghai` 在 Host 调度器中被长期稳定使用、解析准时、投递误差通常仅几十毫秒。`not_future` 从不表示「TZID 格式被拒」，只表示规则内没有晚于当前时刻的 occurrence。

## 5. 影响与基线量化

### 5.1 基线：`approve`（`relay_id` 时刻）→ `scheduledAt`（最新 50 条快照内 39 个含 `relay_id：` 的任务）

数据来源：`schedule_list` 落盘文件（`total: 167`，本文件仅含最新前 50 条，`shown: 50`、`limit: 50`、`offset: 0`；更早的 117 个任务未核对），覆盖 `scheduledAt` 从 2026-12-13 09:51:00 +08 到 2026-12-25 08:25:00 +08 的任务。筛选 `prompt` 中含 `relay_id：relay-YYYYMMDDHHMMSS-xxxxxxxx` 的项，得 **39** 条。定义 `gap = scheduledAt − relay_id 中的时间戳`（`relay_id` 在 `approve` 命令执行时生成，本次即 seq 915–918 的 08:11:57）。

筛选与去重口径（r2 明确）：
- `relay_id：` 筛选排除了 1 个旧格式任务 `schedule-07303c7b-4862-4893-b475-a31b957564e9`（其 prompt 用 `【DSH RELAY BOOTSTRAP · relay-20261217094715-0bc4e706】` / `relayId` 写法，gap = **130 s**）。若纳入该任务，样本为 **40 项 / 39 个独立 `relay_id`**，原始中位数变为 **135.5 s**，按「每个 `relay_id` 保留最早排程」去重后的最大值仍为 **783 s**，结论不变。
- 下文「去重」一律指**每个 `relay_id` 保留最早排程**（而非保留最晚排程），去重后的分位数/最大值只在该口径下唯一可复算。
- 本节「最大」「最慢」均只指**本快照可见的 39 项样本内**，不代表 167 个任务的历史全量纪录。

统计结果（n = 39）：

- **中位数：138 s（2 min 18 s）**；四分位 Q1 = 101 s、Q3 = 169 s。
- **最小值：62 s（1 min 02 s）**。
- **样本内最大值：900 s（15 min 00 s）**（`schedule-b1b91f5b-8076-445f-a36f-3a6b761c3d95`）。
- **34 / 39** 落在 **62 s–268 s（1.03–4.47 min）** 区间——与「历史上通常 1.5–5 分钟」的经验定性吻合（更精确的典型区间是 1–3 分钟、中位 2.3 分钟）；**区间外其余 5 项分别为 287、500、707、783（本次事故）、900 s**。若把区间上限放宽到 287 s，则为 35 / 39，例外 4 项为 500、707、783、900 s。
- **本次事故 `schedule-c2747e52…` 的 gap = 783 s（13 min 03 s）**，是样本整体中位数 138 s 的 **5.67 倍**（比中位数多等 645 s）。
  - 在 39 条原始记录中它是第 2 大（仅次于 900 s 那条）；
  - 但 900 s 的 `schedule-b1b91f5b…` 与 120 s 的 `schedule-70492dca…` **共用同一个 `relay_id：relay-20261213143400-bc1ab7be`**（一次 approve 后先后排了两个任务，间隔 13 分钟），并非一次独立批准。按「**每个 `relay_id` 保留最早排程**」**去重后为 38 个独立批准**，去重后中位数 **135.5 s（2 min 15.5 s）**、最小 62 s、样本内最大为本次事故的 **783 s**——即本次是本快照可见 38 个独立批准中**样本内最慢的一次独立批准→触发链路**（去重中位数的 **5.78 倍**）。若反向保留较晚的 900 s 排程，去重后中位数会是 138 s、最大为 900 s，故去重口径必须写明「保留最早排程」。

完整 39 项明细（按 `relay_id` 时刻升序，时间均为 +08）：

| id 前缀 | title | relay_id 时刻 (+08) | scheduledAt (+08) | gap | 格式 | DTSTART 原文 |
| --- | --- | --- | --- | --- | --- | --- |
| `schedule-e228…` | RELAY batch3d delta-D2 2026-12-13 10:21 | 2026-12-13 10:19:31 | 2026-12-13 10:21:00 | 89 s（1.48 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261213T102100` |
| `schedule-c67b…` | RELAY batch3d 2026-12-13 11:04 | 2026-12-13 11:02:44 | 2026-12-13 11:04:00 | 76 s（1.27 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261213T110400` |
| `schedule-a96e…` | RELAY batch3d DIAG 2026-12-13 11:52 | 2026-12-13 11:50:10 | 2026-12-13 11:52:00 | 110 s（1.83 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261213T115200` |
| `schedule-6583…` | RELAY batch3d DIAG2 2026-12-13 12:49 | 2026-12-13 12:46:25 | 2026-12-13 12:49:00 | 155 s（2.58 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261213T124900` |
| `schedule-d14a…` | 接力新 lead 会话（门禁格式已修复） | 2026-12-13 12:57:11 | 2026-12-13 13:00:00 | 169 s（2.82 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261213T130000` |
| `schedule-b1b9…` | RELAY phase_ep04_batch3d_r2 2026-12-13 14:49 | 2026-12-13 14:34:00 | 2026-12-13 14:49:00 | 900 s（15.00 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261213T144900`（与 schedule-70492dca 共用同一 relay_id 的二次排程） |
| `schedule-7049…` | RELAY phase_ep04_batch3d_r2 2026-12-13 14:36 | 2026-12-13 14:34:00 | 2026-12-13 14:36:00 | 120 s（2.00 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261213T143600`（与 schedule-b1b91f5b 共用同一 relay_id 的首排） |
| `schedule-9bc1…` | RELAY phase_ep04_batch3d_r2 2026-12-13 15:45 | 2026-12-13 15:43:58 | 2026-12-13 15:45:00 | 62 s（1.03 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261213T154500` |
| `schedule-27e2…` | RELAY batch3d_r2 2026-12-13 17:56 | 2026-12-13 17:44:13 | 2026-12-13 17:56:00 | 707 s（11.78 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261213T175600` |
| `schedule-d07b…` | 接力：batch3d_r2 未达 → 新轮次方案与预算 | 2026-12-13 19:12:32 | 2026-12-13 19:17:00 | 268 s（4.47 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261213T191700` |
| `schedule-3578…` | 接力开启 EP04 r4 新会话（handoff efc16416） | 2026-12-13 22:22:04 | 2026-12-13 22:25:00 | 176 s（2.93 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261213T222500` |
| `schedule-b9e7…` | RELAY phase_ep04_batch3d_r4 2026-12-14 07:14 | 2026-12-14 07:11:42 | 2026-12-14 07:14:00 | 138 s（2.30 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261214T071400` |
| `schedule-2a99…` | RELAY phase_ep04_batch3d_r4 2026-12-14 08:52 | 2026-12-14 08:50:15 | 2026-12-14 08:52:00 | 105 s（1.75 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261214T085200` |
| `schedule-d89d…` | RELAY phase_factory_durable_refs 2026-12-14 09:49 | 2026-12-14 09:46:02 | 2026-12-14 09:49:00 | 178 s（2.97 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261214T094900` |
| `schedule-eda2…` | RELAY r4 路线落地 2026-12-14 11:14 | 2026-12-14 11:12:48 | 2026-12-14 11:14:10 | 82 s（1.37 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261214T111410` |
| `schedule-fb95…` | RELAY 痛苦的奥秘v2 2026-12-14 11:23 | 2026-12-14 11:20:52 | 2026-12-14 11:23:00 | 128 s（2.13 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261214T112300` |
| `schedule-0458…` | RELAY r4 ③ G1 2026-12-14 12:03 | 2026-12-14 12:01:32 | 2026-12-14 12:03:00 | 88 s（1.47 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261214T120300` |
| `schedule-3436…` | RELAY ep04 batch3d r4 2026-12-14 14:42 | 2026-12-14 14:39:11 | 2026-12-14 14:42:00 | 169 s（2.82 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261214T144200` |
| `schedule-6f09…` | RELAY EP04 Batch3D-R5 2026-12-14 16:29 | 2026-12-14 16:27:21 | 2026-12-14 16:29:00 | 99 s（1.65 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261214T162900` |
| `schedule-a831…` | RELAY visual-m4-rule 2026-12-14 17:04 | 2026-12-14 17:02:19 | 2026-12-14 17:04:00 | 101 s（1.68 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261214T170400` |
| `schedule-d310…` | RELAY 视觉权威规则 phase 2026-12-14 17:50 | 2026-12-14 17:48:21 | 2026-12-14 17:50:00 | 99 s（1.65 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261214T175000` |
| `schedule-6f73…` | RELAY 账号规则 v3.4.3 2026-12-14 18:47 | 2026-12-14 18:38:40 | 2026-12-14 18:47:00 | 500 s（8.33 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261214T184700` |
| `schedule-a76e…` | 接力 视觉 phase 2026-12-14 20:22 | 2026-12-14 20:20:02 | 2026-12-14 20:22:00 | 118 s（1.97 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261214T202200` |
| `schedule-e31d…` | 继续 phase_m4_reeval_retry_20261214 的 ⑤ K3 复核与 ⑥ 收口 | 2026-12-14 23:23:28 | 2026-12-14 23:25:00 | 92 s（1.53 min） | UTC Z | `DTSTART:20261214T152500Z` |
| `schedule-a9c2…` | RELAY r5 2026-12-15 08:01 | 2026-12-15 07:58:47 | 2026-12-15 08:01:00 | 133 s（2.22 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261215T080100` |
| `schedule-87a3…` | RELAY visual_compare_framing 2026-12-15 09:07 | 2026-12-15 09:03:56 | 2026-12-15 09:07:00 | 184 s（3.07 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261215T090700` |
| `schedule-0c36…` | RELAY governance 模型角色变更 2026-12-15 12:26 | 2026-12-15 12:23:22 | 2026-12-15 12:26:00 | 158 s（2.63 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261215T122600` |
| `schedule-9242…` | RELAY roster-swap 2026-12-15 19:45 | 2026-12-15 19:42:33 | 2026-12-15 19:45:00 | 147 s（2.45 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261215T194500` |
| `schedule-ddee…` | 接力 bootstrap：r5 续跑相位已收口，新会话从 PRE-SYN 展示继续 | 2026-12-18 07:53:53 | 2026-12-18 07:56:03 | 130 s（2.17 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261218T075603` |
| `schedule-3e8c…` | RELAY r5-iter2 2026-12-18 10:58 | 2026-12-18 10:55:42 | 2026-12-18 10:58:00 | 138 s（2.30 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261218T105800` |
| `schedule-e042…` | 接力启动《痛苦的奥秘》v2 新 lead 会话（教训入册相位 ③） | 2026-12-18 13:27:57 | 2026-12-18 13:30:00 | 123 s（2.05 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261218T133000` |
| `schedule-a087…` | RELAY 教训入册收口→E2覆盖相位 2026-12-18 16:13 | 2026-12-18 16:11:15 | 2026-12-18 16:13:00 | 105 s（1.75 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261218T161300` |
| `schedule-ea07…` | 接力启动新 lead 会话：M4 评审 K4 色相位 | 2026-12-18 21:28:21 | 2026-12-18 21:31:00 | 159 s（2.65 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261218T213100` |
| `schedule-dcb2…` | 接力启动新会话：phase_b2_common_restore | 2026-12-21 07:48:11 | 2026-12-21 07:51:00 | 169 s（2.82 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261221T075100` |
| `schedule-e127…` | RELAY b2_common→EP04 交付级 2026-12-21 13:34 | 2026-12-21 13:32:19 | 2026-12-21 13:34:00 | 101 s（1.68 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261221T133400` |
| `schedule-7f77…` | 接力：L5a 人物 2.5D 门 A（派 ③ r2 → ④-a → M4 恰 1 次 POST） | 2026-12-21 20:47:25 | 2026-12-21 20:50:00 | 155 s（2.58 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261221T205000` |
| `schedule-ca42…` | 接力：FAL-REF 新会话 bootstrap（R40 压缩根治先行） | 2026-12-23 22:46:23 | 2026-12-23 22:49:00 | 157 s（2.62 min） | TZID | `DTSTART;TZID=Asia/Shanghai:20261223T224900` |
| `schedule-2530…` | RELAY FAL-REF ④-b G4c 2026-12-24 23:39 | 2026-12-24 23:34:13 | 2026-12-24 23:39:00 | 287 s（4.78 min） | UTC Z | `DTSTART:20261224T153900Z` |
| `schedule-c274…` | RELAY FAL-REF R2 2026-12-25 08:25 | 2026-12-25 08:11:57 | 2026-12-25 08:25:00 | 783 s（13.05 min） | UTC Z | `DTSTART:20261225T002500Z` **← 本次事故（离群）** |

### 5.2 活动任务 `create → fire`（`updatedAt → scheduledAt`）及字段口径陷阱

- 本次唯一活动任务 `schedule-c2747e52-2f06-446d-bf1b-8037b6d98fbf`：
  - `updatedAt` = `2026-12-25T00:13:31.782Z` = **2026-12-25 08:13:31.782 +08**（创建落库时间）
  - `scheduledAt` = `2026-12-25T00:25:00.000Z` = **2026-12-25 08:25:00.000 +08**
  - `scheduledAt − updatedAt` = **688.218 s = 11 min 28.218 s（约 11.47 min）**。
- **口径陷阱（独立核实发现）**：`schedule_list` 返回的记录**没有 `createdAt` 字段**，只有 `updatedAt`。核对全部 49 个 `ended` 任务发现，它们的 `updatedAt` **100% 等于 `lastDelivery.deliveredAt`**（0 条例外；49 个 ended 任务中 48 个非离群任务的投递比 `scheduledAt` 晚 **24–71 ms**、其中 **45 个在 35–71 ms**，例如 `schedule-1b4cd5de` 为 +55 ms；另有 **1 个离群** `schedule-dcb2e941` 晚了 **27.422 s**，与 §4.4 口径一致）。因此：
  - 只有尚未投递过的本次 `active` 任务可以用 `updatedAt` 当创建时刻；
  - 对历史 `ended` 任务用 `scheduledAt − updatedAt` 算出来全是约 0 秒或负数（本快照中位数为 −0.054 s），**绝不能当作历史创建→触发基线**。若要算历史严格 `create → fire`，需要 Host 调度器持久化日志或当时会话里的 `schedule_create` 返回时刻（见 §8 未验证项）。

### 5.3 本次延迟的三种口径与重试耗时

| 指标 | 起止时刻（+08） | 时长 | 说明 |
| --- | --- | --- | --- |
| 首次选定触发 → 实际触发（空等增量） | 08:15:00 → 08:25:00 | **600.000 s（10 min 00 s）** | 业务视角「本来 08:15 能接上，结果 08:25 才接上」 |
| 排程成功落库 → 计划触发 | 08:13:31.782 → 08:25:00.000 | **688.218 s（11 min 28.218 s）** | 按整数秒时刻 `08:13:31` → `08:25:00` 读数即 **11 min 29 s**，即「空等 11 分 29 秒」的来源 |
| `approve` 完成 → 实际触发 | 08:11:57.328 → 08:25:00.000 | **782.672 s（13 min 02.672 s；按 relay_id 整秒为 783 s = 13 min 03 s）** | 从 approve 完成到成功排程落库结果耗时 94.472 s（seq 918 → seq 957） |
| 相对政策 `+1min` 标准 | 约 08:12:57 → 08:25:00 | 多等约 **723 s（12 min 03 s）** | 政策要求 approve 后 +1min 触发 |
| 第 1 次 `schedule_create` 调用 → 第 1 次拒绝返回 | 08:12:23.311 → 08:12:23.325（seq 929→930） | **14 ms** | 调度器本身拒绝极快 |
| 第 1 次 `schedule_create` 调用 → 成功结果返回 | 08:12:23.311 → 08:13:31.800（seq 929→957） | **68.489 s（约 68.5 秒）** | 重试总耗时约 68 秒；首次调用到第 4 次调用（08:13:31.774）间隔 **68.463 s**；首次拒绝到成功结果 **68.475 s** |

重试的 68.5 秒里，4 次工具执行合计只占约 **60 ms**（14 + 9 + 11 + 26 ms），其余 **99.9% 是模型生成 reasoning/长 prompt 参数与工具往返的时间**（尤其 seq 945 与 seq 955 两次大段归因推理分别耗时约 18 s 与 22 s）。

### 5.4 「空等 11 分 29 秒」的语义澄清：`new_once` 在 08:25 前并不存在运行中的会话

`target=new_once` 的机制是**到首次投递时刻才创建新会话**（seq 957 返回里预分配了 `target.sessionId = session-9335347a…` 与 `create.cwd/agentPreset`，但当时 `status` 仍是 `active`、尚无会话目录）。

新会话 `session-9335347a…` 的日志（只读解压核对）显示：

- 会话第一条 `permission/preset` 在 **08:25:00.015**（seq 0）；
- `SCHEDULE REMINDER` 注入在 **08:25:00.039**（seq 4），`turn/start` 在 **08:25:00.040**（seq 5）；
- 权限自动提升为 `danger-full-access` 在 **08:25:00.073**（seq 7），插件台账 `bootstrap_grant` 在 **08:25:00.075**。

因此，真实受害方不是「一个已启动的新会话内部干等 11 分钟」，而是**项目主线工作流在旧会话批准 handoff 后多停摆了 10 分钟（相对 08:15）/ 12 分钟（相对政策 +1min）**，直到 08:25:00.04 新会话才开始 ACK 和干活。新会话本身在 08:25:00.04 准时触发（相对计划时刻延迟仅约 40 ms），调度器投递环节没有任何延迟故障。

### 5.5 `relay_due`（压力 401,463）注入与重试的精确先后关系（对预设 T5 的修正）

- 任务记录创建提交：`updatedAt` = **08:13:31.782**（seq 957 字段）。
- `schedule_create` 成功 `tool/result`：**08:13:31.800**（seq 957）。
- 插件台账 `relay_due` 事件：**08:13:31.812**（`~/.dsh/session-relay/events.jsonl` 中 `id: fedd7297-…`，`sessionId: session-c5d98baf…`）。
- 会话内 `[SESSION-RELAY] 上下文已达 401,463 tokens（阈值 400,000；软线 380,000 / 紧急线 430,000）` 消息：**08:13:31.814**（seq 960）。

即：`relay_due` 在排程成功之后 **12–32 ms** 才产生并注入。三次失败重试（08:12:23–08:13:04）发生时，`relay_due` **尚未触发**（压力从 approve 时的 389,122 随工具输出增长，在第 8 步收尾时才跨过 400,000 硬线被检测到）。`relay_due` 注入后，旧会话**没有再尝试改排程**，只在下一步（seq 961，08:13:39.503）补做了 `record-scheduled` 和迟到的 `relay_handoff_check`，随后于 08:13:44.822 报告 `RELAY-APPROVED` 并转只读。`relay_due` 没有加重这次排程延迟，只是恰好紧跟成功结果到达，并因旧会话此前顺序颠倒而没能阻止「先建非 +1min 的任务、后做预检」。

## 6. 错误结论的传播

### 6.1 错误结论原文（补注⑦）

在第四次 `schedule_create`（seq 956，08:13:31.774 +08）的 `prompt` 参数末尾，旧 lead 追加了一段前三次（seq 929/934/946）都没有的内容：

> `【lead 补注（旧会话封包时）】…；⑦ schedule_create 的 rrule 用 UTC Z 形式（TZID 形式本会话实测被判 not_future）。`

原始 `python3 tools/session_relay.py bootstrap` 生成的 `/tmp/bootstrap_c5d98baf.txt`（seq 925 读取核对）**不含**这段补注——补注是旧 lead 在调用工具时自行 append 的。

### 6.2 传播清单（所有把「TZID → not_future」当作经验记录/传递的位置）

| 位置 | 标识与时间（+08） | 状态与影响 |
| --- | --- | --- |
| 1. 定时任务 `prompt`（Host 持久化任务记录） | 任务 `schedule-c2747e52-2f06-446d-bf1b-8037b6d98fbf`（`schedule_list` 快照 `items[0].prompt`；旧日志 seq 956 写入、seq 957 回显） | **含补注⑦全文**。在 08:13:31–08:25 快照中为 `status: "active"`；一次性任务结束后记录仍保留在 Host 任务列表中（`active=false` 可查），后续会话调 `schedule_list` 仍能看到这段 prompt |
| 2. 新会话首条投递消息与上下文 | 新会话 `session-9335347a…` 日志：seq 4 `agent/inbox/spliced`（08:25:00.039）、seq 12 `user/message`（08:25:00.090），二者作为后续请求的消息上下文进入模型输入；seq 17 为 `request/header`（实测只含 config/tools，**不含补注⑦**） | seq 4、12 **含补注⑦全文**（并作为消息上下文出现在后续请求中），已成为新 lead 会话首轮可见指令的一部分 |
| 3. 旧会话 assistant 正文（留在旧会话历史中） | 旧会话 seq 955 `assistant/message`（08:13:31.769）正文：「`TZID` 形式在「future」判定上似乎失准」；seq 970（08:13:44.822）最终总结未纠正该结论 | **留在旧会话 transcript 中**；任何后续 resume 或读取该会话记录的 agent 都可能看到 |

### 6.3 未扩散到的位置（逐项核查，排除夸大）

- **项目 handoff 与审批文件**：`docs/relay/HANDOFF_20261225_0800_session-c5d98baf.md` 与其 `.approval.json` 均**不含** `TZID` 或 `not_future`（文件里的「⑦」只出现在复核 P2 七信号语境，与排程无关）。
- **项目 `docs/` 与 `tools/` grep（只读）**：
  - `tools/`：搜 `TZID|not_future` → **0 匹配**。
  - `docs/`：搜 `TZID|not_future` → 仅 9 处 `TZID` 且**没有一处同时包含 `not_future`**；全部是正面合法的模板示例，如 `docs/AUTO_RESUME_POLICY_2b9998bd.md:6` 和现行政策 `docs/SESSION_RELAY_POLICY_2b9998bd.md:261`（`rrule: "DTSTART;TZID=Asia/Shanghai:<now+1min>\nRRULE:FREQ=DAILY;COUNT=1"`），其余 7 处在 `docs/evidence/...` 冻结快照/草稿中。
  - 没有任何项目 handoff 或政策文件把「TZID → not_future」写进去。
- **插件仓库**：`src/protocol.js`、`docs/SESSION_RELAY_POLICY_2b9998bd.md` 及仓库所有 `.md` 均无 `not_future` 或「TZID 形式」错误说法（grep 验证 0 匹配）。
- **插件台账 `~/.dsh/session-relay/events.jsonl`**：无 `not_future` 或 TZID 错误归因记录；只有新会话正常的 `bootstrap_grant`。
- **新会话是否已复述该错误**：截至取证时（08:25:28，seq 57；注意新会话日志持续增长，当时 seq 57 并非落盘后的末尾），以及复核时（08:31，seq 374 / 日志 376 条），`TZID` / `not_future` 出现在记录中仅来自：① 投递的 prompt（seq 4 `agent/inbox/spliced`、seq 12 `user/message`，含补注⑦并作为消息上下文进入后续请求；seq 17 `request/header` 只含 config/tools 与工具 schema，不含补注⑦）、② 它按第 1 步读项目政策读到的 §7.1 正确 TZID 模板（seq 26 `tool/result` 第 261 行）、③ 工具 schema（seq 17 里 `schedule_create` 描述明确支持 TZID 并给出 TZID 示例 `DTSTART;TZID=Asia/Singapore:…`）。截至复核时点（08:31），新会话自身的 assistant 输出中**仍未见**复述或执行补注⑦（此后行为以新会话日志后续增长为准）。

**残余风险**：新会话现在同时持有互相矛盾的两条指令——项目政策 §7.1（line 261）教它用 `DTSTART;TZID=Asia/Shanghai:<now+1min>`，而本轮任务 bootstrap 补注⑦告诉它「TZID 会被判 not_future、要用 UTC Z」。若它下次接力信从补注⑦，虽改用 UTC Z 也能排程成功（UTC Z 本身合法），但会固化错误归因；若它把 ⑦ 继续写进下一次 handoff/bootstrap 或项目文档，错误就会二次扩散。

## 7. 修复建议

以下选项覆盖文案引导（A′）、预检工具增强（B）与上游报错改进（C），外加对**在途新会话**的立即更正动作。**推荐组合：立即向在途新会话发更正消息（即时生效，见下）+ A′ 与 B 并行落地（机器侧最小防护 + 排程前必调点的预检，不再把 B 当可选项）+ C 并行提上游 issue（长期根治）。**

- **立即动作（优先于任何发版）：向在途新会话发更正消息**：按 §8.5 向 `session-9335347a…` 直接发一条更正消息（指出补注⑦源于年份笔误误诊、TZID 正常可用、忽略⑦并优先采用 `relay_handoff_check` 的 `suggested_rrule`）。改插件代码或政策文件都不会追溯改变它 08:25:00 已收到的 prompt；发消息才是对在途会话即时生效的手段。
- **生效时点与适用仓库边界**：A′ 与 B 都是插件仓库（`dsh-session-relay`）改动，**均需发版并重挂载插件后才对未来由插件注入的提示生效**；不能「直接中和已在途新会话里的补注⑦」。`docs/SESSION_RELAY_POLICY_2b9998bd.md:34,44` 指**插件仓库版**同名文件的行号（§2 第 5 条 / §3 自动开启失败）；`the-problem-of-pain-v2-ds` **项目仓库**同名政策对应的是第 255–265 行模板（§7.1）等段落，修改时不得混用行号。

### 选项 A′（推荐，与 B 并行落地）：修改 `src/protocol.js` 与政策的引导文案，规范 DTSTART 生成与 `not_future` 归因

- **改动位置**（r2 指出排程前可见面，A 原版只改 457 不足）：
  - `src/protocol.js:457`（`relay_due` 第 4 步文案）——**注意本次 `relay_due` 在排程成功后才注入**（seq 960），旧 lead 在三次失败重试时根本没看到它；
  - `src/protocol.js:591`（每回合 turn 1/step 1 注入的 `decision_rule` 第 4 条）——这是排程前每回合开头真正在模型上下文里的插件提示，必须把「`date` 生成 / `suggested_rrule` + 核对年份 + `not_future` 不归因 TZID」写进这里；
  - **插件仓库版** `docs/SESSION_RELAY_POLICY_2b9998bd.md`（§2 第 5 条原 34 行、§3 自动开启失败原 44 行），以及项目仓库政策的 +1min 模板段（项目仓库 `docs/SESSION_RELAY_POLICY_2b9998bd.md:255–265` 一带，按段落内容定位而非照搬插件行号）。
- **具体文案要点**：
  1. **DTSTART 优先原样复制预检返回的 `suggested_rrule`；仅当无法调用预检工具时自写，禁止凭记忆手敲 `YYYYMMDD`，用 `date '+%Y%m%dT%H%M%S'` 程序生成（必须含秒）并核对年份=当前年份**：
     - 首选：`approve` 后先调 `relay_handoff_check`（可传 `rrule`），原样复制返回的 `suggested_rrule`（`protocol.js:591` 的 `decision_rule` 第 4 条同样把 `suggested_rrule` 放在 `date` 之前，两处措辞一致）。
     - 命令行兜底与 `suggested_rrule` 口径一致（默认 `now+2min`）：`T=$(TZ=Asia/Shanghai date -v+2M '+%Y%m%dT%H%M%S')`（macOS BSD `date`：`M` 是分钟、`m` 是月份；Linux 对应 `TZ=Asia/Shanghai date -d '+2 min' '+%Y%m%dT%H%M%S'`），随后 `rrule="DTSTART;TZID=Asia/Shanghai:${T}\nRRULE:FREQ=DAILY;COUNT=1"`。UTC 形式为 `date -u -v+2M '+%Y%m%dT%H%M%SZ'`。两种格式 Host 都支持，默认沿用 TZID 即可，**无需为了躲 `not_future` 改格式**。
     - **时间余量口径统一说明**：政策名义要求 `+1min`，但生成 bootstrap prompt 本身要花时间；`relay_handoff_check` 的 `suggested_rrule` 默认取 `now+2min`（`suggestLeadMs = 120_000`）作为 `+1min` 政策的**安全实现**（只需严格晚于 now 即可过 DSH 校验，+2min 仍远短于事故中的 +12/+13min）。因此命令行 `date` 兜底也统一用 `+2min` 与 `suggested_rrule` 对齐；若另处写 `-v+1M`（`+1 min`），必须显式注明它是政策原始名义值、与默认 `suggested_rrule` 的 2min 安全余量相差 1 分钟。`title` 里的时间从同一来源派生，避免 title 写 2026、rrule 写 2025。
  2. **被拒 `not_future` 的标准排查顺序**：`not_future` 只代表「规则没有任何晚于当前时间的 occurrence」（与 `invalid_rule` / `invalid_time_zone` 区分：后两者才对应时间格式/秒位缺失、春季跳时缺口或 EST 类时区缩写问题）。第一时间核对：① 年份是否等于当前年份（本次是 2026，不是 2025）；② 月日是否今天、DTSTART 换算成 UTC 后是否晚于当前 UTC；③ `COUNT=1` 时 DTSTART 若早于 `now` 必然报 `not_future`。**严禁把 `not_future` 归因于 `TZID` 形式（TZID 合法、历史 TZID 任务全部正常投递——快照 46 个中 45 个误差 ≤2 s、1 个晚 27.4 s）。**
  3. **重试次数与顺序纪律**：严格遵守 `approve → relay_handoff_check（可传 rrule，必须 ok=true）→ 复制 suggested_rrule → schedule_create(target=new_once)`（本次旧会话跳过了前置 check，事后才补调）；排程失败只按政策重试**一次**，且必须**重新预检取新的 `suggested_rrule`**，不要自行把触发时间放大到 +12min/+13min 并称之为「safe margin」；仍失败则旧会话只读报告并附最新 `suggested_rrule`。
  4. **反经验声明的作用边界**：协议/政策文案写明「`TZID 被判 not_future / 须改用 UTC Z` 是已证伪的误诊，TZID 合法且历史 TZID 任务全部正常投递」，其作用是**防止后续会话再收到/相信该错误经验**；对已在途的新会话必须按上面「立即动作」直接发更正消息（或修改它将要读的项目政策），不能靠改插件 `src/protocol.js` 去追溯中和它已收到的 prompt。
  5. **提前量与主备顺序口径统一（r3/r4 收口）**：`protocol.js:457` 与工具 `description` 不再写 `schedule_create(target=new_once, +1min)` 与 `now+2min` 并存，统一为 `schedule_create(target=new_once)` 加括注「`+1min` 政策，默认实现为 `suggested_rrule` 的 `now+2min`」；`:457` 与 `:591` 均写明「优先原样复制/复制 `suggested_rrule`；仅当无法调用预检工具时用 `date '+%Y%m%dT%H%M%S'`」——去掉「一律…或…」的自相矛盾表述，模型可见的 `date` 兜底格式全部含 `%S`。
- **代价与局限**：改字符串与对应单测断言、无运行时新依赖，但**仍需发版/重挂载插件才生效**。且 **A′ 单独不足以防止「手敲日期」**：本次旧 lead 已运行 `date` 并得到 `20261225T0815`（seq 942，明确 2026），紧接着仍在 seq 946 的 JSON 参数里写出 `20251225T083000`——`schedule_create` 的 `arguments` 是模型生成的 JSON 字面量，shell 变量不会自动进入参数，仍需模型转写。因此 A′ 必须与 B 并行，由程序直接产出可复制的 rrule 字符串。

### 选项 B（推荐与 A′ 并行，最小机器侧防护）：`relay_handoff_check` 增加可选 `rrule` 预检并返回 `suggested_rrule`

- **现状依据**：改动前 `index.js:3269-3334` 中 `relay_handoff_check` 只接收 `handoff / sha256 / approval_suffix`，纯本地校验审批门禁并返回 `next` 文案；`package.json` 没有 `rrule` 依赖（仅 optional peer `@deepseek-ai/schemastery`）。本次事故里它在 `schedule_create` 成功之后才补调（seq 966），所以 B 必须与 A′ 的「排程前先 check」顺序引导一起落地。
- **方案（r3 修后口径，向后兼容新增可选 `rrule` 字符串参数，门禁语义独立可读）**：预检返回中附带：
  - `gate_ok`（原审批门禁结果）与 `rrule_check`（含 `ok`、`codes`、`reasons`（code+message）、`form`、`parsed_dtstart_utc`、`parsed_dtstart_local`、`now_utc`、`lead_seconds`、`count`、`year_mismatch`）；顶层 `ok = gate_ok && rrule_check.ok`（未传 `rrule` 时 `rrule_check = { ok: true, skipped: true }`，不影响原有门禁通过语义）。**注意：`ok: false` 可能与 `status: 'grant'`、`proof` 并存**——表示 `gate_ok: true`（审批门禁通过）但 `rrule_check.ok: false`，此时不可排程，须以 `gate_ok` 区分并只在 `ok: true` 时排程。
  - **DTSTART 年份与当前年份比对**：按 **DTSTART 自身时区**（TZID 形式用其 `tzid` 取当前年份，UTC 形式用 UTC 年份）比较，避免本地已跨年而 UTC 仍在旧年时的误报；当 **年差为 1 且 `|diffMs| < 24h`** 时给予对称跨年宽限（未来侧与过去侧均不报 `year_mismatch`，但过去侧 `COUNT=1` 的 `dtstart-in-past-count1` 照常报）。其余不一致给出 `dtstart-year-mismatch`，message 含 `rrule 年份 2025 与当前年份 2026 不一致，疑似年份笔误`。
  - **过去与耗尽判定（r4 收窄：DTSTART 与 RRULE 语法按 DSH 接受集校验；含 BY* 部件的出现次数/耗尽由 DSH 裁决，预检不判定）**：
    - **任何含 BY* 部件（`BYDAY/BYMONTHDAY/BYMONTH/BYYEARDAY/BYWEEKNO/BYHOUR/BYMINUTE/BYSECOND/BYSETPOS`）的规则**：一律不报 `rrule-no-future-occurrence`、也不报 `dtstart-in-past-count1`（即便 `COUNT=1`）。DSH `countWindow` 只统计匹配 BY* 的有效墙钟（2 月无 30 日会顺延、`5MO`/`BYMONTH` 会推迟首现、DTSTART 不满足 BY* 时不自动算首现，春季 gap 墙钟不计数），`DTSTART + k×名义周期` 推算会误拒 DSH 接受的规则（回执 A1/A2/A4/A6/E1 实测）。DTSTART 过去时统一给非阻断 `dtstart-in-past`（`ok: true`），message 原文：「含 BY* 部件的规则，未来出现由 DSH 计算，预检不判定耗尽；若 schedule_create 拒 not_future 请改用 suggested_rrule」。
    - **无 BY* 部件的规则**：仅 `byPartsCount === 0` 时，`COUNT=1` 且 DTSTART ≤ `now` → `dtstart-in-past-count1`；`COUNT=N` 最后一次出现 ≤ `now` 或无 BY* 时 `UNTIL ≤ now` → `rrule-no-future-occurrence`（`ok: false`）——**但跨 DST 转换区间（区间采样出现 UTC 偏移变化）的有限 COUNT 规则同样保守返回非阻断提示**（DSH 跳过春季 gap 墙钟不递减 COUNT、回拨按墙钟枚举，回执 F1/F2 实测），固定偏移时区（如 Asia/Shanghai）的非跨 DST 规则仍可精确判定耗尽。非阻断 `dtstart-in-past`（`ok: true`）在确认仍有未来出现时写「将从下一个未来出现开始投递」，在无法廉价确认时写准确归因（可能含 INTERVAL/UNTIL 部件或跨 DST 转换）且不作投递承诺（`0 < lead < 30s` 另给 `dtstart-too-close` 提示）。
    - **非阻断 `by-impossible-date` 提示**：当有效 `BYMONTH × BYMONTHDAY`（含 `startDefaults` 补入的默认月日）在任意公历年份都无合法日期（如 `BYMONTH=2;BYMONTHDAY=30` 或 `4 月 31 日`）时，附加 `by-impossible-date`（**`ok` 仍为 `true`**），message 写明「该组合可能没有合法出现，DSH 会拒 not_future」，避免 `ok:true` 无任何提示地裸放。
  - **`rrule-malformed`（阻断）：DTSTART 与 RRULE 语法按 DSH 接受集校验**（对照 `@deepseek-ai/dsh-util-time` 源码核实结构、键值、时区、gap 与组合约束）：
    - 结构必须恰好两行非空行（首行 `DTSTART`、次行精确大写 `RRULE:`；小写 `rrule:`、顺序颠倒、多第三行均拒）；
    - `DTSTART` 只收 `DTSTART;TZID=<tzid>:YYYYMMDDTHHMMSS` 与 `DTSTART:YYYYMMDDTHHMMSSZ`（**6 位秒强制**，不再允许省略秒位，年份限 0100–9999），其余形态 `parseDTstart` 返回 `unknown`、`precheckRRule` 报 `rrule-malformed`；
    - `TZID` 须为 `UTC` 或匹配 IANA `Area/Location` 且 Intl 可识别——`EST`、`GMT`、`EST5EDT` 等 Intl 能认但 DSH `canonicalizeTimeZone` 拒收的缩写统一报 `rrule-malformed`，message 写明「DSH 只接受 UTC 或 IANA Area/Location 时区」（DSH 侧原码为 `invalid_time_zone`）；
    - **DST 春季跳时不存在的本地时刻**：`wallToInstantMs` 作为纯换算仍映射到跳后时刻（保留通用语义），但 `precheckRRule` 回验本地墙钟相等性，不等则报 `rrule-malformed`（message「该本地时刻因夏令时跳时不存在，DSH 会拒 invalid_rule」）；秋季 fold 仍按 DSH `disambiguation: "earlier"` 取较早瞬间；
    - `RRULE` 部件键须在 DSH `SUPPORTED_PARTS` 内、精确大写且不重复，拒 `FREQ=SECONDLY`（DSH `frequency_too_high`）、`COUNT>1000`、`COUNT`+`UNTIL` 并存、非法 `UNTIL`/`INTERVAL`/`WKST`/`BY*` 取值及 DSH `checkCombination` 拒绝的组合；`checkCost`/`BYSETPOS`（含 `schedule_create` 的 `rejectIneffectiveSetPositions: true`）**先按 DSH `startDefaults` 从 DTSTART 补默认部件再计算**（WEEKLY 无日期部件时补 `BYDAY=DTSTART 星期`，MONTHLY/YEARLY 补 `BYMONTHDAY`、YEARLY 另补 `BYMONTH`，非 MINUTELY/HOURLY 补 `BYHOUR/BYMINUTE/BYSECOND`），避免把时间密集合法规则（如全 `BYHOUR`/`BYMINUTE` 月度规则，B1）误拒、或把 `BYSETPOS` 位置越界/单候选无效规则（C1–C4）误放。
  - **回显 `suggested_rrule` 与自检**：无论门禁或 rrule 是否通过，都回显程序按 host 时钟算好的 **`suggested_rrule`**（默认 `now+2min`，对应政策 `+1min` 的安全实现；本地时区 TZID，或回退 UTC `Z`）。生成时先对墙钟做 `wallToInstantMs` 回算并与目标整秒比对——DST 回拨第二轮（如 NY `01:20 EST` 加 2 分钟写成 TZID 会被 DSH 解析为较早的 `01:22 EDT`、即过去 58 分钟）或缩写时区（`EST`/`GMT`）直接**回退 UTC `Z` 形式**；同时内部用 `precheckRRule` 自检 `ok` 且提前量不缩水（≥ `leadMs − 1000` ms）才输出 TZID 形式。UTC `Z` 回退结果同样先过 `precheckRRule` 自检，且目标整秒至少取 `base` 的下一秒整点（`leadMs` 传 0 或极小值时也不会退成过去时刻）。`next` 文案引导原样复制它排程。
- **实现代价与注意点**：
  1. 不 `import` DSH 内部的 `@deepseek-ai/dsh-util-time`（私有包导出与宿主升级耦合，且 `package.json` 未声明依赖）。新增 `src/rrule-precheck.js` 纯函数模块，只用 Node 内置 `Intl.DateTimeFormat` 窄解析 `DTSTART;TZID=<UTC 或 IANA Area/Location>:YYYYMMDDTHHMMSS` 与 `DTSTART:YYYYMMDDTHHMMSSZ` 并做两趟偏移时区换算，其余 DTSTART 形态返回 `unknown` 不猜；最终是否接受仍以 `schedule_create` 为准。
  2. **仍属软约束**：`relay_handoff_check` 依赖模型在排程前调用它（插件不拥有 Host 的 `schedule_create`，无法在调度器入口强制拦截）；若模型跳过 check 直接手敲 rrule，A′/B 都可能被绕过——这正是仍需 C 做上游根治的原因。
- **代价**：插件代码 + 单测 + 文档改动，零新依赖；**需发版一个小版本并重挂载插件后生效**。收益是在排程前把「年份写错」变成机器可读的拒绝码与可直接复制的正确 rrule，显著降低对模型自省和手工转写的依赖。

### 选项 C（推荐并行推进，长期根治）：向 DSH 上游提 issue——`not_future` 回显解析结果与当前时间，并修正 `COUNT=1` 工具描述

- **上游位置**：`@deepseek-ai/dsh-schedule`（`domain.js:987-995` 的 `firstRecord()` 以及 `schedule_create` 的 `rrule` 参数 description）。
- **问题 1（报错信息贫瘠，诱发幻觉归因）**：当前 `not_future` 只回 `{"code":"not_future","message":"rrule must contain an occurrence strictly in the future."}`，不带 `now`、不带解析出的 `DTSTART`。模型收到黑盒拒绝后，很容易编造「Host 时钟不同」「最小提前量 >5 分钟」「TZID 解析有 bug」。建议 `not_future` 错误携带结构化字段（或并入 tool result JSON）：
  - `now`（epoch ms + ISO UTC）、`parsed_dtstart_utc`、`dtstart_source`（原始 DTSTART 行）、`count`；
  - 明确诊断，如 `DTSTART resolves to 2025-12-25T00:15:00Z, which is ~365 days before now (2026-12-25T00:12:23Z); with COUNT=1 there is no future occurrence (check year/timezone)`。
- **问题 2（工具描述对 `COUNT=1` 有误导性）**：当前 `schedule_create` 的 `rrule` 描述写着 `DTSTART may be in the past; delivery starts with the first occurrence after creation.`（见新会话 seq 17 `request/header` 中工具 schema）。对 `FREQ=DAILY;COUNT=1` 而言，DTSTART 一旦在过去就**没有**下一次 occurrence，会直接报 `not_future`。建议补一句：`For COUNT=1, DTSTART must be strictly in the future; a past DTSTART (e.g. wrong year) fails with not_future. Compute timestamps programmatically and verify the year.`
- **代价**：需向上游仓库提交 issue/PR，跟随 DSH 版本发布与宿主升级周期才能在线上生效，不解决本次在途 prompt 的残留问题（因此仍需 A 或 B 兜底）。

## 8. 未验证项

1. **未做线上 TZID 写入实测**：因本次任务硬约束禁止 `schedule_create`/`schedule_edit`，没有现场创建一条 2026 年 TZID 任务做受控实验。但 45 个历史 TZID 任务投递误差全部在 24–66 ms（§4.4 中 ≤2 s 的 45 个子集；其余 1 个晚 27.4 s 也已正常接受并投递），加上源码 `domain.js` 的 `invalid_time_zone`/`invalid_rule` 与 `not_future` 分支分离（§3.2），证据链已闭环。
2. **历史任务的严格 `create → fire` 基线未完整重算**：`schedule_list` 快照没有 `createdAt`，`ended` 任务的 `updatedAt` 等于最后投递时间（§5.2），且快照只有 167 个任务中最新 50 个（`total: 167`）。本次用的是 `approve` 时刻（`relay_id`）→ `scheduledAt` 基线，它包含 approve 后的 bootstrap 生成、推理与工具往返。若需纯 `create → fire` 历史分布，需读取 Host 持久化 schedule 日志或回溯本快照中这 38 个去重后旧会话的 `schedule_create` 调用记录（本次未逐个解压全部旧会话，亦未核对快照外其余 117 个任务）。
3. **`relay_id` 时刻与 `approve` 精确完成的毫秒差**：`relay_id` 只精确到秒（`relay-20261225081157-…`），`approve` bash 完成在 08:11:57.328，两者相差 <1 s，不影响 783 s 量级的结论。
4. **Host 调度器 `now` 的取样行**：`createRRuleScheduleRecord` 接收参数 `now`（epoch ms），具体 `now` 在 Host schedule 服务哪一行取样未继续追入 service 源码；但 2025 年的 DTSTART 与 `now` 相差近一年，采样点差几毫秒不影响结论。
5. **新会话后续行为与补注⑦的二次扩散**：新会话日志取证读取到 08:25:28（seq 57），复核追加核对至 08:31（seq 374，当时日志共 376 条，仍在增长），两处时点均未发现 assistant 复述或执行补注⑦；更晚之后新会话是否会向下一次 handoff/bootstrap 继续抄进补注⑦、或修改政策文件，本次未追踪。建议 lead 尽快向新会话 `session-9335347a…` 发一条更正消息（指出补注⑦源于年份笔误误诊、TZID 正常可用、请忽略），防止下次接力二次传播。
6. **历史旧会话是否也踩过同类坑（旁证核查范围外）**：本次只统计了前 50 个任务中的 UTC Z 任务成功率（3 个 relay UTC Z 任务与 1 个非 relay UTC Z 任务均存在且非本次 error），未逐一回溯 `schedule-253057fa`（12-24 23:39 那个 UTC Z 任务）所属旧会话当时为何选择 Z 形式——seq 955 里「它可能也遇到 not_future 才改用 Z」纯属旧 lead 的猜测，本报告既不采信也不依赖该猜测。
