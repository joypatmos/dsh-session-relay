# 复核回执（第二轮）：接力排程防复发（A′+B）与事故报告 r3（session-c5d98baf…，2026-12-25）

> 复核方：ollama / `deepseek-v4.1-flash:1214`（只读子代理，第二轮）。
> 被审对象：工作树未提交改动（`git diff` + 未跟踪 `src/rrule-precheck.js`、`test/rrule-precheck.test.mjs`）与事故报告 r3 `docs/relay/INCIDENT_20261225_schedule_gap_c5d98baf.md`。
> 报告 r3 实测 sha256：`9902e24fc9636a3c932a083c0907619d43cf021d7a43deeb09f14c1b41d0749f`，与任务给定及报告 r3 声明一致。
> 第一轮代码复核回执：`docs/relay/INCIDENT_20261225_schedule_gap_c5d98baf_FIX_REVIEW.md`（CHANGES_REQUESTED；P1×3 + P2×8），其绑定 r2 sha `4de11a5cbcd6cfc09d9f3717981368347b43d7c469d92976e91321946dd7976c`；r1 复核回执 `INCIDENT_..._REVIEW.md` 绑定 r1 sha `a277e8c9c615f326bca2525855f31dbd181b42c4b26f03e968dbe7b694a49c22`。三处 sha 引用均已核对。
> 复核时点：2026-12-25 09:07 起 +08（只读复核 + 写本回执）。
> 只读约束：未调用 `schedule_create` / `schedule_edit`，未执行 `git add/commit/push`，未改任何被审文件；唯一写入为本回执。DSH 侧源码仅用 read 工具读取 `app.asar` 内 `dsh/node_modules/` 下的文件（`dsh-util-time/lib/index.js`、`dsh-schedule/lib/types/domain.js`、`rrule/dist/esm/iter/index.js`、`rrule/dist/esm/rrule.js`）。
> 实测基线：`npm test` **533/533**；`npm run check` 全绿（23 test files / package 0 problems；写入本回执后 hygiene 162 text files 0 findings）。

## 1. 结论摘要

**verdict：CHANGES_REQUESTED；P0=0、P1=1、P2=4。**

第一轮三项 P1 **全部 CLOSED**：事故四条 rrule 回放、UTC 年界与跨年 `suggested_rrule`、DST 回拨自校验/回退 UTC `Z`、6 位秒与 TZID 接受集、`date '+%Y%m%dT%H%M%S'` 全量同步均实测正确。主路径（`suggested_rrule` = `FREQ=DAILY;COUNT=1`、`ok = gate_ok && rrule_check.ok`、门禁失败 `next` 不变、`atFixedNow` 固定时钟）无回归；事故报告 r3 的 r1→r2→r3 链、sha 引用与卫生规则合格。

但本轮为闭合 P2-1/2/3 新写的 **RRULE 严格化** 在“COUNT 耗尽/过去判定”上引入了 **1 个 P1 回归**：对带 BY* 或跨 DST 缺口、且 DTSTART 在过去的 `COUNT` 规则，`precheckRRule` 会把 **DSH 实际会接受** 的规则判成 `rrule-no-future-occurrence` / `dtstart-in-past-count1` 并断言“`schedule_create` 会拒 `not_future`”——实测 7 个用例全部复现（含 `FREQ=MONTHLY;BYMONTHDAY=30;COUNT=2`、`FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR;COUNT=5` 这类常规规则）。该失败方向是安全的（`next` 会引导改用 `suggested_rrule`，排程仍能成功），但它是本轮新增逻辑对“DSH 对齐”的违约，且与报告 r3 `:481/:487` 及 README/CHANGELOG 的“可证上界/不强行报耗尽/严格对齐”声明直接矛盾。

另发现 4 个 P2：② `parseRRuleLine` 的 `checkCost`/BYSETPOS 未应用 DSH `startDefaults`（误拒时间密集合法规则 + 误放 DSH 拒的 BYSETPOS 规则 + 不可满足 BY* 规则判 `ok:true` 无提示）；③ `test/api.test.mjs:674` 的 `TZID` 正则假设 host 默认时区可生成 TZID，`TZ=GMT` 下 `npm test` 实测 532/533；④ 文档/报告过度声明与 CHANGELOG 仍写“修订为 r2”；⑤ `protocol.js:457` “一律…或…”自相矛盾、`decision_rule` 与 `relay_due` 的 `date`/`suggested_rrule` 顺序不一致。

| 复核项 | 结论 | 摘要 |
| --- | --- | --- |
| R1 P1-1 闭合 | **PASS** | UTC 形式按 UTC 年比较 + 24h 近未来跨年宽限；原复现命令 `ok:true, lead=540`；跨年 `suggestRRule`（now=2026-12-31T15:59Z）给出 `20270101T000100` 且自检 `ok:true`；远未来错年仍拒。观察：宽限只覆盖未来侧（见 O-1） |
| R2 P1-2 闭合 | **PASS** | `suggestRRule` 墙钟回算 + `precheckRRule` 自检 + `leadMs−1000ms` 校验 + UTC `Z` 回退；NY 回拨第二轮→`DTSTART:20261101T062200Z`、第一轮→TZID；Lord Howe 半小时回拨第二轮→UTC `Z`、第一轮→TZID；EST/GMT/Invalid→UTC `Z`；非整毫秒 nowMs 自检通过（观察 O-2、O-5） |
| R3 P1-3 闭合 | **PASS** | 6 位秒强制、TZID 限 `UTC`/IANA `Area/Location` + Intl + canonical 检查、年份 ≥100；模块 `[^;:]+` 与 DSH `[^:;]+` 等价；`%Y%m%dT%H%M%S` 模型可见面全量同步 |
| R4 RRULE 严格性（P2-1/2/3） | **FAIL（P1×1、P2×1）** | 原 P2-1/P2-2 闭合、P2-3 部分 OPEN；常规合法规则（BYDAY/BYMONTH/BYSETPOS/INTERVAL/WKST/UNTIL-Z/COUNT+BY*）均过；但 COUNT+BY*/DST 误拒（P1-1）、`startDefaults` 缺失导致误拒/误放（P2-1） |
| R5 春季 gap / 秋季 fold | **PASS** | gap 墙钟 `rrule-malformed`（NY、Lord Howe），DSH `instantOf` 空 → `invalid_rule`；fold 取较早瞬间与 DSH `disambiguation:'earlier'` 一致（G1/G2/G3 实测） |
| R6 工具层与测试 | **PASS（P2×1 + 覆盖观察）** | `ok = gate_ok && rrule_check.ok`、门禁失败 `next` 不变、`atFixedNow` try/finally 且测试文件独立进程、10 个新增用例断言总体扎实；但 `TZ=GMT` 下 `test/api.test.mjs:674` 失败（P2-2）；BY*/DST 新分支无测试（见 P1-1/P2-1） |
| R7 文案与文档 | **FAIL（P2×2）** | r3 链/sha/卫生、P2-8 口径、`%S` 同步、事故 `next`/description 均合格；但“工作树已全部修毕/严格对齐/不强行报耗尽”与 P1-1/P2-1 不符，CHANGELOG 仍写 r2，`protocol.js:457` 措辞矛盾（P2-3、P2-4） |
| R8 回归 | **PASS** | `src/handoff-gate.js`、`src/guard.js`、`relay_due` 触发逻辑未改；零新依赖；`package.json` 仍 0.7.8；新模块在 `src/` 随包发布；533/533 与 check 全绿 |

## 2. 问题清单

### P1（建议修完再提交）

#### P1-1（R4/R7）`futureOccurrenceStatus`/`COUNT=1` 把 DSH 接受的 BY* 或跨 DST 缺口规则误判为“耗尽/过去”，并给出错误的 `not_future` 断言

- **位置**：`src/rrule-precheck.js:383-394`（`byPartsCount > 0` 的“宽松上界”）、`:397-424`（`MINUTELY/HOURLY/DAILY/WEEKLY/MONTHLY/YEARLY` 的 COUNT 步进）、`:520-521`（`count === 1 && diffMs <= 0` 直接判 `dtstart-in-past-count1`）。
- **DSH 事实**（只读源码）：
  - `@deepseek-ai/dsh-util-time` 的 `countWindow`（`:1244-1268`）按 `rrule` 枚举**实际匹配**的墙钟：DTSTART 不满足 BY* 时不会自动算一次出现（`rrule/dist/esm/iter/index.js:30,57` 的 `res >= dtstart` + `removeFilteredDays`），且 **DST 春季缺口墙钟不计数**（`:1255-1256` 遇 `instantOf === undefined` 直接 return，不递减 `remaining`）。`COUNT` 数的是“有效且匹配的出现”。
  - `startDefaults`（`:1065-1078`）会把 DTSTART 的星期/日/月补进 BY 部件，使带 BY* 的规则首现可能落在 DTSTART 之后最多一个周期（甚至更久，如 `BYMONTH`、`BYMONTHDAY=31`、`5MO`、闰日）。
  - 因此 `COUNT=n` 的最后一个出现**不等于** `DTSTART + (n−1)×nominal step`；`COUNT=1` 的 DTSTART 在 `byPartsCount > 0` 时也未必是唯一出现。
- **现象**（`now` 均为任务给定/事故时区；`localTz=Asia/Shanghai`）：下列规则 DSH 的 `next` 返回一个未来出现、`schedule_create` 会接受，但本模块返回阻断并称“`schedule_create` 会拒 `not_future`”：

  | 用例 | 规则 | `now`（UTC） | 本模块 | DSH 的 `next` |
  | --- | --- | --- | --- | --- |
  | A1 | `DTSTART;TZID=Asia/Shanghai:20261218T090000` + `FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR;COUNT=5` | 2026-12-24T00:00Z（周四 08:00 +08） | `ok:false`，`["rrule-no-future-occurrence"]` | 2026-12-24 09:00 +08（第 5 个也是最后一个出现仍在 1 小时后） |
  | A2 | `DTSTART;TZID=Asia/Shanghai:20260101T090000` + `FREQ=MONTHLY;BYMONTHDAY=30;COUNT=2` | 2026-03-10T00:00Z | `ok:false`，`["rrule-no-future-occurrence"]` | 2026-03-30 09:00 +08（2 月无 30 日，第 2 个出现顺延到 3 月） |
  | A4 | `DTSTART;TZID=Asia/Shanghai:20260101T090000` + `FREQ=MONTHLY;BYDAY=5MO;COUNT=3` | 2026-05-01T00:00Z | `ok:false`，`["rrule-no-future-occurrence"]` | 2026-06-29 09:00 +08（第 2 个出现） |
  | A6 | `DTSTART;TZID=Asia/Shanghai:20260101T090000` + `FREQ=WEEKLY;BYDAY=MO;BYMONTH=12;COUNT=2` | 2026-06-01T00:00Z | `ok:false`，`["rrule-no-future-occurrence"]` | 2026-12-07 09:00 +08（第 1 个出现） |
  | E1 | `DTSTART;TZID=Asia/Shanghai:20261222T090000` + `FREQ=DAILY;BYDAY=MO;COUNT=1` | 2026-12-25T00:12:23Z | `ok:false`，`["dtstart-in-past-count1"]` | 2026-12-28 09:00 +08（下周一；DSH 接受） |
  | F1 | `DTSTART;TZID=America/New_York:20261101T000000` + `FREQ=HOURLY;COUNT=3` | 2026-11-01T06:30Z | `ok:false`，`["rrule-no-future-occurrence"]` | 2026-11-01T07:00Z（回拨日 02:00 EST；`00:00→04:00Z`、`01:00→05:00Z`、`02:00→07:00Z`，第 3 个仍在未来） |
  | F2 | `DTSTART;TZID=America/New_York:20260307T023000` + `FREQ=DAILY;COUNT=2` | 2026-03-08T13:00Z（当地 09:00 EDT） | `ok:false`，`["rrule-no-future-occurrence"]` | 2026-03-09 02:30 EDT（3 月 8 日 02:30 因 spring gap 被 DSH 跳过且不计数，第 2 个出现为 3 月 9 日） |

- **复现**：
  ```sh
  cd "$(git rev-parse --show-toplevel)" && node --input-type=module -e '
  import {precheckRRule} from "./src/rrule-precheck.js";
  const t=(label,r,now)=>{const x=precheckRRule(r,{nowMs:now,localTz:"Asia/Shanghai"}); console.log(label, x.ok, JSON.stringify(x.codes))};
  t("A1","DTSTART;TZID=Asia/Shanghai:20261218T090000\nRRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR;COUNT=5",Date.UTC(2026,11,24,0,0,0));
  t("A2","DTSTART;TZID=Asia/Shanghai:20260101T090000\nRRULE:FREQ=MONTHLY;BYMONTHDAY=30;COUNT=2",Date.UTC(2026,2,10,0,0,0));
  t("A4","DTSTART;TZID=Asia/Shanghai:20260101T090000\nRRULE:FREQ=MONTHLY;BYDAY=5MO;COUNT=3",Date.UTC(2026,4,1,0,0,0));
  t("A6","DTSTART;TZID=Asia/Shanghai:20260101T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO;BYMONTH=12;COUNT=2",Date.UTC(2026,5,1,0,0,0));
  t("E1","DTSTART;TZID=Asia/Shanghai:20261222T090000\nRRULE:FREQ=DAILY;BYDAY=MO;COUNT=1",Date.UTC(2026,11,25,0,12,23));
  t("F1","DTSTART;TZID=America/New_York:20261101T000000\nRRULE:FREQ=HOURLY;COUNT=3",Date.UTC(2026,10,1,6,30));
  t("F2","DTSTART;TZID=America/New_York:20260307T023000\nRRULE:FREQ=DAILY;COUNT=2",Date.UTC(2026,2,8,13,0));'
  # 实测：A1/A2/A4/A6/F1/F2 ok=false ["rrule-no-future-occurrence"]；E1 ok=false ["dtstart-in-past-count1"]
  ```
- **根因**：BY* 分支的 `spanMs = count×interval×maxDaysPerPeriod` 以“首现 = DTSTART”为前提；BY 过滤一旦让首现后移或让相邻出现间隔大于 1 个周期，上界就不成立（A1 差 1 天、A2 差近 1 个月）。`COUNT=1` 分支未区分 `byPartsCount > 0`。非 BY 的 `MINUTELY/HOURLY/DAILY/WEEKLY` 步进把“名义出现”全算作有效出现，未扣 DSH 跳过的 gap 墙钟（F1/F2）。`E1` 的 `dtstart-in-past-count1` 分支本轮之前即存在，但 R4 明确要求核 `COUNT` 与 BY* 并存，且它同样输出错误的 `not_future` 断言。
- **最小修法**：
  1. `futureOccurrenceStatus`：`byPartsCount > 0` 且 `count !== undefined` 时**不返回 `'no'`**（返回 `'unknown'`；`UNTIL ≤ now`/`instantMs > untilMs` 仍可 `'no'`）。若坚持精确，需按 DSH `countWindow` 语义枚举实际匹配与 gap 跳过。
  2. `precheckRRule` 的 `count === 1 && diffMs <= 0` 仅在 `byPartsCount === 0` 时判 `dtstart-in-past-count1`；`byPartsCount > 0` 时走非阻断 `dtstart-in-past`（用“无法确认”文案），或先求首个匹配出现再判。
  3. 非 BY 的 `COUNT`：涉及非 UTC 时区的 DST 转换（gap 跳过）时保守返回 `'unknown'`；或按墙钟逐次实例化，遇不存在墙钟跳过且不计数（与 DSH `countWindow` 一致）。
  4. 补 A1/A2/A4/A6/E1/F1/F2 固定 `nowMs` 回归测试；同步修订报告 r3 `:481`（“BY* 规则在可证上界耗尽时也判”）与 `:487`（“无法廉价证明时不强行报耗尽”）及 README/CHANGELOG 的“严格对齐”措辞。
- **严重度说明**：失败方向是 fail-safe（`next` 明示“改用 suggested_rrule 原样排程”，不会导致排程失败或事故复发），但它是本轮新增严格化对“DSH 接受却被误拒”的回归，且错误文案与报告声明均不实，故列 P1；`suggested_rrule`/事故主路径不受影响。

### P2（可随后修，不阻断主路径）

#### P2-1（R4）`parseRRuleLine` 的 `checkCost`/BYSETPOS 未应用 DSH `startDefaults`：误拒合法时间密集规则、误放 DSH 拒的 BYSETPOS 规则；不可满足的 BY* 规则判 `ok:true` 无提示

- **位置**：`src/rrule-precheck.js:299-320`；对照 DSH `startDefaults`（`dsh-util-time:1065-1078`）与 `checkCost`（`:1051-1063`）。
- **DSH 事实**：`prepareRRule` 先 `startDefaults` 再 `ruleValues`→`checkCost`（`:1094-1096`）。`startDefaults` 对未给日期部件的规则补：`WEEKLY`→`BYDAY=DTSTART 星期`；`MONTHLY/YEARLY`→`BYMONTHDAY=DTSTART 日`；`YEARLY` 且无 `BYMONTH`→`BYMONTH=DTSTART 月`。故 `periodDays` 可能远小于模块用“无默认”算出的值，`candidates`/BYSETPOS 判定随之改变。
- **现象**（`now=2026-12-25T00:12:23Z`）：
  - **误拒合法规则**：`DTSTART;TZID=Asia/Shanghai:20261228T090000` + `RRULE:FREQ=MONTHLY;BYHOUR=0,1,…,23;BYMINUTE=0,…,59`：DSH 补 `BYMONTHDAY=28` 后 `periodDays=1`、`candidates=1440 ≤ 10080`，**接受**；模块算 `31×1440=44640`，报 `rrule-malformed`（“单 FREQ 周期候选数超过 DSH 上限 10080”）。
  - **误放 DSH 拒的规则**：下列均被模块判 `ok:true, codes:[]`，DSH 因 `rejectIneffectiveSetPositions: true` 或位置越界拒 `invalid_rule`（`candidates` 实际为 1 或 2）：
    - `FREQ=WEEKLY;BYSETPOS=1;BYHOUR=0`（DSH：默认 `BYDAY` → `candidates=1` → BYSETPOS 无效）
    - `FREQ=WEEKLY;BYSETPOS=3;BYHOUR=9,17`（DSH：`candidates=2`，位置 3 越界）
    - `FREQ=MONTHLY;BYSETPOS=3;BYHOUR=9,17`（DSH：默认 `BYMONTHDAY` → `candidates=2`）
    - `FREQ=YEARLY;BYSETPOS=3;BYHOUR=9,17`（DSH：默认 `BYMONTHDAY`/`BYMONTH` → `candidates=2`）
  - **不可满足 BY* 规则判 `ok:true` 无提示**：`DTSTART:20261228T001500Z` + `RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30`（以及 `BYMONTH=4;BYMONTHDAY=31`）模块 `ok:true, codes:[]`，DSH `hasCandidate` 为空 → `next` 未定义 → `not_future`（`domain.js:987-995`）。这是“`ok:true` 不能保证 DSH 接受”的残留形态（虽属罕见规则）。
- **复现**：
  ```sh
  cd "$(git rev-parse --show-toplevel)" && node --input-type=module -e '
  import {precheckRRule} from "./src/rrule-precheck.js";
  const now=Date.UTC(2026,11,25,0,12,23);
  for (const r of ["DTSTART;TZID=Asia/Shanghai:20261228T090000\nRRULE:FREQ=WEEKLY;BYSETPOS=1;BYHOUR=0","DTSTART;TZID=Asia/Shanghai:20261228T090000\nRRULE:FREQ=WEEKLY;BYSETPOS=3;BYHOUR=9,17","DTSTART;TZID=Asia/Shanghai:20261228T090000\nRRULE:FREQ=MONTHLY;BYSETPOS=3;BYHOUR=9,17","DTSTART;TZID=Asia/Shanghai:20261228T090000\nRRULE:FREQ=YEARLY;BYSETPOS=3;BYHOUR=9,17"]) console.log("C", JSON.stringify(precheckRRule(r,{nowMs:now,localTz:"Asia/Shanghai"}).codes));
  const H=[...Array(24).keys()].join(","), M=[...Array(60).keys()].join(",");
  const b=precheckRRule("DTSTART;TZID=Asia/Shanghai:20261228T090000\nRRULE:FREQ=MONTHLY;BYHOUR="+H+";BYMINUTE="+M,{nowMs:now,localTz:"Asia/Shanghai"});
  console.log("B1", b.ok, JSON.stringify(b.codes));
  console.log("D1", JSON.stringify(precheckRRule("DTSTART:20261228T001500Z\nRRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30",{nowMs:now,localTz:"Asia/Shanghai"}).codes));'
  # 实测：C 四例均为 []；B1 false ["rrule-malformed"]（44640）；D1 true []
  ```
- **最小修法**：把 `parsed.wall` 传入 `parseRRuleLine`，在算 `periodDays`/`times`/`candidates`/BYSETPOS 前按 DSH `startDefaults` 补默认 `BYDAY`/`BYMONTHDAY`/`BYMONTH`；对不可满足的月-日组合（如 2 月 30 日、4 月 31 日）给非阻断提示或至少在文档/返回中说明“BY* 穷举能力有限，最终以 `schedule_create` 为准”；补 C1–C4/B1/D1 测试。

#### P2-2（R6）`test/api.test.mjs:674` 的 `suggested_rrule` 正则假设 host 默认时区可生成 TZID；非 IANA 默认时区下 `npm test` 失败

- **位置**：`test/api.test.mjs:674`（`assert.match(granted.suggested_rrule, /^DTSTART;TZID=[^\s:]+:\d{8}T\d{6}\nRRULE:FREQ=DAILY;COUNT=1$/)`）。
- **现象**：`suggestRRule` 在 host 默认时区非 DSH 可接受形态（如 `TZ=GMT` 时 Node 的 `resolvedOptions().timeZone` 返回 `+00:00`）时**正确**回退 UTC `Z`，但测试正则只接受 `TZID` 形态，导致失败。`atFixedNow` 已消除年界/DST 窗口的真实时钟依赖，此为残留的 host 时区耦合。
- **复现**：
  ```sh
  cd "$(git rev-parse --show-toplevel)" && TZ=GMT npm test 2>&1 | grep -E '^(not ok|# (tests|pass|fail))'
  # 实测：not ok 14（relay_handoff_check ...）；# tests 533 / pass 532 / fail 1（失败断言 test/api.test.mjs:674，输入为 DTSTART:20261225T001423Z\nRRULE:FREQ=DAILY;COUNT=1）
  ```
- **最小修法**：正则改为同时接受两种形态（`^(?:DTSTART;TZID=[^\s:]+:\d{8}T\d{6}|DTSTART:\d{8}T\d{6}Z)\nRRULE:FREQ=DAILY;COUNT=1$`）；后面的 `precheckRRule(..., { nowMs: FIXED_NOW, localTz: 'Asia/Shanghai' }).ok === true` 已对两种形态成立，无需改。

#### P2-3（R7）文档/报告过度声明与陈旧版本标记

- **位置与问题**：
  - `CHANGELOG.md:15` 仍写“事故报告按复核回执修订为 r2（P2×8）”，实际报告已到 r3（r1→r2→r3）；应改为 r3（并保留 r2 的 P2×8 与 r3 的 P1×3 修复链）。
  - `README.md:453`（“严格对齐 DSH `RRule.parse`”）、`CHANGELOG.md:11-12`（“语法与 DSH `@deepseek-ai/dsh-util-time` 对齐”）、报告 r3 `:8`（“工作树已全部修毕”）、`:481`（“BY* 规则在可证上界耗尽时也判”）、`:487`（“BY* 规则的耗尽判断在无法廉价证明时不强行报耗尽”）与 P1-1/P2-1 的实测不符；修完 P1-1/P2-1 前这些表述不成立。
  - `index.js:3285` 的 `rrule` 参数 description 仅写“year mismatch / past occurrence”，未提 RRULE 语法/DST 缺口/耗尽；与 README 列表不一致（非错误，但会降低模型对 `rrule` 预检能力的预期）。
- **最小修法**：代码修 P1-1/P2-1 后同步这些句子；CHANGELOG 改 r3；把“严格对齐”限定为“结构/键/DTSTART/时区/春季 gap/基础组合与 DSH 对齐；BY* 与 COUNT 耗尽在无法廉价证明时作保守提示，最终以 `schedule_create` 为准”；`index.js:3285` 补全一句“grammar, year/past, COUNT/UNTIL exhaustion, DST gaps”。

#### P2-4（R7/文案）`protocol.js:457` “一律…或…”矛盾；`decision_rule` 与 `relay_due` 的 `date`/`suggested_rrule` 顺序不一致

- **位置**：`src/protocol.js:457`（“DTSTART **一律**原样复制预检返回的 `suggested_rrule`（…）**或**用 `date '+%Y%m%dT%H%M%S'` 程序生成…”）、`:591`（“DTSTART 用 `date …` 生成（含秒）**或**复制 `relay_handoff_check` 的 `suggested_rrule`”）。
- **问题**：`relay_due` 中“一律”与“或”语义冲突；`decision_rule` 把 `date` 放在前面，而 `relay_due`/政策/README 把 `suggested_rrule` 放在优先位置；模型可见的两处提示可能给出不同的默认选择。不是硬错误（两条路径都能生成合法未来 rrule），但 P2-4 的“口径统一”收口仍有小瑕疵。
- **最小修法**：relay_due 改为“DTSTART **优先**原样复制预检返回的 `suggested_rrule`（…）；仅在不调用预检时用 `date '+%Y%m%dT%H%M%S'` 生成并核对年份”；`decision_rule` 同步把 `suggested_rrule` 放在 `date` 之前。

### 观察（不计 P0/P1/P2）

- **O-1 年界宽限的非对称性**：`precheckRRule:490` 的宽限只覆盖 `diffMs > 0`。实测：now=`2026-12-30T15:59Z`（+08 12-30 23:59）、DTSTART=`20270101T000000` +08（未来 24h01m、跨年）→ `dtstart-year-mismatch`（J1）；而 23h59m 跨年通过（J2）；now=`2027-01-01T00:10Z`、`DTSTART:20261231T230000Z` + 无限 `DAILY`（过去侧跨年、DSH 接受）→ `dtstart-year-mismatch` + `dtstart-in-past`（H1）。与第一轮建议的“24h 近未来跨年宽限”一致，且 `suggested_rrule` 只 +2min 不会触发；建议在文档写明宽限只保未来侧，或对非 COUNT=1 规则把宽限扩到 `|diffMs| < 24h`。
- **O-2 `suggestRRule` 的 UTC 回退未自检**：`tryTz` 对 TZID 候选做了回算+预检，但 UTC `Z` 回退（`:589`）直接返回；`leadMs` 传 0（或 <~1s 且基准含毫秒）时会返回过去 DTSTART（实测 `suggestRRule({nowMs: NOW+678, leadMs: 0})` → `DTSTART:20261225T001223Z`，`precheckRRule(...).ok=false`）。生产调用固定默认 `suggestLeadMs=120000`，不受影响；建议在入口限制 `leadMs >= 1000` 或对回退结果再做一次未来性自检。
- **O-3 `dtstart-in-past` 的“未知”文案**：`:531` 写“规则含 BY*/月年周期等部件，未能确认剩余 occurrence”，但非 BY 的 `DAILY;INTERVAL=100;UNTIL=…` 或 `DAILY;UNTIL=…` 走 `'unknown'`（`:426-434`）时也会输出该句，归因不准确（I1/I2 实测）；建议改为“该规则未能廉价确认剩余 occurrence（可能含 BY*/月年/INTERVAL/UNTIL 部件）”。
- **O-4 报告 r3 `:505` 的“45 个历史 TZID 任务投递误差全部在 24–66 ms”**：作为 45 个 ≤2 s 子集的陈述准确（第 46 个晚 27.4 s 在 §4.4 说明），不构成第一轮 P2-5 的残留；若怕误读，可加“（其余 1 个晚 27.4 s）”。
- **O-5 `suggestRRule` 的 Lord Howe fold 未进单测**：`wallToInstantMs` 的 Lord Howe gap/fold 已测（`test/rrule-precheck.test.mjs:70-72`），但 `suggestRRule` 的 Lord Howe 回拨第二轮未直接断言；实测 `now=2026-04-04T15:15Z`（01:45 +10:30 第二轮）→ `DTSTART:20260404T151700Z`（UTC Z），第一轮 `14:45Z` → TZID；建议补一条固定 now 断言。
- **O-6 测试覆盖缺口**：本轮的 A1/A2/A4/A6/E1/F1/F2/C1–C4/B1/D1 均无单测（否则 P1-1/P2-1 会被直接拦下）；建议在 `test/rrule-precheck.test.mjs` 各补一条固定 `nowMs` 断言。已有 10 个新增用例（新模块 9 个 + `decision.test.mjs` 1 个）断言具体、时钟固定，质量总体合格。
- **O-7 工具层细节**：`relay_handoff_check` 的 `ok`/`gate_ok`/`rrule_check`/`suggested_rrule`/`next` 组合、`rrule` 为空/缺省时 `{ok:true, skipped:true}`、门禁失败时仍回显 `rrule_check`/`suggested_rrule` 均符合文档；`rrule` 非字符串时 `precheckRRule` 返回 `rrule-malformed`（schema 已限 string，可接受）。

## 3. 第一轮 P1/P2 对照

| 第一轮项 | 状态 | 验证摘要 |
| --- | --- | --- |
| P1-1 年界/UTC 年比较 | **CLOSED** | `precheckRRule("DTSTART:20261231T235900Z…", now=2026-12-31T23:50Z, localTz=Asia/Shanghai)` → `ok:true, codes:[], lead=540, local=2027-01-01T07:59+08:00`；`suggestRRule({nowMs:2026-12-31T15:59Z, tz:Asia/Shanghai})` → `20270101T000100` 且自检 `ok:true`；远未来 2036 仍报 year mismatch。宽限非对称见 O-1 |
| P1-2 回拨自校验/回退 Z | **CLOSED** | NY fold 第二轮（06:20Z）→ `DTSTART:20261101T062200Z`、`precheck ok:true, lead=120`；第一轮 → TZID；Lord Howe fold 第二轮（15:15Z）→ UTC Z、第一轮 → TZID；EST/GMT/Invalid → UTC Z；`nowMs+678` 自检 `ok:true` 且 lead ≥ 119000ms。测试未直接覆盖 Lord Howe suggest（O-5） |
| P1-3 秒位/TZID/年份/`%S` | **CLOSED** | 12 位 `20261225T0815`、`20261225T0025Z`、`TZID=EST/GMT/EST5EDT`、`Not/AZone`、`0050` 年、多 DTSTART 行均 `rrule-malformed`；`DTSTART;TZID=Asia/Shanghai:20261225T081500` → `ok:true`；`suggestRRule` EST/GMT → UTC Z；`%S` 已同步到 protocol×2、index description/next、README/README.en、DETAIL、政策、CHANGELOG、报告 r3 §7 |
| P2-1 春季 gap | **CLOSED** | NY `20260308T023000`、Lord Howe `20261004T021500` 均 `rrule-malformed`，message 含“DSH 会拒 invalid_rule”；`wallToInstantMs` 的跳后映射保留 |
| P2-2 COUNT/UNTIL 耗尽（原缺陷） | **CLOSED** | 非 BY：`DAILY;COUNT=2` 12-23/12-24 → `rrule-no-future-occurrence`；`COUNT=5` 仍有未来 → `dtstart-in-past`；`UNTIL` 已过、未来 DTSTART+过去 UNTIL、MONTHLY COUNT=2/3 均正确；无限 `DAILY` 过去 DTSTART → `dtstart-in-past`。但 BY*/DST 分支出现反向误判（新 P1-1） |
| P2-3 RRULE 行严格性 | **OPEN（部分闭合）** | 原 6 例（小写 `rrule:`、顺序颠倒、第三行、重复键、`SECONDLY`、`COUNT=1001`）及 `UNTIL` 缺 Z、`BYSECOND` 多值、`HOURLY;BYHOUR`、末尾 `;`、`BYFOO` 等现均 `rrule-malformed`；合法 BYDAY/BYMONTH/BYSETPOS/INTERVAL/WKST/UNTIL-Z/COUNT+BY* 样例均通过。但新 `checkCost`/BYSETPOS 与 DSH 仍有偏差（新 P2-1：C1–C4 误放、B1 误拒、D1 不可满足规则无提示） |
| P2-4 `+1min`/`now+2min` | **CLOSED** | protocol、index description/next、README/README.en、DETAIL、政策统一为“`+1min` 政策，默认实现为 `suggested_rrule` 的 `now+2min`”；残留措辞矛盾见新 P2-4 |
| P2-5 46/45/1 与“全部准时” | **CLOSED** | CHANGELOG 改为“46 个历史 TZID 任务全部被接受并投递（45 个误差 ≤2 s，1 个晚 27.4 s）”；protocol/next/政策/报告改“历史 TZID 任务全部正常投递”；报告 r3 `:469` 与 §4.4 一致 |
| P2-6 API 测试真实时钟 | **CLOSED** | `atFixedNow` 固定 `Date.now`（try/finally 恢复；`node --test` 每文件独立进程、文件内顺序执行）；`badYearRrule`/`futureRrule` 改固定值；年界/DST 窗口不再抖动。残留 host 时区形态问题见新 P2-2 |
| P2-7 单测覆盖缺项 | **CLOSED** | 已补 Lord Howe gap/fold、LA 跨日、1950、年界宽限、gap 语义、COUNT/UNTIL 耗尽、suggest 回拨、RRULE 严格性；新 BY*/DST COUNT 分支未覆盖（O-6） |
| P2-8 `ok:false` 与 `grant` 并存 | **CLOSED** | README.md:453/513、README.en.md:553/634、DETAIL:27/89、CHANGELOG:13、报告 r3:479 均写明；`next` 写“审批门禁通过，但 rrule 预检未过”；测试锁定 `[ok=false, gate_ok=true, status='grant']` |

## 4. 逐项复核 R1–R8

### R1 P1-1 闭合 — PASS

- 年份按 DTSTART 自身时区：`convertTz = form === 'tzid' ? tzid : 'UTC'`，`nowYear = partsInTz(now, convertTz).year`（`src/rrule-precheck.js:481,487-490`），展示时区仍用 `localTz`。
- 复现命令（第一轮回执原命令）输出 `ok:true, codes:[], lead_seconds:540, parsed_dtstart_local:"2027-01-01T07:59:00+08:00"`；`suggestRRule` 跨年自检 `ok:true`（详见 §3 P1-1 行）。
- 远未来 2036 仍 `dtstart-year-mismatch`（`["dtstart-year-mismatch"]`）；事故 2025 三条仍拒（见 R4 回放）。
- 观察 O-1：未来侧 24h 宽限符合第一轮建议；过去侧跨年仍阻断（DSH 对无限/COUNT>1 规则会接受），属既有启发式，建议文档注明或对称放宽。

### R2 P1-2 闭合 — PASS

- `suggestRRule`（`:563-590`）：`wholeTargetMs = floor((base+lead)/1000)*1000`；`tryTz` 做 `isDshTimeZone` → `partsInTz` → `wallToInstantMs(parts, tzid, base) === wholeTargetMs` → `precheckRRule(rr,{nowMs:base,localTz:tzid}).ok` → `checkLead >= lead - 1000`，任一失败回退 UTC `Z`。
- 实测：NY 2026-11-01 06:20Z（EST 第二轮）→ `DTSTART:20261101T062200Z`，`precheck ok:true, lead=120`；05:20Z 第一轮 → `DTSTART;TZID=America/New_York:20261101T012200`；Lord Howe 2026-04-04 15:15Z（+10:30 第二轮）→ `DTSTART:20260404T151700Z`，14:45Z 第一轮 → TZID；`EST`/`GMT`/`Invalid/Zone` → UTC Z；`NOW+678` → TZID 且 lead ≥ 119000ms；`Intl` 无默认时区时 → UTC Z（测试 `:247-256`）。
- 与 DSH 一致：`resolveLocalInstant` 用 `Temporal` 的 `disambiguation:'earlier'`（`dsh-util-time:226-230`），故 TZID 写回拨第二轮会被解析为较早（已过去）瞬间，自校验正确识别并回退。
- 观察 O-2：UTC 回退未自检，仅 `leadMs` 异常小（≤0）才会产出过去时刻；生产默认 120000。
- 观察 O-5：Lord Howe suggest 未进单测（手工验证通过）。

### R3 P1-3 闭合 — PASS

- 模块正则（`:18-20`）：`IANA_TIME_ZONE_RE` 与 DSH `IANA_TIME_ZONE`（`:31`）逐字相同；`DTSTART_TZID_RE` 的 TZID 组 `[^;:]+` 与 DSH `DTSTART_ZONED` 的 `[^:;]+` 只是字符类顺序不同，**等价**；两处秒位均强制 `\d{6}`（DST 侧 `DTSTART_UTC` 为 `\d{8}T\d{6}Z`）。
- `isDshTimeZone`（`:76-86`）依次做 `tzid === 'UTC' || IANA`、Intl 识别、`resolvedOptions().timeZone` 为 UTC 或 IANA，与 `canonicalizeTimeZone`（`dsh-util-time:194-214`）一致；`EST`/`GMT`/`EST5EDT`/`+00:00` 均被拒；`UTC`、`Etc/UTC`、`Asia/Calcutta`（canonical→`Asia/Kolkata`）、`America/Argentina/Buenos_Aires` 等接受。
- 年份：`MIN_DSH_YEAR = 100`（`:43`），`0000`–`0099` 拒，`0100` 起接受，与 DSH `basicTime`（`:874-896`）一致；日期/时分秒范围校验与 `Temporal` reject 等价。
- `parseDTstart` 的 `form: 'unknown'` + `splitRRuleLines` 的两行/顺序/大小写校验与 DSH `recurrenceLines`（`:898-902`）+ `parseStart`（`:904-914`）对齐；CRLF、行首尾 trim、过滤空行等价。
- `%Y%m%dT%H%M%S` 同步检查：`grep -rn "%Y%m%dT%H%M'"` 在模型可见面 0 残留（除报告 r3 引用事故历史命令 `%H%M` 并在 `:230` 明确加注“必须 `%H%M%S`”）。`src/protocol.js:457,591`、`index.js:3276,3314`、`README.md:453`、`README.en.md:555`、`docs/DETAIL.md:27`、政策 `:34`、报告 r3 `:465-472` 均为含 `%S` 形态。

### R4 RRULE 严格性（第一轮 P2-1/2/3）— FAIL（P1-1、P2-1）

- **逐字对照**：`SUPPORTED_PARTS`、`LIST_RANGES`、`WEEKDAY_SELECTOR`、`UNSIGNED_INT`/`SIGNED_INT`、`FREQ` 拒绝集、`COUNT 1–1000`、`INTERVAL`、`UNTIL`（`BASIC_UTC`+年份/日历校验）、`WKST`、`BYDAY` 去重（`+2TU`≡`2TU`）、`checkCombination` 8 条（`COUNT`+`UNTIL`、`BYSECOND`、`MINUTELY/HOURLY`+BY、`BYWEEKNO/BYYEARDAY`、`BYMONTHDAY`、序号 BYDAY、`BYWEEKNO`+序号、`BYSETPOS` 需另一 BY）与 DSH `:916-1021` 一致；`splitRRuleLines` 等价于 `recurrenceLines`。
- **合法样例实测全部通过**：`FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1`、`FREQ=YEARLY;BYMONTH=12;BYDAY=1MO`、`FREQ=YEARLY;BYMONTH=1,2,3;BYDAY=MO`、`FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR;WKST=SU;COUNT=6`、`FREQ=DAILY;UNTIL=20270101T090000Z`、`FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10`、`FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=1,2`、`FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=9,17;BYSETPOS=1`、`FREQ=YEARLY;BYYEARDAY=1,100`、`FREQ=MONTHLY;BYMONTHDAY=-1`、`FREQ=MINUTELY;INTERVAL=15;COUNT=5`、`FREQ=HOURLY;INTERVAL=2;UNTIL=…`、以及仅 BYHOUR 的 WEEKLY/MONTHLY/YEARLY 规则（`ok:true`）。
- **不通过的边界**：
  - 含 BY* 的 COUNT 耗尽/COUNT=1 过去判定误拒（P1-1，7 例）。
  - `checkCost`/BYSETPOS 缺 `startDefaults`（P2-1，C1–C4 误放、B1 误拒）。
  - 不可满足 BY* 规则（D1/D2）未来 DTSTART 判 `ok:true` 无提示。
- 执行方披露的“含 BY* 部件只做宽松上界”边界**不合理**：该上界不是上界（未计首现后移、BYMONTH/BYMONTHDAY/5MO/闰日带来的长间隔与 DST 跳过），且会产出阻断性 `rrule-no-future-occurrence`；与报告 r3 `:481/:487` 的“可证/不强行报”相反。可接受的做法是：无法廉价证明时给**非阻断** `dtstart-in-past` 的“无法确认”提示（`ok:true`），而不是 `'no'`。
- 事故四条回放（now=2026-12-25T00:12:23Z）：三条 2025 TZID → `ok:false, ["dtstart-year-mismatch","dtstart-in-past-count1"]`；`DTSTART:20261225T002500Z` → `ok:true, lead=757`；正确 TZID `20261225T081500` → `ok:true, lead=157`；`suggestRRule` → `DTSTART;TZID=Asia/Shanghai:20261225T081423`。无回归。

### R5 春季 gap / 秋季 fold — PASS

- 春季 gap：`wallToInstantMs` 映射到跳后瞬间（保留纯换算语义），`precheckRRule:492-507` 用 `wallUtcMs(partsInTz(instantMs, tzid)) !== wallUtcMs(parsed.wall)` 回验，不等即 `rrule-malformed`，message 说明 DSH 会拒 `invalid_rule`；DST 侧 `prepareRRule:1090` 用 `instantOf`（`resolveLocalInstant` 对 gap 返回 `undefined`）→ `RecurrenceInputError('syntax', …)` → `invalid_rule`，两端一致。NY `20260308T023000`、Lord Howe `20261004T021500` 实测拒绝。
- 秋季 fold：`wallToInstantMs` 取 `Math.min(exact)`（较早瞬间），与 DSH `disambiguation:'earlier'` 一致；`precheckRRule` 对 fold 的较早瞬间做年份/过去判定：`01:22` 第二轮 now=06:20Z → 解析为 05:22Z（过去）→ `dtstart-in-past-count1`（DSH 也会 `not_future`）；第一轮 now=05:20Z → `ok:true, lead=120`；无限 `DAILY` + 过去 fold DTSTART → `dtstart-in-past, ok:true`（DSH 接受，下次出现为次日）。无“重复墙钟取较晚”的不一致。
- `precheckRRule` 的 gap 判定只对 `form === 'tzid'`；UTC 形式天然无 gap。`suggestRRule` 总是从真实瞬间反写墙钟，不会生成 gap 墙钟；fold 第二轮经回算/预检回退 UTC Z（R2）。

### R6 工具层与测试 — PASS（P2-2 + 覆盖观察）

- `ok = gate_ok && rrule_check.ok`（`index.js:3346`）；未传/空 `rrule` → `rrule_check={ok:true,skipped:true}`，顶层 `ok` 退化为门禁结果（兼容旧调用）；`gate_ok`/`status`/`proof` 保留门禁事实。
- 门禁失败分支 `next` 只读 `result.reasons`，未引用 `rrule_check`；测试 `gateFailBadRrule.next === denied.next` 锁定；门禁失败+好 rrule → `[ok=false, gate_ok=false, rrule_check.ok=true]`。
- `atFixedNow`：`Date.now` 在 try/finally 中替换并恢复；`nowMs = Date.now()` 之后同时传给 `precheckRRule` 与 `suggestRRule`（同一时钟）；`node --test` 每文件独立进程、文件内顶层测试顺序执行，`Date.now` 补丁不跨文件/跨用例泄漏；`denied`/`hint` 未包 `atFixedNow` 但不依赖 now。残留问题：`suggested_rrule` 正则的 host TZID 假设（P2-2）。
- 新增用例（新模块 9 个 + decision 1 个）断言质量：固定 `NOW_MS`、显式期望值、覆盖年界/gap/fold/Lord Howe/LA/1950/COUNT/UNTIL/suggest 回退/严格语法；不足：未覆盖 A1/A2/A4/A6/E1/F1/F2/C1–C4/B1/D1，且 `api.test.mjs:674` 正则过窄。
- 工具层小项：`output` schema `OPEN_OUTPUT` 兼容新增字段；`rrule` 已进 `properties`（`required` 仍 `['handoff']`）；`okRender` 正常；`rrule` 参数 description 覆盖不全（P2-3）。

### R7 文案与文档 — FAIL（P2-3、P2-4）

- **合格项**：protocol 两处（`:457`, `:591`）保留全部原约束（禁止要求用户手动新建/开启、重试一次不放大余量、`not_future` 先查年份严禁归因 TZID）；`index.js:3312-3317` 的 `next` 在 rrule 失败时逐条列原因并引导 `suggested_rrule`；description（`:3274-3276`）不再写死 `+1min` 排程，统一“+1min policy / now+2min implementation”；README/README.en/DETAIL/政策/CHANGELOG 的 `ok` 公式、`skipped`、`suggested_rrule`、`%S` 口径一致；P2-8 并存说明已写清（README.md:453,513；README.en.md:553,634；DETAIL:27,89；CHANGELOG:13；报告 r3:479）。
- **报告 r3**：r1→r2→r3 链见 `:6-8`；r1 复核绑定 `a277e8c9…` 与 r1 回执一致；r2 绑定 `4de11a5c…` 与第一轮代码复核回执一致；r3 自身实测 `9902e24f…` 与声明一致；`grep` 未发现 `/Users/`、`/home/`、`/Volumes/`、`/Applications/` 或完整 `session-<uuid>`；`session-...` 均缩写，任务 ID 属允许证据标识；DSH 路径写为包内相对路径；卫生扫描 0 findings。`r2` 那处“仅据复核回执修订”的旧观察已在 r3 `:6` 改为“据复核回执与落地实现修订”。
- **不合格项**：报告 r3 `:8` “工作树已全部修毕”与 P1-1/P2-1 不符；`:481/:487` 的 BY* 耗尽/严格对齐声明不实；`CHANGELOG.md:15` 仍写“修订为 r2（P2×8）”；README/CHANGELOG 的“严格对齐 DSH `RRule.parse`”过度声明；`protocol.js:457` “一律…或…”矛盾、`decision_rule` 顺序与 `relay_due` 相反（P2-3/P2-4）。

### R8 回归 — PASS

- `git diff --name-only`：`CHANGELOG.md`、`README.en.md`、`README.md`、`docs/DETAIL.md`、`docs/SESSION_RELAY_POLICY_2b9998bd.md`、`index.js`、`src/protocol.js`、`test/api.test.mjs`、`test/decision.test.mjs`、`test/guard.test.mjs`；未跟踪 `src/rrule-precheck.js`、`test/rrule-precheck.test.mjs`。`src/handoff-gate.js`、`src/guard.js`、`src/lead.js`、`src/reviewers.js` 等均未改。
- `index.js` 仅 5 个 hunk（import、description、`rrule` 参数、execute 主体、return）；`src/protocol.js` 仅 `:457`/`:591` 两行字符串；`relay_due` 触发条件、标记、inbox 注入、`decision_rule` 注入时机未动。
- 零新依赖：`package.json`/lock 未改；`src/rrule-precheck.js` 无 import（仅内置 `Intl`）；测试只用 `node:test`/`node:assert`；`scripts/check.mjs` 的 `syntaxTargets` 自动纳入新 `src/*.js`；`package.json` 的 `files` 含 `src`。
- 版本仍 `0.7.8`；`[Unreleased]` 合规；`npm test` 533/533、`npm run check` 全绿（23 test files / package 0 / hygiene 0）。
- 备注：`TZ=GMT` 下 `npm test` 的 1 个失败是测试断言问题（P2-2），不是产品逻辑回归。

## 5. 复核方法与限制

- 只读：`git status --short`、`git diff`、`git diff --stat`、`git diff --name-only`；read 工具读取工作树文件与 DSH `app.asar` 内源码；仅用 `node --input-type=module -e` 与 `node --test`/`npm test`/`npm run check` 做只读验证（未改任何被审文件，唯一写入为本回执）。
- DSH 行为结论来自源码：`dsh-util-time` 的 `DTSTART`/`recurrenceLines`/`parseStart`/`ruleParts`/`ruleValues`/`checkCombination`/`startDefaults`/`checkCost`/`prepareRRule`/`countWindow`/`resolveLocalInstant`、`dsh-schedule` 的 `readRecurrence`/`createRRuleScheduleRecord`/`firstRecord`，以及 `rrule` 2.8.1 的 `iter/index.js`（`res >= dtstart`、过滤日、COUNT 递减、gap 不计数）。未做线上 `schedule_create` 写入实测（受只读约束）；P1-1/P2-1 的 DSH 预期由上述源码分支推得，未执行 DSH 代码。
- 未重做第一轮 r1→r2 的历史 P2×8 全量复核；对第一轮各项按本轮实际行为逐项标注 CLOSED/OPEN（§3）。未重算事故 §4.4 的 46/45/1 原始数据，沿用报告快照数字；本轮只核文档一致性。
- 本回执自身遵守仓库卫生规则（无宿主机路径、无完整 session UUID、无凭据形态）；写入后 `npm run check` 的 hygiene 为 162 text files / 0 findings。

```yaml
reviewer: deepseek-v4.1-flash:1214
provider: ollama
scope: docs/relay/INCIDENT_20261225_schedule_gap_c5d98baf.md (r3) + uncommitted A′+B fix (round 2)
report_sha256: 9902e24fc9636a3c932a083c0907619d43cf021d7a43deeb09f14c1b41d0749f
verdict: CHANGES_REQUESTED
p0: 0
p1: 1
p2: 4
```
