# 复核回执（第三轮/终审）：接力排程防复发（A′+B）与事故报告 r4（session-c5d98baf…，2026-12-25）

> 复核方：ollama / `deepseek-v4.1-flash:1214`（只读子代理，第三轮终审）。
> 被审对象：工作树未提交改动（`git diff` + 未跟踪 `src/rrule-precheck.js`、`test/rrule-precheck.test.mjs`）与事故报告 r4 `docs/relay/INCIDENT_20261225_schedule_gap_c5d98baf.md`。
> 报告 r4 实测 sha256：`81656b7c70543e831136c3f67bed462702f2e4cf2815f71dd5d68ef57cf7a537`，与任务给定及报告 r4 声明一致。
> 前两轮回执：R1 `..._FIX_REVIEW.md`（实测 sha `a23c9b1f0dd1f52a3ed78d7b3359ef0b96a7d6ebf73f16cafc331d296818da17`；P1×3+P2×8 → `CHANGES_REQUESTED`）、R2 `..._FIX_REVIEW_R2.md`（实测 sha `b90e6802faf827bab1344fc321787c52eb51ddb1f8b3de158b53fadee189a478`；P1×1+P2×4 → `CHANGES_REQUESTED`）。报告 r4 `:7-9` 绑定的 r1 `a277e8c9…`、r2 `4de11a5c…`、r3 `9902e24f…` 与 R2 回执 `:5-6` 一致；R2 回执 `:5` 的 r3 实测 sha 与报告 r4 `:9` 一致；r1/r2 回执自身 sha 本次复算见上，与 R2 回执 `:6` 的绑定值互不冲突（后者绑定的是各版报告的 sha）。
> 复核时点：2026-12-25 09:22 起 +08（只读复核 + 写本回执）。
> 只读约束：未调用 `schedule_create` / `schedule_edit`，未执行 `git add/commit/push`，未改任何被审文件；唯一写入为本回执。DSH 侧源码仅用 read 工具读取 `app.asar` 内 `dsh/node_modules/` 下文件（`@deepseek-ai/dsh-util-time/lib/index.js`、`@deepseek-ai/dsh-schedule/lib/types/domain.js`、`rrule/dist/esm/iter/index.js`、`rrule/dist/esm/iterinfo/{index,yearinfo}.js`、`rrule/dist/esm/masks.js`）。
> 实测基线：`npm test` **538/538**（默认、`TZ=GMT`、`TZ=America/New_York`、`TZ=Asia/Tokyo`、`TZ=Africa/Cairo`、`TZ=UTC` 均 538/538）；`npm run check` 全绿（23 test files / package 0 problems；写入本回执后 hygiene 163 text files / 0 findings）。

## 1. 结论摘要

**verdict：READY；P0=0、P1=0、P2=2。**

R2 的 P1×1 与 P2×4 **全部 CLOSED**；R1 的三项 P1 复现仍正确；事故四条回放、R2 七个误判例（A1/A2/A4/A6/E1/F1/F2）、B1/C1–C4/D1/D2、跨年宽限、回拨/缩写时区回退、三组 TZ 下的测试全部实测通过。`startDefaults` 与 DSH 源码逐条比对一致，并在 2965 组生成规则上与独立 oracle 比对，malformed 判定 **0 处分歧**，因此「补默认后放过 DSH 会拒的规则」这一新回归风险未成立。

本轮只发现 **2 个非阻断 P2**，都在新加的窄口径/提示边界上，不影响主路径与事故防复发：

1. `by-impossible-date` 对 `BYMONTH=2;BYMONTHDAY=-29` **误报**：闰年 2 月的 `-29` 是合法日期（DSH `rrule` 闰年 2 月负日掩码为 `-29..-1`，对应 2 月 1 日），DSH 会接受该规则；当前代码按 `minD=28` 判成「任意年份都无对应日期」。
2. `UNTIL > now` 但 `DTSTART > UNTIL`（UNTIL 早于 DTSTART）的规则仍返回 `ok:true` 且 `codes: []`：DSH `firstRecord → prepared.next(now)` 无未来出现，会拒 `not_future`。R2 的 P1-1 最小修法里列过 `instantMs > untilMs 仍可 'no'`，本次未采纳该半句。

两者失败方向均 fail-safe：前者只多一条非阻断提示（`ok` 仍 `true`）；后者最多白跑一次 `schedule_create` 被 `not_future` 拒，再按政策重试/报告，不会造成错误排程或长间隔。按「P2=可随后修、不阻断主路径」口径列 P2；各有 1 行最小修法与固定 `nowMs` 用例建议。

| 复核项 | 结论 | 摘要 |
| --- | --- | --- |
| R1 R2-P1-1 闭合 | **PASS** | 7/7 误判例均 `ok:true, ["dtstart-in-past"]`；`byPartsCount>0` 恒 `'unknown'`；`dtstart-in-past-count1` 仅 `count===1 && byPartsCount===0`；非 BY* COUNT 跨 DST 偏移变化退 `'unknown'`；事故 2025 三条仍拒、2026 两条过 |
| R2 R2-P2-1 闭合 | **PASS（新 P2-1）** | `startDefaults` 补默认与 DSH 顺序/公式一致（oracle 2965 组 0 分歧）；B1 过、C1–C4 拒、D1/D2 非阻断 `by-impossible-date`、2/29 不误标；新增 `2/-29` 误报见 P2-1 |
| R3 R2-P2-2/3/4 闭合 | **PASS** | `TZ=GMT`/`America/New_York`/`Asia/Tokyo`/`Africa/Cairo`/`UTC` 全 538/538；文档不再「严格对齐」；CHANGELOG 修订链到 r4；`protocol.js:457/:591` 语义与顺序一致且不含「可用」 |
| R4 观察项 | **PASS** | 对称跨年宽限（过去侧 70min 跨年不报 mismatch、`past-count1` 照报）；`suggestRRule({leadMs:0})` 自检（默认 TZ 取下一秒 TZID、`EST` 回退 UTC Z 并自检）；非 BY* `'unknown'` 文案归因准确 |
| R5 新回归风险 | **PASS（P2-1）** | `startDefaults` 零分歧；`by-impossible-date` 744 组单月扫描仅 `(2,-29)` 误报；固定偏移时区不误触发 DST 守卫；`Africa/Cairo` 2026 实际有 DST（非固定偏移），触发只在真实转换区间 |
| R6 工具层/测试/文档 | **PASS（含观察）** | `ok = gate_ok && rrule_check.ok`（`index.js:3346`）；门禁失败 `next` 不变；`atFixedNow` try/finally 可靠；`test/rrule-precheck.test.mjs` 实为 **14** 个 `test()`（非 15）+ api/decision/guard 断言，质量扎实；claims 不变量兼容 |
| R7 回归 | **PASS** | `src/handoff-gate.js`、`src/guard.js`、`relay_due` 触发逻辑未改；零新依赖；版本 0.7.8；538/538；check 全绿 |

## 2. 问题清单

### P2（可随后修，不阻断主路径）

#### P2-1（R2/R5）`by-impossible-date` 对 `BYMONTH=2;BYMONTHDAY=-29` 误报

- **位置**：`src/rrule-precheck.js:346-355`（`impossibleMonthDay` 的 `minD` 取 28）；文案 `:577`；测试 `test/rrule-precheck.test.mjs:323-335`（只验了 2/29、2/30、4/31，未验负日）；报告 r4 `:485` 与 CHANGELOG `:12` 的触发条件表述。
- **DSH 事实**：`rrule` 2.8.1 的负日掩码 `NMDAY366MASK` 在闰年 2 月为 `NM29 = range(-29,0)`（`rrule/dist/esm/masks.js:16,19`），非闰年为 `NM28`（`:15,20`）；DSH `countWindow`/`scanWindow` 按该掩码匹配。故 `FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-29` 在闰年 2 月 1 日有合法 occurrence（如 2028-02-01），DSH 接受并排程；`2/30`、`4/31` 才真正不可能。
- **现象**（`now=2026-12-25T00:12:23Z`）：
  - `DTSTART:20261228T001500Z` + `FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-29` → `ok:true, ["by-impossible-date"]`（误报；message 称「在任意年份都无对应日期」，与事实不符）。
  - `...;BYMONTHDAY=30,-29`、`...;BYMONTHDAY=-30,-29` 同样误报；`BYMONTHDAY=29`、`2/30`、`4/31` 行为正确。
  - 单月全量扫描（`BYMONTH=1..12` × `BYMONTHDAY=-31..31` 去 0，共 744 组）：仅 `(m=2, d=-29)` 一处与「任意年份是否可能」真值不符。
- **复现**：
  ```sh
  cd "$(git rev-parse --show-toplevel)" && node --input-type=module -e '
  import {precheckRRule} from "./src/rrule-precheck.js";
  const now=Date.UTC(2026,11,25,0,12,23);
  for (const d of [-29,29,30]) {
    const x=precheckRRule("DTSTART:20261228T001500Z\nRRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY="+d,{nowMs:now,localTz:"Asia/Shanghai"});
    console.log("2/"+d, x.ok, JSON.stringify(x.codes));
  }'
  # 实测：2/-29 true ["by-impossible-date"]；2/29 true []；2/30 true ["by-impossible-date"]
  ```
- **最小修法**：`src/rrule-precheck.js:350-352` 的负日上限也用 `maxD`（2 月为 29），即 `return (d > 0 && d <= maxD) || (d < 0 && -d <= maxD)`，删去 `minD`；同步把 `:577` 文案与报告 r4 `:485` 的「任意年份都无合法日期」限定为「该组合在任一公历年份都没有合法日期（闰年 2 月 -29 合法）」。补固定 `nowMs` 用例：`2/-29`、`2/29` 不报；`2/30`、`4/31` 报。
- **严重度说明**：非阻断提示，`ok` 仍 `true`，不影响排程；但它违背 R5 「只对真正不可能的月日组合触发」的判据，且 message 是事实错误，故列 P2。

#### P2-2（R4/R1）`UNTIL` 早于 `DTSTART` 且 `UNTIL > now` 时未报耗尽（`ok:true` 裸放 DSH 会拒的规则）

- **位置**：`src/rrule-precheck.js:434-435`（`byPartsCount > 0` 先返回 `'unknown'`；非 BY* 的 `UNTIL` 只判 `untilMs <= now`，不判 `instantMs > untilMs`）与 `:470-472`（无 COUNT 时 `UNTIL > now` 一律 `'unknown'`）；对照 R2 回执 P1-1 最小修法第 1 条「UNTIL ≤ now / instantMs > untilMs 仍可 `'no'`」。
- **DSH 事实**：`firstRecord`（`domain.js:987-995`）取 `prepared.next(now)`；`nextOccurrence` 的 `scanWindow`（`dsh-util-time:1197-1232`）把 `bound` 取 `min(now, UNTIL)`，DTSTART 晚于 UNTIL 时首个 occurrence 已超 `limit`，`next` 为 `undefined` → `not_future`。
- **现象**（`now=2026-12-25T00:12:23Z`）：
  - `DTSTART:20261226T001500Z` + `FREQ=DAILY;UNTIL=20261225T020000Z`（UNTIL 还有近 2 小时才到、但早于 DTSTART）→ `ok:true, codes: []`；DSH 会拒 `not_future`。
  - 同形加 `BYDAY=SA` 亦 `ok:true, codes: []`。
  - 对照：`UNTIL` 已过去（`20261224T...`）或 `COUNT=1` 过去均能正确阻断（已有测试覆盖）。
- **复现**：
  ```sh
  cd "$(git rev-parse --show-toplevel)" && node --input-type=module -e '
  import {precheckRRule} from "./src/rrule-precheck.js";
  const now=Date.UTC(2026,11,25,0,12,23);
  for (const r of [
    "DTSTART:20261226T001500Z\nRRULE:FREQ=DAILY;UNTIL=20261225T020000Z",
    "DTSTART:20261226T001500Z\nRRULE:FREQ=DAILY;BYDAY=SA;UNTIL=20261225T020000Z"]) {
    const x=precheckRRule(r,{nowMs:now,localTz:"Asia/Shanghai"});
    console.log(x.ok, JSON.stringify(x.codes));
  }'
  # 实测：两条均 true []
  ```
- **最小修法**：`futureOccurrenceStatus` 第 435 行对非 BY* 规则改为 `if (untilMs !== undefined && (untilMs <= now || instantMs > untilMs)) return 'no'`；补固定 `nowMs` 用例（未来 DTSTART + 更早的未来 UNTIL，非 BY* 与 BY* 各一）。BY* 分支因任务清单明确要求「`byPartsCount > 0` 恒 `'unknown'`」，可维持现状（见 O-2）；若 lead 同意把「与 COUNT/BY* 推断无关的确定性 UNTIL 判断」放在 `byPartsCount` 之前，则可一并覆盖 BY*，但那会改变「恒 unknown」的字面口径，需 lead 拍板。
- **严重度说明**：漏报方向，DSH 端有 `not_future` 兜底，最坏白跑一次排程并触发一次重试；不影响事故防复发（2025 年份笔误仍被 `dtstart-year-mismatch` 拦截），故 P2。

### 观察（不计 P0/P1/P2）

- **O-1 DST 守卫区间偏宽**：`hasDstTransitionBetween(instantMs, now, convertTz)`（`src/rrule-precheck.js:409-421,438-440`）采样的是 `[DTSTART, now]` 而非 COUNT 窗口，DST 时区里早已耗尽的旧 COUNT 规则也退 `'unknown'`：实测 `DTSTART;TZID=America/New_York:20260301T090000` + `FREQ=DAILY;COUNT=2`，`now=2026-12-25` → `ok:true, ["dtstart-in-past"]`（DSH 会拒 `not_future`）。方向安全；报告 r4 `:484` 已按「跨 DST 转换区间（区间采样出现 UTC 偏移变化）」披露。固定偏移时区（Asia/Shanghai、Asia/Tokyo、UTC）仍精确耗尽（实测 `FREQ=DAILY;COUNT=2` 均报 `rrule-no-future-occurrence`）；`Africa/Cairo` 2026 实际有 DST（冬 +2、夏 +3，4 月下旬进入、10 月下旬退出），跨其真实转换的 COUNT 退 `'unknown'` 属正确触发（见 O-5）。
- **O-2 BY* + `UNTIL ≤ now` 也随「恒 unknown」不再阻断**：`DTSTART;TZID=Asia/Shanghai:20260101T090000` + `FREQ=DAILY;BYDAY=MO;UNTIL=20260601T000000Z` → `ok:true, ["dtstart-in-past"]`；`UNTIL` 已过去、`BY*` 与否都不影响「无未来」这一确定性结论，R2 曾写「UNTIL ≤ now 仍可 `'no'`」。当前实现按任务清单「`byPartsCount > 0` 恒 `'unknown'`」执行，属预期取舍；如要消除该漏报，可把 `UNTIL ≤ now || instantMs > UNTIL` 放在 `byPartsCount` 判断之前（不依赖 BY*/COUNT 推断）。
- **O-3 未来 UNTIL 窗口内无匹配 occurrence 仍 `'unknown'`**：`DTSTART;TZID=Asia/Shanghai:20260131T090000` + `FREQ=MONTHLY;UNTIL=20260215T000000Z`，`now=2026-02-01` → `ok:true, ["dtstart-in-past"]`（2 月无 31 日、3 月 31 日已晚于 UNTIL，DSH 拒 `not_future`）。报告 r4 `:484` 只声明「`UNTIL ≤ now` → 报耗尽」，`README.md:453` 的「简单 `COUNT`/`UNTIL` 耗尽」易被读宽；建议文档注明 UNTIL 仅在已过期（或 DTSTART 晚于 UNTIL，见 P2-2）时本地判耗尽，其余交 `schedule_create` 裁决。要精确判定需在 UNTIL 窗口内枚举，成本不低，可保持现状。
- **O-4 超出 DSH 9999 年上限的未来 occurrence 未纳入**：`DTSTART;TZID=Asia/Shanghai:20260101T090000` + `FREQ=DAILY;INTERVAL=3000000;COUNT=2` 或 `FREQ=YEARLY;INTERVAL=9000;COUNT=2` → `ok:true, ["dtstart-in-past"]`；DSH `countWindow`/`rrule` 在 `year > 9999` 处停止，`next` 为 `undefined` → `not_future`。属极端 INTERVAL；如要收口，可在 `futureOccurrenceStatus` 把超过 9999 年的候选视为不存在。当前不影响现实排程。
- **O-5 任务清单把 `Africa/Cairo` 列为固定偏移时区不准确**：Node 2026 年实测 `Africa/Cairo` 1–4 月 +2、5–10 月 +3、11–12 月 +2（2023 年起埃及恢复夏令时）。DST 守卫只会因真实偏移变化触发，不会在固定偏移时区误触发；在 Cairo 跨转换的 COUNT 规则退 `'unknown'` 是设计内行为。固定偏移验证应使用 Asia/Shanghai / Asia/Tokyo / UTC。
- **O-6 测试数量**：任务清单写「15 个 precheck 用例」，`test/rrule-precheck.test.mjs` 实为 **14** 个 `test()`（`grep -c '^test('` = 14，`node --test` 报 `# tests 14`）；另有 `test/api.test.mjs` 既有用例的扩展断言、`test/decision.test.mjs:258` 新增 1 个用例、`test/guard.test.mjs` 3 条断言。全部通过；仅数量表述有出入。新增用例覆盖 A1/A2/A4/A6/E1、F1/F2、B1、C1–C4、D1/D2、闰日 2/29、年界宽限、leadMs 0、Lord Howe suggest；缺 P2-1/P2-2 的用例。
- **O-7 报告 r4 `:485` 的触发条件句**：「当有效 `BYMONTH × BYMONTHDAY` … 在任意公历年份都无合法日期时附加提示」对 `2/-29` 不成立（实际会误触发），随 P2-1 一并修文档；`:484` 对「固定偏移时区…可精确判定耗尽」的表述在 `Africa/Cairo` 上需按 O-5 理解（报告已用「如 Asia/Shanghai」举例，可接受）。
- **O-8 `relay_handoff_check` 的 `rrule` 预检与门禁失败组合**：门禁失败 + rrule 失败时 `next` 仍是门禁首个 reason 的修复建议，不混入 rrule 细节（测试 `gateFailBadRrule.next === denied.next` 锁定）；`rrule_check`/`suggested_rrule` 仍回显，便于修复后直接复用。符合「门禁失败 next 不变」。

## 3. R2 各项对照（CLOSED / OPEN）

| R2 项 | 状态 | 验证摘要 |
| --- | --- | --- |
| P1-1 BY*/跨 DST COUNT 误判耗尽 | **CLOSED** | A1/A2/A4/A6/E1 → `ok:true, ["dtstart-in-past"]`；F1/F2 → `ok:true, ["dtstart-in-past"]`（无 `rrule-no-future-occurrence`/`dtstart-in-past-count1`）；`dtstart-in-past-count1` 仅非 BY* 且 `count===1`；BY* 恒 `'unknown'`；新增 `test/rrule-precheck.test.mjs:259,282` |
| P2-1 `startDefaults`/checkCost/BYSETPOS/不可满足 BY* | **CLOSED** | B1 两条 `ok:true`；C1–C4 `rrule-malformed`；D1/D2 `ok:true` + `by-impossible-date`；2/29 不误标；oracle 2965 组 0 分歧；新增 `:299`。新 `2/-29` 误报为 **R3 P2-1**（非原三项） |
| P2-2 `TZ=GMT` 下 `test/api.test.mjs` 正则 | **CLOSED** | 正则改为 `^(?:DTSTART;TZID=…|DTSTART:…Z)\nRRULE:…$`（`test/api.test.mjs:674`）；`TZ=GMT`、`America/New_York`、`Asia/Tokyo`、`Africa/Cairo`、`UTC` 均 538/538 |
| P2-3 过度声明 / CHANGELOG 版本链 / `rrule` 描述 | **CLOSED** | README/README.en/DETAIL/CHANGELOG/报告 r4 已收敛为「按 DSH 接受集校验 + BY* 由 DSH 裁决」；CHANGELOG `:15` 写 r4 链（r2 P2×8 → r3 P1×3+P2×8 → r4 P1×1+P2×4 与观察项）；`index.js:3285` 描述补齐 grammar/year/past/COUNT·UNTIL/DST gaps；报告 `:485` 一句边界见 R3 P2-1 |
| P2-4 `protocol.js:457` 措辞矛盾 / 两处顺序 | **CLOSED** | `:457`「DTSTART 优先原样复制 `suggested_rrule`；仅当无法调用预检工具时用 `date '+%Y%m%dT%H%M%S'`」；`:591`「优先复制 … `suggested_rrule`；仅当无法调用预检工具时用 `date …`」；两处 `suggested_rrule` 均在 `date` 前，无「一律…或…」；`test/decision.test.mjs:133-137` 锁定顺序 |
| O-1 年界宽限非对称 | **CLOSED** | `:527-529` 对称 `|diffMs| < 24h && 年差 1`；过去 70min 跨年 → 无 mismatch + `dtstart-in-past`；`COUNT=1` 过去仍报 `dtstart-in-past-count1`；`test/rrule-precheck.test.mjs:337` |
| O-2 UTC 回退未自检 / `leadMs` 过小 | **CLOSED** | `:613` 目标整秒至少取 `base` 下一秒；`:635-638` UTC 回退再过 `precheckRRule`；`leadMs:0`（默认 TZ → 下一秒 TZID；`EST` → UTC Z）自检均 `ok:true`；`test:351` |
| O-3 `'unknown'` 文案归因 | **CLOSED** | `:572` 改为「可能含 INTERVAL/UNTIL 部件或跨 DST 转换」；`DAILY;UNTIL=…`、跨 DST 的 `DAILY;COUNT=…` 命中该文案 |
| O-4 45 个 24–66 ms 表述 | **CLOSED** | 报告 r4 `:509` 写「45 个…24–66 ms（≤2 s 的 45 个子集；其余 1 个晚 27.4 s 也已正常接受并投递）」 |
| O-5 Lord Howe suggest 单测 | **CLOSED** | `test/rrule-precheck.test.mjs:358-363` 固定 now 断言第二轮 → UTC Z、第一轮自检过 |
| O-6 A1…D1 用例缺口 | **CLOSED** | 7 个误判例、B1、C1–C4、D1/D2、闰日、年界、leadMs 0 均已有固定 `nowMs` 用例；新 P2-1/P2-2 的用例缺口另计 |
| O-7 工具层细节 | **CLOSED** | `rrule` 缺省/空 → `{ok:true,skipped:true}`；门禁失败仍回显 `rrule_check`/`suggested_rrule`；`rrule` 非字符串由 schema 限制；`ok`/`gate_ok` 语义与文档一致 |

## 4. 逐项复核 R1–R7

### R1 R2-P1-1 闭合 — PASS

- **7 个误判例**（`now` 同 R2；`localTz=Asia/Shanghai`）：
  - A1 `DAILY;BYDAY=MO,TU,WE,TH,FR;COUNT=5` @2026-12-24T00:00Z → `true ["dtstart-in-past"]`
  - A2 `MONTHLY;BYMONTHDAY=30;COUNT=2` @2026-03-10T00:00Z → `true ["dtstart-in-past"]`
  - A4 `MONTHLY;BYDAY=5MO;COUNT=3` @2026-05-01T00:00Z → `true ["dtstart-in-past"]`
  - A6 `WEEKLY;BYDAY=MO;BYMONTH=12;COUNT=2` @2026-06-01T00:00Z → `true ["dtstart-in-past"]`
  - E1 `DAILY;BYDAY=MO;COUNT=1` @2026-12-25T00:12:23Z → `true ["dtstart-in-past"]`（无 `dtstart-in-past-count1`）
  - F1 NY `HOURLY;COUNT=3` @2026-11-01T06:30Z → `true ["dtstart-in-past"]`
  - F2 NY `DAILY;COUNT=2` @2026-03-08T13:00Z → `true ["dtstart-in-past"]`
- 代码路径：`:434` `byPartsCount > 0 → 'unknown'`；`:561` 仅在 `count===1 && byPartsCount===0 && diffMs<=0` 报 `dtstart-in-past-count1`；`:563` 仅在 `byPartsCount===0 && futureStatus==='no'` 报耗尽；`:438-440` 非 BY* 有限 COUNT 且 `instantMs<=now` 时，若 `[instantMs, now]` 采样出现偏移变化则 `'unknown'`。
- 事故四条回放（`now=2026-12-25T00:12:23Z`）：两条 2025 TZID → `ok:false ["dtstart-year-mismatch","dtstart-in-past-count1"]`；`DTSTART:20261225T002500Z` → `ok:true []`，`lead=757`；正确 TZID `20261225T081500` → `ok:true []`，`lead=157`；`suggestRRule` → `DTSTART;TZID=Asia/Shanghai:20261225T081423`（08:14:23）。与 lead 实测一致。
- 说明：含 BY* 且 `UNTIL ≤ now` 的规则现随「恒 unknown」不再报耗尽（O-2）；`DTSTART > UNTIL` 且 `UNTIL > now` 的漏报见 P2-2。

### R2 R2-P2-1 闭合 — PASS（含新 P2-1）

- **DSH 对照**：`prepareRRule`（`dsh-util-time:1087-1096`）先 `ruleValues` → `checkCombination`（`:1010-1021`，原始输入）→ `startDefaults`（`:1065-1078`）→ 再 `ruleValues` → `checkCost(..., rejectIneffectiveSetPositions)`（`:1051-1063`）；`schedule_create` 走 `RRule.parse(rrule, { rejectIneffectiveSetPositions: true })`（`domain.js:1019`）。
- **模块顺序**：`checkCombination` 在 `:292-301` 用原始 `lists`/`byDay`；`:306-318` 补默认（非 MINUTELY/HOURLY 补 `BYHOUR/BYMINUTE/BYSECOND`；无 BYDAY/BYMONTHDAY/BYYEARDAY/BYWEEKNO 时 WEEKLY 补 BYDAY、MONTHLY/YEARLY 补 BYMONTHDAY、YEARLY 补 BYMONTH）；`:320-341` 算 `periodDays`/`times`/`candidates`/BYSETPOS。与 DSH 条件、公式逐条一致。
- **oracle 独立比对**：按 DSH 源码另写一份 `recurrenceLines/parseStart/ruleParts/ruleValues/checkCombination/startDefaults/checkCost`（含 gap 判定），对 5 个 DTSTART（周一 2026-12-28、周四 2026-12-31、31 日 2026-01-31、闰日 2028-02-29、UTC 形式）× 593 条 RRULE 组合（6 种 FREQ × 24 类 BY 组合 × COUNT/UNTIL/无限）共 **2965 组**比较「是否 `rrule-malformed`」：**0 处分歧**。该比对覆盖「补默认后放过 DSH 会拒的规则」与「误拒 DSH 接受规则」两个方向。
- **行为**：B1（全 `BYHOUR`/`BYMINUTE` 的 MONTHLY、再加 `BYSECOND=0;COUNT=2`）→ `ok:true, []`；C1–C4 → `ok:false, ["rrule-malformed"]`；D1 `2/30`、D2 `4/31` → `ok:true, ["by-impossible-date"]`；`2/29` → 无提示（闰年可行，正确）；`MONTHLY;BYMONTH=2` + DTSTART 30 日 → `by-impossible-date`（正确，默认 BYMONTHDAY=30）。
- 新发现 `2/-29` 误报见 P2-1；`2/-29` 的 DSH 依据：`rrule/dist/esm/masks.js:15-20` 与 `iterinfo/yearinfo.js:107-126`。

### R3 R2-P2-2/3/4 闭合 — PASS

- **TZ 测试**：`TZ=GMT`、`America/New_York`、`Asia/Tokyo`、`Africa/Cairo`、`UTC` 下 `npm test` 均 `# tests 538 / # pass 538 / # fail 0`；默认 538/538。
- **过度声明**：`grep '严格对齐|可证上界|不强行|工作树已全部'` 在 README/README.en/CHANGELOG/DETAIL/政策/报告 r4/源码中无残留（报告 r4 `:9` 仅是「收敛『严格对齐』过度声明」的历史说明）；统一口径为「DTSTART 与 RRULE 语法按 DSH 接受集校验；含 BY* 部件的出现次数/耗尽由 DSH 裁决，预检不判定」。
- **CHANGELOG**：`:15` 写「修订至 r4（r2 历史 P2×8 → r3 第一轮代码复核 P1×3+P2×8 → r4 第二轮代码复核 P1×1+P2×4 与观察项收口）」，与报告 r4 `:6-9` 一致。
- **协议两处**：`:457` 与 `:591` 都是「优先（原样）复制 `suggested_rrule`；仅当无法调用预检工具时用 `date '+%Y%m%dT%H%M%S'`（含秒）并核对年份」；无「一律…或…」；`suggested_rrule` 均先于 `date`；`test/decision.test.mjs:129-137` 断言两处顺序与 `not_future`/年份/不归因 TZID。`claims` 不变量（`test/reviewers.test.mjs:95` 禁「可用」）：两处文本均无「可用」，全量测试通过。
- 残留：报告 r4 `:485` 的触发条件句对 `2/-29` 不成立（随 P2-1）；`:484`「固定偏移时区（如 Asia/Shanghai）」举例本身无误（见 O-5/O-7）。

### R4 观察项 — PASS

- **对称跨年宽限**：`:529` `year_mismatch = parsed.wall.year !== nowYear && !(年差 1 && |diffMs| < 24h)`。实测 `now=2027-01-01T00:10Z`、`DTSTART:20261231T230000Z` + 无限 DAILY → `year_mismatch:false, ["dtstart-in-past"], ok:true`；`DTSTART:20261231T235500Z` + `COUNT=1` → `year_mismatch:false` 但 `["dtstart-in-past-count1"], ok:false`；2025 年（差 1 年且 >24h）仍 `dtstart-year-mismatch`；`test/rrule-precheck.test.mjs:337` 固定断言。
- **`suggestRRule({leadMs:0})`**：`:613` 整秒下限；实测 `nowMs=NOW+678`、`leadMs:0`、默认 TZ → `DTSTART;TZID=Asia/Shanghai:20261225T081224`（下一秒）且 `precheck ok:true`；`tz:'EST'` → `DTSTART:20261225T001224Z` 且 `precheck ok:true`；UTC 回退路径 `:635-638` 自检不通过会抛错，不再静默返回。`test:351-356` 覆盖。
- **无 BY* `'unknown'` 文案**：`:572`「DTSTART 已早于当前时刻；该规则未能廉价确认剩余 occurrence（可能含 INTERVAL/UNTIL 部件或跨 DST 转换）」，对 `DAILY;UNTIL=<future>`（:471-472）与跨 DST 的 `DAILY;COUNT=…`（:438-440）均准确；`futureStatus==='yes'` 的 `:570` 仍写「已确认…仍有未来 occurrence」（无限/非 BY* 规则成立）。
- 补充：`suggestRRule` 的 host 默认时区行为实测——`TZ=GMT` → UTC `Z`；`TZ=UTC` → `TZID=UTC`；`TZ=Asia/Tokyo`/`America/New_York`（非回拨窗口）→ 对应 TZID；NY 回拨第二轮 → UTC `Z`。均过自检。

### R5 新回归风险 — PASS（P2-1；P2-2）

- **`startDefaults` 是否放过 DSH 会拒的规则**：不成立（oracle 2965 组 0 分歧，见 R2）。重点核对：WEEKLY 无日期部件补 `BYDAY=DTSTART 星期`、MONTHLY/YEARLY 补 `BYMONTHDAY`、YEARLY 无 `BYMONTH` 补 `BYMONTH`，随后与 `BYSETPOS`/`BYWEEKNO` 的组合：
  - `WEEKLY;BYSETPOS=1;BYHOUR=0`、`WEEKLY;BYSETPOS=3;BYHOUR=9,17`、`MONTHLY;BYSETPOS=3;BYHOUR=9,17`、`YEARLY;BYSETPOS=3;BYHOUR=9,17` → 均 `rrule-malformed`（DSH 因单候选无效/位置越界拒绝）；
  - `WEEKLY;BYSETPOS=2;BYHOUR=9,17`、`YEARLY;BYDAY=5MO;BYSETPOS=1`、`YEARLY;BYMONTH=1;BYDAY=MO;BYSETPOS=1`、`YEARLY;BYWEEKNO=1;BYDAY=MO;BYSETPOS=1` 等与 oracle 一致（前两者拒、后两者过）；
  - 全 `BYHOUR`/`BYMINUTE` 的 MONTHLY 规则因默认 `BYMONTHDAY` 令 `periodDays=1`、`candidates=1440 ≤ 10080` → 过（B1）；`YEARLY` 的 `months` 分支只在 `BYMONTH` 存在时用 `31*months`，与 DSH `:1042-1044` 一致。
- **`by-impossible-date` 是否只对真正不可能组合触发**：`2/30`、`4/31`、`2/31`、`4/31`、`6/31` 等正确触发；`2/29`、`2/-28`、`4/-30`、`1/-31` 正确不触发；**`2/-29`（及只含 `-29` 与不可能正/负日的 2 月列表）误报** → P2-1。744 组单月扫描仅此一处。
- **跨 DST 退 unknown 的采样判定**：固定偏移时区 `Asia/Shanghai`、`Asia/Tokyo`、`UTC` 上 `DAILY;COUNT=2` 耗尽规则均精确报 `rrule-no-future-occurrence`，未误触发；`America/New_York` 2026-12-20 起的两日 COUNT=2 未跨转换也精确耗尽；跨 2026-03/11 转换（如 2026-03-01 起 COUNT=2、或 2026-01 起跨全年的 Cairo 规则）按设计退 `'unknown'`（O-1）。`Africa/Cairo` 2026 有真实 DST（+2/+3），不是固定偏移时区（O-5）。
- 观察：`America/New_York` 2026-03-01 起 `COUNT=2` 虽计数窗口已结束，但 `[DTSTART, now]` 含 3 月/11 月转换 → `'unknown'`（O-1，方向安全、已披露）。

### R6 工具层/测试/文档 — PASS（含观察）

- **工具层**：`index.js:3307-3309` 同一 `nowMs` 传给 `precheckRRule` 与 `suggestRRule`；`:3346` `ok = gate_ok && rrule_check.ok`，并保留 `gate_ok`、`rrule_check`、`suggested_rrule`；未传 `rrule` → `{ok:true,skipped:true}`；门禁失败分支只用 `result.reasons`，`next` 与改前完全一致（`test/api.test.mjs:703` 断言 `gateFailBadRrule.next === denied.next`）；门禁通过但 rrule 失败时 `next` 逐条拼 `rrule_check.reasons[].message` 并引导 `suggested_rrule`。
- **`atFixedNow`**：`test/api.test.mjs:656-665` `Date.now` 在 try/finally 中替换/恢复；`node --test` 每文件独立进程、文件内顶层用例顺序执行；`denied`/`hint` 不依赖 now；`badYearRrule`/`futureRrule` 用固定值，年界/DST 窗口不再抖动。`TZ=GMT` 等 5 组均绿。
- **测试**：`test/rrule-precheck.test.mjs` 14 个用例（非 15，见 O-6），断言固定 `nowMs`、期望具体；`test/api.test.mjs` 新增 `gate_ok`/`rrule_check`/`suggested_rrule`/`ok` 组合与门禁失败 `next` 不变断言；`test/decision.test.mjs:258` 新增 relay_due 第 4 步文案断言；`test/guard.test.mjs` 增 3 条。用例质量合格；缺 P2-1/P2-2 的回归用例。
- **文档**：`README.md:453`、`README.en.md:548-556`、`docs/DETAIL.md:27,89`、政策 `:34,44`、CHANGELOG `:11-15`、报告 r4 `:479-492` 对 `rrule`、`gate_ok`、`ok` 公式、`skipped`、`suggested_rrule`、`%S`、`ok:false` 与 `grant` 并存的表述一致，未再发现过度声明（除 P2-1 涉及的 `:485` 边界句）。
- **`claims` 兼容**：relay_due/decision 两处新措辞均不含「可用」；`test/reviewers.test.mjs:473` 的 relay_due claims 断言通过。

### R7 回归 — PASS

- **改动面**：`git diff --name-only` = `CHANGELOG.md`、`README.en.md`、`README.md`、`docs/DETAIL.md`、`docs/SESSION_RELAY_POLICY_2b9998bd.md`、`index.js`、`src/protocol.js`、`test/api.test.mjs`、`test/decision.test.mjs`、`test/guard.test.mjs`；未跟踪 `src/rrule-precheck.js`、`test/rrule-precheck.test.mjs`（另有历史未跟踪 relay 文档若干，与本次改动无关）。
- `src/handoff-gate.js`、`src/guard.js`、`src/lead.js`、`src/reviewers.js` 等均未改；`index.js` 仅 import/description/`rrule` 参数/execute 主体/return；`src/protocol.js` 仅 `:457`/`:591` 两行字符串；`relay_due` 触发条件、标记、inbox 注入、`decision_rule` 注入时机未动。
- **零新依赖**：`package.json`、lock 未改；`src/rrule-precheck.js` 无 import；测试仅 `node:test`/`node:assert`；`scripts/check.mjs` 的 `syntaxTargets` 自动纳入 `src/*.js`；`package.json` 的 `files` 含 `src`。
- **版本**：`0.7.8`；`[Unreleased]` 合规；`npm test` 538/538；`npm run check` 全绿。
- **卫生**：报告 r4 无用户目录 / 应用安装目录 / 卷路径等宿主机路径，也无完整 `session-<uuid>`；本回执同样遵守（无宿主机路径、无完整会话 UUID、无凭据）；写入后 `npm run check` 的 hygiene 为 163 text files / 0 findings。

## 5. 复核方法与限制

- 只读：`git status --short`、`git diff`、`git diff --stat`、`git diff --name-only`；read 工具读取工作树文件与 `app.asar` 内 DSH/rrule 源码；仅用 `node --input-type=module -e`、`node --test`、`npm test`、`npm run check` 做只读验证（未改任何被审文件，唯一写入为本回执）。
- DSH 行为结论来自源码：`dsh-util-time` 的 `canonicalizeTimeZone`/`resolveLocalInstant`/`recurrenceLines`/`parseStart`/`ruleParts`/`ruleValues`/`checkCombination`/`startDefaults`/`checkCost`/`prepareRRule`/`countWindow`/`scanWindow`、`dsh-schedule` 的 `createRRuleScheduleRecord`/`firstRecord`，以及 `rrule` 2.8.1 的 `iter/index.js`、`iterinfo/{index,yearinfo}.js`、`masks.js`。未执行 DSH 代码、未做线上 `schedule_create` 写入实测（受只读约束）；P2-2 的 DSH 预期由 `scanWindow`/`countWindow` 分支推得，未实际调用 `RRule.next`。
- oracle 为按 DSH 源码另写的独立实现（只覆盖 DTSTART/RRULE 解析、组合、`startDefaults`、`checkCost`、gap），只比较「是否 malformed」；未覆盖 DSH 的 occurrence 枚举与 year-9999 上限（O-4 由源码推得）。
- 未重做 R1/R2 已关闭项之外的历史 P2 全量复核；对 R2 各项按本轮实际行为逐项标注 CLOSED/OPEN（§3）；事故 §4.4 的 46/45/1 原始数据沿用报告快照数字，本轮只核文档一致性。
- 本回执自身遵守仓库卫生规则（无宿主机路径、无完整 session UUID、无凭据形态）；写入后 `npm run check` 的 hygiene 为 163 text files / 0 findings。

```yaml
reviewer: deepseek-v4.1-flash:1214
provider: ollama
scope: docs/relay/INCIDENT_20261225_schedule_gap_c5d98baf.md (r4) + uncommitted A′+B fix (round 3)
report_sha256: 81656b7c70543e831136c3f67bed462702f2e4cf2815f71dd5d68ef57cf7a537
verdict: READY
p0: 0
p1: 0
p2: 2
```
