# PUBLISH PREP 0.7.4 — 发布包预检与待执行步骤（2026-12-17）

用户拍板「git push、npm publish、profile 安装」+ K3.1 Pro 发布复核。本文件是发布前的事实清单，交 k3.1-pro 只读复核后再执行。GitHub Release 用户未提，本次不做。

## 1. 代码与复核状态

- HEAD `041df5e`（发布复核修复）← `b32eb27`（`fix: a hand-composed bootstrap is recognised by every gate again (0.7.4)`）← `743ade2`（0.7.3 发布记录）。`origin/main` 当前在 `743ade2`。
- tag `v0.7.4`：annotated，SSH 签名（`tag.gpgsign=true` + `gpg.format=ssh`，与 v0.7.0–v0.7.3 同配置）。初打在 `b32eb27`；发布复核 R1 的 P2-2 / P2-3 要改包内文件（CHANGELOG 恢复空 `[Unreleased]`、`src/protocol.js` 注释 `five` → `six`），故以修复提交 `041df5e` 重新打 tag（旧 tag 在未推送前本地删除），**v0.7.4 现指向 `041df5e`**。被发布代码 = `041df5e`。
- 代码复核：`docs/relay/RELEASE_0.7.4_K3_CODE_REVIEW.md`，四轮，R1 NEEDS_FIX（P1 2 / P2 3）→ R2（P2 1）→ R3（P2 1）→ **R4 READY（P0 0 / P1 0 / P2 0）**。R4 之后对包内的改动只有三处非功能性文本：`index.js` / `package.json` / README 中英版本号 0.7.3 → 0.7.4；CHANGELOG 恢复空 `[Unreleased]` 并把 `[Unreleased]` 改为 `[0.7.4] - 2026-12-17`；`src/protocol.js` 第 32 行注释 `five` → `six`。无逻辑改动。
- 版本一致性：`package.json` 0.7.4 = `index.js` `version` 0.7.4 = CHANGELOG 最新发布标题 `[0.7.4] - 2026-12-17` = README 中英安装行 `@0.7.4`（`node -e "import('./index.js').then(m=>console.log(m.version))"` → 0.7.4；`scripts/check.mjs` package 步骤 PASS）。
- 插件**尚未**在本机重载到 0.7.4：profile 以 `link:` 指向本仓库，运行中的 DSH 仍是 0.7.3 代码（CHANGELOG 升级注意已写明需重启或重新加载）。

## 2. 发布包（`npm pack --ignore-scripts`，`npm_config_cache=/tmp/dsh-npm-cache`）

- dry-run（`--json`）：`entryCount` 26，packed **254,858** 字节，unpacked 851,254 字节；npm shasum（sha1）`785d9f8dd22be21f2a7a6421f4ec00c91cc8a03c`；integrity `sha512-9dYneU/9ImA6uzES8Hm3KonktAwvkdBItz/QDDlHBMp8bK65hegUAsJg8eGj3+Q6oTworHA3rcRPiqWG+Nw8YA==`。
- 实际 tarball `joypatmos-dsh-session-relay-0.7.4.tgz`：254,858 字节，sha256 `ae645c65639997ea51c94c02d3de9fb6977906eb8c410854725399bcd92fa123`，sha1 `785d9f8dd22be21f2a7a6421f4ec00c91cc8a03c`（与 dry-run 一致）。
- 文件清单与 0.7.3 **完全相同**（26 个）：`CHANGELOG.md` `LICENSE` `README.en.md` `README.md` `THIRD_PARTY_NOTICES.md` `client.js` `cordis.patch.yml` `docs/DETAIL.md` `icon.svg` `index.js` `locale/en.json` `locale/zh.json` `package.json` + `src/*.js` 13 个。不含 `docs/relay/`、`test/`、`scripts/`、`.github/`。
- 发布包 hygiene：解包后 26 个文件（含 `icon.svg`）用仓库 `scripts/check.mjs` 的 `scanText` 逐文件扫描 → **0 findings**。另行 `grep -rE` 完整 `session-<uuid>` 与宿主用户目录路径 → 0 matches。
- 无 install lifecycle 脚本（`preinstall` / `install` / `postinstall` 均 []）；scripts 仅 `test` / `check` / `prepack` / `sample-backfill`。
- **为什么 `--ignore-scripts`**：`prepack` = `npm run check`，其 tests 步与 hygiene 步各有一条既有基线失败——8 条宿主路径发现全部落在未跟踪、受审批 sha 绑定的交接材料（`HANDOFF_20261215_1100_a2e8b608*` 5 条 / `HANDOFF_20261215_1218_5adb3e6d*` 3 条）。这些文件不在 `files` 里、不进包。与 0.7.2 / 0.7.3 发布包复核认可的同一证据型例外。`check` 其余步骤实跑：syntax PASS（15 文件）、package PASS（0 problems）、tests 410 / 409 pass / 1 fail（即上述 hygiene 断言）。本文件与 notes 不含宿主路径字面量，发布记录提交后 tracked tree 的 hygiene 仍只有这 8 条未跟踪发现（CI 的干净 checkout 上为 0 条）。

## 3. 鉴权与远端

- `npm whoami` → `joypatmos`（exit 0）；`~/.npmrc` 存在 registry token 行（值未打印）；registry `https://registry.npmjs.org/`。
- `git remote origin` = `https://github.com/joypatmos/dsh-session-relay.git`；远端 tag 最新 v0.7.3，`origin/main` = `743ade2`。
- CI：`.github/workflows/ci.yml` on push main（push 后会跑）。

## 4. 待执行（按序；每步失败即停）

1. ~~提交修复 + 重打 tag~~ **已执行**：修复提交 `041df5e`，`v0.7.4` 已指向它（annotated，SSH 签名）。再提交发布记录（本文件 + `RELEASE_0.7.4_NOTES.md` + `RELEASE_0.7.4_PUBLISH_K3_REVIEW.md`）：`docs: 0.7.4 publish record — prep, release notes, K3 publish review`。
2. `git push origin main`（3 个未推送提交：`b32eb27` + `041df5e` + 发布记录）与 `git push origin v0.7.4`（指向 `041df5e`）。
3. `npm publish --access public --ignore-scripts`（在 HEAD = 发布记录提交上执行；tarball 内容与 §2 一致——发布记录与修复提交之后的文档都不在 `files` 里，不影响包）。
4. profile 安装：profile 以 `link:` 指向本仓库，`plugin_manager` 对 `session-relay` 禁用再启用（HMR evict 后重新 import），让运行中的 DSH 加载 0.7.4；以 `relay_status` / health 的 `version` = 0.7.4 为准。若 `application` 返回 `restart-required`，报告并提示用户重启 DSH。

## 4.1 发布后核验（每步都记录实测输出）

- `git ls-remote --tags origin 'v0.7.4*'`：peeled 行 `v0.7.4^{}` = 修复提交的完整 SHA；`git ls-remote --heads origin main` = 发布记录提交 SHA。
- `curl -s https://registry.npmjs.org/@joypatmos/dsh-session-relay`：`dist-tags.latest` = 0.7.4；`…/0.7.4` 的 `dist.shasum` = `785d9f8dd22be21f2a7a6421f4ec00c91cc8a03c`、`dist.fileCount` = 26、`dist.integrity` = 上述 sha512（直接打 registry 端点，不用带缓存的 `npm view`）。
- `gh run list --workflow ci.yml --commit <main SHA> --json headSha,status,conclusion,url --limit 3`：conclusion success。
- 本机：`curl -s <gui>/api/dsh-session-relay/health` 的 `version` = 0.7.4；`relay_status` 可用。

## 5. 阻塞项

- 无硬阻塞。
