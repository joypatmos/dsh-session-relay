# Release 0.7.2 独立发布包复核回执（2026-12-17）

- 复核方：Kimi K3.1 Pro（`kimi-a/k3.1-pro`），effort high；只读复核。
- 被审 HEAD：`c593594`（完整提交 `c5935944d0f2212032f100bab57bd763fb94634c`）。工作树 tracked diff 与 staged diff 均为空；未执行 git add/commit/tag/push、npm publish 或任何 profile 操作。
- 总结：**CHANGES_REQUESTED**。P0 = 0，P1 = 2，P2 = 1。tarball 本身的内容、哈希与 hygiene 均通过；发布前必须修正 release notes 的两处表述，并保留 npm 鉴权阻塞，不能绕过。

## 绑定输入

| 输入 | 实测 sha256 | 结果 |
|---|---|---|
| `docs/relay/PUBLISH_PREP_0.7.2.md` | `12da8410e07d94209d6b5fc5e15a614993dffea4d5a6f6e0f19e27171aac6ac6` | 匹配 |
| `docs/relay/RELEASE_0.7.2_NOTES.md` | `b469723cc52617155614ae8402d8742b77d6d4726cb0e8966362d020d9de5d12` | 匹配 |
| `CHANGELOG.md` | `f94d7e119cf4a085c20ebf6445ce9b6a4cc752759ec6d0c70ce13198302140f3` | 匹配 |
| `package.json` | `6fed4b990bf66386e737bd69ac41df3f5c490f7fb3898a84b7716116f0a2da5d` | 匹配 |

另核对 `index.js` 工作树及 HEAD 内容 sha256 均为 `3635203a99e49726b34310dc9c42ff8c39f3e5d929ab56968874e90f89fb53ae`，与代码复核记录一致。

## §A — Tarball 内容、大小与发布物 hygiene

实跑 `npm_config_cache=/tmp/dsh-npm-cache npm pack --dry-run --json --ignore-scripts`，随后实际 `npm pack --ignore-scripts --pack-destination <临时目录>` 并解包：

- dry-run：`entryCount = 26`，packed **236,219 bytes**，unpacked **801,352 bytes**；文件名 `joypatmos-dsh-session-relay-0.7.2.tgz`。
- 文件清单与 prep §2 完全一致：13 个根/文档/locale 条目加 13 个 `src/*.js`，无缺失、无额外文件。`docs/relay/`、`test/`、`scripts/`、`.github/` 均为 0 个条目。
- 实际 tarball sha256：**`d58e286dc8b492301fd36112840e352c147b50c062418a7a21140237b742ad0a`**，与绑定值一致；npm 自身 shasum 为 `cc98cb70e973680583752d4c20e809b4ec2741ba`。
- 对解包后的 26 个文件逐一调用仓库 `scanText` / `listFiles` / `machineHomePattern`，并按要求内联 bare-literal 文件正则：**0 findings**。
- 对解包内容检索完整 session UUID 形态与宿主用户目录路径：均 **0 matches**。未发现泄漏、错包或不应发布的审计/测试材料。

## §B — `--ignore-scripts`  rationale 与可接受性

实跑 `node scripts/check.mjs`（exit 1）及精确的 `npm test`：

- syntax **PASS，15 files**；package **PASS，0 problems**。
- `npm test`：**381 tests / 9 suites / 380 pass / 1 fail**，0 cancelled / 0 skipped / 0 todo。`node scripts/check.mjs` 的 tests 步因此 FAIL，唯一测试失败是既有 packaging hygiene 断言。
- hygiene：**129 text files scanned，8 findings**，全部是两组未跟踪 handoff/review 材料中的宿主路径：`HANDOFF_20261215_1100_a2e8b608*` 5 条、`HANDOFF_20261215_1218_5adb3e6d*` 3 条。没有新增或其他位置的 finding；这些文件均不在 tarball。
- `package.json` 的 scripts 只有 `test`、`check`、`prepack`、`sample-backfill`；没有 `preinstall` / `install` / `postinstall`。`prepack` 仅为 `npm run check`，不生成发布文件。

**明确立场：本次使用 `--ignore-scripts` 可接受（ACCEPTABLE），不是 P0/P1。** 理由是失败仅限未跟踪且明确不进入包的交接材料；我已独立对实际将发布的 tarball 完成精确清单、字节数、sha256、解包后 scanner 和敏感形态检查，且 prepack 没有构建/生成副作用。因此跳过它不会改变包内容，也不会跳过安装方 lifecycle 脚本。这是一次有证据的例外，不应成为常规绕过测试的做法；后续应清理或隔离基线材料，使正常 `npm run check` 恢复全绿。不得用此理由绕过 npm 鉴权或发布陈旧凭据。

## §C — 版本一致性

- `package.json:3` = **0.7.2**；`index.js:66` 的 `export const version` = **0.7.2**；`CHANGELOG.md:8` 最新发布标题 = **[0.7.2]**。
- `README.md:231` 与 `README.en.md:260` 的 npm 安装行均为 `@joypatmos/dsh-session-relay@0.7.2`。
- `CHANGELOG.md:6-8` 的 `[Unreleased]` 为空。历史 0.7.1 / 0.7.0 段中的旧安装版本属于历史记录，未发现当前安装指引残留旧版本。
- 例外是 release notes 的新增功能归因标签，见 **P1-1**；它不是 package/version 字段不一致，但会误导发布内容的时间线。

## §D — Release notes 准确性与外部事实

逐项对照 `CHANGELOG.md` 的 0.7.0 / 0.7.1 / 0.7.2 段、当前代码和代码复核记录：

- 0.7.2 环形故障转移、`meta.wrap`、目录可见性跳过、`maxFailovers` 上限：有对应记录；focused `node --test test/failover.test.mjs` 实跑 **37 / 37 pass / 0 fail**。
- 0.7.1 自动续跑、`failover_resume`、Unicode provider：对应 CHANGELOG 0.7.1 段，术语与 `agent.whenIdle()` / `followup()` / `relay-meta` 代码用法一致。
- 0.7.0 三张卡片探测、`POST /probe-routes`、只读目录语义：对应 CHANGELOG 0.7.0 段；中文术语与代码/UI 一致。
- `gh release list --limit 5` 实跑首行为 **0.6.0**，所以“上一个 GitHub Release 是 0.6.0”准确。
- npm registry 实跑版本集合为 `0.0.0-stage, 0.4.2, 0.4.3, 0.4.4, 0.4.5, 0.5.0, 0.6.0, 0.7.0`，`dist-tags.latest = 0.7.0`；没有 0.7.1，所以“0.7.1 未单独发 npm”准确。
- notes 的 381 / 380 / 1 与本次 `npm test` 完全一致；发布包 26 文件 / 236,219 bytes 与 §A 一致。变异验证数字可追溯到 CHANGELOG 与已有代码复核记录，本次只读复核未改写源码重做变异。
- 发现两处需要修正的过度概括/版本归因，见 **P1-1、P1-2**；除此之外未发现无法追溯的功能宣称。

## §E — Pending steps、tag/push 与 GitHub Release

- `git cat-file -t v0.7.1` = `tag`，且对象含签名；prep 使用 `git tag -a v0.7.2 ...` 创建 annotated tag，类型正确。应在 HEAD `c593594` 上创建，发布后核对其 peeled commit。
- `git ls-remote --tags origin` 显示远端 0.7.x 目前只有 v0.7.0；本地 v0.7.1 尚未推送。`origin/main..HEAD` 恰为 `b9cc47f`、`60df68a`、`86c6096`、`c593594` 四个提交。prep 的 main + v0.7.1 + v0.7.2 push 范围正确，历史 v0.4.5 不属于本次范围。
- `gh release create v0.7.2 --title ... --notes-file docs/relay/RELEASE_0.7.2_NOTES.md` 的 tag、title、notes-file 组合正确。`gh release create --help` 明确 `--latest` 默认按日期和版本自动决定，因此**不缺必需的 `--latest`**；如需显式策略可附加，但不是本次阻断项。
- prep 规定每步失败即停，故 npm 鉴权未恢复时不应继续创建 GitHub Release。若人工改变顺序、先公开 Release 而 npm 延迟，则应暂缓 Release 或在页面明确标注 npm 暂不可用；按当前顺序成功 publish 后，永久 notes 不必记录这项 transient blocker。
- **P2-1**：§3 在 `gh release create` 后没有 post-publish 核验。建议补 `npm view @joypatmos/dsh-session-relay version dist-tags`、`gh release view v0.7.2 --json tagName,name,url,isLatest`，并核对远端 v0.7.2 peeled commit 与发布 HEAD；这是流程补强，不改变当前 tarball 结论。

## §F — 两份新文档 hygiene

对 `docs/relay/PUBLISH_PREP_0.7.2.md` 与 `docs/relay/RELEASE_0.7.2_NOTES.md` 分别使用仓库 scanner 实跑：各 **0 findings**。另行检索宿主用户目录路径和完整 session UUID：两份均 **0 matches**。绑定 sha 在审查前后保持一致；未触碰既有未跟踪 handoff 文档。

## §G — npm 鉴权 blocker

- 实跑 `npm_config_cache=/tmp/dsh-npm-cache npm whoami`：exit 1，registry 返回 **E401 / 401 Unauthorized**。`NPM_TOKEN`、`NODE_AUTH_TOKEN` 均不存在，仓库 `.npmrc` 不存在。
- prep §4 正确要求用户重新 `npm login` 或提供新的 granular access token 后再重试；没有建议用 stale token publish，也没有要求 agent 编辑用户级 npm 凭据文件。本次未执行 publish、未读取或修改凭据文件。
- 因此全量发布当前仍有真实外部阻塞：tag/push 计划可审，但 npm publish 与依赖其成功的 GitHub Release 必须等待用户恢复鉴权。

## Findings

### P0

无。实际 tarball 无泄漏、清单正确、hash 匹配，未发现必须立即废弃发布物的问题。

### P1

1. **P1-1 — `docs/relay/RELEASE_0.7.2_NOTES.md:14`：勾选框被标为“0.7.1+”，与提交/CHANGELOG 时间线不符。** `v0.7.1` 的 CHANGELOG 没有该功能；`60df68a` 是 v0.7.1 之后的提交，且该提交仍把勾选框放在 `[Unreleased]`，最终由 0.7.2 段收录。当前标签会让读者误以为 v0.7.1 已含此 UI。**修法：**改为“**0.7.2 「额度耗尽自动切换」勾选框**”（或明确写“随 0.7.2 发布”），并重新计算 notes 绑定 sha。
2. **P1-2 — `docs/relay/RELEASE_0.7.2_NOTES.md:7`：对“永不重选刚失败的那条（含同 provider/model 换 id 重复项）”作了无条件承诺。** `index.js:1116-1137` 只有在 `failedModel !== null` 时才按 provider + model 排除；model 不可知时走 provider fallback，不能对同 provider 多 model 的所有情形保证该绝对命题。CHANGELOG 0.7.2 已有“model 已知时”限定，notes 丢失了它。**修法：**补为“model 已知时永不重选刚失败的 provider + model（含换 id 重复项）；model 不可知时保留 provider fallback 并记录相应 meta”，或采用等价的明确限定；重新计算 notes 绑定 sha。

### P2

1. **P2-1 — `docs/relay/PUBLISH_PREP_0.7.2.md:20-25`：缺少发布后的 registry / Release / tag 结果核验。** 按 §E 建议补只读验证命令与 peeled-commit 对照；不阻塞 tarball，但应在发布流程中补齐。

代码复核既有的 recently-failed cooldown P2 已在 CHANGELOG Backlog 中跟踪，不属于本次发布包新增 finding，也未计入上面的 P2 数量。

## Verified OK

- 四个绑定输入 sha、HEAD、`index.js` 内容均匹配；无 tracked/staged 漂移。
- dry-run 与实际 pack 均为 26 文件、236,219 packed bytes、801,352 unpacked bytes；实际 tarball sha256 精确匹配。
- 包内 scanner 0 findings，敏感路径与完整 session 标识检索均为 0；排除目录均未进入包。
- syntax 15 PASS、package 0 problems；完整测试 381 / 380 / 1，failover 37 / 37；仓库 hygiene 恰好 8 条已知未跟踪材料 findings。
- 版本字段、README 安装命令、空 `[Unreleased]`、GitHub 上一 Release、npm 版本集合及 latest 均已实跑/核对。
- `--ignore-scripts` 在本次已验证 artifact 上可接受；npm 401 blocker 真实存在且 prep 的凭据处理建议安全。
- 除本回执外未写仓库文件；未修改任何 handoff、源码、测试、配置或 git 历史。

```yaml
verdict: CHANGES_REQUESTED
p0: 0
p1: 2
p2: 1
reviewer: kimi-a/k3.1-pro
effort: high
reviewed_head: c593594
tarball_sha256: d58e286dc8b492301fd36112840e352c147b50c062418a7a21140237b742ad0a
prep_sha256: 12da8410e07d94209d6b5fc5e15a614993dffea4d5a6f6e0f19e27171aac6ac6
notes_sha256: b469723cc52617155614ae8402d8742b77d6d4726cb0e8966362d020d9de5d12
```

## R2

- R2 终审：**READY**，P0 = 0，P1 = 0，P2 = 2；本节及末尾 YAML 取代 R1 的终审状态。HEAD 仍为 `c593594`，tracked/staged diff 均为空。
- 新绑定 sha 均匹配：`PUBLISH_PREP_0.7.2.md` = `102b2aa24869c369ba8325e863f1ce7e39f0d7c3f38dac38c1b7b95ab01cf60f`，`RELEASE_0.7.2_NOTES.md` = `6c3396e071f116dadef8463586e4cb84c1d662da90beccef5e4e3b3ba7cb344b`。CHANGELOG 与 package.json sha 未变。
- 重新实际 pack：tarball sha256 仍为 `d58e286dc8b492301fd36112840e352c147b50c062418a7a21140237b742ad0a`；26 文件、236,219 packed / 801,352 unpacked bytes 不变。两份修订文档仍不进包。

### R2 逐项复核

1. **P1-1 已关闭。** `RELEASE_0.7.2_NOTES.md:14` 现在明确写“0.7.2 「额度耗尽自动切换」勾选框”，与 `60df68a` 在 v0.7.1 之后、最终归入 0.7.2 的事实一致。
2. **P1-2 已关闭。** `RELEASE_0.7.2_NOTES.md:7` 现在限定为失败 model 已知时按 provider + model 排除，并说明 model 不可知时的 provider 首个候选回退与 `fromModelKnown: false`；这与 `index.js:1116-1137` 及 CHANGELOG 一致，没有恢复无条件的“永不重选”承诺。字段路径若需更精确可写 `meta.fromModelKnown`，但当前 shorthand 不构成新的语义错误。
3. **P2-1 部分关闭。** prep 已新增 §3.1，覆盖远端 refs、npm metadata、Release body 与 CI 的方向正确；但新增命令仍有下列两个可执行性/覆盖范围问题，见 R2 Findings。它们不改变 tarball 或 release notes 的内容结论。
4. 两份修订文档分别重跑仓库 scanner：各 **0 findings**；完整 session UUID 与宿主用户目录路径均 **0 matches**。npm metadata 字段 `dist.shasum` / `dist.fileCount` 已用现有发布版本只读验证存在，且本地 tarball 对应值为 `cc98cb70…` / 26。
5. `gh release view --json tagName,body` 可用；`gh release list --limit 1` 的 `Latest` 标记可用于 latest 核验。`gh run list --workflow ci.yml --commit <完整提交> --json headSha,workflowName,status,conclusion,url` 已对既有提交实测返回对应 CI run，证明该修正形式有效。

### R2 Findings

#### P0 / P1

P0：无。P1：无；R1 的两个 P1 均已修复并复核通过。

#### P2

1. **R2-P2-1 — `docs/relay/PUBLISH_PREP_0.7.2.md:31`：`gh release view ... --json tagName,isLatest,body` 在当前 gh CLI 不可执行。** 实跑同一形式对现有 release 返回 exit 1：`Unknown JSON field: "isLatest"`；`gh release view --help` 的 JSON 字段列表也没有该字段。**修法：**改为 `gh release view v0.7.2 --json tagName,body`，再用 `gh release list --limit 1` 确认首行标记 `Latest`（或查询 latest-release API）；不要继续使用不支持的 `isLatest` 字段。
2. **R2-P2-2 — `docs/relay/PUBLISH_PREP_0.7.2.md:29,32`：部分核验命令的覆盖范围不足。** `'v0.7.2*'` 只会列出 v0.7.2 的 tag/peeled 行，不能证明同段要求的 v0.7.1 peeled commit；应另加 `'v0.7.1*'` 或分别执行。`gh run list --limit 3` 没有 workflow/commit 过滤，默认表格也不显示 `headSha`，因此不能可靠证明 ci.yml 对 c593594 的结论。**修法：**使用 `gh run list --workflow ci.yml --commit <c593594 的完整 SHA> --json headSha,workflowName,status,conclusion,url --limit 3`，并断言 `headSha`、`workflowName=CI`、`status=completed`、`conclusion=success`。这些属于发布后核验 runbook 的 P2 修正，不影响已验证的 artifact；执行 §3.1 前应先修正命令。

### R2 Verified OK

- 两个 P1 的修法准确、完整，未引入新的过宽宣称；版本归因与代码/CHANGELOG 时间线一致。
- 新 prep/notes 绑定 sha 全部匹配，hygiene 均为 0；实际重打包 hash 与 R1 完全相同。
- `npm view ... version dist-tags --json`、`npm view ... dist.shasum dist.fileCount` 的字段方向正确；本地 tarball 的 npm shasum 与文件数已核对。
- annotated tag 的 peeled 行形式、`gh release` 可用字段、CI workflow/commit 过滤形式均已用只读命令核实。
- R2 未写任何仓库文件（除本回执追加内容），未执行 git 历史操作、publish 或凭据修改；npm 401 blocker 仍然真实存在。

```yaml
verdict: READY
p0: 0
p1: 0
p2: 2
reviewer: kimi-a/k3.1-pro
effort: high
reviewed_head: c593594
round: 2
tarball_sha256: d58e286dc8b492301fd36112840e352c147b50c062418a7a21140237b742ad0a
prep_sha256: 102b2aa24869c369ba8325e863f1ce7e39f0d7c3f38dac38c1b7b95ab01cf60f
notes_sha256: 6c3396e071f116dadef8463586e4cb84c1d662da90beccef5e4e3b3ba7cb344b
```
