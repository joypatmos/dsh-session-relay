/**
 * The `agent/pre-step` guard: threshold boundaries, one notice per session,
 * the short-circuits (disabled, non-workspace, subagent), the wording of the
 * notice and the fact that the soft line is display-only.
 */

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { RELAY_DUE_MARKER, parseMeta } from '../src/protocol.js'
import {
  clock, demoConfig, logEventOf, makeAgent, makeCtx, message, mountPlugin, preStep, PROJECT_ID, projectIdRule, tempHome,
} from './helpers.mjs'

const T0 = 1_766_000_000_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** A mounted plugin with one `path` workspace and a controllable clock. */
function setup({ pressure = 100_000, config, ...ctxOptions } = {}) {
  const home = tempHome('guard')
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

const textOf = target => target.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
const relayEvents = plugin => plugin.stats.recent({ limit: 100, kind: 'relay_due' })

test('below the hard line nothing is injected or counted; at and above it exactly one notice is folded in', async () => {
  const low = setup({ pressure: 449_000 })
  const untouched = await preStep(low.made, { agent: low.agent(), messages: [message('continue')] })
  assert.equal(untouched.messages.length, 1, 'the entering batch is returned as it is')
  assert.equal(untouched.messages[0].content[0].text, 'continue')
  assert.deepEqual(relayEvents(low.plugin), [], 'no relay_due below the hard line')

  for (const pressure of [450_000, 451_234]) {
    const { made, plugin, agent } = setup({ pressure })
    const own = message('continue', 'user', 'msg-fixture-user-1')
    const session = agent({ id: `session-fixture-${pressure}` })
    const decision = await preStep(made, { agent: session, messages: [own] })
    assert.equal(decision.kind, 'enter')
    assert.equal(decision.messages.length, 2, 'the original message is kept and one notice is appended')
    assert.equal(decision.messages[0], own)
    const notice = decision.messages[1]
    assert.match(notice.id, UUID, 'the plugin generates the message id itself')
    assert.equal(notice.role, 'user')
    assert.equal(notice.source.kind, 'session-relay')
    assert.equal(notice.source.form, 'notice')
    assert.ok(textOf(notice).includes(RELAY_DUE_MARKER))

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
  assert.equal(decision.messages.length, 0, 'the soft line injects nothing')
  assert.deepEqual(plugin.stats.recent({ limit: 100 }), [], 'no event of any kind')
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
  assert.equal(first.messages.length, 1)
  // DSH has committed the notice as a user/message event of the session log.
  const persisted = logEventOf(first.messages[0], { seq: 7, time: T0 })
  const again = await preStep(made, { agent: agent({ surface: [persisted] }) })
  assert.equal(again.messages.length, 0, 'no second notice')
  assert.equal(relayEvents(plugin).length, 1, 'and no second relay_due')
  // A notice of the previous plugin version (no message id) counts as well.
  const legacy = message(`${RELAY_DUE_MARKER} 上下文已达 451,234 tokens（阈值 450,000）。`, 'session-relay')
  const afterLegacy = await preStep(made, { agent: agent({ id: 'session-fixture-legacy', surface: [{ type: 'user/message', seq: 3, time: T0, data: legacy }] }) })
  assert.equal(afterLegacy.messages.length, 0)
  assert.equal(relayEvents(plugin).length, 1)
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
  assert.deepEqual(plugin.stats.recent({ limit: 100 }), [])
  assert.equal(plugin.stats.session(own.session.id), undefined, 'a disabled plugin does not even track the session')
  assert.deepEqual([...made.tools.keys()], ['relay_status', 'relay_route', 'relay_stats', 'relay_reviewers'])
  const health = await new Promise(resolve => plugin.router({ url: '/api/dsh-session-relay/health', method: 'GET', headers: {} }, fakeResponse(resolve)))
  assert.equal(health.json().active, false)
})

test('a cwd outside every workspace rule is left alone', async () => {
  const { made, plugin, agent } = setup({ pressure: 490_000 })
  const elsewhere = tempHome('elsewhere')
  const decision = await preStep(made, { agent: agent({ cwd: elsewhere }) })
  assert.equal(decision.messages.length, 0)
  assert.deepEqual(plugin.stats.recent({ limit: 100 }), [])
  // …while the same session inside the workspace is monitored.
  assert.equal((await preStep(made, { agent: agent() })).messages.length, 1)
})

test('subagent sessions neither inject nor get tracked, unless they are explicitly included', async () => {
  for (const header of [{ parentSession: 'session-fixture-parent' }, { origin: 'subagent', delegationDepth: 1 }]) {
    const { made, plugin, agent } = setup({ pressure: 490_000 })
    const child = agent({ id: 'session-fixture-child', header })
    assert.equal((await preStep(made, { agent: child })).messages.length, 0, JSON.stringify(header))
    assert.deepEqual(plugin.stats.recent({ limit: 100 }), [])
  }
  const open = setup({ pressure: 490_000, config: { excludeSubagents: false } })
  assert.equal((await preStep(open.made, { agent: open.agent({ header: { origin: 'subagent' } }) })).messages.length, 1)
})

test('a rejected step and a step without pressure pass through untouched', async () => {
  const { made, plugin, agent } = setup({ pressure: 490_000 })
  const reject = { kind: 'reject' }
  assert.equal(await preStep(made, { agent: agent(), next: async () => reject }), reject)
  assert.deepEqual(plugin.stats.recent({ limit: 100 }), [])

  const blind = setup({ pressure: () => null })
  const unknown = blind.agent()
  assert.equal((await preStep(blind.made, { agent: unknown })).messages.length, 0, 'an unknown pressure never injects')
  // The session is still monitored — the pressure is simply not known.
  assert.equal(blind.plugin.stats.session(unknown.session.id).matched, true)
  assert.equal(blind.plugin.stats.session(unknown.session.id).pressurePeak, 0)
  assert.equal(relayEvents(blind.plugin).length, 0)
  const thrown = setup({ pressure: () => { throw new Error('meter offline') } })
  assert.equal((await preStep(thrown.made, { agent: thrown.agent() })).messages.length, 0)
  assert.equal(thrown.made.calls.warnings.some(line => line.includes('guard failed')), false, 'a meter failure is an ordinary "unknown", not a plugin error')
})

test('injectOnThreshold=false and the session index: activity is still recorded', async () => {
  const quiet = setup({ pressure: 490_000, config: { injectOnThreshold: false } })
  assert.equal((await preStep(quiet.made, { agent: quiet.agent() })).messages.length, 0)
  assert.deepEqual(quiet.plugin.stats.recent({ limit: 100 }), [])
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
  assert.equal((await preStep(made, { agent: agent({ id: 'session-fixture-before' }) })).messages.length, 1)
  const saved = await plugin.saveConfig({ thresholdTokens: 470_000, softThresholdTokens: 460_000, emergencyThresholdTokens: 490_000 })
  assert.equal(saved.ok, true)
  assert.equal(plugin.get().thresholdTokens, 470_000, 'the new hard line is live at once')
  const after = await preStep(made, { agent: agent({ id: 'session-fixture-after' }) })
  assert.equal(after.messages.length, 0, '460k no longer reaches the hard line')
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
  assert.equal(decision.messages.length, 1)
  const event = relayEvents(plugin)[0]
  assert.equal(event.workspaceId, 'legacy-project')
  assert.equal(plugin.stats.session('session-fixture-1').root, root)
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
