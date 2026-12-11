# K3.1 Pro code review — 0.3.0 bootstrap approval gate

- 日期：2026-12-11
- 复核对象：0.3.0 的未提交代码增量（HEAD `2440276` 之上的 A1 审批门禁）
- 复核方：Kimi A · K3.1 Pro（`kimi-a/k3.1-pro`），只读子代理；未修改、暂存或提交文件，
  未重启宿主，未动插件/profile。目录可见仅表示模型已登记，额度/凭据未探测。
- 范围：`src/handoff-gate.js`（新增）、`index.js`、`src/protocol.js`、`test/handoff-gate.test.mjs`、
  `test/bootstrap.test.mjs`、`test/helpers.mjs` 的 diff，以及版本/文档一致性。
- 环境：`npm_config_cache=/tmp/dsh-npm-cache`（默认 `~/.npm` 属主 EPERM）。

## 第 1 轮：NEEDS_FIX（2 P0 / 5 P1）

- 实际复跑 `npm run check`：tests 240/240、package 0 problems、hygiene 61 files / 0 findings。
- P0-1 `parseReceiptVerdict` 的 fence 识别可被行内反引号 / 未配对开栏 / 嵌套 fence 欺骗，
  使更晚的 `NEEDS_FIX` 被吞掉、较早的 `READY` 成为「最后一块」→ 可错误提权。
- P0-2 `resolveFile` 校验后 `readBounded` 才 `open`，且无 `O_NOFOLLOW` 与打开后的身份复核：
  validate→open 之间把文件换成指向工作区外的 symlink（或特殊文件）可绕过路径边界。
- 前次 3 个 P0 中，legacy 迁移已闭合；终审一致性与路径/TOCTOU 未闭合（即上面两条）。
- P1：`verifyBootstrap` public shape 多了 `review`；回执 sha 断言自我比较；caps/symlink 负例不足；
  prompt sha 无右边界（65 hex 取前 64）；`docs/DETAIL.md` 未指向门禁模块、两处事件表漏写回执。

## 修复

- fence 改为逐行扫描：开栏须行首（≤3 空格、≥3 个同字符），反引号开栏的 info 不得含反引号，
  闭栏须同字符、不短于开栏、其后只有空白；未闭合块延伸到 EOF；仍取最后一个带 `verdict:` 的块。
  回归用例覆盖原绕过样例、行内 span、` ``` foo ``` `、4 反引号嵌套、CRLF、tilde、文本 `p0`、截断块。
- 打开规范路径并带 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`，`ELOOP`/`EMLINK` 映射为 `symlink`；
  `dev`/`ino` 必须等于校验时身份，否则 `changed`；读取后 size/mtime 复核保留。
- `verifyBootstrap` 恢复五字段 public shape（`review` 留在门禁内部 proof）。
- 回执断言改为独立计算的 `sha256(readFileSync(...))`；新增 approval/review 独立大小上限、
  指向工作区内部的 symlink、descriptor 身份替换与 `O_NOFOLLOW` 用例；prompt 摘要要求恰好 64 hex。
- 文档同步：`docs/DETAIL.md` 指向 `src/handoff-gate.js`；README/README.en 事件表写明回执绑定。

## 第 2 轮：READY（P0: 0）

- 实际复跑 `npm run check`：tests 244/244、package 0 problems、hygiene 61 files / 0 findings、`OK`；
  复核方独立重放此前三个 parser 攻击样例，均不再产生 false `READY`；65 位 hex prompt 返回 `null`。
- P0-1 已闭合：行级 fence 语义与回归用例均经独立复核。
- P0-2 已闭合：canonical 路径 + `O_NOFOLLOW` + `dev`/`ino` 身份核对使原攻击窗口 fail closed。
- 剩余 P1：mid-read mutation 的确定性测试仍缺（`readBounded` 直接单元测试覆盖了 descriptor 身份替换与
  `O_NOFOLLOW`，但没有在 `readSync` 中途改写文件的确定性用例）；CHANGELOG 测试数量过时。提交前已补
  descriptor 身份 / `O_NOFOLLOW` 用例，并更正 `bootstrap.test.mjs` 22 例、`handoff-gate.test.mjs` 7 例、
  全量 245/245；mid-read mutation 仍作为未覆盖项保留，不以身份用例冒充。
- 未提交项数量：handoff §4 写「4 个 M + 2 个 ??」，其复核回执写「4 M＋3 ??」，两者都不完整；
  封包时实测为 **4 M + 5 ?? = 9 项**（4 个实现/测试文件 + 2 个新增实现/测试文件 + handoff、回执、审批），
  以实测为准；不阻断接续。

## 说明

- 门禁证明的是流程一致性，不是复核质量：审批与回执由同一封包会话写入。
- 运行中宿主仍是 0.2.1，本轮新门禁未加载；0.3.0 发布需用户确认。

```yaml
verdict: READY
p0: 0
```
