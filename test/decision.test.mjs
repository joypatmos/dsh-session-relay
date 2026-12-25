/**
 * 0.4.0 decision interaction gate:
 * - per-turn first-step rule injection (`agent/pre-step`, source kind `session-relay-decision`)
 * - turn-stopping nudge (`agent/turn-stopping`, `agent.steer`, `decision_nudge` ledger event)
 * - configuration validation, `relay_status` view, bounded per-session maps, and native schema
 */

import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'

import * as entry from '../index.js'
import { buildConfigSchema, defaultConfig, isVolatileRef, sanitizeConfig, unwrapVolatile, validateAndMerge, validateConfig } from '../src/config.js'
import {
  DECISION_MARKER, DECISION_SOURCE, FAILOVER_MARKER, RELAY_DUE_MARKER, RELAY_SOURCE,
  alreadyInjected, buildDecisionRuleMessage, buildFailoverMessage, buildHandoffGateMessage, buildRelayDueMessage,
  hasDecisionMessage, parseMeta, surfaceMessages, textOf,
} from '../src/protocol.js'
import { EVENT_KINDS } from '../src/stats.js'
import {
  clock, demoConfig, logEventOf, makeAgent, makeCtx, message, mountPlugin, preStep, tempHome, turnStopping,
} from './helpers.mjs'

const T0 = 1_766_000_000_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function setup({ pressure = 100_000, config, ...ctxOptions } = {}) {
  const home = tempHome('decision')
  const workspace = join(home, 'ws')
  mkdirSync(workspace, { recursive: true })
  const time = clock(T0)
  const made = makeCtx({ pressure, ...ctxOptions })
  const plugin = mountPlugin(made.ctx, demoConfig(workspace, config), { home, now: time.fn })
  return {
    home,
    workspace,
    made,
    plugin,
    time,
    agent: (extra = {}) => makeAgent({ cwd: join(workspace, 'sub'), createdAt: T0 - 60_000, ...extra }),
  }
}

const decisionNotices = decision => decision.messages.filter(item => item.source?.kind === DECISION_SOURCE)
const relayNotices = decision => decision.messages.filter(item => item.source?.kind === RELAY_SOURCE)
const nudgeEvents = plugin => plugin.stats.recent({ limit: 100, kind: 'decision_nudge' })
/** An assistant turn-final text event, the shape `agent/turn-stopping` inspects. */
const assistantText = (text, turn = 1, step = 1) => ({
  type: 'assistant/message',
  data: { turn, step, message: { role: 'assistant', content: [{ type: 'text', text }] } },
})

// ---------------------------------------------------------------------------
// 1. Rule injection (agent/pre-step)
// ---------------------------------------------------------------------------

test('injects one decision rule per turn, skips later steps in the same turn, and injects again on the next turn', async () => {
  const { made, plugin, agent } = setup()
  const own = agent({ id: 'session-fixture-decision-1' })
  const userMsg = message('implement feature')

  // Turn 1, step 1: injected once, preserves existing messages and extra decision fields.
  const t1s1 = await preStep(made, {
    agent: own,
    messages: [userMsg],
    turn: 1,
    step: 1,
    next: async () => ({ kind: 'enter', messages: [userMsg], startsRequestSeries: true }),
  })
  assert.equal(t1s1.kind, 'enter')
  assert.equal(t1s1.startsRequestSeries, true, 'preserves startsRequestSeries on the returned decision')
  assert.equal(t1s1.messages[0], userMsg)
  const rules1 = decisionNotices(t1s1)
  assert.equal(rules1.length, 1)
  const rule = rules1[0]
  assert.match(rule.id, UUID)
  assert.equal(rule.role, 'user')
  assert.deepEqual(rule.source, { kind: DECISION_SOURCE, form: 'notice', summary: 'Workspace decision rule' })
  const text = textOf(rule)
  assert.ok(text.includes(DECISION_MARKER))
  assert.ok(text.includes('ask_user_question'))
  assert.ok(text.includes('已完成，无需决策'))
  // 0.7.5: the no-compaction rule is part of the per-turn rule while the guard is on.
  assert.ok(text.includes('5) 禁止上下文压缩'), 'the rule states the no-compaction directive every turn')
  assert.ok(text.includes('不得用摘要、子代理代记、删减历史等方式变相压缩上下文'), 'and closes the side doors')
  assert.deepEqual(parseMeta(text), { kind: 'decision_rule', turn: 1 })

  // Turn 1, step 2: no duplicate injection.
  const t1s2 = await preStep(made, { agent: own, messages: [], turn: 1, step: 2 })
  assert.equal(decisionNotices(t1s2).length, 0)

  // Turn 2, step 1: injected again for the new turn.
  const t2s1 = await preStep(made, { agent: own, messages: [message('next')], turn: 2, step: 1 })
  const rules2 = decisionNotices(t2s1)
  assert.equal(rules2.length, 1)
  assert.deepEqual(parseMeta(textOf(rules2[0])), { kind: 'decision_rule', turn: 2 })

  // With the guard off the rule keeps its four points and never claims a block.
  const off = setup({ config: { compaction: { block: false } } })
  const offRule = decisionNotices(await preStep(off.made, { agent: off.agent({ id: 'session-fixture-decision-off' }), messages: [message('go')] }))[0]
  const offText = textOf(offRule)
  assert.equal(offText.includes('禁止上下文压缩'), false, 'no rule 5 while compaction.block is false')
  assert.ok(offText.includes('4) 接力/续作一律自动开新会话'), 'rules 1–4 stand')
  assert.deepEqual(parseMeta(offText), { kind: 'decision_rule', turn: 1 })
  assert.deepEqual(parseMeta(textOf(buildDecisionRuleMessage({ turn: 3 }))), { kind: 'decision_rule', turn: 3 }, 'the builder without a compaction block emits the four-point rule')

  // Turn 2, step 2: skipped.
  const t2s2 = await preStep(made, { agent: own, messages: [], turn: 2, step: 2 })
  assert.equal(decisionNotices(t2s2).length, 0)

  plugin.dispose()
})

test('decision rule requires automatic new session creation and forbids manual-session options', async () => {
  const { made, plugin, agent } = setup()
  const result = await preStep(made, { agent: agent({ id: 'session-fixture-auto-new' }), turn: 1, step: 1 })
  const rules = decisionNotices(result)
  assert.equal(rules.length, 1)
  const text = textOf(rules[0])
  assert.ok(text.includes('schedule_create(target=new_once'))
  assert.ok(text.includes('不得要求用户手动'))
  assert.ok(text.includes('不得把「手动开新会话」列为'))
  assert.ok(text.includes('自动开启失败先重试一次'))

  const direct = textOf(buildDecisionRuleMessage({ turn: 1 }))
  assert.ok(direct.includes('schedule_create(target=new_once'))
  assert.ok(direct.includes('不得要求用户手动'))
  assert.ok(direct.includes('不得把「手动开新会话」列为'))
  assert.ok(direct.includes('自动开启失败先重试一次'))
  for (const body of [text, direct]) {
    assert.ok(body.includes('suggested_rrule'))
    assert.ok(body.includes('not_future'))
    assert.ok(body.includes('核对年份'))
    assert.ok(body.includes('不归因 TZID'))
    assert.ok(body.indexOf('suggested_rrule') < body.indexOf('+%Y%m%dT%H%M%S'), 'suggested_rrule is named before the date fallback')
  }

  plugin.dispose()
})

test('mid-turn mount (first seen with step > 1) injects once for that turn and skips following steps', async () => {
  const { made, plugin, agent } = setup()
  const own = agent({ id: 'session-fixture-midturn' })

  const t3s4 = await preStep(made, { agent: own, messages: [], turn: 3, step: 4 })
  assert.equal(decisionNotices(t3s4).length, 1)
  assert.deepEqual(parseMeta(textOf(decisionNotices(t3s4)[0])), { kind: 'decision_rule', turn: 3 })

  const t3s5 = await preStep(made, { agent: own, messages: [], turn: 3, step: 5 })
  assert.equal(decisionNotices(t3s5).length, 0)

  const t4s1 = await preStep(made, { agent: own, messages: [], turn: 4, step: 1 })
  assert.equal(decisionNotices(t4s1).length, 1)
  assert.deepEqual(parseMeta(textOf(decisionNotices(t4s1)[0])), { kind: 'decision_rule', turn: 4 })

  plugin.dispose()
})

test('rule injection honours decision.enabled, global enabled, subagent exclusion, workspace match and reject decisions', async () => {
  const disabled = setup({ config: { decision: { enabled: false, enforce: true } } })
  assert.equal(decisionNotices(await preStep(disabled.made, { agent: disabled.agent() })).length, 0)
  disabled.plugin.dispose()

  const injectOnly = setup({ config: { decision: { enabled: true, enforce: false } } })
  assert.equal(decisionNotices(await preStep(injectOnly.made, { agent: injectOnly.agent() })).length, 1, 'enforce=false still injects the rule')
  injectOnly.plugin.dispose()

  const globalOff = setup({ config: { enabled: false } })
  assert.equal(decisionNotices(await preStep(globalOff.made, { agent: globalOff.agent() })).length, 0)
  globalOff.plugin.dispose()

  const sub = setup()
  assert.equal(decisionNotices(await preStep(sub.made, { agent: sub.agent({ header: { parentSession: 'session-fixture-parent' } }) })).length, 0)
  assert.equal(decisionNotices(await preStep(sub.made, { agent: sub.agent({ header: { origin: 'subagent', delegationDepth: 1 } }) })).length, 0)
  sub.plugin.dispose()

  const subIncluded = setup({ config: { excludeSubagents: false } })
  assert.equal(decisionNotices(await preStep(subIncluded.made, { agent: subIncluded.agent({ header: { origin: 'subagent' } }) })).length, 1)
  subIncluded.plugin.dispose()

  const outside = setup()
  assert.equal(decisionNotices(await preStep(outside.made, { agent: outside.agent({ cwd: tempHome('elsewhere') }) })).length, 0)
  const rejected = { kind: 'reject' }
  assert.equal(await preStep(outside.made, { agent: outside.agent(), next: async () => rejected }), rejected)
  outside.plugin.dispose()
})

test('decision rule uses an independent source kind and never suppresses relay_due', async () => {
  const { made, plugin, agent } = setup({ pressure: 100_000 })
  const first = await preStep(made, { agent: agent({ id: 'session-fixture-no-suppress' }), turn: 1, step: 1 })
  const rule = decisionNotices(first)[0]
  assert.ok(rule)
  assert.notEqual(rule.source.kind, RELAY_SOURCE)

  // Put the decision rule onto the durable session surface and check alreadyInjected().
  const persistedRule = logEventOf(rule, { seq: 1, time: T0 })
  const withRuleOnSurface = agent({ id: 'session-fixture-no-suppress', surface: [persistedRule] })
  assert.equal(alreadyInjected(withRuleOnSurface), false, 'session-relay-decision must not count as alreadyInjected')

  // Now raise pressure above hard line: relay_due must still trigger!
  const high = setup({ pressure: 460_000 })
  const stepWithRule = high.agent({ id: 'session-fixture-high', surface: [persistedRule] })
  const result = await preStep(high.made, { agent: stepWithRule, turn: 2, step: 1 })
  assert.equal(relayNotices(result).length, 1, 'relay_due still injects even when a decision rule is on the surface')
  assert.equal(decisionNotices(result).length, 1, 'both notices can be folded in the same step')
  assert.equal(high.plugin.stats.recent({ limit: 100, kind: 'relay_due' }).length, 1)

  plugin.dispose()
  high.plugin.dispose()
})

test('alreadyInjected only recognises relay_due notices, never failover notices sharing RELAY_SOURCE or non-relay sources', () => {
  const { plugin, agent } = setup()

  const failoverMsg = buildFailoverMessage({
    from: 'ollama',
    to: { provider: 'deepseek-account', model: 'deepseek-flash', effort: 'max' },
    code: 'SERVER',
  })
  assert.equal(failoverMsg.source.kind, RELAY_SOURCE)
  assert.ok(textOf(failoverMsg).includes(FAILOVER_MARKER))
  assert.ok(textOf(failoverMsg).includes('[relay-meta kind=failover'))

  const relayDueMsg = buildRelayDueMessage({
    pressure: 257_335,
    thresholds: { soft: 200_000, hard: 220_000, emergency: 250_000 },
    policyPath: 'docs/SESSION_RELAY_POLICY.md',
    reviewerLines: [],
  })
  assert.equal(relayDueMsg.source.kind, RELAY_SOURCE)
  assert.ok(textOf(relayDueMsg).includes(RELAY_DUE_MARKER))

  const failoverEvent = logEventOf(failoverMsg, { seq: 1, time: T0 })
  const relayDueEvent = logEventOf(relayDueMsg, { seq: 2, time: T0 + 1000 })

  // a) surface 上只有 failover 通知时，不得判定为已注入 relay_due
  const onlyFailover = agent({ id: 'session-fixture-only-failover', surface: [failoverEvent] })
  assert.equal(alreadyInjected(onlyFailover), false, 'a failover notice sharing RELAY_SOURCE must not count as alreadyInjected')

  // b) surface 上有真正的 relay_due 通知时，必须为 true
  const onlyRelayDue = agent({ id: 'session-fixture-only-relay-due', surface: [relayDueEvent] })
  assert.equal(alreadyInjected(onlyRelayDue), true, 'a real relay_due notice on surface must count as alreadyInjected')

  // c) failover 与 relay_due 同时在 surface 上时，必须为 true
  const both = agent({ id: 'session-fixture-failover-and-relay', surface: [failoverEvent, relayDueEvent] })
  assert.equal(alreadyInjected(both), true, 'surface carrying both failover and relay_due must count as alreadyInjected')

  // d) 守卫 source.kind：普通用户消息文本包含 [SESSION-RELAY] 不得误判为已注入
  const userSpoof = logEventOf(message(`${RELAY_DUE_MARKER} spoofed by user`, 'user'), { seq: 1, time: T0 })
  const withSpoof = agent({ id: 'session-fixture-user-spoof', surface: [userSpoof] })
  assert.equal(alreadyInjected(withSpoof), false, 'non-RELAY_SOURCE text carrying RELAY_DUE_MARKER must not count as alreadyInjected')

  plugin.dispose()
})

test('relay_due step 4 routes DTSTART through relay_handoff_check suggested_rrule (not_future is not TZID)', () => {
  const text = textOf(buildRelayDueMessage({
    pressure: 401_463,
    thresholds: { soft: 380_000, hard: 400_000, emergency: 430_000 },
    policyPath: 'docs/SESSION_RELAY_POLICY.md',
    reviewerLines: [],
  }))
  assert.ok(text.includes('relay_handoff_check 预检（必须 ok=true；可传 rrule 让其预检 DTSTART）'))
  assert.ok(text.includes('suggested_rrule'))
  assert.ok(text.includes('not_future'))
  assert.ok(text.includes('年份=当前年份'))
  assert.ok(text.includes('严禁归因 TZID 形式'))
  assert.ok(text.includes('不要自行放大余量'))
})

test('reviewerEnforce toggles the reviewer-chain sentence in relay_due and handoff-gate notices (P1-2)', () => {
  const chainRuleOfDue = /审批门禁只接受当前链中已启用的候选/
  const chainRuleOfGate = /reviewer 必须是 relay_reviewers 列出的已启用候选，审批记录与回执终审块写同一个/
  const dueBase = {
    pressure: 257_335,
    thresholds: { soft: 200_000, hard: 220_000, emergency: 250_000 },
    policyPath: 'docs/SESSION_RELAY_POLICY.md',
    reviewerLines: [],
  }
  assert.match(textOf(buildRelayDueMessage(dueBase)), chainRuleOfDue, 'reviewerEnforce defaults to on for relay_due')
  assert.match(textOf(buildRelayDueMessage({ ...dueBase, reviewerEnforce: true })), chainRuleOfDue)
  assert.doesNotMatch(textOf(buildRelayDueMessage({ ...dueBase, reviewerEnforce: false })), chainRuleOfDue)

  const gateBase = { handoff: 'docs/relay/HANDOFF.md', sha: 'a'.repeat(64), reasons: [{ code: 'approval-verdict-not-ready', message: '审批记录的 verdict 必须是 READY' }] }
  assert.match(textOf(buildHandoffGateMessage(gateBase)), chainRuleOfGate, 'reviewerEnforce defaults to on for the gate notice')
  assert.match(textOf(buildHandoffGateMessage({ ...gateBase, reviewerEnforce: true })), chainRuleOfGate)
  assert.doesNotMatch(textOf(buildHandoffGateMessage({ ...gateBase, reviewerEnforce: false })), chainRuleOfGate, 'enforce off: no chain hard requirement in the notice')
  assert.match(textOf(buildHandoffGateMessage({ ...gateBase, reviewerEnforce: false })), /verdict: READY、p0: 0。/)
})

test('buildHandoffGateMessage shows chain reasons within the first three before non-chain reasons (R2 P2-1)', () => {
  const reasons = [
    { code: 'review-sha-mismatch', message: '非链原因一：回执 sha 不符' },
    { code: 'review-handoff-sha-missing', message: '非链原因二：回执缺 handoff sha' },
    { code: 'review-p0-not-zero', message: '非链原因三：p0 非零' },
    { code: 'review-reviewer-not-in-chain', message: '链原因四：回执复核方不在已启用链内（已启用候选：ollama/deepseek-v4.1-flash:1214）' },
    { code: 'approval-verdict-not-ready', message: '非链原因五：verdict 非 READY' },
  ]
  const text = textOf(buildHandoffGateMessage({ handoff: 'docs/relay/HANDOFF.md', sha: 'a'.repeat(64), reasons }))
  assert.match(text, /链原因四：回执复核方不在已启用链内（已启用候选：ollama\/deepseek-v4\.1-flash:1214）/)
  assert.match(text, /已启用候选：/)
  assert.match(text, /（另有 2 项）/)
  assert.match(text, /非链原因一/)
  assert.match(text, /非链原因二/)
  assert.doesNotMatch(text, /非链原因三/)
  assert.doesNotMatch(text, /非链原因五/)
  assert.deepEqual(reasons.map(item => item.code), [
    'review-sha-mismatch', 'review-handoff-sha-missing', 'review-p0-not-zero',
    'review-reviewer-not-in-chain', 'approval-verdict-not-ready',
  ], 'input array order is not mutated')
})

// ---------------------------------------------------------------------------
// 2. Turn-stopping nudge (agent/turn-stopping)
// ---------------------------------------------------------------------------

test('turn-stopping steers once per session per turn, records decision_nudge, and steers again on the next turn', async () => {
  const { made, plugin, agent } = setup()
  const own = agent({
    id: 'session-fixture-nudge-1',
    events: [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{}' } },
      assistantText('执行完毕，结果如上。', 1, 2),
    ],
  })

  // First turn-stopping for turn 1: steers once and records ledger event.
  await turnStopping(made, { agent: own, turn: 1 })
  assert.equal(own.steers.length, 1)
  const nudge = own.steers[0]
  assert.match(nudge.id, UUID)
  assert.equal(nudge.role, 'user')
  assert.deepEqual(nudge.source, { kind: DECISION_SOURCE, form: 'notice', summary: 'Decision gate nudge' })
  const text = textOf(nudge)
  assert.ok(text.includes(DECISION_MARKER))
  assert.ok(text.includes('ask_user_question'))
  assert.ok(text.includes('已完成，无需决策'))
  assert.ok(text.includes('终态'), 'the nudge names the terminal-state trigger')
  assert.ok(!text.includes('没有向用户提出任何决策'), 'the nudge must not claim the turn never asked')
  assert.deepEqual(parseMeta(text), { kind: 'decision_nudge', turn: 1 })

  const events1 = nudgeEvents(plugin)
  assert.equal(events1.length, 1)
  assert.deepEqual(events1[0], {
    v: 1,
    id: events1[0].id,
    at: T0,
    kind: 'decision_nudge',
    key: 'decision_nudge#session-fixture-nudge-1#1',
    origin: 'live',
    sessionId: 'session-fixture-nudge-1',
    cwd: own.session.header.cwd,
    workspaceId: 'demo',
    meta: { turn: 1 },
  })

  // Second turn-stopping for the same turn: no second steer, no second event.
  await turnStopping(made, { agent: own, turn: 1 })
  assert.equal(own.steers.length, 1)
  assert.equal(nudgeEvents(plugin).length, 1)

  // Turn 2: steers again and records a second event with turn=2.
  own.session.pushEvent({ type: 'turn/start', data: { turn: 2 } })
  own.session.pushEvent(assistantText('第二回合结束，仍未提问。', 2, 1))
  await turnStopping(made, { agent: own, turn: 2 })
  assert.equal(own.steers.length, 2)
  assert.deepEqual(parseMeta(textOf(own.steers[1])), { kind: 'decision_nudge', turn: 2 })
  assert.deepEqual(nudgeEvents(plugin).map(ev => ev.key), [
    'decision_nudge#session-fixture-nudge-1#2',
    'decision_nudge#session-fixture-nudge-1#1',
  ])

  plugin.dispose()
})

test('turn-stopping checks the terminal assistant text, not any earlier ask in the same turn', async () => {
  const { made, plugin, agent } = setup()

  // Historical ask no longer grants whole-turn immunity: a closing long text is nudged.
  const askedThenLong = agent({
    id: 'session-fixture-asked-then-long',
    events: [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'ask_user_question', arguments: '{}' } },
      assistantText('继续执行。', 1, 2),
      { type: 'tool/call', data: { turn: 1, step: 3, callId: 'c2', name: 'read', arguments: '{}' } },
      assistantText('本会话结束，已转只读。以下是完整交代。', 1, 4),
    ],
  })
  await turnStopping(made, { agent: askedThenLong, turn: 1 })
  assert.equal(askedThenLong.steers.length, 1, 'an earlier ask no longer suppresses the terminal-text nudge')
  assert.equal(nudgeEvents(plugin).filter(ev => ev.sessionId === 'session-fixture-asked-then-long').length, 1)

  // The exact completion line is the only exemption, even after an earlier ask.
  const askedThenDone = agent({
    id: 'session-fixture-asked-then-done',
    events: [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'ask_user_question', arguments: '{}' } },
      assistantText('已完成，无需决策。', 1, 2),
    ],
  })
  await turnStopping(made, { agent: askedThenDone, turn: 1 })
  assert.equal(askedThenDone.steers.length, 0, 'the exact completion line suppresses the nudge')

  // Without any earlier ask, the same exact line is still exempt — whitespace
  // and trailing punctuation normalize onto it, so no redundant confirmation.
  const plainDone = agent({
    id: 'session-fixture-plain-done',
    events: [
      { type: 'turn/start', data: { turn: 1 } },
      assistantText('  已完成，无需决策！\n', 1, 1),
    ],
  })
  await turnStopping(made, { agent: plainDone, turn: 1 })
  assert.equal(plainDone.steers.length, 0, 'whitespace and trailing punctuation normalize to the completion line')

  // The completion sentence buried in a longer summary is not a compliant terminal state.
  const buried = agent({
    id: 'session-fixture-buried-done',
    events: [
      { type: 'turn/start', data: { turn: 1 } },
      assistantText('执行完成。已完成，无需决策。', 1, 1),
    ],
  })
  await turnStopping(made, { agent: buried, turn: 1 })
  assert.equal(buried.steers.length, 1)

  // A prose list of options without a tool call is not a compliant terminal state.
  const proseOptions = agent({
    id: 'session-fixture-prose-options',
    events: [
      { type: 'turn/start', data: { turn: 1 } },
      assistantText('可选：A 继续；B 暂停；C 结束。', 1, 1),
    ],
  })
  await turnStopping(made, { agent: proseOptions, turn: 1 })
  assert.equal(proseOptions.steers.length, 1)

  // An ask in an earlier turn does not change the current turn's terminal verdict.
  const earlierTurn = agent({
    id: 'session-fixture-earlier-turn',
    events: [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'ask_user_question', arguments: '{}' } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'tool/call', data: { turn: 2, step: 1, callId: 'c2', name: 'read', arguments: '{}' } },
      assistantText('第二回合结束。', 2, 2),
    ],
  })
  await turnStopping(made, { agent: earlierTurn, turn: 2 })
  assert.equal(earlierTurn.steers.length, 1)

  // A turn that ends without any assistant text is not a compliant terminal state.
  const noAssistant = agent({ id: 'session-fixture-no-assistant', events: [{ type: 'turn/start', data: { turn: 1 } }] })
  await turnStopping(made, { agent: noAssistant, turn: 1 })
  assert.equal(noAssistant.steers.length, 1)

  // Hitting the 20,000-event safety cap before turn/start or any assistant message
  // returns indeterminate (null): skip and warn rather than guess a verdict.
  const hugeEvents = []
  for (let i = 0; i < 20_001; i += 1) hugeEvents.push({ type: 'step/start', data: { turn: 1, step: i + 1 } })
  const warnBeforeCap = made.calls.warnings.length
  const capped = agent({ id: 'session-fixture-safety-cap', events: hugeEvents })
  await turnStopping(made, { agent: capped, turn: 1 })
  assert.equal(capped.steers.length, 0, 'hitting the 20,000 safety cap skips rather than guessing')
  assert.equal(nudgeEvents(plugin).filter(ev => ev.sessionId === 'session-fixture-safety-cap').length, 0)
  assert.ok(made.calls.warnings.slice(warnBeforeCap).some(line => line.includes('decision scan unavailable')))

  plugin.dispose()
})

test('incident regression: asks followed by more work and a long text ending get exactly one nudge', async () => {
  const { made, plugin, agent } = setup()
  const own = agent({
    id: 'session-fixture-incident-shape',
    events: [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'a1', name: 'ask_user_question', arguments: '{}' } },
      assistantText('继续。', 1, 2),
      { type: 'tool/call', data: { turn: 1, step: 3, callId: 'a2', name: 'ask_user_question', arguments: '{}' } },
      assistantText('继续。', 1, 4),
      { type: 'tool/call', data: { turn: 1, step: 5, callId: 'a3', name: 'ask_user_question', arguments: '{}' } },
      assistantText('继续。', 1, 6),
      { type: 'tool/call', data: { turn: 1, step: 7, callId: 'a4', name: 'ask_user_question', arguments: '{}' } },
      assistantText('继续。', 1, 8),
      { type: 'tool/call', data: { turn: 1, step: 9, callId: 'w1', name: 'bash', arguments: '{}' } },
      assistantText('本会话结束，已转只读。以下是完整交代。', 1, 10),
    ],
  })
  await turnStopping(made, { agent: own, turn: 1 })
  assert.equal(own.steers.length, 1)
  assert.equal(nudgeEvents(plugin).filter(ev => ev.sessionId === 'session-fixture-incident-shape').length, 1, 'only one attempt is recorded')

  // A second stopping for the same turn never doubles the attempt.
  await turnStopping(made, { agent: own, turn: 1 })
  assert.equal(own.steers.length, 1)
  assert.equal(nudgeEvents(plugin).filter(ev => ev.sessionId === 'session-fixture-incident-shape').length, 1)

  plugin.dispose()
})

test('turn-stopping respects enforce=false, enabled=false, global enabled=false, workspace match, subagent exclusion and aborted signal', async () => {
  const noEnforce = setup({ config: { decision: { enabled: true, enforce: false } } })
  const a1 = noEnforce.agent()
  await turnStopping(noEnforce.made, { agent: a1, turn: 1 })
  assert.equal(a1.steers.length, 0)
  assert.equal(nudgeEvents(noEnforce.plugin).length, 0)
  noEnforce.plugin.dispose()

  const noDecision = setup({ config: { decision: { enabled: false, enforce: true } } })
  const a2 = noDecision.agent()
  await turnStopping(noDecision.made, { agent: a2, turn: 1 })
  assert.equal(a2.steers.length, 0)
  noDecision.plugin.dispose()

  const globalOff = setup({ config: { enabled: false } })
  const a3 = globalOff.agent()
  await turnStopping(globalOff.made, { agent: a3, turn: 1 })
  assert.equal(a3.steers.length, 0)
  globalOff.plugin.dispose()

  const run = setup()
  const outside = run.agent({ cwd: tempHome('outside') })
  await turnStopping(run.made, { agent: outside, turn: 1 })
  assert.equal(outside.steers.length, 0)

  const sub = run.agent({ header: { parentSession: 'session-fixture-parent' } })
  await turnStopping(run.made, { agent: sub, turn: 1 })
  assert.equal(sub.steers.length, 0)

  const aborted = run.agent({ id: 'session-fixture-aborted' })
  await turnStopping(run.made, { agent: aborted, turn: 1, signal: { aborted: true } })
  assert.equal(aborted.steers.length, 0)
  assert.equal(nudgeEvents(run.plugin).length, 0)
  run.plugin.dispose()

  const subOpen = setup({ config: { excludeSubagents: false } })
  const child = subOpen.agent({ id: 'session-fixture-sub-open', header: { origin: 'subagent' } })
  await turnStopping(subOpen.made, { agent: child, turn: 1 })
  assert.equal(child.steers.length, 1)
  subOpen.plugin.dispose()
})

test('turn-stopping is defensive: throwing/missing steer, broken eventAt or unavailable seq warns, never throws, never steers falsely and records no event', async () => {
  const { made, plugin, agent } = setup()

  const throwing = agent({
    id: 'session-fixture-throw',
    steer() {
      throw new Error('steer refused')
    },
  })
  await assert.doesNotReject(() => turnStopping(made, { agent: throwing, turn: 1 }))
  assert.equal(nudgeEvents(plugin).length, 0, 'failed steer records no ledger event')
  assert.ok(made.calls.warnings.some(line => line.includes('steer')), made.calls.warnings.join(' | '))

  const noSteer = agent({ id: 'session-fixture-no-steer', steer: null })
  await assert.doesNotReject(() => turnStopping(made, { agent: noSteer, turn: 1 }))
  assert.equal(nudgeEvents(plugin).length, 0)
  assert.ok(made.calls.warnings.some(line => line.includes('steer')), made.calls.warnings.join(' | '))

  // eventAt throwing -> indeterminate (null) -> 0 steers, 0 ledger events, warning logged.
  const warnBeforeThrow = made.calls.warnings.length
  const brokenSession = agent({ id: 'session-fixture-broken-eventat' })
  brokenSession.session.seq = 3
  brokenSession.session.eventAt = () => { throw new Error('corrupt log') }
  await assert.doesNotReject(() => turnStopping(made, { agent: brokenSession, turn: 1 }))
  assert.equal(brokenSession.steers.length, 0, 'eventAt error skips steer instead of treating as not-asked')
  assert.equal(nudgeEvents(plugin).length, 0, 'eventAt error records no ledger event')
  assert.ok(made.calls.warnings.slice(warnBeforeThrow).some(line => line.includes('decision scan unavailable')), made.calls.warnings.join(' | '))

  // Unavailable session.seq -> indeterminate (null) -> 0 steers, 0 ledger events, warning logged.
  const warnBeforeSeq = made.calls.warnings.length
  const badSeq = agent({ id: 'session-fixture-bad-seq' })
  badSeq.session.seq = undefined
  await assert.doesNotReject(() => turnStopping(made, { agent: badSeq, turn: 1 }))
  assert.equal(badSeq.steers.length, 0)
  assert.equal(nudgeEvents(plugin).length, 0)
  assert.ok(made.calls.warnings.slice(warnBeforeSeq).some(line => line.includes('decision scan unavailable')))

  plugin.dispose()
})

test('an unreadable surface or event gap is unknown, never a guessed terminal verdict (P1-4)', async () => {
  const { made, plugin, agent } = setup()

  // A hole between the end of the turn and its only assistant message: the
  // terminal verdict is unknown, so warn and skip rather than guess.
  const gap = agent({
    id: 'session-fixture-gap',
    events: [
      {
        seq: 0,
        type: 'assistant/message',
        data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '已完成，无需决策' }] } },
      },
      { seq: 2, type: 'tool/call', data: { turn: 1, step: 2, callId: 'c1', name: 'read', arguments: '{}' } },
    ],
  })
  const warnBeforeGap = made.calls.warnings.length
  await turnStopping(made, { agent: gap, turn: 1 })
  assert.equal(gap.steers.length, 0, 'a gap in the scan range is indeterminate, not a false nudge')
  assert.equal(nudgeEvents(plugin).filter(ev => ev.sessionId === 'session-fixture-gap').length, 0)
  assert.ok(made.calls.warnings.slice(warnBeforeGap).some(line => line.includes('decision scan unavailable')), made.calls.warnings.join(' | '))

  // A fractional seq is not a valid event index: indeterminate, not false.
  const fractional = agent({ id: 'session-fixture-fractional', seq: 0.5 })
  const warnBeforeFractional = made.calls.warnings.length
  await turnStopping(made, { agent: fractional, turn: 1 })
  assert.equal(fractional.steers.length, 0, 'a non-integer session.seq is indeterminate, not a false nudge')
  assert.equal(nudgeEvents(plugin).filter(ev => ev.sessionId === 'session-fixture-fractional').length, 0)
  assert.ok(made.calls.warnings.slice(warnBeforeFractional).some(line => line.includes('decision scan unavailable')), made.calls.warnings.join(' | '))

  // A partial rule-surface read is not evidence that this turn's rule is absent:
  // warn and skip injection instead of duplicating the rule on a remount.
  const persistedRule = logEventOf(buildDecisionRuleMessage({ turn: 1 }), { seq: 0, time: T0 })
  const partialRule = agent({ id: 'session-fixture-partial-rule', surface: [persistedRule] })
  partialRule.session.surface.nodes = [0, 1]
  partialRule.session.seq = 2
  partialRule.session.eventAt = (seq) => {
    if (seq === 0) return persistedRule
    throw new Error('corrupt log')
  }
  const warnBeforeRule = made.calls.warnings.length
  const partialStep = await preStep(made, { agent: partialRule, turn: 1, step: 1 })
  assert.equal(decisionNotices(partialStep).length, 0, 'partial surface suppresses injection instead of duplicating the rule')
  assert.ok(made.calls.warnings.slice(warnBeforeRule).some(line => line.includes('decision surface unavailable')), made.calls.warnings.join(' | '))

  // The same tri-state applies before the nudge: an unreadable surface skips the
  // steer rather than risking a second nudge for the same turn.
  const partialNudge = agent({ id: 'session-fixture-partial-nudge' })
  partialNudge.session.surface.nodes = [0]
  partialNudge.session.seq = 1
  partialNudge.session.eventAt = () => { throw new Error('corrupt log') }
  const warnBeforeNudge = made.calls.warnings.length
  await turnStopping(made, { agent: partialNudge, turn: 1 })
  assert.equal(partialNudge.steers.length, 0, 'partial surface suppresses the nudge instead of risking a duplicate')
  assert.equal(nudgeEvents(plugin).filter(ev => ev.sessionId === 'session-fixture-partial-nudge').length, 0)
  assert.ok(made.calls.warnings.slice(warnBeforeNudge).some(line => line.includes('decision surface unavailable')), made.calls.warnings.join(' | '))

  plugin.dispose()
})

test('a surface gap keeps the readable suffix for relay idempotency while decision queries stay unknown (P1-5)', () => {
  const { plugin, agent } = setup()
  const gap = agent({ id: 'session-fixture-gap-surface' })
  gap.session.surface.nodes = [0, 1, 2]
  gap.session.seq = 3
  gap.session.eventAt = (seq) => {
    if (seq === 0) return logEventOf(message('hello'), { seq: 0, time: T0 })
    if (seq === 1) return undefined
    if (seq === 2) return logEventOf(message(`${RELAY_DUE_MARKER} relay notice`, RELAY_SOURCE), { seq: 2, time: T0 })
    return undefined
  }

  // The readable suffix (including the relay notice after the hole) must stay
  // visible to the non-decision callers, or relay_due would be re-injected.
  assert.equal(surfaceMessages(gap).length, 2)
  assert.equal(alreadyInjected(gap), true, 'a hole must not hide an already-injected relay notice after it')
  // The decision gate alone treats the incomplete read as unknown.
  assert.equal(hasDecisionMessage(gap, 'decision_rule', 1), null)

  plugin.dispose()
})

test('failed or missing steer is attempted at most once per session per turn', async () => {
  const { made, plugin, agent } = setup()

  let attempts = 0
  const throwing = agent({
    id: 'session-fixture-retry-once',
    steer() {
      attempts += 1
      throw new Error('steer failed')
    },
  })
  await turnStopping(made, { agent: throwing, turn: 1 })
  await turnStopping(made, { agent: throwing, turn: 1 })
  assert.equal(attempts, 1, 'same-turn stopping does not retry a failed steer')
  assert.equal(nudgeEvents(plugin).length, 0, 'failed steer records no event')
  assert.equal(made.calls.warnings.filter(line => line.includes('decision nudge steer failed')).length, 1)

  // Missing steer also attempts/warns at most once per turn.
  const noSteer = agent({ id: 'session-fixture-nosteer-once', steer: null })
  await turnStopping(made, { agent: noSteer, turn: 1 })
  await turnStopping(made, { agent: noSteer, turn: 1 })
  assert.equal(made.calls.warnings.filter(line => line.includes('agent.steer unavailable')).length, 1)
  assert.equal(nudgeEvents(plugin).length, 0)

  // Next turn gets its own single attempt.
  await turnStopping(made, { agent: throwing, turn: 2 })
  assert.equal(attempts, 2, 'next turn is attempted once')

  plugin.dispose()
})

test('remount idempotency: when surface already holds this turn decision_rule and decision_nudge, a fresh mount neither re-injects nor re-steers', async () => {
  const firstRun = setup()
  const sessionId = 'session-fixture-remount'
  const cwd = join(firstRun.workspace, 'sub')

  // Mount 1: turn 1 injects rule and steers nudge.
  const a1 = makeAgent({ cwd, id: sessionId, events: [{ type: 'turn/start', data: { turn: 1 } }] })
  const step1 = await preStep(firstRun.made, { agent: a1, turn: 1, step: 1 })
  const injectedRule = decisionNotices(step1)[0]
  assert.ok(injectedRule)
  await turnStopping(firstRun.made, { agent: a1, turn: 1 })
  assert.equal(a1.steers.length, 1)
  const steeredNudge = a1.steers[0]
  firstRun.plugin.dispose()

  // Mount 2 (fresh in-memory maps): durable surface already contains turn 1 rule & nudge.
  const made2 = makeCtx()
  const plugin2 = mountPlugin(made2.ctx, demoConfig(firstRun.workspace), { home: firstRun.home, now: firstRun.time.fn })
  const persistedRule = logEventOf(injectedRule, { seq: 1, time: T0 })
  const persistedNudge = logEventOf(steeredNudge, { seq: 2, time: T0 })
  const a2 = makeAgent({
    cwd,
    id: sessionId,
    surface: [persistedRule, persistedNudge],
    events: [{ type: 'turn/start', data: { turn: 1 } }],
  })

  // Same turn 1 after remount: neither re-injects nor re-steers.
  const stepAfterRemount = await preStep(made2, { agent: a2, turn: 1, step: 2 })
  assert.equal(decisionNotices(stepAfterRemount).length, 0, 'surface decision_rule suppresses re-injection across remount')
  await turnStopping(made2, { agent: a2, turn: 1 })
  assert.equal(a2.steers.length, 0, 'surface decision_nudge suppresses re-steer across remount')
  assert.equal(nudgeEvents(plugin2).length, 1, 'ledger stays at the single event from mount 1')

  // Turn 2 after remount: surface only has turn 1, so turn 2 injects and steers normally.
  a2.session.pushEvent({ type: 'turn/start', data: { turn: 2 } })
  const turn2Step = await preStep(made2, { agent: a2, turn: 2, step: 1 })
  assert.equal(decisionNotices(turn2Step).length, 1)
  await turnStopping(made2, { agent: a2, turn: 2 })
  assert.equal(a2.steers.length, 1)

  plugin2.dispose()
})

test('per-session rule and nudge maps are bounded at 5000 entries and evict oldest first', async () => {
  const { made, plugin, agent } = setup()
  const firstId = 'session-fixture-cap-0'
  // Fake agent does not persist injected/steered messages back onto `surface`,
  // which isolates and verifies the 5,000-entry Map eviction mechanism itself.
  const first = agent({ id: firstId })

  // Populate 5001 distinct sessions in both maps.
  assert.equal(decisionNotices(await preStep(made, { agent: first, turn: 1, step: 1 })).length, 1)
  await turnStopping(made, { agent: first, turn: 1 })
  assert.equal(first.steers.length, 1)

  for (let i = 1; i <= 5_000; i += 1) {
    const other = agent({ id: `session-fixture-cap-${i}` })
    await preStep(made, { agent: other, turn: 1, step: 1 })
    await turnStopping(made, { agent: other, turn: 1 })
  }

  // Session 0 was evicted from both in-memory maps by the 5001st session.
  assert.equal(decisionNotices(await preStep(made, { agent: first, turn: 1, step: 2 })).length, 1, 'oldest session evicted from rule map')
  await turnStopping(made, { agent: first, turn: 1 })
  assert.equal(first.steers.length, 2, 'oldest session evicted from nudge map (ledger key still deduplicates)')

  plugin.dispose()
})

// ---------------------------------------------------------------------------
// 3. Configuration, stats kind, relay_status & native schema
// ---------------------------------------------------------------------------

test('decision config: defaults, boolean validation, unknown field warning, sanitize repair and EVENT_KINDS', () => {
  assert.equal(EVENT_KINDS.includes('decision_nudge'), true)
  assert.deepEqual(defaultConfig().decision, { enabled: true, enforce: true })

  const valid = validateConfig({ decision: { enabled: false, enforce: false } })
  assert.equal(valid.ok, true)
  assert.deepEqual(valid.config.decision, { enabled: false, enforce: false })

  const partial = validateConfig({ decision: { enforce: false } })
  assert.equal(partial.ok, true)
  assert.deepEqual(partial.config.decision, { enabled: true, enforce: false })

  const badType = validateConfig({ decision: 'always' })
  assert.equal(badType.ok, false)
  assert.deepEqual(badType.errors.map(e => `${e.field}:${e.code}`), ['decision:invalid_type'])

  const badFields = validateConfig({ decision: { enabled: 1, enforce: 'no' } })
  assert.equal(badFields.ok, false)
  assert.deepEqual(badFields.errors.map(e => `${e.field}:${e.code}`), ['decision.enabled:not_boolean', 'decision.enforce:not_boolean'])

  const unknown = validateConfig({ decision: { enabled: true, extra: 42 } })
  assert.equal(unknown.ok, true)
  assert.deepEqual(unknown.config.decision, { enabled: true, enforce: true })
  assert.ok(unknown.warnings.some(w => w.field === 'decision.extra' && w.code === 'unknown_field'))

  const repaired = sanitizeConfig({ decision: { enabled: 'bad' } })
  assert.equal(repaired.ok, true)
  assert.deepEqual(repaired.config.decision, { enabled: true, enforce: true })

  const merged = validateAndMerge(defaultConfig(), { decision: { enforce: false } })
  assert.equal(merged.ok, true)
  assert.deepEqual(merged.config.decision, { enabled: true, enforce: false })
})

test('relay_status exposes live decision view and mentions the decision constraint in its description', async () => {
  const { made, plugin, agent } = setup()
  const tool = made.tools.get('relay_status')
  assert.ok(tool.description.includes('ask_user_question'), 'relay_status description mentions the decision constraint')

  const initial = await tool.execute({}, { agent: agent() })
  assert.deepEqual(initial.decision, { enabled: true, enforce: true })

  await plugin.saveConfig({ decision: { enabled: true, enforce: false } })
  const updated = await tool.execute({}, { agent: agent() })
  assert.deepEqual(updated.decision, { enabled: true, enforce: false })

  plugin.dispose()
})

test('native schema accepts decision and exposes it as volatile when @deepseek-ai/schemastery is available', (t) => {
  let Schema
  try {
    const require = createRequire(import.meta.url)
    const loaded = require('@deepseek-ai/schemastery')
    Schema = typeof loaded === 'function' ? loaded : loaded?.default
  } catch {
    return t.skip('@deepseek-ai/schemastery is not resolvable here')
  }
  const Config = entry.Config ?? buildConfigSchema(Schema)
  assert.equal(Config.dict.decision.meta.volatile, true, 'decision is a top-level volatile field')
  assert.equal(Config.dict.decision.dict.enabled.meta.volatile, undefined, 'nested fields are not volatile')
  assert.equal(Config.dict.decision.dict.enforce.meta.volatile, undefined, 'nested fields are not volatile')

  const defaults = Config({})
  assert.equal(isVolatileRef(defaults.decision), true)
  assert.deepEqual(unwrapVolatile(defaults.decision), { enabled: true, enforce: true })

  const custom = Config({ decision: { enabled: false, enforce: false } })
  assert.deepEqual(unwrapVolatile(custom.decision), { enabled: false, enforce: false })

  assert.throws(() => Config({ decision: { enabled: 'yes' } }), 'invalid boolean is refused by the real schema')
})
