# 发布复核回执：0.7.6（ollama/deepseek-v4.1-flash:1214，只读）

> 被审：release 候选 `5add418`（`eacefef..HEAD` 恰 4 个提交：569a477 → 796fefb → 8f2e6c5 → 5add418），对照 `docs/relay/PUBLISH_PREP_0.7.6.md` 与 `docs/relay/RELEASE_0.7.6_NOTES.md`。

## 第 1 轮 — READY（P0=0，P1=0，P2=0，P3=2）

核验通过（复核方实测）：
- 版本一致：`package.json` / `index.js` 0.7.6，README 两处 `@0.7.6`，无残留 `@0.7.5` 安装行；CHANGELOG 空 `[Unreleased]` + `[0.7.6] - 2026-12-24`；`package.json` 相对 `eacefef` 只改版本行。
- 门禁：`npm test` 489/489；`npm run check` syntax 15 / tests 22 / package 0 / hygiene 148 文件 0 findings / OK。
- 发布包：`npm pack --dry-run --ignore-scripts` 26 文件 / 328,489 字节，无 `test/` 或 `test/vendor`；解包逐文件 `scanText` 0 findings，`/Users/`、完整 session UUID、`_authToken`、`BEGIN PRIVATE KEY` 兜底 grep 0；sha256 `cd256199…` 与预检清单一致。
- 事实清单：提交链与 sha、复核记录（R1 CHANGES_REQUESTED → R4 READY）、线上状态（`engine:true, engines:1, realm:'preset', lastError:null`，台账 `armed{pre-step, preset}` 07:54:01，无 `lost`）、npm latest 0.7.5、`npm whoami` joypatmos 均属实。
- 说明与代码一致：(a)/(b)/(c) 解析顺序与 realm 名、prepend 钩子、`detail` 字段、`compaction_guard` 状态/触发/原因、计数口径、规则第 5 条措辞；升级注意属实（到线必须 handoff、`detail.inject` 在默认 DSH 下为 `pending`、需重挂载、安装命令 `@0.7.6`）；「第一次真实拦截尚未发生」与台账一致（`compaction_blocked` 全局为 0）。
- 升级回退：`engines.dsh >=0.2.2-rc.5`，`agentPresets` 缺失时 try/catch 落到 (b)/(c)，不抛错。
- 两份新文档 hygiene 0 findings。

| 级别 | 发现 | lead 处置 |
| --- | --- | --- |
| P3 | README.md:190 / README.en.md:224-225 / DETAIL.md:9,65 称已就位时每步核对实例并写 `lost{service-replaced'}`——代码只对宿主平面做（R3/R4 P2-2/P3-5） | **采纳**。三处限定为「宿主平面」，并写明 preset 域重载时新实例下一步被包装、旧记录到卸载才释放、不写 `lost` 行 |
| P3 | `PUBLISH_PREP_0.7.6.md:45` 的「P2×2 + P3×3」与 notes「已知遗留」三条不一致（R4 回执为 P2 2 / P3 4） | **采纳**。notes 补齐为 P2×2 + P3×3 并指向 handoff §3 与回执 |

```yaml
verdict: READY
p0: 0
p1: 0
p2: 0
commit: 5add418
reviewer: ollama/deepseek-v4.1-flash:1214
```

P3 修正为纯文档改动（README.md / README.en.md / docs/DETAIL.md / RELEASE_0.7.6_NOTES.md / PUBLISH_PREP_0.7.6.md），不改代码与 `package.json`，在 `5add418` 之上追加一个提交；发布包内只有 README/DETAIL 的措辞变化，功能与复核结论不变。
