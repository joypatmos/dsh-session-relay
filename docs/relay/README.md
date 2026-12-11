# 接力材料

本目录记录会话接力的交接、复核回执与发布凭据。只读留档，**不随 npm 包发布**（`package.json` 的 `files`
白名单不含 `docs/relay/`）。

| 位置 | 内容 |
| --- | --- |
| `RELEASE_0.2.1_K3_REVIEW.md` | 0.2.1 发布增量的 K3.1 Pro 复核回执（READY，P0=0） |
| `archive/` | 已收口的交接材料：HANDOFF、审批记录、K3 复核回执 |

## 归档规则

一次接力收口（已提交、已验收、无未决项）后，把该次 `HANDOFF_*.md` 及其 `.approval.json`、`_K3_REVIEW.md`
移入 `archive/`。只移动路径，**文件内容与 sha256 保持原样**；审批记录里写的仍是归档前的原始路径。

归档不影响台账：交接扫描在 `<root>/docs` 下递归（目录深度 ≤ 4），归档子目录里的 `HANDOFF_*.md`
仍会被发现并按原规则计数。
