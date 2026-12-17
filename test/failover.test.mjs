/**
 * `agent/request-error`: the bounded A → B → C route failover of a verified
 * bootstrap session, the automatic continuation on the new route (and the
 * sweep that resumes a session whose notice was left parked in its inbox),
 * everything that must not trigger either, and the unchanged whitelist of
 * `relay_route`.
 */

import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { defaultConfig } from '../src/config.js'
import { buildFailoverMessage, isRouteFailure, parseMeta } from '../src/protocol.js'
import { EVENT_KINDS } from '../src/stats.js'
import {
  bootstrapText, demoConfig, fakeInbox, makeAgent, makeCtx, message, modelInfo, mountPlugin, preStep, prepareProject,
  requestError, scheduleMessage, tempHome,
} from './helpers.mjs'

const T0 = 1_766_000_000_000
const ROUTE_A = { provider: 'ollama', model: 'deepseek-v4.1-flash:1017', reasoningEffort: 'high' }
const ROUTE_B = { provider: 'ollama-b', model: 'deepseek-v4.1-flash:1017', reasoningEffort: 'high' }
const ROUTE_C = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' }
const ALL_REGISTERED = {
  ollama: [modelInfo('deepseek-v4.1-flash:1017')],
  'ollama-b': [modelInfo('deepseek-v4.1-flash:1017')],
  'deepseek-account': [modelInfo('deepseek-flash')],
}
const QUOTA = { code: 'QUOTA', message: 'quota exhausted' }
const DELEGATED = Symbol('delegated')

/** A fake agent that already carries a verified bootstrap delivery on its surface. */
function setup({ models = ALL_REGISTERED, config, ctxOptions = {}, surface = 'verified' } = {}) {
  const home = tempHome('failover')
  const root = join(home, 'project')
  mkdirSync(root, { recursive: true })
  const digest = prepareProject(root)
  const made = makeCtx({ models, ...ctxOptions })
  const plugin = mountPlugin(made.ctx, demoConfig(root, config), { home, now: () => T0 })
  const events = surface === 'verified'
    ? [{ type: 'user/message', seq: 1, time: T0, data: scheduleMessage(bootstrapText(digest)) }]
    : surface === 'forged'
      ? [{ type: 'user/message', seq: 1, time: T0, data: scheduleMessage(bootstrapText('0'.repeat(64))) }]
      : surface === 'manual'
        ? [{ type: 'user/message', seq: 1, time: T0, data: message(bootstrapText(digest), 'user') }]
        : []
  return {
    home,
    root,
    digest,
    made,
    plugin,
    /** `fail()` is what the loop's `next()` would answer: the failure stays terminal. */
    fail: (agent, payload = {}) => requestError(made, { agent, ...payload, next: async () => DELEGATED }),
    agent: (extra = {}) => makeAgent({ cwd: root, surface: events.map(event => ({ ...event })), ...extra }),
  }
}

const failoverEvents = plugin => plugin.stats.recent({ limit: 100, kind: 'failover' })

test('A → B: a route failure of the lead route selects B and queues one follow-up', async () => {
  const { fail, agent, made, plugin } = setup()
  const own = agent({ id: 'session-fixture-a' })
  assert.equal(await fail(own, { provider: 'ollama', failure: QUOTA }), undefined, 'the listener owns the recovery and does not delegate')
  assert.deepEqual(own.selections, [ROUTE_B])
  assert.equal(own.followups.length, 1)
  const notice = own.followups[0]
  assert.equal(notice.source.kind, 'session-relay')
  assert.equal(notice.source.summary, 'Route failover')
  const text = notice.content[0].text
  assert.ok(text.includes('[DSH-RELAY-FAILOVER]'))
  assert.ok(text.includes('路由 ollama 失败（QUOTA）'))
  assert.ok(text.includes('ollama-b/deepseek-v4.1-flash:1017（high）'))
  assert.ok(text.includes('不要重做已完成项'), 'the next step is told how to continue')

  const events = failoverEvents(plugin)
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'failover')
  assert.equal(events[0].key, `failover#${notice.id}`, 'the ledger identity is the follow-up message id')
  assert.equal(events[0].origin, 'live')
  assert.equal(events[0].sessionId, 'session-fixture-a')
  assert.equal(events[0].from, 'ollama')
  assert.deepEqual(events[0].to, { provider: 'ollama-b', model: 'deepseek-v4.1-flash:1017', priority: 'B' })
  assert.equal(events[0].code, 'QUOTA')
  assert.equal(plugin.stats.session('session-fixture-a').failovers, 1)
  assert.deepEqual(made.calls.listModels.slice(-3), ['ollama-b'], 'only the routes after the failed one are probed')
})

test('B → C, then C wraps to A: the chain end is no longer a dead end', async () => {
  const { fail, agent, plugin } = setup()
  const own = agent()
  await fail(own, { provider: 'ollama-b', failure: { code: 'AUTH', message: 'bad key' } })
  assert.deepEqual(own.selections, [ROUTE_C])
  assert.ok(own.followups[0].content[0].text.includes('deepseek-account/deepseek-flash（max）'))
  assert.equal(failoverEvents(plugin)[0].meta.wrap, false, 'a forward switch is not a wrap')
  // C is the last route of the chain: its failure wraps to the front.
  await fail(own, { provider: 'deepseek-account', failure: { code: 'SERVER', message: '5xx' } })
  assert.deepEqual(own.selections, [ROUTE_C, ROUTE_A])
  assert.ok(own.followups[1].content[0].text.includes('ollama/deepseek-v4.1-flash:1017（high）'))
  assert.equal(failoverEvents(plugin)[0].meta.wrap, true, 'the ledger records the wrap')
  assert.equal(failoverEvents(plugin)[0].to.priority, 'A')
  // The cap (2) is reached: A's own failure is delegated.
  assert.equal(await fail(own, { provider: 'ollama', failure: QUOTA }), DELEGATED)
  assert.equal(own.selections.length, 2)
  assert.equal(failoverEvents(plugin).length, 2)
})

test('at most two switches: the full chain A → B → C is the limit', async () => {
  const { fail, agent, plugin } = setup()
  const own = agent()
  await fail(own, { provider: 'ollama', failure: QUOTA })
  await fail(own, { provider: 'ollama-b', failure: QUOTA })
  assert.deepEqual(own.selections, [ROUTE_B, ROUTE_C])
  assert.equal(failoverEvents(plugin).length, 2)
  assert.equal(plugin.stats.session(own.session.id).failovers, 2)
  // A lower cap stops earlier even though a route is left.
  const capped = setup({ config: { maxFailovers: 1 } })
  const one = capped.agent()
  await capped.fail(one, { provider: 'ollama', failure: QUOTA })
  assert.equal(await capped.fail(one, { provider: 'ollama-b', failure: QUOTA }), DELEGATED, 'the cap is reached')
  assert.deepEqual(one.selections, [ROUTE_B])
  assert.equal(failoverEvents(capped.plugin).length, 1)
  const off = setup({ config: { maxFailovers: 0 } })
  const none = off.agent()
  assert.equal(await off.fail(none, { provider: 'ollama', failure: QUOTA }), DELEGATED)
  assert.deepEqual(none.selections, [])
  assert.deepEqual(failoverEvents(off.plugin), [])
})

test('the chain wraps: B\'s failure selects A when B is the last route (two accounts, glm-b exhausted)', async () => {
  // The 0.7.1 online shape: chain [A, B], the session on B, B answers 429
  // RATE_LIMIT "已达到 5 小时的使用上限" while A is back.
  const glmA = { provider: '智谱-glm-a', model: 'glm-5.4', label: 'A', effort: 'high' }
  const glmB = { provider: '智谱-glm-b', model: 'glm-5.4', label: 'B', effort: 'high' }
  const { fail, agent, made, plugin } = setup({
    models: { '智谱-glm-a': [modelInfo('glm-5.4')], '智谱-glm-b': [modelInfo('glm-5.4')] },
    config: { lead: { strategy: 'availability', candidates: [glmA, glmB] } },
  })
  const own = agent({ id: 'session-283997e5', idle: Promise.withResolvers().promise })
  own.model.current = () => ({ provider: '智谱-glm-b', model: 'glm-5.4', reasoningEffort: 'high' })
  const failure = { code: 'RATE_LIMIT', status: 429, message: '429: {"code":"1308","message":"已达到 5 小时的使用上限。您的限额将在 2026-12-17 12:07:48 重置。"}' }
  assert.equal(await fail(own, { provider: '智谱-glm-b', failure }), undefined, 'the listener owns the recovery')
  assert.deepEqual(own.selections, [{ provider: '智谱-glm-a', model: 'glm-5.4', reasoningEffort: 'high' }])
  assert.deepEqual(made.calls.listModels, ['智谱-glm-a'], 'only the wrapped candidate is probed, never the failed one')
  const [event] = failoverEvents(plugin)
  assert.equal(event.from, '智谱-glm-b')
  assert.equal(event.code, 'RATE_LIMIT')
  assert.deepEqual(event.to, { provider: '智谱-glm-a', model: 'glm-5.4', priority: 'A' })
  assert.deepEqual(event.meta, { fromModel: 'glm-5.4', fromModelKnown: true, exactRoute: true, resume: 'deferred', wrap: true })
  assert.equal(event.sessionId, 'session-283997e5')
  assert.equal(own.followups.length, 0, 'deferred: the notice waits for the failed turn to close')
})

test('the wrap is bounded: A ⇄ B ping-pongs at most to maxFailovers, then the failure is delegated', async () => {
  const glmA = { provider: '智谱-glm-a', model: 'glm-5.4', effort: 'high' }
  const glmB = { provider: '智谱-glm-b', model: 'glm-5.4', effort: 'high' }
  const { fail, agent, plugin } = setup({
    models: { '智谱-glm-a': [modelInfo('glm-5.4')], '智谱-glm-b': [modelInfo('glm-5.4')] },
    config: { lead: { strategy: 'availability', candidates: [glmA, glmB] } },
  })
  const own = agent()
  let select = { provider: '智谱-glm-b', model: 'glm-5.4', reasoningEffort: 'high' }
  own.model.current = () => select
  await fail(own, { provider: '智谱-glm-b', failure: QUOTA }) // B → A: the wrap
  select = { provider: '智谱-glm-a', model: 'glm-5.4', reasoningEffort: 'high' }
  await fail(own, { provider: '智谱-glm-a', failure: QUOTA }) // A → B: forward again (A is the chain's front)
  assert.deepEqual(own.selections.map(route => route.provider), ['智谱-glm-a', '智谱-glm-b'])
  assert.deepEqual(failoverEvents(plugin).map(event => event.meta.wrap), [false, true], 'newest first: A → B is forward, B → A was the wrap')
  select = { provider: '智谱-glm-b', model: 'glm-5.4', reasoningEffort: 'high' }
  assert.equal(await fail(own, { provider: '智谱-glm-b', failure: QUOTA }), DELEGATED, 'the cap ends the ping-pong')
  assert.equal(own.selections.length, 2)
  assert.equal(failoverEvents(plugin).length, 2)
})

test('a wrap never reselects the failed route and skips an unregistered one on the way', async () => {
  // Chain [A, B, C]: C fails, A has no adapter, so the wrap passes A and lands on B.
  const { fail, agent, made } = setup({ models: { 'ollama-b': [modelInfo('deepseek-v4.1-flash:1017')], 'deepseek-account': [modelInfo('deepseek-flash')] } })
  const own = agent()
  own.model.current = () => ({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' })
  await fail(own, { provider: 'deepseek-account', failure: QUOTA })
  assert.deepEqual(own.selections, [ROUTE_B])
  assert.deepEqual(made.calls.listModels, ['ollama', 'ollama-b'], 'A is probed and skipped; C itself is never probed again')
})

test('a duplicate (provider, model) candidate under another id never reselects the failed route', async () => {
  // The validator rejects duplicate ids, not duplicate provider/model pairs:
  // a2 is the failed route in disguise, and the wrap would reach it once B
  // (no adapter) is skipped.
  const a1 = { id: 'a1', provider: 'p', model: 'm1', effort: 'high' }
  const b = { id: 'b', provider: 'p2', model: 'm3', effort: 'max' }
  const a2 = { id: 'a2', provider: 'p', model: 'm1', effort: 'high' }
  const { fail, agent, plugin } = setup({ models: { p: [modelInfo('m1')] }, config: { lead: { strategy: 'availability', candidates: [a1, b, a2] } } })
  const own = agent()
  own.model.current = () => ({ provider: 'p', model: 'm1', reasoningEffort: 'high' })
  assert.equal(await fail(own, { provider: 'p', failure: QUOTA }), DELEGATED)
  assert.deepEqual(own.selections, [])
  assert.deepEqual(failoverEvents(plugin), [])
})

test('an unregistered route is skipped: A → C when B has no adapter', async () => {
  const { fail, agent, made } = setup({ models: { ollama: [modelInfo('deepseek-v4.1-flash:1017')], 'deepseek-account': [modelInfo('deepseek-flash')] } })
  const own = agent()
  await fail(own, { provider: 'ollama', failure: QUOTA })
  assert.deepEqual(own.selections, [ROUTE_C], 'B is skipped, not selected')
  assert.ok(made.calls.listModels.includes('ollama-b'), 'B was probed')
  // Nothing registered behind the failed route: delegate.
  const alone = setup({ models: { ollama: [modelInfo('deepseek-v4.1-flash:1017')] } })
  const stranded = alone.agent()
  assert.equal(await alone.fail(stranded, { provider: 'ollama', failure: QUOTA }), DELEGATED)
  assert.deepEqual(stranded.selections, [])
})

const ROUTE_P1 = { provider: 'p', model: 'm1', effort: 'high' }
const ROUTE_P2 = { provider: 'p', model: 'm2', effort: 'high' }
const ROUTE_Q = { provider: 'p2', model: 'm3', effort: 'max' }
const SELECT_P2 = { provider: 'p', model: 'm2', reasoningEffort: 'high' }
const SELECT_Q = { provider: 'p2', model: 'm3', reasoningEffort: 'max' }
const MULTI_MODEL = {
  p: [modelInfo('m1'), modelInfo('m2')],
  p2: [modelInfo('m3')],
}

/** A verified bootstrap session whose chain carries two models of one provider. */
function multiModelSetup(candidates = [ROUTE_P1, ROUTE_P2, ROUTE_Q], models = MULTI_MODEL) {
  return setup({ models, config: { lead: { strategy: 'availability', candidates } } })
}

test('failover locates the failed model when one provider carries several', async () => {
  const { fail, agent, plugin } = multiModelSetup()
  const own = agent()
  own.model.current = () => ({ provider: 'p', model: 'm2', reasoningEffort: 'high' })
  await fail(own, { provider: 'p', failure: QUOTA })
  assert.deepEqual(own.selections, [SELECT_Q], 'p/m2 must not be reselected after it failed')
  assert.equal(own.followups.length, 1)
  const [event] = failoverEvents(plugin)
  assert.deepEqual(event.to, { provider: 'p2', model: 'm3', priority: 'C' })
  assert.equal(event.meta.fromModel, 'm2')
  assert.equal(event.meta.exactRoute, true)
})

test('the last model of a provider wraps to the earlier model of the same provider', async () => {
  const { fail, agent, plugin } = multiModelSetup([ROUTE_P1, ROUTE_P2], { p: [modelInfo('m1'), modelInfo('m2')] })
  const own = agent()
  own.model.current = () => ({ provider: 'p', model: 'm2', reasoningEffort: 'high' })
  await fail(own, { provider: 'p', failure: QUOTA })
  assert.deepEqual(own.selections, [{ provider: 'p', model: 'm1', reasoningEffort: 'high' }], 'p/m2 is never reselected; the chain wraps to p/m1')
  const [event] = failoverEvents(plugin)
  assert.equal(event.meta.wrap, true)
  assert.equal(event.meta.fromModel, 'm2')
  assert.equal(event.to.priority, 'A')
})

test('an unknowable current model uses the documented provider fallback and records it', async () => {
  const { fail, agent, plugin } = multiModelSetup()
  const own = agent() // current() still answers the default ollama route, not the failing p/m2
  await fail(own, { provider: 'p', failure: QUOTA })
  assert.deepEqual(own.selections, [SELECT_P2], 'the fallback starts at the provider and picks the next candidate')
  const [event] = failoverEvents(plugin)
  assert.equal(event.meta.fromModelKnown, false)
  assert.equal(event.meta.exactRoute, false)
  assert.equal(event.meta.fromModel, '')
})

test('a failure that is not a route failure never switches', async () => {
  const { fail, agent, made, plugin } = setup()
  for (const failure of [
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too long' },
    { code: 'HTTP_400', message: 'bad request' },
    { code: 'HTTP_404', message: 'no such model' },
    { code: 'INVALID_REQUEST', message: 'malformed' },
    { message: 'the response was cut off' },
    {},
    undefined,
  ]) {
    const own = agent({ id: `session-fixture-${String(failure?.code ?? 'none')}` })
    assert.equal(await fail(own, { provider: 'ollama', failure }), DELEGATED, JSON.stringify(failure))
    assert.deepEqual(own.selections, [])
    assert.equal(own.followups.length, 0)
  }
  assert.deepEqual(failoverEvents(plugin), [])
  assert.equal(made.calls.listModelsCalls, 0, 'no catalog lookup for a non-route failure')
})

test('a provider outside the relay chain is never failed over', async () => {
  const { fail, agent, plugin } = setup()
  for (const provider of ['minimax', 'ollama-c', undefined, '']) {
    const own = agent()
    assert.equal(await fail(own, { provider, failure: QUOTA }), DELEGATED)
    assert.deepEqual(own.selections, [])
  }
  assert.deepEqual(failoverEvents(plugin), [])
})

test('subagents, other workspaces and unverified sessions do not fail over', async () => {
  const sub = setup()
  const child = sub.agent({ header: { parentSession: 'session-fixture-parent' } })
  assert.equal(await sub.fail(child, { provider: 'ollama', failure: QUOTA }), DELEGATED)
  assert.deepEqual(child.selections, [])
  const open = setup({ config: { excludeSubagents: false } })
  const included = open.agent({ header: { origin: 'subagent' } })
  await open.fail(included, { provider: 'ollama', failure: QUOTA })
  assert.deepEqual(included.selections, [ROUTE_B], '…unless they are explicitly included')

  const elsewhere = setup()
  const stranger = elsewhere.agent({ cwd: tempHome('elsewhere') })
  assert.equal(await elsewhere.fail(stranger, { provider: 'ollama', failure: QUOTA }), DELEGATED)

  for (const surface of ['forged', 'manual', 'none']) {
    const unverified = setup({ surface })
    const own = unverified.agent()
    assert.equal(await unverified.fail(own, { provider: 'ollama', failure: QUOTA }), DELEGATED, `surface: ${surface}`)
    assert.deepEqual(own.followups, [])
    assert.deepEqual(failoverEvents(unverified.plugin), [])
  }
})

test('the switch and the plugin switch honour enabled and autoFailover', async () => {
  for (const config of [{ enabled: false }, { autoFailover: false }]) {
    const { fail, agent, plugin } = setup({ config })
    const own = agent()
    assert.equal(await fail(own, { provider: 'ollama', failure: QUOTA }), DELEGATED, JSON.stringify(config))
    assert.deepEqual(own.selections, [])
    assert.deepEqual(failoverEvents(plugin), [])
  }
})

test('a session verified by a live grant fails over without the delivery on its surface', async () => {
  const { made, fail, agent, digest, root, plugin } = setup({ surface: 'none' })
  const own = agent()
  assert.equal(await fail(own, { provider: 'ollama', failure: QUOTA }), DELEGATED, 'before the bootstrap is verified nothing happens')
  await preStep(made, { agent: own, messages: [scheduleMessage(bootstrapText(digest))] })
  assert.equal(made.calls.fullAccess, 1)
  await fail(own, { provider: 'ollama', failure: QUOTA })
  assert.deepEqual(own.selections, [ROUTE_B])
  assert.equal(failoverEvents(plugin).length, 1)
  assert.ok(root.length > 0)
})

test('failover counts are kept per session', async () => {
  const { fail, agent, plugin } = setup()
  const first = agent({ id: 'session-fixture-one' })
  const second = agent({ id: 'session-fixture-two' })
  await fail(first, { provider: 'ollama', failure: QUOTA })
  await fail(second, { provider: 'ollama', failure: QUOTA })
  await fail(second, { provider: 'ollama-b', failure: QUOTA })
  assert.equal(first.selections.length, 1)
  assert.equal(second.selections.length, 2)
  assert.equal(plugin.stats.session('session-fixture-one').failovers, 1)
  assert.equal(plugin.stats.session('session-fixture-two').failovers, 2)
})

test('a failing model switch never breaks the request: the failure is delegated', async () => {
  const { fail, agent, made, plugin } = setup()
  const own = agent()
  own.model.select = () => { throw new Error('session is closing') }
  assert.equal(await fail(own, { provider: 'ollama', failure: QUOTA }), DELEGATED)
  assert.equal(own.followups.length, 0)
  assert.deepEqual(failoverEvents(plugin), [])
  assert.ok(made.calls.warnings.some(line => line.includes('failover failed')), made.calls.warnings.join(' | '))
})

test('route failures are recognised by code and by message', () => {
  for (const code of ['QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT', 'AUTH', 'SERVER', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID', 'NO_CREDENTIAL_STORE', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', 'NO_ADAPTER', 'TIMEOUT', 'TRANSPORT', 'HTTP_401', 'HTTP_402', 'HTTP_403', 'HTTP_429', 'HTTP_500', 'HTTP_502', 'HTTP_503', 'HTTP_599']) {
    assert.equal(isRouteFailure({ code, message: '' }), true, code)
    assert.equal(isRouteFailure({ code: code.toLowerCase(), message: '' }), true, `${code} is matched case-insensitively`)
  }
  for (const message of ['quota exhausted', 'Rate limit exceeded', 'Unauthorized', 'Forbidden', 'insufficient credit', 'balance too low']) {
    assert.equal(isRouteFailure({ message }), true, message)
  }
  for (const failure of [{ code: 'CONTEXT_WINDOW_EXCEEDED' }, { code: 'HTTP_400' }, { code: 'HTTP_404' }, { code: 'HTTP_418' }, { code: 'CANCELLED' }, { message: 'invalid request' }, { message: 'overloaded' }, {}, null, undefined]) {
    assert.equal(isRouteFailure(failure), false, JSON.stringify(failure))
  }
})

test('relay_route keeps its whitelist: A/B/C only, each with its own effort', async () => {
  const { made, agent } = setup({ models: { 'deepseek-account': [modelInfo('deepseek-flash')] } })
  const route = made.tools.get('relay_route')
  const own = agent()
  const ok = await route.execute({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' }, { agent: own })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.selection, ROUTE_C)
  assert.equal(ok.appliedTo, 'next model step')
  // Omitted effort uses the route's own default.
  const implicit = await route.execute({ provider: 'deepseek-account', model: 'deepseek-flash' }, { agent: own })
  assert.deepEqual(implicit.selection, ROUTE_C)
  assert.equal(own.selections.length, 2)
  // A lower effort is refused.
  const low = await route.execute({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' }, { agent: own })
  assert.equal(low.ok, false)
  assert.equal(low.allowedEffort, 'max')
  // So is a route with no registered adapter.
  const pending = await route.execute({ provider: 'ollama', model: 'deepseek-v4.1-flash:1017' }, { agent: own })
  assert.equal(pending.ok, false, 'unregistered routes are refused')
  // And anything outside the chain.
  const outside = await route.execute({ provider: 'minimax', model: 'some-model' }, { agent: own })
  assert.equal(outside.ok, false)
  assert.deepEqual(outside.allowed, [
    { provider: 'ollama', model: 'deepseek-v4.1-flash:1017', effort: 'high' },
    { provider: 'ollama-b', model: 'deepseek-v4.1-flash:1017', effort: 'high' },
    { provider: 'deepseek-account', model: 'deepseek-flash', effort: 'max' },
  ])
  assert.equal(own.selections.length, 2)
  assert.equal((await route.execute({ provider: 'ollama' }, { agent: own })).ok, false)
  assert.equal((await route.execute(undefined, {})).ok, false, 'without an owning agent nothing is selected')
  assert.deepEqual(defaultConfig().lead.candidates.map(candidate => `${candidate.provider}/${candidate.model}`), [
    'ollama/deepseek-v4.1-flash:1017', 'ollama-b/deepseek-v4.1-flash:1017', 'deepseek-account/deepseek-flash',
  ])
})

// --- continuation after the switch -----------------------------------------

const resumeEvents = plugin => plugin.stats.recent({ limit: 100, kind: 'failover_resume' })
/** Let the deferred `whenIdle()` continuation run. */
const settle = () => new Promise(resolve => setImmediate(resolve))

test('the switch continues by itself: the notice waits for the failed turn to close, then wakes the next turn', async () => {
  const { fail, agent, plugin } = setup()
  const idle = Promise.withResolvers()
  const own = agent({ id: 'session-fixture-resume', idle: idle.promise })
  assert.equal(await fail(own, { provider: 'ollama', failure: { code: 'RATE_LIMIT', message: '429' } }), undefined)
  assert.deepEqual(own.selections, [ROUTE_B], 'the route is switched at once')
  assert.equal(own.followups.length, 0, 'nothing is queued while the failing turn still owns the driver: it could not wake it')
  const [event] = failoverEvents(plugin)
  assert.equal(event.meta.resume, 'deferred')
  assert.deepEqual(resumeEvents(plugin), [])

  idle.resolve()
  await settle()
  assert.equal(own.followups.length, 1, 'from idle the notice is re-queued, which opens the next turn')
  const notice = own.followups[0]
  assert.equal(notice.source.kind, 'session-relay')
  assert.equal(notice.source.summary, 'Route failover')
  assert.ok(notice.content[0].text.includes('[DSH-RELAY-FAILOVER]'))
  assert.ok(notice.content[0].text.includes('ollama-b/deepseek-v4.1-flash:1017（high）'), 'the next turn is told the new route')
  assert.ok(notice.content[0].text.includes('不要重做已完成项'))
  const [resume] = resumeEvents(plugin)
  assert.equal(resume.kind, 'failover_resume')
  assert.equal(resume.key, `failover_resume#${event.key.slice('failover#'.length)}`, 'the resume is bound to the failover notice')
  assert.equal(resume.provider, 'ollama-b')
  assert.equal(resume.model, 'deepseek-v4.1-flash:1017')
  assert.equal(resume.sessionId, 'session-fixture-resume')
  assert.deepEqual(resume.meta, { trigger: 'idle', code: 'RATE_LIMIT' })
  assert.equal(plugin.stats.session('session-fixture-resume').failovers, 1, 'a resume is not a second switch')
  // The promise settles once: exactly one notice, one resume.
  await settle()
  assert.equal(own.followups.length, 1)
  assert.equal(resumeEvents(plugin).length, 1)
})

test('A → B → C keeps continuing: each switch resumes once on the route it selected; the cap ends the chain', async () => {
  const { fail, agent, plugin } = setup()
  const idle = Promise.withResolvers()
  const own = agent({ idle: idle.promise })
  await fail(own, { provider: 'ollama', failure: QUOTA })
  await fail(own, { provider: 'ollama-b', failure: QUOTA })
  assert.deepEqual(own.selections, [ROUTE_B, ROUTE_C])
  assert.equal(own.followups.length, 0)
  idle.resolve()
  await settle()
  assert.equal(own.followups.length, 2, 'both notices reach the next turn')
  assert.ok(own.followups[0].content[0].text.includes('ollama-b/deepseek-v4.1-flash:1017'))
  assert.ok(own.followups[1].content[0].text.includes('deepseek-account/deepseek-flash'))
  assert.deepEqual(resumeEvents(plugin).map(event => [event.provider, event.model, event.meta.trigger]).reverse(), [
    ['ollama-b', 'deepseek-v4.1-flash:1017', 'idle'],
    ['deepseek-account', 'deepseek-flash', 'idle'],
  ], 'the ledger lists newest first')
  // C fails with the cap (2) reached: terminal, no third resume.
  assert.equal(await fail(own, { provider: 'deepseek-account', failure: QUOTA }), DELEGATED)
  assert.equal(own.followups.length, 2)
  assert.equal(resumeEvents(plugin).length, 2)
})

test('a user stop is final: an aborted failing turn is never resumed behind the user\'s back', async () => {
  const { fail, agent, plugin } = setup()
  const idle = Promise.withResolvers()
  const own = agent({ idle: idle.promise })
  const controller = new AbortController()
  await fail(own, { provider: 'ollama', failure: QUOTA, signal: controller.signal })
  assert.deepEqual(own.selections, [ROUTE_B], 'the switch itself is recorded')
  controller.abort({ kind: 'user' })
  idle.resolve()
  await settle()
  assert.equal(own.followups.length, 0, 'no notice, no wake')
  assert.deepEqual(resumeEvents(plugin), [])
  assert.equal(failoverEvents(plugin)[0].meta.resume, 'deferred')
})

test('a signal already aborted at the switch is not resumed either', async () => {
  const { fail, agent, plugin } = setup()
  const idle = Promise.resolve()
  const own = agent({ idle })
  const controller = new AbortController()
  controller.abort({ kind: 'user' })
  await fail(own, { provider: 'ollama', failure: QUOTA, signal: controller.signal })
  await settle()
  assert.equal(own.followups.length, 0)
  assert.deepEqual(resumeEvents(plugin), [])
})

test('without whenIdle (an older host) the notice is queued at once, as before', async () => {
  const { fail, agent, plugin } = setup()
  const own = agent()
  await fail(own, { provider: 'ollama', failure: QUOTA })
  assert.equal(own.followups.length, 1)
  assert.equal(failoverEvents(plugin)[0].meta.resume, 'immediate')
  assert.deepEqual(resumeEvents(plugin), [], 'no wake to record')
  // `whenIdle()` throwing synchronously takes the same fallback.
  const closing = agent({ idle: Promise.resolve() })
  closing.whenIdle = () => {
    throw new Error('agent is closing')
  }
  await fail(closing, { provider: 'ollama', failure: QUOTA })
  assert.equal(closing.followups.length, 1)
  assert.equal(failoverEvents(plugin).at(-1).meta.resume, 'immediate')
  assert.deepEqual(resumeEvents(plugin), [])
})

test('a rejected whenIdle parks the notice for the next turn and records no resume', async () => {
  const { fail, agent, made, plugin } = setup()
  const own = agent({ idle: Promise.reject(new Error('driver settled unknown')) })
  await fail(own, { provider: 'ollama', failure: QUOTA })
  await settle()
  assert.equal(own.followups.length, 1, 'the notice is still queued, the way 0.7.0 left it')
  assert.deepEqual(resumeEvents(plugin), [])
  assert.ok(made.calls.warnings.some(line => line.includes('waits for the next turn')), made.calls.warnings.join(' | '))
})

test('a resume whose follow-up fails is logged, never recorded as a resume', async () => {
  const { fail, agent, made, plugin } = setup()
  const own = agent({ idle: Promise.resolve() })
  own.followup = () => {
    throw new Error('session is closing')
  }
  await fail(own, { provider: 'ollama', failure: QUOTA })
  await settle()
  assert.deepEqual(resumeEvents(plugin), [])
  assert.equal(failoverEvents(plugin).length, 1, 'the switch itself stays in the ledger')
  assert.ok(made.calls.warnings.some(line => line.includes('failover resume failed')), made.calls.warnings.join(' | '))
})

test('a mount released while the failed turn closes parks the notice for the next sweep and records no resume', async () => {
  const { fail, agent, plugin, made } = setup()
  const idle = Promise.withResolvers()
  const own = agent({ idle: idle.promise })
  await fail(own, { provider: 'ollama', failure: QUOTA })
  assert.equal(own.followups.length, 0, 'nothing is queued before the turn closes')
  await made.runEffects()
  idle.resolve()
  await settle()
  assert.deepEqual(own.followups.map(notice => notice.id), [failoverEvents(plugin)[0].key.slice('failover#'.length)], 'the same notice is parked the way 0.7.0 left it: the next mount sweep finds it')
  assert.deepEqual(resumeEvents(plugin), [], 'a disposed mount records no resume')
})

test('a whenIdle() that answers no promise is no proof of quiescence: the notice is queued at once', async () => {
  const { fail, agent, made, plugin } = setup()
  const own = agent({ idle: Promise.resolve() })
  own.whenIdle = () => undefined
  await fail(own, { provider: 'ollama', failure: QUOTA })
  await settle()
  assert.equal(own.followups.length, 1, 'queued immediately, never deferred on `undefined`')
  assert.equal(failoverEvents(plugin)[0].meta.resume, 'immediate')
  assert.deepEqual(resumeEvents(plugin), [], 'no wake to record')
  assert.ok(made.calls.warnings.some(line => line.includes('answered no promise')), made.calls.warnings.join(' | '))
  own.whenIdle = () => null
  await fail(own, { provider: 'ollama-b', failure: QUOTA })
  assert.equal(own.followups.length, 2)
  assert.equal(failoverEvents(plugin)[0].meta.resume, 'immediate')

  // A bare thenable is still a promise for this purpose: the notice waits for it.
  const bare = agent({ id: 'session-fixture-thenable' })
  const gate = Promise.withResolvers()
  bare.whenIdle = () => ({ then: resolve => { gate.promise.then(resolve) } })
  await fail(bare, { provider: 'ollama', failure: QUOTA })
  assert.equal(bare.followups.length, 0, 'nothing queued before the thenable settles')
  assert.equal(failoverEvents(plugin)[0].meta.resume, 'deferred')
  gate.resolve()
  await settle()
  assert.deepEqual(bare.followups.map(notice => notice.source.kind), ['session-relay'])
  assert.equal(resumeEvents(plugin).at(-1).meta.trigger, 'idle')
})

test('a rejected whenIdle under a disposed mount still parks the notice', async () => {
  const { fail, agent, plugin, made } = setup()
  const own = agent({ idle: Promise.reject(new Error('driver settled unknown')) })
  await fail(own, { provider: 'ollama', failure: QUOTA })
  await made.runEffects()
  await settle()
  assert.equal(own.followups.length, 1, 'parked, never dropped')
  assert.deepEqual(resumeEvents(plugin), [])
})

test('relay-meta keeps Unicode provider ids: 智谱-glm-a is no longer -glm-a', () => {
  const notice = buildFailoverMessage({ from: '智谱-glm-a', to: { provider: '智谱-glm-b', model: 'glm-5.4', effort: 'high' }, code: 'RATE_LIMIT' })
  assert.ok(notice.content[0].text.includes('路由 智谱-glm-a 失败（RATE_LIMIT）'))
  assert.deepEqual(parseMeta(notice.content[0].text), { kind: 'failover', from: '智谱-glm-a', to: '智谱-glm-b/glm-5.4', code: 'RATE_LIMIT' })
  // Whitespace and brackets are still dropped; the token is still bounded.
  assert.equal(parseMeta(buildFailoverMessage({ from: 'a b[c]', to: { provider: 'p', model: 'm', effort: 'high' }, code: 'X Y' }).content[0].text).from, 'abc')
})

// --- the resume sweep --------------------------------------------------------

test('a reopened session whose inbox still parks a failover notice is woken; nothing else pending is touched', async () => {
  const { made, agent, plugin } = setup()
  const notice = buildFailoverMessage({ from: 'ollama', to: ROUTE_B, code: QUOTA.code })
  const typed = message('继续', 'user', 'user-message-1')
  const inbox = fakeInbox({ nextTurn: [typed, notice] })
  // The switch recorded B as the pending selection before the notice was parked.
  const own = agent({ inbox, selected: [ROUTE_B] })
  const created = made.listeners.get('agent/created')
  assert.ok(created, 'the plugin registered agent/created')
  await created({ agent: own, source: 'resume' })
  assert.deepEqual(inbox.removals, [notice.id], "only the plugin's own notice is removed")
  assert.deepEqual(inbox.nextTurn, [typed], 'the user message stays where it was')
  assert.deepEqual(own.followups, [notice], 'the same notice is re-queued: that is the wake')
  assert.deepEqual(own.selections, [ROUTE_B], 'the sweep switches nothing: the route was already selected')
  const [resume] = resumeEvents(plugin)
  assert.equal(resume.key, `failover_resume#${notice.id}`)
  assert.equal(resume.provider, 'ollama-b')
  assert.equal(resume.model, 'deepseek-v4.1-flash:1017')
  assert.deepEqual(resume.meta, { trigger: 'created', code: 'QUOTA' })
  assert.equal(plugin.stats.session(own.session.id).failovers, 0, 'a resume is not a switch')

  // No notice: no wake.
  const plain = agent({ inbox: fakeInbox({ nextTurn: [typed] }) })
  await created({ agent: plain, source: 'resume' })
  assert.deepEqual(plain.followups, [])
  // No inbox at all (an older host): no wake.
  const bare = agent()
  await created({ agent: bare, source: 'resume' })
  assert.deepEqual(bare.followups, [])
  // A notice without an id cannot be re-queued under its identity: left alone.
  const anonymous = { ...notice, id: undefined }
  const anonymousInbox = fakeInbox({ nextTurn: [anonymous] })
  const unnamed = agent({ inbox: anonymousInbox })
  await created({ agent: unnamed, source: 'resume' })
  assert.deepEqual(unnamed.followups, [])
  assert.deepEqual(anonymousInbox.nextTurn, [anonymous])
  // A notice of another producer carrying the marker is not the plugin's.
  const foreign = { ...notice, id: 'foreign-1', source: { kind: 'user' } }
  const foreignInbox = fakeInbox({ nextTurn: [foreign] })
  const stranger = agent({ inbox: foreignInbox })
  await created({ agent: stranger, source: 'resume' })
  assert.deepEqual(stranger.followups, [])
  assert.deepEqual(foreignInbox.nextTurn, [foreign])
  assert.equal(resumeEvents(plugin).length, 1)
})

test('the sweep honours enabled, autoFailover, the workspace and subagent exclusion', async () => {
  for (const config of [{ enabled: false }, { autoFailover: false }]) {
    const off = setup({ config })
    const notice = buildFailoverMessage({ from: 'ollama', to: ROUTE_B, code: QUOTA.code })
    const inbox = fakeInbox({ nextTurn: [notice] })
    const own = off.agent({ inbox })
    await off.made.listeners.get('agent/created')({ agent: own, source: 'resume' })
    assert.deepEqual(own.followups, [], JSON.stringify(config))
    assert.deepEqual(inbox.nextTurn, [notice], 'the notice is not even removed')
    assert.deepEqual(resumeEvents(off.plugin), [])
  }
  const elsewhere = setup()
  const outsider = elsewhere.agent({ cwd: tempHome('elsewhere'), inbox: fakeInbox({ nextTurn: [buildFailoverMessage({ from: 'ollama', to: ROUTE_B, code: QUOTA.code })] }) })
  await elsewhere.made.listeners.get('agent/created')({ agent: outsider, source: 'resume' })
  assert.deepEqual(outsider.followups, [])
  const excluded = setup()
  const child = excluded.agent({ header: { parentSession: 'session-fixture-parent' }, inbox: fakeInbox({ nextTurn: [buildFailoverMessage({ from: 'ollama', to: ROUTE_B, code: QUOTA.code })] }) })
  await excluded.made.listeners.get('agent/created')({ agent: child, source: 'resume' })
  assert.deepEqual(child.followups, [])
})

test('a sweep whose re-queue fails is logged, puts the notice back and leaves no resume row', async () => {
  const { made, agent, plugin } = setup()
  const notice = buildFailoverMessage({ from: 'ollama', to: ROUTE_B, code: QUOTA.code })
  const inbox = fakeInbox({ nextTurn: [notice] })
  const own = agent({ inbox })
  own.followup = () => {
    throw new Error('session is closing')
  }
  await made.listeners.get('agent/created')({ agent: own, source: 'resume' })
  assert.deepEqual(resumeEvents(plugin), [])
  assert.deepEqual(inbox.nextTurn, [notice], 'the notice is restored: the session keeps its continuation')
  assert.ok(made.calls.warnings.some(line => line.includes('pending failover resume failed')), made.calls.warnings.join(' | '))
  // A listener that throws must never fail agent creation: a missing payload is ignored.
  await made.listeners.get('agent/created')(undefined)
  await made.listeners.get('agent/created')({})
})

test('a mount sweeps the agents that were already live before it', () => {
  const home = tempHome('failover')
  const root = join(home, 'project')
  mkdirSync(root, { recursive: true })
  prepareProject(root)
  const notice = buildFailoverMessage({ from: 'ollama', to: ROUTE_B, code: 'RATE_LIMIT' })
  const parked = makeAgent({ cwd: root, id: 'session-fixture-parked', inbox: fakeInbox({ nextTurn: [notice] }), selected: [ROUTE_B] })
  const busy = makeAgent({ cwd: root, id: 'session-fixture-busy', inbox: fakeInbox() })
  const made = makeCtx({ models: ALL_REGISTERED, agents: { list: () => [parked, busy] } })
  const plugin = mountPlugin(made.ctx, demoConfig(root), { home, now: () => T0 })
  assert.deepEqual(parked.followups, [notice], 'the parked notice is re-queued at mount')
  assert.deepEqual(busy.followups, [])
  const [resume] = resumeEvents(plugin)
  assert.equal(resume.sessionId, 'session-fixture-parked')
  assert.deepEqual([resume.provider, resume.model], ['ollama-b', 'deepseek-v4.1-flash:1017'], 'the resume row names the route the next turn runs on')
  assert.deepEqual(resume.meta, { trigger: 'mount', code: 'RATE_LIMIT' })
  assert.equal(resume.key, `failover_resume#${notice.id}`)
  // No registry, or one that cannot list: nothing to sweep, nothing to warn about it.
  const sweepWarnings = made2 => made2.calls.warnings.filter(line => line.includes('sweep') || line.includes('resume'))
  const bare = makeCtx({ models: ALL_REGISTERED })
  mountPlugin(bare.ctx, demoConfig(root), { home })
  assert.deepEqual(sweepWarnings(bare), [])
  const odd = makeCtx({ models: ALL_REGISTERED, agents: {} })
  mountPlugin(odd.ctx, demoConfig(root), { home })
  assert.deepEqual(sweepWarnings(odd), [])
})

/** The notice 0.7.0 wrote: its ASCII `metaToken` stripped `智谱` from both provider ids. */
function legacyNotice(id = 'notice-legacy-1') {
  const text = '[DSH-RELAY-FAILOVER] 路由 智谱-glm-a 失败（RATE_LIMIT）。下一步已切到 智谱-glm-b/glm-5.4（high）。继续 handoff 第一件未完成项；'
    + '不要重做已完成项；在回复中登记实际路由与切换原因。'
    + '\n[relay-meta kind=failover from=-glm-a to=-glm-b/glm-5.4 code=RATE_LIMIT]'
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'session-relay', form: 'notice', summary: 'Route failover' } }
}

test('the sweep records the route the session will run on, not the mangled provider of a 0.7.0 notice', async () => {
  const { made, agent, plugin } = setup()
  const notice = legacyNotice()
  const pending = { provider: '智谱-glm-b', model: 'glm-5.4', reasoningEffort: 'high' }
  const own = agent({ inbox: fakeInbox({ nextTurn: [notice] }), selected: [pending] })
  await made.listeners.get('agent/created')({ agent: own, source: 'resume' })
  assert.deepEqual(own.followups, [notice], 'the 0.7.0 notice is recognised and re-queued all the same')
  const [resume] = resumeEvents(plugin)
  assert.equal(resume.key, `failover_resume#${notice.id}`)
  assert.deepEqual([resume.provider, resume.model], ['智谱-glm-b', 'glm-5.4'], '`current()` (the switch\'s pending selection) wins over the notice meta')
  assert.deepEqual(resume.meta, { trigger: 'created', code: 'RATE_LIMIT' }, 'the failure code still comes from the notice')

  // No readable selection (an older host, or a `current()` that answers null): the notice meta is the fallback.
  const fresh = buildFailoverMessage({ from: 'ollama', to: ROUTE_B, code: QUOTA.code })
  const blind = agent({ inbox: fakeInbox({ nextTurn: [fresh] }) })
  blind.model.current = () => null
  await made.listeners.get('agent/created')({ agent: blind, source: 'resume' })
  const fallback = resumeEvents(plugin)[0]
  assert.equal(fallback.key, `failover_resume#${fresh.id}`)
  assert.deepEqual([fallback.provider, fallback.model], ['ollama-b', 'deepseek-v4.1-flash:1017'])
})

test('failover_resume is a known ledger kind: bound to the notice id, never counted as a switch', () => {
  assert.equal(EVENT_KINDS.includes('failover_resume'), true)
})
