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
import { BOOTSTRAP_LOG_SCAN_EVENTS, BOOTSTRAP_MARKER_ALT, DEFAULT_BOOTSTRAP_MARKER, bootstrapMessageOf, buildFailoverMessage, buildQuotaResumeMessage, isBootstrapPrompt, isQuotaFailure, isRouteFailure, logUserMessages, parseMeta, parseResetAt, scheduledPrompt, textOf } from '../src/protocol.js'
import { extractEvents } from '../src/backfill.js'
import { EVENT_KINDS } from '../src/stats.js'
import {
  bootstrapText, bootstrapTextBracketless, demoConfig, fakeInbox, fakeTimers, makeAgent, makeCtx, message, modelInfo, mountPlugin, preStep, prepareProject,
  requestError, scheduleMessage, tempHome, turnStopping,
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
function setup({ models = ALL_REGISTERED, config, ctxOptions = {}, surface = 'verified', mountOptions = {}, home = tempHome('failover'), now = () => T0 } = {}) {
  const root = join(home, 'project')
  mkdirSync(root, { recursive: true })
  const digest = prepareProject(root)
  const made = makeCtx({ models, ...ctxOptions })
  const plugin = mountPlugin(made.ctx, demoConfig(root, config), { home, now, ...mountOptions })
  const events = surface === 'verified'
    ? [{ type: 'user/message', seq: 1, time: T0, data: scheduleMessage(bootstrapText(digest)) }]
    : surface === 'bracketless'
      ? [{ type: 'user/message', seq: 1, time: T0, data: scheduleMessage(bootstrapTextBracketless(digest)) }]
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

test('a closed quota window is not retried: B → A wraps once, then A\'s failure neither ping-pongs back nor waits without a stated reset', async () => {
  const timers = fakeTimers()
  const { fail, agent, plugin } = setup({ models: GLM_MODELS, config: GLM_CHAIN, mountOptions: timers })
  const own = agent()
  let select = { provider: '智谱-glm-b', model: 'glm-5.4', reasoningEffort: 'high' }
  own.model.current = () => select
  await fail(own, { provider: '智谱-glm-b', failure: QUOTA }) // B → A (the wrap); B is now known closed for the cooldown
  select = { provider: '智谱-glm-a', model: 'glm-5.4', reasoningEffort: 'high' }
  assert.equal(await fail(own, { provider: '智谱-glm-a', failure: QUOTA }), DELEGATED, 'B is closed: no switch back; no stated reset: nothing to wait for')
  assert.deepEqual(own.selections.map(route => route.provider), ['智谱-glm-a'])
  assert.equal(failoverEvents(plugin).length, 1)
  assert.deepEqual(scheduledEvents(plugin), [])
  assert.equal(timers.size(), 0)
  // Failures that are not quota failures keep the plain per-session cap:
  // A → B is forward, B → A is the wrap, and the third failure is delegated.
  const plain = setup({ models: GLM_MODELS, config: GLM_CHAIN, mountOptions: fakeTimers() })
  const other = plain.agent()
  let sel = { provider: '智谱-glm-a', model: 'glm-5.4', reasoningEffort: 'high' }
  other.model.current = () => sel
  const SERVER = { code: 'SERVER', message: '5xx' }
  await plain.fail(other, { provider: '智谱-glm-a', failure: SERVER })
  sel = { provider: '智谱-glm-b', model: 'glm-5.4', reasoningEffort: 'high' }
  await plain.fail(other, { provider: '智谱-glm-b', failure: SERVER })
  assert.deepEqual(failoverEvents(plain.plugin).map(event => event.meta.wrap), [true, false], 'newest first')
  sel = { provider: '智谱-glm-a', model: 'glm-5.4', reasoningEffort: 'high' }
  assert.equal(await plain.fail(other, { provider: '智谱-glm-a', failure: SERVER }), DELEGATED, 'the cap ends it')
  assert.deepEqual(scheduledEvents(plain.plugin), [], 'a server failure has no window to wait for')
})

// --- quota windows: wait for the earliest reopen ----------------------------

const GLM_A = { provider: '智谱-glm-a', model: 'glm-5.4', effort: 'high' }
const GLM_B = { provider: '智谱-glm-b', model: 'glm-5.4', effort: 'high' }
const GLM_MODELS = { '智谱-glm-a': [modelInfo('glm-5.4')], '智谱-glm-b': [modelInfo('glm-5.4')] }
const GLM_CHAIN = { lead: { strategy: 'availability', candidates: [GLM_A, GLM_B] } }
const scheduledEvents = plugin => plugin.stats.recent({ limit: 100, kind: 'failover_scheduled' })
const resumedEvents = plugin => plugin.stats.recent({ limit: 100, kind: 'failover_resume' })
const pad = value => String(value).padStart(2, '0')
/** A wall clock `ms` after T0 in the host's local zone, the way the 智谱 API words a reset. */
const wall = ms => {
  const d = new Date(T0 + ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
const glmLimit = ms => ({ code: 'RATE_LIMIT', status: 429, message: `429: {"code":"1308","message":"已达到 5 小时的使用上限。您的限额将在 ${wall(ms)} 重置。"}` })
const GLM_SELECT = provider => ({ provider, model: 'glm-5.4', reasoningEffort: 'high' })
const MIN = 60_000

test('P1-4: a quota-resume notice is backfilled as a failover_resume, not an extra failover', () => {
  const notice = buildQuotaResumeMessage({ from: '智谱-glm-a', to: GLM_B, code: 'RATE_LIMIT', resetAt: T0 + MIN, waitedMs: MIN, id: 'notice-quota' })
  const log = { type: 'user/message', seq: 5, time: T0 + MIN, data: JSON.parse(JSON.stringify(notice)) }
  const [event] = extractEvents({ sessionId: 'session-p1-4', cwd: '/workspace-root/demo-project', workspaceId: 'demo', events: [log] })
  assert.equal(event.kind, 'failover_resume')
  assert.equal(event.origin, 'backfill')
  assert.equal(event.key, 'failover_resume#notice-quota', 'the same key the live resume row uses, so the two dedupe')
  assert.equal(event.provider, '智谱-glm-b')
  assert.equal(event.model, 'glm-5.4')
  assert.deepEqual(event.meta, { trigger: 'timer', code: 'RATE_LIMIT' })
  assert.equal(event.from, undefined)
  // A plain failover notice is still backfilled as a failover.
  const plain = buildFailoverMessage({ from: '智谱-glm-a', to: GLM_B, code: 'RATE_LIMIT', id: 'notice-plain' })
  const [other] = extractEvents({ sessionId: 'session-p1-4', cwd: '/workspace-root/demo-project', workspaceId: 'demo', events: [{ type: 'user/message', seq: 6, time: T0 + MIN, data: plain }] })
  assert.equal(other.kind, 'failover')
  assert.equal(other.key, 'failover#notice-plain')
})

test('every window closed with a stated reset: the session waits for the earliest reopen, then switches back and continues by itself', async () => {
  const timers = fakeTimers()
  // A clock the test moves, so the "waited N minutes" in the notice is real.
  let clock = T0
  const now = () => clock
  const live = []
  const { fail, agent, plugin } = setup({ models: GLM_MODELS, config: GLM_CHAIN, mountOptions: timers, ctxOptions: { agents: { list: () => live } }, now })
  const own = agent({ id: 'session-quota', idle: Promise.resolve() })
  live.push(own)
  let select = GLM_SELECT('智谱-glm-b')
  own.model.current = () => select
  // 1. B closes 90 min from now: nothing else is known, so the walk wraps to A.
  await fail(own, { provider: '智谱-glm-b', failure: glmLimit(90 * MIN) })
  await settle()
  assert.deepEqual(own.selections.map(route => route.provider), ['智谱-glm-a'])
  assert.equal(own.followups.length, 1, 'the plain failover notice was handed over once the failed turn closed')
  select = GLM_SELECT('智谱-glm-a')
  // 2. A closes 150 min from now: B is still closed, nothing is switchable → wait for B (the earlier reopen).
  assert.equal(await fail(own, { provider: '智谱-glm-a', failure: glmLimit(150 * MIN) }), DELEGATED, 'the failed turn still closes as before; the wake is a later turn')
  assert.equal(own.selections.length, 1)
  assert.equal(timers.size(), 1, 'one timer is armed')
  const [scheduled] = scheduledEvents(plugin)
  assert.equal(scheduled.kind, 'failover_scheduled')
  assert.equal(scheduled.origin, 'live')
  assert.equal(scheduled.sessionId, 'session-quota')
  assert.equal(scheduled.provider, '智谱-glm-b', 'the earliest reopen wins')
  assert.equal(scheduled.model, 'glm-5.4')
  assert.equal(scheduled.code, 'RATE_LIMIT')
  assert.equal(scheduled.meta.at, T0 + 90 * MIN + 30_000, 'the reset plus the buffer')
  assert.equal(scheduled.meta.resetAt, T0 + 90 * MIN)
  assert.equal(scheduled.meta.waitMs, 90 * MIN + 30_000)
  assert.equal(scheduled.meta.rearmed, false)
  assert.equal(scheduled.meta.seq, 1)
  assert.equal(scheduled.meta.fromProvider, '智谱-glm-a')
  assert.equal(scheduled.meta.fromModel, 'glm-5.4')
  assert.equal(scheduled.meta.exhausted, '智谱-glm-a/glm-5.4,智谱-glm-b/glm-5.4')
  assert.equal(scheduled.key, `failover_scheduled#session-quota#${T0 + 90 * MIN + 30_000}#1`)
  assert.deepEqual(resumedEvents(plugin).map(event => [event.provider, event.meta.trigger]), [['智谱-glm-a', 'idle']], 'only the first switch\'s own resume so far')
  // 3. Short of the reopen nothing happens.
  clock = T0 + 90 * MIN
  await timers.advance(90 * MIN)
  assert.equal(own.selections.length, 1)
  // 4. The window reopens: the session switches to B and the notice is handed over for the next turn.
  clock = T0 + 90 * MIN + 30_000
  await timers.advance(30_000)
  assert.deepEqual(own.selections[1], GLM_SELECT('智谱-glm-b'))
  await settle()
  assert.equal(own.followups.length, 2, 'a second notice, for the resumed route')
  const text = own.followups[1].content[0].text
  assert.ok(text.includes('[DSH-RELAY-FAILOVER]'))
  assert.ok(text.includes('等待结束：智谱-glm-a 限额打满后等待了额度恢复（RATE_LIMIT，已等待约 91 分钟），智谱-glm-b/glm-5.4 声明的限额窗口已恢复'), text)
  assert.ok(!text.includes('智谱-glm-a 的限额'), 'the origin is never described as the route that recovered')
  assert.ok(text.includes('智谱-glm-b/glm-5.4（high）'))
  assert.ok(text.includes('不要重做已完成项'))
  assert.deepEqual(parseMeta(text), { kind: 'failover', from: '智谱-glm-a', to: '智谱-glm-b/glm-5.4', code: 'RATE_LIMIT', resumeTrigger: 'timer', resetAt: new Date(T0 + 90 * MIN).toISOString() }, 'provider-only from; resumeTrigger lets the backfill count a resume, not a switch')
  const [resume] = resumedEvents(plugin)
  assert.equal(resume.kind, 'failover_resume')
  assert.equal(resume.provider, '智谱-glm-b')
  assert.equal(resume.sessionId, 'session-quota')
  assert.deepEqual(resume.meta, { trigger: 'timer', code: 'RATE_LIMIT' })
  assert.deepEqual(resumedEvents(plugin).map(event => event.meta.trigger), ['timer', 'idle'], 'newest first')
  assert.equal(plugin.stats.session('session-quota').failovers, 1, 'a scheduled resume is not a switch')
  assert.equal(timers.size(), 0, 'the timer is spent')
})

test('a later failure that reopens earlier moves the wait; one that reopens later leaves it', async () => {
  const timers = fakeTimers()
  const live = []
  const routes = ['p-a', 'p-b', 'p-c'].map(provider => ({ provider, model: 'm', effort: 'high' }))
  const models = Object.fromEntries(['p-a', 'p-b', 'p-c'].map(provider => [provider, [modelInfo('m')]]))
  const { fail, agent, plugin } = setup({ models, config: { lead: { strategy: 'availability', candidates: routes } }, mountOptions: timers, ctxOptions: { agents: { list: () => live } } })
  const own = agent({ idle: Promise.resolve() })
  live.push(own)
  let select = { provider: 'p-c', model: 'm', reasoningEffort: 'high' }
  own.model.current = () => select
  await fail(own, { provider: 'p-c', failure: { code: 'QUOTA', retryAfter: 120 * 60 } }) // C closes +120m → A (wrap)
  await settle()
  select = { provider: 'p-a', model: 'm', reasoningEffort: 'high' }
  await fail(own, { provider: 'p-a', failure: { code: 'QUOTA', retryAfter: 200 * 60 } }) // A closes +200m → B
  await settle()
  select = { provider: 'p-b', model: 'm', reasoningEffort: 'high' }
  assert.equal(await fail(own, { provider: 'p-b', failure: { code: 'QUOTA', retryAfter: 60 * 60 } }), DELEGATED) // B closes +60m → wait for +60m
  assert.equal(scheduledEvents(plugin)[0].provider, 'p-b')
  assert.equal(scheduledEvents(plugin)[0].meta.at, T0 + 60 * MIN + 30_000)
  // The user retries on B: B now says +40m, earlier than the armed +60m → the wait moves earlier.
  assert.equal(await fail(own, { provider: 'p-b', failure: { code: 'QUOTA', retryAfter: 40 * 60 } }), DELEGATED)
  assert.equal(timers.size(), 1, 'still one timer')
  const moved = scheduledEvents(plugin)[0]
  assert.equal(moved.provider, 'p-b')
  assert.equal(moved.meta.at, T0 + 40 * MIN + 30_000)
  assert.equal(moved.meta.rearmed, true)
  assert.equal(moved.meta.seq, 2)
  assert.equal(scheduledEvents(plugin).length, 2)
  // A retry that now says +300m is later than the armed +40m: nothing moves, nothing is recorded.
  assert.equal(await fail(own, { provider: 'p-b', failure: { code: 'QUOTA', retryAfter: 300 * 60 } }), DELEGATED)
  assert.equal(scheduledEvents(plugin).length, 2)
  assert.equal(timers.size(), 1)
  await timers.advance(40 * MIN + 30_000)
  await settle()
  assert.deepEqual(own.selections.at(-1), { provider: 'p-b', model: 'm', reasoningEffort: 'high' }, 'the wait fires on B')
  assert.deepEqual(resumedEvents(plugin)[0].meta, { trigger: 'timer', code: 'QUOTA' })
})

test('the wait has bounds: no stated reset, a reset beyond the horizon, or the switch off → nothing is armed', async () => {
  // Unknown reset → cooldown only (above); beyond the 8h horizon → not waited for.
  const far = setup({ models: GLM_MODELS, config: GLM_CHAIN, mountOptions: fakeTimers() })
  const own = far.agent()
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  await far.fail(own, { provider: '智谱-glm-b', failure: glmLimit(9 * 60 * MIN) }) // B → A (B is "closed" but too far to wait for)
  own.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await far.fail(own, { provider: '智谱-glm-a', failure: glmLimit(9 * 60 * MIN) }), DELEGATED)
  assert.deepEqual(scheduledEvents(far.plugin), [])
  assert.ok(!far.made.calls.warnings.some(line => /quota|failover/i.test(line)), far.made.calls.warnings.join(' | '))
  // A structured retryAfter beyond the horizon parses as unknown as well.
  const struct = setup({ models: GLM_MODELS, config: GLM_CHAIN, mountOptions: fakeTimers() })
  const two = struct.agent()
  two.model.current = () => GLM_SELECT('智谱-glm-b')
  await struct.fail(two, { provider: '智谱-glm-b', failure: { code: 'RATE_LIMIT', retryAfter: 30 * 3600 } })
  two.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await struct.fail(two, { provider: '智谱-glm-a', failure: { code: 'RATE_LIMIT', retryAfter: 30 * 3600 } }), DELEGATED)
  assert.deepEqual(scheduledEvents(struct.plugin), [])
  // The switch off: nothing is recorded, nothing armed.
  for (const config of [{ autoFailover: false }, { enabled: false }]) {
    const off = setup({ models: GLM_MODELS, config: { ...GLM_CHAIN, ...config }, mountOptions: fakeTimers() })
    const three = off.agent()
    three.model.current = () => GLM_SELECT('智谱-glm-b')
    assert.equal(await off.fail(three, { provider: '智谱-glm-b', failure: glmLimit(30 * MIN) }), DELEGATED, JSON.stringify(config))
    assert.deepEqual(scheduledEvents(off.plugin), [])
    assert.equal(off.plugin.stats.recent({ limit: 10 }).filter(event => event.kind !== 'compaction_guard').length, 0, 'not even a switch is recorded')
  }
})

test('at most maxFailovers scheduled resumes are handed over per session; then a closed window is left to the user', async () => {
  const timers = fakeTimers()
  const live = []
  const { fail, agent, plugin } = setup({ models: GLM_MODELS, config: { ...GLM_CHAIN, maxFailovers: 1 }, mountOptions: timers, ctxOptions: { agents: { list: () => live } } })
  const own = agent({ id: 'session-cap', idle: Promise.resolve() })
  live.push(own)
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  await fail(own, { provider: '智谱-glm-b', failure: glmLimit(10 * MIN) }) // B → A (the one allowed switch)
  await settle()
  own.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await fail(own, { provider: '智谱-glm-a', failure: glmLimit(20 * MIN) }), DELEGATED) // wait for B at +10m
  assert.equal(scheduledEvents(plugin).length, 1)
  await timers.advance(10 * MIN + 30_000)
  await settle()
  assert.deepEqual(own.selections.map(route => route.provider), ['智谱-glm-a', '智谱-glm-b'], 'one scheduled resume was handed over')
  // B closes again (the window was shorter than promised): the resume budget is spent, nothing more is armed.
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  assert.equal(await fail(own, { provider: '智谱-glm-b', failure: glmLimit(5 * MIN) }), DELEGATED)
  assert.equal(scheduledEvents(plugin).length, 1, 'no second wait')
  assert.equal(timers.size(), 0)
  assert.deepEqual(resumedEvents(plugin).map(event => [event.provider, event.meta.trigger]), [['智谱-glm-b', 'timer'], ['智谱-glm-a', 'idle']], 'newest first: one timer resume, one plain resume')
})

test('the user who moved the session elsewhere is left alone; a disposed mount never resumes', async () => {
  const timers = fakeTimers()
  const live = []
  const { fail, agent, plugin, made } = setup({ models: GLM_MODELS, config: GLM_CHAIN, mountOptions: timers, ctxOptions: { agents: { list: () => live } } })
  const moved = agent({ id: 'session-moved', idle: Promise.resolve() })
  live.push(moved)
  moved.model.current = () => GLM_SELECT('智谱-glm-b')
  await fail(moved, { provider: '智谱-glm-b', failure: glmLimit(10 * MIN) })
  await settle()
  const handed = moved.followups.length
  moved.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await fail(moved, { provider: '智谱-glm-a', failure: glmLimit(10 * MIN) }), DELEGATED)
  assert.equal(timers.size(), 1)
  // The user switched the session to a route outside the chain meanwhile.
  moved.model.current = () => ({ provider: 'kimi-a', model: 'k3.1-pro', reasoningEffort: 'high' })
  const before = moved.selections.length
  await timers.advance(10 * MIN + 30_000)
  await settle()
  assert.equal(moved.selections.length, before, 'no switch behind the user\'s back')
  assert.equal(moved.followups.length, handed, 'no notice behind the user\'s back')
  assert.deepEqual(resumedEvents(plugin).map(event => [event.sessionId, event.meta.trigger]), [['session-moved', 'idle']], 'only the first switch\'s own resume')
  assert.ok(made.calls.warnings.some(line => line.includes('moved to another route')), made.calls.warnings.join(' | '))
  // Disposed before the wait fires: the timer is cleared with the mount.
  const gone = agent({ id: 'session-gone' })
  gone.model.current = () => GLM_SELECT('智谱-glm-b')
  await fail(gone, { provider: '智谱-glm-b', failure: glmLimit(10 * MIN) })
  gone.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await fail(gone, { provider: '智谱-glm-a', failure: glmLimit(10 * MIN) }), DELEGATED)
  assert.equal(timers.size(), 1)
  await made.runEffects()
  assert.equal(timers.size(), 0, 'dispose clears the wait')
  await timers.advance(60 * MIN)
  await settle()
  assert.deepEqual(resumedEvents(plugin).map(event => [event.sessionId, event.meta.trigger]), [['session-moved', 'idle']], 'only the plain resume delivered before the dispose; no timer resume')
})

test('a remount re-arms the waits the ledger still holds for live sessions, unless they already ended', async () => {
  const timers = fakeTimers()
  const live = []
  const ctxOptions = { agents: { list: () => live } }
  const first = setup({ models: GLM_MODELS, config: GLM_CHAIN, mountOptions: timers, ctxOptions })
  const own = first.agent({ id: 'session-rearm', idle: Promise.resolve() })
  live.push(own)
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  await first.fail(own, { provider: '智谱-glm-b', failure: glmLimit(10 * MIN) })
  await settle()
  own.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await first.fail(own, { provider: '智谱-glm-a', failure: glmLimit(10 * MIN) }), DELEGATED)
  const settled = first.agent({ id: 'session-settled', idle: Promise.resolve() })
  live.push(settled)
  settled.model.current = () => GLM_SELECT('智谱-glm-b')
  await first.fail(settled, { provider: '智谱-glm-b', failure: glmLimit(10 * MIN) })
  await settle()
  settled.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await first.fail(settled, { provider: '智谱-glm-a', failure: glmLimit(10 * MIN) }), DELEGATED)
  // That session meanwhile switched by hand: its wait is over.
  first.plugin.stats.append({ kind: 'failover', key: 'failover#manual', origin: 'live', sessionId: 'session-settled', cwd: first.root, from: '智谱-glm-a', to: GLM_B, code: 'MANUAL' })
  await first.made.runEffects() // the ledger is flushed; the timers are gone
  assert.equal(timers.size(), 0)

  // The remount: same home (same ledger), same live agents, fresh module state.
  const remount = () => mountPlugin(first.made.ctx, demoConfig(first.root, GLM_CHAIN), { home: first.home, now: () => T0, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout })
  const second = { plugin: remount() }
  assert.equal(timers.size(), 1, 'only the live, unended wait is re-armed')
  const rearmed = second.plugin.stats.recent({ kind: 'failover_scheduled', sessionId: 'session-rearm', limit: 10 })[0]
  assert.equal(rearmed.meta.rearmed, true)
  assert.equal(rearmed.meta.at, T0 + 10 * MIN + 30_000, 'the same instant as before the remount')
  assert.equal(rearmed.provider, '智谱-glm-b')
  await timers.advance(10 * MIN + 30_000)
  assert.deepEqual(own.selections.map(route => route.provider), ['智谱-glm-a', '智谱-glm-b'], 'the re-armed wait resumes on B')
  await settle()
  assert.deepEqual(second.plugin.stats.recent({ kind: 'failover_resume', sessionId: 'session-rearm', limit: 10 })[0].meta, { trigger: 'timer', code: 'RATE_LIMIT' })
  // A session that is no longer live is not re-armed either.
  live.splice(live.indexOf(own), 1)
  await first.made.runEffects()
  remount()
  assert.equal(timers.size(), 0)
})

test('a multi-model provider is keyed per route: the sibling model is tried before it is known closed', async () => {
  const timers = fakeTimers()
  const { fail, agent, plugin } = setup({
    models: { p: [modelInfo('m1'), modelInfo('m2')] },
    config: { lead: { strategy: 'availability', candidates: [ROUTE_P1, ROUTE_P2] } },
    mountOptions: timers,
  })
  const own = agent()
  own.model.current = () => ({ provider: 'p', model: 'm1', reasoningEffort: 'high' })
  await fail(own, { provider: 'p', failure: { code: 'QUOTA', message: 'quota', retryAfter: 600 } }) // m1 closes → m2 (same provider, not yet known)
  assert.deepEqual(own.selections, [{ provider: 'p', model: 'm2', reasoningEffort: 'high' }])
  own.model.current = () => ({ provider: 'p', model: 'm2', reasoningEffort: 'high' })
  assert.equal(await fail(own, { provider: 'p', failure: { code: 'QUOTA', message: 'quota', retryAfter: 1200 } }), DELEGATED) // m2 closes: m1 is closed → wait for m1 (+10m)
  assert.equal(scheduledEvents(plugin)[0].model, 'm1')
  assert.equal(scheduledEvents(plugin)[0].meta.at, T0 + 600_000 + 30_000)
})

test('quota failures are recognised and their reset parsed from a structured retryAfter, a wall clock or a relative hint', () => {
  for (const failure of [
    { code: 'QUOTA' }, { code: 'ACCOUNT_QUOTA' }, { code: 'RATE_LIMIT' }, { code: 'HTTP_429' }, { code: 'HTTP_402' }, { code: 'PI_AI_ERROR', message: 'Rate limit reached' },
    { code: 'PI_AI_ERROR', message: '已达到 5 小时的使用上限' }, { message: 'insufficient_quota' }, { message: '余额不足' },
  ]) {
    assert.equal(isQuotaFailure(failure), true, JSON.stringify(failure))
  }
  for (const failure of [{ code: 'AUTH' }, { code: 'SERVER' }, { code: 'TIMEOUT' }, { code: 'HTTP_401' }, { code: 'HTTP_403', message: 'forbidden' }, { code: 'HTTP_500', message: 'overloaded' }, {}]) {
    assert.equal(isQuotaFailure(failure), false, JSON.stringify(failure))
  }
  const at = Date.UTC(2026, 11, 17, 4, 0, 0)
  assert.equal(parseResetAt({ retryAfter: 20 }, at), at + 20_000)
  assert.equal(parseResetAt({ retryAfter: '7.5' }, at), at + 7_500)
  assert.equal(parseResetAt({ retryAfter: new Date(at + 60_000).toUTCString() }, at), at + 60_000)
  assert.equal(parseResetAt({ retryAfter: -1 }, at), null)
  const local = new Date(at + 25 * MIN)
  const wallText = `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}T${pad(local.getHours())}:${pad(local.getMinutes())}:${pad(local.getSeconds())}`
  assert.equal(parseResetAt({ message: `429: {"code":"1308","message":"已达到 5 小时的使用上限。您的限额将在 ${wallText.replace('T', ' ')} 重置。"}`, code: 'RATE_LIMIT' }, at), at + 25 * MIN, 'the 智谱 wall clock, read in the host zone')
  assert.equal(parseResetAt({ message: 'Rate limit reached for gpt. Please try again in 20s. Visit plan' }, at), at + 20_000)
  assert.equal(parseResetAt({ message: 'Please try again in 1.5m' }, at), at + 90_000)
  assert.equal(parseResetAt({ message: 'try again in 500ms' }, at), at + 500)
  assert.equal(parseResetAt({ message: 'Please retry in 2m30s' }, at), at + 150_000)
  for (const failure of [{}, { code: 'RATE_LIMIT', message: 'rate limited' }, { retryAfter: 'soon' }, { message: 'try again in 30h' }, { message: 'limited until 2026-12-17 04:00:00', code: 'RATE_LIMIT' }]) {
    assert.equal(parseResetAt(failure, at + 24 * 3600_000 + 5 * MIN), null, JSON.stringify(failure), 'past, beyond the horizon or unusable')
  }
})

// --- K3 R1 (0.7.3) regressions --------------------------------------------

test('P0-1: a session the user moved off the chain is left alone after a remount too (the wait remembers the route it was armed for)', async () => {
  const timers = fakeTimers()
  const live = []
  const ctxOptions = { agents: { list: () => live } }
  const first = setup({ models: GLM_MODELS, config: GLM_CHAIN, mountOptions: timers, ctxOptions })
  const own = first.agent({ id: 'session-p0-1', idle: Promise.resolve() })
  live.push(own)
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  await first.fail(own, { provider: '智谱-glm-b', failure: glmLimit(10 * MIN) })
  await settle()
  own.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await first.fail(own, { provider: '智谱-glm-a', failure: glmLimit(10 * MIN) }), DELEGATED)
  assert.equal(timers.size(), 1)
  // The user moves the session off the chain by hand, then the plugin reloads.
  own.model.current = () => ({ provider: 'kimi-a', model: 'k3.1-pro', reasoningEffort: 'high' })
  const before = own.selections.length
  await first.made.runEffects()
  mountPlugin(first.made.ctx, demoConfig(first.root, GLM_CHAIN), { home: first.home, now: () => T0, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout })
  await timers.advance(10 * MIN + 30_000)
  await settle()
  assert.equal(own.selections.length, before, 'no switch behind the user\'s back, remount or not')
  assert.equal(own.followups.length, 1, 'only the first switch\'s own notice')
  assert.ok(first.made.calls.warnings.some(line => line.includes('moved to another route')), first.made.calls.warnings.join(' | '))
  assert.equal(first.plugin.stats.recent({ kind: 'failover_resume', limit: 10 }).filter(event => event.meta?.trigger === 'timer').length, 0)
})

test('P0-2: a route removed or disabled from the lead chain during the wait is never selected at fire time; a changed effort wins', async () => {
  // Removed.
  const timers = fakeTimers()
  const live = []
  const removed = setup({ models: GLM_MODELS, config: GLM_CHAIN, mountOptions: timers, ctxOptions: { agents: { list: () => live } } })
  const own = removed.agent({ id: 'session-p0-2', idle: Promise.resolve() })
  live.push(own)
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  await removed.fail(own, { provider: '智谱-glm-b', failure: glmLimit(10 * MIN) })
  await settle()
  own.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await removed.fail(own, { provider: '智谱-glm-a', failure: glmLimit(10 * MIN) }), DELEGATED)
  assert.equal(timers.size(), 1)
  // The chain is saved without B while the wait is pending.
  removed.plugin.saveConfig({ ...removed.plugin.get(), lead: { strategy: 'availability', candidates: [GLM_A] } })
  assert.equal(timers.size(), 1, 'the wait survives the config resync (P1-3)')
  const before = own.selections.length
  await timers.advance(10 * MIN + 30_000)
  await settle()
  assert.equal(own.selections.length, before, 'B is gone from the chain: nothing is selected')
  assert.equal(own.followups.length, 1)
  assert.ok(removed.made.calls.warnings.some(line => line.includes('no longer in the lead chain')), removed.made.calls.warnings.join(' | '))
  assert.equal(removed.plugin.stats.session('session-p0-2').failovers, 1, 'no resume, no extra count')

  // Disabled.
  const timers2 = fakeTimers()
  const live2 = []
  const disabled = setup({ models: GLM_MODELS, config: GLM_CHAIN, mountOptions: timers2, ctxOptions: { agents: { list: () => live2 } } })
  const two = disabled.agent({ id: 'session-p0-2b', idle: Promise.resolve() })
  live2.push(two)
  two.model.current = () => GLM_SELECT('智谱-glm-b')
  await disabled.fail(two, { provider: '智谱-glm-b', failure: glmLimit(10 * MIN) })
  await settle()
  two.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await disabled.fail(two, { provider: '智谱-glm-a', failure: glmLimit(10 * MIN) }), DELEGATED)
  disabled.plugin.saveConfig({ ...disabled.plugin.get(), lead: { strategy: 'availability', candidates: [GLM_A, { ...GLM_B, enabled: false }] } })
  await timers2.advance(10 * MIN + 30_000)
  await settle()
  assert.deepEqual(two.selections.map(route => route.provider), ['智谱-glm-a'], 'a disabled B is not resumed on')

  // Effort changed meanwhile: the current effort wins.
  const timers3 = fakeTimers()
  const live3 = []
  const effort = setup({ models: GLM_MODELS, config: GLM_CHAIN, mountOptions: timers3, ctxOptions: { agents: { list: () => live3 } } })
  const three = effort.agent({ id: 'session-p0-2c', idle: Promise.resolve() })
  live3.push(three)
  three.model.current = () => GLM_SELECT('智谱-glm-b')
  await effort.fail(three, { provider: '智谱-glm-b', failure: glmLimit(10 * MIN) })
  await settle()
  three.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await effort.fail(three, { provider: '智谱-glm-a', failure: glmLimit(10 * MIN) }), DELEGATED)
  effort.plugin.saveConfig({ ...effort.plugin.get(), lead: { strategy: 'availability', candidates: [GLM_A, { ...GLM_B, effort: 'max' }] } })
  await timers3.advance(10 * MIN + 30_000)
  await settle()
  assert.deepEqual(three.selections.at(-1), { provider: '智谱-glm-b', model: 'glm-5.4', reasoningEffort: 'max' })
})

test('P1-3: with autoBackfill off, saving the config does not cancel a pending quota wait', async () => {
  const timers = fakeTimers()
  const live = []
  const { fail, agent, plugin } = setup({ models: GLM_MODELS, config: { ...GLM_CHAIN, stats: { ...defaultConfig().stats, autoBackfill: false } }, mountOptions: timers, ctxOptions: { agents: { list: () => live } } })
  const own = agent({ id: 'session-p1-3', idle: Promise.resolve() })
  live.push(own)
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  await fail(own, { provider: '智谱-glm-b', failure: glmLimit(10 * MIN) })
  await settle()
  own.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await fail(own, { provider: '智谱-glm-a', failure: glmLimit(10 * MIN) }), DELEGATED)
  assert.equal(timers.size(), 1)
  plugin.saveConfig({ ...plugin.get(), softThresholdTokens: 400_000 })
  assert.equal(timers.size(), 1, 'an unrelated setting saved with autoBackfill off keeps the wait')
  await timers.advance(10 * MIN + 30_000)
  await settle()
  assert.deepEqual(own.selections.at(-1), GLM_SELECT('智谱-glm-b'), 'and it still fires')
})

test('P1-5: a user stop during the wait ends it — at fire time and after a remount', async () => {
  const timers = fakeTimers()
  const live = []
  const first = setup({ models: GLM_MODELS, config: GLM_CHAIN, mountOptions: timers, ctxOptions: { agents: { list: () => live } } })
  const own = first.agent({ id: 'session-p1-5', idle: Promise.resolve() })
  live.push(own)
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  await first.fail(own, { provider: '智谱-glm-b', failure: glmLimit(10 * MIN) })
  await settle()
  own.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await first.fail(own, { provider: '智谱-glm-a', failure: glmLimit(10 * MIN) }), DELEGATED)
  assert.equal(timers.size(), 1)
  // A later turn of the same session is stopped by the user.
  const controller = new AbortController()
  controller.abort()
  await turnStopping(first.made, { agent: own, turn: 2, signal: controller.signal })
  assert.equal(timers.size(), 0, 'the wait is cancelled')
  const cancelled = first.plugin.stats.recent({ kind: 'failover_scheduled', sessionId: 'session-p1-5', limit: 10 })[0]
  assert.equal(cancelled.meta.cancelled, 'user-stop')
  const before = own.selections.length
  await timers.advance(60 * MIN)
  await settle()
  assert.equal(own.selections.length, before)
  // Remount: the cancelled wait is not re-armed.
  await first.made.runEffects()
  mountPlugin(first.made.ctx, demoConfig(first.root, GLM_CHAIN), { home: first.home, now: () => T0, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout })
  assert.equal(timers.size(), 0, 'a cancelled wait stays cancelled')
  assert.equal(first.plugin.stats.recent({ kind: 'failover_resume', limit: 10 }).filter(event => event.meta?.trigger === 'timer').length, 0)
})

// --- K3 R2 (0.7.3) regressions --------------------------------------------

test('R2 P0: a session the user moved to a third chain route (neither origin nor target) is left alone at fire time', async () => {
  const timers = fakeTimers()
  const live = []
  // C has no adapter: the walk from B finds nothing, so the wait is armed for A.
  const routes = [{ provider: 'p-a', model: 'm', effort: 'high' }, { provider: 'p-b', model: 'm', effort: 'high' }, { provider: 'p-c', model: 'm', effort: 'high' }]
  const models = { 'p-a': [modelInfo('m')], 'p-b': [modelInfo('m')] }
  const { fail, agent, plugin, made } = setup({ models, config: { lead: { strategy: 'availability', candidates: routes } }, mountOptions: timers, ctxOptions: { agents: { list: () => live } } })
  const own = agent({ id: 'session-r2-p0', idle: Promise.resolve() })
  live.push(own)
  own.model.current = () => ({ provider: 'p-a', model: 'm', reasoningEffort: 'high' })
  await fail(own, { provider: 'p-a', failure: { code: 'QUOTA', retryAfter: 600 } }) // A closes → B
  await settle()
  own.model.current = () => ({ provider: 'p-b', model: 'm', reasoningEffort: 'high' })
  assert.equal(await fail(own, { provider: 'p-b', failure: { code: 'QUOTA', retryAfter: 1200 } }), DELEGATED) // B closes → wait for A (+10m)
  assert.equal(scheduledEvents(plugin)[0].provider, 'p-a')
  // The user moves the session to C — on the chain, but neither the origin (B) nor the target (A).
  own.model.current = () => ({ provider: 'p-c', model: 'm', reasoningEffort: 'high' })
  const before = own.selections.length
  const handed = own.followups.length
  await timers.advance(600_000 + 30_000)
  await settle()
  assert.equal(own.selections.length, before, 'no switch to A behind the user\'s back')
  assert.equal(own.followups.length, handed, 'no notice either')
  assert.ok(made.calls.warnings.some(line => line.includes('moved to another route')), made.calls.warnings.join(' | '))
  assert.equal(resumedEvents(plugin).filter(event => event.meta?.trigger === 'timer').length, 0)
})

test('R2 P1: a user stop while the fired notice still waits for whenIdle() drops the resume', async () => {
  const timers = fakeTimers()
  const live = []
  const first = setup({ models: GLM_MODELS, config: { ...GLM_CHAIN, decision: { enabled: false, enforce: false } }, mountOptions: timers, ctxOptions: { agents: { list: () => live } } })
  const idle = Promise.withResolvers()
  const own = first.agent({ id: 'session-r2-p1', idle: idle.promise })
  live.push(own)
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  await first.fail(own, { provider: '智谱-glm-b', failure: glmLimit(10 * MIN) })
  idle.resolve() // the first switch's notice is delivered
  await settle()
  const idle2 = Promise.withResolvers()
  own.whenIdle = () => idle2.promise
  own.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await first.fail(own, { provider: '智谱-glm-a', failure: glmLimit(10 * MIN) }), DELEGATED)
  assert.equal(timers.size(), 1)
  // The timer fires: the route is selected and the notice waits for whenIdle().
  await timers.advance(10 * MIN + 30_000)
  assert.deepEqual(own.selections.at(-1), GLM_SELECT('智谱-glm-b'), 'the switch happened at fire time')
  assert.equal(own.followups.length, 1, 'the resume notice is not delivered yet')
  // The user stops a turn now — with the decision gate off, the cancel must still apply.
  const controller = new AbortController()
  controller.abort()
  await turnStopping(first.made, { agent: own, turn: 3, signal: controller.signal })
  idle2.resolve()
  await settle()
  assert.equal(own.followups.length, 1, 'the owed notice is dropped, not delivered')
  assert.equal(resumedEvents(first.plugin).filter(event => event.meta?.trigger === 'timer').length, 0, 'no timer resume row')
  const cancelled = first.plugin.stats.recent({ kind: 'failover_scheduled', sessionId: 'session-r2-p1', limit: 10 })[0]
  assert.equal(cancelled.meta.cancelled, 'user-stop', 'the cancel is on the ledger for a remount')
  assert.equal(cancelled.meta.fired, true, 'recorded as a cancel of an already-fired hand-over')
  assert.equal(timers.size(), 0)
})

// --- K3 R3 (0.7.3) regressions --------------------------------------------

test('R3 P1: a rejected whenIdle() after the fire releases the hand-over, so a later closed window can be waited for again', async () => {
  const timers = fakeTimers()
  const live = []
  const { fail, agent, plugin } = setup({ models: GLM_MODELS, config: GLM_CHAIN, mountOptions: timers, ctxOptions: { agents: { list: () => live } } })
  const own = agent({ id: 'session-r3-reject', idle: Promise.resolve() })
  live.push(own)
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  await fail(own, { provider: '智谱-glm-b', failure: glmLimit(10 * MIN) })
  await settle()
  const idle2 = Promise.withResolvers()
  own.whenIdle = () => idle2.promise
  own.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await fail(own, { provider: '智谱-glm-a', failure: glmLimit(10 * MIN) }), DELEGATED)
  await timers.advance(10 * MIN + 30_000) // fires on B; the notice waits for whenIdle()
  assert.deepEqual(own.selections.at(-1), GLM_SELECT('智谱-glm-b'))
  idle2.reject(new Error('driver gone'))
  await settle()
  assert.equal(own.followups.length, 2, 'the notice is parked the way 0.7.0 did')
  assert.equal(resumedEvents(plugin).filter(event => event.meta?.trigger === 'timer').length, 0, 'parked, not resumed')
  // B closes again, reopening LATER than the parked wait's own instant (budget left: 1 of 2):
  // a stale fired entry with the old `at` would block this re-arm — it must have been released.
  own.whenIdle = () => Promise.resolve()
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  assert.equal(await fail(own, { provider: '智谱-glm-b', failure: glmLimit(20 * MIN) }), DELEGATED, 'A is still closed, nothing to switch to')
  assert.equal(scheduledEvents(plugin).length, 2, 'a second wait is armed despite the later reopen')
  assert.equal(timers.size(), 1)
  assert.equal(scheduledEvents(plugin)[0].provider, '智谱-glm-a', 'A\'s +10m reopen is the earlier one (the clock is frozen at T0), so the wait is for A')
  await timers.advance(10 * MIN + 30_000)
  await settle()
  assert.deepEqual(own.selections.at(-1), GLM_SELECT('智谱-glm-a'), 'the second wait fires on A')
  assert.equal(resumedEvents(plugin).filter(event => event.meta?.trigger === 'timer').length, 1, 'parked hand-over left no resume; this one did')
})

test('R3 P1: an idle callback of a cancelled hand-over neither delivers nor touches a newer wait of the same session', async () => {
  const timers = fakeTimers()
  const live = []
  const first = setup({ models: GLM_MODELS, config: GLM_CHAIN, mountOptions: timers, ctxOptions: { agents: { list: () => live } } })
  const idle1 = Promise.withResolvers()
  const own = first.agent({ id: 'session-r3-stale', idle: idle1.promise })
  live.push(own)
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  await first.fail(own, { provider: '智谱-glm-b', failure: glmLimit(10 * MIN) })
  idle1.resolve()
  await settle()
  const idle2 = Promise.withResolvers()
  own.whenIdle = () => idle2.promise
  own.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await first.fail(own, { provider: '智谱-glm-a', failure: glmLimit(10 * MIN) }), DELEGATED)
  await timers.advance(10 * MIN + 30_000) // fires on B, notice owed (idle2 pending)
  assert.equal(own.followups.length, 1)
  // The user stops: the owed notice is cancelled.
  const controller = new AbortController()
  controller.abort()
  await turnStopping(first.made, { agent: own, turn: 4, signal: controller.signal })
  // B closes again while the budget allows: a NEW wait is armed for B's earlier reopen.
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  assert.equal(await first.fail(own, { provider: '智谱-glm-b', failure: glmLimit(3 * MIN) }), DELEGATED)
  assert.equal(timers.size(), 1, 'the new wait is armed')
  assert.equal(scheduledEvents(first.plugin).length, 3, 'arming + cancel row + the new arming')
  // Now the OLD idle promise settles: the cancelled notice must not be delivered, and the new entry must survive.
  idle2.resolve()
  await settle()
  assert.equal(own.followups.length, 1, 'the stale notice is dropped')
  assert.equal(timers.size(), 1, 'the newer wait is untouched by the stale callback')
  assert.equal(resumedEvents(first.plugin).filter(event => event.meta?.trigger === 'timer').length, 0)
  await timers.advance(3 * MIN + 30_000)
  await settle()
  assert.deepEqual(own.selections.at(-1), GLM_SELECT('智谱-glm-b'), 'the newer wait fires on B — its +3m reopen is strictly earlier than A\'s +10m, so the just-failed route is the one waited for')
  assert.equal(resumedEvents(first.plugin).filter(event => event.meta?.trigger === 'timer').length, 1, 'exactly one timer resume: the stale one was dropped, the new one delivered')
  assert.equal(own.followups.length, 2, 'only the new notice was delivered')
})

test('R3 P2: a cancel in the same clock tick as the arming still gets its own ledger row', async () => {
  const timers = fakeTimers()
  // `now()` is frozen at T0: the cancel lands on the same tick as the arming.
  const { fail, agent, plugin, made } = setup({ models: GLM_MODELS, config: GLM_CHAIN, mountOptions: timers, ctxOptions: { agents: { list: () => [] } } })
  const own = agent({ id: 'session-r3-tick' })
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  await fail(own, { provider: '智谱-glm-b', failure: glmLimit(10 * MIN) })
  own.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await fail(own, { provider: '智谱-glm-a', failure: glmLimit(10 * MIN) }), DELEGATED)
  assert.equal(scheduledEvents(plugin).length, 1)
  const controller = new AbortController()
  controller.abort()
  await turnStopping(made, { agent: own, turn: 2, signal: controller.signal })
  await turnStopping(made, { agent: own, turn: 2, signal: controller.signal })
  const rows = scheduledEvents(plugin)
  assert.equal(rows.length, 2, 'one arming + one cancel; a second stop of an already-cancelled wait adds nothing')
  assert.equal(rows[0].meta.cancelled, 'user-stop')
  assert.equal(new Set(rows.map(row => row.key)).size, 2, 'distinct ledger keys')
  assert.equal(timers.size(), 0)
})

// --- K3 R4 (0.7.3) regressions --------------------------------------------

test('R4 P1: a cancelled fired hand-over is not parked either when its whenIdle() later rejects', async () => {
  const timers = fakeTimers()
  const live = []
  const { fail, agent, plugin, made } = setup({ models: GLM_MODELS, config: GLM_CHAIN, mountOptions: timers, ctxOptions: { agents: { list: () => live } } })
  const idle1 = Promise.withResolvers()
  const own = agent({ id: 'session-r4-park', idle: idle1.promise })
  live.push(own)
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  await fail(own, { provider: '智谱-glm-b', failure: glmLimit(10 * MIN) })
  idle1.resolve()
  await settle()
  const idle2 = Promise.withResolvers()
  own.whenIdle = () => idle2.promise
  own.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await fail(own, { provider: '智谱-glm-a', failure: glmLimit(10 * MIN) }), DELEGATED)
  await timers.advance(10 * MIN + 30_000)
  assert.equal(own.followups.length, 1, 'the fired notice waits for whenIdle()')
  const controller = new AbortController()
  controller.abort()
  await turnStopping(made, { agent: own, turn: 2, signal: controller.signal })
  idle2.reject(new Error('driver gone'))
  await settle()
  assert.equal(own.followups.length, 1, 'a cancelled hand-over is dropped on reject, not parked')
  assert.equal(resumedEvents(plugin).filter(event => event.meta?.trigger === 'timer').length, 0)
  assert.ok(made.calls.warnings.some(line => line.includes('waits for the next turn')), 'the reject itself is still logged')
})

test('R4 P1: cancel rows keep distinct keys across remounts, so a second cancel is never deduped and no stale wait is re-armed', async () => {
  const timers = fakeTimers()
  const live = []
  const ctxOptions = { agents: { list: () => live } }
  const first = setup({ models: GLM_MODELS, config: GLM_CHAIN, mountOptions: timers, ctxOptions })
  const own = first.agent({ id: 'session-r4-rm', idle: Promise.resolve() })
  live.push(own)
  const stop = async (fixture, turn) => {
    const controller = new AbortController()
    controller.abort()
    await turnStopping(fixture.made, { agent: own, turn, signal: controller.signal })
  }
  // Mount 1: wait armed, then cancelled by a stop.
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  await first.fail(own, { provider: '智谱-glm-b', failure: glmLimit(10 * MIN) })
  await settle()
  own.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await first.fail(own, { provider: '智谱-glm-a', failure: glmLimit(10 * MIN) }), DELEGATED)
  await stop(first, 2)
  await first.made.runEffects()
  // Mount 2: the cancelled wait is not re-armed (newest row is the cancel)…
  const remount = () => mountPlugin(first.made.ctx, demoConfig(first.root, GLM_CHAIN), { home: first.home, now: () => T0, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout })
  const second = { plugin: remount(), made: first.made }
  assert.equal(timers.size(), 0, 'mount 2: nothing re-armed')
  // …but a fresh failure arms a new wait, which is cancelled again — its cancel row must not collide with the first.
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  await requestError(first.made, { agent: own, provider: '智谱-glm-b', failure: glmLimit(8 * MIN), next: async () => DELEGATED })
  own.model.current = () => GLM_SELECT('智谱-glm-a')
  await requestError(first.made, { agent: own, provider: '智谱-glm-a', failure: glmLimit(8 * MIN), next: async () => DELEGATED })
  assert.equal(timers.size(), 1, 'mount 2: a new wait is armed')
  await stop(second, 3)
  const rows = second.plugin.stats.recent({ kind: 'failover_scheduled', sessionId: 'session-r4-rm', limit: 20 })
  assert.equal(rows.filter(row => row.meta?.cancelled === 'user-stop').length, 2, 'two cancel rows, both kept')
  assert.equal(new Set(rows.map(row => row.key)).size, rows.length, 'every row has a distinct key')
  await first.made.runEffects()
  // Mount 3: the newest row is still a cancel — nothing is re-armed.
  remount()
  assert.equal(timers.size(), 0, 'mount 3: no stale wait comes back')
})

test('R5 P1: a stale fired hand-over whose whenIdle() rejects is not parked when a newer, still-unfired wait is armed', async () => {
  const timers = fakeTimers()
  const live = []
  const first = setup({ models: GLM_MODELS, config: GLM_CHAIN, mountOptions: timers, ctxOptions: { agents: { list: () => live } } })
  const idle1 = Promise.withResolvers()
  const own = first.agent({ id: 'session-r5-unfired', idle: idle1.promise })
  live.push(own)
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  await first.fail(own, { provider: '智谱-glm-b', failure: glmLimit(10 * MIN) })
  idle1.resolve()
  await settle()
  const idle2 = Promise.withResolvers()
  own.whenIdle = () => idle2.promise
  own.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await first.fail(own, { provider: '智谱-glm-a', failure: glmLimit(10 * MIN) }), DELEGATED)
  await timers.advance(10 * MIN + 30_000) // fires on B; its notice waits on idle2
  assert.equal(own.followups.length, 1)
  // The user stops (cancel), then B closes again and a NEW wait is armed — not fired yet.
  const controller = new AbortController()
  controller.abort()
  await turnStopping(first.made, { agent: own, turn: 3, signal: controller.signal })
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  assert.equal(await first.fail(own, { provider: '智谱-glm-b', failure: glmLimit(4 * MIN) }), DELEGATED)
  assert.equal(timers.size(), 1, 'the new wait is armed and unfired')
  // The OLD hand-over's idle promise now rejects: its notice must be neither delivered nor parked.
  idle2.reject(new Error('driver gone'))
  await settle()
  assert.equal(own.followups.length, 1, 'the stale notice is dropped, not parked')
  assert.equal(timers.size(), 1, 'the newer, unfired wait survives')
  assert.equal(resumedEvents(first.plugin).filter(event => event.meta?.trigger === 'timer').length, 0)
  own.whenIdle = () => Promise.resolve()
  await timers.advance(4 * MIN + 30_000)
  await settle()
  assert.deepEqual(own.selections.at(-1), GLM_SELECT('智谱-glm-b'), 'the newer wait fires and delivers')
  assert.equal(resumedEvents(first.plugin).filter(event => event.meta?.trigger === 'timer').length, 1)
})

test('R6 P1: a stale fired hand-over is not parked when the newer wait has already been delivered and released its entry', async () => {
  const timers = fakeTimers()
  const live = []
  const first = setup({ models: GLM_MODELS, config: GLM_CHAIN, mountOptions: timers, ctxOptions: { agents: { list: () => live } } })
  const idle1 = Promise.withResolvers()
  const own = first.agent({ id: 'session-r6-delivered', idle: idle1.promise })
  live.push(own)
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  await first.fail(own, { provider: '智谱-glm-b', failure: glmLimit(10 * MIN) })
  idle1.resolve()
  await settle()
  const idle2 = Promise.withResolvers()
  own.whenIdle = () => idle2.promise
  own.model.current = () => GLM_SELECT('智谱-glm-a')
  assert.equal(await first.fail(own, { provider: '智谱-glm-a', failure: glmLimit(10 * MIN) }), DELEGATED)
  await timers.advance(10 * MIN + 30_000) // generation 1 fires on B; its notice waits on idle2
  assert.equal(own.followups.length, 1)
  // Cancel, then a new wait is armed for B (+4m) and fires; its notice is delivered at once (idle resolves).
  const controller = new AbortController()
  controller.abort()
  await turnStopping(first.made, { agent: own, turn: 3, signal: controller.signal })
  own.model.current = () => GLM_SELECT('智谱-glm-b')
  assert.equal(await first.fail(own, { provider: '智谱-glm-b', failure: glmLimit(4 * MIN) }), DELEGATED)
  own.whenIdle = () => Promise.resolve()
  await timers.advance(4 * MIN + 30_000)
  await settle()
  assert.equal(own.followups.length, 2, 'generation 2 delivered its notice and released its entry')
  assert.equal(resumedEvents(first.plugin).filter(event => event.meta?.trigger === 'timer').length, 1)
  // Now generation 1's idle rejects: the map is empty, but generation 1 is stale — no park.
  idle2.reject(new Error('driver gone'))
  await settle()
  assert.equal(own.followups.length, 2, 'the stale notice is dropped, not parked')
  assert.equal(resumedEvents(first.plugin).filter(event => event.meta?.trigger === 'timer').length, 1, 'no second timer resume')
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

test('0.7.3 online (session 283997e5): a bootstrap whose marker lost its brackets is still a bootstrap — it escalates and it fails over', async () => {
  // The lead that composed this delivery wrote `【DSH RELAY BOOTSTRAP · relay-…】`
  // instead of the configured `[DSH-RELAY-BOOTSTRAP]`. Every gate keyed on the
  // exact string, so the session was granted by the path rule alone, never
  // counted as a bootstrap, and sat through five RATE_LIMIT turns without
  // one automatic switch. The bound (sha, approval, review) is unchanged.
  const run = setup({ surface: 'bracketless' })
  const own = run.agent({ id: 'session-283997e5' })
  assert.equal(await run.fail(own, { provider: 'ollama', failure: QUOTA }), undefined, 'the listener owns the recovery')
  assert.deepEqual(own.selections, [ROUTE_B], 'A → B without a manual 「继续」')
  assert.equal(failoverEvents(run.plugin).length, 1)
  assert.equal(run.plugin.stats.session('session-283997e5').failovers, 1)

  // The same delivery at turn 1 / step 1 escalates through the bootstrap gate
  // (a bootstrap_grant row, not a workspace_grant one).
  const fresh = setup({ surface: 'none' })
  const late = fresh.agent({ id: 'session-283997e5-boot' })
  await preStep(fresh.made, { agent: late, messages: [scheduleMessage(bootstrapTextBracketless(fresh.digest))] })
  assert.equal(fresh.made.calls.fullAccess, 1)
  assert.deepEqual(fresh.made.calls.selects, ['danger-full-access'])
  const [grant] = fresh.plugin.stats.recent({ limit: 100, kind: 'bootstrap_grant' })
  assert.equal(grant.sessionId, 'session-283997e5-boot')
  assert.equal(grant.sha256, fresh.digest)
  assert.equal(grant.relayId, 'relay-fixture-0001', 'the relay id travels with the approval record, as for the labelled form')
  await fresh.fail(late, { provider: 'ollama', failure: QUOTA })
  assert.deepEqual(late.selections, [ROUTE_B], 'the live grant is what failover keys on')

  // The bracket-less spelling is a variant of the default marker only: a
  // custom policy marker keeps its exact match, and a pasted user message
  // with either spelling is no scheduled delivery.
  const custom = setup({ surface: 'bracketless', config: { policy: { bootstrapMarker: '[MY-RELAY-START]' } } })
  const customOwn = custom.agent()
  assert.equal(await custom.fail(customOwn, { provider: 'ollama', failure: QUOTA }), DELEGATED, 'under a custom marker the bracket-less default is not a bootstrap')
  const pasted = setup({ surface: 'none' })
  const pastedOwn = pasted.agent({ surface: [{ type: 'user/message', seq: 1, time: T0, data: message(bootstrapTextBracketless(pasted.digest), 'user') }] })
  assert.equal(await pasted.fail(pastedOwn, { provider: 'ollama', failure: QUOTA }), DELEGATED, 'a pasted header is no scheduled delivery')
})

test('a compacted session is still a bootstrap session: the delivery left the surface but sits in the head of the log', async () => {
  // 0.7.5 online (session c1ed473b…): DSH compacted the session at 08:20:05
  // (`compaction/summary`, `shadowedRange {start: 12, end: 868}`), which took
  // the seq-12 `[SCHEDULE REMINDER]` + `[DSH-RELAY-BOOTSTRAP]` delivery off
  // the model-visible surface. `isBootstrapSession()` looked only at the
  // in-mount grant set and the surface, so the two 429s that followed
  // (09:13:47, 11:50:03) were delegated and the user switched by hand. The
  // log is append-only: the delivery is still there.
  const { fail, agent, digest, plugin } = setup({ surface: 'none' })
  const own = agent({ id: 'session-c1ed473b', events: [{ type: 'user/message', seq: 1, time: T0, data: scheduleMessage(bootstrapText(digest)) }] })
  assert.deepEqual(own.session.surface.nodes, [], 'the delivery is shadowed, not on the surface')
  assert.equal(await fail(own, { provider: 'ollama', failure: QUOTA }), undefined, 'the listener owns the recovery')
  assert.deepEqual(own.selections, [ROUTE_B])
  assert.equal(failoverEvents(plugin).length, 1)
})

test('0.7.5 online (session c1ed473b): live grant → compaction → remount → the 429 still switches to B by itself', async () => {
  const { made, agent, digest, root, home, plugin } = setup({ surface: 'none' })
  const delivery = scheduleMessage(bootstrapText(digest))
  const own = agent({
    id: 'session-c1ed473b',
    // Turn 1 / step 1: the scheduled delivery is the entering batch and enters
    // the log at seq 12, as online (behind the fixed preamble; the fake leaves
    // the preamble out, the seq is the one the real log carried).
    surface: [{ type: 'user/message', seq: 12, time: T0, data: delivery }],
  })
  assert.equal(own.session.seq, 13)
  await preStep(made, { agent: own, messages: [delivery] })
  assert.equal(made.calls.fullAccess, 1)
  assert.equal(plugin.stats.recent({ limit: 100, kind: 'bootstrap_grant' }).length, 1)
  // 08:20:05 — the compaction shadows the delivery off the surface; the log keeps it.
  own.session.surface.nodes.length = 0
  own.session.pushEvent({ type: 'compaction/summary', time: T0, data: {} })
  assert.equal(own.session.eventAt(12)?.type, 'user/message', 'the delivery is still in the append-only log')
  assert.deepEqual(own.session.surface.nodes, [])
  assert.ok((await own.session.readEvents(0, 13)).some(event => event.type === 'user/message'), 'and a read of the log head sees it, surface or not')
  // The plugin is reloaded (or DSH restarted): the fresh mount remembers no grant.
  await made.runEffects()
  const remounted = mountPlugin(made.ctx, demoConfig(root), { home, now: () => T0 })
  // 09:13:47 — 智谱-glm-a answers 429 (and again at 11:50:03, same shape).
  assert.equal(await requestError(made, { agent: own, provider: 'ollama', failure: { code: 'RATE_LIMIT', message: '429 已达到 5 小时的使用上限' } }), undefined, 'the listener owns the recovery')
  assert.deepEqual(own.selections, [ROUTE_B])
  assert.equal(remounted.stats.recent({ limit: 100, kind: 'failover' }).length, 1)
  assert.equal(remounted.stats.session(own.session.id).failovers, 1)
})

test('a fork inherits the delivery in its prefix: the log scan starts at seq 0, like the surface path', async () => {
  // A session forked from a bootstrap session carries the parent's log as its
  // leading events; the scan does not skip them, so the child is recognised
  // by the parent's delivery — which grants nothing, exactly as the surface
  // path already does for an inherited delivery.
  const { fail, agent, digest, plugin } = setup({ surface: 'none' })
  const own = agent({ id: 'session-fixture-fork', events: [{ type: 'user/message', seq: 0, time: T0, data: scheduleMessage(bootstrapText(digest)) }] })
  own.session.inheritedEventCount = 1
  assert.equal(await fail(own, { provider: 'ollama', failure: QUOTA }), undefined, 'the listener owns the recovery')
  assert.deepEqual(own.selections, [ROUTE_B])
  assert.equal(failoverEvents(plugin).length, 1)
})

test('found in the log, the proof is unchanged: a forged or pasted delivery is no bootstrap; the bracket-less spelling still is', async () => {
  const cases = {
    forged: () => scheduleMessage(bootstrapText('0'.repeat(64))),
    manual: run => message(bootstrapText(run.digest), 'user'),
  }
  for (const [label, delivery] of Object.entries(cases)) {
    const run = setup({ surface: 'none' })
    const own = run.agent({ events: [{ type: 'user/message', seq: 1, time: T0, data: delivery(run) }] })
    assert.equal(await run.fail(own, { provider: 'ollama', failure: QUOTA }), DELEGATED, label)
    assert.deepEqual(own.selections, [])
    assert.deepEqual(failoverEvents(run.plugin), [])
  }
  // The bracket-less variant of the default marker counts in the log too…
  const variant = setup({ surface: 'none' })
  const variantOwn = variant.agent({ events: [{ type: 'user/message', seq: 1, time: T0, data: scheduleMessage(bootstrapTextBracketless(variant.digest)) }] })
  await variant.fail(variantOwn, { provider: 'ollama', failure: QUOTA })
  assert.deepEqual(variantOwn.selections, [ROUTE_B], 'as on the surface')
  // …and, as on the surface, only under the default marker.
  const custom = setup({ surface: 'none', config: { policy: { bootstrapMarker: '[MY-RELAY-START]' } } })
  const customOwn = custom.agent({ events: [{ type: 'user/message', seq: 1, time: T0, data: scheduleMessage(bootstrapTextBracketless(custom.digest)) }] })
  assert.equal(await custom.fail(customOwn, { provider: 'ollama', failure: QUOTA }), DELEGATED, 'a custom marker does not inherit the variant')
  assert.deepEqual(customOwn.selections, [])
})

test('the log scan is bounded: a delivery beyond BOOTSTRAP_LOG_SCAN_EVENTS is found on the surface only', async () => {
  const far = BOOTSTRAP_LOG_SCAN_EVENTS + 44
  const { fail, agent, digest } = setup({ surface: 'none' })
  const delivery = scheduleMessage(bootstrapText(digest))
  const logged = agent({ events: [{ type: 'user/message', seq: far, time: T0, data: delivery }] })
  assert.ok(logged.session.seq > BOOTSTRAP_LOG_SCAN_EVENTS, 'the log really is longer than the scan')
  assert.equal(await fail(logged, { provider: 'ollama', failure: QUOTA }), DELEGATED, 'the log scan does not read that far')
  assert.deepEqual(logged.selections, [])
  // On the surface the same delivery is recognised as before: that read is not bounded.
  const shown = agent({ surface: [{ type: 'user/message', seq: far, time: T0, data: delivery }] })
  assert.equal(await fail(shown, { provider: 'ollama', failure: QUOTA }), undefined)
  assert.deepEqual(shown.selections, [ROUTE_B])
})

test('relay_status.bootstrapSession agrees with the failover after a compaction', async () => {
  const run = setup({ surface: 'none' })
  const status = own => run.made.tools.get('relay_status').execute({}, { agent: own })
  const shadowed = run.agent({ events: [{ type: 'user/message', seq: 1, time: T0, data: scheduleMessage(bootstrapText(run.digest)) }] })
  assert.deepEqual(shadowed.session.surface.nodes, [])
  assert.equal((await status(shadowed)).bootstrapSession, true)
  const forged = run.agent({ events: [{ type: 'user/message', seq: 1, time: T0, data: scheduleMessage(bootstrapText('0'.repeat(64))) }] })
  assert.equal((await status(forged)).bootstrapSession, false)
})

test('logUserMessages: the head of the log in seq order, through readEvents, snapshotEvents or eventAt; no session → []', async () => {
  const root = tempHome('log-user-messages')
  const first = scheduleMessage(bootstrapText('a'.repeat(64)))
  const later = message('later', 'user')
  const far = message('far', 'user')
  /** A log of one delivery, an assistant event, a later user message and one beyond the scan. */
  const build = () => makeAgent({
    cwd: root,
    surface: [{ type: 'user/message', seq: 0, time: T0, data: first }],
    events: [{ type: 'assistant/message', seq: 1, time: T0, data: {} }, { type: 'user/message', seq: 2, time: T0, data: later }, { type: 'user/message', seq: BOOTSTRAP_LOG_SCAN_EVENTS + 44, time: T0, data: far }],
  })
  const own = build()
  assert.deepEqual(await logUserMessages(own, 3), [first, later], 'seq order, bounded by the limit, surface or not')
  assert.deepEqual(await logUserMessages(own), [first, later], 'the default limit is BOOTSTRAP_LOG_SCAN_EVENTS')

  // A host without readEvents: the deprecated snapshotEvents, else eventAt.
  const without = (agent, ...methods) => {
    for (const method of methods) delete agent.session[method]
    return agent
  }
  const snapshotsOnly = build()
  const snapshot = snapshotsOnly.session.snapshotEvents.bind(snapshotsOnly.session)
  let snapshotReads = 0
  snapshotsOnly.session.snapshotEvents = (...args) => {
    snapshotReads += 1
    return snapshot(...args)
  }
  assert.deepEqual(await logUserMessages(without(snapshotsOnly, 'readEvents'), 3), [first, later])
  assert.equal(snapshotReads, 1)
  assert.deepEqual(await logUserMessages(without(build(), 'readEvents', 'snapshotEvents'), 3), [first, later], 'the eventAt walk')
  // A throwing read falls through to the next one; a missing seq is skipped.
  const throwing = without(build(), 'snapshotEvents')
  throwing.session.readEvents = async () => {
    throw new Error('log busy')
  }
  assert.deepEqual(await logUserMessages(throwing, 3), [first, later])
  const hole = without(build(), 'readEvents', 'snapshotEvents')
  hole.session.eventAt = seq => (seq === 2 ? { type: 'user/message', seq, time: T0, data: later } : undefined)
  assert.deepEqual(await logUserMessages(hole, 3), [later])
  // No session, or a seq that is not a number: nothing to read.
  assert.deepEqual(await logUserMessages({}), [])
  assert.deepEqual(await logUserMessages({ session: { seq: 'many' } }), [])
  assert.deepEqual(await logUserMessages(undefined, 3), [])
  // K3 R1 P2-1, fail closed on the numeric edges: a seq or a limit that is
  // not a non-negative safe integer, or an empty range, answers [] without
  // the host being read at all (an `Infinity` bound must never reach the
  // `eventAt` walk).
  const counted = agent => {
    const counts = { readEvents: 0, snapshotEvents: 0, eventAt: 0 }
    for (const method of Object.keys(counts)) {
      const original = agent.session[method].bind(agent.session)
      agent.session[method] = (...args) => {
        counts[method] += 1
        return original(...args)
      }
    }
    return counts
  }
  const noHostRead = { readEvents: 0, snapshotEvents: 0, eventAt: 0 }
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0, 1.5, 2 ** 53, '12', null, undefined]) {
    const own = build()
    own.session.seq = bad
    const counts = counted(own)
    assert.deepEqual(await logUserMessages(own, 12), [], `seq ${String(bad)}`)
    assert.deepEqual(counts, noHostRead, `seq ${String(bad)}: the host is not read`)
  }
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 2.5, '12', null]) {
    const own = build()
    const counts = counted(own)
    assert.deepEqual(await logUserMessages(own, bad), [], `limit ${String(bad)}`)
    assert.deepEqual(counts, noHostRead, `limit ${String(bad)}: the host is not read`)
  }
  const empty = build()
  const emptyCounts = counted(empty)
  assert.deepEqual(await logUserMessages(empty, 0), [], 'limit 0 reads nothing')
  assert.deepEqual(emptyCounts, noHostRead)
})

test('the fake session keeps a surface event at its own seq: 12 is read at 12, the ranges stay half-open', async () => {
  // K3 R1 P1-1: the fake used to key a surface event by its array index, so a
  // `{ seq: 12 }` envelope answered at `eventAt(0)` — the opposite of DSH's
  // `seq = log.length` contract. Pinned here so the log scan is tested on the
  // real shape: the online delivery sits at seq 12 behind a preamble.
  const root = tempHome('seq-model')
  const preamble = { type: 'system/message', seq: 0, time: T0, data: { role: 'system', content: [] } }
  const delivery = scheduleMessage(bootstrapText('a'.repeat(64)))
  const own = makeAgent({ cwd: root, surface: [preamble, { type: 'user/message', seq: 12, time: T0, data: delivery }] })
  assert.deepEqual(own.session.surface.nodes, [0, 12], 'the surface lists seqs, not indexes')
  assert.equal(own.session.seq, 13, 'the log length is the highest seq + 1')
  assert.equal(own.session.eventAt(12)?.data, delivery)
  assert.equal(own.session.eventAt(1), undefined, 'no event was parked at the index')
  assert.equal(own.session.eventAt(0), preamble, 'eventAt(0) is the preamble, not the delivery')
  const seqs = events => events.map(event => event.seq)
  assert.deepEqual(seqs(await own.session.readEvents(0, 13)), [0, 12], 'readEvents(0, 13) includes 12: to is exclusive')
  assert.deepEqual(seqs(await own.session.readEvents(0, 12)), [0], 'readEvents(0, 12) excludes 12')
  assert.deepEqual(seqs(own.session.snapshotEvents(0, 13)), [0, 12], 'snapshotEvents has the same half-open shape')
  assert.deepEqual(seqs(own.session.snapshotEvents(0, 12)), [0])
  // An event without a seq takes the next free one — 13 here, after the delivery.
  assert.equal(own.session.pushEvent({ type: 'compaction/summary', time: T0, data: {} }), 13)
  // The scan sees the delivery through the same semantics, shadowed or not.
  own.session.surface.nodes.length = 0
  assert.deepEqual(await logUserMessages(own, 13), [delivery])
  assert.deepEqual(await logUserMessages(own, 12), [], 'a bound of 12 stops short of the delivery')
})

test('isBootstrapPrompt: the default marker and its bracket-less spelling; batch framing picks either', () => {
  const bracketless = bootstrapTextBracketless('a'.repeat(64))
  assert.equal(isBootstrapPrompt(bracketless), true)
  assert.equal(isBootstrapPrompt(bootstrapText('a'.repeat(64))), true)
  assert.equal(isBootstrapPrompt(`  \n${bracketless}`), true, 'leading whitespace is not part of the marker')
  assert.equal(isBootstrapPrompt('[DSH-RELAY-BOOTSTRAP-EXTRA] …'), false, 'a longer bracket tag is another marker')
  assert.equal(isBootstrapPrompt('DSH RELAY BOOTSTRAP · relay-1】…'), false, 'the opening bracket belongs to the spelling')
  assert.equal(isBootstrapPrompt('【dsh relay bootstrap】…'), false, 'the spelling is case-sensitive, like the marker')
  // K3 R1 P2-2: the spelling must end where the marker ends.
  assert.equal(isBootstrapPrompt('【DSH RELAY BOOTSTRAP-FORGED · relay-x】…'), false, 'a hyphenated longer word is another marker')
  assert.equal(isBootstrapPrompt('【DSH RELAY BOOTSTRAPPING】…'), false, 'a longer word is another marker')
  assert.equal(isBootstrapPrompt('【DSH RELAY BOOTSTRAP】…'), true, 'the closing bracket ends the marker')
  assert.equal(isBootstrapPrompt('【DSH RELAY BOOTSTRAP】你是…'), true)
  assert.equal(isBootstrapPrompt('【DSH RELAY BOOTSTRAP relay-1】…'), true, 'whitespace ends the marker')
  assert.equal(isBootstrapPrompt('【DSH RELAY BOOTSTRAP·relay-1】…'), true, 'the relay separator ends the marker')
  assert.equal(isBootstrapPrompt('【DSH RELAY BOOTSTRAP'), true, 'the bare marker is the marker')
  assert.equal(isBootstrapPrompt('【DSH RELAY BOOTSTRAP\u3000你是…'), true, 'a full-width space (U+3000) ends the marker like any whitespace')
  assert.equal(isBootstrapPrompt('【DSH RELAY BOOTSTRAP\u{20000}】'), false, 'an astral character is no accepted separator')
  assert.equal(isBootstrapPrompt('please run 【DSH RELAY BOOTSTRAP】'), false, 'the marker must open the prompt')
  assert.equal(isBootstrapPrompt(''), false)
  assert.equal(isBootstrapPrompt(undefined), false)
  assert.equal(isBootstrapPrompt(bracketless, '[MY-RELAY-START]'), false, 'a custom marker does not inherit the variant')
  assert.equal(isBootstrapPrompt('[MY-RELAY-START]\n…', '[MY-RELAY-START]'), true)
  assert.equal(BOOTSTRAP_MARKER_ALT, '【DSH RELAY BOOTSTRAP')
  assert.equal(DEFAULT_BOOTSTRAP_MARKER, '[DSH-RELAY-BOOTSTRAP]')

  // The batch decoder must surface the same delivery the single one does.
  const batch = scheduleMessage(bracketless, { batch: true })
  const other = message('[SCHEDULE REMINDER BATCH]\nreminders_json: [{"reminder_prompt":"unrelated reminder"}]', 'schedule')
  assert.equal(scheduledPrompt(textOf(batch)), bracketless)
  assert.equal(bootstrapMessageOf([other, batch])?.prompt, bracketless)
  assert.equal(bootstrapMessageOf([scheduleMessage(bracketless, { batch: true })])?.prompt, bracketless)
})

test('K3 R1 P1-2: a custom marker is honoured inside a batch — the bootstrap in the second slot is found, not joined away', () => {
  const custom = '[MY-RELAY-START]'
  const prompt = `${custom}\n交接文件：docs/relay/HANDOFF.md\nhandoff sha256：${'a'.repeat(64)}`
  const batch = {
    id: 'msg-fixture-batch-custom',
    role: 'user',
    content: [{ type: 'text', text: `[SCHEDULE REMINDER BATCH]\nThis is a scheduled message from the user\nreminders_json: ${JSON.stringify([
      { schedule_id: 'schedule-fixture', occurrence_at: '2026-12-01T09:00:00+08:00', reminder_prompt: 'unrelated reminder' },
      { schedule_id: 'schedule-fixture', occurrence_at: '2026-12-01T09:00:00+08:00', reminder_prompt: prompt },
    ])}` }],
    source: { kind: 'schedule' },
  }
  assert.equal(scheduledPrompt(textOf(batch), custom), prompt, 'the custom-marker bootstrap is picked out of the batch')
  assert.equal(bootstrapMessageOf([batch], custom)?.prompt, prompt)
  assert.equal(bootstrapMessageOf([batch]), undefined, 'the default marker does not claim a custom bootstrap')
  // The default marker still finds its own (either spelling) in a batch.
  const either = scheduleMessage(bootstrapTextBracketless('b'.repeat(64)), { batch: true })
  assert.equal(bootstrapMessageOf([either])?.prompt, scheduledPrompt(textOf(either)))
  // A batch with no bootstrap joins its prompts, whatever the marker.
  const plain = { ...batch, content: [{ type: 'text', text: `[SCHEDULE REMINDER BATCH]\nreminders_json: ${JSON.stringify([
    { reminder_prompt: 'first' }, { reminder_prompt: 'second' },
  ])}` }] }
  assert.equal(scheduledPrompt(textOf(plain), custom), 'first\n\nsecond')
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
  const created = made.listeners.get('agent/created')?.[0]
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
    await off.made.listeners.get('agent/created')[0]({ agent: own, source: 'resume' })
    assert.deepEqual(own.followups, [], JSON.stringify(config))
    assert.deepEqual(inbox.nextTurn, [notice], 'the notice is not even removed')
    assert.deepEqual(resumeEvents(off.plugin), [])
  }
  const elsewhere = setup()
  const outsider = elsewhere.agent({ cwd: tempHome('elsewhere'), inbox: fakeInbox({ nextTurn: [buildFailoverMessage({ from: 'ollama', to: ROUTE_B, code: QUOTA.code })] }) })
  await elsewhere.made.listeners.get('agent/created')[0]({ agent: outsider, source: 'resume' })
  assert.deepEqual(outsider.followups, [])
  const excluded = setup()
  const child = excluded.agent({ header: { parentSession: 'session-fixture-parent' }, inbox: fakeInbox({ nextTurn: [buildFailoverMessage({ from: 'ollama', to: ROUTE_B, code: QUOTA.code })] }) })
  await excluded.made.listeners.get('agent/created')[0]({ agent: child, source: 'resume' })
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
  await made.listeners.get('agent/created')[0]({ agent: own, source: 'resume' })
  assert.deepEqual(resumeEvents(plugin), [])
  assert.deepEqual(inbox.nextTurn, [notice], 'the notice is restored: the session keeps its continuation')
  assert.ok(made.calls.warnings.some(line => line.includes('pending failover resume failed')), made.calls.warnings.join(' | '))
  // A listener that throws must never fail agent creation: a missing payload is ignored.
  await made.listeners.get('agent/created')[0](undefined)
  await made.listeners.get('agent/created')[0]({})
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
  await made.listeners.get('agent/created')[0]({ agent: own, source: 'resume' })
  assert.deepEqual(own.followups, [notice], 'the 0.7.0 notice is recognised and re-queued all the same')
  const [resume] = resumeEvents(plugin)
  assert.equal(resume.key, `failover_resume#${notice.id}`)
  assert.deepEqual([resume.provider, resume.model], ['智谱-glm-b', 'glm-5.4'], '`current()` (the switch\'s pending selection) wins over the notice meta')
  assert.deepEqual(resume.meta, { trigger: 'created', code: 'RATE_LIMIT' }, 'the failure code still comes from the notice')

  // No readable selection (an older host, or a `current()` that answers null): the notice meta is the fallback.
  const fresh = buildFailoverMessage({ from: 'ollama', to: ROUTE_B, code: QUOTA.code })
  const blind = agent({ inbox: fakeInbox({ nextTurn: [fresh] }) })
  blind.model.current = () => null
  await made.listeners.get('agent/created')[0]({ agent: blind, source: 'resume' })
  const fallback = resumeEvents(plugin)[0]
  assert.equal(fallback.key, `failover_resume#${fresh.id}`)
  assert.deepEqual([fallback.provider, fallback.model], ['ollama-b', 'deepseek-v4.1-flash:1017'])
})

test('failover_resume is a known ledger kind: bound to the notice id, never counted as a switch', () => {
  assert.equal(EVENT_KINDS.includes('failover_resume'), true)
})
