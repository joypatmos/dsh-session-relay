# Release 0.7.4 独立发布包复核记录（R1 → R2，2026-12-17）

- 复核方：Kimi K3.1 Pro（`kimi-a/k3.1-pro`），effort high；只读复核（`relay_reviewers(action=pick)` 选定）。
- 被审 HEAD（R2）：`041df5e42b6d4785481d9b5b08867af436187fa0`；`origin/main` = `743ade285f93ca3433ff032b10940db79fdf6a39`，`origin/main..HEAD` 恰 2 个提交（`b32eb27` 0.7.4 fix + `041df5e` 发布复核修复）。
- tag `v0.7.4`：annotated，`git tag -v` → Good "git" signature（ED25519），peeled = `041df5e…`。
- 终审结论：**R2 READY，P0 0 / P1 0 / P2 0**。
- 本会话 lead 路由：`智谱-glm-a/glm-5.4`（effort high）。

## 两轮结论

| 轮次 | verdict | P0 / P1 / P2 | 发现 | 处置 |
|---|---|---|---|---|
| R1 | CHANGES_REQUESTED | 0 / 1 / 3 | **P1-1** prep 写入字面宿主路径，提交后进 tracked tree 使 CI hygiene 新增 1 条失败；P2-1 包内文本文件数误写 25（实为 26，含 `icon.svg`）；P2-2 空 `[Unreleased]` 被删，偏离 0.7.2 / 0.7.3 惯例；P2-3 `src/protocol.js` 注释 `five` 应为 `six` | 四条全部修复；因 P2-2 / P2-3 改包内文件，重新 pack 并把未推送的 tag 重打到修复提交 `041df5e` |
| R2 | READY | 0 / 0 / 0 | 无新发现 | — |

## 复核方独立验证过的事实（R2）

- 绑定输入六项 sha256 全部精确匹配：`PUBLISH_PREP_0.7.4.md` `8f66dca1…8714`、`RELEASE_0.7.4_NOTES.md` `e1e717a1…3554`、`CHANGELOG.md` `007ca8b9…bdd8`、`package.json` `cd1d6c45…76b6`、`index.js` `8d568c08…b568`、`src/protocol.js` `4c5c373a…aa23`。
- `node scripts/check.mjs`：syntax PASS（15 文件）、package PASS（0 problems）、tests 410 / 409 pass / 1 fail、hygiene 137 files / **8 findings**——8 条全部为宿主路径、全部在未跟踪材料（`HANDOFF_20261215_1100_a2e8b608*` 5 条 / `HANDOFF_20261215_1218_5adb3e6d*` 3 条），与 `git ls-files --others --exclude-standard` 交叉核对 `allUntracked = true`。两份发布材料单独 `scanText` 0 findings。
- `b32eb27..041df5e`：2 files / 3 insertions / 1 deletion——CHANGELOG 只增空 `[Unreleased]` 两行，protocol.js 只改注释 `five → six`；无逻辑改动。
- Tarball 独立复现：entryCount **26**、packed **254,858**、unpacked 851,254；sha1 `785d9f8dd22be21f2a7a6421f4ec00c91cc8a03c`；sha256 `ae645c65639997ea51c94c02d3de9fb6977906eb8c410854725399bcd92fa123`；integrity `sha512-9dYneU/9ImA6uzES8Hm3KonktAwvkdBItz/QDDlHBMp8bK65hegUAsJg8eGj3+Q6oTworHA3rcRPiqWG+Nw8YA==`。解包 26 文件与仓库逐字节一致（`missing = extra = unequal = []`），`scanText` 0 findings，完整 session UUID 与宿主路径 0 matches，`docs/relay/` `test/` `scripts/` `.github/` 包内 0 条目，install lifecycle `[]`。
- `--ignore-scripts` 立场：对已完整验证的 artifact 仍属可接受的证据型例外（`prepack` 只跑检查、无构建副作用，失败范围精确限定于不进包的未跟踪材料）。
- 版本一致性：`package.json` = `index.js` version = CHANGELOG `[0.7.4] - 2026-12-17`（上有空 `[Unreleased]`）= README 中英 = notes 安装行，均 0.7.4。
- 与代码复核 R4 的关系：仅在内存中回退版本号 / `six→five` / README 安装行即精确得到 R4 记录的哈希；`src/backfill.js` 与四份测试文件哈希与 R4 直接一致——**R4 之后无逻辑漂移**。

## 发布包绑定（R2）

| 项 | 值 |
|---|---|
| tarball sha256 | `ae645c65639997ea51c94c02d3de9fb6977906eb8c410854725399bcd92fa123` |
| npm shasum（sha1） | `785d9f8dd22be21f2a7a6421f4ec00c91cc8a03c` |
| 文件数 / packed 字节 | 26 / 254,858 |

## 待执行（已由用户明确授权：git push、npm publish、profile 安装）

1. 提交发布记录（本文件 + prep + notes）。
2. `git push origin main`（3 个提交）与 `git push origin v0.7.4`。
3. `npm publish --access public --ignore-scripts`。
4. profile 重载：`plugin_manager` 对 `@joypatmos/dsh-session-relay`（`link:` 本仓库）禁用再启用，以 health `version` = 0.7.4 为准。

GitHub Release 用户未提，本次不做。
