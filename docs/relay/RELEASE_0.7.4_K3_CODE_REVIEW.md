# Release 0.7.4 K3.1-pro 代码复核记录（R1 → R4）

- 日期：2026-12-17
- 被审对象：工作树未提交改动（基于 HEAD `743ade2`，0.7.3 发布记录）
- 复核方：`kimi-a/k3.1-pro`，effort `high`，只读子代理（`relay_reviewers(action=pick)` 选定）
- 终审结论：**R4 READY，P0 0 / P1 0 / P2 0**
- 事故会话：`session-283997e5…`（the-problem-of-pain-v2，0.7.3 线上）
- 本会话 lead 路由：`智谱-glm-b/glm-5.4`（effort high）；实现由 lead 在本会话完成（worker 角色关闭，A/B 账号当日均反复撞 5 小时上限，未另开实施子代理消耗配额）

## 根因（一句话）

上一任 lead 手工起草的 bootstrap 投递，marker 写成 `【DSH RELAY BOOTSTRAP · relay-…】`（配置是 `[DSH-RELAY-BOOTSTRAP]`），handoff 绑定写成散文 `` `path.md`（sha256 `…` ``（gate 只认 `交接文件：` / `handoff sha256：` 标签）→ `isBootstrapSession()` 恒 false → `agent/request-error` 直接 `next()` → 六个回合全以 429 RATE_LIMIT 终止，每次靠用户手动「继续」；台账 `failovers: 0`。审批策略 ask→never 与此无关：该会话的 danger-full-access 来自工作区路径规则（`workspace_grant`），卡点在 bootstrap 判定而非审批。

## 四轮结论

| 轮次 | verdict | P0 / P1 / P2 | 发现 | 处置 |
|---|---|---|---|---|
| R1 | NEEDS_FIX | 0 / 2 / 3 | P1-1 标签存在性被「成功匹配」替代；P1-2 batch 内自定义 marker 失效（预存，本次统一入口时暴露）；P2-1 多散文绑定取第一个；P2-2 ALT 无边界前缀；P2-3 relayId 来源与版本号表述 | 五条全部修复并各加回归 |
| R2 | NEEDS_FIX | 0 / 0 / 1 | R2-1 README 中英漏写「提示词结尾」可为 ALT 分隔 | 已补；R1 五项逐条确认关闭；真实 prompt 恰 1 处散文绑定、收紧后仍 grant |
| R3 | NEEDS_FIX | 0 / 0 / 1 | R3-1 `test/failover.test.mjs` 两行行首残留字面 `+`（lead 的 edit 残留） | 已清除；R2-1 与两个补强（U+3000、backfill 自定义 batch）逐条确认关闭 |
| R4 | READY | 0 / 0 / 0 | 无新发现 | — |

## 复核方独立验证过的事实

- 安全边界未放宽：自动提权仍要求 `source.kind === 'schedule'`；`isBootstrapSession` 仍要求 schedule 来源 + marker + `verifyBootstrap !== null`；真实 prompt 把摘要换成另一个 64 位 hex → `deny`；文件 sha / 审批记录 / 回执校验无绕过。「放宽的只是写法，不是证据」成立。
- 真实 prompt 回放：`isBootstrapPrompt` → true；`bootstrapInfo` → `{ sha: 0bc4e706…, handoff: docs/relay/HANDOFF_20261217_0930_a4b98b47.md }`；`evaluateBootstrap` → **grant**（reviewer `kimi-a/k3.1-pro`、READY、relayId 取自审批记录）。
- R1 反例逐个复跑：65 / 63 位标签、非 hex 标签、空标签、单独路径标签与合法散文并存 → null；自定义 marker 在 batch 第二项被挑出；诱饵在前 / 同一绑定两次 → null；`BOOTSTRAP-FORGED` / `BOOTSTRAPPING` → false；U+3000 → true；U+20000（astral）→ false。
- 兼容性：单条 `reminder_prompt_json` 路径与旧 `trimStart().startsWith(marker)` 完全等价；`scheduledPrompt` 第二参数有默认值。
- 全量：`npm test` 410 tests / 9 suites / 409 pass / 1 fail（`test/packaging.test.mjs` hygiene 预存基线，8 条发现全在未跟踪旧交接材料；tracked diff 未触碰）。`git diff --check` 无输出。

## 文件 sha256（R4 所审终态）

| 文件 | sha256 |
| --- | --- |
| `index.js` | `c23c8d4f49c0e8a499511bdc7186d8794bc66a1dcdf768cf57743d56b875de4d` |
| `src/protocol.js` | `b75ff2658ba1fc51aa919d206fcec435bd2850ef475417eac7def30244075a48` |
| `src/backfill.js` | `e0e46868ebeca283681aaee6742da485d4c7235b5ead218eed4ee370cb9b0454` |
| `test/failover.test.mjs` | `062e3bd1d79d2a891fe61672744cc856e581488f5a4076fee03c270829a02da0` |
| `test/handoff-gate.test.mjs` | `70b4767530f60b891253a2abb70f8ece37fe80a31fa87043c17cae21641c5b2e` |
| `test/backfill.test.mjs` | `82d0ab94ff21147ed082d160b242e8f1492597d1dae6f5e8f5e98bc5df8e6c36` |
| `test/helpers.mjs` | `07c1b6ca16f4e12aba1a9f6e1f68072f1ecf05cc7e7d0e305ed17574a60dc7bf` |
| `CHANGELOG.md` | `1b514511efb7c14cd46efb1fcb2ac1fbd417e779eaa676f420baa73f2fb14ba8` |
| `README.md` | `6f7f6d89906249f6cdfd9413ad46d5ffed42b85596ea81632b2dc49d295d9cc7` |
| `README.en.md` | `84a207c65df3c5d3a5f56c604e8de85401a78d69431e366033bf287da812bf8c` |

（`CHANGELOG.md` 的哈希在本记录写入后因补 R4 结论再变一次；以提交时为准。）

## 升级注意

- 修复上线（重新加载插件 / 重启 DSH）后，事故会话**在下一次 429 时**才会被认作 bootstrap 会话并进入故障转移或额度窗口订时；插件不会主动对闲置会话重放。要让会话立刻继续，仍需一次用户输入或排程唤醒。
- 回填（`bootstrap_seen`）对新拼写同样生效，历史会话的统计会随下次回填补上。
- 发布（`git push` / `git tag` / `npm publish` / 版本号升至 0.7.4）按政策 §6 另行请示用户。
