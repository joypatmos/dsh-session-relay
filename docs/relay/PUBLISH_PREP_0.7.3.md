# PUBLISH PREP 0.7.3 — 发布包预检与待执行步骤（2026-12-17）

用户拍板「全量发布」：tag v0.7.3 + git push main 与 tag + npm publish 0.7.3 + GitHub Release。本文件是发布前的事实清单，交 k3.1-pro 只读复核后再执行。

## 1. 代码与复核状态

- HEAD `4c8db8e`（0.7.3 feature）← `fe0bd64`（0.7.2 发布记录）← `c593594`（policy docs）← `86c6096`（0.7.2 修复）。`origin/main` 当前在 `fe0bd64`，待推送 1 个提交。
- 代码复核：`docs/relay/RELEASE_0.7.3_K3_CODE_REVIEW.md`，七轮，R1 `CHANGES_REQUESTED`（P0 2 / P1 3 / P2 1）→ R7 `READY`（P0 0 / P1 0 / P2 0）。被审 `index.js` sha256 `1d971cacc4ea7cba0cedc206e4f9d3dd9cbe3dedc481f7f2dce1ef7f776bf340`、scope `3bdd20ac30c00d3af0b221566cd164987448beb21638f3bf7731a178fce00caa` 与提交一致。
- 版本一致性：`package.json` 0.7.3 = `index.js` `version` 0.7.3 = CHANGELOG 最新发布标题 `[0.7.3]`（`scripts/check.mjs` package 步骤 PASS）。
- 插件已在本机生效：profile 以 `link:` 指向本仓库，经 plugin_manager 禁用再启用重载（HMR `evict` 清 ESM/CJS 缓存后重新 import）；重载后 backfill 已跑（18:51），台账无副作用（没有待重装的订时）。

## 2. 发布包（`npm pack`，`--ignore-scripts`）

- `joypatmos-dsh-session-relay-0.7.3.tgz`：26 文件，packed 249,782 字节；sha256 `0d0b2ec2bc886daf02343f1861df92c73031cae2360c7db74866099a8f6aabe9`，sha1 `c8417b49c37c6502568b526a7ff5d33a9f201d6f`。
- 文件清单与 0.7.2 相同（`CHANGELOG.md` `LICENSE` `README.en.md` `README.md` `THIRD_PARTY_NOTICES.md` `client.js` `cordis.patch.yml` `docs/DETAIL.md` `icon.svg` `index.js` `locale/en.json` `locale/zh.json` `package.json` + `src/*.js` 13 个）。不含 `docs/relay/`、`test/`、`scripts/`、`.github/`。
- 发布包 hygiene：解包后 26 个文本文件用 `scripts/check.mjs` 的 `scanText` 逐文件扫描 → **0 findings**。无 install lifecycle 脚本（`scripts` 仅 test / check / prepack / sample-backfill）。
- **为什么 `--ignore-scripts`**：`prepack` = `npm run check`，其 tests 步与 hygiene 步各有一条既有基线失败——8 条宿主路径发现全部落在未跟踪、受审批 sha 绑定的交接材料（`HANDOFF_20261215_1100_a2e8b608*` / `HANDOFF_20261215_1218_5adb3e6d*`）。这些文件不在 `files` 里、不进包；移动会破坏审批 sha 绑定。改为显式验证包内容后跳过 prepack（0.7.2 发布包复核已认可同一例外）。`check` 其余步骤实跑：syntax PASS（15 文件）、package PASS（0 problems）、tests 404 / 403 pass / 1 fail（即上述 hygiene 断言）。

## 3. 待执行（按序；每步失败即停）

1. `git tag -a v0.7.3 -m "0.7.3 — wait for the earliest quota reset when every route is out of quota, then switch back and continue" 4c8db8e`。
2. `git push origin main`（1 个未推送提交：4c8db8e）与 `git push origin v0.7.3`。
3. `npm publish --access public --ignore-scripts`（`~/.npmrc` 的 registry token 为 0.7.2 发布时用户在对话中提供、已写入；若用户已按提醒轮换，需其更新 `~/.npmrc`）。
4. `gh release create v0.7.3 --title "0.7.3 — 额度全部打满时订时等待最早恢复的账号，到点自动切回并继续" --notes-file docs/relay/RELEASE_0.7.3_NOTES.md --verify-tag`。

## 3.1 发布后核验（每步都记录实测输出）

- `git ls-remote --tags origin 'v0.7.3*'`：peeled 行 `v0.7.3^{}` 等于 `4c8db8e` 的完整 SHA；`git ls-remote --heads origin main` 等于同一 SHA。
- `curl -s https://registry.npmjs.org/@joypatmos/dsh-session-relay`：`dist-tags.latest` = 0.7.3；`…/0.7.3` 的 `dist.shasum` = `c8417b49c37c6502568b526a7ff5d33a9f201d6f`、`dist.fileCount` = 26（npm CDN 可能有数分钟延迟，直接打 registry 端点而非带缓存的 `npm view`）。
- `gh release view v0.7.3 --json tagName,body`（当前 gh 不支持 `isLatest`）：tag 为 v0.7.3、正文与 notes 文件一致；Latest 标记以 `gh release list --limit 1` 为准。
- `gh run list --workflow ci.yml --commit <完整 4c8db8e SHA> --json headSha,workflowName,status,conclusion,url --limit 3`：conclusion 为 success。

## 4. 阻塞项

- 无硬阻塞。npm 鉴权取决于 `~/.npmrc` 现有 token 是否仍有效（0.7.2 发布后提醒过用户轮换）；失效则需用户重新 `npm login` 或更新 token，发布步骤 3 暂停，其余步骤不受影响。
