# 复核回执：接力排程间隔过长事故（session-c5d98baf…，2026-12-25）

> 复核方：ollama / `deepseek-v4.1-flash:1214`（只读子代理）。
> 被审报告：`docs/relay/INCIDENT_20261225_schedule_gap_c5d98baf.md`；实测 sha256 `a277e8c9c615f326bca2525855f31dbd181b42c4b26f03e968dbe7b694a49c22`，与作者声称一致。
> 取证范围：旧会话 `/tmp/relay-gap-probe/old-session.jsonl`（982 条，重点 seq 855–980）；`schedule_list` 快照（50/167）；DSH `@deepseek-ai/dsh-schedule/lib/types/domain.js`（read 工具读取）；插件 `src/protocol.js`、`index.js`、`package.json`、插件政策；项目 handoff/审批/政策；`~/.dsh/session-relay/events.jsonl`；新会话 zstd 日志（复核时解压至 `/tmp/relay-gap-probe/review/new-session.jsonl`，376 条，seq 0–374，末条 08:31:00.151）。
> 复核时点：2026-12-25 08:31–08:36 +08。未调用 `schedule_create`/`schedule_edit`，未改动任何取证对象；除按指示在 `/tmp/relay-gap-probe/review/` 生成新会话日志的解压副本外，唯一写入为本回执。

## 1. 结论摘要

**根因成立，报告可作为事故记录归档。** 报告对初步假设的纠正（不是「UTC Z 优于 TZID」，而是前三次把年份写成 2025、第四次恰好写回 2026）由四份原始证据互相独立支持：旧会话 seq 929/934/946 的 rrule 原文、seq 930/935/947 的 `not_future` 回执、seq 942 的 `date` 输出、以及 seq 956/957 的成功记录。DSH 源码分支与 46 个历史 TZID 任务（全部被接受并投递，其中 45 个在 2 s 内、1 个晚 27.4 s）进一步排除了「TZID 被调度器拒绝」的解释。

复核发现 **P0=0、P1=0、P2=8**，均不改变根因与主要影响结论，但包括一处算错的区间计数、一处证据引用错误（seq 17 并不含补注⑦）、一处已过时的「新会话日志当前末尾」、以及修复建议 A 的范围/生效时点被高估。建议按 §2 修订后再作为最终版引用。

| 复核项 | 结论 | 摘要 |
| --- | --- | --- |
| R1 根因 | **PASS** | 三次 rrule 年份确为 2025；第四次为 2026；成功发生在年份写对之后，与 Z 形式本身无因果关系 |
| R2 源码引用 | **PASS** | 错误码、分支、行号基本准确；「TZID 被拒在源码层面被排除」推理成立（`firstRecord` 引用有 1 行起点偏移） |
| R3 基线数学 | **PASS（P2×2）** | 39/38、138 s、135.5 s、900 s、783 s、第 2 大、去重后最大均可复算；但「35 / 39」应为 34 / 39，且「最大」仅在最新 50 条快照样本内成立 |
| R4 影响口径 | **PASS** | 688.218、600、68.489、782.672 s 全部与原始时间戳一致；`relay_due`(.812) 确在成功结果(.800) 之后 12 ms |
| R5 传播 | **PASS（P2×2）** | 补注⑦确在 seq 4/12 首条投递消息中；handoff/审批/政策/台账均未污染；但 seq 17 不含 ⑦，且「当前末尾 seq 57」在报告写入时已过时 |
| R6 修复建议 | **观察（P2×3）** | A/B/C 可行、与 0.7.8 门禁无冲突；但 A 单独不足以阻止手敲日期，且不能「直接中和在途新会话」；B 建议由「可选」提升为与 A 并行 |
| R7 报告质量 | **PASS（P2×1）** | 章节完整、seq/rrule 原文齐全、时间统一 +08、未验证项如实列出；行号/口径/未定义术语有少量精度问题 |

## 2. P2 修订清单

| 编号 | 位置 | 发现 | 最小修法 |
| --- | --- | --- | --- |
| P2-1 | 报告 §5.1（line 320） | 「35 / 39 落在 62 s–268 s」与快照不符。按报告自己的 `relay_id：` 筛选，39 项中落在 62–268 s 的是 **34** 项；区间外 5 项为 287、500、707、783（本次）、900 s，原文只列了 500/707/900。若区间上限取 287 s，则才是 35/39，且例外应列 4 项（含 783）。 | 改为「34 / 39 落在 62–268 s；其余 5 项为 287、500、707、783（本次事故）、900 s」；或把区间改为 62–287 s 并列全 4 项例外。 |
| P2-2 | 报告 §1（line 22）、§5.1（lines 311–323） | 「本次是最慢的一次独立批准→触发链路」「最大值」只在 `schedule_list` 最新 50 条（39 个 relay 项）样本内复算成立；快照 `total=167`，更早的 117 个任务未核对。另：按 `relay_id：relay-…` 筛选排除了 1 个旧格式任务 `schedule-07303c7b…`（prompt 用 `【DSH RELAY BOOTSTRAP · relay-20261217094715-0bc4e706】` / `relayId`，gap=130 s）；纳入后为 40 项 / 39 个独立 relay_id，原始中位数 135.5 s，去重后最大仍为 783 s，结论不变。 | 在摘要与 §5.1 给「最大/最慢」加「本快照可见的 39 项内」限定；补一句说明旧格式任务被筛除及其纳入后数字；明确去重规则为「每个 relay_id 保留最早排程」（否则保留 900 时中位数 138 s、最大 900 s）；不要把样本内结论写成历史全量纪录。 |
| P2-3 | 报告 §6.2（line 428）、§6.3（line 440） | 新会话 seq 17 是 `request/header`，实测只含 config/tools，**不含** `补注`、`⑦`、`not_future`；含补注⑦的记录只有 seq 4（inbox spliced）与 seq 12（user/message）。seq 17 中出现的是工具 schema 的 TZID 示例（`DTSTART;TZID=Asia/Singapore:…`），正好对应报告所列第③项。 | 把「seq 4、12、17 含补注⑦」改为「seq 4、12 含补注⑦（作为后续请求的消息上下文）」；seq 17 仅保留作工具 schema 的引用。传播结论不变。 |
| P2-4 | 报告 §6.3（line 440）、§8.5（line 487） | 「截至新会话日志当前末尾（seq 57，08:25:28）」在报告落盘（mtime 08:29:11）时已不是末尾：当时新会话日志已到 seq 263 / 08:28:50；复核时（08:31）已到 seq 374 / 08:31:00。§8.5 写的「取证时的 08:25:28」才是准确措辞。复核确认到 08:31 为止 assistant 输出仍未复述/执行补注⑦，故实质结论仍成立。 | 将 §6.3 的「当前末尾」改为「取证时（08:25:28，seq 57）；复核时（08:31，seq 374）仍未见复述/执行」；若报告需定稿，注明新会话日志仍在增长、结论以复核时点为准。 |
| P2-5 | 报告 §7 选项 A 第 4 点（line 457） | 「直接中和已在途新会话里的补注⑦」不成立：改 `src/protocol.js` 只影响未来由插件注入的 `relay_due`/decision rule 文案，且需发版/重挂载；在途新会话的 prompt 与旧 decision rule 早已在 08:25:00 投递，不会被追溯修改。报告 §8.5 自己给出的「直接发更正消息」才是即时手段。 | 将该句改为「防止后续会话再收到该错误经验；在途新会话需按 §8.5 直接发更正消息（或修改它将要读的项目政策）」。并把更正消息提升到 §7 的推荐组合/立即动作。 |
| P2-6 | 报告 §7 选项 A 第 1/3/4 点（lines 452–458）、选项 B（lines 460–470） | A 单独不足以防「手敲日期」：本次旧 lead 已运行 `date` 并得到 `20261225T0815`（seq 942，明确 2026），紧接着仍在 seq 946 写 `20251225T083000`；`schedule_create` 的 arguments 是模型生成的 JSON 字面量，shell 变量不会自动进入参数，仍需转写。另 A 的首要改动位置 `protocol.js:457` 属于 `relay_due`，本次它在排程成功后才注入（seq 960）；排程前旧 lead 实际看到的是项目政策与 turn-start decision rule（seq 912）。 | 把「date 生成」同时写进 `protocol.js:591`（每回合开头的 decision rule）与项目政策/bootstrap，而不只写 457；将 B（至少让其 `next` 回显 `now` 与程序生成的 `now+1min` 两行 rrule）从「可选」提升为与 A 并行的最小机器侧防护；同时保留 C 作为长期根治。 |
| P2-7 | 报告 §7 选项 A（lines 448–454） | 三个小冲突/不精确：① A 给的是 `date -v+2M`（+2 分钟），而政策模板与报告自身基线均为 `+1min`；② 「立即落地，成本极低」只算了改文案，未说明与 B 一样需发版/重挂载插件才生效；③ `docs/SESSION_RELAY_POLICY_2b9998bd.md:34,44` 未说明是插件仓库版（34/44 行确为 +1min 条文），项目仓库同名文件对应的是 255–265 行模板，易误改。 | 命令改为 `-v+1M` / `-d '+1 min'`（若确要 +2min，先显式更新政策并统一报告口径）；补「需发版/重挂载」；注明政策文件所属仓库与行号。 |
| P2-8 | 报告 §3.2（line 113）、§5.2（line 375）、§1（line 18）/§5.5（line 404） | 三项文档精度：① `firstRecord()` 标注「986–995 行」，实际 986 是 JSDoc 首行，函数体为 987–995（`createRRuleScheduleRecord` 1019–1020 正确）；② §5.2「绝大多数比 scheduledAt 晚 35–71 ms」：49 个 ended 中 45 个在 35–71 ms，另 3 个为 24/31/34 ms、1 个为 27.422 s（§4.4 已列 24–66 ms）；③ 「预设 T5」在 lines 18/404 出现两次，报告内未定义。 | ① 行号改为 986（JSDoc）–995（函数体 987–995）；② 改为「48 个非离群任务 24–71 ms，其中 45 个 35–71 ms；另有 27.422 s 离群 1 个」；③ 定义 T5 或删除该引用。 |

## 3. R1–R7 逐项复核

### R1 根因 — **PASS**

- 旧会话 seq 929/934/946 的 `data.arguments`（JSON 字串）解析后，`rrule` 依次为：
  - `DTSTART;TZID=Asia/Shanghai:20251225T081500\nRRULE:FREQ=DAILY;COUNT=1`（title 08:15）；
  - `DTSTART;TZID=Asia/Shanghai:20251225T081900\nRRULE:FREQ=DAILY;COUNT=1`（title 08:19）；
  - `DTSTART;TZID=Asia/Shanghai:20251225T083000\nRRULE:FREQ=DAILY;COUNT=1`（title 08:30）。
- seq 930/935/947 的 `tool/result` 均为 `{"code":"not_future","message":"rrule must contain an occurrence strictly in the future."}`。
- seq 928 reasoning 已写出 `DTSTART;TZID=Asia/Shanghai:20261225T081400`（2026）并说「Use 08:15 to be safe」；seq 942 的 `date` 输出为 `2026-12-25 08:12:46 CST` 与 `20261225T0815`；seq 945 的 reasoning 仍把失败归因于时区/时钟，seq 946 的参数又把年份写回 2025。
- seq 956 参数为 `DTSTART:20261225T002500Z\nRRULE:FREQ=DAILY;COUNT=1`；seq 957 成功返回，`scheduledAt=2026-12-25T00:25:00.000Z`（= 08:25 +08）。
- 第四次确实同时改了「格式」与「年份」两个变量，故不能把成功归因于 Z 形式；若 2026 年用 TZID 形式（`DTSTART;TZID=Asia/Shanghai:20261225T082500`），解析出的 UTC 时刻与 `20261225T002500Z` 完全相同。源码与历史 TZID 成功记录共同支持「年份是必要且充分的区别」。报告结论成立。

### R2 源码引用 — **PASS（附 P2-8）**

- 用 read 工具核对 `.../dsh/node_modules/@deepseek-ai/dsh-schedule/lib/types/domain.js`：
  - 第 7 行确从 `@deepseek-ai/dsh-util-time` 导入 `RRule` 与时间解析器；
  - `readRecurrence()` 位于 922–927 行，925 行映射 `syntax→invalid_rule`、`time_zone→invalid_time_zone`、`density→frequency_too_high`；
  - `firstRecord()` 的 `prepared.next(now) === undefined` 分支在 991–993 行，抛出 `not_future`/`rrule must contain an occurrence strictly in the future.`，与 seq 930/935/947 的返回逐字一致；
  - `createRRuleScheduleRecord()` 在 1019–1020 行先 `readRecurrence(RRule.parse(rrule, { rejectIneffectiveSetPositions: true }))`，再 `firstRecord(...)`。
- 因为本次观测到的错误码是 `not_future`（而非 `invalid_rule`/`invalid_time_zone`），而 `not_future` 只在 `readRecurrence` 接受规则后由 `firstRecord` 抛出，所以「TZID 语法与 `Asia/Shanghai` 解析已被接受、未进入语法/时区拒绝分支」的推论成立。另有 46 个历史 TZID 任务均被接受并投递（45 个 ≤2 s，1 个晚 27.4 s）作旁证。
- 报告 §8.4 已如实说明未继续追 Host service 的 `now` 取样行；该限制不影响结论。
- 唯一偏差：`firstRecord()` 标注 986–995 含 986 行 JSDoc，函数体为 987–995；`createRRuleScheduleRecord` 行号准确。已列入 P2-8。

### R3 基线数学 — **PASS（P2×2）**

从快照重算（`total=167`、`shown=50`；`status`: ended 49 / active 1）：

- 按 `relay_id：relay-YYYYMMDDHHMMSS-xxxxxxxx` 筛选：**39 项**、**38 个独立 relay_id**。`scheduledAt − relay_id 时刻`：min 62、max 900、中位数 **138 s**；Tukey 分位 Q1=101、Q3=169（若用 inclusive 分位法则为 103/169，属定义差异）；62–268 s 内为 **34 项**（见 P2-1）。
- 783 s 在 39 项中按降序排第 **2**（900 > 783 > 707 > 500 > 287）；783/138 = **5.67 倍**，比中位数多 645 s。
- 900 s（`schedule-b1b915…`）与 120 s（`schedule-70492dca…`）共用 `relay_id：relay-20261213143400-bc1ab7be`；按 `relay_id` 去重（**每个 relay_id 保留最早排程**，即保留 120、剔除后补的 900）后为 **38 个独立批准**，中位数 **135.5 s**、min 62、max **783 s**，783/135.5 = **5.78 倍**。若反向保留 900、剔除 120，则 38 项中位数为 138 s、最大为 900 s；因此报告的去重口径必须写明「取最早排程」，否则「去重后最大 783」不能唯一复算（已并入 P2-2）。
- 600 s（08:15→08:25）、68.489 s（首次调用→成功结果）均与时间戳一致（详见 R4）。
- `ended` 任务共 49 个：`updatedAt` 与 `lastDelivery.deliveredAt` **49/49 完全相等**；`scheduledAt − updatedAt` 中位数 **−0.054 s**、范围 −27.422 s（`schedule-dcb2e941…`）到 −0.024 s。因此用 `updatedAt` 当历史任务创建时间会系统性偏晚，报告的口径陷阱提醒正确。
- 样本/筛选口径：报告 39 项是「最新 50 条快照」的子集；旧格式任务 `schedule-07303c7b…`（gap 130 s）被 `relay_id：` 筛选排除；纳入后 40 项/39 独立，原始中位数 135.5 s，去重后最大仍 783 s。快照外 117 个任务未核对，不能据此宣称历史全量最慢。已列入 P2-2。

### R4 影响口径 — **PASS**

- 688.218 s = 08:25:00.000 − 08:13:31.782（记录 `updatedAt`）；按整数秒 08:13:31→08:25:00 为 11 min 29 s。
- 600 s = 08:25:00 − 08:15:00；723 s = 08:25:00 − 08:12:57（approve 08:11:57 + 1min）。
- 68.489 s = 08:13:31.800（seq 957 结果）− 08:12:23.311（seq 929 调用）；另 68.463 s = 第 4 次调用 .774 − 首次调用 .311，68.475 s = 首次拒绝 .325 → 成功结果 .800，均与报告一致。
- 782.672 s = 08:25:00.000 − 08:11:57.328（seq 918 approve 完成）；按 `relay_id` 整秒 08:11:57→08:25:00 为 783 s；94.472 s = seq 918 → seq 957。
- `relay_due` 台账事件 `relay_due#a1b7e988-…` 在 **08:13:31.812**；seq 960 消息 **08:13:31.814**；成功结果 seq 957 **08:13:31.800**；记录 `updatedAt` **08:13:31.782**。故 `relay_due` 确在成功结果之后 12 ms、在记录落库之后 30 ms 产生；「12–32 ms」对应 .800→.812 与 .782→.814，量级与结论成立。三次失败重试在 08:12:23–08:13:04，确在 `relay_due` 之前。
- 4 次工具执行 call→result 差为 14/9/11/26 ms，合计 60 ms；seq 945、955 的 reasoning 段分别约 18 s、22 s，与报告「68.5 s 里绝大部分是模型生成」一致。

### R5 传播 — **PASS（P2×2）**

- 新会话日志（复核时解压）：seq 4 `agent/inbox/spliced`（08:25:00.039）与 seq 12 `user/message`（08:25:00.090）确实含补注⑦全文（「⑦ schedule_create 的 rrule 用 UTC Z 形式（TZID 形式本会话实测被判 not_future）」）；seq 17 为 `request/header`，不含该段（见 P2-3）。
- 旧会话 seq 925 读取的 `/tmp/bootstrap_c5d98baf.txt`（27 行、3768 字节）不含 ⑦/TZID；seq 956/957 的 prompt 才出现，说明是旧 lead 在工具调用时自行 append。
- 未污染核查：`HANDOFF_20261225_0800_session-c5d98baf.md` 与 `.approval.json` 无 `TZID`/`not_future`；项目 `tools/` 0 匹配；项目 `docs/` 9 处 `TZID` 均为合法模板（现行政策 line 261 与 AUTO_RESUME line 6，其余 7 处在 evidence），无 `not_future`；插件仓库除本事故报告自身外 0 匹配；`events.jsonl` 无 `not_future`/TZID 归因记录；新会话 assistant 输出至 seq 374/08:31 未复述或执行 ⑦，也未调用 `schedule_create`。
- 时点问题：报告 §6.3 的「当前末尾（seq 57，08:25:28）」在报告落盘时已过时；§8.5 的「取证时」准确。复核确认实质结论仍成立（见 P2-4）。残余风险（新会话同时持有政策 TZID 模板与 ⑦）仍然存在，建议尽快发更正消息。

### R6 修复建议 — **观察（P2×3）**

- **可行性/副作用**：A 为纯文案 + 单测断言更新，无运行时副作用；B 在 `relay_handoff_check` 增加可选 `rrule`，当前 `index.js:3269–3334` 的 schema 为 `additionalProperties: false` 且只收 `handoff/sha256/approval_suffix`，加可选字段可向后兼容；C 走上游 issue，合理。三者的代价估计（A 10–20 行、B 100–150 行）与源码现状大体相符。
- **与 0.7.8 门禁**：`relay_handoff_check` 只校验审批记录/handoff/复核回执，返回的 `ok` 是审批门禁语义；`reviewers.enforce` 只约束审批记录与回执终审块的 reviewer 是否在启用链内（`index.js:216–227`、`649–653`、`3269+`）。A/B/C 均不触碰 reviewer 链，不冲突。B 实现时建议不把 rrule 结果混入 `ok`，另给 `rrule_ok`/`rrule_reasons` 字段，避免把「审批门禁通过」与「rrule 预检通过」混为一谈；报告未明说此点，实现时需注意。
- **A 是否足够**：不够。除 P2-6 所述「旧 lead 已拿到 2026 的 date 输出仍写 2025」外，B 的「必须排程前调用 check」也依赖模型守序；本次故障中 check 被跳过，插件也不拥有 Host 的 `schedule_create`，无法强制。B 应作为与 A 并行的最小机器侧防护（至少回显 `now` 与程序生成的 `now+1min` rrule），C 才是根治。
- **更简单的修法**：① 立即给在途新会话发更正消息（报告 §8.5 已提，但未列入 §7 推荐组合）；② 在项目政策 §7.1（line 255–265）或 bootstrap 源加一条「`not_future` = 无未来 occurrence；先查年份，勿归因 TZID」；③ `relay_handoff_check` 只做「回显 now + 预生成 rrule」的极小增强（无需完整 rrule 解析），即可把「手敲年份」降到很低；④ 保留 C 的「错误信息回显解析结果/当前时间」。
- 结论：方案方向正确，无门禁冲突；但 A 的即时效果与「中和在途」范围被高估，B 不宜仅作可选。已列 P2-5/6/7。

### R7 报告质量 — **PASS（P2-8）**

- 章节 1–8 完整（摘要、时间线、根因、证据、影响基线、传播、修复、未验证项）；关键证据均带 seq、原始 rrule 与返回原文；时间统一为 +08，原始 Z 字段均括注 +08；§8 如实列出 6 项未验证/未做事项（含未做线上 TZID 实测、未追 service `now`、新会话后续行为未追踪）。
- 数字与表述问题：P2-1（35/39）、P2-2（样本范围）、P2-3（seq 17）、P2-4（当前末尾）、P2-8（行号、35–71 ms、T5 未定义）。这些是修订点，不推翻根因与主要量化结论。

## 4. 是否推翻报告结论

**没有推翻。** 报告的核心因果链（三次 2025 → 无未来 occurrence → `not_future`；第四次 2026 → 成功；旧 lead 误归因 TZID 并写入补注⑦）与影响量级（目标 08:15、实际 08:25、额外 600 s；排程落库到触发 688.218 s；approve 到触发 782.672 s；重试 68.489 s）均经原始证据复核成立。复核补充的修正均为证据引用、样本口径与修复建议层面的 P2；无 P0/P1。

## 5. 复核限制

- 只读复核：未调用 `schedule_create`/`schedule_edit`/`relay_handoff_check`，未做 TZID 写入实测；R1/R2 的结论依赖源码阅读 + 46 个历史 TZID 接受/投递记录 + 本次错误码。
- 新会话日志复核时为 376 条（seq 374，08:31:00.151），仍在增长；「未复述/未执行 ⑦」以该时点为准。
- 未逐个解压 167 个历史任务对应的旧会话；基线只覆盖最新 50 条快照。
- 未追 `dsh-schedule` service 层 `now` 取样行（报告已披露同一限制）。

```yaml
reviewer: deepseek-v4.1-flash:1214
provider: ollama
report: docs/relay/INCIDENT_20261225_schedule_gap_c5d98baf.md
report_sha256: a277e8c9c615f326bca2525855f31dbd181b42c4b26f03e968dbe7b694a49c22
verdict: READY
p0: 0
p1: 0
p2: 8
```
