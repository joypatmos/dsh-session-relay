# 复核回执（第四轮/窄范围 Delta）：lead 收口 R3 两处 P2（session-c5d98baf…，2026-12-25）

> 复核方：ollama / `deepseek-v4.1-flash:1214`（只读子代理，第四轮窄范围 delta 复核）。
> 被审对象：工作树未提交的 A′+B 修复中，lead 在 R3 终审（READY / P2×2）之后修补的两处 P2：`src/rrule-precheck.js` 的 `impossibleMonthDay` 负日上限、`futureOccurrenceStatus` 的 `DTSTART > UNTIL` 判定，以及 `test/rrule-precheck.test.mjs` 的对应断言。
> R3 回执：`docs/relay/INCIDENT_20261225_schedule_gap_c5d98baf_FIX_REVIEW_R3.md`，实测 sha256 `b89dfdd7f351756776a89e4b9caba5d77c0b7ebf27d1ea5c88d14f70c4af5ec7`（READY；P2-1 `BYMONTH=2;BYMONTHDAY=-29` 误报、P2-2 `DTSTART > UNTIL` 且 `UNTIL > now` 漏报）。事故报告 r4 实测 sha256 `81656b7c70543e831136c3f67bed462702f2e4cf2815f71dd5d68ef57cf7a537`，与 R3 复核时一致（本轮未改）。
> 快照绑定（复核期间未再变）：`src/rrule-precheck.js` sha256 `163d4b7d59e470b0e7dba7b9643712b74e3516c2d6e4a48576a1d64b4eec4b63`（mtime 09:30:55）、`test/rrule-precheck.test.mjs` sha256 `c633580fd0914bee98fbc945dcac15bb73b8b83d7f0af95588799daf8d149159`（mtime 09:31:12）、`CHANGELOG.md` sha256 `b1811ac0970ae9c0ff0301639d104356e025a48041014acd470f464c6762ffc3`（mtime 09:32:15，含本轮两处 P2 收口条目）。
> 复核时点：2026-12-25 09:32 起 +08（只读复核 + 写本回执）。只读约束：未执行 `git add/commit/push`、未调用 `schedule_create`/`schedule_edit`、未改任何被审文件；唯一写入为本回执。DSH 侧源码仅用 read 工具读取 app.asar 内 `dsh/node_modules/` 下文件（`@deepseek-ai/dsh-util-time/lib/index.js`、`@deepseek-ai/dsh-schedule/lib/types/domain.js`、`rrule/dist/esm/iter/index.js`、`rrule/dist/esm/iterinfo/yearinfo.js`、`rrule/dist/esm/masks.js`）。
> 实测基线：`npm test` **539/539**（默认、`TZ=GMT`、`TZ=America/New_York` 均实测 539/539）；`npm run check` 全绿（23 test files / package 0 problems；写入本回执后复跑 164 text files / 0 findings）。

## 1. 结论摘要

**verdict：READY；P0=0、P1=0、P2=1。**

R3 两处 P2 均按要求收口：P2-1 的负 `BYMONTHDAY` 上限改为该月闰年最大日，12 个月 × 62 个非零日值的 744 组扫描与公历真值 **0 处分歧**；P2-2 在非 BY* 规则上新增 `DTSTART > UNTIL` 阻断，边界（相等、早 1 秒、晚 1 秒、TZID 形式）及「UNTIL 在未来且 DTSTART 在过去」的正常情形均与 DSH `scanWindow` 语义一致。两处改动未影响 R3 已 CLOSED 各项；`npm test` 与 `npm run check` 全绿。

本轮发现 **1 个非阻断 P2**：`DTSTART > UNTIL` 分支返回 `'no'` 后，外层 `rrule-no-future-occurrence` 的 `why` 文案仍只区分「UNTIL ≤ now」与「COUNT/DTSTART 限定的全部出现已过去」，导致该场景误写「DTSTART 与 COUNT 限定的全部出现均已过去」（实际 DTSTART 在未来、且规则无 COUNT）。阻断行为本身正确，仅归因文案错误；最小修法见 §2。

BY* 规则 + `DTSTART > UNTIL` 仍按「含 BY* 恒 `'unknown'`」保留漏报，系 R3 回执 P2-2 最小修法明确允许的既定口径（且 `CHANGELOG.md:16` 已限定「无 BY* 规则下」），列为观察 O-1，不计新 P2。

| 复核项 | 结论 | 摘要 |
| --- | --- | --- |
| D1 R3 P2-1：负 `BYMONTHDAY` 上限 | **PASS** | 2 月 `-29` 不报、`-30` 报；4/6/9/11 月 `-30` 不报、`-31` 报；其余月 `-31` 不报；744 组扫描 0 分歧；`BYMONTHDAY=0` 在更早的 range 校验被拒 |
| D2 R3 P2-2：`DTSTART > UNTIL` 阻断 | **PASS（P2-1）** | 非 BY* 阻断与 DSH `min(now, UNTIL)` 一致；`==`/1 秒边界正确；正常情形仍 `ok:true`；BY* 置后符合 R3 口径（O-1）；新增文案归因错误（P2-1） |
| D3 测试 | **PASS（观察）** | 固定 `nowMs`、断言精确、无偶发；新增测试对应「R3 P2-2」；P2-1 追加断言可追溯但未标编号；新测试未断言 message（P2-1 未被捕获） |
| D4 回归 | **PASS（观察）** | 539/539 × 3 组 TZ；check 全绿；A1/E1/F1/F2、NY fold、年界、suggestRRule 自检抽查均符合 R3；报告 r4 未同步新触发条件（O-2）；两文件未跟踪导致无法用 `git diff` 直接看 R3→R4 差异（O-3） |

## 2. 问题清单

### P2（可随后修，不阻断主路径）

#### P2-1（新，R4）`DTSTART > UNTIL` 阻断的 `why` 文案归因错误

- **位置**：`src/rrule-precheck.js:568-570`（`why` 仅两个分支）；触发源自本轮新增的 `:440`；用例 `test/rrule-precheck.test.mjs:343-354`（只断言 `ok`/`codes`，未断言 message）。
- **现象**（`now=2026-12-25T00:12:23Z`、`localTz=Asia/Shanghai`）：
  - `DTSTART:20261226T001500Z` + `FREQ=DAILY;UNTIL=20261225T020000Z` → `ok:false, ["rrule-no-future-occurrence"]`，但 reason 为「规则已没有未来 occurrence（**DTSTART 与 COUNT 限定的全部出现均已过去**）」。
  - 事实是 DTSTART（12-26 00:15Z）在未来、UNTIL 尚未到、规则也没有 COUNT；实际归因是「DTSTART 晚于 UNTIL，窗口内不存在任何 occurrence」。同样 `TZID` 形式 `DTSTART;TZID=Asia/Shanghai:20261226T081500` + 同一 UNTIL 也复现。
- **DSH 事实**：`scanWindow` 取 `bound = min(decision, prepared.limit)`（`dsh-util-time:1203`），`prepareRRule` 的 `limit` 为 UNTIL（`:1112`），`firstRecord` 在 `prepared.next(now)` 为 `undefined` 时抛 `not_future`（`domain.js:987-993`）。阻断结论正确，问题仅在 reason 文案。
- **最小修法**：`:569` 的 `why` 增加第三分支，例如
  `ruleInfo.untilMs !== undefined && instantMs > ruleInfo.untilMs ? 'DTSTART 晚于 UNTIL，窗口内不存在任何 occurrence' : 'DTSTART 与 COUNT 限定的全部出现均已过去'`；
  并在 `test/rrule-precheck.test.mjs:347-349` 补 `assert.ok(res.reasons[0].message.includes('DTSTART 晚于 UNTIL'))`（同时保留 `ok`/`codes` 断言）。
- **严重度说明**：`ok:false` 与 code 正确，不会放行 DSH 会拒的规则，也不影响事故防复发；但该工具的核心价值之一是避免 `not_future` 误诊，R3 P2-1 亦以「message 事实错误」定为 P2，故同一口径列 P2。若模型据此文案误以为「时间已过去」而盲目改时间，仍会被 `suggested_rrule` 与 DSH 兜底纠正，方向安全。

### 观察（不计 P0/P1/P2）

- **O-1（D2）BY* + `DTSTART > UNTIL` 仍 `ok:true` 裸放**：`futureOccurrenceStatus` 的 `byPartsCount > 0 → 'unknown'` 位于新增判定之前，故 R3 P2-2 的第二个复现例 `DTSTART:20261226T001500Z` + `FREQ=DAILY;BYDAY=SA;UNTIL=20261225T020000Z` 仍为 `ok:true, []`（实测）。DSH 对其同样会拒 `not_future`。但 R3 回执 P2-2 最小修法已写明「BY* 分支因任务清单要求 `byPartsCount > 0` 恒 `'unknown'`，可维持现状」，且 `CHANGELOG.md:16`、`README.md:453`、事故报告 r4 `:484` 均按「BY* 耗尽由 DSH 裁决／无 BY* 规则下」限定；方向 fail-safe。若未来要彻底收口，可把与 BY*/COUNT 推断无关的确定性判定 `UNTIL ≤ now || DTSTART > UNTIL` 移到 `byPartsCount` 之前，并同步「恒 unknown」口径与 BY* 提示文案；本轮不要求。
- **O-2（D4）事故报告 r4 `:484` 未补新增触发条件**：报告仍写「`COUNT=N` 最后一次出现 ≤ `now` 或无 BY* 时 `UNTIL ≤ now` → `rrule-no-future-occurrence`」，未提「`UNTIL > now` 但 `DTSTART > UNTIL`」；该句不假但已不完整。`CHANGELOG.md:16` 与 `README.md:453` 已覆盖新行为；报告 r4 sha 未变。可在下次报告修订补一句，不影响当前行为。
- **O-3（方法）两文件未跟踪，`git diff src/rrule-precheck.js test/rrule-precheck.test.mjs` 为空**：`src/rrule-precheck.js`、`test/rrule-precheck.test.mjs` 在 `git status` 中为 `??`，因此无法用 `git diff` 直接比对 R3→R4 的字节级差异；本轮以 R3 回执引用的行号/行为为基线、结合文件 mtime（均早于复核开始）与 sha256 绑定，确认只存在所述两处代码改动、测试追加与 `CHANGELOG.md:16` 一条收口记录。建议 lead 后续对新增源码/测试建立可 diff 的基线（如提交或 `git add -N`），便于后续轮次精确复核。
- **O-4（D1/D3）细节**：`d !== 0` 在 `impossibleMonthDay` 中为冗余兜底（`validIntegerList` 已在 `:209` 以 `signed && v === 0` 拒 0，实测 `BYMONTH=2;BYMONTHDAY=0` → `rrule-malformed`），与 DSH `listValues` 的 `signed && value === 0` 一致，无害；D1 新增的 `-30` 断言只查 `includes('by-impossible-date')` 未显式断言 `ok:true`（同分支的 `2/30`、`4/31` 已断言非阻断）；D1 追加断言未在 test 标题标注「R3 P2-1」（位于 R3 指认的 D1 用例内，并有注释与消息说明）。均不影响结论。

## 3. R3 两处 P2 对照

| R3 项 | 状态 | 验证摘要 |
| --- | --- | --- |
| P2-1 `BYMONTH=2;BYMONTHDAY=-29` 误报 | **CLOSED** | `impossibleMonthDay` 改为对每月取 `maxD`（2 月 29、4/6/9/11 月 30、其余 31）后 `Math.abs(d) <= maxD`；2/-29 与 2/29 不报、2/-30 与 4/-31 报；744 组扫描 0 分歧；`:582` 文案在修正后的触发集上为真；`minD` 已删 |
| P2-2 `DTSTART > UNTIL` 且 `UNTIL > now` 漏报 | **CLOSED（非 BY* 范围）** | `futureOccurrenceStatus` 新增 `instantMs > untilMs → 'no'`；非 BY* 复现例 `ok:false ["rrule-no-future-occurrence"]`；`DTSTART == UNTIL` 放行、晚 1 秒阻断；BY* 变体按 R3 允许保留（O-1）；新文案问题为 R4 P2-1 |

## 4. 逐项复核 D1–D4

### D1 R3 P2-1：负 `BYMONTHDAY` 上限 — PASS

- **DSH 掩码/负日解析**：`rrule/dist/esm/masks.js:15-20` 定义 `NM28=range(-28,0)`、`NM29=range(-29,0)`、`NM30=range(-30,0)`、`NM31=range(-31,0)`；`NMDAY366MASK` 的 2 月为 `NM29`（闰年）、`NMDAY365MASK` 的 2 月为 `NM28`（`:19-20`）；`yearinfo.js:107-127` 按闰年选 366/365 掩码；`iter/index.js:93-95` 用 `includes(bynmonthday, ii.nmdaymask[currentDay])` 匹配负日。故闰年 2 月 1 日的 `nmdaymask` 为 `-29`，`2/-29` 真实可达（如 2028-02-01）；非闰年才不可达，2 月负日上限取 29 正确。30 天月 `-30`=月初 1 日、`-31` 不可达；31 天月 `-31`=月初 1 日，均正确。
- **代码**：`:348-357` 用 `costLists`（含 `startDefaults` 补入的默认月/日）算 `anyPair`：`effMonths.some(m => { const maxD = ...; return effDays.some(d => d !== 0 && Math.abs(d) <= maxD) })`；`impossibleMonthDay = !anyPair`。`Math.abs(d) <= maxD` 对正负日等价于「该月该日存在某个公历年份」，无 `minD` 残留。
- **真值网格**：12 个月 ×（`-31..-1` 与 `1..31`，共 62 个非零日值）= **744 组**；与独立真值（`|d| > maxDays[m]`，2 月 29、30 天月 30、其余 31）比对：**0 处分歧**，共标 12 组（2 月 ±30/±31；4/6/9/11 月 ±31），其余均不标。实测点：`2/-29`、`2/29`、`4/-30`、`1/-31`、`11/-30`、`3/-31`、`12/-31`、`2/-28` 均 `ok:true []`；`2/-30`、`2/-31`、`4/-31`、`2/30`、`2/31` 均 `ok:true ["by-impossible-date"]`。
- **混合列表**：`2;BYMONTHDAY=30,-29`、`2;-30,-29`、`2;29,-29` 不报（存在可达日）；`2;30,-30` 报；`2,4;-30` 不报（4 月可达）；`2,4;31` 报；`4;-30,31` 不报。符合「存在任一可达 (月,日) 即不判不可能」。
- **`BYMONTHDAY=0`**：`validIntegerList`（`:203-212`）第 209 行对带符号列表拒 0，`BYMONTH=2;BYMONTHDAY=0` 实测 `ok:false ["rrule-malformed"]`；DSH `listValues`（`dsh-util-time:959-968`）同样以 `signed && value === 0` 拒 0。二者一致，0 在更早的 range 校验被拒；`impossibleMonthDay` 里的 `d !== 0` 是冗余兜底，无害。
- **文案**：`:582`「BYMONTH 与 BYMONTHDAY 组合在任意年份都无对应日期…」在修正后的触发集（2/±30、±31；30 天月 ±31）上为真；R3 担心的 `2/-29` 已不再触发。R3 建议的报告 r4 `:485` 限定语在谓词修正后无需改动（原句现为真）。
- **结论**：D1 **PASS**。

### D2 R3 P2-2：`DTSTART > UNTIL` 判定 — PASS（P2-1；O-1）

- **DSH 语义**：`prepareRRule` 设 `limit = until`（`dsh-util-time:1112`）；`nextOccurrence` 无 COUNT 走 `scanWindow(prepared, wallOf(after), after)`（`:1270-1273`），`scanWindow` 取 `bound = Math.min(decision, prepared.limit)`（`:1203`），枚举从 `periodAnchor` 起（≥ DTSTART）；当 DTSTART 晚于 UNTIL 时，首个可能 occurrence 已超 `limit`，`window.next` 为 `undefined` → `firstRecord` 抛 `not_future`（`domain.js:987-995`）。因此即便 `UNTIL > now`，只要 `DTSTART > UNTIL`，DSH 必拒；新增 `instantMs > untilMs → 'no'`（`:440`）与之一致。
- **边界与正常情形**（`now=2026-12-25T00:12:23Z`，`localTz=Asia/Shanghai`）：
  - `DTSTART:20261226T001501Z` + `UNTIL=20261226T001500Z` → `ok:false ["rrule-no-future-occurrence"]`；
  - `DTSTART:20261226T001500Z` + `UNTIL=20261226T001500Z` → `ok:true []`（`>` 而非 `>=`，与 DSH 接受 `DTSTART == UNTIL` 一致）；
  - `DTSTART:20261226T001500Z` + `UNTIL=20261226T001501Z` → `ok:true []`；
  - TZID 形式 `DTSTART;TZID=Asia/Shanghai:20261226T081500` + `UNTIL=20261225T020000Z` → `ok:false ["rrule-no-future-occurrence"]`；
  - **正常情形**：`DTSTART:20261224T003000Z` + `UNTIL=20261226T020000Z`（UNTIL 在未来、DTSTART 在过去）→ `ok:true ["dtstart-in-past"]`（未误阻断，符合预期）；
  - 对照：`UNTIL` 已过期 → `ok:false ["rrule-no-future-occurrence"]`，文案「UNTIL 已不晚于当前时刻」；`COUNT=1` 过去 → 仍 `dtstart-in-past-count1`；`COUNT>1` 跨 DST 的 `'unknown'` 行为未动。
- **放置位置（`byPartsCount > 0 → 'unknown'` 之后）**：合理。该判定虽与 BY* 推断无关，但当前实现与 R3 回执 P2-2 最小修法（「对非 BY* 规则…BY* 分支可维持现状」）、任务清单「`byPartsCount > 0` 恒 `'unknown'`」及 README/CHANGELOG 的既定口径一致；BY* 变体仍会由 DSH `not_future` 兜底（O-1）。若把它前置，会改变「恒 unknown」口径并需改 BY* 提示文案，超出本轮最小修法范围。
- **与 COUNT 的互斥**：`COUNT` 与 `UNTIL` 并存已在 `:274` 以 `rrule-malformed` 拒绝，故新分支只影响无 COUNT 的 UNTIL 规则，不会与 `countWindow` 语义冲突；有 COUNT 时 `untilMs` 为 `undefined`，不触发。
- **问题**：阻断后的 `why` 文案误归因为「DTSTART 与 COUNT 限定的全部出现均已过去」→ **P2-1**。
- **结论**：D2 行为 **PASS**；附带 P2-1。

### D3 测试 — PASS（观察）

- **规模**：`test/rrule-precheck.test.mjs` 现有 **15** 个 `test()`（`grep -c '^test('` = 15；R3 时为 14）；`npm test` 总计 **539/539**（R3 为 538）。
- **P2-2 新用例**：`test/rrule-precheck.test.mjs:343-354`，标题 `a DTSTART past UNTIL has no occurrence even while UNTIL is still in the future (R3 P2-2)`，与 R3 编号直接对应；固定 `now = Date.UTC(2026, 11, 25, 0, 12, 23)`；阻断例断言 `ok:false` + `codes` 精确等于 `['rrule-no-future-occurrence']`；对照例 `DTSTART:20261225T003000Z` + `UNTIL=20261225T020000Z` 断言 `ok:true` + `codes: []`；规则均为 UTC `Z` 形式，`localTz` 显式传参，不依赖宿主 TZ，无偶发。
- **P2-1 追加断言**：`:335-340`，复用既有 D1 用例的固定 `NOW_MS`；断言 `2/-29` 不含 `by-impossible-date`（消息「Feb -29 is reachable in a leap year」）、`2/-30` 含之（「Feb -30 never exists」）；既有 `2/29`、`2/30`、`4/31` 断言保留。断言精确、方向正确。
- **观察**：（1）新 P2-2 用例未断言 reason 文案，故未捕获 P2-1；最小修法里建议补 message 断言。（2）`-30` 未显式断言 `ok:true`（同分支 `2/30`、`4/31` 已断言非阻断；风险极低）。（3）P2-1 追加断言未在标题标注「R3 P2-1」，但位于 R3 回执指认的 D1 用例内，且有注释/消息，可追溯。
- **无偶发验证**：默认、`TZ=GMT`、`TZ=America/New_York` 三组均 539/539；新用例不依赖系统时钟/时区。
- **结论**：D3 **PASS**（上述为测试强度观察，非阻断）。

### D4 回归 — PASS（O-2、O-3）

- **测试与检查**：默认 `npm test` 539/539、`TZ=GMT` 539/539、`TZ=America/New_York` 539/539；`npm run check`：`PASS tests 23 files`、`PASS package 0 problems`、`PASS hygiene 163 text files, 0 findings`、`OK`。
- **抽查 R3 已 CLOSED 项**（`nowMs` 与 R3 相同）：
  - A1 `DAILY;BYDAY=MO,TU,WE,TH,FR;COUNT=5` → `ok:true ["dtstart-in-past"]`；
  - E1 `DAILY;BYDAY=MO;COUNT=1` → `ok:true ["dtstart-in-past"]`（无 `dtstart-in-past-count1`）；
  - F1 NY `HOURLY;COUNT=3` → `ok:true ["dtstart-in-past"]`；F2 NY `DAILY;COUNT=2` → `ok:true ["dtstart-in-past"]`；
  - NY fold：`DTSTART;TZID=America/New_York:20261101T013000` 解析为 `2026-11-01T05:30:00.000Z`（较早瞬间，符合 DSH `disambiguation: earlier`）；
  - 年界：`now=2027-01-01T00:10Z`，`DTSTART:20261231T230000Z` 无限 DAILY → `ok:true ["dtstart-in-past"]`、`year_mismatch=false`；`DTSTART:20261231T235500Z` + `COUNT=1` → `year_mismatch=false` 且 `["dtstart-in-past-count1"]`、`ok:false`；2025 年笔误 TZID（COUNT=1）→ `["dtstart-year-mismatch","dtstart-in-past-count1"]`；
  - `suggestRRule` 自检：`leadMs:0`（`nowMs=NOW+678`）→ `DTSTART;TZID=Asia/Shanghai:20261225T081224`，自检 `ok:true`；`tz:'EST'` → `DTSTART:20261225T001224Z`；Lord Howe 回拨 → `DTSTART:20260404T151700Z`，自检 `ok:true`。
- **改动面**：`git diff --stat` 仍为 R3 的 10 个已跟踪文件（117 insertions / 22 deletions；较复核开始时多出的 1 行为 `CHANGELOG.md:16` 本轮收口条目，09:32:15 写入）；`src/rrule-precheck.js` 仅 `impossibleMonthDay`（`:343-357`）、`futureOccurrenceStatus`（`:437-440`）与相关注释改动；`test/rrule-precheck.test.mjs` 仅 D1 追加断言与新增 P2-2 用例；`src/handoff-gate.js`、`src/guard.js`、`src/protocol.js`、`index.js` 等未因本轮再改；无新依赖。
- **报告**：事故报告 r4 sha256 仍为 `81656b7c…`，r4 `:484-485` 的 BY* 口径与「任意公历年份都无合法日期」仍成立；未补 `DTSTART > UNTIL` 触发条件（O-2）。
- **结论**：D4 **PASS**。

## 5. 复核方法与限制

- 只读：`git status --short`、`git diff`、`git diff --stat`、`stat`、`shasum -a 256`；read 工具读取工作树文件与 app.asar 内 DSH/rrule 源码；用 `node --input-type=module -e`、`npm test`、`npm run check` 做验证（唯一写入为本回执）。未执行 DSH 代码、未做线上 `schedule_create` 写入实测；DSH 侧结论由 `scanWindow`/`countWindow`/`firstRecord` 与 `rrule` 掩码源码推得。
- R3→R4 无法做源码字节级 diff：`src/rrule-precheck.js`、`test/rrule-precheck.test.mjs` 未跟踪；依赖 R3 回执的行号/行为基线、文件 mtime 与 sha256 绑定，以及本轮全量测试与网格/边界探针。
- D1 的 744 组网格与混合列表为独立真值比对（公历月份长度 + 负日语义），未调用 DSH 运行时；D2 的 DSH 预期由源码分支推得，未调用 `RRule.next`。
- 未重做 R1/R2 历史项的全量复核；对 R3 已 CLOSED 项采用快速抽查（A1/E1/F1/F2、NY fold、年界、suggestRRule 自检），其余由 539 个测试与 check 覆盖。
- 本回执自身遵守仓库卫生规则（无宿主机路径、无完整 session UUID、无凭据形态）；写入后 `npm run check` 的 hygiene 为 164 text files / 0 findings。

```yaml
reviewer: deepseek-v4.1-flash:1214
provider: ollama
scope: lead P2 delta on uncommitted A′+B fix (round 4)
verdict: READY
p0: 0
p1: 0
p2: 1
```
