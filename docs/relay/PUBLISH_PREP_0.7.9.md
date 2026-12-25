# PUBLISH PREP 0.7.9 — 发布包预检与执行记录（2026-12-25）

本版发布、打 tag、`npm publish`、发布后核验与线上重挂载均已由 lead 实测完成（时间均为 2026-12-25，+08）。本文件照 0.7.8 格式记录事实与执行结果，作为 `55ffe54` 之后的独立文档提交入库（不移动已推送的 `v0.7.9` tag）。文中不出现任何 token 值、凭据或完整 session id。

## 0. 本版起因

用户问：「刚才这个 session 为什么定时交接要间隔这么长时间？有点浪费。」排查结论（事故报告 `docs/relay/INCIDENT_20261225_schedule_gap_c5d98baf.md` r4，sha `81656b7c…`）：旧会话三次把 `DTSTART` 年份写成 `2025`（系统时间 2026）被 DSH 正确拒 `not_future`，第四次恰好写对年份（同时改 UTC `Z`）成功，旧 lead 误归因 TZID 形式，把触发从 08:15 推到 08:25（多空等约 10 分钟），并把错误结论写进新会话 bootstrap。本版在排程前把「年份写错」变成机器可读的拒绝原因，并提供可直接复制的 `suggested_rrule`。

## 1. 代码与复核状态

- **release 提交**：`55ffe54`（完整 sha `55ffe54616de10af736288a34814460090a1d65f`），提交信息：
  `fix: schedule_create pre-flight for relay bootstrap — a wrong DTSTART year is named, not misattributed to TZID (0.7.9; DeepSeek review R1 CHANGES_REQUESTED → R2 CHANGES_REQUESTED → R3 READY → R4 READY)`。
  共 **19 个文件**（10 个修改 + 2 个新增源码/测试 + 6 个新增事故/复核文档 + 1 个 CHANGELOG）；`package.json` 与 `index.js` 的 version 均为 `0.7.9`；`README.md` / `README.en.md` 安装示例为 `@0.7.9`；`CHANGELOG.md` 为 `[0.7.9] - 2026-12-25`（`[Unreleased]` 留空）。
- **提交前门禁**：`npm run check` 全绿——syntax 16 files / tests 23 files（539 pass）/ package 0 problems / hygiene 164 text files, 0 findings / OK。测试另在 `TZ=GMT`、`America/New_York`、`Asia/Tokyo`、`Africa/Cairo`、`UTC` 下各 539/539。
- **分工（用户常设指令）**：实现交 `kimi-a/k3.2-flash` 子代理（取证 `incident-worker`、实现 `fix-worker`）；复核一律 `ollama/deepseek-v4.1-flash:1214`（只读）；lead 拆解、验收、收口。事故报告与代码各一条复核链，回执 sha256（本机 `shasum -a 256` 实测）如下：

  事故报告复核：

  | 轮次 | 回执文件 | 结论 | P0 / P1 / P2 | 回执 sha256 |
  | --- | --- | --- | --- | --- |
  | R1 | `INCIDENT_20261225_schedule_gap_c5d98baf_REVIEW.md` | `READY` | 0 / 0 / 8 | `9e476a7eb015a477645308bc3ac57e5b17780e1eb09a32be70aac349af3db8e7` |

  代码复核（A′+B 修复，同一工作树逐轮收敛）：

  | 轮次 | 回执文件 | 结论 | P0 / P1 / P2 | 回执 sha256 |
  | --- | --- | --- | --- | --- |
  | R1 | `INCIDENT_20261225_schedule_gap_c5d98baf_FIX_REVIEW.md` | `CHANGES_REQUESTED` | 0 / 3 / 8 | `a23c9b1f0dd1f52a3ed78d7b3359ef0b96a7d6ebf73f16cafc331d296818da17` |
  | R2 | `INCIDENT_20261225_schedule_gap_c5d98baf_FIX_REVIEW_R2.md` | `CHANGES_REQUESTED` | 0 / 1 / 4 | `b90e6802faf827bab1344fc321787c52eb51ddb1f8b3de158b53fadee189a478` |
  | R3 | `INCIDENT_20261225_schedule_gap_c5d98baf_FIX_REVIEW_R3.md` | `READY` | 0 / 0 / 2 | `b89dfdd7f351756776a89e4b9caba5d77c0b7ebf27d1ea5c88d14f70c4af5ec7` |
  | R4 | `INCIDENT_20261225_schedule_gap_c5d98baf_FIX_REVIEW_R4.md` | `READY` | 0 / 0 / 1 | `499fb09da6836e8afe797e449cbe48283ad387dfd3a72bae32207e42a2d5c421` |

  - **R1 P1×3**（年界 UTC 年份用本地时区比较；纽约 DST 回拨期间 `suggested_rrule` 生成过去时刻；秒位/`TZID` 缩写接受集宽于 DSH）由 K3.2 Flash 修复，R2 复核确认 CLOSED。
  - **R2 P1-1**（带 `BY*` 部件的规则被「精确推算」误判耗尽——R1 修法引入的回归）由 K3.2 Flash 修复为「含 BY* 恒交 DSH 裁决」；R3 复核以独立 oracle 比对 2965 组规则与 DSH 判定 0 分歧。
  - **R3 P2×2**（`BYMONTH=2;BYMONTHDAY=-29` 闰年负日误报；`DTSTART` 晚于 `UNTIL` 时放行）与 **R4 P2-1**（阻断原因文案误写 COUNT）由 lead 亲手修补并补测试；R4 为 delta 复核。
- **已知边界（刻意保守，非缺陷）**：
  - 含 `BY*` 部件的规则预检**不判定**出现次数/耗尽（只给非阻断 `dtstart-in-past`），交 DSH 裁决——保证预检永不比宿主更严。
  - DST 守卫按 `[DTSTART, now]` 采样偏移变化，窗口偏宽（方向安全，多退化为保守提示）。
  - 含 `BY*` 且 `DTSTART` 晚于 `UNTIL` 的情形仍 `ok:true`（R3 O-1 允许的「恒 unknown」口径）。
  - 在途新会话 bootstrap 里的错误补注（「TZID 形式实测被判 not_future」）无法由插件追溯中和；0.7.9 重挂后该会话下次排程前会被预检拦下年份问题，风险已收窄，但错误归因本身需用户手工更正。

## 2. 门禁与发布包

- `npm run check`：提交前 syntax 16 files / tests 23 files（539 pass）/ package 0 problems / hygiene 164 text files, 0 findings / OK；`npm publish` 时 `prepack` 触发的 `npm run check` 亦全绿（未加 `--ignore-scripts`）。
- `npm pack --dry-run`：**27 文件**（0.7.8 的 26 + 新增 `src/rrule-precheck.js`），packed size **370.2 kB**。
- 发布包范围：`package.json` 的 `files` 不含 `test/`、`scripts/`、`docs/relay/`，这些目录不进发布包（发布后真实安装已复核无泄漏，见 §4.1 第 5 步）。
- 发布后 registry 记录的 `dist.unpackedSize` 为 **1,185,136** 字节，`dist.fileCount` 为 **27**。

## 3. 鉴权与远端

- **git 远端与 tag**：`git push origin main` 成功（`2db3b81..55ffe54 main -> main`）；annotated tag `v0.7.9` 已推送，远端 `refs/tags/v0.7.9` = `0bd0c202d3d77e382e7fac46d98c835fe1322efb`，解引用 `^{}` = `55ffe54616de10af736288a34814460090a1d65f`（与 `55ffe54` 提交一致）。
- **npm 鉴权**：沿用 0.7.8 发布时配置的 `~/.npmrc`（0.7.8 记录里的 token 轮换待办仍有效），`npm whoami` = `joypatmos`，一次通过；全程未把 token 值写入本文档。

## 4. 待执行

本版所有发布与重挂载步骤均已执行完毕，无剩余待执行项。按序 1–6 的实测记录见 §4.1。GitHub Release 用户未提，本次不做（与 0.7.4–0.7.8 一致）。

## 4.1 执行记录（2026-12-25，+08）

1. **release 提交**：`55ffe54`（19 个文件；`package.json` / `index.js` version `0.7.9`，README 中英安装示例 `@0.7.9`，CHANGELOG `[0.7.9] - 2026-12-25`）。提交前 `npm run check` 全绿（syntax 16 / tests 23 files 539 pass / package 0 problems / hygiene 164 files 0 findings / OK）。
2. **线上重挂载（先于发布，10:02）**：profile 通过软链 `node_modules/@joypatmos/dsh-session-relay` 直接加载本仓库，`plugin_manager set_plugin include:session-relay enabled=false → true` 均 `applied`。台账：`compaction_guard#global#lost#dispose` 10:02:18 → 本会话 `armed#pre-step` 10:02:31。**线上实测**：以事故第 1 条 rrule（`DTSTART;TZID=Asia/Shanghai:20251225T081500`）调 0.7.9 的 `relay_handoff_check` → `ok:false`、`gate_ok:true`，首条原因 `rrule 年份 2025 与当前年份 2026 不一致，疑似年份笔误`，并返回 `suggested_rrule`（`20261225T100450`）。
3. **`git push origin main`**：`2db3b81..55ffe54 main -> main`。
4. **annotated tag**：`git tag -a v0.7.9 55ffe54 -m "0.7.9 — relay_handoff_check rrule pre-flight: a wrong DTSTART year is named, not misattributed to TZID"` → `git push origin v0.7.9`。远端 `refs/tags/v0.7.9` = `0bd0c202d3d77e382e7fac46d98c835fe1322efb`，解引用 `^{}` = `55ffe54616de10af736288a34814460090a1d65f`。
5. **`npm publish --access public`**（`prepack` 的 `npm run check` 全绿，未加 `--ignore-scripts`）：
   - 输出 `+ @joypatmos/dsh-session-relay@0.7.9`；
   - shasum `fcb3fe147f97e553bc249713f941afb6759f2dc7`；
   - integrity `sha512-ikhuOZT2W/6zb[...]rFqUcfb3oM0DA==`（npm 输出截断显示，完整值以 registry 元数据为准）；
   - 27 文件，packed size 370.2 kB；registry `dist.unpackedSize` = 1,185,136。
6. **发布后核验**：
   - publish 后约 2.5 分钟 registry 可见（与 0.7.6/0.7.8 的传播延迟一致）。`npm view @joypatmos/dsh-session-relay@0.7.9`：`version` = `0.7.9`，`dist.shasum` = `fcb3fe147f97e553bc249713f941afb6759f2dc7`，`dist.fileCount` = `27`，均与本地 publish 输出一致；`dist-tags.latest` = `0.7.9`。
   - 干净临时目录真实安装 `npm install @joypatmos/dsh-session-relay@0.7.9 --ignore-scripts` 成功：装到的 `package.json` version 为 `0.7.9`，`index.js` 含 `export const version = '0.7.9'`，`index.js` 含 `rrule_check`（4 处），`src/rrule-precheck.js` 存在且含 `dtstart-year-mismatch`；包内共 27 文件，无 `test/` / `scripts/` 泄漏。临时目录已删除。

## 5. 观察点

- **首次线上真实拦截**：下一次任何命中工作区的会话在排程前调 `relay_handoff_check(rrule=…)` 且年份/日期写错时，预期返回 `ok:false` + `dtstart-year-mismatch` 或 `dtstart-in-past-count1`，`gate_ok:true`，并给出 `suggested_rrule`；之后 `schedule_create` 应一次成功、触发时刻 ≈ now+2min（而非 +12min）。
- **补注⑦的二次传播**：若在途新会话把「TZID 被判 not_future」写进下一次 handoff/bootstrap，0.7.9 的预检会把年份问题拦下，但错误归因文本本身不会被机器纠正；需用户向该会话贴更正。
- **上游建议（本版未做）**：向 DSH `dsh-schedule` 提 issue，让 `not_future` 错误回显解析后的 DTSTART 与当前时间，并在 `schedule_create` 工具描述里写明 `COUNT=1` 的 DTSTART 必须严格在未来（事故报告 §7 选项 C）。
