/**
 * `agent/request-error`: the bounded A → B → C route failover of a verified
 * bootstrap session, everything that must not trigger it, and the unchanged
 * whitelist of `relay_route`.
 */

import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { defaultConfig } from '../src/config.js'
import { isRouteFailure } from '../src/protocol.js'
import {
  bootstrapText, demoConfig, makeAgent, makeCtx, message, modelInfo, mountPlugin, preStep, prepareProject,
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

test('B → C: the second route fails over to the third, C itself stays terminal', async () => {
  const { fail, agent, plugin } = setup()
  const own = agent()
  await fail(own, { provider: 'ollama-b', failure: { code: 'AUTH', message: 'bad key' } })
  assert.deepEqual(own.selections, [ROUTE_C])
  assert.ok(own.followups[0].content[0].text.includes('deepseek-account/deepseek-flash（max）'))
  // C is the last route of the chain: its failure is delegated.
  assert.equal(await fail(own, { provider: 'deepseek-account', failure: { code: 'SERVER', message: '5xx' } }), DELEGATED)
  assert.equal(own.selections.length, 1)
  assert.equal(own.followups.length, 1)
  assert.equal(failoverEvents(plugin).length, 1)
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

test('the last model of a provider is terminal for its own failure', async () => {
  const { fail, agent, plugin } = multiModelSetup([ROUTE_P1, ROUTE_P2], { p: [modelInfo('m1'), modelInfo('m2')] })
  const own = agent()
  own.model.current = () => ({ provider: 'p', model: 'm2', reasoningEffort: 'high' })
  assert.equal(await fail(own, { provider: 'p', failure: QUOTA }), DELEGATED, 'nothing follows p/m2 in the chain')
  assert.deepEqual(own.selections, [])
  assert.deepEqual(failoverEvents(plugin), [])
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
