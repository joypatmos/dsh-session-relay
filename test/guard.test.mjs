/**
 * The `agent/pre-step` guard: threshold boundaries, one notice per session,
 * the short-circuits (disabled, non-workspace, subagent), the wording of the
 * notice, the fact that the soft line is display-only, and the full-access
 * lift of a path rule authorized by the read-only host file.
 */

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { FAILOVER_MARKER, RELAY_DUE_MARKER, RELAY_SOURCE, buildFailoverMessage, classifyRelayText, parseMeta } from '../src/protocol.js'
import {
  clock, demoConfig, logEventOf, makeAgent, makeCtx, message, mountPlugin, pathRule, preStep, PROJECT_ID, projectIdRule,
  tempHome, writeFullAccess,
} from './helpers.mjs'

const T0 = 1_766_000_000_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * A mounted plugin with one `path` workspace and a controllable clock.
 * `config.workspaces` replaces the rule list (the default is one path rule
 * for `workspace`). The host authorization file is written by each test that
 * needs a lift, so its timing stays visible.
 */
function fakeCompactionEngine() {
  return { async compactIfNeeded() { return null }, async compactPressure() { return null }, async compactRegion() { return null } }
}

function setup({ pressure = 100_000, config, ...ctxOptions } = {}) {
  const home = tempHome('guard')
  const workspace = join(home, 'ws')
  mkdirSync(workspace, { recursive: true })
  const time = clock(T0)
  // A benign engine present like the real host, so the compaction guard is
  // armed and these pressure / full-access tests stay free of guard-heal rows.
  const engine = ctxOptions.compaction === undefined
    ? fakeCompactionEngine()
    : ctxOptions.compaction
  const made = makeCtx({ pressure, compaction: engine, ...ctxOptions })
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

const textOf = target => target.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
const relayNotices = decision => decision.messages.filter(item => item.source?.kind === 'session-relay')
const nonDecisionMessages = decision => decision.messages.filter(item => item.source?.kind !== 'session-relay-decision')
const relayEvents = plugin => plugin.stats.recent({ limit: 100, kind: 'relay_due' })
// Excludes compaction_guard lifecycle rows (armed on mount / lost on dispose); these tests assert grant/relay rows.
const nonGuardRows = stats => stats.recent({ limit: 100 }).filter(event => event.kind !== 'compaction_guard')

test('below the hard line nothing is injected or counted; at and above it exactly one notice is folded in', async () => {
  const low = setup({ pressure: 449_000 })
  const untouched = await preStep(low.made, { agent: low.agent(), messages: [message('continue')] })
  assert.equal(nonDecisionMessages(untouched).length, 1, 'no relay notice is folded below the hard line')
  assert.equal(untouched.messages[0].content[0].text, 'continue')
  assert.deepEqual(relayEvents(low.plugin), [], 'no relay_due below the hard line')

  for (const pressure of [450_000, 451_234]) {
    const { made, plugin, agent } = setup({ pressure })
    const own = message('continue', 'user', 'msg-fixture-user-1')
    const session = agent({ id: `session-fixture-${pressure}` })
    const decision = await preStep(made, { agent: session, messages: [own] })
    assert.equal(decision.kind, 'enter')
    assert.equal(nonDecisionMessages(decision).length, 2, 'the original message is kept and one relay notice is appended')
    assert.equal(decision.messages[0], own)
    const notice = relayNotices(decision)[0]
    assert.match(notice.id, UUID, 'the plugin generates the message id itself')
    assert.equal(notice.role, 'user')
    assert.equal(notice.source.kind, 'session-relay')
    assert.equal(notice.source.form, 'notice')
    assert.ok(textOf(notice).includes(RELAY_DUE_MARKER))
    assert.ok(textOf(notice).includes('schedule_create(target=new_once'))
    assert.ok(textOf(notice).includes('suggested_rrule'))
    assert.ok(textOf(notice).includes('not_future'))
    assert.ok(textOf(notice).includes('年份'))
    assert.ok(textOf(notice).includes('不得要求用户手动'))
    assert.ok(textOf(notice).includes('选项里不得出现「手动新建/开启会话」'))
    assert.ok(textOf(notice).includes('不得重复排程'))

    const events = relayEvents(plugin)
    assert.equal(events.length, 1)
    assert.equal(events[0].key, `relay_due#${notice.id}`, 'the ledger identity is the injected message id')
    assert.equal(events[0].origin, 'live')
    assert.equal(events[0].sessionId, session.session.id)
    assert.equal(events[0].cwd, session.session.header.cwd)
    assert.equal(events[0].workspaceId, 'demo')
    assert.equal(events[0].pressureTokens, pressure)
    assert.equal(events[0].thresholdTokens, 450_000)
    assert.equal(events[0].soft, 430_000)
    assert.equal(events[0].emergency, 480_000)
    assert.equal(events[0].model, 'deepseek-v4.1-flash:1017', 'the route of the step is recorded')
    assert.equal(events[0].provider, 'ollama')
    assert.equal(plugin.stats.session(events[0].sessionId).relayDue, 1)
  }
})

test('crossing the soft line produces no event and no count; it only shows in relay_status', async () => {
  const { made, plugin, agent } = setup({ pressure: 435_000 })
  const own = agent()
  const decision = await preStep(made, { agent: own })
  assert.equal(relayNotices(decision).length, 0, 'the soft line injects no relay notice')
  assert.deepEqual(nonGuardRows(plugin.stats), [], 'no relay or grant event of any kind')
  assert.equal(plugin.stats.aggregate({ range: 'all' }).totals.relayDue, 0)
  assert.equal(plugin.stats.session(own.session.id).relayDue, 0)
  // The session itself is still monitored.
  assert.equal(plugin.stats.session(own.session.id).matched, true)
  const status = await made.tools.get('relay_status').execute({}, { agent: own })
  assert.equal(status.state, 'SOFT')
  assert.equal(status.thresholds.soft, 430_000)
  assert.equal(status.thresholds.hard, 450_000)
  assert.equal(status.thresholds.emergency, 480_000)
  assert.equal(status.relayInjected, false)

  const normal = setup({ pressure: 100_000 })
  await preStep(normal.made, { agent: normal.agent() })
  const calm = await normal.made.tools.get('relay_status').execute({}, { agent: normal.agent() })
  assert.equal(calm.state, 'NORMAL')
})

test('the notice is injected once per session: a notice already on the durable surface suppresses the next one', async () => {
  const { made, plugin, agent } = setup({ pressure: 460_000 })
  const first = await preStep(made, { agent: agent() })
  assert.equal(relayNotices(first).length, 1)
  // DSH has committed the notice as a user/message event of the session log.
  const persisted = logEventOf(relayNotices(first)[0], { seq: 7, time: T0 })
  const again = await preStep(made, { agent: agent({ surface: [persisted] }) })
  assert.equal(relayNotices(again).length, 0, 'no second notice')
  assert.equal(relayEvents(plugin).length, 1, 'and no second relay_due')
  // A notice of the previous plugin version (no message id) counts as well.
  const legacy = message(`${RELAY_DUE_MARKER} 上下文已达 451,234 tokens（阈值 450,000）。`, 'session-relay')
  const afterLegacy = await preStep(made, { agent: agent({ id: 'session-fixture-legacy', surface: [{ type: 'user/message', seq: 3, time: T0, data: legacy }] }) })
  assert.equal(relayNotices(afterLegacy).length, 0)
  assert.equal(relayEvents(plugin).length, 1)
})

test('a failover notice already on the surface does not suppress relay_due; once relay_due lands, a later high-pressure step does not duplicate it', async () => {
  const { made, plugin, agent } = setup({
    pressure: 257_335,
    config: {
      softThresholdTokens: 200_000,
      thresholdTokens: 220_000,
      emergencyThresholdTokens: 250_000,
    },
  })
  const sessionId = 'session-fixture-failover-then-relay'
  const failoverMsg = buildFailoverMessage({
    from: 'ollama',
    to: { provider: 'deepseek-account', model: 'deepseek-flash', effort: 'max' },
    code: 'SERVER',
  })
  assert.equal(failoverMsg.source.kind, RELAY_SOURCE)
  assert.ok(textOf(failoverMsg).includes(FAILOVER_MARKER))

  // Step 1: surface 已有 failover 通知且压力超过硬线 -> 必须折叠一条 relay_due，且仅追加 1 条 relay_due 事件
  const failoverOnSurface = logEventOf(failoverMsg, { seq: 1, time: T0 })
  const withFailover = agent({ id: sessionId, surface: [failoverOnSurface] })
  const statusBefore = await made.tools.get('relay_status').execute({}, { agent: withFailover })
  assert.equal(statusBefore.relayInjected, false, 'relay_status must report relayInjected=false when only failover is on surface')

  const first = await preStep(made, { agent: withFailover, turn: 1, step: 1 })
  const injected = relayNotices(first)
  assert.equal(injected.length, 1, 'failover on surface must not suppress relay_due')
  assert.equal(classifyRelayText(textOf(injected[0])), 'relay_due')
  assert.ok(textOf(injected[0]).includes(RELAY_DUE_MARKER))
  assert.equal(relayEvents(plugin).length, 1, 'stats must record exactly one relay_due event')
  assert.equal(relayEvents(plugin)[0].key, `relay_due#${injected[0].id}`)
  assert.equal(plugin.stats.session(sessionId).relayDue, 1)

  // Step 2: relay_due 落到 surface 之后，再次遇到高于阈值的 pre-step -> 不得重复注入，也不得再记事件
  const relayOnSurface = logEventOf(injected[0], { seq: 2, time: T0 + 1000 })
  const withBoth = agent({ id: sessionId, surface: [failoverOnSurface, relayOnSurface] })
  const statusAfter = await made.tools.get('relay_status').execute({}, { agent: withBoth })
  assert.equal(statusAfter.relayInjected, true, 'relay_status must report relayInjected=true once relay_due is on surface')

  const second = await preStep(made, { agent: withBoth, turn: 1, step: 2 })
  assert.equal(relayNotices(second).length, 0, 'once relay_due is on surface, a later high-pressure step must not inject again')
  assert.equal(relayEvents(plugin).length, 1, 'stats must still have exactly one relay_due event')
  assert.equal(plugin.stats.session(sessionId).relayDue, 1)

  plugin.dispose()
})

test('the emergency line switches to the urgent wording', async () => {
  const urgent = setup({ pressure: 490_000 })
  const decision = await preStep(urgent.made, { agent: urgent.agent() })
  const text = textOf(decision.messages[0])
  assert.ok(text.includes(`${RELAY_DUE_MARKER}[紧急]`), text)
  assert.ok(text.includes('立即停止一切新步骤'), text)
  assert.ok(text.includes('490,000') && text.includes('480,000'), 'the measured pressure and the emergency line are stated')
  assert.equal(parseMeta(text).urgent, 1)
  assert.equal(decision.messages[0].source.summary, 'Context emergency line reached — relay now')

  const regular = setup({ pressure: 460_000 })
  const plain = textOf((await preStep(regular.made, { agent: regular.agent() })).messages[0])
  assert.equal(plain.includes('[紧急]'), false, 'no urgent wording below the emergency line')
  assert.equal(parseMeta(plain).urgent, undefined)
  assert.ok(plain.includes('460,000') && plain.includes('450,000'), 'the measured pressure and the hard line are stated')
})

test('the notice states the numbers, the policy, the effective reviewer chain and the read-only rule', async () => {
  const { made, workspace, agent } = setup({ pressure: 455_000 })
  const text = textOf((await preStep(made, { agent: agent() })).messages[0])
  for (const expected of ['455,000', '450,000', '430,000', '480,000', 'docs/SESSION_RELAY_POLICY_2b9998bd.md']) {
    assert.ok(text.includes(expected), `the notice names ${expected}`)
  }
  for (const candidate of ['kimi-a/k3.1-pro', 'kimi-b/k3.1-pro', 'kimi-c/k3.1-pro']) {
    assert.ok(text.includes(candidate), `every enabled candidate is listed (${candidate})`)
  }
  assert.ok(text.includes('effort=high'), 'the configured effort is part of the chain')
  assert.ok(text.includes('relay_reviewers(action=pick)'), 'the lead is told how to pick the reviewer')
  assert.ok(text.includes('旧会话只读'), 'the old session is declared read-only')
  // Catalog visibility is never presented as availability or verification
  // (`first-available` is only the name of the strategy).
  assert.ok(text.includes('「目录可见」仅表示模型目录已登记，未验证额度/凭据'))
  assert.doesNotMatch(text.replaceAll('first-available', ''), /已验证可用|额度可用|\bavailable\b|\bverified\b/i)
  // Without the project relay tool the generic wording is used.
  assert.ok(text.includes('按项目约定起草 handoff'))
  assert.equal(text.includes('tools/session_relay.py'), false)

  // With the project relay tool present, the notice names it.
  mkdirSync(join(workspace, 'tools'), { recursive: true })
  writeFileSync(join(workspace, 'tools', 'session_relay.py'), '# fixture\n')
  const tooled = textOf((await preStep(made, { agent: agent({ id: 'session-fixture-tool' }) })).messages[0])
  assert.ok(tooled.includes('python3 tools/session_relay.py draft'))
  assert.ok(tooled.includes('validate 通过后交复核方'))
})

test('only the enabled reviewer candidates are listed', async () => {
  const { made, agent } = setup({
    pressure: 460_000,
    config: {
      reviewers: {
        strategy: 'first-available',
        effort: 'max',
        candidates: [
          { id: 'kimi-a/k3.1-pro', provider: 'kimi-a', model: 'k3.1-pro', label: 'Kimi A', enabled: false },
          { id: 'kimi-b/k3.1-pro', provider: 'kimi-b', model: 'k3.1-pro', label: 'Kimi B', enabled: true },
          { id: 'kimi-c/k3.1-pro', provider: 'kimi-c', model: 'k3.1-pro', label: 'Kimi C', enabled: false },
        ],
      },
    },
  })
  const text = textOf((await preStep(made, { agent: agent() })).messages[0])
  assert.ok(text.includes('kimi-b/k3.1-pro'), 'the enabled candidate is the effective chain')
  assert.equal(text.includes('kimi-a/'), false)
  assert.equal(text.includes('kimi-c/'), false)
  assert.ok(text.includes('另有 2 个已禁用候选未列入'))
  assert.ok(text.includes('effort=max'))
})

test('enabled=false short-circuits the guard but keeps the tools', async () => {
  const { made, plugin, agent } = setup({ pressure: 490_000, config: { enabled: false } })
  const own = agent()
  assert.equal((await preStep(made, { agent: own })).messages.length, 0)
  assert.deepEqual(nonGuardRows(plugin.stats), [])
  assert.equal(plugin.stats.session(own.session.id), undefined, 'a disabled plugin does not even track the session')
  assert.deepEqual([...made.tools.keys()], ['relay_status', 'relay_route', 'relay_lead', 'relay_worker', 'relay_stats', 'relay_reviewers', 'relay_handoff_check'])
  const health = await new Promise(resolve => plugin.router({ url: '/api/dsh-session-relay/health', method: 'GET', headers: {} }, fakeResponse(resolve)))
  assert.equal(health.json().active, false)
})

test('a cwd outside every workspace rule is left alone', async () => {
  const { made, plugin, agent } = setup({ pressure: 490_000 })
  const elsewhere = tempHome('elsewhere')
  const decision = await preStep(made, { agent: agent({ cwd: elsewhere }) })
  assert.equal(decision.messages.length, 0)
  assert.deepEqual(nonGuardRows(plugin.stats), [])
  // …while the same session inside the workspace is monitored.
  assert.equal(relayNotices(await preStep(made, { agent: agent() })).length, 1)
})

test('subagent sessions neither inject nor get tracked, unless they are explicitly included', async () => {
  for (const header of [{ parentSession: 'session-fixture-parent' }, { origin: 'subagent', delegationDepth: 1 }]) {
    const { made, plugin, agent } = setup({ pressure: 490_000 })
    const child = agent({ id: 'session-fixture-child', header })
    assert.equal((await preStep(made, { agent: child })).messages.length, 0, JSON.stringify(header))
    assert.deepEqual(nonGuardRows(plugin.stats), [])
  }
  const open = setup({ pressure: 490_000, config: { excludeSubagents: false } })
  assert.equal(relayNotices(await preStep(open.made, { agent: open.agent({ header: { origin: 'subagent' } }) })).length, 1)
})

test('a rejected step and a step without pressure pass through untouched', async () => {
  const { made, plugin, agent } = setup({ pressure: 490_000 })
  const reject = { kind: 'reject' }
  assert.equal(await preStep(made, { agent: agent(), next: async () => reject }), reject)
  assert.deepEqual(nonGuardRows(plugin.stats), [])

  const blind = setup({ pressure: () => null })
  const unknown = blind.agent()
  assert.equal(relayNotices(await preStep(blind.made, { agent: unknown })).length, 0, 'an unknown pressure never injects a relay notice')
  // The session is still monitored — the pressure is simply not known.
  assert.equal(blind.plugin.stats.session(unknown.session.id).matched, true)
  assert.equal(blind.plugin.stats.session(unknown.session.id).pressurePeak, 0)
  assert.equal(relayEvents(blind.plugin).length, 0)
  const thrown = setup({ pressure: () => { throw new Error('meter offline') } })
  assert.equal(relayNotices(await preStep(thrown.made, { agent: thrown.agent() })).length, 0)
  assert.equal(thrown.made.calls.warnings.some(line => line.includes('guard failed')), false, 'a meter failure is an ordinary "unknown", not a plugin error')
})

test('injectOnThreshold=false and the session index: activity is still recorded', async () => {
  const quiet = setup({ pressure: 490_000, config: { injectOnThreshold: false } })
  assert.equal(relayNotices(await preStep(quiet.made, { agent: quiet.agent() })).length, 0)
  assert.deepEqual(nonGuardRows(quiet.plugin.stats), [])
  assert.equal(quiet.plugin.stats.session(quiet.agent().session.id).matched, true)

  const { made, plugin, time, agent } = setup({ pressure: 120_000 })
  const own = agent({ id: 'session-fixture-activity' })
  await preStep(made, { agent: own })
  time.tick(60_000)
  await preStep(made, { agent: own })
  time.tick(10 * 60_000)
  await preStep(made, { agent: own })
  const row = plugin.stats.session(own.session.id)
  assert.equal(row.cwd, own.session.header.cwd)
  assert.equal(row.workspaceId, 'demo')
  assert.equal(row.label, 'Demo')
  assert.equal(row.firstSeen, T0 - 60_000, 'firstSeen comes from the session header')
  assert.equal(row.lastSeen, T0 + 11 * 60_000)
  assert.equal(row.activeMs, 60_000, 'only gaps of at most five minutes count as active time')
  assert.equal(row.pressurePeak, 120_000)
  assert.equal(row.relayDue, 0)
})

test('a guard failure never breaks the step', async () => {
  const { made, plugin, agent } = setup({ pressure: 490_000 })
  plugin.stats.noteActivity = () => { throw new Error('disk full') }
  const own = agent()
  const decision = await preStep(made, { agent: own })
  assert.equal(decision.kind, 'enter', 'the step goes on without the notice')
  assert.equal(decision.messages.length, 0)
  assert.ok(made.calls.warnings.some(line => line.includes('pre-step guard failed')), made.calls.warnings.join(' | '))
})

test('thresholds are read on every step: a saved change applies without a remount', async () => {
  const { made, plugin, agent } = setup({ pressure: 460_000 })
  assert.equal(relayNotices(await preStep(made, { agent: agent({ id: 'session-fixture-before' }) })).length, 1)
  const saved = await plugin.saveConfig({ thresholdTokens: 470_000, softThresholdTokens: 460_000, emergencyThresholdTokens: 490_000 })
  assert.equal(saved.ok, true)
  assert.equal(plugin.get().thresholdTokens, 470_000, 'the new hard line is live at once')
  const after = await preStep(made, { agent: agent({ id: 'session-fixture-after' }) })
  assert.equal(relayNotices(after).length, 0, '460k no longer reaches the hard line')
  const status = await made.tools.get('relay_status').execute({}, { agent: agent({ id: 'session-fixture-status' }) })
  assert.equal(status.state, 'SOFT', 'the same pressure now reads as SOFT')
  assert.deepEqual(status.thresholds, { soft: 460_000, hard: 470_000, emergency: 490_000, emergencyActive: false })
  assert.equal(status.statsSummary.relayDue, 1, 'the stats summary reflects the ledger')
})

test('relay_status reports the live configuration, the matched workspace and the reviewer catalog', async () => {
  const models = { 'kimi-a': [{ id: 'other-model' }], 'kimi-b': [{ id: 'k3.1-pro', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }] }
  const { made, plugin, agent } = setup({ pressure: 490_000, models, providers: ['kimi-a', 'kimi-b'] })
  const own = agent()
  const status = await made.tools.get('relay_status').execute({}, { agent: own })
  assert.equal(status.ok, true)
  assert.equal(status.policy, 'docs/SESSION_RELAY_POLICY_2b9998bd.md')
  assert.equal(status.inProject, true)
  assert.equal(status.workspace.workspaceId, 'demo')
  assert.equal(status.workspace.match, 'path')
  assert.equal(status.state, 'RELAY_DUE')
  assert.equal(status.thresholds.emergencyActive, true)
  assert.equal(status.ratio, Number((490_000 / 1_048_576).toFixed(3)))
  assert.equal(status.permissionPreset, 'workspace-write')
  assert.equal(status.relayInjected, false)
  assert.equal(status.bootstrapSession, false)
  assert.equal(status.currentRouteAllowed, true, 'the default route is relay route A')
  assert.deepEqual(status.routes.map(route => route.priority), ['A', 'B', 'C'])
  assert.equal(status.persistence, 'file')
  assert.equal(status.configSource, 'file fallback')
  assert.equal(status.autoFailover, true)
  assert.equal(status.maxFailovers, 2)
  assert.equal(status.reviewers.probed, false)
  assert.equal(status.reviewers.strategy, 'first-available')
  assert.deepEqual(status.reviewers.providers, ['kimi-a', 'kimi-b', 'kimi-c'])
  const byProvider = Object.fromEntries(status.reviewers.candidates.map(candidate => [candidate.provider, candidate]))
  assert.equal(byProvider['kimi-a'].catalogAvailable, false, 'listed provider, but not this model')
  assert.equal(byProvider['kimi-b'].catalogAvailable, true)
  assert.deepEqual(byProvider['kimi-b'].efforts, ['low', 'high'])
  assert.equal(byProvider['kimi-b'].effortSupported, true)
  assert.equal(byProvider['kimi-c'].catalogAvailable, false, 'no adapter: the catalog could not be read')
  assert.equal(status.backfill.running, false)
  assert.equal(typeof status.statsSummary.monitoredSessions, 'number')
  // Outside the workspace the same report says so.
  const outside = await made.tools.get('relay_status').execute({}, { agent: agent({ cwd: tempHome('outside') }) })
  assert.equal(outside.inProject, false)
  assert.equal(outside.workspace.matched, false)
  assert.equal(outside.workspace.reason, 'no-workspace-rule')
  // No owning agent: a plain refusal instead of a crash.
  assert.equal((await made.tools.get('relay_status').execute({}, {})).ok, false)
  assert.equal(plugin.persistence().mode, 'file')
})

test('a project-id rule matches the guard through the marker file, not a configured path', async () => {
  const home = tempHome('guard-project')
  const root = join(home, 'clone', 'project')
  mkdirSync(join(root, 'a', 'b'), { recursive: true })
  writeFileSync(join(root, 'project.yaml'), `project:\n  id: ${PROJECT_ID}\n`)
  const made = makeCtx({ pressure: 460_000 })
  const plugin = mountPlugin(made.ctx, { ...demoConfig(root), workspaces: [projectIdRule()] })
  const decision = await preStep(made, { agent: makeAgent({ cwd: join(root, 'a', 'b') }) })
  assert.equal(relayNotices(decision).length, 1)
  const event = relayEvents(plugin)[0]
  assert.equal(event.workspaceId, 'legacy-project')
  assert.equal(plugin.stats.session('session-fixture-1').root, root)
})

// --- full access by an authorized workspace path ---------------------------

const workspaceGrants = plugin => plugin.stats.recent({ limit: 100, kind: 'workspace_grant' })
const LIFT_FAILED = 'full-access grant failed'
const FILE_IGNORED = 'full-access file ignored'

test('an authorized path rule lifts the session before its step and records exactly one workspace_grant', async () => {
  const run = setup()
  writeFullAccess(run.home, [run.workspace])
  const own = run.agent({ id: 'session-fixture-lift' })
  const decision = await preStep(run.made, { agent: own })
  assert.equal(nonDecisionMessages(decision).length, 0, 'the lift adds nothing to the step')
  assert.equal(run.made.calls.fullAccess, 1, 'the preset was switched exactly once')
  assert.deepEqual(run.made.calls.selects, ['danger-full-access'])
  assert.equal(run.made.calls.preset, 'danger-full-access')
  assert.equal(run.made.calls.warnings.some(line => line.includes(LIFT_FAILED)), false)

  const events = workspaceGrants(run.plugin)
  assert.equal(events.length, 1)
  assert.deepEqual(events[0], {
    v: 1,
    id: events[0].id,
    at: T0,
    kind: 'workspace_grant',
    key: 'workspace_grant#session-fixture-lift',
    origin: 'live',
    sessionId: 'session-fixture-lift',
    cwd: own.session.header.cwd,
    workspaceId: 'demo',
    meta: { ruleId: 'demo' },
  })
  assert.deepEqual(nonGuardRows(run.plugin.stats), events, 'no other kind was recorded: neither bootstrap_grant nor relay_due')
  assert.equal(run.plugin.stats.session(own.session.id).bootstrap, null, 'a lift by rule is not a bootstrap grant')
  const status = await run.made.tools.get('relay_status').execute({}, { agent: own })
  assert.equal(status.permissionPreset, 'danger-full-access')
  assert.equal(status.bootstrapSession, false)
  // …and the row is what the ledger filter of the panel asks for.
  const ledger = await new Promise(resolve => run.plugin.router({ url: '/api/dsh-session-relay/ledger?limit=100&kind=workspace_grant', method: 'GET', headers: {} }, fakeResponse(resolve)))
  assert.deepEqual(ledger.json().events, events)

  // The steps after — of any turn — neither switch again nor write a second row.
  for (const [turn, step] of [[1, 2], [2, 1], [3, 4]]) {
    await preStep(run.made, { agent: own, turn, step })
  }
  assert.equal(run.made.calls.fullAccess, 1, 'one switch per session')
  assert.equal(workspaceGrants(run.plugin).length, 1, 'one row per session')

  // Another session of the same rule gets its own lift, on whatever step it is.
  const other = run.agent({ id: 'session-fixture-lift-2' })
  await preStep(run.made, { agent: other, turn: 5, step: 3 })
  assert.equal(run.made.calls.fullAccess, 2)
  assert.deepEqual(workspaceGrants(run.plugin).map(event => [event.key, event.meta.ruleId]), [
    ['workspace_grant#session-fixture-lift-2', 'demo'],
    ['workspace_grant#session-fixture-lift', 'demo'],
  ], 'newest first')
})

test('no file, a different path, or a non-path rule: none of them lifts, and a config flag cannot substitute', async () => {
  // No file at all.
  const absent = setup()
  await preStep(absent.made, { agent: absent.agent() })
  assert.equal(absent.made.calls.fullAccess, 0)
  assert.deepEqual(nonGuardRows(absent.plugin.stats), [])

  // The file lists another directory: this rule's path is not authorized.
  const other = setup()
  writeFullAccess(other.home, [join(other.home, 'elsewhere')])
  await preStep(other.made, { agent: other.agent() })
  assert.equal(other.made.calls.fullAccess, 0)
  assert.deepEqual(nonGuardRows(other.plugin.stats), [])

  // A project-id rule is never authorisable, even when the root path is listed:
  // the project.yaml that matches it is writable from inside the workspace.
  const home = tempHome('guard-project-auth')
  const root = join(home, 'clone', 'project')
  mkdirSync(join(root, 'a', 'b'), { recursive: true })
  writeFileSync(join(root, 'project.yaml'), `project:\n  id: ${PROJECT_ID}\n`)
  const made = makeCtx({ compaction: fakeCompactionEngine() })
  const plugin = mountPlugin(made.ctx, { ...demoConfig(root), workspaces: [projectIdRule()] }, { home })
  writeFullAccess(home, [root])
  await preStep(made, { agent: makeAgent({ cwd: join(root, 'a', 'b') }) })
  assert.equal(made.calls.fullAccess, 0)
  assert.deepEqual(nonGuardRows(plugin.stats), [])
  plugin.dispose()
})

test('an invalid authorization file grants nothing and warns once, not on every step', async () => {
  const run = setup()
  writeFullAccess(run.home, [run.workspace], { mode: 0o644 })
  for (const step of [1, 2, 3]) await preStep(run.made, { agent: run.agent(), step })
  assert.equal(run.made.calls.fullAccess, 0)
  assert.deepEqual(nonGuardRows(run.plugin.stats), [])
  assert.equal(run.made.calls.warnings.filter(line => line.includes(FILE_IGNORED)).length, 1, 'one warning for a bad file, whatever the step count')

  const broken = setup()
  writeFullAccess(broken.home, [], { raw: '{ not json' })
  await preStep(broken.made, { agent: broken.agent() })
  assert.equal(broken.made.calls.fullAccess, 0)
  assert.equal(broken.made.calls.warnings.filter(line => line.includes(FILE_IGNORED)).length, 1)
})

test('subagents are never lifted by the file, even when subagents are included; a disabled plugin and a rejected step do not lift either', async () => {
  for (const header of [{ parentSession: 'session-fixture-parent' }, { origin: 'subagent', delegationDepth: 1 }]) {
    const run = setup()
    writeFullAccess(run.home, [run.workspace])
    await preStep(run.made, { agent: run.agent({ header }) })
    assert.equal(run.made.calls.fullAccess, 0, JSON.stringify(header))
    assert.deepEqual(nonGuardRows(run.plugin.stats), [])
  }
  const open = setup({ config: { excludeSubagents: false } })
  writeFullAccess(open.home, [open.workspace])
  await preStep(open.made, { agent: open.agent({ header: { origin: 'subagent' } }) })
  assert.equal(open.made.calls.fullAccess, 0, 'the lift is for non-subagent sessions regardless of excludeSubagents')
  assert.deepEqual(nonGuardRows(open.plugin.stats), [])

  const off = setup({ config: { enabled: false } })
  writeFullAccess(off.home, [off.workspace])
  await preStep(off.made, { agent: off.agent() })
  assert.equal(off.made.calls.fullAccess, 0)

  const rejected = setup()
  writeFullAccess(rejected.home, [rejected.workspace])
  const reject = { kind: 'reject' }
  assert.equal(await preStep(rejected.made, { agent: rejected.agent(), next: async () => reject }), reject)
  assert.equal(rejected.made.calls.fullAccess, 0)
  assert.deepEqual(nonGuardRows(rejected.plugin.stats), [])
})

test('a session that already runs at danger-full-access is only marked: no switch, no row, and a manual lowering is not undone', async () => {
  const run = setup({ preset: 'danger-full-access' })
  writeFullAccess(run.home, [run.workspace])
  const own = run.agent()
  await preStep(run.made, { agent: own })
  assert.equal(run.made.calls.fullAccess, 0, 'nothing to switch')
  assert.deepEqual(nonGuardRows(run.plugin.stats), [], 'no lift happened, so nothing is recorded')

  // The host/user lowers the preset by hand afterwards: the session was
  // already dealt with by this mount, so the file does not raise it again.
  run.made.calls.presets.set(own.session.id, 'workspace-write')
  for (const [turn, step] of [[1, 2], [2, 1]]) await preStep(run.made, { agent: own, turn, step })
  assert.equal(run.made.calls.fullAccess, 0, 'not lifted after the manual lowering')
  assert.equal(run.made.calls.presets.get(own.session.id), 'workspace-write', 'the manual choice stands')
  assert.deepEqual(nonGuardRows(run.plugin.stats), [])
})

test('a lift the host refuses records nothing and is retried on the next step', async () => {
  const refused = setup({ grantFails: true })
  writeFullAccess(refused.home, [refused.workspace])
  const own = refused.agent()
  for (const step of [1, 2, 3]) {
    const decision = await preStep(refused.made, { agent: own, step })
    assert.equal(decision.kind, 'enter', 'the step itself is never affected')
    assert.equal(nonDecisionMessages(decision).length, 0)
  }
  assert.equal(refused.made.calls.fullAccess, 0)
  assert.deepEqual(nonGuardRows(refused.plugin.stats), [], 'nothing is recorded for a lift that did not happen')
  assert.equal(refused.made.calls.warnings.filter(line => line.includes(LIFT_FAILED)).length, 3, 'every attempt is logged')

  // Without the permission-presets service the outcome is the same, silently;
  // once the service answers, the next step succeeds.
  const late = setup()
  writeFullAccess(late.home, [late.workspace])
  const realGet = late.made.ctx.get
  late.made.ctx.get = () => undefined
  await preStep(late.made, { agent: late.agent() })
  assert.equal(late.made.calls.fullAccess, 0)
  assert.deepEqual(nonGuardRows(late.plugin.stats), [])
  late.made.ctx.get = realGet
  await preStep(late.made, { agent: late.agent(), turn: 1, step: 2 })
  assert.equal(late.made.calls.fullAccess, 1)
  assert.equal(workspaceGrants(late.plugin).length, 1)
})

test('a preset service whose current() throws is treated as a failed grant: no switch, no row, retried', async () => {
  const run = setup()
  writeFullAccess(run.home, [run.workspace])
  const realGet = run.made.ctx.get
  let setCalls = 0
  run.made.ctx.get = (name) => (name === 'permissionPresets'
    ? { current() { throw new Error('preset service is not ready') }, set() { setCalls += 1 } }
    : realGet(name))
  for (const step of [1, 2]) await preStep(run.made, { agent: run.agent(), step })
  assert.equal(setCalls, 0, 'the failing current() is not bypassed by calling set()')
  assert.deepEqual(nonGuardRows(run.plugin.stats), [])
  assert.equal(run.made.calls.warnings.filter(line => line.includes(LIFT_FAILED)).length, 2, 'each step retries and logs')
})

test('the file is read on every step: adding the path lifts, removing it stops future lifts and rolls nothing back', async () => {
  const run = setup()
  const first = run.agent({ id: 'session-fixture-file-on' })
  await preStep(run.made, { agent: first })
  assert.equal(run.made.calls.fullAccess, 0, 'no file yet')

  writeFullAccess(run.home, [run.workspace])
  await preStep(run.made, { agent: first, turn: 2 })
  assert.equal(run.made.calls.fullAccess, 1, 'the next step sees the file')

  // Remove the path: the lifted session keeps its preset, a new session is
  // not lifted and nothing is rolled back.
  writeFullAccess(run.home, [join(run.home, 'elsewhere')])
  await preStep(run.made, { agent: first, turn: 3 })
  const second = run.agent({ id: 'session-fixture-file-off' })
  await preStep(run.made, { agent: second })
  assert.equal(run.made.calls.fullAccess, 1, 'no further switch')
  assert.deepEqual(run.made.calls.selects, ['danger-full-access'], '…and none back: a lift is never rolled back')
  assert.equal(run.made.calls.presets.get(first.session.id), 'danger-full-access', 'the lifted session keeps its preset')
  assert.equal(workspaceGrants(run.plugin).length, 1)

  // Re-adding it lifts a session that has not been dealt with yet.
  writeFullAccess(run.home, [run.workspace])
  await preStep(run.made, { agent: second, turn: 3, step: 2 })
  assert.equal(run.made.calls.fullAccess, 2)
  assert.deepEqual(workspaceGrants(run.plugin).map(event => event.key), ['workspace_grant#session-fixture-file-off', 'workspace_grant#session-fixture-file-on'])
})

test('a session whose cwd contains the authorization file is never lifted by it', async () => {
  // The file lives in <home>/session-relay. A session opened at <home> (or any
  // ancestor) could write it, so its own rule — even an authorized one — must
  // not lift it.
  const home = tempHome('guard-containment')
  mkdirSync(join(home, 'ws'), { recursive: true })
  const made = makeCtx({ compaction: fakeCompactionEngine() })
  const plugin = mountPlugin(made.ctx, demoConfig(home), { home })
  writeFullAccess(home, [home])
  await preStep(made, { agent: makeAgent({ cwd: home }) })
  assert.equal(made.calls.fullAccess, 0, 'the cwd that contains the authorization file is excluded')
  assert.deepEqual(nonGuardRows(plugin.stats), [])
  plugin.dispose()
})

test('a remount lifts again when the preset was reset; the ledger keeps one row per session', async () => {
  const run = setup()
  writeFullAccess(run.home, [run.workspace])
  const own = makeAgent({ cwd: join(run.workspace, 'sub') })
  await preStep(run.made, { agent: own })
  assert.equal(workspaceGrants(run.plugin).length, 1)
  run.plugin.dispose()

  // A new mount in the same home, facing a preset service that has forgotten the lift.
  const again = makeCtx()
  const remounted = mountPlugin(again.ctx, demoConfig(run.workspace), { home: run.home })
  await preStep(again, { agent: makeAgent({ cwd: join(run.workspace, 'sub') }) })
  assert.equal(again.calls.fullAccess, 1, 'the file is still in force, so the session is lifted again')
  assert.deepEqual(remounted.stats.recent({ limit: 100, kind: 'workspace_grant' }).map(event => event.key), ['workspace_grant#session-fixture-1'], 'the key keeps it at one row')
  remounted.dispose()
})

/** A minimal `ServerResponse` that hands the JSON body to `resolve`. */
function fakeResponse(resolve) {
  const chunks = []
  return {
    headersSent: false,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
    },
    end(body) {
      chunks.push(body)
      resolve({ status: this.status, headers: this.headers, json: () => JSON.parse(chunks.join('')) })
    },
  }
}
