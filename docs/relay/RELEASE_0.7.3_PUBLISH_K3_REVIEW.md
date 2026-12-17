# Release 0.7.3 独立发布包复核回执（2026-12-17）

- 复核方：Kimi K3.1 Pro（`kimi-a/k3.1-pro`），effort high；只读复核。
- 被审 HEAD：`4c8db8e`（完整提交 `4c8db8ec80df56f2b2ff5aafe775d8fd48ecf0ea`）；`origin/main` = `fe0bd6455eea093d52942f85f8bf006b49618660`，`origin/main..HEAD` 恰为 1 个提交。
- tracked diff 与 staged diff 均为空；未执行 git add/commit/tag/push、npm publish 或任何 profile / 凭据修改。
- 总结：**CHANGES_REQUESTED**。P0 = 0，P1 = 2，P2 = 0。实际 tarball 的内容、哈希与 hygiene 全部通过；发布前必须修正 GitHub Release notes 的一处接管守卫过宽表述和一处变异探针数字过claim。

## 绑定输入

| 输入 | 实测 sha256 | 结果 |
|---|---|---|
| `docs/relay/PUBLISH_PREP_0.7.3.md` | `a67a7a7a6e9103beee8de11a2b7b1ca606843e7e712fbd45e95330be08dcd7df` | 匹配 |
| `docs/relay/RELEASE_0.7.3_NOTES.md` | `c4cb4dae5269608367242258e5599a2399cc1a5cbb106ab798d572c53bb3c871` | 匹配 |
| `CHANGELOG.md` | `95ff65bc7ea7b5bae92114e37910432a46cc8d63e2d3be611632572c816b7ead` | 匹配 |
| `package.json` | `8216f8e84b3f973aa5934bc8c590005b6f700e6600f6fed8afb0a2187d419afc` | 匹配 |

另核对工作树与 HEAD 的 `index.js` sha256 均为 `1d971cacc4ea7cba0cedc206e4f9d3dd9cbe3dedc481f7f2dce1ef7f776bf340`，与代码复核 R7 一致。

## §A — Tarball 内容、哈希与发布物 hygiene

实跑 `npm_config_cache=/tmp/dsh-npm-cache npm pack --dry-run --json --ignore-scripts`，随后实际 `npm pack --ignore-scripts --pack-destination <临时目录>` 并解包：

- dry-run：`entryCount = 26`，packed **249,782 bytes**，unpacked **838,532 bytes**；npm shasum / sha1 = **`c8417b49c37c6502568b526a7ff5d33a9f201d6f`**，与 prep §2 一致。
- 实际 tarball sha256 = **`0d0b2ec2bc886daf02343f1861df92c73031cae2360c7db74866099a8f6aabe9`**，sha1 同样为 `c8417b49c37c6502568b526a7ff5d33a9f201d6f`，实际文件大小为 **249,782 bytes**。
- 解包后 `listFiles` 得 **26 个文件**；与 prep §2 的 13 个根/文档/locale 条目加 13 个 `src/*.js` 精确比较，`FILE_LIST_EXACT=true`，`MISSING=[]`、`EXTRA=[]`。
- `docs/relay/`、`test/`、`scripts/`、`.github/` 的包内条目均为 **0**。
- 对解包后的 26 个文本文件逐一调用仓库 `scanText` / `listFiles` / `machineHomePattern`，并内联指定 `BARE_LITERAL_FILE` 正则：**0 findings**。完整 `session-<uuid>` 形态与宿主用户目录路径另行检索均为 **0 matches**。
- 解包后的 `package.json` 没有 `preinstall` / `install` / `postinstall`；install lifecycle 列表为 `[]`。仓库 scripts 仅为 `test` / `check` / `prepack` / `sample-backfill`。

## §B — `--ignore-scripts` rationale 与明确立场

实跑 `node scripts/check.mjs`，exit 1，结果精确为：

- syntax **PASS，15 files**。
- tests **FAIL**：404 tests / 9 suites / **403 pass / 1 fail**，0 cancelled / 0 skipped / 0 todo；唯一失败是 `test/packaging.test.mjs` 的仓库 hygiene 断言。
- package **PASS，0 problems**。
- hygiene **FAIL**：133 text files scanned，**8 findings**。其中 `HANDOFF_20261215_1100_a2e8b608*` 5 条、`HANDOFF_20261215_1218_5adb3e6d*` 3 条，全部是未跟踪交接/review 材料中的 host-path；没有其他 finding，这些文件均不在 tarball。

**明确立场：本次对已验证 artifact 使用 `--ignore-scripts` 可接受（ACCEPTABLE），不构成 P0/P1。** `prepack` 仅为 `npm run check`，没有构建或生成发布文件的副作用；失败范围已独立复现并精确限定于不进包的未跟踪材料，且实际 tarball 已通过精确清单、字节数、双重哈希、解包 scanner 与敏感形态检查。这与 0.7.2 发布包复核接受的证据型例外相同，不应变成常规绕过测试的做法；后续仍应清理或隔离基线材料，使正常 check 恢复全绿。该例外绝不能用于绕过 npm 鉴权或使用 stale token 发布。

## §C — 版本一致性

- `package.json:3` = **0.7.3**；`index.js:66` 的 `export const version` = **0.7.3**；`CHANGELOG.md:8` 最新发布标题 = **[0.7.3]**。
- `README.md:231` 与 `README.en.md:260` 的 npm 安装行均为 `@joypatmos/dsh-session-relay@0.7.3`；release notes 安装行也为 0.7.3。
- `CHANGELOG.md:6-8` 的 `[Unreleased]` 为空。历史段落中的 0.7.2 及更早安装命令属于历史记录，未发现当前安装指引残留 0.7.2。
- package 静态检查已实跑 PASS，版本字段、最新 CHANGELOG heading、包名、exports、files、patch、locale、icon 均一致。

## §D — Release notes 对照 CHANGELOG、代码与测试

### 可追溯且通过的部分

- 额度类 codes 与消息关键词、进程内跨会话关闭窗口、结构化 `retryAfter` / 墙上时钟 / 相对提示、24h parse horizon、最早 reset + **30s**、最长 **8h**，均可在 `CHANGELOG.md:12-14`、`src/protocol.js:128-163` 与 `index.js:70-72,1451-1556` 追溯。
- `failover_scheduled` 的 `at` / `resetAt` / `waitMs` / `rearmed` / `seq` / `exhausted` / `fromProvider` / `fromModel`，以及 `failover_resume` 的 `trigger: timer`、不计切换次数，均有代码和测试对应。
- 到点按当前 Lead 链重解析、删除/禁用目标不选、当前 effort 生效、重查 `maxFailovers`，对应 `index.js:1611-1634` 与 R1/R2 回归。
- 更早 reset 提前订时、更晚不动、并列链首优先、当前失败路由须严格更早才等待；scheduled resumes 每会话每挂载受 `maxFailovers` 限制，均有 CHANGELOG 与 focused tests 对应。
- 用户停止取消（含 fired 后仍等待 `whenIdle()` 的路径）、generation 防旧回调、backfill 以同 key 记 `failover_resume`、resync 不清订时、dispose 清理、remount re-arm，均与 R2–R7 记录及当前实现一致。
- 代码复核七轮及 R1 `CHANGES_REQUESTED`（P0 2 / P1 3 / P2 1）→ R7 `READY`（0 / 0 / 0）与回执一致。
- 实跑 focused suites：failover **59/59 pass**，client **72/72 pass**；完整套件 **404 / 403 / 1** 与 §B 一致。发布包 **26 文件 / 249,782 bytes / hygiene 0** 与 §A 一致。

### 未通过的部分

1. `RELEASE_0.7.3_NOTES.md:19` 的“切到任何其他路由均不切换、不续跑”遗漏了 target 例外，见 **P1-1**。
2. `RELEASE_0.7.3_NOTES.md:33` 的“变异探针 20 组全部被捕获”不受 CHANGELOG 或七轮回执支持：CHANGELOG 的清单逐项计数为 **18 组**，见 **P1-2**。

除上述两处外，未发现新的功能、meta 字段、测试或 tarball 数字过claim。本次未重做隔离变异，仅核对已有七轮证据、CHANGELOG 清单与当前 focused/full tests。

## §E — Pending steps、tag/push、GitHub Release 与发布后核验

- `git cat-file -t v0.7.1` 与 `git cat-file -t v0.7.2` 均为 `tag`；prep §3 使用 `git tag -a v0.7.3 ... 4c8db8e`，annotated tag 类型与目标提交正确。
- push 范围恰为 `main` 的 1 个提交与新 tag `v0.7.3`；未混入其它 tag 或提交。
- `gh release create v0.7.3 ... --notes-file docs/relay/RELEASE_0.7.3_NOTES.md --verify-tag` 的 tag/title/notes 组合正确。`gh release create --help` 实跑确认 `--verify-tag` 会要求远端 tag 已存在，符合先 push tag 再建 Release 的顺序。
- §3.1 已包含远端 main 与 annotated tag peeled commit、registry latest / shasum / fileCount、Release tag/body、Latest 标记和 CI 的核验。
- 0.7.2 R2 的两个 P2 修正均已落实：`gh release view v0.7.3 --json tagName,body` 不含不支持的 `isLatest`；`gh run list --workflow ci.yml --commit <完整 SHA> --json headSha,workflowName,status,conclusion,url --limit 3` 带 workflow/commit 过滤及所需字段。
- 除本回执指出的 notes 内容修正外，pending steps 未发现新的缺项。

## §F — 两份新文档 hygiene

对 `docs/relay/PUBLISH_PREP_0.7.3.md` 与 `docs/relay/RELEASE_0.7.3_NOTES.md` 分别使用仓库 scanner 实跑：各 **0 findings**。完整 session UUID 形态与宿主用户目录路径另行检索：两份均 **0 matches**。审查前后绑定 sha 保持不变；未触碰既有 handoff 或 policy 文档。

## §G — npm 鉴权 soft blocker

- 实跑 `npm_config_cache=/tmp/dsh-npm-cache npm whoami`：exit 1，registry 返回 **E401 / 401 Unauthorized**，外部鉴权阻断真实存在。
- prep §4 正确将其描述为无硬阻塞下的 soft blocker：步骤 1/2 的 tag/push 可独立进行；步骤 3 必须暂停，待用户重新 `npm login` 或更新 token。按 §3“每步失败即停”，依赖 publish 成功的步骤 4 也应等待。
- prep 没有要求复核方或 agent 编辑 `~/.npmrc`，仅说明用户自行恢复鉴权；也没有建议使用 stale token publish。本次未读取或修改凭据文件，未执行 publish。

## Findings

### P0

无。实际 tarball 无泄漏、清单与哈希正确，未发现必须废弃发布物的内容或包结构问题。

### P1

1. **P1-1 — `docs/relay/RELEASE_0.7.3_NOTES.md:19`：接管守卫被写成覆盖“任何其他路由”，与 target 的已接受边界冲突。** 当前实现 `index.js:1625-1634` 明确允许 current 匹配原始 `from` **或 target**；`CHANGELOG.md:29` 也明确记载“用户手工切到目标路由后，到点会再 select 一次（等价 no-op）并发续跑通知”。因此 notes 的无例外表述会错误承诺此时不切换、不续跑。**修法：**改为“用户中途切到原始失败路由与订时目标以外的任何路由（含链内第三条），到点不切换、不续跑并告警”，并在边界中保留“已在 target 时会 no-op select 且仍续跑”的说明；重新计算 notes 绑定 sha。
2. **P1-2 — `docs/relay/RELEASE_0.7.3_NOTES.md:33`：变异探针“20 组全部被捕获”失实。** `CHANGELOG.md:23` 实际只列出 **18 组**全部被捕获的汇总探针；七轮代码回执还记录过一次“恢复旧 clock cancel key”变异为 **55 pass / 0 fail**，不能支持“20 组全部”这一绝对宣称。**修法：**最小修正是改成“CHANGELOG 汇总的变异探针 **18 组**全部被捕获”；若要按七轮执行次数公布，则须如实区分总执行数、被捕获数及未捕获探针，不能笼统写 20/20。重新计算 notes 绑定 sha。

### P2

无。0.7.2 publish review 的 runbook P2 修正均已进入本次 prep；代码层面的 target no-op 边界已属既有 P2-accepted，本回执只要求 notes 不得与其矛盾，不重复计为新的代码 P2。

## Verified OK

- 四个绑定输入 sha、HEAD、`origin/main` 距离及 `index.js` R7 内容哈希均匹配；tracked/staged tree 干净。
- dry-run 与实际 pack 均为 26 文件、249,782 packed bytes；实际 sha256 与 sha1 精确匹配，解包清单无缺失/额外项。
- 包内 scanner 0 findings，完整 session 标识与宿主用户路径均 0；四类排除目录均未进包，无 install lifecycle。
- syntax 15 PASS、package 0 problems；完整测试 404 / 403 / 1，failover 59/59，client 72/72；仓库 hygiene 恰好 8 条已知未跟踪材料 findings。
- 版本字段、README 安装命令、空 `[Unreleased]`、annotated tag 形式、push 范围、`--verify-tag` 与全部发布后核验命令均已核对。
- `--ignore-scripts` 在本次已验证 artifact 上可接受；npm E401 soft blocker 真实存在，prep 的凭据处理安全。
- 除本回执外未写仓库文件；未修改源码、测试、配置、handoff、policy 或 git 历史，未执行发布。

```yaml
verdict: CHANGES_REQUESTED
p0: 0
p1: 2
p2: 0
reviewer: kimi-a/k3.1-pro
effort: high
reviewed_head: 4c8db8e
tarball_sha256: 0d0b2ec2bc886daf02343f1861df92c73031cae2360c7db74866099a8f6aabe9
prep_sha256: a67a7a7a6e9103beee8de11a2b7b1ca606843e7e712fbd45e95330be08dcd7df
notes_sha256: c4cb4dae5269608367242258e5599a2399cc1a5cbb106ab798d572c53bb3c871
```

## R2

- 日期：2026-12-17；被审 HEAD 仍为 `4c8db8e`。R2 终审：**READY**，P0 = 0，P1 = 0，P2 = 0；本节与末尾 YAML 取代 R1 的发布包终审状态。
- 新 `docs/relay/RELEASE_0.7.3_NOTES.md` sha256 = `5c2968097418e7be646314dcef5496f206bfd13be412fd068bb1423e89dc9105`，精确匹配。prep、CHANGELOG、package.json 的 sha256 均保持 R1 绑定值，tracked/staged diff 仍为空。
- **R1 P1-1 已关闭。** notes:19 现在明确要求到点 current 仍是原始失败路由或订时 target；切到其它任何路由（含链内第三条）会告警并放弃，且明确写出已在 target 时 no-op select 并续跑的边界。该表述与 `index.js:1625-1634`、持久化 `fromProvider/fromModel` 的 re-arm 路径及 `CHANGELOG.md:29` 一致，不再作无例外的接管承诺。
- **R1 P1-2 已关闭。** notes:33 改为 CHANGELOG 汇总的 **18 组**全部被对应用例捕获；逐项程序计数为 18 / 18。另列旧式时钟键变异 0 失败及其已接受状态，没有恢复“20 组全部捕获”的过claim。
- 修订后 notes 的 scanner 为 **0 findings**，完整 session UUID 形态与宿主用户目录路径均为 **0 matches**。没有新增过宽表述或发布包 finding。
- notes 不属于 npm files 清单；R1 已实跑验证的 tarball 仍为 26 文件、249,782 bytes，sha256 `0d0b2ec2bc886daf02343f1861df92c73031cae2360c7db74866099a8f6aabe9`，本次文档修订不改变 artifact。
- `--ignore-scripts` 的证据型例外立场不变：对已验证 tarball 可接受，不构成 P0/P1。R2 仅追加本回执，未执行发布、git 历史操作或凭据修改。

```yaml
verdict: READY
p0: 0
p1: 0
p2: 0
reviewer: kimi-a/k3.1-pro
effort: high
reviewed_head: 4c8db8e
round: 2
tarball_sha256: 0d0b2ec2bc886daf02343f1861df92c73031cae2360c7db74866099a8f6aabe9
prep_sha256: a67a7a7a6e9103beee8de11a2b7b1ca606843e7e712fbd45e95330be08dcd7df
notes_sha256: 5c2968097418e7be646314dcef5496f206bfd13be412fd068bb1423e89dc9105
```
