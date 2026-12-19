/**
 * Lead command chain: the configurable lead strategy, the worker role and the
 * two read-only tools that expose them — plus `POST /probe-routes`, the
 * panel's catalog probe of the lead and worker cards.
 *
 * The catalog vocabulary is the same as the reviewers': `catalogAvailable`
 * only means the provider catalog lists the model.
 */

import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'

import { LEAD_STRATEGIES, defaultConfig } from '../src/config.js'
import { RouteDirectory, enabledRoutes, priorityOf, selectableRoutes } from '../src/lead.js'
import { RELAY_DUE_MARKER, textOf } from '../src/protocol.js'
import {
  bootstrapText, clock, demoConfig, makeAgent, makeCtx, modelInfo, mountPlugin, prepareProject, preStep, requestError,
  scheduleMessage, tempHome,
} from './helpers.mjs'

const T0 = 1_766_000_000_000
const ORIGIN = 'http://127.0.0.1:54216'

const LEAD_A = { id: 'p1/m1', provider: 'p1', model: 'm1', label: 'P1 · M1', effort: 'high', enabled: true }
const LEAD_B = { id: 'p2/m2', provider: 'p2', model: 'm2', label: 'P2 · M2', effort: 'max', enabled: true }
const WORKER_A = { id: '智谱-glm-a/glm-5.4', provider: '智谱-glm-a', model: 'glm-5.4', label: 'GLM A', enabled: true }
const WORKER_B = { id: '智谱-glm-b/glm-5.4', provider: '智谱-glm-b', model: 'glm-5.4', label: 'GLM B', enabled: true }
const CATALOG = {
  p1: [modelInfo('m1', ['low', 'high'])],
  p2: [modelInfo('m2', ['high', 'max'])],
  '智谱-glm-a': [modelInfo('glm-5.4', ['low', 'high'])],
  '智谱-glm-b': [modelInfo('glm-5.4', ['low', 'high'])],
}

function configWith({ strategy = 'inherit', lead = [LEAD_A, LEAD_B], worker = { enabled: true, effort: 'high', candidates: [WORKER_A, WORKER_B] } } = {}) {
  const base = defaultConfig()
  return { ...base, lead: { strategy, candidates: lead }, worker }
}

function setup({ models = CATALOG, config = configWith(), pressure = 100_000, surface = [], now = () => T0 } = {}) {
  const home = tempHome('lead')
  const root = join(home, 'project')
  mkdirSync(root, { recursive: true })
  const made = makeCtx({ models, pressure })
  const plugin = mountPlugin(made.ctx, demoConfig(root, { lead: config.lead, worker: config.worker }), { home, now })
  const events = surface.map(event => ({ ...event }))
  return {
    home,
    root,
    made,
    plugin,
    agent: (extra = {}) => makeAgent({ cwd: root, surface: events.map(event => ({ ...event })), ...extra }),
  }
}

/** Drive the plugin router with a fake request and response; answers the status and the parsed body. */
async function request(plugin, method, path, body) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(body)])
  req.url = path
  req.method = method
  req.headers = { host: '127.0.0.1:54216', ...(method === 'GET' ? {} : { origin: ORIGIN, 'content-type': 'application/json' }) }
  const res = {
    headersSent: false,
    status: 0,
    text: '',
    writeHead(status) { this.status = status },
    end(text) { this.text = String(text ?? ''); this.headersSent = true },
  }
  await plugin.router(req, res)
  return { status: res.status, body: JSON.parse(res.text) }
}

test('route vocabulary: order, priorities and the lock-only whitelist', () => {
  assert.deepEqual(LEAD_STRATEGIES, ['inherit', 'lock', 'availability', 'round-robin'])
  assert.deepEqual(enabledRoutes({ candidates: [{ ...LEAD_A, enabled: false }, LEAD_B] }).map(route => route.provider), ['p2'])
  assert.equal(priorityOf(0), 'A')
  assert.equal(priorityOf(25), 'Z')
  assert.equal(priorityOf(26), '27')
  // Only the first enabled candidate is selectable under lock.
  assert.deepEqual(selectableRoutes({ strategy: 'lock', candidates: [LEAD_A, LEAD_B] }).map(route => route.id), ['p1/m1'])
  assert.deepEqual(selectableRoutes({ strategy: 'availability', candidates: [LEAD_A, LEAD_B] }).map(route => route.id), ['p1/m1', 'p2/m2'])
  assert.deepEqual(selectableRoutes({ strategy: 'lock', candidates: [{ ...LEAD_A, enabled: false }, LEAD_B] }).map(route => route.id), ['p2/m2'], 'lock means the first enabled one')
})

test('selectLead: inherit never selects, lock takes the first enabled, availability probes', async () => {
  const directory = new RouteDirectory({ listModels: async provider => CATALOG[provider], now: () => T0 })
  const inherit = await directory.selectLead({ strategy: 'inherit', candidates: [LEAD_A] })
  assert.equal(inherit.ok, true)
  assert.equal(inherit.candidate, null)

  const lock = await directory.selectLead({ strategy: 'lock', candidates: [{ ...LEAD_A, enabled: false }, LEAD_B] })
  assert.equal(lock.candidate.provider, 'p2', 'lock skips a disabled route')

  // p1 is not listed by its provider: availability moves on to p2.
  const partial = new RouteDirectory({ listModels: async provider => (provider === 'p1' ? [] : CATALOG[provider]), now: () => T0 })
  const availability = await partial.selectLead({ strategy: 'availability', candidates: [LEAD_A, LEAD_B] })
  assert.equal(availability.candidate.provider, 'p2')
  assert.equal(availability.reason, 'first-enabled-candidate-present-in-provider-catalog')
  const blocked = await partial.selectLead({ strategy: 'availability', candidates: [LEAD_A] })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'no-lead-present-in-provider-catalog')

  // Round-robin starts at the rotating index and wraps to the first listed one.
  const rotate = new RouteDirectory({ listModels: async provider => CATALOG[provider], now: () => T0 })
  const first = await rotate.selectLead({ strategy: 'round-robin', candidates: [LEAD_A, LEAD_B] }, { rotation: 0 })
  const second = await rotate.selectLead({ strategy: 'round-robin', candidates: [LEAD_A, LEAD_B] }, { rotation: 1 })
  const third = await rotate.selectLead({ strategy: 'round-robin', candidates: [LEAD_A, LEAD_B] }, { rotation: 2 })
  assert.deepEqual([first.candidate.provider, second.candidate.provider, third.candidate.provider], ['p1', 'p2', 'p1'])
})

test('pickWorker: ordered accounts, catalog-checked, honours the effort', async () => {
  const directory = new RouteDirectory({ listModels: async provider => CATALOG[provider], now: () => T0 })
  const picked = await directory.pickWorker({ enabled: true, effort: 'high', candidates: [WORKER_A, WORKER_B] })
  assert.equal(picked.ok, true)
  assert.equal(picked.candidate.provider, '智谱-glm-a', 'the first listed account wins')
  const disabled = await directory.pickWorker({ enabled: false, effort: 'high', candidates: [WORKER_A] })
  assert.equal(disabled.ok, false)
  assert.equal(disabled.reason, 'worker-disabled')
  const unsupported = await directory.pickWorker({ enabled: true, effort: 'off', candidates: [WORKER_A] })
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.reason, 'effort-not-supported')
})

test('relay_status reports the configured chain and the worker role', async () => {
  const { made, agent } = setup()
  const status = await made.tools.get('relay_status').execute({}, { agent: agent() })
  assert.equal(status.ok, true)
  assert.equal(status.lead.strategy, 'inherit')
  assert.equal(status.lead.autoSelect, false)
  assert.deepEqual(status.lead.candidates.map(route => route.priority), ['A', 'B'])
  assert.deepEqual(status.lead.candidates.map(route => `${route.provider}/${route.model}@${route.effort}`), ['p1/m1@high', 'p2/m2@max'])
  assert.deepEqual(status.routes.map(route => route.provider), ['p1', 'p2'], 'routes mirrors the chain for older callers')
  assert.equal(status.worker.enabled, true)
  assert.deepEqual(status.worker.candidates.map(route => route.provider), ['智谱-glm-a', '智谱-glm-b'])
  assert.equal(status.currentRouteAllowed, false, 'the fake session runs ollama, which is not in this chain')
})

test('relay_lead exposes the strategy, the pick and the worker', async () => {
  const { made, agent } = setup({ config: configWith({ strategy: 'availability' }) })
  const tool = made.tools.get('relay_lead')
  assert.deepEqual(Object.keys(tool.parameters.properties), ['probe'])
  const view = await tool.execute({}, { agent: agent() })
  assert.equal(view.ok, true)
  assert.equal(view.strategy, 'availability')
  assert.equal(view.autoSelect, true)
  assert.equal(view.selected.provider, 'p1')
  assert.ok(view.candidates.every(candidate => candidate.catalogAvailable === true))
  assert.match(view.semantics, /NOT probed/)
  assert.equal(view.worker.enabled, true)
  assert.match(view.next, /next model step/)
})

test('relay_worker lists and picks a catalog-visible account', async () => {
  const models = { ...CATALOG, '智谱-glm-a': [] }
  const { made } = setup({ models, config: configWith() })
  const tool = made.tools.get('relay_worker')
  assert.deepEqual(Object.keys(tool.parameters.properties), ['action'])
  const list = await tool.execute({}, {})
  assert.equal(list.action, 'list')
  assert.equal(list.candidates.length, 2)
  assert.equal(list.candidates[0].catalogAvailable, false)
  const pick = await tool.execute({ action: 'pick' }, {})
  assert.equal(pick.ok, true)
  assert.equal(pick.candidate.provider, '智谱-glm-b', 'the first account without a catalog listing is skipped')
  assert.equal(pick.candidate.effort, 'high')
  assert.match(pick.next, /Create the implementation subagent/)
  assert.equal((await tool.execute({ action: 'export' }, {})).ok, false)
})

test('POST /probe-routes describes the lead and worker drafts, unsaved routes included, and never persists', async () => {
  const models = { ...CATALOG }
  const ticker = clock(T0)
  const { made, plugin } = setup({ models, config: configWith({ strategy: 'availability' }), now: ticker.fn })
  const probe = payload => request(plugin, 'POST', '/api/dsh-session-relay/probe-routes', JSON.stringify(payload))
  /** id, enabled and the catalog facts of a described block. */
  const facts = block => block.candidates.map(candidate => [candidate.id, candidate.enabled, candidate.catalogAvailable, candidate.catalogState, candidate.effortSupported])

  // A draft lead chain: an unsaved route without an adapter, a disabled route
  // (probed like any other so its row can be described) and a wrong effort.
  const draftLead = {
    strategy: 'lock',
    candidates: [
      { id: 'p9/m9', provider: 'p9', model: 'm9', label: 'P9 · M9', effort: 'max', enabled: true },
      { ...LEAD_A, enabled: false },
      { ...LEAD_B, effort: 'low' },
    ],
  }
  const lead = await probe({ force: true, lead: draftLead })
  assert.equal(lead.status, 200)
  assert.deepEqual([lead.body.ok, lead.body.source, lead.body.probed, lead.body.probedAt], [true, 'draft', false, T0])
  assert.match(lead.body.semantics, /NOT probed/, 'the same catalog-only sentence as relay_lead / relay_worker')
  assert.equal(lead.body.worker, undefined, 'only the supplied block is described')
  assert.equal(lead.body.lead.strategy, 'lock', 'the draft strategy, not the saved one')
  assert.deepEqual(facts(lead.body.lead), [
    ['p9/m9', true, false, 'provider-error', null],
    ['p1/m1', false, true, 'listed', true],
    ['p2/m2', true, true, 'listed', false],
  ], 'm2 declares high / max, so the drafted low effort is not supported')
  assert.deepEqual(lead.body.lead.candidates[2].efforts, ['high', 'max'])
  assert.deepEqual([...new Set(made.calls.listModels)].sort(), ['p1', 'p2', 'p9'], 'a lead-only probe reads only the lead providers')

  // A draft worker block: the shared effort is what the catalog is asked about.
  const draftWorker = { enabled: true, effort: 'max', candidates: [{ id: 'x/y', provider: 'x', model: 'y', label: 'X · Y', enabled: true }, WORKER_A] }
  made.calls.listModels.length = 0
  const worker = await probe({ worker: draftWorker })
  assert.deepEqual([worker.body.source, worker.body.lead], ['draft', undefined])
  assert.deepEqual([worker.body.worker.enabled, worker.body.worker.effort], [true, 'max'])
  assert.deepEqual(facts(worker.body.worker), [
    ['x/y', true, false, 'provider-error', null],
    // glm-5.4 declares low / high only: listed, but not with the configured effort.
    ['智谱-glm-a/glm-5.4', true, true, 'listed', false],
  ])
  assert.deepEqual([...new Set(made.calls.listModels)].sort(), ['x', '智谱-glm-a'], 'a worker-only probe reads only the worker providers')

  // Both blocks at once answer both.
  const both = await probe({ lead: draftLead, worker: draftWorker })
  assert.equal(both.body.source, 'draft')
  assert.deepEqual([Object.keys(both.body.lead), Object.keys(both.body.worker)], [['strategy', 'candidates'], ['enabled', 'effort', 'candidates']])

  // Read-only: the saved blocks are still the ones the plugin mounted with.
  const saved = (await request(plugin, 'GET', '/api/dsh-session-relay/config')).body.config
  assert.equal(saved.lead.strategy, 'availability')
  assert.deepEqual(saved.lead.candidates.map(route => [route.id, route.enabled, route.effort]), [['p1/m1', true, 'high'], ['p2/m2', true, 'max']])
  assert.deepEqual([saved.worker.enabled, saved.worker.effort, saved.worker.candidates.map(route => route.id)], [true, 'high', ['智谱-glm-a/glm-5.4', '智谱-glm-b/glm-5.4']])

  // An empty body describes the saved lead and worker.
  const empty = await probe({})
  assert.deepEqual([empty.status, empty.body.source, empty.body.lead.strategy, empty.body.worker.effort], [200, 'saved', 'availability', 'high'])
  assert.deepEqual(facts(empty.body.lead).map(fact => fact.slice(0, 4)), [['p1/m1', true, true, 'listed'], ['p2/m2', true, true, 'listed']])
  assert.deepEqual(facts(empty.body.worker).map(fact => fact.slice(0, 4)), [['智谱-glm-a/glm-5.4', true, true, 'listed'], ['智谱-glm-b/glm-5.4', true, true, 'listed']])

  // `force` bypasses the 60 s cache; without it the earlier answer stands.
  models.p2 = []
  const cached = await probe({ lead: draftLead })
  assert.equal(cached.body.lead.candidates[2].catalogAvailable, true, 'inside the cache window nothing is re-read')
  const forced = await probe({ force: true, lead: draftLead })
  assert.deepEqual(facts(forced.body.lead)[2].slice(2, 4), [false, 'model-missing'], 'force re-reads the catalogs')

  // A malformed block is a 400 `invalid_routes` naming the block's first
  // error, and it reads no catalog.
  const reads = made.calls.listModelsCalls
  for (const [payload, message] of [
    [{ lead: 'nope' }, /lead must be an object/],
    [{ lead: { strategy: 'lottery' } }, /lead\.strategy must be one of/],
    [{ lead: { candidates: [] } }, /lead\.candidates must contain 1 to 8 entries/],
    [{ lead: { candidates: [{ provider: 'p1', model: 'm1', effort: 'ultra' }] } }, /lead\.candidates\[0\]\.effort must be one of/],
    [{ worker: { effort: 'ultra' } }, /worker\.effort must be one of/],
    [{ worker: { candidates: [{ provider: 'bad provider!', model: 'm' }] } }, /worker\.candidates\[0\]\.provider must match/],
    [{ lead: draftLead, worker: 'nope' }, /worker must be an object/],
  ]) {
    const refused = await probe(payload)
    assert.equal(refused.status, 400, JSON.stringify(payload))
    assert.equal(refused.body.ok, undefined)
    assert.deepEqual([refused.body.error.code, Object.keys(refused.body.error).sort()], ['invalid_routes', ['code', 'details', 'message']])
    assert.match(refused.body.error.message, message)
  }
  assert.equal(made.calls.listModelsCalls, reads, 'a refused probe reads no catalog')
  assert.equal((await request(plugin, 'GET', '/api/dsh-session-relay/probe-routes')).status, 405, 'reads are not a route')
})

test('the relay_due notice names the worker and its effort', async () => {
  const { made, agent } = setup({ pressure: 500_000 })
  const decision = await preStep(made, { agent: agent() })
  const text = decision.messages.map(item => textOf(item)).find(item => item.includes(RELAY_DUE_MARKER))
  assert.ok(text, 'the relay notice is injected')
  assert.match(text, /分工（Lead 指挥链）：主力实现交给干活子代理 GLM A（智谱-glm-a\/glm-5\.4，effort=high）/)
  assert.match(text, /先调 relay_worker\(action=pick\) 选定本次账号/)
  // The worker line disappears when the role is disabled.
  const disabled = setup({ pressure: 500_000, config: configWith({ worker: { enabled: false, effort: 'high', candidates: [WORKER_A] } }) })
  const second = (await preStep(disabled.made, { agent: disabled.agent() })).messages.map(item => textOf(item)).find(item => item.includes(RELAY_DUE_MARKER))
  assert.doesNotMatch(second, /分工（Lead 指挥链）/)
})

test('lock selects the pinned route on the first step and relay_route refuses the rest', async () => {
  const { made, agent } = setup({ config: configWith({ strategy: 'lock' }) })
  const own = agent()
  await preStep(made, { agent: own })
  assert.deepEqual(own.selections.at(-1), { provider: 'p1', model: 'm1', reasoningEffort: 'high' }, 'the first enabled candidate is pinned')
  await preStep(made, { agent: own, turn: 2 })
  assert.equal(own.selections.length, 1, 'selection happens at most once per session')

  const route = made.tools.get('relay_route')
  const locked = await route.execute({ provider: 'p1', model: 'm1' }, { agent: own })
  assert.equal(locked.ok, true)
  const refused = await route.execute({ provider: 'p2', model: 'm2' }, { agent: own })
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /locked/)
  const wrongEffort = await route.execute({ provider: 'p1', model: 'm1', reasoningEffort: 'max' }, { agent: own })
  assert.equal(wrongEffort.ok, false)
  assert.equal(wrongEffort.allowedEffort, 'high')
})

test('every route change outside a failure is a route_switch ledger row: the first-step selection, a relay_route switch, and the refusals', async () => {
  const switches = plugin => plugin.stats.recent({ limit: 100, kind: 'route_switch' })
  // lock: the first step moves the session from its default model to the pinned candidate (one auto row);
  // the refused jump is recorded as an attempt and does not count as a switch.
  const locked = setup({ config: configWith({ strategy: 'lock' }) })
  const own = locked.agent()
  await preStep(locked.made, { agent: own })
  assert.deepEqual(switches(locked.plugin).map(event => [event.meta.source, event.from, event.to, event.meta.reason]), [
    ['auto', 'ollama', { provider: 'p1', model: 'm1', priority: 'A' }, 'lock:locked-to-first-enabled-candidate'],
  ])
  const route = locked.made.tools.get('relay_route')
  await route.execute({ provider: 'p2', model: 'm2' }, { agent: own })
  await route.execute({ provider: 'p1', model: 'm1' }, { agent: own })
  // `recent()` lists newest first.
  assert.deepEqual(switches(locked.plugin).map(event => [event.meta.source, event.meta.refused ?? null, event.provider, event.model, event.to ?? null]), [
    ['tool', 'locked', 'p2', 'm2', null],
    ['auto', null, 'p1', 'm1', { provider: 'p1', model: 'm1', priority: 'A' }],
  ], 're-affirming the route the session is on is not a switch')
  assert.equal(locked.plugin.stats.session(own.session.id).routeSwitches, 1, 'the refusal does not count')
  assert.equal(locked.plugin.stats.session(own.session.id).failovers, 0)
  assert.equal(switches(locked.plugin)[0].workspaceId, 'demo', 'the workspace rule that matched the session')
  assert.equal(switches(locked.plugin)[0].cwd, locked.root)

  // availability: the session already sits on the first candidate, so the first step changes nothing;
  // a voluntary relay_route call is the switch the ledger must explain (0.7.5 online: session d1faa8bb).
  const open = setup({ config: configWith({ strategy: 'availability' }) })
  const session = open.agent({ selected: [{ provider: 'p1', model: 'm1', reasoningEffort: 'high' }] })
  await preStep(open.made, { agent: session })
  assert.deepEqual(switches(open.plugin), [], 'no change, no row')
  const free = open.made.tools.get('relay_route')
  const applied = await free.execute({ provider: 'p2', model: 'm2', reasoningEffort: 'max' }, { agent: session })
  assert.equal(applied.ok, true)
  await free.execute({ provider: 'p2', model: 'm2', reasoningEffort: 'max' }, { agent: session })
  const wrongEffort = await free.execute({ provider: 'p2', model: 'm2', reasoningEffort: 'high' }, { agent: session })
  assert.equal(wrongEffort.ok, false)
  const offChain = await free.execute({ provider: 'p3', model: 'm3' }, { agent: session })
  assert.equal(offChain.ok, false)
  assert.deepEqual(switches(open.plugin).map(event => [event.meta.source, event.meta.refused ?? null, event.from ?? null, event.to ?? null, event.meta.fromModel ?? null, event.meta.effort ?? null]), [
    ['tool', 'not-in-chain', null, null, 'm2', null],
    ['tool', 'effort', null, null, 'm2', null],
    ['tool', null, 'p1', { provider: 'p2', model: 'm2', priority: 'B' }, 'm1', 'max'],
  ])
  assert.equal(open.plugin.stats.session(session.session.id).routeSwitches, 1)
  assert.equal(switches(open.plugin)[0].provider, 'p3', 'an off-chain request names the route asked for')
  assert.equal(switches(open.plugin)[0].model, 'm3')
  // A provider the host does not list is refused before the selection and recorded like any other refusal.
  const gone = setup({ models: { p1: CATALOG.p1 }, config: configWith({ strategy: 'availability' }) })
  const agent = gone.agent({ selected: [{ provider: 'p1', model: 'm1', reasoningEffort: 'high' }] })
  const missing = await gone.made.tools.get('relay_route').execute({ provider: 'p2', model: 'm2' }, { agent })
  assert.equal(missing.ok, false)
  assert.equal(switches(gone.plugin).at(-1)?.meta.refused, 'unregistered')
  assert.equal(agent.selections.length, 1, 'nothing was selected')
  // Off the workspace nothing is tracked.
  const other = setup({ config: configWith({ strategy: 'availability' }) })
  const stranger = other.agent({ cwd: '/elsewhere', selected: [{ provider: 'p1', model: 'm1', reasoningEffort: 'high' }] })
  assert.equal((await other.made.tools.get('relay_route').execute({ provider: 'p2', model: 'm2' }, { agent: stranger })).ok, true)
  assert.deepEqual(switches(other.plugin), [])
})

test('K3 P1-1: concurrent relay_route calls each record only the change they really made', async () => {
  const { made, plugin, agent } = setup({ config: configWith({ strategy: 'availability' }) })
  const session = agent({ selected: [{ provider: 'p1', model: 'm1', reasoningEffort: 'high' }] })
  // The catalog check awaits, so both calls of a pair are in flight together.
  const listed = made.ctx.llm.listModels
  made.ctx.llm.listModels = async provider => {
    await new Promise(resolve => setImmediate(resolve))
    return listed(provider)
  }
  const route = made.tools.get('relay_route')
  const rows = () => plugin.stats.recent({ limit: 100, kind: 'route_switch' }).map(event => [event.from, event.to?.provider ?? null, event.meta.refused ?? null])
  const TO_A = { provider: 'p1', model: 'm1', reasoningEffort: 'high' }
  const TO_B = { provider: 'p2', model: 'm2', reasoningEffort: 'max' }
  // The same target twice from A: the second call only re-affirms B — one row, not two identical A → B.
  assert.deepEqual((await Promise.all([route.execute(TO_B, { agent: session }), route.execute(TO_B, { agent: session })])).map(result => result.ok), [true, true])
  assert.deepEqual(rows(), [['p1', 'p2', null]])
  // Opposite targets from B: B → A then A → B — the second call must not report a stale "A → B" nor go unrecorded.
  assert.deepEqual((await Promise.all([route.execute(TO_A, { agent: session }), route.execute(TO_B, { agent: session })])).map(result => result.ok), [true, true])
  assert.deepEqual(rows(), [['p1', 'p2', null], ['p2', 'p1', null], ['p1', 'p2', null]])
  assert.deepEqual(session.selections.slice(-2), [TO_A, TO_B])
  assert.equal(plugin.stats.session(session.session.id).routeSwitches, 3)
})

test('K3 P1-2: nothing is recorded while the plugin is disabled, for an excluded subagent or off the workspace; the manual selection itself still happens', async () => {
  const base = configWith({ strategy: 'availability' })
  const build = (extra = {}, agentExtra = {}) => {
    const home = tempHome('lead-scope')
    const root = join(home, 'project')
    mkdirSync(root, { recursive: true })
    const made = makeCtx({ models: CATALOG })
    const plugin = mountPlugin(made.ctx, demoConfig(root, { lead: base.lead, worker: base.worker, ...extra }), { home, now: () => T0 })
    const own = makeAgent({ cwd: root, selected: [{ provider: 'p1', model: 'm1', reasoningEffort: 'high' }], ...agentExtra })
    return { made, plugin, own }
  }
  const rows = plugin => plugin.stats.recent({ limit: 100, kind: 'route_switch' })
  const TO_B = { provider: 'p2', model: 'm2', reasoningEffort: 'max' }
  const TO_A = { provider: 'p1', model: 'm1', reasoningEffort: 'high' }

  const off = build({ enabled: false })
  assert.equal((await off.made.tools.get('relay_route').execute(TO_B, { agent: off.own })).ok, true, 'the tool keeps working while the plugin is disabled')
  assert.deepEqual(rows(off.plugin), [], 'but the disabled plugin records no live activity')

  const child = build({}, { header: { origin: 'subagent' } })
  assert.equal((await child.made.tools.get('relay_route').execute(TO_B, { agent: child.own })).ok, true)
  assert.deepEqual(rows(child.plugin), [], 'an excluded subagent gets no row')
  assert.equal(child.plugin.stats.session(child.own.session.id), undefined, 'and no session index entry')
  const lockedChild = build({ lead: configWith({ strategy: 'lock' }).lead }, { header: { origin: 'subagent' } })
  assert.equal((await lockedChild.made.tools.get('relay_route').execute(TO_B, { agent: lockedChild.own })).ok, false)
  assert.deepEqual(rows(lockedChild.plugin), [], 'a refusal follows the same scope')
  const kept = build({ excludeSubagents: false }, { header: { origin: 'subagent' } })
  await kept.made.tools.get('relay_route').execute(TO_B, { agent: kept.own })
  assert.deepEqual(rows(kept.plugin).map(event => [event.from, event.to.provider]), [['p1', 'p2']], 'a subagent the user kept is tracked like any session')

  // `autoFailover` governs failures only: a manual switch is still a route change of the ledger's concern.
  const manual = build({ autoFailover: false })
  await manual.made.tools.get('relay_route').execute(TO_B, { agent: manual.own })
  assert.deepEqual(rows(manual.plugin).map(event => [event.from, event.to.provider]), [['p1', 'p2']])
  // A ledger that throws does not undo the selection; the warning names the loss.
  manual.plugin.stats.append = () => {
    throw new Error('ledger down')
  }
  assert.equal((await manual.made.tools.get('relay_route').execute(TO_A, { agent: manual.own })).ok, true)
  assert.deepEqual(manual.own.selections.at(-1), TO_A)
  assert.equal(manual.made.calls.warnings.filter(line => line.includes('route switch could not be recorded')).length, 1)
})

test('round-robin spreads consecutive sessions across the chain', async () => {
  const { made, agent } = setup({ config: configWith({ strategy: 'round-robin' }) })
  const first = agent({ id: 'session-lead-1' })
  const second = agent({ id: 'session-lead-2' })
  await preStep(made, { agent: first })
  await preStep(made, { agent: second })
  assert.equal(first.selections.at(-1).provider, 'p1')
  assert.equal(second.selections.at(-1).provider, 'p2')
})

test('inherit never touches the session model', async () => {
  const { made, agent } = setup()
  const own = agent()
  await preStep(made, { agent: own })
  assert.equal(own.selections.length, 0)
})

test('a failed lead selection is attempted once per session, not once per step', async () => {
  const ticker = clock(T0)
  // No provider lists its model: availability can never select.
  const { made, agent } = setup({ models: { p1: [], p2: [] }, config: configWith({ strategy: 'availability' }), now: ticker.fn })
  const own = agent()
  await preStep(made, { agent: own })
  assert.equal(made.calls.listModelsCalls, 2, 'the first step probes each provider once')
  assert.equal(made.calls.warnings.filter(line => line.includes('selected no route')).length, 1)
  ticker.tick(61_000) // beyond the 60 s catalog cache
  await preStep(made, { agent: own, turn: 2 })
  assert.equal(made.calls.listModelsCalls, 2, 'a later step does not re-probe despite the expired cache')
  assert.equal(own.selections.length, 0)
  assert.equal(made.calls.warnings.filter(line => line.includes('selected no route')).length, 1, 'and does not warn twice')
})

test('a refused selection is not retried and does not consume a round-robin slot per step', async () => {
  const { made, agent } = setup({ config: configWith({ strategy: 'round-robin' }) })
  const refused = agent({ id: 'session-lead-refused' })
  let attempts = 0
  refused.model.select = () => {
    attempts += 1
    throw new Error('session is closing')
  }
  await preStep(made, { agent: refused })
  await preStep(made, { agent: refused, turn: 2 })
  assert.equal(attempts, 1, 'the refused selection is not retried on the next step')
  assert.equal(refused.selections.length, 0)
  const next = agent({ id: 'session-lead-next' })
  await preStep(made, { agent: next })
  assert.equal(next.selections.at(-1).provider, 'p2', 'the failed session consumed exactly one round-robin slot')
})

test('a configured chain drives failover: p1 → p2', async () => {
  const home = tempHome('lead-failover')
  const root = join(home, 'project')
  mkdirSync(root, { recursive: true })
  const digest = prepareProject(root)
  const made = makeCtx({ models: CATALOG })
  const plugin = mountPlugin(made.ctx, demoConfig(root, { lead: configWith().lead, worker: configWith().worker }), { home, now: () => T0 })
  const own = makeAgent({
    cwd: root,
    id: 'session-lead-failover',
    surface: [{ type: 'user/message', seq: 1, time: T0, data: scheduleMessage(bootstrapText(digest)) }],
  })
  await requestError(made, { agent: own, provider: 'p1', failure: { code: 'QUOTA', message: 'quota' }, next: async () => ({ kind: 'delegate' }) })
  assert.deepEqual(own.selections.at(-1), { provider: 'p2', model: 'm2', reasoningEffort: 'max' })
  plugin.dispose()
})
