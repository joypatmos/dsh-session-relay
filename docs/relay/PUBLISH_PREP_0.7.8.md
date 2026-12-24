# PUBLISH PREP 0.7.8 — 发布包预检与执行记录（2026-12-24）

本版发布、打 tag、`npm publish`、发布后核验与线上重挂载均已由 lead 实测完成（时间均为 2026-12-24，+08）。本文件照 0.7.7 格式记录事实与执行结果，作为 `ccf2f60` 之后的独立文档提交入库（不移动已推送的 `v0.7.8` tag）。文中不出现任何 token 值、凭据或完整 session id。

## 1. 代码与复核状态

- **release 提交**：`ccf2f60`（完整 sha `ccf2f6067a4543a0194b64a1d8e369f4541d8877`），提交信息：
  `fix: the bootstrap approval gate binds the reviewer to the enabled chain (reviewers.enforce, on by default) — a relay sealed with a review by the executor model is refused the auto-grant (0.7.8; DeepSeek review R1 CHANGES_REQUESTED → R2 READY → R3 READY)`。
  共 **21 个文件**（18 个修改 + 3 个新增复核回执）；`package.json` 与 `index.js` 的 version 均为 `0.7.8`；`README.md` / `README.en.md` 安装示例为 `@0.7.8`；`CHANGELOG.md` 为 `[0.7.8] - 2026-12-24`（`[Unreleased]` 留空）。
- **提交前门禁**：`npm run check` 全绿——syntax 15 files / tests 22 files（523 pass）/ package 0 problems / hygiene 154 text files, 0 findings / OK。
- **代码复核**：复核方均为 `ollama/deepseek-v4.1-flash:1214`（只读复核），三轮结果与回执 sha256（本机 `shasum -a 256` 实测）如下：

  | 轮次 | 回执文件 | 结论 | 问题计数（P0 / P1 / P2） | 回执 sha256 |
  | --- | --- | --- | --- | --- |
  | R1 | `docs/relay/REVIEWER_CHAIN_GATE_0.7.8_DS_REVIEW.md` | `CHANGES_REQUESTED` | 1 / 3 / 4 | `facde3c0bdf2ad98bd488b6ee08ca77f4a58564b6d35765a85bea9694b1b7aa3` |
  | R2 | `docs/relay/REVIEWER_CHAIN_GATE_0.7.8_DS_REVIEW_R2.md` | `READY` | 0 / 0 / 4 | `35a6b93a7ca978eb528972bcd09831fab6b9f187f29966ca85d3b571033793a3` |
  | R3 | `docs/relay/REVIEWER_CHAIN_GATE_0.7.8_DS_REVIEW_R3.md` | `READY` | 0 / 0 / 2 | `1156f39b2b5121b2a1ce0253b8d31b6588b3b8ffe912d2bb15888acceb9c610b` |

  注：R2 / R3 文末 yaml 机器块写了 `reviewer` / `verdict` / `p0` / `p1`（未单列 `p2` 键），P2 计数以回执正文与复核汇总为准。
  - **R1 P0-1**（审批写裸模型名时，回执显式写出的链外 / 已禁用账号复核方不过链）由 K3.2 Flash 修复：回执终审块 `reviewer:` 也过链核对，新增 `review-reviewer-not-in-chain` 拒绝码；同轮 P1（统一 `parseReviewerName`、门禁通知随 `enforce` 且列已启用候选、链核对只管授予不管 `isBootstrapSession` 识别）与 P2 一并修复。
  - R2 `READY` 后由 K3.2 Flash 收尾 P2-1（多因并存时优先展示链码与链提示）与 P2-2（补齐 P1-3 裁决两面用例），R3 复核 `READY`。

- **已知遗留（本轮不修，`CHANGELOG.md` 已列）**：
  - **R2 P2-3**：库函数（`checkApproval` / `checkBinding` / `evaluateBootstrap` / `verifyBootstrap`）被直接调用并传候选数组或空对象 `{}` 作为 `reviewers` 时会静默跳过链核对；生产路径均传校验过的 `cfg.reviewers` 对象，不受影响。
  - **R2 P2-4**：候选 `id` 精确匹配优先于忽略大小写的 provider/model 匹配，仅大小写不同的候选（如 `a/m` 启用与 `a/M` 禁用）可能让禁用候选遮蔽启用候选；未发现误放行。
  - **R3 P2-A**：`REASON_LIMIT` 在链优先排序之前截断原因列表，≥9 条原因并存时回执侧链码可能被丢掉（不改变拒绝结果，只影响极端封包的提示完整性）。
  - **R3 P2-B**：P2-2 面 2 用例重挂时使用 `enforce:false`，未直接覆盖 `enforce:true` 重挂回归面；R3 探针已证实 `enforce:true` 重挂行为正确。

## 2. 门禁与发布包

- `npm run check`：提交前 syntax 15 files / tests 22 files（523 pass）/ package 0 problems / hygiene 154 text files, 0 findings / OK；`npm publish` 时 `prepack` 触发的 `npm run check` 亦全绿（未加 `--ignore-scripts`）。
- `npm pack --dry-run`：**26 文件**，packed size **353.6 kB**。
- 发布包范围：`package.json` 的 `files` 不含 `test/`、`scripts/`、`docs/relay/`，这些目录不进发布包（发布后真实安装已复核无泄漏，见 §4.1 第 5 步）。
- 发布后 registry 记录的 `dist.unpackedSize` 为 **1,141,161** 字节，`dist.fileCount` 为 **26**。

## 3. 鉴权与远端

- **git 远端与 tag**：`git push origin main` 成功（`4718234..ccf2f60 main -> main`）；annotated tag `v0.7.8` 已推送，远端 `refs/tags/v0.7.8` = `142082c1a552f8e94d73df5cfe2eb9cd5a32f968`，解引用 `^{}` = `ccf2f6067a4543a0194b64a1d8e369f4541d8877`。
- **npm 鉴权过程**（`~/.npmrc` 原配置已备份为 `~/.npmrc.bak.20261224-publish`；全程未把 token 值写入本文档）：
  1. `~/.npmrc` 原 token 已失效：`npm whoami` 返回 401。
  2. 用户提供的第一个 token：`npm whoami` 仍返回 401，`npm publish` 的 PUT 返回 E404（无该包发布权限）——**该次尝试未发布任何内容**。
  3. 用户提供的第二个 token：`npm whoami` = `joypatmos`，随后用该身份完成 `npm publish`。
- **凭据泄露面提醒**：上述两个 token 都曾出现在会话记录里，发布后必须在 npmjs.com 撤销（见 §5 / §6）。

## 4. 待执行

本版所有发布与重挂载步骤均已执行完毕，无剩余待执行项。按序 1–7 的实测记录见 §4.1。

## 4.1 执行记录（2026-12-24，+08）

1. **release 提交**：`ccf2f60`（21 个文件：18 修改 + 3 新增复核回执；`package.json` / `index.js` version `0.7.8`，README 中英安装示例 `@0.7.8`，CHANGELOG `[0.7.8] - 2026-12-24`）。提交前 `npm run check` 全绿（syntax 15 / tests 22 files 523 pass / package 0 problems / hygiene 154 files 0 findings / OK）。
2. **`git push origin main`**：输出 `4718234..ccf2f60 main -> main`，远端 `main` 更新到 `ccf2f60`。
3. **annotated tag 与推送**：`git tag -a v0.7.8 ccf2f60 -m "0.7.8 — reviewer-chain approval gate (reviewers.enforce)"` → `git push origin v0.7.8`。远端 `refs/tags/v0.7.8` = `142082c1a552f8e94d73df5cfe2eb9cd5a32f968`，解引用 `^{}` = `ccf2f6067a4543a0194b64a1d8e369f4541d8877`（与 `ccf2f60` 提交一致）。
4. **`npm publish --access public`**：先处理鉴权（旧 `~/.npmrc` token `whoami` 401 → 备份为 `~/.npmrc.bak.20261224-publish` → 第一个 token `whoami` 401、publish PUT E404 未发出任何版本 → 第二个 token `whoami` = `joypatmos`），随后 `npm publish --access public` 成功（`prepack` 的 `npm run check` 全绿，未加 `--ignore-scripts`）：
   - 输出 `+ @joypatmos/dsh-session-relay@0.7.8`；
   - shasum `b9ec1889aae8a7a06ed223e2e0b3ccb51a549f7a`；
   - integrity `sha512-cbyCEmxoDF3YT[...]0BL8n+hPtREoA==`（npm 输出截断显示，完整值以 registry 元数据为准）；
   - 26 文件，packed size 353.6 kB；registry `dist.unpackedSize` = 1,141,161。
5. **发布后核验**：
   - `npm view` 与直打 registry 一致：`dist-tags.latest` = `0.7.8`；`dist.shasum`（`b9ec1889aae8a7a06ed223e2e0b3ccb51a549f7a`）与 `dist.fileCount`（`26`）均与本地 publish 输出一致。
   - 干净临时目录真实安装 `npm install @joypatmos/dsh-session-relay@0.7.8 --ignore-scripts` 成功：装到的 `package.json` version 为 `0.7.8`，`index.js` 含 `export const version = '0.7.8'`，`index.js` 与 `src/handoff-gate.js` 含链门禁代码；包内共 26 文件，无 `test/` / `scripts/` 泄漏。
6. **线上重挂载与分工固化**（发布前约 21:3x 完成重挂载，经 profile 软链加载与 `ccf2f60` 相同的仓库代码）：
   - profile 的 `include:session-relay` 先禁用再启用后：
     - `relay_reviewers(action=list)` → `enforce: true`；kimi-a / kimi-b / kimi-c 的 `k3.2-flash` 均 `enabled: false`，`ollama/deepseek-v4.1-flash:1214` `enabled: true`。
     - `relay_worker(action=list)` → `enabled: true`，候选为 kimi-a / kimi-b / kimi-c 的 `k3.2-flash`（effort high）。
   - 用最终代码对 2026-12-23 的真实审批（`docs/relay/HANDOFF_20261223_2240_session-9db56b9c.md.approval.json`，`reviewer: k3.2-flash`）做 dry-run（`relay_handoff_check`）→ **DENY**，两条原因 `approval-reviewer-disabled` 与 `review-reviewer-not-in-chain`，末尾列出「已启用候选：ollama/deepseek-v4.1-flash:1214」。同一份审批在 0.7.7 下为 GRANT——证明复核方链门禁已在线上代码生效。
   - **分工配置落盘**：profile `cordis.patch.yml` 的 `session-relay.config.worker` 已配好（改前备份 `cordis.patch.yml.bak.worker-k32.20261224-210443`）：worker = kimi-a / kimi-b / kimi-c 的 `k3.2-flash`（effort high，已开启）；reviewer = `ollama/deepseek-v4.1-flash:1214`（`enforce: true`）。用户裁决 R46 原话：「k3.2-flash干活，ollama/deepseek复核」「别忘了。k3.2干活，deepseek复核」。
7. **发布记录**：本文件（`docs/relay/PUBLISH_PREP_0.7.8.md`）作为 `ccf2f60` 之后的独立文档提交由 lead 入库；已推送的 `v0.7.8` tag 不移动。

**关联项目同步（`the-problem-of-pain-v2-ds`，R46）**：由 K3.2 Flash 实施、DeepSeek 两轮复核（R1 `CHANGES_REQUESTED` → R2 `READY`）完成以下改动：`SESSION_RELAY_POLICY` 升至 v1.6.0、`ACCOUNT_DISPATCH_POLICY` 升至 v3.7.0（handoff 复核方改为 DeepSeek）；`tools/session_relay.py` 只放行 `deepseek-v4.1-flash:1214`；R46 落盘件已生成。该项目尚未封版，剩余 lead 待办见 §6。

## 5. 阻塞项

- **发布与重挂载阻塞项**：无。GitHub Release 用户未提，本次不做（与 0.7.4–0.7.7 一致）。
- **必须跟进的安全待办（非发布阻塞）**：本次用过的两个 token 都曾出现在会话记录里，必须尽快在 npmjs.com 撤销；本地 `~/.npmrc.bak.20261224-publish` 备份文件含旧配置，注意勿外泄、清理时一并妥善处理。

## 6. 发布后提醒（交用户 / 新会话）

- **立即撤销两个 token**：到 npmjs.com 撤销本次用过的两个 npm token（包括已成功发布的第二个 token——它同样出现在会话记录中），不要让会话记录里的 token 继续有效；撤销后若还需本地发布，重新签发并仅写入 `~/.npmrc`，不要贴进会话或文档。
- **旧项目（`the-problem-of-pain-v2-ds`）封版待办**：R46 的政策 / 工具改动已由 K3.2 Flash 实施并经 DeepSeek 复核到 R2 `READY`，但该项目 lead 仍需完成**封版提交**（注意把 R45 的阈值文本同步一并纳入提交）。另该项目 `pick --role kimi` 当前对 kimi-a 报 **7d 窗口样本缺失**（fail-closed，拒派而非误派），需先按该项目口径补齐 / 恢复 7d 窗口样本再派工。
- **首次线上真实拒绝的观察点**：目前线上链门禁的证据来自重挂载后的 `relay_reviewers` / `relay_worker` 读取与 dry-run（dry-run 不写台账）。下一次旧项目接力若仍按旧会话记忆派 K3.2 Flash 复核（审批写裸 `k3.2-flash`），预期线上门禁真实拒绝（0.7.7 下会放行）——观察台账是否出现 `handoff_seen{gate:'deny', code:'approval-reviewer-disabled'}`，且没有对应的 `bootstrap_grant`；随后让该项目改用 `ollama/deepseek-v4.1-flash:1214` 复核并重新 approve。
