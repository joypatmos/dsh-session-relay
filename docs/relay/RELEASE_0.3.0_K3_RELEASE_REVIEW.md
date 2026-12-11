# 0.3.0 发布 — K3.1 Pro 复核回执

- 复核对象：`d2c89f4`（`a9d71e5` 之上的发布文案更正提交），tag `v0.3.0`
- 复核方：Kimi A · K3.1 Pro（`kimi-a/k3.1-pro`），独立只读子代理；未修改、暂存、提交、
  打 tag、推送或创建 Release，未重启宿主。
- 日期：2026-12-11 14:2x–14:3x +0800
- 发布方式：**私有仓库发布**——`origin`（`joypatmos/dsh-session-relay`）当前为 `PRIVATE`，
  发布 = 签名 tag + 推送 + 该仓库内的 Release（仅协作者可见）。是否转为 public 由仓库所有者另行决定。

## 第 1 轮：NEEDS_FIX（1 P0 / 6 P1）

- 实际复跑 `npm run check`：syntax 12 files、tests 245/245、package 0 problems、hygiene 62 files / 0 findings。
- `npm pack --dry-run --json --ignore-scripts`：23 个文件，含 `src/handoff-gate.js` 与全部运行时资源，
  不含 tests / scripts / fixtures / `docs/PLAN.md`。
- P0：发布计划声称仓库为 public，但 `gh repo view` 实际返回 `PRIVATE`——计划与事实矛盾。
  修正为明确的私有发布计划（不改变可见性），不再声称公开发布。
- P1：发布说明缺「流程一致性 ≠ 复核质量」警示；回执条件写作「```yaml 块」而实现接受任意 info string；
  `SECURITY.md` 支持策略自相矛盾；本回执对未提交项数量引用不准确（handoff 写「4 M + 2 ??」、
  首轮 handoff 回执写「4 M＋3 ??」，实测 4 M + 5 ?? = 9 项）；误称 mid-read mutation P1 已闭合；
  README 中「0.2.0 为常量」措辞易被误读为 0.3.0 已可配置。

## 修复（提交 `d2c89f4`，5 个文件）

- 发布说明新增 `## 安全说明`：门禁证明流程一致性，不证明复核质量；再次写明旧审批升级后不再自动提权。
- 回执条件统一为「最后一个带 `verdict:` 的 fenced 代码块（约定用 `yaml`）」。
- `SECURITY.md`：功能修复只针对最新版本，安全修复覆盖最新版本与上一 minor（0.2.x），与矩阵一致。
- 复核记录分列 handoff / 首轮回执的错误数量，并给出实测 4 M + 5 ?? = 9 项。
- 明确 mid-read mutation 确定性测试仍是未覆盖项（`readBounded` 已直接覆盖 descriptor 身份替换与
  `O_NOFOLLOW`），不以身份用例冒充闭合。
- README 中英改为「当前版本仍为常量，不可配置」。

## 第 2 轮：READY（P0: 0）

- 复核方确认 HEAD `d2c89f4`、工作树干净、较 `origin/main`（`2440276`）ahead 2、可 fast-forward；
  三处版本仍为 0.3.0；`a9d71e5..d2c89f4` 恰为所述 5 个文件。
- 复跑 `npm run check`：tests 245/245、package 0 problems、hygiene 62 files / 0 findings、`OK`；
  检查后工作树未变化。pack 仍为 23 个文件。
- 复核方确认私有 GitHub Release 是有效发布方式；计划与事实一致后 P0 闭合，
  `safe_to_publish: yes`（仅限私有发布计划）。
- 保留 1 个已接受的 P1：mid-read mutation 的确定性测试缺口（无注入点），后续可加 fault-injection 测试。
- 复核方确认发布说明已与现实一致（verdict 措辞、安全警示、breaking change、245/245 数字）。

## 发布结果

- 签名 tag：`v0.3.0` → `d2c89f4`（SSH ED25519，`git tag -v` Good signature）。
- 远端：`main` = `d2c89f4`，`refs/tags/v0.3.0` 已推送。
- GitHub Release：`dsh-session-relay 0.3.0 — bootstrap approval gate`，draft=false、prerelease=false。
- 仓库可见性未改动（仍为 PRIVATE）。

```yaml
verdict: READY
p0: 0
```
