# PUBLISH PREP 0.7.2 — 发布包预检与待执行步骤（2026-12-17）

用户拍板「全量发布」：tag v0.7.2 + git push main 与 tag + npm publish 0.7.2 + GitHub Release。本文件是发布前的事实清单，交 k3.1-pro 只读复核后再执行。

## 1. 代码与复核状态

- HEAD `c593594`（policy docs）← `86c6096`（0.7.2 修复）← `60df68a`（勾选框）← `b9cc47f`（0.7.1）← `2297388`（0.7.0，`origin/main` 当前位置）。
- 0.7.2 修复经 K3.1-pro 代码复核 R1 + R2：`docs/relay/RELEASE_0.7.2_K3_CODE_REVIEW.md`，verdict READY，P0 0 / P1 0 / P2 1（Backlog）。被审 `index.js` sha256 `3635203a99e49726b34310dc9c42ff8c39f3e5d929ab56968874e90f89fb53ae` 与提交一致。
- 版本一致性：`package.json` 0.7.2 = `index.js` `version` 0.7.2 = CHANGELOG 最新发布标题 `[0.7.2]`（`scripts/check.mjs` 的 package 步骤 PASS）。
- 插件已在本机生效：profile 以 `link:` 指向本仓库，经 plugin_manager 禁用再启用后重载（HMR `evict` 清 ESM/CJS 缓存后重新 import）；挂载后的 backfill 已跑过一次，台账无额外 `failover_resume`（没有滞留通知需要续跑）。

## 2. 发布包（`npm pack`，`--ignore-scripts`）

- `joypatmos-dsh-session-relay-0.7.2.tgz`：26 文件，packed 236,219 字节，unpacked 801,352 字节；sha256 `d58e286dc8b492301fd36112840e352c147b50c062418a7a21140237b742ad0a`。
- 文件清单：`CHANGELOG.md` `LICENSE` `README.en.md` `README.md` `THIRD_PARTY_NOTICES.md` `client.js` `cordis.patch.yml` `docs/DETAIL.md` `icon.svg` `index.js` `locale/en.json` `locale/zh.json` `package.json` + `src/*.js`（13 个）。不含 `docs/relay/`、`test/`、`scripts/`、`.github/`。
- 发布包 hygiene：对解包后的 26 个文本文件用 `scripts/check.mjs` 的 `scanText` 逐文件扫描 → **0 findings**。
- **为什么 `--ignore-scripts`**：`prepack` = `npm run check`，其中 tests 步与 hygiene 步各有一条**既有基线失败**——8 条宿主路径发现全部落在未跟踪、受审批 sha 绑定的交接材料 `docs/relay/HANDOFF_20261215_1100_a2e8b608*.md` 与 `docs/relay/HANDOFF_20261215_1218_5adb3e6d*.md`。这些文件不在 `files` 里、不进包；移动它们会破坏审批 sha 绑定，所以不移。改为显式验证包内容（上两条）后跳过 prepack。`check` 其余步骤实跑：syntax PASS（15 文件）、package PASS（0 problems）、tests 381 / 380 pass / 1 fail（即上述 hygiene 断言）。
- 本包没有 `preinstall` / `install` / `postinstall` 脚本，`--ignore-scripts` 对安装方无影响（只跳过发布方的 prepack）。

## 3. 待执行（按序；每步失败即停）

1. `git tag -a v0.7.2 -m "0.7.2 — chain-end failover wraps to the front of the lead chain"`（与 v0.7.1 同为附注 tag）。
2. `git push origin main`（4 个未推送提交：b9cc47f / 60df68a / 86c6096 / c593594）与 `git push origin v0.7.1 v0.7.2`（远端现有 tag 到 v0.7.0；本地 v0.4.5 为历史 tag，不在本次范围）。
3. `npm publish --access public --ignore-scripts`（`package.json` 已有 `publishConfig.access: public`）。
4. `gh release create v0.7.2 --title "0.7.2 — 链尾不再是死路：额度耗尽自动切换环形回到链首" --notes-file docs/relay/RELEASE_0.7.2_NOTES.md`（上一个 GitHub Release 为 0.6.0，说明合并 0.7.0 / 0.7.1 / 0.7.2）。

## 3.1 发布后核验（每步都记录实测输出；R2 P2 修正后的命令形式）

- `git ls-remote --tags origin 'v0.7.2*' 'v0.7.1*'`：附注 tag 的 peeled 行 `v0.7.2^{}` 必须等于 `c5935944d0f2212032f100bab57bd763fb94634c`；`v0.7.1^{}` 等于 `b9cc47fb7b0f558ad41a3a11692c8ece1118a953`；`git ls-remote --heads origin main` 等于 `c593594…`。
- `npm view @joypatmos/dsh-session-relay version dist-tags --json`：`version` 与 `dist-tags.latest` 均为 `0.7.2`；`npm view @joypatmos/dsh-session-relay@0.7.2 dist.shasum dist.fileCount` 与本地 tarball 一致（sha1 `cc98cb70…`，26 文件）。
- `gh release view v0.7.2 --json tagName,body`（当前 gh 的 `--json` 不支持 `isLatest`，实跑会 exit 1）：tag 为 v0.7.2、正文与 `RELEASE_0.7.2_NOTES.md` 一致；Latest 标记以 `gh release list --limit 1` 输出中的 `Latest` 列为准。
- GitHub Actions：`gh run list --workflow ci.yml --commit c5935944d0f2212032f100bab57bd763fb94634c --json headSha,workflowName,status,conclusion,url --limit 3`：headSha 为该提交、conclusion 为 success（`npm run check` 在 CI 的干净 checkout 上不含有宿主路径的未跟踪材料，应四步全 PASS）。

## 4. 阻塞项

- **npm 鉴权失效**：`~/.npmrc` 的 registry token（写于 2026-12-15 08:00，当天发布 0.7.0 时有效）现在 `npm whoami` → 401 Unauthorized；无 `NPM_TOKEN` / `NODE_AUTH_TOKEN` 环境变量、无仓库 `.npmrc`。步骤 3 需要用户重新 `npm login`（或提供新的 granular access token）后重试。git push 走 gh credential helper，不受影响。
- npm 当前 latest = 0.7.0；0.7.1 从未发布。
