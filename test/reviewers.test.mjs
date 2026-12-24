/**
 * Reviewer directory (docs/PLAN.md §8): the two selection strategies, the
 * provider-catalog cache, the "nobody is registered" outcome, the effort
 * vocabulary checked against the catalog, the strict `catalogAvailable` /
 * `probed` semantics — and the rule that nothing this plugin emits may call a
 * candidate "available" or "verified".
 *
 * Vocabulary used throughout: `catalogAvailable` only means that
 * `ctx.llm.listModels(provider)` lists the model. Nothing here probes quota,
 * credentials or the reasoning tier, so `probed` is always false.
 */

import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'

import { validateConfig } from '../src/config.js'
import { RELAY_DUE_MARKER } from '../src/protocol.js'
import {
  CATALOG_CACHE_MS, PICK_NOTE, SEMANTICS, ReviewerDirectory, checkReviewerChain, effortsOf, enabledChainLabel, modelEntriesOf, normalizeEffort, parseReviewerName, resolveReviewer,
} from '../src/reviewers.js'
import { clock, demoConfig, makeAgent, makeCtx, modelInfo, mountPlugin, preStep, tempHome } from './helpers.mjs'

const T0 = 1_766_000_000_000
const ORIGIN = 'http://127.0.0.1:54216'
const CANDIDATES = [
  { id: 'kimi-a/k3.1-pro', provider: 'kimi-a', model: 'k3.1-pro', label: 'Kimi A · K3.1 Pro', enabled: true },
  { id: 'kimi-b/k3.1-pro', provider: 'kimi-b', model: 'k3.1-pro', label: 'Kimi B · K3.1 Pro', enabled: true },
  { id: 'kimi-c/k3.1-pro', provider: 'kimi-c', model: 'k3.1-pro', label: 'Kimi C · K3.1 Pro', enabled: true },
]

/** A `reviewers` config block; `enabled` maps provider → enabled flag. */
function reviewers({ strategy = 'first-available', effort = 'high', enabled = {}, candidates } = {}) {
  return {
    strategy,
    effort,
    candidates: (candidates ?? CANDIDATES).map(candidate => ({ ...candidate, enabled: enabled[candidate.provider] ?? candidate.enabled })),
  }
}

/** A directory over fictional catalogs; `models[provider]` may be a value or a function. */
function directory(models, { cacheMs, providers = [] } = {}) {
  const time = clock(T0)
  const calls = []
  const dir = new ReviewerDirectory({
    now: time.fn,
    cacheMs,
    listModels: async (provider) => {
      calls.push(provider)
      const answer = models[provider]
      if (answer === undefined) throw new Error(`no adapter for ${provider}`)
      return typeof answer === 'function' ? answer() : answer
    },
    listProviders: () => providers,
  })
  return { dir, time, calls }
}

/** A mounted plugin with one `path` workspace and the given reviewer block. */
function setup({ reviewers: block, models = {}, providers = [] } = {}) {
  const home = tempHome('reviewers')
  const workspace = join(home, 'ws')
  mkdirSync(workspace, { recursive: true })
  const made = makeCtx({ pressure: 460_000, models, providers })
  const plugin = mountPlugin(made.ctx, demoConfig(workspace, { reviewers: block ?? reviewers() }), { home })
  return { made, plugin, workspace, agent: (extra) => makeAgent({ cwd: workspace, ...extra }) }
}

/** Drive the plugin router with a fake request and response. */
async function request(plugin, method, path, body, headers = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(body)])
  req.url = path
  req.method = method
  req.headers = { host: '127.0.0.1:54216', ...(method === 'GET' ? {} : { origin: ORIGIN, 'content-type': 'application/json' }), ...headers }
  const res = {
    headersSent: false,
    status: 0,
    text: '',
    writeHead(status) { this.status = status },
    end(text) { this.text = String(text ?? ''); this.headersSent = true },
  }
  await plugin.router(req, res)
  return JSON.parse(res.text)
}

const textOf = target => target.content.filter(block => block.type === 'text').map(block => block.text).join('\n')

/**
 * The plugin's own names of the concepts contain the English words
 * (`first-available`, `catalogAvailable`); everything left after removing
 * them must not claim availability or verification.
 */
function claims(value) {
  const text = JSON.stringify(value) ?? ''
  const rest = text.replaceAll('first-available', '').replaceAll('catalogAvailable', '').replaceAll('"available"', '')
  return /已验证|可用|\bavailable\b|\bverified\b/i.test(rest)
}

test('first-available picks the first enabled candidate that the provider catalog lists', async () => {
  const { dir, calls } = directory({
    'kimi-a': [modelInfo('some-other-model')],
    'kimi-b': [modelInfo('k3.1-pro', ['low', 'high'])],
    'kimi-c': () => { throw new Error('no credentials') },
  })
  const result = await dir.pick(reviewers())
  assert.equal(result.ok, true)
  assert.equal(result.probed, false)
  assert.equal(result.semantics, SEMANTICS)
  assert.equal(result.strategy, 'first-available')
  assert.equal(result.effort, 'high')
  assert.equal(result.catalogAvailable, true)
  assert.equal(result.reason, 'first-enabled-candidate-present-in-provider-catalog')
  assert.equal(result.note, PICK_NOTE)
  assert.equal(result.candidate.provider, 'kimi-b', 'a is listed but without this model, c has no readable catalog')
  assert.deepEqual(
    result.candidates.map(candidate => [candidate.id, candidate.catalogAvailable, candidate.catalogState]),
    [['kimi-a/k3.1-pro', false, 'model-missing'], ['kimi-b/k3.1-pro', true, 'listed'], ['kimi-c/k3.1-pro', false, 'provider-error']],
    'every candidate carries what the catalog proved about it',
  )
  assert.deepEqual(calls.sort(), ['kimi-a', 'kimi-b', 'kimi-c'], 'each candidate provider is read exactly once')

  // In candidate order when every catalog lists its model.
  const full = directory(Object.fromEntries(['kimi-a', 'kimi-b', 'kimi-c'].map(provider => [provider, [modelInfo('k3.1-pro')]])))
  assert.equal((await full.dir.pick(reviewers())).candidate.provider, 'kimi-a')
  assert.equal((await full.dir.pick(reviewers({ candidates: [...CANDIDATES].reverse() }))).candidate.provider, 'kimi-c', 'the configured order is the chain order')

  // A disabled candidate is never picked, even when it is listed first.
  const only = directory(Object.fromEntries(['kimi-a', 'kimi-b', 'kimi-c'].map(provider => [provider, [modelInfo('k3.1-pro')]])))
  const result2 = await only.dir.pick(reviewers({ enabled: { 'kimi-a': false, 'kimi-c': false } }))
  assert.equal(result2.candidate.provider, 'kimi-b')
  assert.deepEqual(result2.candidates.map(candidate => candidate.enabled), [false, true, false])
})

test('priority takes the first enabled candidate and never consults the catalog', async () => {
  const { dir, calls } = directory({ 'kimi-a': () => { throw new Error('must not be called') } })
  const result = await dir.pick(reviewers({ strategy: 'priority' }))
  assert.equal(result.ok, true)
  assert.equal(result.probed, false)
  assert.equal(result.strategy, 'priority')
  assert.equal(result.catalogAvailable, null, 'nothing was probed, so nothing is claimed')
  assert.equal(result.reason, 'first-enabled-candidate-by-priority')
  assert.equal(result.note, PICK_NOTE)
  assert.equal(result.candidate.provider, 'kimi-a')
  assert.deepEqual(calls, [], 'no provider is contacted')
  assert.ok(result.candidates.every(candidate => candidate.catalogAvailable === null
    && candidate.catalogState === 'not-probed' && candidate.efforts === null && candidate.effortSupported === null))

  const skipped = await dir.pick(reviewers({ strategy: 'priority', enabled: { 'kimi-a': false } }))
  assert.equal(skipped.candidate.provider, 'kimi-b', 'a disabled candidate is skipped')
  assert.equal(skipped.catalogAvailable, null)
  assert.deepEqual(calls, [])

  const none = await dir.pick(reviewers({ strategy: 'priority', enabled: { 'kimi-a': false, 'kimi-b': false, 'kimi-c': false } }))
  assert.deepEqual([none.ok, none.reason, none.catalogAvailable, none.probed], [false, 'no-reviewer-enabled', null, false])
  assert.equal(none.candidate, undefined)

  // An unknown strategy value is the probing default, and `list` reports the strategy it was given.
  const listed = directory(Object.fromEntries(['kimi-a', 'kimi-b', 'kimi-c'].map(provider => [provider, [modelInfo('k3.1-pro')]])))
  assert.equal((await listed.dir.pick(reviewers({ strategy: 'lottery' }))).candidate.provider, 'kimi-a')
  assert.equal((await listed.dir.pick(reviewers({ strategy: 'lottery' }))).reason, 'first-enabled-candidate-present-in-provider-catalog')
  const listing = await dir.list(reviewers({ strategy: 'priority' }))
  assert.equal(listing.strategy, 'priority')
  assert.equal(listing.probed, false, 'a listing is not a probe of quota or credentials')
  assert.equal(listing.candidates[0].catalogAvailable, false, '…but it does read the catalog, which failed here')
})

test('nobody registered: pick says why, and no reviewer_pick is recorded', async () => {
  const { dir } = directory({ 'kimi-a': [modelInfo('other-model')] })
  const result = await dir.pick(reviewers())
  assert.deepEqual(
    [result.ok, result.reason, result.catalogAvailable, result.probed],
    [false, 'no-reviewer-registered', false, false],
  )
  assert.equal(result.candidate, undefined)
  assert.deepEqual(result.candidates.map(candidate => candidate.provider), ['kimi-a', 'kimi-b', 'kimi-c'], 'the states are still reported')
  assert.equal(claims(result), false, result.reason)
  // Without the listProviders() extra the unreadable providers are still probed: they are candidates.
  const empty = new ReviewerDirectory({ listModels: async () => [] })
  const nobody = await empty.pick(reviewers())
  assert.equal(nobody.ok, false)
  assert.equal(nobody.reason, 'no-reviewer-registered')
  const allOff = await empty.pick(reviewers({ enabled: { 'kimi-a': false, 'kimi-b': false, 'kimi-c': false } }))
  assert.equal(allOff.reason, 'no-reviewer-registered', 'a candidate that is switched off is not registered for selection')

  // Through the plugin: the tool refuses, the guard still lists the chain, and nothing is counted.
  const { made, plugin, agent } = setup({ models: { 'kimi-a': [modelInfo('other-model')] } })
  const tool = made.tools.get('relay_reviewers')
  const picked = await tool.execute({ action: 'pick' }, { agent: agent() })
  assert.equal(picked.ok, false)
  assert.equal(picked.reason, 'no-reviewer-registered')
  assert.equal(picked.probed, false)
  assert.match(picked.next, /Fix the reviewer configuration/)
  assert.deepEqual(plugin.stats.recent({ limit: 100, kind: 'reviewer_pick' }), [], 'a refused pick is no pick')
  assert.equal(plugin.stats.aggregate({ range: 'all' }).totals.reviewerPicks, 0)
  assert.equal(claims(picked), false)
})

test('effort: an enum, case-normalised, and checked against what the catalog declares', async () => {
  assert.equal(normalizeEffort(' MAX '), 'max')
  assert.equal(normalizeEffort('High'), 'high')
  assert.equal(normalizeEffort(5), '')
  assert.deepEqual(validateConfig({ reviewers: { effort: 'ultra' } }).errors.map(issue => `${issue.field}:${issue.code}`), ['reviewers.effort:enum'])
  assert.equal(validateConfig({ reviewers: { effort: ' MAX ' } }).config.reviewers.effort, 'max')

  // Not a member of the enum: refused before any catalog is read.
  const { dir, calls } = directory({ 'kimi-a': [modelInfo('k3.1-pro')] })
  for (const strategy of ['first-available', 'priority']) {
    const result = await dir.pick(reviewers({ strategy, effort: 'ultra' }))
    assert.deepEqual([result.ok, result.reason, result.catalogAvailable, result.probed, result.effort], [false, 'invalid-effort', null, false, 'ultra'], strategy)
  }
  assert.deepEqual(calls, [])

  // The catalog declares its efforts: the configured one has to be among them.
  assert.deepEqual(effortsOf(modelInfo('k3.1-pro', ['low', 'high'])), ['low', 'high'])
  assert.deepEqual(effortsOf({ id: 'm', reasoning: { efforts: ['max'] } }), ['max'], 'plain strings are accepted too')
  assert.equal(effortsOf(modelInfo('k3.1-pro')), null, 'no declaration…')
  assert.equal(effortsOf({ id: 'm', reasoning: { efforts: [] } }), null)
  assert.equal(effortsOf(undefined), null)
  assert.deepEqual(modelEntriesOf([{ id: 'm' }]), [{ id: 'm' }])
  assert.deepEqual(modelEntriesOf({ models: [{ id: 'm' }] }), [{ id: 'm' }])
  assert.deepEqual(modelEntriesOf({ models: 'garbage' }), [])
  assert.deepEqual(modelEntriesOf(undefined), [])

  const declared = directory({ 'kimi-a': [modelInfo('k3.1-pro', ['low', 'high'])] })
  const blocked = await declared.dir.pick(reviewers({ effort: 'max' }))
  assert.deepEqual([blocked.ok, blocked.reason, blocked.catalogAvailable], [false, 'effort-not-supported', false])
  assert.equal(blocked.candidates[0].catalogAvailable, true, 'the model is listed…')
  assert.equal(blocked.candidates[0].effortSupported, false, '…but not with this effort')
  assert.equal(claims(blocked), false)
  const fine = await declared.dir.pick(reviewers({ effort: 'high' }))
  assert.equal(fine.ok, true)
  assert.equal(fine.candidate.effortSupported, true)
  // An effort the catalog says nothing about is not claimed either way.
  const silent = directory({ 'kimi-a': [modelInfo('k3.1-pro')] })
  const unknown = await silent.dir.pick(reviewers({ effort: 'max' }))
  assert.equal(unknown.ok, true)
  assert.equal(unknown.candidate.effortSupported, null)
  assert.equal(unknown.candidate.efforts, null)
})

test('the catalog is cached per provider for 60 s, errors included, and invalidated on demand', async () => {
  assert.equal(CATALOG_CACHE_MS, 60_000)
  const { dir, time, calls } = directory(
    { 'kimi-a': [modelInfo('k3.1-pro')], 'kimi-b': [modelInfo('k3.1-pro')] },
    { providers: ['extra-provider'] },
  )
  // listProviders() adds a provider to the probe; an unlisted one is an error state.
  const first = await dir.list(reviewers())
  assert.deepEqual(first.providers, ['kimi-a', 'kimi-b', 'kimi-c', 'extra-provider'], 'candidate providers first, then what listProviders() adds')
  assert.equal((await dir.catalog(reviewers())).states['extra-provider'], 'error')
  assert.equal(first.probedAt, T0)
  assert.deepEqual([...calls].sort(), ['extra-provider', 'kimi-a', 'kimi-b', 'kimi-c'], 'each provider was read once')

  await dir.list(reviewers())
  await dir.pick(reviewers())
  await dir.catalog(reviewers())
  assert.equal(calls.length, 4, 'inside the cache window nothing is read again')
  assert.equal(dir.peek(reviewers()).probedAt, T0)
  time.tick(CATALOG_CACHE_MS)
  await dir.pick(reviewers())
  assert.equal(calls.length, 4, 'the window is inclusive at its end')
  time.tick(1)
  await dir.pick(reviewers())
  assert.equal(calls.length, 8, 'every provider (listProviders() extras included) is read again once expired')
  calls.length = 0
  dir.invalidate()
  await dir.list(reviewers())
  assert.deepEqual([...calls].sort(), ['extra-provider', 'kimi-a', 'kimi-b', 'kimi-c'])

  // A provider error is a cached answer like any other: it is not hammered
  // on every request, and it clears once the provider comes back.
  let online = false
  const flaky = directory({ 'kimi-a': () => { if (!online) throw new Error('adapter offline'); return [modelInfo('k3.1-pro')] } })
  assert.equal((await flaky.dir.pick(reviewers())).reason, 'no-reviewer-registered')
  const view = await flaky.dir.list(reviewers())
  assert.equal(view.candidates.find(candidate => candidate.provider === 'kimi-a').catalogState, 'provider-error')
  assert.equal((await flaky.dir.catalog(reviewers())).states['kimi-a'], 'error')
  await flaky.dir.pick(reviewers())
  assert.equal(flaky.calls.length, 3, 'the failure was served from the cache')
  online = true
  assert.equal((await flaky.dir.pick(reviewers())).ok, false, 'still cached: a returning provider is seen after the window')
  flaky.time.tick(CATALOG_CACHE_MS + 1)
  assert.equal((await flaky.dir.pick(reviewers())).ok, true)
})

test('peek() serves the cached catalog only: never a provider call, never a stale or partial answer', async () => {
  const { dir, time, calls } = directory({ 'kimi-a': [modelInfo('k3.1-pro')], 'kimi-b': [modelInfo('k3.1-pro')] })
  assert.equal(dir.peek(reviewers()), null, 'nothing was probed yet')
  await dir.list(reviewers())
  const cached = dir.peek(reviewers())
  assert.equal(cached.probedAt, T0)
  assert.deepEqual(cached.providers, ['kimi-a', 'kimi-b', 'kimi-c'])
  assert.equal(cached.states['kimi-c'], 'error')
  assert.deepEqual(calls.sort(), ['kimi-a', 'kimi-b', 'kimi-c'])
  assert.equal(dir.peek(reviewers()).probedAt, T0)
  assert.deepEqual(calls.sort(), ['kimi-a', 'kimi-b', 'kimi-c'], 'a peek reads nothing')
  // A provider that has no fresh answer makes the whole peek useless.
  assert.equal(dir.peek(reviewers({ candidates: [...CANDIDATES, { id: 'x/m', provider: 'late-provider', model: 'm' }] })), null)
  time.tick(CATALOG_CACHE_MS + 1)
  assert.equal(dir.peek(reviewers()), null, 'expired')
  assert.equal(dir.peek({ candidates: [] }), null)
})

test('catalogAvailable / probed: every surface states catalog visibility and never a probe', async () => {
  const { made, plugin, agent } = setup({
    models: { 'kimi-a': [modelInfo('other-model')], 'kimi-b': [modelInfo('k3.1-pro', ['low', 'high'])] },
    providers: ['kimi-a', 'kimi-b'],
  })
  // `/state` only peeks: before any probe nothing is claimed.
  const before = (await request(plugin, 'GET', '/api/dsh-session-relay/state')).reviewers
  assert.equal(before.strategy, 'first-available')
  assert.equal(before.effort, 'high')
  assert.deepEqual(before.candidates.map(candidate => [candidate.catalogAvailable, candidate.catalogState]), [[null, 'not-probed'], [null, 'not-probed'], [null, 'not-probed']])
  assert.equal(claims(before), false)

  const probe = await request(plugin, 'POST', '/api/dsh-session-relay/probe', '{}')
  assert.equal(probe.ok, true)
  assert.equal(probe.probed, false)
  assert.equal(probe.semantics, SEMANTICS)
  assert.match(probe.note, /catalogAvailable only means the provider catalog lists the model/)
  assert.match(probe.note, /probed=false/)
  assert.deepEqual(probe.providers, ['kimi-a', 'kimi-b', 'kimi-c'])
  assert.deepEqual(probe.candidates.map(candidate => [candidate.provider, candidate.catalogAvailable, candidate.catalogState]), [
    ['kimi-a', false, 'model-missing'],
    ['kimi-b', true, 'listed'],
    ['kimi-c', false, 'provider-error'],
  ])
  assert.deepEqual(probe.candidates[1].efforts, ['low', 'high'])
  assert.equal(probe.candidates[1].effortSupported, true)
  assert.equal(claims(probe), false)

  // Now `/state` shows the cached answer — still without contacting a provider.
  const calls = made.calls.listModelsCalls
  const after = (await request(plugin, 'GET', '/api/dsh-session-relay/state')).reviewers
  assert.equal(made.calls.listModelsCalls, calls, 'a polling view never probes')
  assert.deepEqual(after.candidates.map(candidate => candidate.catalogAvailable), [false, true, false])

  const tool = made.tools.get('relay_reviewers')
  const list = await tool.execute({}, { agent: agent() })
  assert.equal(list.ok, true)
  assert.equal(list.action, 'list')
  assert.equal(list.probed, false)
  assert.equal(list.semantics, SEMANTICS)
  assert.equal(list.probedAt > 0, true)
  assert.equal(claims(list), false)
  const status = await made.tools.get('relay_status').execute({}, { agent: agent() })
  assert.equal(status.reviewers.probed, false)
  assert.equal(status.reviewers.action, 'list')
  assert.deepEqual(status.reviewers.candidates.map(candidate => candidate.catalogAvailable), [false, true, false])
  assert.equal(claims(status), false)
})

test('probe describes the panel draft when one is sent, and never persists it', async () => {
  const { made, plugin } = setup({
    models: { 'kimi-a': [modelInfo('glm-5.4'), modelInfo('k3.1-pro', ['low', 'high'])], 'glm-a': [modelInfo('glm-5.4', ['high'])] },
    providers: ['kimi-a', 'glm-a'],
  })
  const draft = {
    strategy: 'first-available',
    effort: 'high',
    candidates: [
      { id: 'glm-a/glm-5.4', provider: 'glm-a', model: 'glm-5.4', label: 'GLM A', enabled: true },
      { id: 'kimi-a/k3.1-pro', provider: 'kimi-a', model: 'k3.1-pro', label: 'Kimi A', enabled: true },
      { id: 'glm-a/GLM-5.4', provider: 'glm-a', model: 'GLM-5.4', label: 'GLM A upper', enabled: false },
    ],
  }
  const probe = await request(plugin, 'POST', '/api/dsh-session-relay/probe', JSON.stringify({ force: true, reviewers: draft }))
  assert.equal(probe.ok, true)
  assert.equal(probe.source, 'draft', 'the answer says which list it described')
  assert.deepEqual(
    probe.candidates.map(candidate => [candidate.id, candidate.enabled, candidate.catalogAvailable, candidate.catalogState]),
    [
      ['glm-a/glm-5.4', true, true, 'listed'],
      ['kimi-a/k3.1-pro', true, true, 'listed'],
      // Catalog ids are matched exactly, so a differently-cased model is not listed.
      ['glm-a/GLM-5.4', false, false, 'model-missing'],
    ],
  )
  assert.deepEqual(probe.candidates[0].efforts, ['high'])
  assert.equal(claims(probe), false)

  // Read-only: the saved block still holds exactly the three Kimi candidates.
  const saved = await request(plugin, 'GET', '/api/dsh-session-relay/config')
  assert.deepEqual(saved.config.reviewers.candidates.map(candidate => candidate.id), CANDIDATES.map(candidate => candidate.id))

  // The default is still the saved block, and a malformed draft is refused.
  const savedProbe = await request(plugin, 'POST', '/api/dsh-session-relay/probe', '{}')
  assert.equal(savedProbe.source, 'saved')
  const refused = await request(plugin, 'POST', '/api/dsh-session-relay/probe', JSON.stringify({ reviewers: { candidates: [] } }))
  assert.equal(refused.ok, undefined)
  assert.equal(refused.error.code, 'invalid_reviewers')
  assert.equal((await request(plugin, 'POST', '/api/dsh-session-relay/probe', JSON.stringify({ reviewers: 'nope' }))).error.code, 'invalid_reviewers')
  assert.equal(made.calls.listModelsCalls > 0, true)
})

test('a successful pick is recorded as reviewer_pick and comes with the spawn hint', async () => {
  const { made, plugin, agent, workspace } = setup({ models: { 'kimi-b': [modelInfo('k3.1-pro')] } })
  const tool = made.tools.get('relay_reviewers')
  const own = agent({ id: 'session-fixture-pick' })
  const result = await tool.execute({ action: 'pick' }, { agent: own })
  assert.equal(result.ok, true)
  assert.equal(result.probed, false)
  assert.equal(result.catalogAvailable, true)
  assert.match(result.next, /^Create the review subagent with provider "kimi-b", model "k3.1-pro", reasoningEffort "high", read-only/)
  assert.match(result.next, /approval gate only accepts this chain/, 'the hint names the chain rule while enforce is on')
  assert.equal(claims(result), false)
  assert.deepEqual(
    plugin.stats.recent({ limit: 100, kind: 'reviewer_pick' }).map(event => [event.kind, event.sessionId, event.cwd, event.workspaceId, event.provider, event.model, event.strategy, event.meta]),
    [['reviewer_pick', 'session-fixture-pick', workspace, 'demo', 'kimi-b', 'k3.1-pro', 'first-available', { reason: 'first-enabled-candidate-present-in-provider-catalog', catalogAvailable: 'true' }]],
  )
  assert.equal(plugin.stats.aggregate({ range: 'all' }).totals.reviewerPicks, 1)
  assert.equal(plugin.stats.aggregate({ range: 'all' }).byReviewer[0].picks, 1)

  // A priority pick records `null` for the catalog and is counted the same way.
  await plugin.saveConfig({ reviewers: { strategy: 'priority' } })
  const byPriority = await tool.execute({ action: 'pick' }, { agent: own })
  assert.equal(byPriority.candidate.provider, 'kimi-a')
  assert.equal(byPriority.catalogAvailable, null)
  assert.match(byPriority.next, /provider "kimi-a"/)
  assert.equal(plugin.stats.recent({ limit: 1, kind: 'reviewer_pick' })[0].meta.catalogAvailable, 'null')
  assert.equal(plugin.stats.aggregate({ range: 'all' }).totals.reviewerPicks, 2)

  // With enforce off the hint stops after the spawn instruction and the list
  // reports the flag, so a reader never assumes a gate the host does not run.
  await plugin.saveConfig({ reviewers: { strategy: 'priority', enforce: false } })
  const unenforced = await tool.execute({ action: 'pick' }, { agent: own })
  assert.match(unenforced.next, /^Create the review subagent with provider "kimi-a", model "k3.1-pro", reasoningEffort "high", read-only\.$/)
  assert.equal((await tool.execute({ action: 'list' }, { agent: own })).enforce, false)
  assert.equal((await tool.execute({ action: 'list' }, { agent: own })).strategy, 'priority')

  // Without an owning agent there is no session to attribute the pick to.
  const anonymous = await tool.execute({ action: 'pick' }, {})
  assert.equal(anonymous.ok, true)
  const event = plugin.stats.recent({ limit: 1, kind: 'reviewer_pick' })[0]
  assert.equal(event.sessionId, undefined, 'no session id is invented')
  assert.equal(event.provider, 'kimi-a')
  assert.equal(event.meta.reason, 'first-enabled-candidate-by-priority')

  // The action vocabulary.
  assert.equal((await tool.execute({}, {})).action, 'list', 'list is the default')
  assert.equal((await tool.execute({ action: 'export' }, {})).ok, false)
  assert.equal((await tool.execute({ action: 'export' }, {})).reason, 'action must be list or pick')
  assert.deepEqual(Object.keys(tool.parameters.properties), ['action'])
  assert.equal(tool.parameters.additionalProperties, false)
})

test('no surface calls a candidate available or verified', async () => {
  const collected = []
  const scenarios = [
    { label: 'all listed', models: Object.fromEntries(['kimi-a', 'kimi-b', 'kimi-c'].map(provider => [provider, [modelInfo('k3.1-pro', ['low', 'high'])]])) },
    { label: 'partly listed', models: { 'kimi-b': [modelInfo('k3.1-pro')] } },
    { label: 'nobody listed', models: {} },
  ]
  for (const scenario of scenarios) {
    for (const strategy of ['first-available', 'priority']) {
      const { made, plugin, agent } = setup({ models: scenario.models, reviewers: reviewers({ strategy, effort: 'max' }) })
      const decision = await preStep(made, { agent: agent() })
      const text = textOf(decision.messages[0])
      assert.ok(text.includes(RELAY_DUE_MARKER), `${scenario.label}/${strategy}: the notice is injected`)
      assert.ok(text.includes('「目录可见」仅表示模型目录已登记，未验证额度/凭据'), `${scenario.label}/${strategy}: the caveat is stated where the chain is listed`)
      assert.ok(text.includes('relay_reviewers(action=pick)'))
      for (const candidate of CANDIDATES) assert.ok(text.includes(`${candidate.provider}/${candidate.model}（effort=max；`), `${scenario.label}/${strategy}: ${candidate.provider}/model and effort are listed`)
      assert.ok(text.includes(`策略 ${strategy}`))
      if (strategy === 'priority') {
        assert.equal((text.match(/未探测目录/g) ?? []).length, 3, 'priority never looked at the catalog')
        assert.ok(text.includes('按固定优先级取第一个已启用候选'))
      } else if (scenario.label === 'nobody listed') {
        assert.equal((text.match(/目录不可见/g) ?? []).length, 3, 'the chain is still listed, with its true state')
        assert.ok(text.includes('按顺序取第一个目录可见的已启用候选'))
      }
      assert.equal(claims(text.replaceAll(RELAY_DUE_MARKER, '')), false, `${scenario.label}/${strategy}: the notice claims no availability`)
      collected.push(text, await made.tools.get('relay_reviewers').execute({}, { agent: agent() }), await made.tools.get('relay_status').execute({}, { agent: agent() }))
      collected.push(await request(plugin, 'GET', '/api/dsh-session-relay/state'), await request(plugin, 'POST', '/api/dsh-session-relay/probe', '{}'))
      collected.push(await request(plugin, 'POST', '/api/dsh-session-relay/probe-routes', '{}'))
      plugin.dispose()
    }
  }
  // A candidate the catalog lists without the configured effort is described, not promoted.
  const { made, plugin, agent } = setup({ models: { 'kimi-a': [modelInfo('k3.1-pro', ['low'])] }, reviewers: reviewers({ effort: 'max' }) })
  const text = textOf((await preStep(made, { agent: agent() })).messages[0])
  assert.ok(text.includes('kimi-a/k3.1-pro（effort=max；目录可见但不含该 effort；策略 first-available）'), text)
  assert.equal(claims(text), false)
  plugin.dispose()

  for (const value of collected) assert.equal(claims(value), false, JSON.stringify(value).slice(0, 300))
  // Tool descriptions: English, and they state the limit instead of hiding it.
  for (const tool of made.tools.values()) {
    assert.equal(/[\u3400-\u9fff]/.test(tool.description), false, `${tool.name} description is written in English`)
    assert.equal(claims(tool.description.replaceAll('NOT verified', '')), false, tool.name)
  }
  assert.match(made.tools.get('relay_reviewers').description, /`probed` is always false/)
})

test('resolveReviewer attributes an approval record to a provider/model pair', () => {
  assert.deepEqual(resolveReviewer('kimi-a/k3.1-pro', []), { provider: 'kimi-a', model: 'k3.1-pro' })
  assert.deepEqual(resolveReviewer(' k3.1-pro ', CANDIDATES), { provider: 'kimi-a', model: 'k3.1-pro' }, 'a bare model name is matched against the candidates')
  assert.deepEqual(resolveReviewer('kimi-b/k3.1-pro', CANDIDATES), { provider: 'kimi-b', model: 'k3.1-pro' })
  assert.deepEqual(resolveReviewer('someone-else', CANDIDATES), { provider: null, model: 'someone-else' }, 'unknown reviewers are kept, with no provider')
  assert.equal(resolveReviewer('', []), null)
  assert.equal(resolveReviewer(undefined, []), null)
  assert.equal(resolveReviewer(42, []), null)
})

test('checkReviewerChain binds an approval reviewer to the enabled chain (the user\'s 2026-12-24 chain: K3.2 Flash disabled, DeepSeek enabled)', () => {
  // The chain of the live profile after the user turned K3.2 Flash off as a
  // reviewer: three disabled kimi accounts of the executor model, one enabled
  // DeepSeek route.
  const chain = {
    strategy: 'first-available',
    effort: 'high',
    enforce: true,
    candidates: [
      { id: 'kimi-a/k3.2-flash', provider: 'kimi-a', model: 'k3.2-flash', enabled: false },
      { id: 'kimi-b/k3.2-flash', provider: 'kimi-b', model: 'k3.2-flash', enabled: false },
      { id: 'kimi-c/k3.2-flash', provider: 'kimi-c', model: 'k3.2-flash', enabled: false },
      { id: 'ollama/deepseek-v4.1-flash:1214', provider: 'ollama', model: 'deepseek-v4.1-flash:1214', enabled: true },
    ],
  }
  // The K3.2 Flash review the 2026-12-23 relay sealed (approval `k3.2-flash`,
  // subagent kimi-a/k3.2-flash) is refused: the model is on the chain but every
  // account of it is disabled.
  assert.equal(pickFields(checkReviewerChain('k3.2-flash', chain)).ok, false)
  assert.equal(checkReviewerChain('k3.2-flash', chain).reason, 'reviewer-disabled')
  assert.equal(checkReviewerChain('kimi-a/k3.2-flash', chain).reason, 'reviewer-disabled', 'naming the account does not help while it is disabled')
  // The enabled DeepSeek route passes in both spellings the project tool writes.
  assert.deepEqual(
    pickFields(checkReviewerChain('ollama/deepseek-v4.1-flash:1214', chain)),
    { ok: true, enforced: true, reason: 'reviewer-in-chain', provider: 'ollama', model: 'deepseek-v4.1-flash:1214' },
  )
  assert.equal(checkReviewerChain(' deepseek-v4.1-flash:1214 ', chain).ok, true, 'a bare model name matches any account of it')
  assert.equal(checkReviewerChain('ollama/deepseek-v4.1-flash:1214', chain).candidate.id, 'ollama/deepseek-v4.1-flash:1214')
  // A route the chain does not carry is refused even when it is the same model
  // under another provider; a custom candidate id is accepted as a name.
  assert.deepEqual(
    pickFields(checkReviewerChain('ollama-b/deepseek-v4.1-flash:1214', chain)),
    { ok: false, enforced: true, reason: 'reviewer-not-in-chain', provider: 'ollama-b', model: 'deepseek-v4.1-flash:1214' },
  )
  assert.equal(checkReviewerChain('k3.1-pro', chain).reason, 'reviewer-not-in-chain')
  assert.equal(checkReviewerChain('someone-else', chain).reason, 'reviewer-not-in-chain')
  // Custom id: the approval spelling `primary` must hit `candidate.id === text`
  // (P1-1 — previously tested with `ollama/...` against an id set to `primary`,
  // which never exercised the id branch).
  const customId = { ...chain, candidates: chain.candidates.map(candidate => candidate.id === 'ollama/deepseek-v4.1-flash:1214' ? { ...candidate, id: 'primary' } : candidate) }
  assert.equal(checkReviewerChain('primary', customId).ok, true)
  assert.equal(checkReviewerChain('primary', customId).candidate.provider, 'ollama')
  assert.equal(checkReviewerChain('ollama/deepseek-v4.1-flash:1214', customId).ok, true, 'provider/model still resolves after the custom id is set')
  // A bare model passes while at least one account of it is enabled.
  const oneEnabled = { candidates: [
    { provider: 'kimi-a', model: 'k3.2-flash', enabled: false },
    { provider: 'kimi-b', model: 'k3.2-flash', enabled: true },
  ] }
  assert.equal(checkReviewerChain('k3.2-flash', oneEnabled).candidate.provider, 'kimi-b')
  // Nothing to enforce against: a chain without an enabled candidate is left
  // to the byte-binding checks, and a missing name is reported as such.
  assert.deepEqual(checkReviewerChain('k3.2-flash', { candidates: [{ provider: 'kimi-a', model: 'k3.2-flash', enabled: false }] }), { ok: true, enforced: false, reason: 'no-enabled-candidate' })
  assert.deepEqual(checkReviewerChain(undefined, chain), { ok: false, enforced: true, reason: 'reviewer-missing' })
  assert.deepEqual(checkReviewerChain('   ', chain), { ok: false, enforced: true, reason: 'reviewer-missing' })
  assert.deepEqual(checkReviewerChain('k3.2-flash', undefined), { ok: true, enforced: false, reason: 'no-enabled-candidate' }, 'no config block: not enforced')
  // `enforce: false` is the gate's business, not this function's; the gate
  // reads the flag and skips the check entirely.
  assert.equal(checkReviewerChain('k3.2-flash', { ...chain, enforce: false }).ok, false)
})

test('parseReviewerName and checkReviewerChain resolve exact id, provider/model and slash-bearing bare model ids (case-insensitive)', () => {
  const config = {
    candidates: [
      { id: 'primary', provider: 'ollama', model: 'deepseek-v4.1-flash:1214', enabled: true },
      { id: 'kimi-a/k3.2-flash', provider: 'kimi-a', model: 'k3.2-flash', enabled: false },
      { id: 'kimi-b/k3.2-flash', provider: 'kimi-b', model: 'k3.2-flash', enabled: true },
      { id: 'openrouter/meta-llama/llama-3.3-70b', provider: 'openrouter', model: 'meta-llama/llama-3.3-70b', enabled: true },
    ],
  }
  const ids = list => list.map(candidate => candidate.id)
  // ① exact id wins even over provider/model or bare model spellings.
  assert.deepEqual(ids(parseReviewerName('primary', config)), ['primary'])
  assert.deepEqual(ids(parseReviewerName('kimi-b/k3.2-flash', config)), ['kimi-b/k3.2-flash'])
  // ② provider/model split at the first `/`, case-insensitive.
  assert.deepEqual(ids(parseReviewerName('Ollama/DeepSeek-V4.1-Flash:1214', config)), ['primary'])
  assert.deepEqual(ids(parseReviewerName('openrouter/meta-llama/llama-3.3-70b', config)), ['openrouter/meta-llama/llama-3.3-70b'])
  // ③ whole string as bare model (also when it contains `/` and ② found nothing).
  assert.deepEqual(ids(parseReviewerName('deepseek-v4.1-flash:1214', config)), ['primary'])
  assert.deepEqual(ids(parseReviewerName('meta-llama/llama-3.3-70b', config)), ['openrouter/meta-llama/llama-3.3-70b'])
  assert.deepEqual(ids(parseReviewerName('DeepSeek-V4.1-Flash:1214', config)), ['primary'])
  assert.deepEqual(parseReviewerName('missing-model', config), [])
  assert.deepEqual(parseReviewerName('', config), [])
  assert.deepEqual(parseReviewerName(undefined, config), [])

  // checkReviewerChain: a bare model id containing `/` passes on its own.
  assert.equal(checkReviewerChain('meta-llama/llama-3.3-70b', config).ok, true)
  assert.equal(checkReviewerChain('OPENROUTER/META-LLAMA/LLAMA-3.3-70B', config).ok, true)
  // A provider-qualified disabled account stays refused even when another account of the same model is enabled.
  assert.equal(checkReviewerChain('kimi-a/k3.2-flash', config).reason, 'reviewer-disabled')
  assert.equal(checkReviewerChain('k3.2-flash', config).ok, true, 'bare model passes while one matching account is enabled')
  assert.equal(checkReviewerChain('KIMI-A/K3.2-FLASH', config).reason, 'reviewer-disabled', 'provider/model matching is case-insensitive for disablement too')

  assert.equal(enabledChainLabel(config), 'ollama/deepseek-v4.1-flash:1214、kimi-b/k3.2-flash、openrouter/meta-llama/llama-3.3-70b')
  assert.equal(enabledChainLabel({ candidates: [{ provider: 'kimi-a', model: 'k3.2-flash', enabled: false }] }), '无')
  assert.equal(enabledChainLabel(undefined), '无')
})

test('parseReviewerName gives exact candidate id priority over provider/model and bare model matches', () => {
  // A custom id can itself contain `/` and collide with another spelling; rule ① wins verbatim.
  const config = {
    candidates: [
      { id: 'kimi-a/k3.2-flash', provider: 'backup', model: 'alias-model', enabled: false },
      { id: 'real-kimi-a', provider: 'kimi-a', model: 'k3.2-flash', enabled: true },
      { id: 'real-kimi-b', provider: 'kimi-b', model: 'k3.2-flash', enabled: false },
    ],
  }
  assert.deepEqual(parseReviewerName('kimi-a/k3.2-flash', config).map(candidate => candidate.provider), ['backup'])
  // Without a colliding id, provider/model matches only that provider's candidates.
  const noCollision = { candidates: config.candidates.slice(1) }
  assert.deepEqual(parseReviewerName('kimi-a/k3.2-flash', noCollision).map(candidate => candidate.id), ['real-kimi-a'])
  assert.deepEqual(parseReviewerName('KIMI-B/k3.2-flash', noCollision).map(candidate => candidate.id), ['real-kimi-b'])
  assert.deepEqual(parseReviewerName('k3.2-flash', noCollision).map(candidate => candidate.id), ['real-kimi-a', 'real-kimi-b'])
  assert.equal(checkReviewerChain('kimi-a/k3.2-flash', config).ok, false, 'exact custom id hits the disabled backup candidate, not real-kimi-a')
  assert.equal(checkReviewerChain('kimi-a/k3.2-flash', config).reason, 'reviewer-disabled')
})

function pickFields(result) {
  const { ok, enforced, reason, provider, model } = result
  return { ok, enforced, reason, provider, model }
}
