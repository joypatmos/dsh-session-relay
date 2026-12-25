# 复核回执：接力排程防复发（A′+B）与事故报告 r2（session-c5d98baf…，2026-12-25）

> 复核方：ollama / `deepseek-v4.1-flash:1214`（只读子代理）。
> 被审对象：工作树未提交改动（`git diff` + 未跟踪 `src/rrule-precheck.js`、`test/rrule-precheck.test.mjs`）与事故报告 r2 `docs/relay/INCIDENT_20261225_schedule_gap_c5d98baf.md`。
> 报告 r2 实测 sha256：`4de11a5cbcd6cfc09d9f3717981368347b43d7c469d92976e91321946dd7976c`，与任务给定一致。
> 复核时点：2026-12-25 08:52–09:05 +08。
> 只读约束：未调用 `schedule_create` / `schedule_edit`，未改任何仓库文件；唯一写入为本回执。DSH 侧源码仅用 read 工具读取 `app.asar` 内 `dsh/node_modules/` 下的文件。
> 实测基线：`npm test` **531/531**；`npm run check` 全绿（23 test files / package 0 problems；写入本回执后 hygiene 161 text files 0 findings）。
> 复核范围限定：本回执只评“事故报告 r2 + 本次 A′+B 改动”；r1→r2 的历史 P2×8 仅抽查确认已修订，不重做 r1 全量复核。

## 1. 结论摘要

**verdict：CHANGES_REQUESTED；P0=0、P1=3、P2=8。**

主路径成立：事故四条 rrule 的判定与 DSH 实际行为一致（三条拒、一条过）；`suggested_rrule` 在 Asia/Shanghai 下生成合法两行 rrule；`ok = gate_ok && rrule_check.ok`、门禁失败分支 `next` 不变、`okRender`/schema 兼容；协议两处保留了「不得要求用户手动新建/开启会话」；文档/CHANGELOG 版本号/卫生/回归均无阻断问题。

但新增模块在 **DSH 语义对齐** 上有 3 个真实 bug，均为可复现、修法很小的边界问题：① UTC 形式用本地时区年份比较（年界误报，且 `suggested_rrule` 在跨年 2 分钟会通不过自己的 precheck）；② DST 秋季重复时段 `suggestRRule` 生成会被 DSH 解析成“较早（已过去）瞬间”的时刻；③ DTSTART 秒位与 TZID 接受集宽于 DSH（`[SS]` 可选、`TZID=EST/GMT` 放行、`date` 兜底未要求 `%S`），`precheck ok:true` 不能保证 DSH 接受。三项都影响“排程前预检”这一新增承诺，建议修完再提交。

| 复核项 | 结论 | 摘要 |
| --- | --- | --- |
| C1 时区换算 | **FAIL（P1×1）** | `wallToInstantMs` 两趟偏移/候选校验、`wallUtcMs` 两位数年份规避、`partsInTz` 的 h23 均实测正确；但 `suggestRRule` 在秋季重复时段取“较早瞬间”后已过去，生成结果自相矛盾 |
| C2 与 DSH 语义一致 | **FAIL（P1×2，P2×3）** | 事故四条判定一致；但 UTC 年界误报、`[SS]`/TZID 缩写放行、DST gap 放行、有限 COUNT/UNTIL 耗尽仍 `ok:true`、RRULE 行校验过宽 |
| C3 工具层 | **PASS（P2×1）** | `ok = gate_ok && rrule_check.ok` 与 R6 建议冲突但可接受；门禁失败 `next` 不受 rrule 影响；`okRender`/schema/description 兼容；仅 `status:'grant'`+`proof` 与 `ok:false` 并存的文档口径需说明 |
| C4 测试质量 | **FAIL（P2×2）** | 新单测覆盖主路径但不含 Lord Howe/负偏移跨日/年界/gap/RRULE 严格性；API 测试依赖真实时钟，在年界窗口会偶发失败；部分断言与文案强耦合 |
| C5 文案 | **PASS（P2×2）** | 两处单行文案保留全部原约束、语义基本准确；但 `+1min` 与 `now+2min` 仍并存，且「历史全部准时投递」/CHANGELOG「45 个」与报告 46 项（含 1 个晚 27.4 s）不一致 |
| C6 卫生 | **PASS** | 报告 r2 无宿主机路径、无完整 session UUID；新模块/测试/文档干净；`hygiene 0 findings`；报告 sha 与给定一致 |
| C7 回归 | **PASS** | `src/handoff-gate.js`、`guard.js`、`relay_due` 触发逻辑未改；零新依赖；`package.json` 未改；531/531 与 check 全绿 |

## 2. 问题清单与最小修法

### P1（建议修完再提交）

#### P1-1（C2）年界：UTC 形式用本地时区年份比较，合法未来规则被误报 `dtstart-year-mismatch`

- **位置**：`src/rrule-precheck.js:254-262`（`convertTz`/`refTz`/`nowYear`/`year_mismatch`）。
- **现象**：UTC 形式（`DTSTART:...Z`）的 `refTz` 取的是 `resolvedLocalTz`。在本地已是 2027-01-01、UTC 仍是 2026-12-31 的时段，`nowYear` 取到 2027，而一条合法、9 分钟后触发的 `DTSTART:20261231T235900Z` 被判 `year_mismatch`（2026 vs 2027），`ok:false`。DSH 对这条规则会接受（UTC 未来瞬间、COUNT=1）。
- **连带**：
  - `suggestRRule` 在本地 2026-12-31 23:59 生成 `DTSTART;TZID=Asia/Shanghai:20270101T000100`（2027），用同一 `now` 跑 `precheckRRule` 却报 `dtstart-year-mismatch`（2027 vs 2026），`ok:false`；`test/api.test.mjs:662` 的「suggested_rrule passes its own precheck」因此在每年最后约 2 分钟会失败（若工具执行与测试取 now 恰好跨过整点则可能幸免），`next`/`relay_due` 的「年份已核对」也会与 precheck 自相矛盾。
  - `test/api.test.mjs:672-675` 的 `futureRrule`（`now+10min` 的 UTC 形式）在本地 1 月 1 日 00:00–约 07:50（+08；UTC 仍在旧年）会因同一原因失败（见 P2-6）。
- **复现**：
  ```sh
  cd "$(git rev-parse --show-toplevel)" && node --input-type=module -e 'import {precheckRRule} from "./src/rrule-precheck.js"; const now=Date.UTC(2026,11,31,23,50); console.log(JSON.stringify(precheckRRule("DTSTART:20261231T235900Z\nRRULE:FREQ=DAILY;COUNT=1",{nowMs:now,localTz:"Asia/Shanghai"})))'
  # 实测：ok=false, codes=["dtstart-year-mismatch"], message="rrule 年份 2026 与当前年份 2027 不一致…", lead_seconds=540
  ```
  ```sh
  cd "$(git rev-parse --show-toplevel)" && node --input-type=module -e 'import {suggestRRule,precheckRRule} from "./src/rrule-precheck.js"; const now=Date.UTC(2026,11,31,15,59); const s=suggestRRule({nowMs:now,tz:"Asia/Shanghai"}); console.log(JSON.stringify(s), JSON.stringify(precheckRRule(s,{nowMs:now,localTz:"Asia/Shanghai"})))'
  # 实测：suggested 为 20270101T000100；precheck ok=false，年份 2027 vs 2026
  ```
- **最小修法**：
  1. 年份比较改用 **DTSTART 自身时区**：`form === 'utc'` 用 `'UTC'` 取 `nowYear`；TZID 形式仍用 `tzid`。`parsed_dtstart_local` 的展示时区单独保留（本地 tz），两者不要共用一个 `refTz`。
  2. 对“跨年合法滚动”加宽限：当 `diffMs > 0 && Math.abs(parsed.wall.year - nowYear) === 1 && diffMs < 24h` 时不判 `year_mismatch`。这样 `suggested_rrule` 跨年、`now+10min` 跨年、UTC/本地年界都不会误报；事故的“2025 年报成 2026”是 `diffMs <= 0`，仍会被 `dtstart-in-past-count1` 与 `year_mismatch` 命中；远未来错年（如 2036）仍会命中。
  3. 补两条年界测试：UTC 形式在本地新年的合法未来规则；`suggestRRule` 在 23:59 的自洽性。

#### P1-2（C1）`suggestRRule` 在 DST 秋季重复时段生成“解析为较早瞬间”的时刻，自身已被过去

- **位置**：`src/rrule-precheck.js:305-317`（`suggestRRule` 只做 `partsInTz` 反写，不校验该 wall time 是否解析回目标瞬间）。
- **现象**：America/New_York 2026-11-01 回拨，01:00–02:00 重复。`now = 2026-11-01T06:20:00Z`（01:20 EST，第二轮）时，`now+2min = 06:22Z`（01:22 EST）；`suggestRRule` 输出 `DTSTART;TZID=America/New_York:20261101T012200`；但 DSH（`resolveLocalInstant` 取 earlier）和本模块的 `wallToInstantMs` 都把它解析为 05:22Z（01:22 EDT，第一轮），即 **58 分钟前**。`schedule_create` 会拒 `not_future`；`precheckRRule(suggested)` 也返回 `ok:false, codes:['dtstart-in-past-count1'], lead_seconds=-3480`。而在同一墙钟小时的第一轮（`now=05:20Z`）输出同样文本却 `ok:true`，两轮自相矛盾。
- **影响面**：宿主时区为 Asia/Shanghai 时不会触发（无 DST）；但插件是通用发布的，且 C1 明确要求检查 DST 边界。对 DST 时区的用户，每年回拨 1 小时窗口内 `next` 让模型“原样复制 suggested_rrule”，复制后被 DSH 拒 `not_future`，正是本次事故的同类症状。
- **复现**：
  ```sh
  cd "$(git rev-parse --show-toplevel)" && node --input-type=module -e 'import {suggestRRule,precheckRRule} from "./src/rrule-precheck.js"; const now=Date.UTC(2026,10,1,6,20); const s=suggestRRule({nowMs:now,tz:"America/New_York"}); console.log(JSON.stringify(s), JSON.stringify(precheckRRule(s,{nowMs:now,localTz:"America/New_York"})))'
  # 实测：suggested="DTSTART;TZID=America/New_York:20261101T012200\nRRULE:FREQ=DAILY;COUNT=1"
  # precheck ok=false, codes=["dtstart-in-past-count1"], lead_seconds=-3480, utc=2026-11-01T05:22:00.000Z
  ```
- **最小修法**：在 `suggestRRule` 拼好 `parts` 后做一次自校验：`wallToInstantMs(parts, tzid, base) === target.getTime()`；不等时（重复时段第二轮，或历史亚分钟偏移）回退到 UTC `Z` 形式 `DTSTART:${target.toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z')}`（DSH 对 Z 形式无歧义）。补一条 `now=06:20Z` 的回归测试。

#### P1-3（C2/C5）DTSTART 语法与 TZID 接受集宽于 DSH（`[SS]` 可选、`TZID=EST/GMT`、`date` 兜底未要求秒）

- **位置**：`src/rrule-precheck.js:13-14`（秒位 `(\d{2})?` 可选）、`:20-46`（`isValidTimeZone` 仅用 Intl）、`:305-317`（`suggestRRule` 用同一 `isValidTimeZone`）；模型可见文案 `src/protocol.js:457`、`:591`，`index.js:3314`，`docs/SESSION_RELAY_POLICY_2b9998bd.md:34`，`README.md:453`，`test/rrule-precheck.test.mjs:29-31, 140-148`；报告 r2 `:482` 与模块注释 `:5-8`。
- **DSH 事实**（只读源码）：
  - `dsh-util-time/lib/index.js:867-868`：`DTSTART_UTC = /^DTSTART:\d{8}T\d{6}Z$/`、`DTSTART_ZONED = /^DTSTART;TZID=[^:;]+:\d{8}T\d{6}$/` **强制 6 位秒**；`schedule_create` 工具把 `args.rrule` 原样交给 `ctx.schedule.create`（`dsh-tool-schedule/lib/index.js:535-560`），`createRRuleScheduleRecord` 直接 `RRule.parse`（`dsh-schedule/lib/types/domain.js:1019-1020`、`1827`），工具层不补秒。
  - `dsh-util-time/lib/index.js:194-214`：`canonicalizeTimeZone` 只接受 `UTC` 或 `Area/Location` 形态（`IANA_TIME_ZONE` 需含 `/`）；`EST`、`GMT`、`EST5EDT` 等 Intl 可识别的单段缩写被 `validatedZone`（`:773-776`）拒为 `invalid_time_zone`。
- **现象**：
  - `DTSTART;TZID=Asia/Shanghai:20261225T0815`（事故中 `date -v+3M '+%Y%m%dT%H%M'` 的真实输出形态）与 `DTSTART:20261225T0025Z` 都被 `precheckRRule` 判 `ok:true`；DSH 会拒 `invalid_rule`。
  - `DTSTART;TZID=EST:20261225T081500`、`TZID=GMT` 被判 `ok:true`；DSH 拒 `invalid_time_zone`。`suggestRRule({tz:'EST'})` 会直接生成 `TZID=EST`；若宿主 `resolvedOptions().timeZone` 为 `EST`/`GMT`/`EST5EDT` 之类，`isValidTimeZone` 认为合法而不回退 UTC Z，生成的 `suggested_rrule` 本身不可被 DSH 接受。
  - 模型文案只说「用 `date` 程序生成并核对年份」，没有 `%S`；若按事故里的旧命令 `%Y%m%dT%H%M` 生成 12 位时间，precheck 放行、DSH 拒 `invalid_rule`，而 `relay_due` 的“被拒 `not_future` 只代表…”并不能解释这个错误码。报告 r2 的命令行兜底用的是 `+%Y%m%dT%H%M%S`（正确），但协议/README/政策/`next` 未同步该格式。
- **复现**：
  ```sh
  cd "$(git rev-parse --show-toplevel)" && node --input-type=module -e 'import {precheckRRule,suggestRRule} from "./src/rrule-precheck.js"; const now=Date.UTC(2026,11,25,0,12,23); for (const r of ["DTSTART;TZID=Asia/Shanghai:20261225T0815\nRRULE:FREQ=DAILY;COUNT=1","DTSTART;TZID=EST:20261225T081500\nRRULE:FREQ=DAILY;COUNT=1"]) console.log(JSON.stringify(precheckRRule(r,{nowMs:now,localTz:"Asia/Shanghai"}).ok)); console.log(JSON.stringify(suggestRRule({nowMs:now,tz:"EST"})))'
  # 实测：true, true；suggested="DTSTART;TZID=EST:20261224T191423\nRRULE:FREQ=DAILY;COUNT=1"
  # DSH 侧：12 位时间 -> invalid_rule；TZID=EST -> invalid_time_zone
  ```
- **最小修法**：
  1. 两条 DTSTART 正则的秒位改为**必填** `T\d{6}`，与 DSH 一致；同步删改单测里的 `utcShort`/`short` 断言，并更新模块注释、报告 r2 `:482` 的 `[SS]` 表述。
  2. `isValidTimeZone` 先要求 `tzid === 'UTC'` 或匹配 DSH 的 `^[A-Za-z][A-Za-z0-9_+.-]*(?:\/[A-Za-z0-9_+.-]+)+$`，再用 Intl 校验；`suggestRRule` 因此对缩写时区自动回退 UTC Z。
  3. 模型可见文案统一写明 `date '+%Y%m%dT%H%M%S'`（或直接强调“原样复制 suggested_rrule”）；`next` 若可能回退 Z，也应说明“本地 TZID 或 UTC Z”。
  4. 若产品上坚持对 5 位秒宽容，则至少应输出**阻断性** `rrule-malformed`（如 `dtstart-seconds-missing`），不能 `ok:true`。

### P2（可随后修，不阻断主路径）

#### P2-1（C2）DST 春季跳时的 DTSTART：precheck `ok:true`，DSH 拒 `invalid_rule`

- **位置**：`src/rrule-precheck.js:176-198`（gap 映射到“跳后瞬间”）、`:256`（直接采用该瞬间）。
- **事实**：DSH `prepareRRule` 在 `domain.js:1090` 用 `instantOf` 校验 DTSTART 是否为真实本地时刻；`dsh-util-time:226-230` 对 gap 返回 `undefined` → `RecurrenceInputError('syntax', 'DTSTART must be a real local date and time in its time zone.')` → `invalid_rule`。`schedule_create` 工具描述也写「DTSTART must name an existing local time」。
- **现象**：`DTSTART;TZID=America/New_York:20260308T023000`（2026 春季跳时 02:00→03:00 的不存在时刻）→ `precheckRRule ok:true`（映射到 07:30Z / 本地 03:30）；DSH 会拒 `invalid_rule`。`wallToInstantMs` 的“取跳后瞬间”作为通用换算合理，但用于 **DTSTART 准入判断**与 DSH 不一致。
- **复现**：
  ```sh
  cd "$(git rev-parse --show-toplevel)" && node --input-type=module -e 'import {precheckRRule} from "./src/rrule-precheck.js"; console.log(JSON.stringify(precheckRRule("DTSTART;TZID=America/New_York:20260308T023000\nRRULE:FREQ=DAILY;COUNT=1",{nowMs:Date.UTC(2026,2,1),localTz:"America/New_York"})))'
  # 实测：ok=true, codes=[], utc=2026-03-08T07:30:00.000Z, local=2026-03-08T03:30:00-04:00
  ```
- **最小修法**：保留 `wallToInstantMs` 的跳后语义，但在 `precheckRRule` 内对 TZID 形式额外校验 wall time 存在性：`wallUtcMs(partsInTz(instantMs, tzid)) !== wallUtcMs(parsed.wall)` 时新增阻断码（如 `dtstart-nonexistent-local-time`，或并入 `rrule-malformed`）并 `ok:false`；秋季 fold 的较早瞬间仍满足相等，不会误伤。补 NY/Lord_Howe gap 测试。

#### P2-2（C2）有限 `COUNT`/`UNTIL` 已耗尽时仍 `ok:true`，且提示语称“将从下一个未来出现开始投递”

- **位置**：`src/rrule-precheck.js:274-283`（`count === 1` 以外只给 `dtstart-in-past`，`ok = !year_mismatch && !(count===1 && past)`；message 写“非 COUNT=1 规则将从下一个未来出现开始投递”）。
- **事实**：DSH 对 `COUNT>1` 从 DTSTART 起数 occurrence；若全部已过去，`countWindow` 的 `next` 为 `undefined` → `firstRecord` 仍抛 `not_future`（`dsh-schedule/lib/types/domain.js:987-995`；`dsh-util-time/lib/index.js:1244-1267`）。`UNTIL` 已过同理（`:1203-1223`）。
- **现象**：`DTSTART;TZID=Asia/Shanghai:20261223T080000` + `RRULE:FREQ=DAILY;COUNT=2`（两条 occurrence 12-23、12-24 均已过）→ `ok:true, codes:['dtstart-in-past']`；DSH 拒 `not_future`。`UNTIL=20260101T001500Z` + 过去 DTSTART 同样 `ok:true`。此时“从下一个未来出现开始投递”不成立。报告 r2 `:479` 的「非 COUNT=1 的过去 DTSTART 只给 `dtstart-in-past` 提示（`ok` 仍 true）」对“仍有未来 occurrence”成立，对耗尽情形不成立。
- **复现**：
  ```sh
  cd "$(git rev-parse --show-toplevel)" && node --input-type=module -e 'import {precheckRRule} from "./src/rrule-precheck.js"; const now=Date.UTC(2026,11,25,0,12,23); for (const r of ["DTSTART;TZID=Asia/Shanghai:20261223T080000\nRRULE:FREQ=DAILY;COUNT=2","DTSTART;TZID=Asia/Shanghai:20260101T081500\nRRULE:FREQ=DAILY;UNTIL=20260101T001500Z"]) console.log(JSON.stringify(precheckRRule(r,{nowMs:now,localTz:"Asia/Shanghai"}).ok))'
  # 实测：true, true；DSH 会拒 not_future
  ```
- **最小修法**：短期至少改 message：有限 `COUNT`/`UNTIL` 且 DTSTART 在过去时提示“无法确认仍有未来 occurrence，`schedule_create` 仍可能拒 `not_future`；建议用 suggested_rrule”。更稳妥：只对无 `COUNT`/`UNTIL` 或能证明仍有未来 occurrence 的简单规则给 `ok:true`；对 `UNTIL` 要么解析比较，要么按不支持处理（与 P2-3 一并收口）。报告 r2 `:479` 同步加一句限定。

#### P2-3（C2）`RRULE:` 行校验过宽：多种 DSH 会拒的写法被判 `ok:true`，与模块自称“只收 FREQ/COUNT、其余报 malformed”矛盾

- **位置**：`src/rrule-precheck.js:144-167`（`parseRRuleLine`）；模块注释 `:5-8`。
- **DSH 事实**：`dsh-util-time:897-902` 要求恰好两行、首行 `DTSTART`、次行以大写 `RRULE:` 开头；`:915-927` 要求键为大写且属于支持集、不得重复；`:933-937` 拒 `FREQ=SECONDLY`（`frequency_too_high`）；`:988-991` 拒 `COUNT>1000`（`invalid_rule`）。
- **现象**（同 now=2026-12-25T00:12:23Z、local Asia/Shanghai）：下列均 `precheck ok:true`，DSH 分别拒 `invalid_rule`/`frequency_too_high`：
  - `DTSTART:20261225T002500Z` + 小写 `rrule:FREQ=DAILY;COUNT=1`；
  - 两行顺序颠倒（`RRULE` 在前、`DTSTART` 在后）；
  - 多一行（`X-FOO:bar`）；
  - 重复键 `FREQ=DAILY;FREQ=WEEKLY`；
  - `FREQ=SECONDLY`；`COUNT=1001`。
  - 此外 `UNTIL`/`INTERVAL`/`BY*` 等部件被静默忽略（`parseRRuleLine` 只认 FREQ/COUNT，其余仅要求非空）；`DTSTART` 在未来但 `UNTIL` 已过时 precheck `ok:true`，DSH 可能 `not_future`。这与注释「Anything else is reported as unknown / rrule-malformed rather than guessed」不符。
- **复现**：
  ```sh
  cd "$(git rev-parse --show-toplevel)" && node --input-type=module -e 'import {precheckRRule} from "./src/rrule-precheck.js"; const now=Date.UTC(2026,11,25,0,12,23); for (const r of ["DTSTART:20261225T002500Z\nrrule:FREQ=DAILY;COUNT=1","DTSTART:20261225T002500Z\nRRULE:FREQ=SECONDLY;COUNT=1","DTSTART:20261225T002500Z\nRRULE:FREQ=DAILY;COUNT=1001","RRULE:FREQ=DAILY;COUNT=1\nDTSTART:20261225T002500Z"]) console.log(JSON.stringify(precheckRRule(r,{nowMs:now,localTz:"Asia/Shanghai"}).ok))'
  # 实测：true, true, true, true；DSH 全部拒绝
  ```
- **最小修法**：`parseRRuleLine` 与 `parseDTstart` 合并为严格的“恰好两行”解析（首行 `DTSTART`、次行大写 `RRULE:`）；键名大写、唯一；拒 `SECONDLY`、`COUNT>1000`；对未实现的部件要么按窄解析报 `rrule-malformed`（推荐，与注释和报告 r2 一致），要么在文档/返回里明确“只解释 FREQ/COUNT，其余部件不参与未来出现判断”。补对应单测。

#### P2-4（C5）`+1min` 与 `now+2min` 仍并存

- **位置**：`src/protocol.js:457`（“再用 `schedule_create(target=new_once, +1min)` 自动开启下一会话——DTSTART 一律原样复制…`suggested_rrule`”）、`index.js:3275`（description：“before `schedule_create(target=new_once, +1min)`…returns a ready-to-copy `suggested_rrule`”）；对照 `suggested_rrule` 默认 `now+2min`、政策 `:34`/README `:453` 的“`+1min` 的安全实现”。
- **影响**：不是硬错误（+1min 本身仍是合法未来），但模型在同一句里看到两个提前量，可能自行用 `+1min` 或在“原样复制”与“+1min”之间犹豫；事故报告 r2 `:467` 也承认该口径需要统一。
- **最小修法**：`protocol.js:457` 改为“再用 `schedule_create(target=new_once)` 自动开启下一会话——DTSTART 一律原样复制预检返回的 `suggested_rrule`（`now+2min`，政策 `+1min` 的安全实现）…”；description 同步改为不写死 `+1min`，或注明“policy `+1min`, suggested `now+2min`”。

#### P2-5（C5/C6）历史 TZID 计数与“全部准时投递”措辞与事故报告不一致

- **位置**：`CHANGELOG.md:11`（“45 个历史 TZID 任务全部正常投递”）；`src/protocol.js:457`、`index.js:3314`（“历史全部准时投递”）；报告 r2 `:468`（同句）；对照报告 r2 `:253-256`（**46** 个 TZID 任务：45 个 `|deliveredAt−scheduledAt| ≤ 2 s`（+24–66 ms），1 个 `schedule-dcb2e941…` 晚 **27.422 s**）、`:381`/`:497`。
- **问题**：CHANGELOG 的“45 个历史 TZID 任务”少算 1 个；模型可见的“历史全部准时投递”与“1 个晚 27.4 s”冲突（严格说不是全部准时）。事故根因结论不受影响（TZID 均被接受并投递）。
- **最小修法**：CHANGELOG 改为“46 个历史 TZID 任务全部被接受并投递（45 个 ≤2 s，1 个晚 27.4 s）”；协议/`next` 改为“TZID 合法、历史均正常投递（45/46 ≤2 s，1 个晚 27.4 s）”，或删去“全部准时”只保留“TZID 合法、历史正常投递”；报告 r2 `:468` 同改。

#### P2-6（C4）API 测试依赖真实时钟，在年界窗口会偶发失败

- **位置**：`test/api.test.mjs:661-662`（`precheckRRule(granted.suggested_rrule, { nowMs: Date.now() })`）、`:672-675`（`futureRrule = now+10min` 的 UTC 形式 + `badYearRrule` 的 `new Date().getFullYear()`）；对应 `test/rrule-precheck.test.mjs` 用固定 `NOW_MS` 是稳的。
- **风险**：
  - `futureRrule`：在本地 1 月 1 日 00:00–约 07:50（+08）期间，`now+10min` 的 UTC 日期还在旧年，而 `precheckRRule` 的 `nowYear` 取本地新年 → `dtstart-year-mismatch` → `rrule_check.ok:false` → `bothPass` 三连断言失败（根因见 P1-1）。若只修 `refTz` 而不加跨年宽限，则 UTC 午夜前 10 分钟（`now+10min` 跨 UTC 年）仍会触发同样失败；按 P1-1 的“近未来跨年宽限”修则一并消除。
  - `suggested_rrule` 自检：每年最后 2 分钟（`+2min` 跨年）失败；DST 时区的秋季重复时段还可能因 P1-2 失败。
  - `badYearRrule` 用运行机本地年份（`new Date().getFullYear()`）而 precheck 用 Asia/Shanghai 年份；若宿主 tz 领先/落后于上海且恰在年界，可能得到非预期组合（本机 Asia/Shanghai 下稳定）。
- **最小修法**：
  - 让 `relay_handoff_check` 的内部 `nowMs` 可被测试注入（或给工具加测试专用 clock 选项）不是必须；更小的做法：测试在构造 `futureRrule` 后，若 `offsetNow.getUTCFullYear() !== new Date().getUTCFullYear()` 或本地/UTC 年界窗口，跳过该断言（`t.skip` 或 `if`），或者改用固定未来日期 + 仅断言 `gate_ok` 与 `rrule_check` 的 code 集合。
  - `badYearRrule` 用 `Intl.DateTimeFormat('en-US',{timeZone:'Asia/Shanghai',year:'numeric'}).format(new Date())` 取上海年份。
  - 单测里对年界/回拨窗口用固定 `nowMs` 覆盖（建议放 `test/rrule-precheck.test.mjs`），API 测试只做稳定路径。

#### P2-7（C4）单测覆盖缺 C1 列举的若干边界

- **位置**：`test/rrule-precheck.test.mjs:51-63`（仅 NY spring/fall）、`:83-106`（COUNT/too-close）、`:140-160`（suggest）。
- **缺失**：Australia/Lord_Howe 半小时 DST（spring gap 02:15、autumn fold 01:45）；America/Los_Angeles 负偏移跨日（08:15→16:15Z、20:00→次日 04:00Z）；1900–1999 两位数年份（`wallUtcMs` 规避，实测 1950 正确）；UTC/本地年界（P1-1）；DST gap 的 precheck 语义（P2-1）；`COUNT`/`UNTIL` 耗尽（P2-2）；`suggestRRule` 秋季重复（P1-2）；RRULE 行严格性（P2-3）。
- **最小修法**：为以上各加一条固定 `nowMs` 断言；尤其 Lord Howe 与年界是 C1/C2 明确要求项。另建议补一条 `dtstart-in-past`（非 COUNT=1 且仍有未来 occurrence）的 `ok:true` 正向测试与“耗尽则 DSH 会拒”的说明性测试。

#### P2-8（C3）门禁通过但 rrule 失败时 `status:'grant'` + `proof` 与 `ok:false` 并存，文档未点明

- **位置**：`index.js:3346`（`{ ...result, ok: gate_ok && rrule_check.ok, gate_ok, rrule_check, suggested_rrule, next }`）；`test/api.test.mjs:668` 锁定 `status:'grant'`；`README.md:513` / `README.en.md:629` 写“门禁通过返回 `proof`，门禁拒绝返回 `reasons`”。
- **评估**：R6 曾建议“不把 rrule 结果混入 `ok`，另给 `rrule_ok`/`rrule_reasons`”。本次实现改为 `ok = gate_ok && rrule_check.ok` 并单列 `gate_ok`。**可接受**：单一 `ok` 正是政策“必须 ok=true”的单一信号，且 `gate_ok`/`status`/`proof` 仍保留门禁信息；`handoff-gate.js` 与 bootstrap 门禁语义未变。风险在于：`ok:false` 的返回仍带 `status:'grant'` 与 `proof`，只读 `status`/`proof` 的调用方（人或模型）可能误以为“门禁通过 = 可以排程”。
- **最小修法**：在 README/README.en 的 `relay_handoff_check` 说明与 `next` 旁加一句：“`ok` 为合并结果；`status:'grant'`/`proof` 只表示审批门禁通过，排程仍须 `rrule_check.ok`”。若要更保守，可考虑 rrule 失败时把 `status` 降为 `'deny'` 或不再返回 `proof`，但这会削弱“门禁已过”的证据，**不推荐**；文档说明足够。

## 3. C1–C7 逐项复核

### C1 时区换算正确性 — **FAIL（P1-2）**

- `wallToInstantMs`：两趟偏移 + 候选校验实测正确。
  - NY 2026-03-08 02:30（gap）→ `07:30Z`（本地 03:30 EDT，跳后瞬间）；2026-11-01 01:30（fold）→ `05:30Z`（较早的 EDT 轮）。
  - Australia/Lord_Howe：2026-10-04 02:15（02:00→02:30 跳时）→ `2026-10-03T15:45Z`（本地 02:45 +11:00）；2026-04-05 01:45（01:30–02:00 重复）→ `2026-04-04T14:45Z`（较早的 +11:00 轮）。
  - America/Los_Angeles：08:15 → `16:15Z`；20:00 → 次日 `04:00Z`（负偏移跨日正确）。
- `wallUtcMs`：`new Date(0)` + `setUTCFullYear` 规避 1900–1999 两位数年份 quirk，实测 1950 → `1950-12-25T00:15:00Z`，0050 也能正确落在公元 50 年（DSH 另拒 `<100`，见 P1-3 备注）。
- `partsInTz` 的 `hour === 24 ? 0`：`hourCycle:'h23'` 下实测各时区午夜均为 `00`，该分支是防御性死代码，不会误伤（h23 保证 00–23）。
- 但 `suggestRRule`（模块导出的一部分）在秋季重复时段生成解析为较早瞬间的时刻，见 **P1-2**；因此 C1 整体判 FAIL，而非仅看 `wallToInstantMs`。

### C2 与 DSH 语义一致性 — **FAIL（P1×2，P2×3）**

- **事故四条**（now=`2026-12-25T00:12:23Z`，localTz=Asia/Shanghai）实测：
  - 2025 年三条 TZID → `ok:false`，codes=`['dtstart-year-mismatch','dtstart-in-past-count1']`；DSH 拒 `not_future`（`domain.js:987-995`）。
  - `DTSTART:20261225T002500Z` + COUNT=1 → `ok:true`，lead 757 s；DSH 接受，`scheduledAt` 与 08:25 +08 一致。
  - 判定与 DSH 实际行为一致，**PASS**。
- **UTC 形式年界**：`refTz` 用本地时区年份不合理，见 **P1-1**（应改用 DTSTART 自身时区 + 跨年宽限）。
- **`ok` 在 `dtstart-in-past`（非 COUNT=1）与 `dtstart-too-close` 仍为 true**：合理部分——`dtstart-too-close` 只是提示（DSH 接受 30 s 内的未来时刻）；非 COUNT=1 过去 DTSTART 在“仍有未来 occurrence”时 DSH 也接受（工具描述明确 `DTSTART may be in the past; delivery starts with the first occurrence after creation`）。不合理部分——有限 `COUNT`/`UNTIL` 耗尽时仍 `ok:true`，见 **P2-2**。另：`year_mismatch` 一律阻断，即使是非 COUNT 的过去年份规则 DSH 可能接受；这是防笔误的启发式取舍，可接受，但报告/说明应承认它比 DSH 严格。
- **DST gap**：precheck 放行、DSH 拒 `invalid_rule`，见 **P2-1**。
- **解析/生成宽于 DSH**：`[SS]` 可选、`TZID=EST/GMT`、`date` 格式，见 **P1-3**；RRULE 行严格性见 **P2-3**。

### C3 工具层 — **PASS（P2-8）**

- **`ok = gate_ok && rrule_check.ok` 与 R6 的冲突**：R6 建议不混入 `ok`、另给 `rrule_ok`/`rrule_reasons`；本次按规格采用合并 `ok` 并加 `gate_ok`。评估：可接受（理由见 P2-8）；`handoff-gate.js` 与 bootstrap 门禁的 `ok` 语义未变，仅预检工具的顶层 `ok` 扩展为“门禁且 rrule”；不传 `rrule` 时 `rrule_check={ok:true,skipped:true}`，原调用方（如 `test/bootstrap.test.mjs`）不受影响；`status:'grant'`/`proof` 仍保留门禁事实，且 `next` 明确区分“审批门禁通过，但 rrule 预检未过”。**无阻断问题**；文档口径见 P2-8。
- **门禁失败分支 `next` 不受 rrule 影响**：`index.js:3319-3345` 只读 `result.reasons`，未引用 `rrule_check`；`test/api.test.mjs:692-695` 用 `gateFailBadRrule.next === denied.next` 验证。PASS。
- **`okRender` 兼容**：`okRender` 直接 `JSON.stringify(value)`，`OPEN_OUTPUT` 为 `additionalProperties:true`，新增字段可序列化；既有渲染断言仍通过。PASS。
- **`additionalProperties:false` 与新参数**：`rrule` 已加入 `properties`，`required` 仍为 `['handoff']`；`test/api.test.mjs:628` 更新属性列表。PASS。
- **description 文案**：准确描述“预检 + suggested_rrule”，但 `+1min` 与 `now+2min` 并存（**P2-4**）。

### C4 测试质量 — **FAIL（P2×2）**

- **覆盖**：`test/rrule-precheck.test.mjs` 覆盖 parseDTstart（TZID/UTC/5 位与 6 位/unknown/multiple）、NY gap/fold、事故年错、COUNT=1/COUNT>1/无 COUNT、too-close 30 s 边界、malformed、skipped、suggestRRule 与 UTC fallback、precheck(suggested) 自洽；主路径覆盖良好。缺 C1 列举的 Lord Howe、LA 跨日、1900–1999、UTC/本地年界、gap 的 precheck 语义、RRULE 严格性、suggest 回拨（**P2-7**）。
- **API 测试稳定性**：`test/api.test.mjs:672-675` 的 `futureRrule`/`badYearRrule`、`:661-662` 的 `suggested_rrule` 自检依赖真实时钟；在年界窗口会偶发失败（**P2-6**）。本机 Asia/Shanghai 当前（12-25）不会触发；`npm test` 531/531 通过。
- **断言的宽窄**：`granted.next` 的 `.*suggested_rrule.*not_future.*TZID 合法` 与文案顺序强耦合，改文案即挂（可接受但偏脆）；`rruleFailed.next` 的 `.*疑似年份笔误.*suggested_rrule` 可接受；`bothPass` 三连断言在年界窗口会假失败；`badYearRrule` 的年份取自本地时区，宜取 Asia/Shanghai（P2-6）。未发现把错误行为“断言成正确”的过宽断言（`status:'grant'` 是对现状的准确锁定，但需文档说明，见 P2-8）。

### C5 文案 — **PASS（P2×2）**

- `src/protocol.js:457`（relay_due 第 4 步，316 字符）与 `:591`（decision_rule 第 4 条，246 字符）：单行偏长但信息密度合理；模型可见且每回合/每通知重复，建议后续可精简。语义准确部分：`ok=true` 前置预检、复制 `suggested_rrule`、`date` 生成要核对年份、`not_future` 先查年份、严禁归因 TZID、只重试一次不放大余量；**原有约束未误删**——“不得要求用户手动新建/开启会话”仍在第 4 步（relay_due 第 5 步与 decision rule 第 4 条另有“选项里不得出现”），`test/decision.test.mjs:122-137`、`test/guard.test.mjs:80-88` 覆盖。
- 问题：`+1min` 与 `now+2min` 并存（**P2-4**）；“历史全部准时投递”与报告 1 个 27.4 s 离群不一致（**P2-5**）；`date` 格式缺 `%S`（**P1-3**）。
- 文档三处（`README.md:451-453, 513`、`README.en.md:544-549, 629`、`docs/DETAIL.md:27, 89`）：字段名、`ok = gate_ok && rrule_check.ok`、`now+2min`、`suggested_rrule`、`COUNT=1` 过去判定口径一致；英文表述准确（仅 `pass rrule optionally` / `local TZID` 可略润色为 `optionally pass rrule` / `the local time zone as TZID`，不影响理解）。
- 政策 `docs/SESSION_RELAY_POLICY_2b9998bd.md:34, 44`：`+1min` 安全实现、重试一次、不放大余量、`not_future` 不归因 TZID 均写入，且“不得要求用户手动”约束在 §3 保留。报告 r2 的 `:466-467` 已给出 `%H%M%S` 与 `now+2min` 口径。
- `CHANGELOG.md`：位于 `[Unreleased]`，未改版本号（`package.json` 0.7.8，check 的 newest release 比对通过）；实现点（`suggestLeadMs`、`gate_ok`、`rrule_check`、`skipped`、`next`、文档/测试清单）与代码一致；仅“45 个历史 TZID 任务”计数见 **P2-5**。

### C6 卫生 — **PASS**

- 报告 r2：无 `/Applications/`、`/Users/`、`/home/`、`/Volumes/` 路径；无完整 session UUID（`session-c5d98baf…`、`session-9335347a…` 均为缩写）；仍保留 `schedule-<uuid>` 任务 ID、`relay_id`、`/tmp/bootstrap_c5d98baf.txt` 等证据标识——卫生规则只禁止宿主机路径与真实 session UUID，这些任务 ID 不违规，也不足以定位本机。r2 标注“会话 id 统一缩写、DSH 安装目录写为包内相对路径”与实测一致。
- 新模块/测试/文档：`src/rrule-precheck.js`、`test/rrule-precheck.test.mjs` 及本次改动文件均无宿主机路径/完整 session UUID/凭据；`npm run check` 的 hygiene 扫描在写入本回执后为 161 个文本文件 0 findings（本回执自身已按同一规则避免 `/Users`、`/Applications`、完整 session UUID、凭据形态）。
- 观察（不计 P2）：报告 r2 `:7` 称“r2 仅据复核回执修订”，但 §7 已写入落地后的 A′+B 细节（`suggestLeadMs = 120_000`、`gate_ok`/`rrule_check`、`suggested_rrule`）；若 r2 是在实现后更新，建议把该句改为“据复核回执与落地实现修订”，以免读者以为 r2 早于实现。报告实测 sha 与任务给定一致（`4de11a5…`）。

### C7 回归 — **PASS**

- `src/handoff-gate.js`、`src/guard.js` 不在 `git diff` 中；`src/protocol.js` 只改 457/591 两处文本；`relay_due` 触发条件、标记、inbox 注入逻辑未动；`decision_rule` 注入时机未动。
- 零新依赖：`package.json`/lock 未改；`src/rrule-precheck.js` 只用内置 `Intl`，测试只用 `node:test`/`node:assert`。
- 版本/打包：`package.json` 仍 0.7.8，`[Unreleased]` 合规；`package.json` 的 `files` 含 `src`，新模块会随包发布；`scripts/check.mjs` 的 syntaxTargets 自动纳入 `src/rrule-precheck.js`。
- 实测：`npm test` 531/531（23 文件），`npm run check` 全绿；与 lead 声称一致。未发现对现有工具/门禁/故障转移的回归。

## 4. 复核方法与限制

- 只读：`git diff` / `git status --short` / `git diff --stat`；read 工具读取 DSH `app.asar` 内 `dsh/node_modules/@deepseek-ai/dsh-schedule/lib/types/domain.js`、`dsh-util-time/lib/index.js`、`dsh-tool-schedule/lib/index.js`、`dsh-schedule/lib/index.js`；只读读取事故旧会话日志以确认 `schedule_create` 工具 schema/rrule 示例；未调用 `schedule_create`/`schedule_edit`，未改任何被审文件（唯一写入本回执）。
- 未做线上 DSH 写入实测（受只读约束）；DSH 行为结论来自源码分支与工具 schema/描述，其中 `[SS]`、`TZID=EST`、gap、COUNT 耗尽、RRULE 严格性均已由源码行号支撑。若后续能实测，优先验证 P1-3 与 P2-1/P2-2/P2-3。
- 未逐个解压全量历史会话；历史计数沿用报告 r2 的 46/45/1 数据，仅指出 CHANGELOG 与报告不一致。
- 报告 r1 已被 r2 覆盖，无法逐字对比 r1→r2；P2×8 修订只做了抽查（`34/39`、seq 17 纠正、复核时点、`date` `+2min` 口径、行号/定义），未重做 r1 全量复核。

```yaml
reviewer: deepseek-v4.1-flash:1214
provider: ollama
scope: docs/relay/INCIDENT_20261225_schedule_gap_c5d98baf.md (r2) + uncommitted A′+B fix
report_sha256: 4de11a5cbcd6cfc09d9f3717981368347b43d7c469d92976e91321946dd7976c
verdict: CHANGES_REQUESTED
p0: 0
p1: 3
p2: 8
```
