/**
 * The no-compaction guard (0.7.5): DSH's automatic compaction is turned away
 * for every session in a matched workspace, so the full context stays up to
 * the relay lines and the session hands off instead of compacting.
 *
 * Online trigger: compaction-basic's pressure threshold for glm-5.4 at a
 * 512k window with a 65,536 output reservation is min(0.8 × 512k,
 * 512k − 65,536 − 65,536) = 380,928 — below the 430k soft line — so session
 * 9db56b9c compacted at ~380k on 2026-12-22 and never reached `relay_due`.
 *
 * Semantics (K3-flash R1 P1-1): DSH asks the pressure seam on *every* step.
 * The guard therefore blocks — and records — only when DSH was about to
 * compact for real (pressure at or above the backend's own threshold), and
 * lets the original answer `null` below it, exactly as before.
 * (The native schema shape of `compaction.block` is covered by
 * native-schema.test.mjs, which loads the optional peer.)
 */

import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { defaultConfig, sanitizeConfig, validateAndMerge, validateConfig } from '../src/config.js'
import { PREFIX } from '../src/http.js'
import { buildDecisionRuleMessage } from '../src/protocol.js'
import { EVENT_KINDS, StatsStore } from '../src/stats.js'
import { clock, demoConfig, dispatchListeners, fakeWebServer, makeAgent, makeCtx, message, mountPlugin, preStep, tempHome } from './helpers.mjs'

const T0 = 1_766_000_000_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** The fake adapter's default route: 512k window, 65,536 reserved → threshold 380,928, budget 446,464 (the online glm-5.4 shape). */
const ONLINE_THRESHOLD = 380_928
const ONLINE_BUDGET = 446_464
const BELOW = 390_000 // above the backend's line, below the plugin's soft line
const LOW = 120_000
/** The fake agents' default route, pinned to the online glm-5.4 shape: 512k window, 65,536 reserved. */
const ONLINE_ROUTE = 'ollama/deepseek-v4.1-flash:1017'
const ONLINE_MODEL_INFO = { [ONLINE_ROUTE]: { contextWindow: 512_000, defaultMaxTokens: 65_536 } }

/**
 * A compaction backend shaped like `BasicCompactionEngine`: the public
 * `compactIfNeeded(agent, trigger, signal)` and the private `compactPressure`
 * the model-switch branch calls directly. Every call is recorded; a block
 * must keep the record where it was.
 */
class FakeEngine {
  constructor({ withPressure = true, config } = {}) {
    this.calls = []
    if (config !== undefined) this.config = config
    if (!withPressure) this.compactPressure = undefined
  }

  async compactIfNeeded(agent, trigger, signal) {
    this.calls.push(['compactIfNeeded', agent, trigger, signal])
    return { compacted: true, trigger }
  }

  async compactPressure(agent, header, signal, requireBelowThreshold) {
    this.calls.push(['compactPressure', agent, header, signal, requireBelowThreshold])
    return { compacted: true, pressure: true }
  }

  async compactRegion(start, end, agent, signal) {
    this.calls.push(['compactRegion', start, end, agent, signal])
    return { compacted: true, region: [start, end] }
  }
}

function setup({ pressure = BELOW, config, engine = new FakeEngine(), modelInfo = ONLINE_MODEL_INFO, ...ctxOptions } = {}) {
  const home = tempHome('compaction')
  const workspace = join(home, 'ws')
  mkdirSync(workspace, { recursive: true })
  const time = clock(T0)
  const made = makeCtx({ pressure, compaction: engine, modelInfo, ...ctxOptions })
  const plugin = mountPlugin(made.ctx, demoConfig(workspace, config), { home, now: time.fn })
  return {
    home,
    workspace,
    made,
    plugin,
    time,
    engine,
    agent: (extra = {}) => makeAgent({ cwd: join(workspace, 'sub'), createdAt: T0 - 60_000, ...extra }),
  }
}

const blockedRows = plugin => plugin.stats.recent({ limit: 100, kind: 'compaction_blocked' })
const textOf = item => (item.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('')
const statusOf = env => env.made.tools.get('relay_status').execute({}, { agent: env.agent() })

// ---------------------------------------------------------------------------
// 1. Configuration
// ---------------------------------------------------------------------------

test('compaction config: on by default, boolean validation, unknown field warning, sanitize repair and merge', () => {
  assert.equal(defaultConfig().compaction.block, true, 'the guard is on out of the box: every relay session must never compact')
  assert.equal(EVENT_KINDS.includes('compaction_blocked'), true)
  assert.equal(EVENT_KINDS.includes('compaction_guard'), true)

  const valid = validateConfig({ compaction: { block: false } })
  assert.equal(valid.ok, true)
  assert.deepEqual(valid.config.compaction, { block: false })

  const badType = validateConfig({ compaction: 'never' })
  assert.equal(badType.ok, false)
  assert.deepEqual(badType.errors.map(e => `${e.field}:${e.code}`), ['compaction:invalid_type'])

  const badField = validateConfig({ compaction: { block: 'yes' } })
  assert.equal(badField.ok, false)
  assert.deepEqual(badField.errors.map(e => `${e.field}:${e.code}`), ['compaction.block:not_boolean'])

  const unknown = validateConfig({ compaction: { block: true, extra: 1 } })
  assert.equal(unknown.ok, true)
  assert.deepEqual(unknown.config.compaction, { block: true })
  assert.ok(unknown.warnings.some(w => w.field === 'compaction.extra' && w.code === 'unknown_field'))

  const repaired = sanitizeConfig({ compaction: { block: 'bad' } })
  assert.equal(repaired.ok, true)
  assert.deepEqual(repaired.config.compaction, { block: true })

  const merged = validateAndMerge(defaultConfig(), { compaction: { block: false } })
  assert.equal(merged.ok, true)
  assert.deepEqual(merged.config.compaction, { block: false })
})

test('a profile patch saved by 0.7.4 (no compaction key) gets the default: the guard is on after the upgrade', () => {
  const upgraded = sanitizeConfig({ enabled: true, workspaces: [], thresholdTokens: 450_000 })
  assert.equal(upgraded.ok, true)
  assert.deepEqual(upgraded.config.compaction, { block: true })
})

// ---------------------------------------------------------------------------
// 2. The guard: block only what DSH was about to do
// ---------------------------------------------------------------------------

test('above the backend line, a matched session is never compacted: all three automatic paths answer null and never reach the backend', async () => {
  const { engine, agent } = setup({ pressure: BELOW })
  const own = agent({ id: 'session-fixture-block-1' })
  const signal = new AbortController().signal

  assert.equal(await engine.compactIfNeeded(own, 'pressure', signal), null)
  assert.equal(await engine.compactIfNeeded(own, 'context-overflow', signal), null)
  assert.equal(await engine.compactPressure(own, own.session.requestHeader(), signal, true), null)
  assert.deepEqual(engine.calls, [], 'the backend was not asked once')
})

test('below the backend line, the original runs and answers its own null: no block, and no ledger row (K3-flash R1 P1-1)', async () => {
  // The real backend answers null below the line; this fake mirrors that so the test reads like production.
  const realish = new FakeEngine()
  realish.compactIfNeeded = async function (agentArg, trigger) {
    this.calls.push(['compactIfNeeded', agentArg, trigger])
    return null
  }
  realish.compactPressure = async function (agentArg, header) {
    this.calls.push(['compactPressure', agentArg, header])
    return null
  }
  const env = setup({ pressure: LOW, engine: realish })

  // A step at 120k: nothing is asked of the engine yet (DSH asks on its own pre-step), nothing is recorded.
  const decision = await preStep(env.made, {
    agent: env.agent({ id: 'session-fixture-low-1' }),
    messages: [message('go')],
    turn: 1,
    step: 1,
    next: async () => ({ kind: 'enter', messages: [] }),
  })
  assert.equal(decision.kind, 'enter')
  assert.equal(realish.calls.length, 0, 'the pre-step guard itself never asks the engine; only DSH does')
  // DSH asks at 120k: the guard sees the backend would answer null and lets it.
  const low = env.agent({ id: 'session-fixture-low-2' })
  assert.equal(await realish.compactIfNeeded(low, 'pressure'), null)
  assert.equal(realish.calls.length, 1, 'the original ran: DSH decides for itself below the line')
  assert.equal(await realish.compactPressure(low, low.session.requestHeader()), null)
  assert.equal(realish.calls.length, 2, 'the model-switch path too runs its original below the line')
  assert.deepEqual(blockedRows(env.plugin), [], 'no row: nothing was turned away')
})

test('context-overflow is a compaction by proof: blocked and recorded whatever the pressure says', async () => {
  const { engine, agent, plugin } = setup({ pressure: LOW })
  const own = agent({ id: 'session-fixture-overflow' })
  assert.equal(await engine.compactIfNeeded(own, 'context-overflow'), null)
  assert.deepEqual(engine.calls, [])
  const [row] = blockedRows(plugin)
  assert.equal(row.meta.trigger, 'context-overflow')
  assert.equal(row.pressureTokens, LOW)
})

test('the backend threshold is reproduced from the engine config and the model info, with a per-model override winning', async () => {
  const engine = new FakeEngine({
    config: {
      thresholdRatio: 0.5, headroomTokens: 20_000,
      modelPolicies: [{ provider: 'p', model: 'm', thresholdRatio: 0.9, headroomTokens: 10_000 }],
    },
  })
  const made = makeCtx({
    pressure: 300_000,
    compaction: engine,
    // window 400k, no reserved output: default policy → min(200k, 380k) = 200k; override → min(360k, 390k) = 360k.
    modelInfo: { 'p/m': { contextWindow: 400_000, defaultMaxTokens: 0 } },
  })
  const home = tempHome('compaction-policy')
  const workspace = join(home, 'ws')
  mkdirSync(workspace, { recursive: true })
  mountPlugin(made.ctx, demoConfig(workspace), { home, now: () => T0 })
  const own = makeAgent({ cwd: join(workspace, 'sub'), selected: [{ provider: 'p', model: 'm' }] })

  // 300k is above the default line (200k) but below the override line (360k): the override says "not yet".
  assert.deepEqual(await engine.compactPressure(own, own.session.requestHeader()), { compacted: true, pressure: true })
  assert.equal(engine.calls.length, 1)

  // 370k is above the override line: blocked. (The guard compares the backend's
  // own measurement, so the test moves `measure`, not the prompt pressure.)
  made.ctx.tokenMeter.measure = () => ({ totalTokens: 370_000, surfaceTokens: 0, nodes: [] })
  assert.equal(await engine.compactPressure(own, own.session.requestHeader()), null)
  assert.equal(engine.calls.length, 1)
})

test('unknown model capacity blocks (fail closed) and records a row without a threshold', async () => {
  const made = makeCtx({ pressure: LOW, compaction: new FakeEngine(), modelInfo: ONLINE_MODEL_INFO })
  made.ctx.llm.resolveModelInfo = async () => { throw new Error('no adapter') }
  const home = tempHome('compaction-unknown')
  const workspace = join(home, 'ws')
  mkdirSync(workspace, { recursive: true })
  const plugin = mountPlugin(made.ctx, demoConfig(workspace), { home, now: () => T0 })
  const own = makeAgent({ cwd: join(workspace, 'sub') })
  assert.equal(await made.ctx.services.compaction.compactIfNeeded(own, 'pressure'), null)
  const [row] = blockedRows(plugin)
  assert.equal(row.meta.trigger, 'pressure')
  assert.equal(row.meta.threshold, undefined, 'nothing was measured against')
  assert.equal(row.meta.unverified, true, 'the row says the verdict rested on no measurement')
})

test('K3-flash R2 P1-1: the verdict uses the backend\'s own measurement, not the last prompt — a crossing step is blocked at the entry, never at the sink', async () => {
  // The last successful prompt was 370k (below the 380,928 line); the backend's
  // measurement for the next request — that prompt plus its answer and this
  // step's input — is already 390k. A guard that compared the prompt would let
  // the original run, the backend would reach compactRegion, our sink would
  // answer null, and the backend's retry loop would throw (on the model-switch
  // path: MODEL_SWITCH_COMPACTION_FAILED). The guard must decide on `measure`.
  const made = makeCtx({ pressure: 370_000, measure: 390_000, compaction: new FakeEngine(), modelInfo: ONLINE_MODEL_INFO })
  const home = tempHome('compaction-measure')
  const workspace = join(home, 'ws')
  mkdirSync(workspace, { recursive: true })
  const plugin = mountPlugin(made.ctx, demoConfig(workspace), { home, now: () => T0 })
  const own = makeAgent({ cwd: join(workspace, 'sub') })
  const engine = made.ctx.services.compaction
  const header = own.session.requestHeader()

  assert.equal(await engine.compactIfNeeded(own, 'pressure'), null, 'step pressure: blocked at the entry')
  assert.equal(await engine.compactPressure(own, header), null, 'model switch: blocked at the entry, no throw')
  assert.deepEqual(engine.calls, [], 'the backend — and so its retry loop — was never entered')
  const rows = blockedRows(plugin)
  assert.deepEqual(rows.map(row => row.meta.trigger).sort(), ['model-switch', 'pressure'], 'one row per trigger, no `region` row')
  for (const row of rows) {
    assert.equal(row.meta.threshold, ONLINE_THRESHOLD)
    assert.equal(row.meta.measured, 390_000, 'the measurement the verdict was made on')
    assert.notEqual(row.meta.unverified, true)
    assert.equal(row.pressureTokens, 370_000, 'the ledger still carries the prompt figure for the reader')
  }
})

test('K3-flash R2 P1-1 (reverse): a prompt above the line but a measurement below it is DSH\'s own null — no block, no row', async () => {
  // After a manual /compact or an image offload the surface shrinks; the last
  // prompt figure can sit above the line while the next request measures below.
  // The backend would answer null; so must the guard, without recording.
  const made = makeCtx({ pressure: 390_000, measure: 370_000, compaction: new FakeEngine(), modelInfo: ONLINE_MODEL_INFO })
  const home = tempHome('compaction-measure-rev')
  const workspace = join(home, 'ws')
  mkdirSync(workspace, { recursive: true })
  const plugin = mountPlugin(made.ctx, demoConfig(workspace), { home, now: () => T0 })
  const own = makeAgent({ cwd: join(workspace, 'sub') })
  const engine = made.ctx.services.compaction
  assert.equal((await engine.compactIfNeeded(own, 'pressure')).compacted, true, 'the original ran')
  assert.equal(engine.calls.length, 1)
  assert.deepEqual(blockedRows(plugin), [])
})

test('every other session reaches the backend untouched, with the same arguments', async () => {
  const { engine } = setup({ pressure: BELOW })
  const elsewhere = makeAgent({ cwd: join(tempHome('elsewhere'), 'sub') })
  const signal = new AbortController().signal
  const header = elsewhere.session.requestHeader()

  assert.deepEqual(await engine.compactIfNeeded(elsewhere, 'pressure', signal), { compacted: true, trigger: 'pressure' })
  assert.deepEqual(await engine.compactPressure(elsewhere, header, signal, true), { compacted: true, pressure: true })
  assert.equal(engine.calls.length, 2)
  assert.equal(engine.calls[0][1], elsewhere)
  assert.equal(engine.calls[0][2], 'pressure')
  assert.equal(engine.calls[0][3], signal)
  assert.equal(engine.calls[1][1], elsewhere)
  assert.equal(engine.calls[1][2], header)
  assert.equal(engine.calls[1][3], signal)
  assert.equal(engine.calls[1][4], true)
})

test('the guard stays out of the way when compaction.block is false, when the plugin is disabled, or for an excluded subagent', async () => {
  const off = setup({ config: { compaction: { block: false } } })
  assert.equal((await off.engine.compactIfNeeded(off.agent(), 'pressure')).compacted, true)
  assert.equal(off.engine.calls.length, 1)

  const disabled = setup({ config: { enabled: false } })
  assert.equal((await disabled.engine.compactIfNeeded(disabled.agent(), 'pressure')).compacted, true)

  // A subagent in the same workspace keeps DSH's compaction (it may be the worker).
  const excluded = setup()
  const subagent = excluded.agent({ id: 'session-fixture-sub', header: { parentSession: 'session-fixture-lead', origin: 'subagent' } })
  assert.equal((await excluded.engine.compactIfNeeded(subagent, 'pressure')).compacted, true)
  assert.deepEqual(blockedRows(excluded.plugin), [])
  // …unless subagents are not excluded, in which case the block applies to them too.
  const included = setup({ config: { excludeSubagents: false } })
  const subagent2 = included.agent({ id: 'session-fixture-sub-2', header: { parentSession: 'session-fixture-lead', origin: 'subagent' } })
  assert.equal(await included.engine.compactIfNeeded(subagent2, 'pressure'), null)
})

test('a direct compactRegion on a matched session is blocked by the sink and recorded as `region`; elsewhere it runs', async () => {
  const { engine, agent, plugin } = setup()
  const own = agent({ id: 'session-fixture-region' })
  assert.equal(await engine.compactRegion(10, 20, own), null)
  const elsewhere = makeAgent({ cwd: join(tempHome('elsewhere-9'), 'sub') })
  assert.deepEqual(await engine.compactRegion(10, 20, elsewhere), { compacted: true, region: [10, 20] })
  assert.equal(engine.calls.length, 1)
  const [row] = blockedRows(plugin)
  assert.equal(row.meta.trigger, 'region')
  assert.equal(row.meta.method, 'compactRegion', 'the sink names itself')
  assert.equal(row.meta.unverified, true, 'a sink block is never a measured verdict')
})

test('each turned-away trigger is one ledger row with the first-block pressure, the backend threshold and the route; repeats write nothing', async () => {
  const { engine, agent, plugin, made, workspace } = setup({
    pressure: BELOW,
    modelInfo: { ...ONLINE_MODEL_INFO, '智谱-glm-a/glm-5.4': { contextWindow: 512_000, defaultMaxTokens: 65_536 } },
  })
  const own = agent({ id: 'session-fixture-block-ledger', selected: [{ provider: '智谱-glm-a', model: 'glm-5.4' }] })

  await engine.compactIfNeeded(own, 'pressure')
  await engine.compactPressure(own, own.session.requestHeader())
  await engine.compactIfNeeded(own, 'context-overflow')
  // A hundred steps above the line: the same triggers again, at a higher pressure.
  made.ctx.tokenMeter.contextPressure = () => ({ pressureTokens: 420_000, contextWindow: 512_000 })
  await engine.compactIfNeeded(own, 'pressure')
  await engine.compactIfNeeded(own, 'pressure')
  await engine.compactPressure(own, own.session.requestHeader())

  const rows = blockedRows(plugin)
  assert.equal(rows.length, 3, 'one row per session and trigger')
  assert.deepEqual(rows.map(row => row.meta.trigger).sort(), ['context-overflow', 'model-switch', 'pressure'])
  for (const row of rows) {
    assert.match(row.key, /^compaction_blocked#session-fixture-block-ledger#/)
    assert.equal(row.sessionId, 'session-fixture-block-ledger')
    assert.equal(row.workspaceId, 'demo')
    assert.equal(row.cwd, join(workspace, 'sub'))
    assert.equal(row.pressureTokens, BELOW, 'the pressure of the first block, not of the latest')
    assert.equal(row.provider, '智谱-glm-a')
    assert.equal(row.model, 'glm-5.4')
    assert.equal(row.origin, 'live')
    assert.match(row.id, UUID)
  }
  assert.equal(rows.find(row => row.meta.trigger === 'pressure').meta.threshold, ONLINE_THRESHOLD, 'the backend line the block was measured against')
  assert.equal(rows.find(row => row.meta.trigger === 'context-overflow').meta.threshold, undefined, 'overflow is a compaction by proof: no threshold to name')
  assert.deepEqual(rows.map(row => row.meta.method).sort(), ['compactIfNeeded', 'compactIfNeeded', 'compactPressure'], 'each row names the entry that was blocked')
  assert.equal(rows.find(row => row.meta.trigger === 'model-switch').meta.method, 'compactPressure')
  // The session view counts the blocks, and the summary totals them.
  const session = plugin.stats.allSessions().find(item => item.id === 'session-fixture-block-ledger')
  assert.equal(session.compactionBlocked, 3)
  assert.equal(plugin.stats.aggregate({ range: 'all' }).totals.compactionBlocked, 3)
  // Nothing else was written for the session: no relay_due below the hard line.
  assert.equal(plugin.stats.recent({ limit: 100, kind: 'relay_due' }).length, 0)
})

test('a ledger failure never reaches the caller: the block stands and the model-switch path still answers null (K3-flash R1 P1-2)', async () => {
  const { engine, agent, plugin, made } = setup()
  const own = agent({ id: 'session-fixture-ledger-throw' })
  plugin.stats.append = () => { throw new Error('EACCES: events.jsonl') }
  plugin.stats.has = () => { throw new Error('EACCES: events.jsonl') }
  await assert.doesNotReject(() => engine.compactPressure(own, own.session.requestHeader()), 'the model-switch path must not see the ledger error')
  await assert.doesNotReject(() => engine.compactIfNeeded(own, 'pressure'))
  assert.deepEqual(engine.calls, [])
  assert.ok(made.calls.warnings.some(message => message.includes('compaction_blocked ledger write failed')), 'warned once')
})

// ---------------------------------------------------------------------------
// 3. The wrap itself
// ---------------------------------------------------------------------------

test('relay_status and /state report the guard: the switch, whether an engine was found, and which methods are wrapped', async () => {
  const origin = 'http://127.0.0.1:54216'
  const { made, plugin, agent } = setup({ webServer: fakeWebServer({ origin }) })
  const own = agent({ id: 'session-fixture-status' })
  const status = await made.tools.get('relay_status').execute({}, { agent: own })
  assert.deepEqual(
    { ...status.compaction, detail: { ...status.compaction.detail, lastAt: null } },
    {
      block: true, engine: true, methods: ['compactIfNeeded', 'compactPressure', 'compactRegion'], engines: 1,
      detail: { inject: 'called', attempts: 1, lastAt: null, lastError: null, host: 'armed', realm: null, level: 'instance', failed: [], healed: 0, lostAt: null, lostReason: null },
    },
  )
  assert.equal(typeof status.compaction.detail.lastAt, 'number')

  const state = await call(plugin.router, 'GET', `${PREFIX}/state`)
  assert.equal(state.status, 200)
  assert.deepEqual(state.json().compaction.methods, status.compaction.methods)
  assert.equal(state.json().compaction.engine, true)
  assert.equal(state.json().compaction.detail.level, 'instance')
  assert.deepEqual(state.json().config.compaction, { block: true })
})

test('a backend without the private model-switch method is wrapped on its public seam and the sink, and says so once', async () => {
  const { engine, agent, made } = setup({ engine: new FakeEngine({ withPressure: false }) })
  assert.equal(await engine.compactIfNeeded(agent(), 'pressure'), null)
  assert.deepEqual(engine.calls, [])
  const partial = (await statusOf(setup({ engine: new FakeEngine({ withPressure: false }) }))).compaction
  assert.deepEqual({ block: partial.block, engine: partial.engine, methods: partial.methods }, { block: true, engine: true, methods: ['compactIfNeeded', 'compactRegion'] })
  assert.deepEqual(partial.detail.failed, [{ name: 'compactPressure', message: 'not-a-function' }])
  assert.ok(made.calls.warnings.some(message => message.includes('no compactPressure')), 'the missing switch path is announced')
})

test('a cordis traceable proxy is unwrapped: the wrap lands on the instance and the proxy keeps working', async () => {
  const engine = new FakeEngine()
  const ORIGINAL = Symbol.for('cordis.original')
  const proxy = new Proxy(engine, {
    get: (target, prop, receiver) => (prop === ORIGINAL ? target : Reflect.get(target, prop, receiver)),
     set: (target, prop, value, receiver) => Reflect.set(target, prop, value, receiver),
   })
  const { agent } = setup({ engine: proxy })
  const own = agent()
  assert.equal(await proxy.compactIfNeeded(own, 'pressure'), null, 'through the proxy, the instance wrapper is hit')
  assert.equal(Object.prototype.hasOwnProperty.call(engine, 'compactIfNeeded'), true, 'the wrap is an own property of the instance')
  assert.deepEqual(engine.calls, [])
})

test('an engine that loads after the plugin is wrapped when it appears; no engine at all leaves the guard idle', async () => {
  const home = tempHome('compaction-late')
  const workspace = join(home, 'ws')
  mkdirSync(workspace, { recursive: true })
  const engine = new FakeEngine()
  const made = makeCtx({ pressure: BELOW, modelInfo: ONLINE_MODEL_INFO })
  const plugin = mountPlugin(made.ctx, demoConfig(workspace), { home, now: () => T0 })
  const own = makeAgent({ cwd: join(workspace, 'sub') })
  // Before the engine: nothing is wrapped, the status says so.
  const idle = (await made.tools.get('relay_status').execute({}, { agent: own })).compaction
  assert.deepEqual({ block: idle.block, engine: idle.engine, methods: idle.methods }, { block: true, engine: false, methods: [] })
  assert.equal(idle.detail.inject, 'pending')
  made.ctx.services.compaction = engine
  made.flushInjects()
  assert.equal(await engine.compactIfNeeded(own, 'pressure'), null)
  const armed = (await made.tools.get('relay_status').execute({}, { agent: own })).compaction
  assert.deepEqual({ block: armed.block, engine: armed.engine, methods: armed.methods }, { block: true, engine: true, methods: ['compactIfNeeded', 'compactPressure', 'compactRegion'] })

  // No compaction backend at all (a DSH without compaction-basic): the guard stays idle.
  const bareHome = tempHome('compaction-bare')
  const bareWorkspace = join(bareHome, 'ws')
  mkdirSync(bareWorkspace, { recursive: true })
  const bare = makeCtx({ pressure: BELOW, modelInfo: ONLINE_MODEL_INFO })
  mountPlugin(bare.ctx, demoConfig(bareWorkspace), { home: bareHome, now: () => T0 })
  const bareAgent = makeAgent({ cwd: join(bareWorkspace, 'sub') })
  assert.deepEqual(
    Object.fromEntries(Object.entries((await bare.tools.get('relay_status').execute({}, { agent: bareAgent })).compaction).filter(([key]) => key !== 'detail')),
    { block: true, engine: false, methods: [], engines: 0 },
  )
  const relay = await preStep(bare, { agent: bareAgent, messages: [message('go')], next: async () => ({ kind: 'enter', messages: [] }) })
  assert.equal(relay.kind, 'enter', 'the step is not disturbed')
})

test('dispose restores the backend, and a remount never stacks a second wrapper on the same engine', async () => {
  const { made, engine, agent } = setup()
  const own = agent()
  assert.equal(await engine.compactIfNeeded(own, 'pressure'), null)
  assert.equal(Object.prototype.hasOwnProperty.call(engine, 'compactIfNeeded'), true, 'the wrap is an own property over the prototype method')

  await made.runEffects()
  assert.equal(Object.prototype.hasOwnProperty.call(engine, 'compactIfNeeded'), false, 'the prototype method is back')
  assert.equal((await engine.compactIfNeeded(own, 'pressure')).compacted, true)
  assert.equal(engine.calls.length, 1)

  // A second mount over an engine an earlier mount wrapped but did not release
  // (the symbol record is still there): the stale wrap is restored first.
  const first = setup()
  const second = makeCtx({ pressure: BELOW, compaction: first.engine, modelInfo: ONLINE_MODEL_INFO })
  mountPlugin(second.ctx, demoConfig(first.workspace), { home: tempHome('compaction-remount'), now: () => T0 })
  const elsewhere = makeAgent({ cwd: join(tempHome('elsewhere-2'), 'sub') })
  assert.equal((await first.engine.compactIfNeeded(elsewhere, 'pressure')).compacted, true)
  assert.equal(first.engine.calls.length, 1, 'one call reaches one original: no wrapper is nested inside another')
  assert.equal(await first.engine.compactIfNeeded(first.agent(), 'pressure'), null)
  assert.equal(first.engine.calls.length, 1)
})

test('own-property methods of the backend are restored as their own properties with their descriptor', async () => {
  const engine = new FakeEngine()
  const original = engine.compactIfNeeded
  Object.defineProperty(engine, 'compactIfNeeded', { value: original, writable: true, enumerable: true, configurable: true })
  const { made, agent } = setup({ engine })
  assert.equal(await engine.compactIfNeeded(agent(), 'pressure'), null)
  await made.runEffects()
  assert.equal(Object.prototype.hasOwnProperty.call(engine, 'compactIfNeeded'), true)
  assert.equal(engine.compactIfNeeded, original)
})

test('a frozen engine is not wrapped, says so once, and reports engine: false rather than claiming a wrap', async () => {
  const engine = Object.freeze(new FakeEngine())
  const { agent, made } = setup({ engine })
  // Frozen: defineProperty throws, the guard stays honest.
  assert.equal((await made.tools.get('relay_status').execute({}, { agent: agent() })).compaction.engine, false)
  assert.ok(made.calls.warnings.some(message => message.includes('refused the wrap')), 'announced once')
})

test('a hot toggle of compaction.block is honoured on the very next call', async () => {
  const { engine, agent, plugin } = setup()
  const own = agent()
  assert.equal(await engine.compactIfNeeded(own, 'pressure'), null)
  await plugin.saveConfig({ compaction: { block: false } })
  assert.equal((await engine.compactIfNeeded(own, 'pressure')).compacted, true)
  await plugin.saveConfig({ compaction: { block: true } })
  assert.equal(await engine.compactIfNeeded(own, 'pressure'), null)
})

test('a manual /compact (compactNow) is not touched by the guard', async () => {
  const engine = new FakeEngine()
  engine.compactNow = async function (agentArg) {
    this.calls.push(['compactNow', agentArg])
    return { compacted: true, now: true }
  }
  const { agent } = setup({ engine })
  assert.deepEqual(await engine.compactNow(agent()), { compacted: true, now: true })
  assert.equal(engine.calls.length, 1)
})

// ---------------------------------------------------------------------------
// 4. The budget-aware relay line (K3-flash R1 P1-3)
// ---------------------------------------------------------------------------

test('K3.2 P1-1: the budget cap keeps a reserve — relay_due fires at budget − reserve so the handoff request itself fits, and the finding names the reserve', async () => {
  // glm-5.4: budget 446,464, reserve 65,536 → capped line 380,928. A session at
  // 381k measured (above the capped line, far below the 450k hard line) gets
  // relay_due now, leaving ~65k for this step's input and the notice itself.
  const env = setup({ pressure: 381_000 })
  const session = env.agent({ id: 'session-fixture-budget' })
  const decision = await preStep(env.made, {
    agent: session,
    messages: [message('continue')],
    turn: 1,
    step: 1,
    next: async () => ({ kind: 'enter', messages: [message('continue')] }),
  })
  const notices = decision.messages.filter(item => item.source?.kind === 'session-relay')
  assert.equal(notices.length, 1, '381k is above the capped line 380,928: relay_due fires')
  const text = notices[0].content[0].text
  assert.match(text, /留出 65,536 tokens 余量后、以 380,928 提前触发/, 'the notice states the reserve and the effective line')
  const [row] = env.plugin.stats.recent({ limit: 10, kind: 'relay_due' })
  assert.equal(row.budgetTokens, 446_464)
  assert.equal(row.relayLineTokens, 380_928)
  assert.equal(row.meta.budgetCapped, true)
  const status = await env.made.tools.get('relay_status').execute({}, { agent: session })
  assert.deepEqual(status.budget, { budget: 446_464, reserve: 65_536, line: 380_928, over: { hard: 450_000, emergency: 480_000 } })
  assert.equal(status.state, 'RELAY_DUE')
  assert.equal(status.relayLineTokens, 380_928, 'the effective line is reported')
  assert.equal(status.projectedTokens, 381_000)
  assert.equal(status.thresholdTokens, 450_000, 'the configured line is still reported as configured')
  const state = await call(env.plugin.router, 'GET', `${PREFIX}/state`)
  assert.deepEqual(state.json().budget, { budget: 446_464, reserve: 65_536, line: 380_928, over: { hard: 450_000, emergency: 480_000 } })

  // Below the capped line nothing fires, even though the bare budget is far above.
  const calm = setup({ pressure: 380_000 })
  const calmDecision = await preStep(calm.made, { agent: calm.agent({ id: 'session-fixture-calm' }), messages: [message('go')], next: async () => ({ kind: 'enter', messages: [] }) })
  assert.equal(calmDecision.messages.filter(item => item.source?.kind === 'session-relay').length, 0, '380k < 380,928: no relay_due')

  // The finding is per session (K3-flash R2 P3): a route with a 4M window reports none.
  const roomy = env.agent({ id: 'session-fixture-budget-roomy', selected: [{ provider: 'big', model: 'model' }] })
  env.made.ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 4_000_000 }, defaultMaxTokens: 65_536 })
  assert.equal((await env.made.tools.get('relay_status').execute({}, { agent: roomy })).budget, null)

  // A configured hard line at or below the capped line is never capped (440k > 380,928 would be; use 370k).
  const fits = setup({ pressure: 370_000, config: { thresholdTokens: 370_000, emergencyThresholdTokens: 375_000, softThresholdTokens: 360_000 } })
  const fitsDecision = await preStep(fits.made, { agent: fits.agent({ id: 'session-fixture-fits' }), messages: [message('go')], next: async () => ({ kind: 'enter', messages: [] }) })
  assert.equal(fitsDecision.messages.filter(item => item.source?.kind === 'session-relay').length, 1, 'at the configured 370k line, uncapped')
  assert.equal((await fits.made.tools.get('relay_status').execute({}, { agent: fits.agent() })).budget, null, 'hard 370k / emergency 375k ≤ 380,928: no finding')

  // Edge (K3.2 P2-8): a configured hard line just above the capped line (381k > 380,928;
  // lines are multiples of 1000) is capped to 380,928, and the emergency line above the
  // cap is reported alongside it.
  const edge = setup({ pressure: 381_000, config: { thresholdTokens: 381_000, emergencyThresholdTokens: 400_000, softThresholdTokens: 370_000 } })
  const edgeSession = edge.agent({ id: 'session-fixture-edge' })
  const edgeDecision = await preStep(edge.made, { agent: edgeSession, messages: [message('go')], next: async () => ({ kind: 'enter', messages: [] }) })
  assert.equal(edgeDecision.messages.filter(item => item.source?.kind === 'session-relay').length, 1, '381k ≥ capped 380,928: relay_due')
  const edgeStatus = await edge.made.tools.get('relay_status').execute({}, { agent: edgeSession })
  assert.equal(edgeStatus.relayLineTokens, 380_928)
  assert.deepEqual(edgeStatus.budget, { budget: 446_464, reserve: 65_536, line: 380_928, over: { hard: 381_000, emergency: 400_000 } })

  // With compaction.block off the configured line stands and no budget is read.
  const off = setup({ pressure: 381_000, config: { compaction: { block: false } } })
  const offDecision = await preStep(off.made, { agent: off.agent({ id: 'session-fixture-off' }), messages: [message('go')], next: async () => ({ kind: 'enter', messages: [] }) })
  assert.equal(offDecision.messages.filter(item => item.source?.kind === 'session-relay').length, 0, 'below 450k: no relay_due when the guard is off')
})

test('K3.2 P1-2: the budget is the TARGET model\'s — a switch to a smaller-window route caps that very step', async () => {
  // The session's durable header points at a 1M-window route; this step's
  // modelSelection switches to glm-5.4 (512k). The budget must be read for
  // the target, so the first request on the new route is not sent over its
  // window without a handoff notice.
  const made = makeCtx({
    pressure: 381_000,
    modelInfo: {
      ...ONLINE_MODEL_INFO,
      'big/model-x': { contextWindow: 1_000_000, defaultMaxTokens: 65_536 },
    },
  })
  const home = tempHome('compaction-switch')
  const workspace = join(home, 'ws')
  mkdirSync(workspace, { recursive: true })
  const plugin = mountPlugin(made.ctx, demoConfig(workspace), { home, now: () => T0 })
  const own = makeAgent({ cwd: join(workspace, 'sub'), selected: [{ provider: 'big', model: 'model-x' }] })
  const preStepHandler = (payload, next) => dispatchListeners(made, 'agent/pre-step', payload, next)
  // Without a selection the 1M route governs: no cap (934,464 > 450k), no relay_due at 381k.
  const sameRoute = await preStepHandler({ agent: own, messages: [], turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(sameRoute.messages.filter(item => item.source?.kind === 'session-relay').length, 0)
  assert.equal((await made.tools.get('relay_status').execute({}, { agent: own })).budget, null)
  // This step switches to glm-5.4: the target's budget (446,464) caps the line at 380,928 → relay_due now.
  const switched = await preStepHandler(
    { agent: own, messages: [message('go')], turn: 1, step: 2, modelSelection: { provider: 'ollama', model: 'deepseek-v4.1-flash:1017' } },
    async () => ({ kind: 'enter', messages: [message('go')] }),
  )
  const notices = switched.messages.filter(item => item.source?.kind === 'session-relay')
  assert.equal(notices.length, 1, 'the target model\'s budget governs the target\'s first request')
  const [row] = plugin.stats.recent({ limit: 10, kind: 'relay_due' })
  assert.equal(row.relayLineTokens, 380_928)
  assert.equal(row.meta.budgetCapped, true)
})

test('with compaction blocked the session reaches the hard line and gets the relay notice: handoff, not compaction', async () => {
  const { made, engine, agent, plugin } = setup({ pressure: BELOW })
  const own = agent({ id: 'session-fixture-handoff' })
  // Step N: DSH asks at 390k (above its 380,928 line) — turned away.
  assert.equal(await engine.compactIfNeeded(own, 'pressure'), null)
  // The context keeps growing to the hard line: the next step carries relay_due.
  made.ctx.tokenMeter.contextPressure = () => ({ pressureTokens: 452_000, contextWindow: 512_000 })
  made.ctx.tokenMeter.measure = () => ({ totalTokens: 452_000, surfaceTokens: 0, nodes: [] })
  const userMsg = message('continue')
  const decision = await preStep(made, {
    agent: own,
    messages: [userMsg],
    turn: 1,
    step: 2,
    next: async () => ({ kind: 'enter', messages: [userMsg] }),
  })
  const notices = decision.messages.filter(item => item.source?.kind === 'session-relay')
  assert.equal(notices.length, 1)
  assert.match(notices[0].content[0].text, /\[SESSION-RELAY\]/)
  assert.match(notices[0].content[0].text, /452,000/)
  assert.equal(plugin.stats.recent({ limit: 100, kind: 'relay_due' }).length, 1)
  assert.equal(blockedRows(plugin).length, 1)
})

test('K3.2 P2-8: first step of a session (no durable request header) is neither blocked nor recorded, and caps nothing', async () => {
  const home = tempHome('compaction-first-step')
  const workspace = join(home, 'ws')
  mkdirSync(workspace, { recursive: true })
  const engine = new FakeEngine()
  const made = makeCtx({ pressure: 390_000, compaction: engine, modelInfo: ONLINE_MODEL_INFO })
  const plugin = mountPlugin(made.ctx, demoConfig(workspace), { home, now: () => T0 })
  const own = makeAgent({ cwd: join(workspace, 'sub'), request: undefined })
  own.session.requestHeader = () => undefined
  // The backend answers null itself at its line 328 (no header / no target): the guard lets it.
  assert.equal((await engine.compactIfNeeded(own, 'pressure')).compacted, true)
  assert.deepEqual(blockedRows(plugin), [], 'no row: nothing was turned away')
  // The pre-step reads no budget for a header-less session: the configured line stands.
  const decision = await preStep(made, { agent: own, messages: [message('go')], next: async () => ({ kind: 'enter', messages: [] }) })
  assert.equal(decision.messages.filter(item => item.source?.kind === 'session-relay').length, 0, '390k < 450k with no cap')
  const status = await made.tools.get('relay_status').execute({}, { agent: own })
  assert.equal(status.budget, null)
  assert.equal(status.relayLineTokens, 450_000)
})

test('K3.2 P2-3: a backend that nests compactPressure inside compactIfNeeded is measured once — the inner call passes through', async () => {
  // Shaped like the real BasicCompactionEngine: `compactIfNeeded('pressure')`
  // calls `this.compactPressure(agent, header, signal, false)`.
  class NestedEngine {
    constructor() {
      this.calls = []
      this.measures = 0
    }
    async compactIfNeeded(agent, trigger, signal) {
      this.calls.push(['compactIfNeeded', trigger])
      if (trigger === 'pressure') return this.compactPressure(agent, agent.session.requestHeader(), signal, false)
      return { compacted: true, trigger }
    }
    async compactPressure(agent, header, signal, requireBelowThreshold) {
      this.calls.push(['compactPressure', requireBelowThreshold])
      return { compacted: true, pressure: true }
    }
  }
  const engine = new NestedEngine()
  // Above the line (390k ≥ 380,928): blocked at the outer entry, the inner is never reached.
  const high = setup({ pressure: 390_000, engine })
  const own = high.agent({ id: 'session-fixture-nested-high' })
  assert.equal(await engine.compactIfNeeded(own, 'pressure'), null)
  assert.deepEqual(engine.calls, [], 'the backend was not entered')
  assert.deepEqual(blockedRows(high.plugin).map(row => row.meta.trigger), ['pressure'], 'one pressure row, no model-switch row')
  // Below the line (120k): let through, the nested inner call passes straight to the original.
  const low = setup({ pressure: 120_000, engine: new NestedEngine() })
  const lowEngine = low.engine
  const own2 = low.agent({ id: 'session-fixture-nested-low' })
  assert.equal((await lowEngine.compactIfNeeded(own2, 'pressure')).compacted, true)
  assert.deepEqual(lowEngine.calls, [['compactIfNeeded', 'pressure'], ['compactPressure', false]], 'the backend ran its own nested path untouched')
  assert.deepEqual(blockedRows(low.plugin), [])
})

test('K3.2 P2-4: the sink answers a promise, and a guard failure on a matched session blocks without throwing into DSH', async () => {
  const { engine, agent } = setup()
  const own = agent()
  const sink = engine.compactRegion(1, 2, own)
  assert.equal(typeof sink?.then, 'function', 'compactRegion wrap returns a promise (the seam is async)')
  assert.equal(await sink, null)
  // A guard helper that throws after the session is recognised: the matched
  // session still gets null, never a throw into the model-switch path.
  const broken = setup()
  const brokenOwn = broken.agent({ id: 'session-fixture-broken' })
  brokenOwn.session.requestHeader = () => { throw new Error('header read exploded') }
  // compactIfNeeded reads the header from the session (it throws inside the guard);
  // compactPressure receives its header as an argument and the meter explodes instead.
  broken.made.ctx.tokenMeter.measure = () => { throw new Error('meter exploded') }
  await assert.doesNotReject(() => broken.engine.compactIfNeeded(brokenOwn, 'pressure'), 'the step path never sees a guard failure')
  await assert.doesNotReject(() => broken.engine.compactPressure(brokenOwn, { config: { provider: 'ollama', model: 'deepseek-v4.1-flash:1017' } }), 'the model-switch path never sees a guard failure')
  assert.deepEqual(broken.engine.calls, [], 'fail closed: the backend was not entered')
})

test('K3.2 P2-5: mount().dispose() restores the engine even without unloading the cordis fiber', async () => {
  const { plugin, engine, agent, made } = setup()
  const own = agent()
  assert.equal(await engine.compactIfNeeded(own, 'pressure'), null)
  plugin.dispose()
  assert.equal(Object.prototype.hasOwnProperty.call(engine, 'compactIfNeeded'), false, 'the wrap is gone')
  assert.equal((await made.tools.get('relay_status').execute({}, { agent: own })).compaction.engine, false, 'and the status says so')
  assert.equal((await engine.compactIfNeeded(own, 'pressure')).compacted, true, 'the backend is back to its own methods')
})

test('K3.2 P2-8: the wrap lands on the instance behind a proxy whose defineProperty trap would otherwise misroute', async () => {
  const engine = new FakeEngine()
  const ORIGINAL = Symbol.for('cordis.original')
  let definePropertyTargets = []
  const proxy = new Proxy(engine, {
    get: (target, prop, receiver) => (prop === ORIGINAL ? target : Reflect.get(target, prop, receiver)),
    defineProperty: (target, key, desc) => {
      definePropertyTargets.push(target)
      return Reflect.defineProperty(target, key, desc)
    },
  })
  const { agent } = setup({ engine: proxy })
  assert.equal(await proxy.compactIfNeeded(agent(), 'pressure'), null)
  assert.deepEqual(definePropertyTargets, [], 'defineProperty never went through the proxy: the wrap was installed on the raw instance')
  assert.equal(Object.prototype.hasOwnProperty.call(engine, 'compactIfNeeded'), true, 'the wrapper is an own property of the instance')
  assert.notEqual(engine.compactIfNeeded, FakeEngine.prototype.compactIfNeeded)
  assert.deepEqual(engine.calls, [])
})

test('K3.2 round-2 P2-1: a backend that throws is run exactly once and its error reaches DSH untouched — for an unowned session and for a matched one let through', async () => {
  class ThrowingEngine {
    constructor() { this.calls = [] }
    async compactIfNeeded(agent, trigger) { this.calls.push(trigger); throw new Error('backend exploded') }
    async compactPressure(agent, header) { this.calls.push('pressure'); throw new Error('backend exploded') }
  }
  // Unowned session (guard off): the original runs once and the error propagates.
  const off = setup({ engine: new ThrowingEngine(), config: { compaction: { block: false } } })
  await assert.rejects(() => off.engine.compactIfNeeded(off.agent(), 'pressure'), /backend exploded/)
  assert.deepEqual(off.engine.calls, ['pressure'], 'one call, not two')
  // Matched session below the line (120k): let through → one call, error propagates.
  const low = setup({ pressure: 120_000, engine: new ThrowingEngine() })
  await assert.rejects(() => low.engine.compactIfNeeded(low.agent(), 'pressure'), /backend exploded/)
  assert.deepEqual(low.engine.calls, ['pressure'], 'one call, not two')
  assert.deepEqual(blockedRows(low.plugin), [], 'a let-through is not a block')
})

test('K3.2 round-2 P2-4: the budget line is judged on measure, not on the lagging pressure — both ways — and a hard line equal to the capped line is not a cap', async () => {
  // pressure 410k / measure 447k: the lagging prompt figure is below the capped
  // line 380,928? No — 410k is above; use 370k / 381k instead so only `measure` crosses.
  const up = setup({ pressure: 370_000, measure: 381_000 })
  const upDecision = await preStep(up.made, { agent: up.agent({ id: 'session-fixture-split-up' }), messages: [message('go')], next: async () => ({ kind: 'enter', messages: [] }) })
  assert.equal(upDecision.messages.filter(item => item.source?.kind === 'session-relay').length, 1, 'measure 381k ≥ capped 380,928 fires although the prompt figure is 370k')
  // pressure 381k / measure 370k (the surface shrank since the last prompt): nothing fires.
  const down = setup({ pressure: 381_000, measure: 370_000 })
  const downDecision = await preStep(down.made, { agent: down.agent({ id: 'session-fixture-split-down' }), messages: [message('go')], next: async () => ({ kind: 'enter', messages: [] }) })
  assert.equal(downDecision.messages.filter(item => item.source?.kind === 'session-relay').length, 0, 'measure 370k < capped 380,928 does not fire although the prompt figure is 381k')
  // Equality (lines are multiples of 1000, so pin the cap itself): a configured
  // hard line of exactly budget − reserve is the configured line, not a cap —
  // no budget paragraph, no budgetCapped, no finding for the hard line.
  const eq = setup({ pressure: 380_928, config: { thresholdTokens: 380_000, emergencyThresholdTokens: 400_000, softThresholdTokens: 370_000 } })
  eq.made.ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 512_000 }, defaultMaxTokens: 66_072 }) // budget 445,928 → cap 380,392 < 380,000? no: 380,392 > 380,000 → configured line stands
  const eqSession = eq.agent({ id: 'session-fixture-eq' })
  await preStep(eq.made, { agent: eqSession, messages: [message('go')], next: async () => ({ kind: 'enter', messages: [] }) })
  const eqStatus = await eq.made.tools.get('relay_status').execute({}, { agent: eqSession })
  assert.equal(eqStatus.relayLineTokens, 380_000, 'the configured hard line stands: the cap is above it')
  assert.deepEqual(eqStatus.budget, { budget: 445_928, reserve: 65_536, line: 380_000, over: { emergency: 400_000 } }, 'only the emergency line is over the ceiling')
  const [eqRow] = eq.plugin.stats.recent({ limit: 10, kind: 'relay_due' })
  assert.ok(eqRow, 'relay_due fired at the configured line')
  assert.equal(eqRow.relayLineTokens, undefined, 'no cap fields on the row: the configured line fired, not the budget')
  assert.equal(eqRow.meta?.budgetCapped, undefined, 'not marked budgetCapped')
})

test('K3.2 round-2 P2-4: rule 5 says the block is enforced only while the engine is actually wrapped', async () => {
  const enforced = textOf(buildDecisionRuleMessage({ turn: 1, compaction: { block: true }, compactionEnforced: true }))
  assert.match(enforced, /DSH 的自动压缩已被插件拦截/)
  assert.doesNotMatch(enforced, /未接入压缩引擎/)
  assert.doesNotMatch(enforced, /正在自动重接/)
  const notEnforced = textOf(buildDecisionRuleMessage({ turn: 1, compaction: { block: true }, compactionEnforced: false }))
  assert.match(notEnforced, /插件设置已开启拦截，拦截器正在自动重接，模型不得自行触发任何压缩/)
  assert.doesNotMatch(notEnforced, /已被插件拦截/)
  assert.doesNotMatch(notEnforced, /未接入压缩引擎/, 'does not blame the host for a guard failure')
  // Through the pre-step with no compaction service at all: the honest variant is what the lead reads.
  const home = tempHome('compaction-rule5')
  const workspace = join(home, 'ws')
  mkdirSync(workspace, { recursive: true })
  const made = makeCtx({ pressure: 100_000 }) // no `compaction` service
  const plugin = mountPlugin(made.ctx, demoConfig(workspace), { home, now: () => T0 })
  const decision = await preStep(made, { agent: makeAgent({ cwd: join(workspace, 'sub'), createdAt: T0 - 60_000 }), messages: [message('go')], turn: 1, step: 1, next: async () => ({ kind: 'enter', messages: [] }) })
  const rule = decision.messages.find(item => item.source?.kind === 'session-relay-decision')
  assert.ok(rule, 'the per-turn rule is injected')
  assert.match(textOf(rule), /拦截器正在自动重接/)
  assert.doesNotMatch(textOf(rule), /DSH 的自动压缩已被插件拦截/)
  // Pre-step self-heal failed (`engine-unavailable`): one failed row per session and reason, never flooding.
  const failedRows = plugin.stats.recent({ limit: 20, kind: 'compaction_guard' })
  assert.equal(failedRows.length, 1)
  assert.equal(failedRows[0].meta.state, 'failed')
  assert.equal(failedRows[0].meta.reason, 'engine-unavailable')
  assert.equal(plugin.stats.aggregate({ range: 'all' }).totals.compactionGuardFailed, 1)
  await preStep(made, { agent: makeAgent({ id: 'session-fixture-rule5-other', cwd: join(workspace, 'sub') }), messages: [message('go')], turn: 1, step: 1, next: async () => ({ kind: 'enter', messages: [] }) })
  assert.equal(plugin.stats.recent({ limit: 20, kind: 'compaction_guard' }).length, 2, 'keyed per session and reason')
})

test('StatsStore: compaction_guard is a known kind with failed counter per session and lost / failed in totals', () => {
  const stats = new StatsStore({ dataDir: join(tempHome('stats-guard'), 'data'), now: () => T0 })
  assert.equal(stats.append({ kind: 'compaction_guard', key: 'g1', sessionId: 's1', workspaceId: 'demo', meta: { state: 'lost', reason: 'service-unset', inject: 'called', attempts: 1 } }), true)
  assert.equal(stats.append({ kind: 'compaction_guard', key: 'g2', sessionId: 's1', workspaceId: 'demo', meta: { state: 'armed', trigger: 'pre-step', inject: 'called', attempts: 2, level: 'instance' } }), true)
  assert.equal(stats.append({ kind: 'compaction_guard', key: 'g3', sessionId: 's1', workspaceId: 'demo', meta: { state: 'failed', reason: 'frozen', error: 'x', level: null } }), true)
  assert.equal(stats.append({ kind: 'compaction_guard', key: 'g4', meta: { state: 'lost', reason: 'dispose' } }), true, 'global rows without sessionId are kept')
  // `lost` rows are engine-level in production: only `totals` exposes compactionGuardLost.
  assert.equal(stats.session('s1').compactionGuardLost, undefined)
  assert.equal(stats.session('s1').compactionGuardFailed, 1)
  const all = stats.aggregate({ range: 'all' })
  assert.equal(all.totals.compactionGuardLost, 2)
  assert.equal(all.totals.compactionGuardFailed, 1)
  assert.equal(all.sessions.find(s => s.id === 's1').compactionGuardLost, undefined)
  assert.equal(all.sessions.find(s => s.id === 's1').compactionGuardFailed, 1)
  assert.equal(stats.recent({ kind: 'compaction_guard', limit: 10 }).length, 4)
  stats.flush()
  const reloaded = new StatsStore({ dataDir: stats.dir, now: () => T0 })
  assert.equal(reloaded.session('s1').compactionGuardLost, undefined)
  assert.equal(reloaded.session('s1').compactionGuardFailed, 1)
})
test('StatsStore: compaction_blocked is a known kind counted per session and in the summary, with scalar meta only', () => {
  const stats = new StatsStore({ dataDir: join(tempHome('stats-compaction'), 'data'), now: () => T0 })
  const appended = stats.append({
    kind: 'compaction_blocked', key: 'compaction_blocked#s1#pressure', sessionId: 's1', workspaceId: 'demo', cwd: '/w',
    pressureTokens: BELOW, provider: 'p', model: 'm', meta: { trigger: 'pressure', threshold: ONLINE_THRESHOLD, nested: { a: 1 }, long: 'x'.repeat(500) },
  })
  assert.equal(appended, true)
  assert.equal(stats.append({ kind: 'compaction_blocked', key: 'compaction_blocked#s1#pressure', sessionId: 's1' }), false, 'the key dedupes')
  const [row] = stats.recent({ limit: 10, kind: 'compaction_blocked' })
  assert.equal(row.meta.trigger, 'pressure')
  assert.equal(row.meta.threshold, ONLINE_THRESHOLD)
  assert.equal(row.meta.nested, undefined, 'object meta never reaches the ledger')
  assert.ok(row.meta.long.length <= 200)
  assert.equal(stats.allSessions()[0].compactionBlocked, 1)
  assert.equal(stats.aggregate({ range: 'all' }).totals.compactionBlocked, 1)
  assert.equal(stats.aggregate({ range: 'all' }).sessions[0].compactionBlocked, 1)
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Drive `handler` with a fake request and response (the api.test.mjs shape). */
async function call(handler, method, path, { body, headers = {} } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.isBuffer(body) ? body : Buffer.from(body)])
  req.url = path
  req.method = method
  req.headers = { host: '127.0.0.1:54216', ...headers }
  req.socket = { encrypted: false }
  const res = {
    headersSent: false,
    status: 0,
    headers: {},
    text: '',
    writeHead(status, heads) {
      this.status = status
      this.headers = heads
    },
    end(text) {
      this.text = String(text ?? '')
      this.headersSent = true
    },
  }
  await handler(req, res)
  return { status: res.status, headers: res.headers, text: res.text, json: () => JSON.parse(res.text) }
}

test('stale-target guard: when ctx.get("compaction") changes without an internal/service event, heal marks service-replaced and wraps the new instance', async () => {
  const env = setup({ engine: new FakeEngine() })
  const first = env.engine
  assert.equal(await first.compactIfNeeded(env.agent(), 'pressure'), null, 'first engine wrapped')
  const second = new FakeEngine()
  // Swap the service value directly (e.g. reflect.set) without emitting internal/service.
  env.made.ctx.services.compaction = second
  assert.equal(Object.prototype.hasOwnProperty.call(second, 'compactIfNeeded'), false, 'not wrapped yet')

  await preStep(env.made, { agent: env.agent() })

  assert.equal(Object.prototype.hasOwnProperty.call(second, 'compactIfNeeded'), true, 'new instance wrapped on pre-step')
  assert.equal(await second.compactIfNeeded(env.agent(), 'pressure'), null, 'new instance guard blocks')
  assert.equal(second.calls.length, 0, 'new instance original body did not run')
  const rows = env.plugin.stats.recent({ limit: 50, kind: 'compaction_guard' })
  const lost = rows.find(row => row.meta?.state === 'lost' && row.meta?.reason === 'service-replaced')
  assert.ok(lost, 'lost{reason: service-replaced} row written')
  assert.equal(lost.meta.level, undefined, 'markLost cleared detail.level (level omitted from meta)')
  const view = (await statusOf(env)).compaction
  assert.equal(view.engine, true)
  assert.equal(view.detail.level, 'instance')
  assert.equal(view.detail.lostReason, 'service-replaced')
})

test('dispose restores a guard that was frozen after wrapping without throwing and still writes the lost row', async () => {
  const env = setup({ engine: new FakeEngine() })
  const own = env.agent()
  assert.equal(await env.engine.compactIfNeeded(own, 'pressure'), null, 'initially wrapped')
  Object.freeze(env.engine) // own wrapper + symbol record now non-configurable
  const api = env.plugin
  // Strict-mode `delete` on the frozen instance must not escape dispose() or strand `engine: true`.
  api.dispose?.()
  await env.made.runEffects()
  const view = await env.made.tools.get('relay_status').execute({}, { agent: own }).then(r => r.compaction)
  assert.equal(view.engine, false)
  assert.equal(view.detail.level, null)
  assert.equal(view.detail.lostReason, 'dispose')
  assert.ok(env.plugin.stats.recent({ limit: 50, kind: 'compaction_guard' }).some(row => row.meta?.state === 'lost' && row.meta?.reason === 'dispose'))
})

test('provider sweep marks post-unload states 0, 3, 4 as service-disposed and keeps states 1, 2, 5 wrapped', async () => {
  // Kept states 1 LOADING / 2 ACTIVE / 5 UNLOADING: same instance stays wrapped, no `lost` rows.
  const env = setup({ engine: new FakeEngine() })
  const inst = env.engine
  assert.equal(await inst.compactIfNeeded(env.agent(), 'pressure'), null, 'initially wrapped')
  for (const state of [1, 5, 2]) {
    inst.ctx = { fiber: { state } } // 1 and 5 are transient reload windows where old hooks may still fire
    await preStep(env.made, { agent: env.agent() })
    assert.equal(Object.prototype.hasOwnProperty.call(inst, 'compactIfNeeded'), true, `state ${state} keeps wrapper`)
    assert.equal(env.made.ctx.services.compaction, inst)
    assert.equal(env.plugin.stats.recent({ limit: 50, kind: 'compaction_guard' }).filter(row => row.meta?.state === 'lost').length, 0, `state ${state} writes no lost row`)
    assert.equal((await statusOf(env)).compaction.engines, 1)
  }

  // Post-unload inactive/terminal states 0 PENDING / 3 FAILED / 4 DISPOSED: each swept with `service-disposed`.
  for (const state of [0, 3, 4]) {
    const deadEnv = setup({ engine: new FakeEngine() })
    const dead = deadEnv.engine
    assert.equal(await dead.compactIfNeeded(deadEnv.agent(), 'pressure'), null, `state ${state}: initially wrapped`)
    dead.ctx = { fiber: { state } }
    deadEnv.made.ctx.services.compaction = undefined // store slot gone once unload completed
    await preStep(deadEnv.made, { agent: deadEnv.agent() })

    const lost = deadEnv.plugin.stats.recent({ limit: 50, kind: 'compaction_guard' }).filter(row => row.meta?.state === 'lost')
    assert.equal(lost.length, 1, `state ${state} provider swept with one lost row`)
    assert.equal(lost[0].meta.reason, 'service-disposed')
    assert.equal(lost[0].meta.realm, 'host')
    assert.equal(Object.prototype.hasOwnProperty.call(dead, 'compactIfNeeded'), false, `state ${state} wrapper restored`)
    assert.equal((await statusOf(deadEnv)).compaction.engine, false)
    assert.equal((await statusOf(deadEnv)).compaction.engines, 0)
  }
})
