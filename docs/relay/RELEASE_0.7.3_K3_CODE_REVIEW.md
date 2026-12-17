# Release 0.7.3 K3.1-pro 独立代码复核回执

- 日期：2026-12-17
- 被审 HEAD：`fe0bd64`
- 复核方：`kimi-a/k3.1-pro`，effort `high`
- 终审结论：`CHANGES_REQUESTED`
- 冻结后的 scope diff sha256：`695552431b34cb632ab2fccf123843e80e5092da661a84470201fcad01605d7b`
- 范围说明：审查期间 lead 对 §F 的 `relay-meta from=` 做了一处并发小修；按 lead 的明确指示，本回执绑定冻结后的新树。除下列 3 个文件的新哈希外，其余文件哈希未变。所有变异探针均在冻结树的 `/tmp` 隔离副本执行，未修改工作树源码。

## 文件 sha256（冻结后的审查绑定）

| 文件 | sha256 |
| --- | --- |
| `index.js` | `4a0af3a0e4a46aecc3290f78a2f71bcdb9db44de0376871b1ae87b6d454e523e` |
| `src/protocol.js` | `83348f2b4026a8b899c8ea0406cde2f610406a446c68366ae7606fadabd96e88` |
| `src/stats.js` | `83ba7ed92f9015e2ed036c063f98e11caf766992c19bd7a0575da5f376ce4b80` |
| `client.js` | `3a0b6f0cba98ea9830346ff1e6b5461bcaa44eaeadd72b92bdcbd73aaa4e3dd1` |
| `test/failover.test.mjs` | `bced003e7bd153d50132f87ba3cc3c09f438a10981d568b5cb6f44e98217dead` |
| `test/client.test.mjs` | `0ad55969f020891e7208817c00d7555dbe21039056d09a41cfcbeaa0afecb036` |
| `test/helpers.mjs` | `d254846c09681e6e08432da202790eac6bdb330dfb31b26aec0a01669e523d12` |
| `CHANGELOG.md` | `a5ce47042181a2c31b6a292b527fab278a8de8d7348792e5d50b010b2eb6c04a` |
| `README.md` | `b96e5c278e8a448e04f9513a817c990a5e8d14b3fe5b043f923ce298a0524df4` |
| `README.en.md` | `5e41512d71a88271cc085b1c7cfccc80a2c4b0192d99cbe8ab1cbb06b71eb2be` |
| `docs/DETAIL.md` | `12e76abd308715dc8eb9bf463a33df06b8a93c91c63ac1c9f8cd58ef028c6ba2` |
| `package.json` | `8216f8e84b3f973aa5934bc8c590005b6f700e6600f6fed8afb0a2187d419afc` |

## §A — Loop safety

**基本有界性成立，但被 P0 路由守卫问题阻断发布。**

- 每个 session 同时至多一个 `quotaResumeTimers` entry；新 timer 替换旧 timer 前先 `clearTimer`，回调触发时先 delete。
- 普通 failover 与 scheduled resume 分别受每 session、每 mount 的 `maxFailovers` 限制，因此同一 mount 最多各有该数量的 handover；窗口虚假恢复后再次失败会消耗已经有限的 scheduled-resume budget，不会形成无限 wake。
- 多 session 共享 `exhaustedRoutes` 不会共享或放大各自的 resume counter。provider 不在链内时会在 `rememberExhausted` 前 `next()`；同 provider 的链外 model 仍可能短期进入 map，但不会成为链内调度候选，且所有 entry 都有 `expiresAt` 并在读取时 prune，不构成持续增长的无界 timer 来源。
- remount 会重置内存 budget；只有外部 reload/remount 才能重置它，代码没有自我 remount 回路。
- 但 timer 到点所选路由可能已经不是用户/当前配置允许的路由，见 Findings 1、2。

## §B — Clock / timezone

**通过；设计边界可接受。**

- 墙上时钟按 host local zone 解析，与当前 Asia/Shanghai + 智谱 +08:00 的部署相符；`CHANGELOG.md` 已明确异地运行的风险。
- 60 秒过去时钟容差、24 小时 parse horizon、8 小时实际 wait cap 是三个不同层次，语义一致：10 小时后的 reset 可以被记住为关闭窗口，但不会订时等待。
- 对这种 10 小时窗口，`expiresAt = resetAt + 30s` 会让路由保持关闭而不安排 resume。它避免 wrap 反复撞击已知关闭账号；代价是当前会话在 8 小时 cap 外保持等待用户，而不是接近 8 小时后自动重新评估。符合本版“最长等 8 小时”的明确取舍，不另列 finding。
- DST/非本地 provider 墙钟仍属于部署输入风险；现有文档已提示，不阻塞本版。

## §C — Takeover guard correctness

**不通过：见 Findings 1（P0）。**

- 不重挂载时，当前路由既不是 `from` 也不是 target 会跳过并告警，直接接管守卫有效。
- 重挂载时 `from = currentRouteOf(agent)`，把用户已经选择的新路由重新定义为允许来源，破坏了上述保护；定向探针已复现。
- 用户手工切到 target 后再到点：现实现会再次 select target（近似 no-op）并发一条续跑通知。评级 **P2-accepted**：路由没有切错，且自动开启下一回合符合本功能目标；可在后续做幂等去重，但不单独计入待修 Findings。

## §D — Remount re-arm

**顺序与序号机制通过，接管来源不通过（Findings 1）。**

- `StatsStore.recent()` 从内存数组尾部向前读，确为 newest-first；`load()` 按 `at` 排序，ECMAScript stable sort 保持相同 `at` 的原始 append 顺序，因此使用位置而非时间戳判断 `moved` 不会因相等时间戳而随机翻转。
- `history.findIndex(...) < 0` 会跳过，事件被 rotation/50 条窗口排除时是 safe false negative。
- `seq = max(内存 pending seq, ledger seq) + 1`，重挂载与提前重订不会复用同一个 ledger key。
- 正常 Cordis 生命周期中 `ctx.effect(() => dispose)` 会释放旧 mount 并清 timer，两个 mount 不应共存； dispose 变异也有测试覆盖。
- 但 re-arm 不应从当前路由伪造 `from`，详见 Findings 1。

## §E — `whenIdle` interplay / 用户停止

**不通过：见 Findings 5（P1）。**

- idle 时 `followup()` 会立即唤醒下一回合；`whenIdle()` reject 时 notice 被 park，等待以后输入；promise 永不 settle 时不会反复 wake。
- 普通 failover 的 `resumeFailover` 会检查失败请求的 `signal.aborted`。timer 没有该 signal，`fireQuotaResume` 调用 `continueAfterFailover` 时也未提供等效的 session-stop 检查。
- 因而用户在订时期间停止了更晚的一次 turn，timer 仍可在 idle 后自动开启新 turn；这与既有“用户停止则不续跑”的安全语义不一致。

## §F — Notice / message / backfill

**meta 形状已修正；backfill 计数与正文语义仍不通过，见 Findings 4、6。**

- 冻结树已把 `buildQuotaResumeMessage` 的 `relay-meta from=` 固定为 provider-only；`index.js` 也传入 `from.provider`。`parseMeta` 将 `from` 当裸字符串，旧 slash 形状本身不会破坏 parser，但新形状与普通 failover 一致。
- 真正的问题在 backfill 的事件语义：timer notice 没有对应的 live `failover` 行，却以 `kind=failover` marker 被回填为一条新的 `failover`，使 session failover 计数在回填后增加，见 Findings 4。
- 正文把 `from` 描述成“限额已恢复”的路由，而真正恢复并被选择的是 target，见 Findings 6。

## §G — Tests / mutation probes

**既有测试全绿（除批准基线），要求的变异均被捕获；但新增定向问题均缺回归测试。**

- `recent()` 相同时间戳顺序稳定，没有发现相关 flaky 来源。
- `fakeTimers().advance()` 先统一扣减，再对快照中的 due timer 逐个 await；callback 内新 arm 的 timer 不在同一 pass 触发，语义合理。现有用例没有覆盖这种 nested arm，建议后续给 helper 补直接单元测试，但不单独列 release finding。
- 五组要求变异的结果精确为 6 / 1 / 2 / 1 / 1，详见“测试实跑结果”。
- Findings 1–5 都有独立定向探针或代码路径证据；修复时必须加入相应回归测试，而不能只依赖当前 45 条 failover 用例。

## §H — Docs / UI / hygiene

**除 Findings 4、6 所述一致性缺口外通过。**

- `package.json`、`index.js`、中英文 README 安装行、CHANGELOG 最新 heading 均为 `0.7.3`。
- CHANGELOG 的 390 / 389 / 1、45/45 及五组变异数量与实跑一致；24h parse、8h wait、30s buffer、每 mount budget、本地时区等说明与代码一致。
- 新增 ledger kind、`timer` trigger、筛选、tone 和中英文详情均有渲染测试；client hints 的中英文占位符与键集合一致。
- CHANGELOG 只使用截断的 `session-…` 示例，没有新增完整 session uuid。
- packaging hygiene 仍精确为批准的 8 条未跟踪交接材料 host-path 基线，没有新增 finding。

## Findings

1. **P0 — `index.js:1562-1564`、`index.js:1524-1527`：re-arm 用当前路由替换 `from`，使用户接管守卫失效。**  
   **问题与原因：** 用户等待期间手工切到链外（或另一条非 `from`/target 路由），随后 plugin remount；re-arm 把当时的 current 保存为新的 `from`。到点时 current 必然匹配这个伪造的 `from`，守卫不再跳过，timer 在用户明确改道后仍切到 target。定向探针得到 `rearmed timers: 1`，随后 selections 从 A 增至 B，尽管用户此前已切到 `user-x/other`。这违反“用户中途切到链外则不动”，属于 wrong route。  
   **具体修复：** 在 `failover_scheduled` ledger 中持久化原始 `from.provider/from.model`，re-arm 恢复该值，不得用 current 取代；到点同时要求 current 仍在当前 enabled chain 内，且匹配原始 `from` 或 target，否则告警、放弃、不计 resume。新增“手工切到链外 → remount → 到点不 select、不 followup”的回归测试，并覆盖切到第三条链内路由的接管。

2. **P0 — `index.js:1517-1534`：timer 到点不重校验当前 Lead 链，仍可选择已删除/禁用的旧路由。**  
   **问题与原因：** arm 时捕获的 `route` 对象直接传给 `model.select`。定向探针先安排 B，再保存只含 A 的 Lead 链；timer 仍存在，到点 selections 为 A、B，而当前 chain 只有 A。配置中的路由白名单因此被旧 timer 绕过；旧 effort 也会继续沿用。  
   **具体修复：** `fireQuotaResume` 在任何 select 前，按 provider/model 从当前 `enabledRoutes(get().lead)` 重新解析 target；找不到则告警并放弃，不计数、不续跑，找到则使用当前配置的 effort。顺便在到点重查当前 `maxFailovers` budget。新增删除、禁用、修改 effort 三类测试。

3. **P1 — `index.js:424-438`、`index.js:338-345`：关闭 autoBackfill 后的任意配置 resync 会静默取消 quota timer。**  
   **问题与原因：** `clearTimers()` 现在同时清 backfill 与 quota timers，而 `scheduleBackfillTimer()` 在 `stats.autoBackfill=false` 时调用它。`saveConfig()`、`resetConfig()`、volatile update 都会 resync，所以与额度恢复无关的设置保存也会取消等待；ledger 仍保留 scheduled 行，却只有下一次 remount 才可能恢复。定向探针显示 resync 前 `timers.size()=1`，后为 `0`。  
   **具体修复：** 拆分 `clearBackfillTimers()` 与 `clearQuotaResumeTimers()`；backfill scheduling 只能清前者，dispose 同时清两者。新增 autoBackfill=false 下 save/resync 后 timer 仍在且能到点续跑的测试。

4. **P1 — `src/protocol.js:348-360`、`src/backfill.js:146-174`、`src/stats.js:558-560`：timer notice 回填后伪增一次 failover。**  
   **问题与原因：** live timer resume 只写 `failover_resume`，明确“不计入切换次数”；但 notice 复用 failover marker/meta，backfill 无条件生成 `failover#<notice-id>`，`applyToSession` 因而增加 `session.failovers`。定向调用 `extractEvents(buildQuotaResumeMessage(...))` 实得 `kind: failover`、`origin: backfill`。live 与 backfill 的 KPI 语义不一致。  
   **具体修复：** 给 quota notice 加机器可读的 `resumeTrigger=timer`（保留 failover marker 供 inbox sweep），backfill 识别后生成同 id 的 `failover_resume`（provider/model 取 `meta.to`，trigger 为 timer），而不是 `failover`；这样还能与 live resume key 去重。若选择完全跳过，也必须证明不会丢历史。新增“live scheduled resume → forced backfill → failovers 不变、resume 不重复”的 roundtrip 测试。

5. **P1 — `index.js:1064-1069`、`index.js:1295-1296`、`index.js:1534`：timer 不感知等待期间的用户停止，可在 stop 后自动续跑。**  
   **问题与原因：** 唯一 abort 检查依赖普通失败请求的 signal；`agent/turn-stopping` 对 aborted payload 只是 return，不取消 quota wait。timer 到点后没有 signal 可查，idle 回调会直接 `followup`。用户停止最后一次 turn 并不等于授权插件数小时后重新打开 turn。  
   **具体修复：** 在 aborted turn-stopping 路径按 session 取消 pending quota wait，并写入 remount 也能识别的 cancel/invalidation 记录；re-arm 跳过该记录，fire 与 idle 回调再次检查取消状态。新增“订时 → 后续 turn 用户 stop → 到点及 remount 后均不续跑”的测试。

6. **P2 — `src/protocol.js:354-360`：正文把等待前失败的路由误述为“限额已恢复”的路由。**  
   **问题与原因：** A 最后失败、实际等待并切到 B 时，正文写“路由 A 的限额已恢复……下一步已切到 B”。恢复窗口和 code 来自 B，名称却来自 A，可能误导续跑模型登记错误的恢复原因；现有测试还把该错误文本固定下来。  
   **具体修复：** 正文改为“等待结束，已从 A 切到 B；B 声明的限额窗口已恢复”或等价表述，恢复分句必须指 target；`relay-meta from=` 继续保持 provider-only。更新测试，分别断言来源、恢复目标和等待时长。

## Verified OK

- 冻结后的 HEAD、scope diff 与 12 个文件 sha256 均重新核对一致。
- 最早 reset + 30s、8h wait cap、24h parse horizon、60s skew、无 reset 的 5 分钟 cooldown、相同 reset 的 chain-order/current 规避规则均按设计实现。
- 普通 wrap 不重选刚失败路由，跳过已知关闭窗口与未注册 provider；多模型 provider 按 provider/model 区分。
- 每 session 单 timer、每 mount 两组有限 budget、timer fire 后 delete、正常 dispose 清理与 ledger re-arm 的基本结构成立；未发现自主无限定时器回路。
- 直接（非 remount）用户接管守卫、agent 消失、workspace/subagent/enabled/autoFailover 检查存在。
- `parseResetAt` 的 structured seconds/decimal/HTTP-date、本地墙钟与相对时间解析均有测试；过去与超 horizon 输入被拒绝。
- 新 ledger event 的 normalize/sanitize、client 中英字典、筛选、tone、详情和 timer trigger 展示正常。
- 版本号、安装文档、CHANGELOG 测试数字及 8 条 packaging 基线一致。

## 测试实跑结果

- 冻结树 `npm test`：**390 tests / 9 suites / 389 pass / 1 fail / 0 cancelled / 0 skipped**；唯一失败是批准的 packaging hygiene 基线。
- `node --test test/failover.test.mjs`：**45 tests / 45 pass / 0 fail**。
- `node --test test/client.test.mjs`：**72 tests / 9 suites / 72 pass / 0 fail**。
- `node --test test/packaging.test.mjs`：**14 tests / 13 pass / 1 fail**；失败输出精确为既有 8 条 host-path 发现，位置全部在未跟踪 `docs/relay/HANDOFF_20261215_*` 材料。
- 定向行为探针：
  - 用户切到链外后 remount：timer 被 re-arm，到点仍 select target（Findings 1）。
  - 等待期间把 Lead 链改为只含 A：到点仍 select 已移除的 B（Findings 2）。
  - autoBackfill=false：配置 resync 使 timer 数从 1 变 0（Findings 3）。
  - quota notice 经 `extractEvents`：得到额外的 backfill `failover`（Findings 4）。
- 隔离变异探针（每次均运行完整 `test/failover.test.mjs`，45 tests）：

| 变异 | pass | fail | 结果 |
| --- | ---: | ---: | --- |
| 删除 `exhaustionOf(route)` skip | 39 | 6 | 捕获，符合声明 |
| 删除 takeover guard | 44 | 1 | 捕获，符合声明 |
| 删除 dispose 的 quota timer 清理 | 43 | 2 | 捕获，符合声明 |
| 删除 scheduled resume 的 `maxFailovers` bound | 44 | 1 | 捕获，符合声明 |
| 相同 reset 时改为偏好 current route | 44 | 1 | 捕获，符合声明 |

```yaml
verdict: CHANGES_REQUESTED
p0: 2
p1: 3
p2: 1
reviewer: kimi-a/k3.1-pro
effort: high
reviewed_head: fe0bd64
scope_diff_sha256: 695552431b34cb632ab2fccf123843e80e5092da661a84470201fcad01605d7b
index_js_sha256: 4a0af3a0e4a46aecc3290f78a2f71bcdb9db44de0376871b1ae87b6d454e523e
```

## R2

- 日期：2026-12-17；被审 HEAD 仍为 `fe0bd64`。
- 冻结 scope diff sha256：`648a2bd697a962f1fcb987e4d61dac6f4257608d878dbeef3f2973fe6922c9b1`。
- 本轮变更绑定：`index.js` `18ddf5b27ce0eaf7497f8da8ca6824d36f8ef2aae713e376d984eff6230f21af`；`src/protocol.js` `6afc81e1d794ca113517be8269a7614a1f6a3d3884d32ec8bb933c6304b83766`；`src/backfill.js` `66fd7ebea039601f8573b4b3fdb5be50d24ef4fce4424267c7a0ac307e344cfd`；`test/failover.test.mjs` `bc82e8452b8e11359bb49ce48f72b78b5983a2acdc1454dbbcb3eaf258677ab8`；`CHANGELOG.md` `7a0b52135019304386d3fa0cbacb8a52aab9f65e16c8c229b91bb97b3a9e6c44`。其余 R1 文件哈希复核不变。
- R2 结论：**CHANGES_REQUESTED**。六条主修路径均已落地，但定向审查新增 1 条 P0、1 条 P1，并确认文案/CHANGELOG 尚有 1 条 P2。

### R1 六条修复逐项复核

| R1 项 | R2 结果 | 核实情况 |
| --- | --- | --- |
| P0-1 remount 接管 | **部分通过** | `fromProvider/fromModel` 已持久化；手工切到链外后 remount，到点确实不 select、不 followup 并告警。但新 guard 只检查“仍在链内”，不再检查原始 `from`/target，人工切到第三条链内路由仍会被切走，见 R2-1。 |
| P0-2 当前链重校验 | **通过** | 到点按当前 enabled chain 重新解析 target，删除/禁用会放弃，当前 effort 生效，并重新检查 budget。 |
| P1-3 resync 清订时 | **通过** | backfill 与 quota timer 清理已拆分；autoBackfill=false 保存配置后 timer 仍在并能触发。 |
| P1-4 backfill 伪增 | **通过** | `resumeTrigger=timer` 被映射为同 id 的 `failover_resume`，普通通知仍为 `failover`，live/backfill key 可去重。 |
| P1-5 用户停止 | **部分通过** | 订时尚未触发时 stop 会清 timer、写 `cancelled:user-stop`，remount 不重装；`decision.enabled=false` 定向探针也得到 timers 0、cancel rows 1。但 timer 已触发、`whenIdle()` 未兑现时 pending 已删除，stop 不再记录取消，见 R2-2。 |
| P2-1 通知文案 | **部分通过** | 恢复目标 B 已进入正文，但前半句仍称“等待 A 恢复”，与 B 恢复矛盾；CHANGELOG 还保留旧文案，见 R2-3。 |

### R2 Findings

1. **P0 — `index.js:1581-1587`：人工切到第三条链内路由不再受接管守卫保护。**  
   代码注释仍写 current 必须位于“失败路由或 target”，实际条件却只检查 current 属于 enabled chain。R1/原始要求明确覆盖“用户 `relay_route` 到另一条非 from/target 链内路由则跳过”。定向三路由探针中，订时 target 为 B，用户手工改到 A；到点 selections 为 `p-a → p-b → p-b`，证明 timer 仍从用户选择的 A 切到 B。  
   **修复：** 在链内检查之外恢复原语义：current 必须匹配持久化的原始 `from` 或重新解析的 target；其他链内路由与链外路由都告警放弃。新增三路由“from=C、target=B、用户切 A”的回归测试。

2. **P1 — `index.js:1504-1506`、`index.js:1536-1540`、`index.js:1313`：timer 触发后、`whenIdle()` 兑现前的 stop 仍会续跑。**  
   timer callback 首先删除 `quotaResumeTimers` entry；`cancelQuotaResume` 在 pending 不存在时立即 return，因此不会加入 `cancelledQuotaWaits`，也不会写取消台账。定向探针在 fire 后 stop、再 resolve idle，实得 `timer resumes 1 / cancel rows 0 / followups 2`。`resumeFailover` 新增的集合检查因此无法拦截这一阶段的停止。  
   **修复：** 跟踪从 fire 到 followup/park 结束的 in-flight continuation（含 route/seq/at），取消时同时覆盖 pending timer 与 in-flight continuation，并持久化取消；idle 回调继续检查。新增“fire → whenIdle pending → stop → idle resolve”的同挂载及 remount 测试。

3. **P2 — `src/protocol.js:360-364`、`CHANGELOG.md:22`：恢复来源表述仍自相矛盾，测试说明保留旧文案。**  
   A 最后失败、实际等待 B 时，正文写“A 限额打满后已等待其恢复……B 声明的限额窗口已恢复”，前半句仍错误地指向 A。CHANGELOG 测试说明仍写旧格式“限额已恢复（RATE_LIMIT，已等待约…）”，与当前正文不符。  
   **修复：** 改为“A 限额打满后进入等待（CODE/时长），B 声明的限额窗口已恢复”，或只说“等待结束，已从 A 切到恢复窗口已到的 B”；同步 CHANGELOG 的文案说明与断言。

### R2 Verified OK

- 冻结 scope 与全部指定 sha256 均匹配；本轮未修改任何源码，只在 `/tmp` 创建隔离副本做变异。
- 链外接管（含 remount）、目标删除/禁用、当前 effort、fire-time budget、autoBackfill resync 隔离均已由代码与回归测试确认。
- 订时前 stop 在 decision gate 关闭时仍执行，取消台账能阻止 remount re-arm。
- timer notice 的 backfill kind/key/provider/model/trigger 与普通 failover 分流正确，不再伪增 failover。
- 全套与聚焦测试计数、五组 R2 变异数量均和 lead 声明一致；唯一全套失败仍为既有 packaging hygiene 基线。

### R2 测试实跑结果

- `npm test`：**395 tests / 9 suites / 394 pass / 1 fail / 0 cancelled / 0 skipped**；唯一失败为既有 8 条 host-path 基线。
- `node --test test/failover.test.mjs`：**50/50**；`node --test test/client.test.mjs`：**72/72**。
- 新增定向探针：第三条链内人工路由仍被切走；in-flight stop 仍产生一个 timer resume；decision=false 的订时前 stop 正常取消。
- 有效隔离变异（每次 50 tests）：去掉到点链重校验 → **49 pass / 1 fail**；去掉用户停止取消 → **49/1**；去掉链外接管守卫 → **48/2**；去掉 backfill timer 分支 → **49/1**；`clearBackfillTimers` 连带清 quota timer → **49/1**。

```yaml
verdict: CHANGES_REQUESTED
p0: 1
p1: 1
p2: 1
reviewer: kimi-a/k3.1-pro
effort: high
reviewed_head: fe0bd64
round: 2
scope_diff_sha256: 648a2bd697a962f1fcb987e4d61dac6f4257608d878dbeef3f2973fe6922c9b1
index_js_sha256: 18ddf5b27ce0eaf7497f8da8ca6824d36f8ef2aae713e376d984eff6230f21af
```

## R3

- 日期：2026-12-17；被审 HEAD：`fe0bd64`。
- 冻结 scope diff sha256：`8c62fd1f52a60c32f4127b7dce2fd86a09ac4af0f6880c70563f4210412fd3d4`。
- 文件绑定：`index.js` `e9ab67afe0aea8f8a19057b650c847571f2d6b0ab2b3809a02ac61aa81ba662e`；`src/protocol.js` `2ecbc42e370a1dc50a7955b4278103383c5f0c2bc95242029820cef9c0077285`；`src/backfill.js` `66fd7ebea039601f8573b4b3fdb5be50d24ef4fce4424267c7a0ac307e344cfd`；`test/failover.test.mjs` `4d898ab7e231ff4ca467780e7310b88933716b78ab43b4e3c8a926604a5785cc`；`CHANGELOG.md` `c8f15d7fa2ccd65b8860c09a9609a808344c07a91edfc0f84717c90b5b99e87d`。其余文件哈希复核不变。
- R3 结论：**CHANGES_REQUESTED；P0: none**。R2 的三条问题已按声明修复，但 fired continuation 的生命周期仍有 2 条 P1 与 1 条 P2。

### R2 三条修复逐项复核

1. **P0 接管守卫：通过。** current 再次必须匹配持久化的原始 `from` 或当前 target；第三条链内路由会告警放弃，不 select、不 followup、不记 timer resume。对应变异也由 R2 P0 测试捕获。
2. **P1 到点后 stop：基本路径通过。** fire 后登记 `timer:null/fired:true`，stop 能删除该条目、设置 cancel 标记并写 `fired:true` 取消行，旧 idle 兑现后不再投递；decision gate 关闭也覆盖。下述 reject 与跨代边界除外。
3. **P2 文案：通过。** 来源只描述“限额打满后等待了额度恢复”，恢复主语为 target B；CHANGELOG 的通知示例、397/396/1 与 52/52 计数均已同步。

### R3 Findings

1. **P1 — `index.js:1293-1300`、`index.js:1490-1492`：`whenIdle()` reject 的 park 分支不清理 fired entry，后续订时被旧时间戳挡住。**  
   resolve 路径会在 `resumeFailover` 删除 timer entry，但 reject 路径只 `parkFailover()`，没有对应 delete。entry 因此以过去的 `at` 留在 map；下一次 quota failure 即使还有 resume budget，`pending.at <= best.fireAt` 也直接 return。定向探针在 reject 后再失败：scheduled 行数保持 1、timers 为 0，而按 budget 本应能安排下一次等待。  
   **修复：** reject/park 时也按当前 continuation identity 删除 fired entry，再 park notice；补“fire → whenIdle reject → 新 quota failure → 能再次订时”的回归测试。

2. **P1 — `index.js:1293-1295`、`index.js:1313-1315`、`index.js:1512`：旧 idle 回调没有 generation/seq 身份，新 arm 清除 session cancel 后会让已取消通知复活。**  
   场景：timer1 fire → stop 取消 → timer2 arm 清除 `cancelledQuotaWaits` → timer1 的旧 idle resolve。旧回调看到集合已清空，删除当前 map entry（此时可能属于 timer2）并 followup timer1 notice。定向探针实得新 wait 已安排后，旧 idle 仍产生 `timer resumes 1 / followups 2`，违背此前的用户停止。  
   **修复：** 从 arm 到 fire、cancel、idle settle 全链传递不可复用的 generation（或原始 seq）；取消按 generation 记录，旧回调不得因新 arm 而解除取消，也只能删除与自己匹配的 map entry。新增“cancel fired wait → 新 wait arm → 旧 idle resolve”的回归测试。

3. **P2 — `index.js:1551`、`index.js:1603`：fired entry 的 `seq:0` 会让同毫秒取消复用原 scheduled ledger key。**  
   原 arm 常用 `seq=1`、key 含 `fireAt#1`；fired 后取消写 `now()#(0+1)`。当 timer 正好在 fireAt 的同毫秒执行并 stop，两个 key 完全相同，取消行被 `StatsStore.append` dedupe。定向探针在该对齐时钟下得到 `cancel rows 0`，与“fired 取消必写台账”的语义不符。  
   **修复：** fired entry 保留原始 arm seq，不要用 0；取消使用下一 seq/独立 cancel id。增加 `now === fireAt` 的 key 唯一性与取消行断言。

### R3 Verified OK

- 冻结 scope 与全部指定 sha256 均匹配；源码保持只读，变异只在 `/tmp` 隔离副本执行。
- 第三条链内路由接管、目标删除/禁用、当前 effort、fire-time budget、autoBackfill resync、backfill 去重均保持正确。
- fired + stop 的基本路径、decision=false、订时前 stop 与 remount 不重装均有回归覆盖。
- 通知正文与 CHANGELOG 旧文案问题已修复；client 72/72 保持通过。
- **P0: none**；未发现新的无限 timer/wake 或错选链外路由路径。

### R3 测试实跑结果

- `npm test`：**397 tests / 9 suites / 396 pass / 1 fail / 0 cancelled / 0 skipped**；唯一失败仍为既有 8 条 packaging hygiene 基线。
- `node --test test/failover.test.mjs`：**52/52**；`node --test test/client.test.mjs`：**72/72**。
- 定向探针：reject 后 scheduled=1/timers=0；旧 idle 跨代后 timer resume=1；对齐 fireAt 的 fired 取消行=0。
- 隔离变异（每次 52 tests）：守卫放宽为“仍在链内”→ **51 pass / 1 fail**；去掉 fired 登记 → **51/1**；取消不写台账 → **50/2**。

```yaml
verdict: CHANGES_REQUESTED
p0: 0
p1: 2
p2: 1
reviewer: kimi-a/k3.1-pro
effort: high
reviewed_head: fe0bd64
round: 3
scope_diff_sha256: 8c62fd1f52a60c32f4127b7dce2fd86a09ac4af0f6880c70563f4210412fd3d4
index_js_sha256: e9ab67afe0aea8f8a19057b650c847571f2d6b0ab2b3809a02ac61aa81ba662e
```

## R4

- 日期：2026-12-17；被审 HEAD：`fe0bd64`。
- 冻结 scope diff sha256：`d2336283dcc34ddfc5fde95083825a39e784da8a2e7f77a63e1fcbbd9ab50673`。
- 文件绑定：`index.js` `99f1bccff8afd8ba5e7c2a05905a796a13b1e2dc794f30fc24eaca03288530ec`；`test/failover.test.mjs` `3d1ca9fd1ef81380d664f813bc1726a596597dc856198ee33467aec28c4cd96f`；`CHANGELOG.md` `274080d9b5d8d76c7a5a6aa873251b36ba7927e29da7ba2848f08c4981a92763`；`src/protocol.js` `2ecbc42e370a1dc50a7955b4278103383c5f0c2bc95242029820cef9c0077285`；`src/backfill.js` `66fd7ebea039601f8573b4b3fdb5be50d24ef4fce4424267c7a0ac307e344cfd`。其余文件哈希复核不变。
- R4 结论：**CHANGES_REQUESTED；P0: none**。R3 三条主修路径有效，但 rejection 与跨 remount 取消仍有 2 条 P1。

### R3 三条修复逐项复核

1. **reject 释放：正常路径通过。** `releaseFiredHandover(sessionId, generation)` 已在 park 后执行，后续更晚 reset 能重新订时；对应变异被回归捕获。但已取消/被取代的 idle 若 reject，仍会先 park 旧通知，见 R4-1。
2. **generation：resolve 路径通过。** 投递与释放均核对 generation，旧 resolve 不投递也不删新订时。rejection 分支缺同样的身份检查，见 R4-1。
3. **同 tick 取消键：该范围通过，跨 remount 不通过。** `#cancel#N` 消除了同挂载、同时钟 tick 的撞键；恢复旧 clock key 的变异为 0 失败，在本用例可达条件下可接受。可是 `cancelSeq` 每 mount 从零重启，历史键会冲突并丢取消，见 R4-2。

### R4 Findings

1. **P1 — `index.js:1297-1305`：已取消的 fired continuation 在 idle reject 时仍被 park 投递。**  
   rejection handler 无条件 `parkFailover()` 后才 release，没有像 resolve 路径那样先核对 generation/cancel。定向探针：fire → stop（取消行已写、followups=1）→ idle reject，最终 followups=2；虽然没有 timer resume 台账，已取消通知仍被交给 `followup()`。  
   **修复：** rejection 分支在 park 前核对 `firedGenerationOf(sessionId) === generation`；不匹配就直接丢弃，匹配时才 park 并按 generation release。新增“fire → cancel → idle reject”的回归测试。

2. **P1 — `index.js:291-293`、`index.js:1568-1576`：`cancelSeq` 仅单挂载单调，跨 remount 复用 `cancel#1`，第二次取消被 dedupe 后重新武装。**  
   定向探针执行两个“arm → stop → remount”周期：第二次 stop 后 scheduled 总行数仅 3、cancel 行仍只有 1；第三次 mount 得到 timers=1，最新行没有 cancelled，证明第二次用户停止因历史 key 冲突而丢失。  
   **修复：** 取消时从该 session 的 ledger 计算下一 seq，并同时用于 key 与 `meta.seq`（如 `cancel#<ledgerSeq>`），或用 UUID 保证持久唯一；不要依赖 mount-local `cancelSeq`。新增跨两次 remount 的取消唯一性及第三 mount 不 re-arm 测试，并同步 CHANGELOG 对“单调”范围的描述。

### R4 Verified OK

- 冻结 scope 与全部指定 sha256 均匹配；源码未改，变异只在 `/tmp` 隔离副本执行。
- 正常 reject 后释放、后续重新订时、旧 resolve 的 generation 防护、新计时器不被旧回调删除均正确。
- 同挂载同 tick 的 arm/cancel 键互异，重复 stop 不追加行；旧 clock-key 变异 0 失败的解释在该测试范围内成立，但不能证明跨 remount 唯一性。
- 既有接管、链重校验、resync、backfill、通知文案与 client 行为保持通过。
- **P0: none**；未发现新的错选路由或无限 wake。

### R4 测试实跑结果

- `npm test`：**400 tests / 9 suites / 399 pass / 1 fail / 0 cancelled / 0 skipped**；唯一失败仍为既有 8 条 packaging hygiene 基线。
- `node --test test/failover.test.mjs`：**55/55**；`node --test test/client.test.mjs`：**72/72**。
- 定向探针：cancel 后 idle reject 使 followups 1→2；两次 remount 后第二次 cancel 丢失，第三 mount timers=1。
- 隔离变异（每次 55 tests）：reject 不释放 → **54 pass / 1 fail**；去掉 generation 核对 → **54/1**；恢复旧 clock cancel key → **55/0**（同 tick 用例不可区分，已另行做跨 remount 探针）。

```yaml
verdict: CHANGES_REQUESTED
p0: 0
p1: 2
p2: 0
reviewer: kimi-a/k3.1-pro
effort: high
reviewed_head: fe0bd64
round: 4
scope_diff_sha256: d2336283dcc34ddfc5fde95083825a39e784da8a2e7f77a63e1fcbbd9ab50673
index_js_sha256: 99f1bccff8afd8ba5e7c2a05905a796a13b1e2dc794f30fc24eaca03288530ec
```

## R5

- 日期：2026-12-17；被审 HEAD：`fe0bd64`。
- 冻结 scope diff sha256：`3be61a1843dc907e98ff56500929b9e28e1c88ebdccbf10247ba242510fa6051`。
- 文件绑定：`index.js` `5fbb3cd15b3f18cc2d03dafda299679516c656b01055cb5f3b8fd3af4f03ca2f`；`test/failover.test.mjs` `04307d3f3bab0a01f3de46e649ec5abfb1104a059edbe758675ef15b78b99092`；`CHANGELOG.md` `aa2f09eb8b91dd2f77b769e6456d65e16be575a430bb356b2c7cb181a263f5d8`。`src/protocol.js`、`src/backfill.js` 及其余文件哈希复核不变。
- R5 结论：**CHANGES_REQUESTED；P0: none**。跨 remount 取消键已修复，但 reject 的 unfired 后代与测试集合完整性各有 1 条 P1。

### R4 两条修复逐项复核

1. **cancel 后 reject：基本路径通过，后代边界未闭合。** 已取消且没有新等待时，idle reject 不再 park，告警仍记录；但若取消后已 arm 一个尚未 fired 的新等待，旧 reject 仍会 park，见 R5-1。
2. **跨 remount 取消键：通过。** key 与 `meta.seq` 统一取该 session ledger 最大 seq+1，不再使用 mount-local counter；两个周期的取消行均保留，第三 mount 不 re-arm，对应变异被捕获。

### R5 Findings

1. **P1 — `index.js:1297-1305`：reject 只识别“更新一代已 fired”，识别不了“更新一代仍 pending”，旧通知仍会 park。**  
   handler 先 release，再以 `firedGenerationOf(...) !== null` 判断是否有新 fired hand-over。新 arm 的 `timer` 尚未 fired 时该函数返回 null，且 arm 已清除 session cancel 标记，于是条件失效。定向探针：旧 fire → stop → 新 wait arm（timers=1、scheduled=3）→ 旧 idle reject，最终 followups=2，同时新 timer 仍在。  
   **修复：** 在 release/park 前直接核对该 callback 的 generation 是否仍是当前 fired generation；`firedGenerationOf(sid) !== generation`（包括 null）或已 cancel 都应丢弃，只有仍属当前代时才 release 并 park。新增“cancel → 新 unfired wait → 旧 idle reject”的回归测试。

2. **P1 — `test/failover.test.mjs`：R4→R5 重建漏掉两条既有安全回归，55 条不是完整集合。**  
   逐标题比较 R4 冻结副本与 R5：除一条 bounds 标题改写和两条 R4 新增外，以下两条在 R5 完全缺失：`a wrap never reselects the failed route and skips an unregistered one on the way`、`a duplicate (provider, model) candidate under another id never reselects the failed route`。它们分别防止环绕时重选失败路由、利用重复 provider/model 候选绕过排除，不能视为可删冗余。  
   **修复：** 从 R4 冻结版本逐字恢复这两条测试；若无其他改动，failover 应为 **57** 条，全套应为 **402** 条，并同步 CHANGELOG。以后重建后自动比较测试标题集合，避免总数掩盖“新增两条同时漏两条”。

### R5 Verified OK

- 冻结 scope 与全部指定 sha256 均匹配；R4/R5 测试标题比较使用各自冻结副本。
- ledger-derived cancel seq 在多次 remount 中保持 key 唯一，第二次取消不再被 dedupe，第三 mount 不重装。
- 无新等待的 cancel+reject、正常 reject 释放、旧 resolve 的 generation 防护、既有路由守卫与 backfill 行为保持正确。
- 源码未修改，所有变异仅在 `/tmp` 隔离副本执行；**P0: none**。

### R5 测试实跑结果

- `npm test`：**400 tests / 9 suites / 399 pass / 1 fail / 0 cancelled / 0 skipped**；唯一失败仍为既有 8 条 packaging hygiene 基线。
- `node --test test/failover.test.mjs`：**55/55**；`node --test test/client.test.mjs`：**72/72**。通过数不抵消上述两条测试缺失。
- 定向探针：新 unfired wait 已 arm 后，旧 idle reject 仍使 followups 增至 2，新 timer 保留。
- 隔离变异（每次 55 tests）：允许 cancelled reject park → **54 pass / 1 fail**；取消键改回 mount-local counter → **54/1**。

```yaml
verdict: CHANGES_REQUESTED
p0: 0
p1: 2
p2: 0
reviewer: kimi-a/k3.1-pro
effort: high
reviewed_head: fe0bd64
round: 5
scope_diff_sha256: 3be61a1843dc907e98ff56500929b9e28e1c88ebdccbf10247ba242510fa6051
index_js_sha256: 5fbb3cd15b3f18cc2d03dafda299679516c656b01055cb5f3b8fd3af4f03ca2f
```

## R6

- 日期：2026-12-17；被审 HEAD：`fe0bd64`。
- 冻结 scope diff sha256：`08ab96d7a7b1db9838145bb321a32d0345c24290fac5cbe9e055079571141d37`。
- 文件绑定：`index.js` `7210c4e16e64f9d2dce8d939f2b79e3fd420c974b879b3ed52d0c453da094b75`；`test/failover.test.mjs` `3236240c96079ec2840839536c5b44eb18f85cfb26ea33ebecd645fc24a7efc3`；`CHANGELOG.md` `5312cc88ad7a13cb061ea55c9e05fd8c3fbea47a5ec5280da37c27063dd523ae`。其余文件哈希复核不变。
- R6 结论：**CHANGES_REQUESTED；P0: none**。测试集合已完整恢复；reject 在“更新一代已投递完成”时仍有 1 条 P1。

### R5 两条修复逐项复核

1. **unfired 新等待的 reject 守卫：通过。** `quotaResumeTimers.has(sessionId)` 同时覆盖 pending 与 fired 后代，新等待未触发时旧 reject 不 park，新 timer 保留；对应变异被 R5 P1 回归捕获。
2. **测试集合：通过。** R5 的 55 条全部保留，两条 0.7.2 安全回归逐字恢复，并新增一条 R5 P1，合计 58 条；标题集合比较无 missing，全套 403 与实跑一致。

### R6 Findings

1. **P1 — `index.js:1297-1307`：更新一代已投递并释放 entry 后，旧 idle reject 又会 park 旧通知。**  
   当前判断依赖 `quotaResumeTimers.has(sid)`。新 generation 正常 resolve 后会释放 map entry；此后旧 reject 看到 map 为空且 cancel 标记已被新 arm 清除，便误以为可以 park。定向探针：新一代投递后 followups=2、timer resume=1；旧 idle reject 后 followups=3，旧通知被额外交付。  
   **修复：** reject 应比较 callback generation 与当前 fired generation，而不是只查 map 是否存在；同挂载下 null/other generation 都代表旧代已被取消或取代。保留 dispose 时的 0.7.0 park 语义（可在 stale 判断中显式区分 disposed），再按 generation release。新增“新 wait 已投递完成 → 旧 idle reject”的回归测试，并保留 pending/fired 两种已有覆盖。

### R6 Verified OK

- 冻结 scope 与全部指定 sha256 均匹配；R5→R6 测试标题无缺失，新增数量与 403 总数一致。
- 新等待 pending 时旧 reject 被抑制；新等待 fired 但未完成时 map 也能阻止旧 park；正常当前代 reject 仍 release+park。
- 跨 remount 取消键、旧 resolve generation 防护、路由守卫、backfill、文案与 client 行为保持正确。
- 源码未修改，变异仅在 `/tmp` 隔离副本执行；**P0: none**。

### R6 测试实跑结果

- `npm test`：**403 tests / 9 suites / 402 pass / 1 fail / 0 cancelled / 0 skipped**；唯一失败仍为既有 8 条 packaging hygiene 基线。
- `node --test test/failover.test.mjs`：**58/58**；`node --test test/client.test.mjs`：**72/72**。
- 定向探针：新一代完成后，旧 idle reject 使 followups 2→3，timer resume 保持 1（证明是旧 notice park，而非新 resume）。
- 隔离变异（58 tests）：reject 守卫改回只认已 fired 后代 → **57 pass / 1 fail**。

```yaml
verdict: CHANGES_REQUESTED
p0: 0
p1: 1
p2: 0
reviewer: kimi-a/k3.1-pro
effort: high
reviewed_head: fe0bd64
round: 6
scope_diff_sha256: 08ab96d7a7b1db9838145bb321a32d0345c24290fac5cbe9e055079571141d37
index_js_sha256: 7210c4e16e64f9d2dce8d939f2b79e3fd420c974b879b3ed52d0c453da094b75
```

## R7

- 日期：2026-12-17；被审 HEAD：`fe0bd64`。
- 冻结 scope diff sha256：`3bdd20ac30c00d3af0b221566cd164987448beb21638f3bf7731a178fce00caa`。
- 文件绑定：`index.js` `1d971cacc4ea7cba0cedc206e4f9d3dd9cbe3dedc481f7f2dce1ef7f776bf340`；`test/failover.test.mjs` `f72011d51e83dc3f89a9bb8a8d9031e5a64336af5940e42eb70a38617bc1f7f7`；`CHANGELOG.md` `95ff65bc7ea7b5bae92114e37910432a46cc8d63e2d3be611632572c816b7ead`。其余文件哈希复核不变。
- R7 结论：**READY**。R6 的已完成代际漏洞已闭合，本轮无新增 P0 / P1 / P2。

### R6 修复复核

- `timerGenerations` 按 session 记录最新到点 generation，并复用 `rememberTurn` 的 5,000 条有界 Map；最新值在 hand-over 投递、entry 释放后仍保留，因此旧 reject 不会再把“map 为空”误当成仍可 park。
- reject 现在覆盖全部后代状态：`cancelledQuotaWaits` 处理取消，`latestTimerGenerationOf(...) !== generation` 处理已 fired 或已完成的更新一代，`quotaResumeTimers.has(...)` 处理仅 arm、尚未 fired 的新等待。
- 当前代正常 reject 仍先 release 自己的 entry，再按 0.7.0 语义 park；普通 failover 与 dispose 路径未被本次 timer 守卫改写。
- R6 P1 回归精确覆盖“gen2 已投递并释放 → gen1 idle reject”，followups 与 timer resume 均不再增加；去掉 generation 比较的变异被该测试捕获。

### R7 Findings

- **P0: none。**
- **P1: none。**
- **P2: none。**

### R7 Verified OK

- 冻结 scope 与全部指定 sha256 均匹配；源码未修改，变异仅在 `/tmp` 隔离副本执行。
- R6 的 58 条测试全部保留，只新增 R6 P1 一条，当前 59 条；此前恢复的两条 0.7.2 安全回归仍在。
- 既有路由接管、当前链重校验、resync 隔离、backfill 去重、跨 remount 取消键、通知文案及 client 展示保持通过。
- CHANGELOG 的 59/59、404/403/1、R1–R6 回归与变异描述和代码/实跑一致。
- 唯一全套失败仍为批准的 8 条 packaging hygiene 基线，无新增 host path、完整 session uuid 或凭据发现。

### R7 测试实跑结果

- `npm test`：**404 tests / 9 suites / 403 pass / 1 fail / 0 cancelled / 0 skipped**。
- `node --test test/failover.test.mjs`：**59/59**；`node --test test/client.test.mjs`：**72/72**。
- 隔离变异（59 tests）：reject 守卫去掉最新 generation 比较 → **58 pass / 1 fail**，失败恰为 R6 P1 回归。
- R6→R7 测试标题比较：**missing=[]**，新增仅为 R6 P1 回归。

```yaml
verdict: READY
p0: 0
p1: 0
p2: 0
reviewer: kimi-a/k3.1-pro
effort: high
reviewed_head: fe0bd64
round: 7
scope_diff_sha256: 3bdd20ac30c00d3af0b221566cd164987448beb21638f3bf7731a178fce00caa
index_js_sha256: 1d971cacc4ea7cba0cedc206e4f9d3dd9cbe3dedc481f7f2dce1ef7f776bf340
```
