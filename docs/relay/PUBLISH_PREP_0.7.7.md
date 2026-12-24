# PUBLISH PREP 0.7.7 — 发布包预检与待执行步骤（2026-12-24）

用户拍板「发 0.7.7 并重挂载」+ 版本号 `0.7.7`（patch）。本文件是发布前的事实清单，交 ollama/deepseek-v4.1-flash 只读复核后，再按 §4 逐步请示执行。
每一步 irreversible 动作（`git push`、`git tag` / 推 tag、`npm publish`）以及线上重挂载，按政策 §6 单独 `ask_user_question`（用户已预先拍板「发 0.7.7 并重挂载」，lead 仍按步骤逐步确认执行）。

## 1. 代码与复核状态

- 分支 `main`，`origin/main` 在 `1c1642f`（0.7.6 发布记录）。本地 `HEAD` 为 `eade882`（领先 `origin/main` 3 个提交），另有本文件所在的 0.7.7 release 改动未提交。
  待推送 4 个提交（按提交先后排列，箭头表示先后关系）：`56d9a78`（hygiene 扫描跳过 `.git` 文件）→ `dbafb46`（五项修复：P2-1 / P2-2 / P3-3 / P3-4 / P3-5）→ `eade882`（复核回执）→ **release 提交**（本文件所在提交：版本号 0.7.7、README 安装示例、CHANGELOG `[0.7.7] - 2026-12-24`（`[Unreleased]` 留空）、`RELEASE_0.7.7_NOTES.md`、本文件）。
- **release 提交只应包含以下 7 个文件**（5 个修改 + 2 个新增）：`package.json`、`index.js`、`CHANGELOG.md`、`README.md`、`README.en.md`、`docs/relay/RELEASE_0.7.7_NOTES.md`、`docs/relay/PUBLISH_PREP_0.7.7.md`。主工作树当前有 **45 个既有的未跟踪历史文件**（不含本次新增的 2 份文档，如 `docs/relay/HANDOFF_*`、`*_REVIEW.md`、`*FLASH_REVIEW*` 等）——它们是历史遗留未入库文件，**严禁 `git add .` 混入 release 提交**，只能逐个路径暂存上述 7 个文件。
- 代码复核：`ollama/deepseek-v4.1-flash:1214` 三轮，R1 `CHANGES_REQUESTED`（P1 1 / P2 1 / P3 2）→ R2 `CHANGES_REQUESTED`（P1 2 / P2 1 / P3 1）→ **R3 `READY`（P0 0 / P1 0 / P2 0 / P3 0）**，绑定 `dbafb46`。回执 `docs/relay/INCIDENT_20261223_compaction_guard_leftovers_FLASH_REVIEW.md`（已在 `eade882` 入库，无需再放进 release 提交）。
- 线上状态（回执 §3，12-24 08:10 核对；线上当前运行的仍是 0.7.6 代码）：`relay_status.compaction = { engine:true, engines:1, realm:'preset', inject:'pending', host:'engine-unavailable', lastError:null, healed:1, attempts:1, lastAt:07:54:01 }`（`healed:1` 是 0.7.6 旧口径的首次附着计数），台账 `compaction_guard{state:'armed', trigger:'pre-step', realm:'preset'}`（07:54:01），无 `lost` 行，新 agent 首步规则第 5 条为「DSH 的自动压缩已被插件拦截」且 `attempts` 未增（印证 preset 引擎按 generation 共享）。
  **第一次真实拦截（`compaction_blocked`）在发布时尚未发生**（`compactionBlocked: 0`）——matched 会话尚未到线（`session-9db56b9c…` 约 190k 空闲，后端压缩阈值 380,928，线上 `relay_due` 线 400k）。

## 2. 门禁与发布包

- `npm test`：504 tests / 504 pass / 0 fail（`npm run check` 的 tests 步同一结果）。
- `npm run check`（原文 PASS / OK 行）：
  ```text
  PASS  syntax  15 files (node --check)
  PASS  tests   22 files (node --test)
  PASS  package 0 problems (package.json, cordis.patch.yml, locale, icon.svg)
  PASS  hygiene 152 text files scanned, 0 findings
  OK
  ```
  **hygiene 的 152 是主工作树实测值**（含工作树既有未跟踪的 `docs/relay/` 历史文件与本次 2 份新文档）；按 `git ls-files` 跟踪文件 + 本次 2 份新文档模拟干净 checkout 的 hygiene 实测为 **107 个文本文件、0 findings**（`git ls-files` 的 116 个跟踪文本文件中，`test/vendor/node_modules` 内 9 个被 `scripts/check.mjs` 的 `SKIPPED_DIRS` 跳过；干净 checkout 以当时实测为准）。`scripts/check.mjs` 自 `56d9a78` 起也跳过 `.git` **文件**（linked worktree 的 gitdir 指针）。
  **本次不需要 `--ignore-scripts` 绕过 prepack**：hygiene 全绿，下方 `npm pack --dry-run`（未加 `--ignore-scripts`）已经过 `prepack`（`npm run check`）实测退出码 0。
- `npm pack --dry-run`（dry-run 未生成 `.tgz` 文件，仓库内无残留 tarball）：文件名 `joypatmos-dsh-session-relay-0.7.7.tgz`，**26 文件**，**338,976 字节**（packed size；`unpackedSize` 1,096,944 字节）。dry-run JSON 报的 `shasum` `7d05996993bb3cdd2906d1e444051b191676ab29`、integrity `sha512-BtYfr2v1dqrB26dMffSTPQmPlBAvEtM/iEOM05FvkDwfgHonTLI0C0yr0944Xy7Vz3uup2WG/pUz7GhNJfoIGg==`（以正式发布时实测输出为准）。与 0.7.6 同为 26 个文件。
- 发布包 hygiene：**发布前由 lead/复核方实测**（解包后对发布包内文件逐个跑 `scanText` 确认 0 findings，并确认无 `test/vendor` 等测试副本）。`test/`、`scripts/`、`docs/relay/`、`docs/PLAN.md` 均不在 `package.json` `files` 中，不进发布包（`test/packaging.test.mjs` 已钉住）。
- `package.json`：`version` 0.7.7，`index.js` 的 `export const version` 同步为 `'0.7.7'`（上方「Keep in sync with package.json」注释保留）；`engines.dsh` `>=0.2.2-rc.5` 不变，不新增依赖（`peerDependencies` 仍只有 optional 的 `@deepseek-ai/schemastery`）。

## 3. 鉴权与远端

- `npm whoami` → `joypatmos`（`~/.npmrc` 内容未打印，token 值未读取、未输出）。
- `git remote -v`：`origin https://github.com/joypatmos/dsh-session-relay.git (fetch)` / `origin https://github.com/joypatmos/dsh-session-relay.git (push)`。
- npm 当前 `latest`（`npm view @joypatmos/dsh-session-relay version` 与 `dist-tags --json` 实测）：`0.7.6`（发布时间 `2026-12-24T00:23:21.384Z`）。

## 4. 待执行（按序；每步失败即停；标「请示」的步骤单独 `ask_user_question`）

1. **release 提交（本地，不推送）**：由 lead 审工作树后提交，建议提交信息 `chore: release 0.7.7 — version, install examples, release notes and publish prep`。**只显式暂存 §1 列出的 7 个路径**，提交后用 `git show --stat HEAD` 核对恰为这 7 个文件。
2. **请示** → `git push origin main`（推送上述 4 个提交：`1c1642f` → `<release-commit>`）。
3. **请示** → `git tag v0.7.7 <release-commit>` 并 `git push origin v0.7.7`。（注：0.7.6 实际推的是 annotated tag `9a96013`；若沿用 annotated 则 `git tag -a v0.7.7 <release-commit> -m "0.7.7"`，由 lead 在请示时一并确认。）
4. **请示** → `npm publish --access public`（在 release 提交、已跟踪文件干净的工作树上执行；`prepack` 跑 `npm run check`，预期全绿，不加 `--ignore-scripts`）。
5. **发布后核验**（记录实测输出）：
   - 直打 registry（`curl -s https://registry.npmjs.org/@joypatmos/dsh-session-relay` 或等价 JSON 查询）：`dist-tags.latest` 切到 `0.7.7`；`versions['0.7.7'].dist.shasum` / `dist.integrity` / `dist.fileCount`（应为 `26`）与 `npm publish` 本地输出一致。
   - **registry / CDN 传播延迟**：`npm view @joypatmos/dsh-session-relay version` 切到 `0.7.7` 可能有延迟（0.7.5 时约 90 s，0.7.6 时约 2.5–3 分钟）；0.7.5 与 0.7.6 均出现过版本元数据与 tarball 的 CDN 边缘额外 404 数分钟的情况。**不要**因刚发布时 `latest` 未切或 CDN 404 立即判失败、也不要立即重发；隔几十秒轮询直打 registry，并以干净临时目录真实安装 `npm install @joypatmos/dsh-session-relay@0.7.7 --ignore-scripts` 成功、装到的 `index.js` 含 `service-disposed` 与 `version = '0.7.7'`、无 `test/vendor` 泄漏为最终判据。
6. **请示** → **重挂载**线上插件（profile 配置中 `include:session-relay` 先禁用再启用，或等价重挂载 `session-relay` 行；若重挂载未加载新代码则重启 DSH），加载已发布的 0.7.7 包。随后验收 `relay_status.compaction`：
   - `engine: true`、`engines` ≥ 1、`detail.realm: 'preset'`、`detail.lastError: null`（`detail.inject: 'pending'` 与 `detail.host: 'engine-unavailable'` 在默认组合下仍为正常值）；
   - 重挂载后首次附着 **`detail.healed` 应为 `0`**（0.7.7 新口径，不再是 0.7.6 的 `1`）；
   - 台账出现本次重挂载后的 `armed` 行（`meta.realm` 为 `preset`，`trigger` 常见为 `pre-step`）、无异常 `lost` / 持续 `failed`；本会话下一步决策规则第 5 条渲染为「已被插件拦截」。
7. **发布记录**：在 `docs/relay/PUBLISH_PREP_0.7.7.md` 追加 §4.1 执行记录（push / tag / publish 实测 sha256 与 `dist.*`、registry/CDN 传播耗时、重挂载方式与验收后的 `relay_status.compaction` 实测值、`healed:0` 确认、线上插件实际版本）；单独提交发布记录（**不移动已推送的 `v0.7.7` tag**，与 0.7.6 的 `1c1642f` 发布记录做法一致）。

## 4.1 执行记录（2026-12-24，+08）

1. **release 提交（本地）**：`05317fc` `chore: release 0.7.7 — version, install examples, release notes and publish prep`（7 个文件：`package.json`、`index.js`、`README.md`、`README.en.md`、`CHANGELOG.md`、`docs/relay/RELEASE_0.7.7_NOTES.md`、`docs/relay/PUBLISH_PREP_0.7.7.md`）。发布包复核（`ollama/deepseek-v4.1-flash:1214`，只读）：**READY**（P0 0 / P1 0 / P2 0 / P3 2），绑定 `05317fc`，`git diff 1c1642f..HEAD | shasum -a 256` = `5de472964767ac22ca56dd671c3fbcadccb4676e2a74fb42988c44ddfc7868c0`；两条 P3（干净 checkout 的 hygiene 文件数 116 → 107；用例 11 注释写明接受的 fiber 状态）由 `e30132f` 修正（只动预检文档与测试注释，不进发布包）。
2. **`git push origin main`（用户批准）**：`1c1642f..e30132f`，5 个提交 `56d9a78` → `dbafb46` → `eade882` → `05317fc` → `e30132f`；推送后 `origin/main` = `e30132f`。
3. **tag（用户批准）**：`git tag -a v0.7.7 05317fc -m "…"`（annotated，与远端 `v0.7.6` 类型一致；首次无 `-m` 的 `git tag` 因 EDITOR 未设失败、未创建任何标签）并 `git push origin v0.7.7`；远端 `refs/tags/v0.7.7` = `9ca3835d…`，解引用 `^{}` = `05317fc6efff69c8f2c03f95a36578bc9fc1e367`。
4. **`npm publish --access public`（用户批准，在 `05317fc` 内容上执行；工作树 HEAD 为 `e30132f`，与 `05317fc` 的差异只有不进包的 `docs/relay/PUBLISH_PREP_0.7.7.md` 与 `test/compaction-cordis.test.mjs`）**：`prepack` 的 `npm run check` 全绿；`+ @joypatmos/dsh-session-relay@0.7.7`；26 文件；package size 339.0 kB（338,976 字节）；unpacked 1.1 MB（1,096,944）；shasum `7d05996993bb3cdd2906d1e444051b191676ab29`；integrity `sha512-BtYfr2v1dqrB2[…]pUz7GhNJfoIGg==`（npm 输出截断显示，完整值见 registry）。lead 另在发布前把真实 tarball 解包做包内 hygiene：26 个文本文件 0 findings；tarball 文件 sha256 `ac2c8d911aa77aa902a9c2760bdbf435ddc192bd5cff796ada802cfb016f35da`（这是 tgz 文件的 sha256，与 registry 的 shasum（sha1）不同，注意区分）。
5. **发布后核验**：`dist-tags.latest` 从 0.7.6 切换到 0.7.7 用了约 **105 s**（0.7.6 时约 3 分钟）；registry `dist.shasum` = `7d05996993bb3cdd2906d1e444051b191676ab29`、`dist.fileCount` = 26、`dist.unpackedSize` = 1096944，与本地一致；真实 `npm install @joypatmos/dsh-session-relay@0.7.7`（临时目录、`--ignore-scripts`）成功，`package.json` version 0.7.7，包内容完整。
6. **重挂载（用户批准）**：`plugin_manager set_plugin include:session-relay enabled=false` → `applied`，随即 `enabled=true` → `applied`（14:35）。验收 `relay_status.compaction`：`{ block:true, engine:true, engines:1, methods:[compactIfNeeded, compactPressure, compactRegion], detail:{ realm:'preset', inject:'pending', host:'engine-unavailable', lastError:null, healed:0, attempts:1, level:'instance', failed:[], lostAt:null, lostReason:null } }`。
   台账：`compaction_guard{ state:'lost', reason:'dispose', realm:'host' }`（14:35:21，卸载旧挂载）→ `compaction_guard{ state:'armed', trigger:'pre-step', realm:'preset', attempts:1, level:'instance' }`（14:35:32，本会话首步），`armed` 行**无 `meta.error`**。`statsSummary.compactionGuardLost` = 2（两次重挂载各一条 `lost{dispose}`），`compactionBlocked` 仍为 0。
   **0.7.7 口径的线上佐证**：重挂载后 `healed:0`（0.7.6 下首次附着会计 1）；`attempts:1` 从新挂载重新计数（旧包装随卸载全部还原）。
7. **发布记录**：本节（`docs/relay/PUBLISH_PREP_0.7.7.md` §4.1），作为 `e30132f` 之后的独立文档提交入库；已推送的 `v0.7.7` tag（指向 `05317fc`）不移动。

## 5. 阻塞项

- 无。GitHub Release 用户未提，本次不做（与 0.7.4 / 0.7.5 / 0.7.6 一致）。

## 6. 发布后提醒（交用户 / 新会话）

- **第一次真实拦截（`compaction_blocked`）仍待观察**：发布与重挂载只证明守卫已按 0.7.7 包装就位；`compactionBlocked` 在发布前仍为 `0`（matched 会话 `session-9db56b9c…` 约 190k 未到线）。最终线上验证是该会话压力到后端阈值（380,928）时台账出现 `compaction_blocked` 而不是新的 `compaction/start` / `compaction/summary`，需在后续会话持续观察。
- **线上阈值与政策 §1 不一致待用户拍板**：线上阈值 380k / 400k / 430k（12-24 07:33:34 改；线上 `relay_due` 触发线现为 400k）与政策文档 §1 的 430k / 450k / 480k 仍不一致，留待用户拍板后再改，本次发版不擅自调整线上配置。
- **`relay_status.budget: null` 是设计内（发现为空），非故障**：该字段是 `budgetFindingOf(cfg, budget)` 的**发现**（`index.js` 中仅当硬线/紧急线超出「预算 − 65,536 余量」上限时才非 null），不是原始消息预算本身。当前 glm-5.4 配置 `contextWindow: 1,000,000` / `maxTokens: 65,536` → 消息预算 934,464、封顶余量后上限 868,928，均高于线上 400k/430k 线，故发现为 `null` 属正常（与 `pressureTokens` / `projectedTokens` 差值证明 `messageBudgetOf` 已返回有效预算一致）。不要把它当成「预算读取失败」去修代码或改文档（`README.md` 预算封顶节已如此定义；详见复核回执 §3）。
