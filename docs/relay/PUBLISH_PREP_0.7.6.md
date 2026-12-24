# PUBLISH PREP 0.7.6 — 发布包预检与待执行步骤（2026-12-24）

用户拍板「发版」+ 版本号 `0.7.6`（patch）。本文件是发布前的事实清单，交 ollama/deepseek-v4.1-flash 只读复核后，再按 §4 逐步请示执行。
每一步 irreversible 动作（`git push`、`git tag` / 推 tag、`npm publish`）按政策 §6 单独 `ask_user_question`。

## 1. 代码与复核状态

- 分支 `main`，`origin/main` 在 `eacefef`（0.7.5 发布记录）。待推送 4 个提交：
  `569a477`（自愈 + prepend + 台账 + 真实 cordis 测试）← `796fefb`（按实例包装）← `8f2e6c5`（`agentPresets.serviceFor` 解析）← **release 提交**（本文件所在提交：版本号 0.7.6、README 安装示例、CHANGELOG `[0.7.6] - 2026-12-24`、`RELEASE_0.7.6_NOTES.md`、事故报告与复核回执）。
- 代码复核：`ollama/deepseek-v4.1-flash:1214` 四轮，R1 `CHANGES_REQUESTED`（P0 1）→ R2 `READY` → R3 `READY`（P2 2 遗留）→ R4 `READY`（P0 0 / P1 0 / P2 2 遗留）。回执 `docs/relay/INCIDENT_20261223_compaction_guard_lost_9db56b9c_FLASH_REVIEW.md`。
- handoff 复核 READY（`docs/relay/HANDOFF_20261224_0733_4d404238_FLASH_REVIEW.md`），交接新会话 `session-8b07dad4…`（bootstrap 08:10）。
- 线上验证（12-24 07:54 重挂载 `8f2e6c5`）：`relay_status.compaction = { engine:true, engines:1, detail:{ realm:'preset', host:'engine-unavailable', lastError:null } }`，台账 `armed{trigger:'pre-step', realm:'preset'}`，无 `lost` 行。
  **第一次真实拦截（`compaction_blocked`）在发布时尚未发生**——matched 会话尚未到线（`session-9db56b9c…` 约 190k，后端阈值 380,928）。

## 2. 门禁与发布包

- `npm test`：489 tests / 489 pass / 0 fail（`npm run check` 的 tests 步同一结果）。
- `npm run check`：syntax 15 文件 PASS / tests 22 文件 PASS / package 0 problems / hygiene（仓库）0 findings / `OK`。**与 0.7.4 时不同，本次不需要 `--ignore-scripts` 绕过 prepack**：hygiene 已全绿。
- `npm pack`：`joypatmos-dsh-session-relay-0.7.6.tgz`，26 文件，328,489 字节；sha256 `cd2561999ccfaa38300163a45c0b4c3b059ab6a0e8454888e1c1a2032f391cac`；sha512 integrity 前缀 `u4wUD3MLH+ggNfkxE3jzwUcxdyZ/fEd+AMrEeg9n…`（以发布时实测为准）。
- 发布包 hygiene：解包后 26 文件逐个 `scanText` → **0 findings**；`test/vendor/`（cordis / cosmokit / dsh-scope 的 MIT 副本）不在 `files`，不进包。
- `package.json`：`version` 0.7.6；`engines.dsh` `>=0.2.2-rc.5` 不变（`agentPresets.serviceFor` 在 0.3.0-rc.2 存在；更早版本走 (b)/(c) 回退，功能退化为 0.7.5 行为）。

## 3. 鉴权与远端

- `npm whoami` → 见 §4 执行记录（registry `https://registry.npmjs.org/`，`~/.npmrc` 有 token 行，值未打印）。
- `git remote`：`origin https://github.com/joypatmos/dsh-session-relay.git`。
- npm 当前 `latest`：0.7.5（2026-12-23T03:48Z）。

## 4. 待执行（按序；每步失败即停；每步单独请示）

1. release 提交（本地，不推送）：`chore: release 0.7.6 — version, install examples, release notes`。
2. **请示** → `git push origin main`（4 个提交）。
3. **请示** → `git tag v0.7.6 <release-commit>` 并 `git push origin v0.7.6`。
4. **请示** → `npm publish --access public`（在 release 提交上；`prepack` 跑 `npm run check`，预期全绿）。
5. 发布后核验（记录实测输出）：`curl -s https://registry.npmjs.org/@joypatmos/dsh-session-relay` → `dist-tags.latest` = 0.7.6；`…/0.7.6` 的 `dist.shasum` / `dist.integrity` / `dist.fileCount` = 26 与本地一致；`npm view @joypatmos/dsh-session-relay version` 延迟可达（0.7.5 时 registry 传播用了 90 s）。
6. 发布记录：`docs/relay/PUBLISH_PREP_0.7.6.md` 追加 §4.1 实测；提交（不发 tag 移动）。

## 5. 阻塞项

- 无。GitHub Release 用户未提，本次不做（与 0.7.4 / 0.7.5 一致）。

## 6. 发布后提醒（交用户 / 新会话）

- 线上阈值 380k/400k/430k（07:33:34 改）与政策 §1 的 430k/450k/480k 不一致；`relay_status.budget` 在 glm-5.4 会话上为 `null`，`relay_due` 退回 `thresholdTokens`（现 400k）触发。见 handoff §4。
- R3/R4 遗留 P2×2 + P3×3（`RELEASE_0.7.6_NOTES.md`「已知遗留」，逐条与回执 R3/R4 对齐），新会话第二件事。

## 4.1 执行记录（12-24，用户逐步批准：push → tag → publish）

- **push**：`git push origin main` → `eacefef..9a96013`（5 个提交：569a477 / 796fefb / 8f2e6c5 / 5add418 / 9a96013）。发布复核 deepseek READY（P0–P2 为 0，P3×2 纯文档修正为 `9a96013`，回执 `docs/relay/RELEASE_0.7.6_PUBLISH_FLASH_REVIEW.md`）。
- **tag**：`v0.7.6` → `9a960139aa0c4f6c16424bc4a3a4167c9354bd02`（annotated），`git push origin v0.7.6` → `[new tag]`。
- **publish**：`npm publish --access public` 在 `9a96013`（工作树干净），`prepack` 跑 `npm run check` 全绿。npm 输出：26 文件，328.8 kB，shasum `a4067106e145e56417cc07b5e7712d88125921dc`，integrity `sha512-+lF7lPBQ…`，`+ @joypatmos/dsh-session-relay@0.7.6`。
- **registry 核验**（直打端点）：`dist-tags.latest` 在发布后约 2.5–3 分钟切到 0.7.6（0.7.5 时为 90 s）；`versions['0.7.6'].dist.shasum` = `a4067106…`（与本地一致）、`fileCount` = 26、`unpackedSize` 1,070,848、`time['0.7.6']` = 2026-12-24T00:23:21.384Z。
  版本文档与 tarball 的 CDN 边缘在其后仍 404 了数分钟（与 0.7.5 发布记录同一 CDN 现象）；**以真实安装为判据**：`npm install @joypatmos/dsh-session-relay@0.7.6 --ignore-scripts` 在干净目录一次成功，装到 0.7.6，`index.js` 含 `serviceFor(agent, 'compaction')` 与 prepend 钩子，无 `test/vendor` 泄漏。
- 发布后 sha256（含 P3 文档修正的包）：`0e4c9f9bc21fa0f48cc9537b993dec23185653ebb6b423d44cc6867e38c36215`（§2 的 `cd256199…` 为修正前预检值，以本行为准）。
- GitHub Release 未做（用户未提，与 0.7.4 / 0.7.5 一致）。
