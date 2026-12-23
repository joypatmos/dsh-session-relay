/**
 * The statistics ledger: append / dedupe / rotate / prune, the session index
 * and active time (the ordered segments a late backfill merges into), the
 * aggregates of every range, and the single identity that keeps a live
 * injection and its backfilled copy from counting twice.
 */

import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { PREFIX } from '../src/http.js'
import {
  ACTIVITY_GAP_MS, BY_DAY_LIMIT, EVENT_KINDS, INTERVAL_LIMIT, KEY_LIMIT, PERSIST_KEY_LIMIT, ROTATE_BYTES, ROTATE_KEEP, SESSIONS_LIMIT, StatsStore,
  activeMsInWindow, activeMsOf, dayKey, intervalsOf, normalizeEvent, rangeStart, sanitizeMeta, sumIntervals,
} from '../src/stats.js'
import {
  clock, demoConfig, logEventOf, makeAgent, makeCtx, mountPlugin, otherEvent, pathRule, preStep, rawRequest,
  serve, sessionHeader, tempHome, userEvent, writeSessionLog,
} from './helpers.mjs'

/** A fixed local "now": 2026-12-10 12:00:00 local time. */
const NOW = new Date(2026, 11, 10, 12, 0, 0).getTime()
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const NOTICE = '[SESSION-RELAY] 上下文已达 451,234 tokens（阈值 450,000）。'

function store(options = {}) {
  const dir = join(tempHome('stats'), 'session-relay')
  return new StatsStore({ dataDir: dir, now: () => NOW, ...options })
}

const relayDue = (key, at, extra = {}) => ({ kind: 'relay_due', key, at, sessionId: 'session-fixture-1', cwd: '/ws/alpha', workspaceId: 'alpha', pressureTokens: 455_000, ...extra })

test('append writes one JSON line per event, drops unknown and secret-shaped fields, and de-duplicates by key', () => {
  const stats = store()
  assert.equal(
    stats.append({
      kind: 'relay_due',
      key: 'relay_due#msg-fixture-1',
      at: NOW,
      sessionId: 'session-fixture-1',
      cwd: '/ws/alpha',
      workspaceId: 'alpha',
      pressureTokens: 455_000,
      thresholdTokens: 450_000,
      soft: 430_000,
      emergency: 480_000,
      model: 'deepseek-v4.1-flash:1017',
      provider: 'ollama',
      meta: { note: 'live', apiKey: 'sk-fixture', password: 'hunter2', token: 'x', nested: { deep: 1 }, list: [1] },
      conversation: 'never stored',
    }),
    true,
  )
  const [event] = stats.recent()
  assert.deepEqual(event.meta, { note: 'live' }, 'secret-shaped keys and non-scalar values never reach the ledger')
  assert.equal('conversation' in event, false)
  assert.equal('model' in event, true)
  assert.equal(event.id.length, 36, 'every event gets an id')
  assert.equal(event.v, 1)
  const lines = readFileSync(stats.eventsPath, 'utf8').split('\n').filter(line => line !== '')
  assert.equal(lines.length, 1)
  assert.deepEqual(JSON.parse(lines[0]), event)
  assert.equal(statSync(stats.eventsPath).mode & 0o777, 0o600, 'the ledger is owner-only')
  assert.equal(statSync(stats.dir).mode & 0o777, 0o700, 'so is the data directory')
  // The same identity is written once, whichever path reports it.
  assert.equal(stats.append(relayDue('relay_due#msg-fixture-1', NOW + MINUTE)), false)
  assert.equal(stats.append({ kind: 'relay_due', key: 'relay_due#msg-fixture-1', at: NOW }), false)
  assert.equal(stats.recent().length, 1)
  assert.equal(stats.append(relayDue('relay_due#msg-fixture-2', NOW + MINUTE)), true)
  assert.equal(stats.recent().length, 2)
  assert.equal(stats.recent()[0].key, 'relay_due#msg-fixture-2', 'newest first')
  assert.throws(() => stats.append({ kind: 'soft_due', at: NOW }), /unknown event kind/, 'soft_due is not an event of this version')
  // Long free-form strings are bounded.
  assert.equal(stats.append({ kind: 'failover', at: NOW, sessionId: 'session-fixture-2', from: 'x'.repeat(100), to: { provider: 'p'.repeat(100), model: 'm', priority: 'C' }, code: 'c'.repeat(60), cwd: '/'.repeat(5_000) }), true)
  const failover = stats.recent({ kind: 'failover' })[0]
  assert.equal(failover.from.length, 80)
  assert.equal(failover.to.provider.length, 80)
  assert.equal(failover.code.length, 40)
  assert.equal(failover.cwd.length, 4_096)
})

test('event shapes of every kind, sanitizeMeta and the recent() filters', () => {
  assert.deepEqual(sanitizeMeta({ apiKey: 'x', ACCESS_TOKEN: 'y', authorization: 'z', ok: 1, flag: true, text: 'v', drop: { a: 1 } }), { ok: 1, flag: true, text: 'v' })
  assert.deepEqual(sanitizeMeta(null), {})
  assert.deepEqual(sanitizeMeta([1, 2]), {})
  const stats = store()
  stats.append({ kind: 'bootstrap_grant', at: NOW - 3 * MINUTE, sessionId: 's-grant', handoff: 'docs/relay/HANDOFF.md', sha256: 'a'.repeat(64), reviewer: 'kimi-a/k3.1-pro', verdict: 'READY', relayId: 'relay-fixture-1' })
  stats.append({ kind: 'bootstrap_seen', at: NOW - 2 * MINUTE, sessionId: 's-grant' })
  stats.append({ kind: 'reviewer_pick', at: NOW - MINUTE, sessionId: 's-pick', provider: 'kimi-b', model: 'k3.1-pro', strategy: 'priority', meta: { reason: 'first-enabled-candidate-by-priority' } })
  const [grant] = stats.recent({ kind: 'bootstrap_grant' })
  assert.equal(grant.handoff, 'docs/relay/HANDOFF.md')
  assert.equal(grant.relayId, 'relay-fixture-1')
  const [pick] = stats.recent({ kind: 'reviewer_pick' })
  assert.equal(pick.strategy, 'priority')
  assert.equal(pick.model, 'k3.1-pro')
  assert.deepEqual(stats.recent({ kind: 'bootstrap_grant,bootstrap_seen' }).map(event => event.kind), ['bootstrap_seen', 'bootstrap_grant'])
  assert.deepEqual(stats.recent({ kind: 'nonsense' }), [], 'an unknown kind matches nothing')
  assert.deepEqual(stats.recent({ kind: 'nonsense, reviewer_pick' }).map(event => event.kind), ['reviewer_pick'])
  assert.deepEqual(stats.recent({ sessionId: 's-pick' }).map(event => event.kind), ['reviewer_pick'])
  assert.deepEqual(stats.recent({ limit: 0 }), [])
  assert.equal(stats.recent({ limit: 10_000 }).length, 3, 'the cap is 500')
  assert.equal(stats.session('s-grant').bootstrap, 'granted', 'a later bootstrap_seen does not downgrade a grant')
  assert.equal(stats.session('s-pick').bootstrap, null)
})

test('workspace_grant is a known kind: one row per session, only the documented fields, and no bootstrap mark', () => {
  assert.equal(EVENT_KINDS.includes('workspace_grant'), true)
  const stats = store()
  const grant = {
    kind: 'workspace_grant',
    key: 'workspace_grant#session-fixture-1',
    at: NOW,
    sessionId: 'session-fixture-1',
    cwd: '/ws/alpha',
    workspaceId: 'alpha',
    origin: 'live',
    // The rule is the whole evidence; the rest must not reach the ledger.
    meta: { ruleId: 'alpha', apiKey: 'sk-fixture', password: 'x', nested: { a: 1 } },
    handoff: 'docs/relay/HANDOFF.md',
    sha256: 'a'.repeat(64),
    conversation: 'never stored',
  }
  assert.equal(stats.append(grant), true)
  const [stored] = stats.recent({ kind: 'workspace_grant' })
  assert.deepEqual(stored, {
    v: 1,
    id: stored.id,
    at: NOW,
    kind: 'workspace_grant',
    key: 'workspace_grant#session-fixture-1',
    origin: 'live',
    sessionId: 'session-fixture-1',
    cwd: '/ws/alpha',
    workspaceId: 'alpha',
    meta: { ruleId: 'alpha' },
  })
  assert.equal('handoff' in stored, false, 'the handoff fields belong to bootstrap_grant and handoff_seen only')
  assert.equal(stats.append({ ...grant, at: NOW + MINUTE }), false, 'the key keeps it at one row per session')
  assert.deepEqual(stats.recent(), [stored])
  assert.equal(stats.session('session-fixture-1').bootstrap, null, 'a lift by rule is not a bootstrap grant')
  assert.equal(stats.session('session-fixture-1').workspaceId, 'alpha')
  // A new instance knows the kind: the row survives a restart and still de-duplicates.
  const second = new StatsStore({ dataDir: stats.dir, now: () => NOW + MINUTE })
  assert.deepEqual(second.load(), { events: 1, pruned: 0, sessions: 1 })
  assert.equal(second.has('workspace_grant#session-fixture-1'), true)
  assert.equal(second.append(grant), false)
  assert.deepEqual(second.recent({ kind: 'workspace_grant' }), [stored])
  // It is not a handoff: the aggregate does not count it anywhere.
  const totals = second.aggregate({ range: 'all' }).totals
  assert.equal(totals.handoffs, 0)
  assert.equal(totals.relayDue, 0)
})

test('decision_nudge is a known kind: deduplicated by session+turn key, carries meta.turn, and does not alter relay/handoff KPIs', () => {
  assert.equal(EVENT_KINDS.includes('decision_nudge'), true)
  const stats = store()
  const nudge = {
    kind: 'decision_nudge',
    key: 'decision_nudge#session-fixture-1#2',
    at: NOW,
    sessionId: 'session-fixture-1',
    cwd: '/ws/alpha',
    workspaceId: 'alpha',
    origin: 'live',
    meta: { turn: 2, apiKey: 'sk-fixture' },
  }
  assert.equal(stats.append(nudge), true)
  assert.equal(stats.append({ ...nudge, at: NOW + MINUTE }), false, 'same key deduplicates')
  const [stored] = stats.recent({ kind: 'decision_nudge' })
  assert.deepEqual(stored, {
    v: 1,
    id: stored.id,
    at: NOW,
    kind: 'decision_nudge',
    key: 'decision_nudge#session-fixture-1#2',
    origin: 'live',
    sessionId: 'session-fixture-1',
    cwd: '/ws/alpha',
    workspaceId: 'alpha',
    meta: { turn: 2 },
  })
  const totals = stats.aggregate({ range: 'all' }).totals
  assert.equal(totals.relayDue, 0)
  assert.equal(totals.handoffs, 0)
})

test('route_switch is a known kind: applied switches count per session, a turned-down call stays visible without counting, and both survive a restart', () => {
  assert.equal(EVENT_KINDS.includes('route_switch'), true)
  const stats = store()
  const GLM_A = { provider: '智谱-glm-a', model: 'glm-5.4', priority: 'A' }
  const GLM_B = { provider: '智谱-glm-b', model: 'glm-5.4', priority: 'B' }
  const auto = {
    kind: 'route_switch', at: NOW - 3 * MINUTE, sessionId: 's-switch', cwd: '/ws/alpha', workspaceId: 'alpha', origin: 'live',
    from: 'ollama', to: GLM_A, provider: '智谱-glm-a', model: 'glm-5.4',
    meta: { source: 'auto', fromModel: 'deepseek-v4.1-flash:1017', fromEffort: 'high', effort: 'high', reason: 'availability:first-enabled-candidate-present-in-provider-catalog' },
  }
  assert.equal(stats.append(auto), true)
  const [stored] = stats.recent({ kind: 'route_switch' })
  assert.deepEqual(stored, {
    v: 1, id: stored.id, at: NOW - 3 * MINUTE, kind: 'route_switch', origin: 'live', sessionId: 's-switch', cwd: '/ws/alpha', workspaceId: 'alpha',
    from: 'ollama', to: GLM_A, provider: '智谱-glm-a', model: 'glm-5.4',
    meta: { source: 'auto', fromModel: 'deepseek-v4.1-flash:1017', fromEffort: 'high', effort: 'high', reason: 'availability:first-enabled-candidate-present-in-provider-catalog' },
  })
  // The incident shape (0.7.5 online: session d1faa8bb): a relay_route call two minutes into the session.
  const tool = {
    kind: 'route_switch', at: NOW - 2 * MINUTE, sessionId: 's-switch', cwd: '/ws/alpha', workspaceId: 'alpha', origin: 'live',
    from: '智谱-glm-a', to: GLM_B, provider: '智谱-glm-b', model: 'glm-5.4',
    meta: { source: 'tool', fromModel: 'glm-5.4', fromEffort: 'high', effort: 'high' },
  }
  const refused = {
    kind: 'route_switch', at: NOW - MINUTE, sessionId: 's-switch', cwd: '/ws/alpha', workspaceId: 'alpha', origin: 'live',
    provider: '智谱-glm-b', model: 'glm-5.4', meta: { source: 'tool', refused: 'locked', fromModel: 'glm-5.4' },
    to: GLM_B, conversation: 'never stored',
  }
  assert.equal(stats.append(tool), true)
  assert.equal(stats.append(refused), true, 'unkeyed: a turned-down call is not deduplicated away')
  assert.equal(stats.append(refused), true, 'and neither is a repeated attempt')
  const [refusedRow] = stats.recent({ kind: 'route_switch', limit: 1 })
  assert.equal(refusedRow.to, undefined, 'a refusal names the route asked for, not a route switched to')
  assert.equal(refusedRow.provider, '智谱-glm-b')
  assert.equal('conversation' in refusedRow, false)
  assert.equal(stats.session('s-switch').routeSwitches, 2, 'the two applied switches; the refusals do not count')
  assert.equal(stats.session('s-switch').failovers, 0, 'a switch outside a failure is not a failover')
  assert.equal(stats.session('s-switch').relayDue, 0)
  let view = stats.aggregate({ range: 'all' })
  assert.equal(view.totals.routeSwitches, 2)
  assert.equal(view.totals.failovers, 0)
  assert.deepEqual(view.sessions.map(session => [session.id, session.routeSwitches]), [['s-switch', 2]])
  assert.equal(stats.flush(), 1)
  // Restart: the rows are in the ledger, the count in the session index.
  const second = new StatsStore({ dataDir: stats.dir, now: () => NOW + MINUTE })
  assert.deepEqual(second.load(), { events: 4, pruned: 0, sessions: 1 })
  assert.equal(second.session('s-switch').routeSwitches, 2)
  assert.equal(second.aggregate({ range: 'all' }).totals.routeSwitches, 2)
  // Without the index the events rebuild the count too.
  writeFileSync(second.sessionsPath, JSON.stringify({ v: 1, sessions: [{ id: 's-switch', matched: true, failovers: 0 }] }))
  const third = new StatsStore({ dataDir: stats.dir, now: () => NOW + MINUTE })
  third.load()
  assert.equal(third.session('s-switch').routeSwitches, 0, 'an index written before 0.7.5 carries no count')
  third.applyToSession(normalizeEvent(tool, NOW))
  assert.equal(third.session('s-switch').routeSwitches, 1, 'replayed rows add to it')
  view = third.aggregate({ range: 'all' })
  assert.equal(view.totals.routeSwitches, 2, 'the totals come from the ledger rows, not the index')
})

test('a new store instance reloads the ledger, the keys and the session index', () => {
  const first = store()
  first.append(relayDue('relay_due#msg-fixture-a', NOW - HOUR))
  first.noteActivity({ sessionId: 'session-fixture-1', at: NOW, workspaceId: 'alpha', label: 'Alpha', cwd: '/ws/alpha', pressure: 455_000 })
  first.noteSeen({ sessionId: 'session-fixture-other', at: NOW, cwd: '/ws/other' })
  assert.equal(first.flush(), 2, 'two sessions are persisted')
  assert.equal(statSync(first.sessionsPath).mode & 0o777, 0o600)
  const persisted = JSON.parse(readFileSync(first.sessionsPath, 'utf8'))
  assert.equal(persisted.v, 1)
  assert.deepEqual(persisted.sessions.map(session => [session.id, session.matched]), [['session-fixture-1', true], ['session-fixture-other', false]])
  assert.equal(persisted.sessions[0].lastAt, NOW, 'lastAt is still written: the newest observation time, and the anchor of a row that has no segments')
  assert.deepEqual(persisted.sessions[0].intervals, [[NOW, NOW]], 'the segments are written with it')

  const second = new StatsStore({ dataDir: first.dir, now: () => NOW + MINUTE })
  assert.equal(second.loaded, false)
  assert.deepEqual(second.load(), { events: 1, pruned: 0, sessions: 2 })
  assert.equal(second.has('relay_due#msg-fixture-a'), true, 'the identity survives the restart')
  assert.equal(second.append(relayDue('relay_due#msg-fixture-a', NOW)), false, '…so a replay is still refused')
  const session = second.session('session-fixture-1')
  assert.equal(session.workspaceId, 'alpha')
  assert.equal(session.relayDue, 1)
  assert.equal(session.pressurePeak, 455_000)
  // A repeated observation of the same minute adds no time after the reload.
  second.noteActivity({ sessionId: 'session-fixture-1', at: NOW, workspaceId: 'alpha' })
  assert.equal(second.session('session-fixture-1').activeMs, session.activeMs)

  // Without the index the events rebuild their own rows.
  writeFileSync(first.sessionsPath, '{ broken')
  const third = new StatsStore({ dataDir: first.dir, now: () => NOW + MINUTE })
  third.load()
  assert.equal(third.session('session-fixture-1').relayDue, 1, 'rebuilt from the ledger')
  assert.equal(third.session('session-fixture-other'), undefined, 'an unseen cwd cannot be rebuilt')
  assert.ok(readdirSync(first.dir).some(name => name.startsWith('sessions.json.broken-')), 'the damaged index is kept aside')
})

test('the ledger rotates at 8 MB and keeps two generations', () => {
  const stats = store()
  stats.flush()
  const pad = () => appendFileSync(stats.eventsPath, `${' '.repeat(ROTATE_BYTES)}\n`)
  const keyOf = generation => `relay_due#msg-fixture-${generation}`
  const generations = ROTATE_KEEP + 2
  const oldest = generations - ROTATE_KEEP // the oldest generation that survives
  // One more generation than the ledger keeps: the oldest must fall off.
  for (let generation = 1; generation <= generations; generation += 1) {
    pad()
    stats.append(relayDue(keyOf(generation), NOW + generation))
  }
  const names = readdirSync(stats.dir)
  assert.ok(names.includes('events.1.jsonl') && names.includes('events.2.jsonl'), 'two rotated generations are kept')
  assert.equal(existsSync(join(stats.dir, 'events.3.jsonl')), false, 'the generation beyond that is dropped')
  /** The one non-blank line of a ledger file: its padding is whitespace. */
  const record = name => JSON.parse(readFileSync(join(stats.dir, name), 'utf8').split('\n').find(text => text.trim() !== ''))
  assert.equal(record('events.2.jsonl').key, keyOf(oldest), 'the oldest surviving generation')
  assert.equal(record('events.1.jsonl').key, keyOf(oldest + 1))
  assert.equal(record('events.jsonl').key, keyOf(generations), 'the newest event is in the active file')
  // Everything surviving reloads, oldest first, and stays de-duplicated.
  const reloaded = new StatsStore({ dataDir: stats.dir, now: () => NOW + HOUR })
  reloaded.load()
  const surviving = Array.from({ length: ROTATE_KEEP + 1 }, (_unused, index) => keyOf(oldest + index))
  assert.deepEqual(reloaded.events.map(event => event.key), surviving)
  for (const key of surviving) assert.equal(reloaded.has(key), true)
  assert.equal(reloaded.append(relayDue(surviving[0], NOW + 2 * HOUR)), false)
  assert.equal(reloaded.append(relayDue(keyOf(1), NOW + 2 * HOUR)), true, 'the dropped generation is no longer known')
})

test('events past the retention are pruned at load and the file is compacted once', () => {
  const first = store()
  first.append(relayDue('relay_due#msg-fixture-old', NOW - 200 * DAY))
  first.append(relayDue('relay_due#msg-fixture-edge', NOW - 180 * DAY))
  first.append(relayDue('relay_due#msg-fixture-fresh', NOW - DAY))
  appendFileSync(first.eventsPath, '{"kind":"nonsense"}\n{ damaged\n')
  const second = new StatsStore({ dataDir: first.dir, retentionDays: 180, now: () => NOW })
  assert.deepEqual(second.load(), { events: 2, pruned: 1, sessions: 1 }, 'the surviving events rebuild one session row')
  assert.deepEqual(second.events.map(event => event.key), ['relay_due#msg-fixture-edge', 'relay_due#msg-fixture-fresh'])
  const text = readFileSync(second.eventsPath, 'utf8')
  assert.equal(text.includes('msg-fixture-old'), false, 'the pruned line is gone from disk')
  assert.equal(text.includes('damaged'), false, 'damaged lines are dropped as well')
  assert.equal(text.split('\n').filter(line => line !== '').length, 2)
  assert.equal(new StatsStore({ dataDir: first.dir, now: () => NOW }).load().pruned, 0, 'compacted once, not on every start')
  assert.equal(new StatsStore({ dataDir: first.dir, retentionDays: 365, now: () => NOW }).load().events, 2, 'a longer retention cannot bring a pruned event back')
})

test('active time is the total length of the segments: gaps of at most five minutes, whatever order the observations arrive in', () => {
  assert.equal(activeMsOf([]), 0)
  assert.equal(activeMsOf(undefined), 0)
  assert.equal(activeMsOf([0, 60_000, 120_000]), 120_000)
  assert.equal(activeMsOf([0, ACTIVITY_GAP_MS]), ACTIVITY_GAP_MS, 'the gap limit itself counts')
  assert.equal(activeMsOf([0, ACTIVITY_GAP_MS + 1]), 0)
  assert.equal(activeMsOf([0, 3 * HOUR, 3 * HOUR + 60_000]), 60_000, 'a long pause is not active time')
  assert.equal(activeMsOf([0, 60_000, 60_000, 30_000, 90_000]), 90_000, 'a repeated time is free, a late one counts')
  assert.equal(activeMsOf([Number.NaN, '1000', 2_000]), 1_000, 'non-numbers are skipped')
  // The segments of a list, and their total.
  assert.deepEqual(intervalsOf([600_000, 1_200_000, 0, 240_000, 240_000]), [[0, 240_000], [600_000, 600_000], [1_200_000, 1_200_000]])
  assert.deepEqual(intervalsOf('not a list'), [])
  assert.equal(sumIntervals([[0, 60_000], [120_000, 125_000]]), 65_000)
  assert.equal(sumIntervals(undefined), 0)

  const stats = store()
  const at = offset => NOW - 10 * HOUR + offset
  for (const offset of [0, MINUTE, 2 * MINUTE, 8 * MINUTE, 9 * MINUTE]) stats.noteActivity({ sessionId: 'session-fixture-1', at: at(offset), workspaceId: 'alpha' })
  // The same minute a second time: nothing changes.
  stats.noteActivity({ sessionId: 'session-fixture-1', at: at(MINUTE) })
  assert.equal(stats.session('session-fixture-1').activeMs, 3 * MINUTE)
  // A minute and a half, observed late (a backfill of the log): it joins the first segment.
  stats.noteActivity({ sessionId: 'session-fixture-1', at: at(150_000) })
  const session = stats.session('session-fixture-1')
  assert.deepEqual(session.intervals, [[at(0), at(150_000)], [at(8 * MINUTE), at(9 * MINUTE)]])
  assert.equal(session.activeMs, 210_000)
  assert.equal(session.firstSeen, at(0))
  assert.equal(session.lastSeen, at(9 * MINUTE))
  assert.deepEqual(stats.aggregate({ range: 'all' }).sessions[0], {
    id: 'session-fixture-1',
    cwd: null,
    workspaceId: 'alpha',
    firstSeen: at(0),
    lastSeen: at(9 * MINUTE),
    activeMs: 210_000,
    activeMsInRange: 210_000,
    wallMs: 9 * MINUTE,
    pressurePeak: 0,
    relayDue: 0,
    failovers: 0,
    routeSwitches: 0,
    compactionBlocked: 0,
    compactionGuardFailed: 0,
    bootstrap: false,
    bootstrapKind: null,
  })
  // A copy of a session does not share its segments with the store.
  session.intervals[0][1] = 0
  assert.deepEqual(stats.session('session-fixture-1').intervals, [[at(0), at(150_000)], [at(8 * MINUTE), at(9 * MINUTE)]])
  // The third minute seen late is five minutes away from the eighth: it fuses the two segments.
  stats.noteActivity({ sessionId: 'session-fixture-1', at: at(3 * MINUTE) })
  assert.deepEqual(stats.session('session-fixture-1').intervals, [[at(0), at(9 * MINUTE)]])
  assert.equal(stats.session('session-fixture-1').activeMs, 9 * MINUTE)
  // A header creation date older than the first observation becomes firstSeen.
  stats.noteActivity({ sessionId: 'session-fixture-2', at: NOW, firstSeen: NOW - 5 * DAY, workspaceId: 'alpha' })
  assert.equal(stats.session('session-fixture-2').firstSeen, NOW - 5 * DAY)
  assert.equal(stats.session('session-fixture-2').activeMs, 0)
  const rows = stats.aggregate({ range: 'all' }).sessions
  assert.equal(rows[0].id, 'session-fixture-2', 'newest first')
  assert.equal(rows[0].wallMs, 5 * DAY, 'wall time is lastSeen - firstSeen')
  assert.equal(rows[1].wallMs, 9 * MINUTE)
})

test('K3 P0-1: the newest observation arrives first, older history is backfilled twice, then a restart — nothing is lost and nothing counts twice', () => {
  const home = tempHome('stats-late')
  const dir = join(home, 'session-relay')
  const alpha = { workspaceId: 'alpha', label: 'Alpha', cwd: '/ws/alpha' }
  const id = 'session-fixture-late'
  const s = seconds => NOW - seconds * 1_000
  const observe = (store, times) => {
    for (const at of times) store.noteActivity({ sessionId: id, at, ...alpha })
  }

  // 1. The live guard sees the newest point of the session.
  const live = new StatsStore({ dataDir: dir, now: () => NOW })
  observe(live, [s(60)])
  assert.deepEqual(live.session(id).intervals, [[s(60), s(60)]])
  assert.equal(live.session(id).activeMs, 0)

  // 2. The first backfill pass reads a chunk of the earlier history.
  observe(live, [s(1_800), s(1_740), s(1_710)])
  assert.deepEqual(live.session(id).intervals, [[s(1_800), s(1_710)], [s(60), s(60)]])
  assert.equal(live.session(id).activeMs, 90_000)

  // 3. The second pass reaches further back, starts a segment of its own, and bridges up to the live point.
  observe(live, [s(1_860), s(700), s(400)])
  assert.deepEqual(live.session(id).intervals, [[s(1_860), s(1_710)], [s(700), s(400)], [s(60), s(60)]], 'one point extends backwards, the other two start a segment away from both neighbours')
  assert.equal(live.session(id).activeMs, 150_000 + 300_000)
  observe(live, [s(300)])
  const expected = [[s(1_860), s(1_710)], [s(700), s(60)]]
  assert.deepEqual(live.session(id).intervals, expected, 'a point within five minutes of two segments fuses them')
  assert.equal(live.session(id).activeMs, 150_000 + 640_000, 'the pre-fix store held 0 here: every late observation was dropped')
  assert.equal(live.aggregate({ range: '24h' }).totals.totalActiveMs, 790_000)

  // 4. The segments are what the index persists…
  assert.equal(live.flush(), 1)
  const persisted = JSON.parse(readFileSync(live.sessionsPath, 'utf8'))
  assert.deepEqual(persisted.sessions[0].intervals, expected)
  assert.equal(persisted.sessions[0].activeMs, 790_000)
  assert.equal(persisted.sessions[0].lastAt, s(60))

  // 5. …and what a restart loads: the history is still there.
  const restarted = new StatsStore({ dataDir: dir, now: () => NOW + MINUTE })
  assert.deepEqual(restarted.load(), { events: 0, pruned: 0, sessions: 1 })
  assert.deepEqual(restarted.session(id).intervals, expected)
  assert.equal(restarted.session(id).activeMs, 790_000)

  // 6. A forced backfill replays every point, in another order: still 790 seconds.
  observe(restarted, [s(400), s(1_740), s(700), s(60), s(1_800), s(1_710), s(300), s(1_860)])
  assert.equal(restarted.session(id).activeMs, 790_000, 'a repeated observation is free')
  assert.deepEqual(restarted.session(id).intervals, expected)
  assert.deepEqual(restarted.session(id).days, { [dayKey(NOW)]: 8 }, 'one mark per distinct observation time, none for a repeat')
  // 7. And the session goes on: the next live point joins the last segment.
  restarted.noteActivity({ sessionId: id, at: NOW + MINUTE, ...alpha })
  assert.deepEqual(restarted.session(id).intervals, [[s(1_860), s(1_710)], [s(700), NOW + MINUTE]])
  assert.equal(restarted.session(id).activeMs, 150_000 + 760_000)
})

test('segment boundaries: a repeated time, exactly five minutes, one millisecond more, a bridge, and a burst across midnight', () => {
  const alpha = { workspaceId: 'alpha' }
  const t0 = NOW - 10 * HOUR
  const stats = store()
  const segments = id => stats.session(id).intervals

  // A repeated time is one point, and marks its day once.
  stats.noteActivity({ sessionId: 'repeat', at: t0, ...alpha })
  stats.noteActivity({ sessionId: 'repeat', at: t0 })
  stats.noteActivity({ sessionId: 'repeat', at: t0, ...alpha })
  assert.deepEqual(segments('repeat'), [[t0, t0]])
  assert.equal(stats.session('repeat').activeMs, 0)
  assert.deepEqual(stats.session('repeat').days, { [dayKey(t0)]: 1 })

  // Exactly five minutes is one segment; one millisecond more is two.
  stats.noteActivity({ sessionId: 'exact', at: t0, ...alpha })
  stats.noteActivity({ sessionId: 'exact', at: t0 + ACTIVITY_GAP_MS })
  assert.deepEqual(segments('exact'), [[t0, t0 + ACTIVITY_GAP_MS]])
  assert.equal(stats.session('exact').activeMs, ACTIVITY_GAP_MS)
  stats.noteActivity({ sessionId: 'over', at: t0, ...alpha })
  stats.noteActivity({ sessionId: 'over', at: t0 + ACTIVITY_GAP_MS + 1 })
  assert.deepEqual(segments('over'), [[t0, t0], [t0 + ACTIVITY_GAP_MS + 1, t0 + ACTIVITY_GAP_MS + 1]])
  assert.equal(stats.session('over').activeMs, 0)
  // A time between the two reaches both: the segments fuse.
  stats.noteActivity({ sessionId: 'over', at: t0 + ACTIVITY_GAP_MS })
  assert.deepEqual(segments('over'), [[t0, t0 + ACTIVITY_GAP_MS + 1]])
  assert.equal(stats.session('over').activeMs, ACTIVITY_GAP_MS + 1)

  // A late time joins only the segment it is close to: before, or after.
  stats.noteActivity({ sessionId: 'after', at: t0, ...alpha })
  stats.noteActivity({ sessionId: 'after', at: t0 + 10 * MINUTE })
  stats.noteActivity({ sessionId: 'after', at: t0 + 8 * MINUTE })
  assert.deepEqual(segments('after'), [[t0, t0], [t0 + 8 * MINUTE, t0 + 10 * MINUTE]])
  assert.equal(stats.session('after').activeMs, 2 * MINUTE)
  stats.noteActivity({ sessionId: 'before', at: t0, ...alpha })
  stats.noteActivity({ sessionId: 'before', at: t0 + 10 * MINUTE })
  stats.noteActivity({ sessionId: 'before', at: t0 + 2 * MINUTE })
  assert.deepEqual(segments('before'), [[t0, t0 + 2 * MINUTE], [t0 + 10 * MINUTE, t0 + 10 * MINUTE]])
  assert.equal(stats.session('before').activeMs, 2 * MINUTE)

  // A time a segment already covers changes nothing at all.
  stats.noteActivity({ sessionId: 'inside', at: t0, ...alpha })
  stats.noteActivity({ sessionId: 'inside', at: t0 + 4 * MINUTE })
  stats.noteActivity({ sessionId: 'inside', at: t0 + 2 * MINUTE })
  assert.deepEqual(segments('inside'), [[t0, t0 + 4 * MINUTE]])
  assert.equal(stats.session('inside').activeMs, 4 * MINUTE)
  assert.deepEqual(stats.session('inside').days, { [dayKey(t0)]: 2})

  // A burst across midnight is one segment and marks both of its days.
  const night = new Date(2026, 11, 8, 23, 58).getTime()
  const midnight = store()
  midnight.noteActivity({ sessionId: 'night', at: night, ...alpha })
  midnight.noteActivity({ sessionId: 'night', at: night + 4 * MINUTE })
  assert.notEqual(dayKey(night), dayKey(night + 4 * MINUTE))
  assert.deepEqual(midnight.session('night').intervals, [[night, night + 4 * MINUTE]])
  assert.equal(midnight.session('night').activeMs, 4 * MINUTE)
  const byDay = midnight.aggregate({ range: 'all' }).byDay
  assert.deepEqual(byDay.map(row => [row.date, row.activeSessions]), [[dayKey(night), 1], [dayKey(night + 4 * MINUTE), 1], [dayKey(NOW), 0]])
  assert.deepEqual(
    ['24h', '7d', 'all'].map(range => midnight.aggregate({ range }).sessions.map(row => row.activeMsInRange)),
    [[], [4 * MINUTE], [4 * MINUTE]],
    'two nights ago: the last 24 hours do not list the session at all; the week holds the whole burst',
  )
})

test('a session keeps at most INTERVAL_LIMIT segments; beyond it the two oldest adjacent ones fuse into their span', () => {
  assert.equal(INTERVAL_LIMIT, 256)
  const burst = MINUTE
  const step = 10 * MINUTE
  const start = NOW - 40 * HOUR
  // Bursts ten minutes apart: more than the gap, so every burst is a segment of its own.
  assert.equal(intervalsOf(Array.from({ length: INTERVAL_LIMIT + 1 }, (_unused, index) => index * step)).length, INTERVAL_LIMIT + 1, 'the pure function has no cap; the store has')

  const first = store()
  for (let index = 0; index < INTERVAL_LIMIT; index += 1) {
    first.noteActivity({ sessionId: 'session-fixture-cap', at: start + index * step, workspaceId: 'alpha' })
    first.noteActivity({ sessionId: 'session-fixture-cap', at: start + index * step + burst })
  }
  assert.equal(first.session('session-fixture-cap').intervals.length, INTERVAL_LIMIT, 'exactly at the limit nothing is fused')
  assert.equal(first.session('session-fixture-cap').activeMs, INTERVAL_LIMIT * burst)

  // One more burst: the two oldest fuse into the span of both (11 minutes instead of 2); the newest 255 stay exact.
  const last = start + INTERVAL_LIMIT * step
  first.noteActivity({ sessionId: 'session-fixture-cap', at: last, workspaceId: 'alpha' })
  first.noteActivity({ sessionId: 'session-fixture-cap', at: last + burst })
  const session = first.session('session-fixture-cap')
  assert.equal(session.intervals.length, INTERVAL_LIMIT)
  assert.deepEqual(session.intervals[0], [start, start + step + burst])
  assert.deepEqual(session.intervals[1], [start + 2 * step, start + 2 * step + burst])
  assert.deepEqual(session.intervals.at(-1), [last, last + burst])
  assert.equal(session.activeMs, 11 * MINUTE + (INTERVAL_LIMIT - 1) * MINUTE, 'an upper approximation: no observed time is lost')
  assert.equal(first.aggregate({ range: 'all' }).totals.totalActiveMs, session.activeMs)

  // The limit holds across a reload, and for whatever is observed afterwards.
  first.flush()
  const again = new StatsStore({ dataDir: first.dir, now: () => NOW })
  again.load()
  assert.deepEqual(again.session('session-fixture-cap').intervals, session.intervals)
  assert.equal(again.session('session-fixture-cap').activeMs, session.activeMs)
  again.noteActivity({ sessionId: 'session-fixture-cap', at: last + 2 * step, workspaceId: 'alpha' })
  assert.equal(again.session('session-fixture-cap').intervals.length, INTERVAL_LIMIT)
  assert.deepEqual(again.session('session-fixture-cap').intervals[0], [start, start + 2 * step + burst], 'the oldest pair fused again')
  // The fused-in pause (nine minutes) is the only thing the total gained.
  assert.equal(again.session('session-fixture-cap').activeMs, session.activeMs + step - burst)
  // A late point inside what was fused is already covered: nothing changes.
  again.noteActivity({ sessionId: 'session-fixture-cap', at: start + 2 * step + 30_000 })
  assert.equal(again.session('session-fixture-cap').activeMs, session.activeMs + step - burst)
  assert.equal(again.session('session-fixture-cap').intervals.length, INTERVAL_LIMIT)
})

test('sessions.json of an earlier version (no segments) loads as one approximate segment, and never throws', () => {
  const dir = join(tempHome('stats-legacy'), 'session-relay')
  mkdirSync(dir, { recursive: true })
  const recent = NOW - 3 * DAY
  const write = sessions => writeFileSync(join(dir, 'sessions.json'), `${JSON.stringify({ v: 1, updatedAt: new Date(NOW).toISOString(), sessions }, null, 1)}\n`)
  write([
    // What 0.2.0 wrote: a total, and the times to place it by.
    { id: 'session-fixture-legacy', cwd: '/ws/alpha', workspaceId: 'alpha', label: 'Alpha', root: null, matched: true, firstSeen: NOW - 10 * DAY, lastSeen: recent, lastAt: recent, activeMs: 2 * MINUTE, pressurePeak: 100, relayDue: 1, failovers: 0, days: { [dayKey(recent)]: 1 } },
    // A session that was only seen has no total at all.
    { id: 'session-fixture-legacy-seen', cwd: '/ws/other', matched: false, firstSeen: NOW - HOUR, lastSeen: NOW - HOUR },
    // A total without a time to place it by: kept out of the timeline.
    { id: 'session-fixture-legacy-bare', matched: true, activeMs: 5 * MINUTE },
    // Unreadable segments fall back to the single-segment form…
    { id: 'session-fixture-garbage', matched: true, firstSeen: NOW - HOUR, lastSeen: NOW, activeMs: MINUTE, intervals: 'garbage' },
    // …and a readable list loses only its unreadable pairs (a reversed pair is its span).
    { id: 'session-fixture-reversed', matched: true, firstSeen: NOW - HOUR, lastSeen: NOW, activeMs: 0, intervals: [[NOW - 600_000, 'x'], [NOW - 60_000, NOW - 120_000], null, [NOW - 30_000, NOW]] },
    { id: 'session-fixture-empty-list', matched: true, firstSeen: NOW - HOUR, lastSeen: NOW, activeMs: 3 * MINUTE, intervals: [] },
  ])
  const stats = new StatsStore({ dataDir: dir, now: () => NOW })
  assert.deepEqual(stats.load(), { events: 0, pruned: 0, sessions: 6 })
  const segment = (id, intervals, activeMs) => {
    const session = stats.session(id)
    assert.deepEqual(session.intervals, intervals, id)
    assert.equal(session.activeMs, activeMs, id)
  }
  segment('session-fixture-legacy', [[recent - 2 * MINUTE, recent]], 2 * MINUTE)
  segment('session-fixture-legacy-seen', [], 0)
  segment('session-fixture-legacy-bare', [], 0)
  segment('session-fixture-garbage', [[NOW - MINUTE, NOW]], MINUTE)
  segment('session-fixture-reversed', [[NOW - 120_000, NOW]], 120_000)
  segment('session-fixture-empty-list', [[NOW - 3 * MINUTE, NOW]], 3 * MINUTE)
  assert.equal(stats.session('session-fixture-legacy').relayDue, 1, 'the other fields are untouched')

  // The session goes on from the approximation, and the index comes back in the new form.
  stats.noteActivity({ sessionId: 'session-fixture-legacy', at: recent + MINUTE, workspaceId: 'alpha', label: 'Alpha', cwd: '/ws/alpha' })
  assert.deepEqual(stats.session('session-fixture-legacy').intervals, [[recent - 2 * MINUTE, recent + MINUTE]])
  stats.flush()
  const persisted = JSON.parse(readFileSync(stats.sessionsPath, 'utf8'))
  assert.deepEqual(persisted.sessions.find(row => row.id === 'session-fixture-legacy').intervals, [[recent - 2 * MINUTE, recent + MINUTE]])
  assert.deepEqual(persisted.sessions.find(row => row.id === 'session-fixture-legacy-seen').intervals, [])
  const week = stats.aggregate({ range: '7d' })
  assert.deepEqual(
    Object.fromEntries(week.sessions.map(row => [row.id, [row.activeMs, row.activeMsInRange]])),
    {
      'session-fixture-legacy': [3 * MINUTE, 3 * MINUTE],
      'session-fixture-garbage': [MINUTE, MINUTE],
      'session-fixture-reversed': [120_000, 120_000],
      'session-fixture-empty-list': [3 * MINUTE, 3 * MINUTE],
    },
    'listed: the monitored sessions seen inside the week; the approximation lies where the row placed it',
  )
})

test('K3 P0-2: a range counts the active time inside its window, not the lifetime of the sessions it lists', () => {
  assert.equal(activeMsInWindow([[0, 10]], 5, 20), 5, 'cut at the start of the window')
  assert.equal(activeMsInWindow([[0, 10]], 10, 20), 0, 'a segment that ends where the window starts is outside')
  assert.equal(activeMsInWindow([[-5, 15]], 0, 10), 10, 'cut at both edges')
  assert.equal(activeMsInWindow([[0, 10], [30, 35]], 5, 32), 5 + 2, 'segment by segment')
  assert.equal(activeMsInWindow([], 0, 10), 0)
  assert.equal(activeMsInWindow(undefined, 0, 10), 0)

  const stats = store()
  const alpha = { workspaceId: 'alpha', label: 'Alpha', cwd: '/ws/alpha' }
  const observe = (id, times) => {
    for (const at of times) stats.noteActivity({ sessionId: id, at, ...alpha })
  }
  // Active for two minutes eight days ago, and seen again now: the last 24 hours and the last 7 days hold none of it.
  observe('s-old', [NOW - 8 * DAY, NOW - 8 * DAY + 2 * MINUTE, NOW])
  for (const range of ['24h', '7d']) {
    const view = stats.aggregate({ range })
    assert.equal(view.sessions.length, 1, `${range}: the session is listed, it was seen inside the range`)
    assert.deepEqual(view.sessions.map(row => [row.activeMs, row.activeMsInRange]), [[2 * MINUTE, 0]], range)
    assert.deepEqual([view.totals.totalActiveMs, view.totals.avgActiveMs], [0, 0], `${range}: the pre-fix store answered 120000 / 120000`)
  }
  assert.deepEqual(
    ['30d', 'all'].map(range => stats.aggregate({ range }).totals.totalActiveMs),
    [2 * MINUTE, 2 * MINUTE],
  )

  // A single observation inside the range is no active time.
  observe('s-once', [NOW - HOUR])
  // A burst that straddles the start of the range: the part inside counts, the rest does not.
  const since = rangeStart('24h', NOW)
  observe('s-edge', [since - 2 * MINUTE, since + 3 * MINUTE])
  const day = stats.aggregate({ range: '24h' })
  assert.deepEqual(day.sessions.map(row => [row.id, row.activeMs, row.activeMsInRange]), [
    ['s-old', 2 * MINUTE, 0],
    ['s-once', 0, 0],
    ['s-edge', 5 * MINUTE, 3 * MINUTE],
  ])
  assert.deepEqual([day.totals.monitoredSessions, day.totals.totalActiveMs, day.totals.avgActiveMs], [3, 3 * MINUTE, MINUTE], 'the average is per listed session')

  // The same at the start of the week, from each range.
  const weekStart = rangeStart('7d', NOW)
  observe('s-week', [weekStart - MINUTE, weekStart + 4 * MINUTE])
  const inRange = id => stats.aggregate({ range: '7d' }).sessions.find(row => row.id === id).activeMsInRange
  assert.deepEqual(['s-week', 's-edge', 's-old'].map(inRange), [4 * MINUTE, 5 * MINUTE, 0])
  assert.deepEqual(
    ['24h', '7d', '30d', 'all'].map(range => stats.aggregate({ range }).sessions.filter(row => row.id === 's-week').map(row => row.activeMsInRange)),
    [[], [4 * MINUTE], [5 * MINUTE], [5 * MINUTE]],
    'outside the 24 hours the session is not even listed',
  )
  // A segment never reaches past "now": a clock that ran ahead is cut at the window's end.
  observe('s-ahead', [NOW - MINUTE, NOW + 2 * MINUTE])
  assert.deepEqual(stats.aggregate({ range: '24h' }).sessions.filter(row => row.id === 's-ahead').map(row => [row.activeMs, row.activeMsInRange]), [[3 * MINUTE, MINUTE]])
})

test('sessions beyond maxSessions are evicted by lastSeen when the index is flushed', () => {
  const stats = store({ maxSessions: 100 })
  for (let index = 0; index < 250; index += 1) stats.noteActivity({ sessionId: `session-fixture-${String(index).padStart(3, '0')}`, at: NOW - index * MINUTE })
  assert.equal(stats.sessions.size, 250, 'eviction happens at flush time')
  assert.equal(stats.flush(), 100)
  assert.equal(stats.allSessions().length, 100)
  assert.equal(stats.session('session-fixture-249'), undefined, 'the oldest are dropped')
  assert.equal(stats.session('session-fixture-000').lastSeen, NOW, 'the most recent stay')
  stats.configure({ maxSessions: 1_000 })
  stats.noteActivity({ sessionId: 'session-fixture-new', at: NOW + MINUTE })
  assert.equal(stats.flush(), 101)
  stats.configure({ maxSessions: 0, retentionDays: -1 })
  assert.equal(stats.maxSessions, 1_000, 'nonsense values are ignored')
  assert.equal(stats.retentionDays, 180)
})

test('seenCwds lists distinct cwds, most recent first, with the matching rule', () => {
  const stats = store()
  stats.noteActivity({ sessionId: 'a', at: NOW, cwd: '/ws/alpha/sub', workspaceId: 'alpha', label: 'Alpha' })
  stats.noteActivity({ sessionId: 'b', at: NOW - MINUTE, cwd: '/ws/alpha/sub', workspaceId: 'alpha', label: 'Alpha' })
  stats.noteSeen({ sessionId: 'c', at: NOW - 2 * MINUTE, cwd: '/ws/other' })
  stats.noteSeen({ sessionId: 'd', at: NOW - 3 * MINUTE, cwd: '/ws/other' })
  stats.noteSeen({ sessionId: 'e', at: NOW })
  assert.deepEqual(stats.seenCwds(), [
    { cwd: '/ws/alpha/sub', workspaceId: 'alpha', label: 'Alpha', matched: true, lastSeen: NOW, sessions: 2 },
    { cwd: '/ws/other', workspaceId: null, label: null, matched: false, lastSeen: NOW - 2 * MINUTE, sessions: 2 },
  ])
  assert.deepEqual(stats.seenCwds(1).map(row => row.cwd), ['/ws/alpha/sub'])
  assert.equal(stats.aggregate({ range: 'all' }).totals.monitoredSessions, 2, 'an unseen cwd adds no monitored session')
  // Activity without a workspace id is recorded but not monitored.
  stats.noteActivity({ sessionId: 'f', at: NOW })
  assert.equal(stats.session('f').matched, false)
  assert.equal(stats.aggregate({ range: 'all' }).totals.monitoredSessions, 2)
})

/** A ledger with two monitored workspaces, events of every kind and three handoff rows. */
function scenario() {
  const stats = store()
  const alpha = { workspaceId: 'alpha', label: 'Alpha', cwd: '/ws/alpha', root: '/ws/alpha' }
  const beta = { workspaceId: 'beta', label: 'Beta', cwd: '/ws/beta', root: '/ws/beta' }
  stats.noteActivity({ sessionId: 's1', at: NOW - 12 * MINUTE, ...alpha, firstSeen: NOW - 2 * DAY, pressure: 300_000 })
  stats.noteActivity({ sessionId: 's1', at: NOW - 8 * MINUTE, ...alpha })
  stats.noteActivity({ sessionId: 's1', at: NOW - 4 * MINUTE, ...alpha })
  stats.noteActivity({ sessionId: 's2', at: NOW - 8 * DAY, ...beta, pressure: 100_000 })
  stats.noteActivity({ sessionId: 's2', at: NOW - 8 * DAY + 2 * MINUTE, ...beta })
  stats.noteSeen({ sessionId: 's3', at: NOW, cwd: '/ws/other' })
  stats.append(relayDue('r1', NOW - 2 * HOUR, { sessionId: 's1', pressureTokens: 455_000 }))
  stats.append(relayDue('r2', NOW - 26 * HOUR, { sessionId: 's1', pressureTokens: 460_000 }))
  stats.append(relayDue('r3', NOW - 8 * DAY, { sessionId: 's2', workspaceId: 'beta', cwd: '/ws/beta', pressureTokens: 470_000 }))
  stats.append({ kind: 'failover', key: 'f1', at: NOW - 25 * HOUR, sessionId: 's1', workspaceId: 'alpha', from: 'ollama', to: { provider: 'ollama-b', model: 'm', priority: 'B' } })
  stats.append({ kind: 'reviewer_pick', at: NOW - 3 * HOUR, sessionId: 's1', provider: 'kimi-a', model: 'k3.1-pro', strategy: 'first-available' })
  stats.append({ kind: 'reviewer_pick', at: NOW - 3 * HOUR, sessionId: 's1', provider: 'kimi-b', model: 'k3.1-pro', strategy: 'first-available' })
  for (const key of ['g1', 'g2', 'g3']) stats.append({ kind: 'bootstrap_grant', key, at: NOW - 26 * HOUR, sessionId: 's1', workspaceId: 'alpha', handoff: `docs/relay/${key}.md`, sha256: key.padEnd(64, '0') })
  const handoffs = [
    { id: 'h1', workspaceId: 'alpha', at: NOW - 5 * DAY, approval: { reviewer: 'kimi-a/k3.1-pro' } },
    { id: 'h2', workspaceId: 'beta', at: NOW - 40 * HOUR, approval: { reviewer: 'kimi-b/k3.1-pro' } },
    { id: 'h3', workspaceId: 'alpha', at: NOW - 200 * DAY, approval: { reviewer: 'someone-else' } },
  ]
  const options = { handoffs, rules: [pathRule('/ws/alpha', { id: 'alpha', label: 'Alpha' }), pathRule('/ws/beta', { id: 'beta', label: 'Beta' })], reviewerCandidates: demoConfig('/ws').reviewers.candidates }
  return { stats, handoffs, options }
}

test('totals: every KPI, and handoffs come from the scan alone — never from bootstrap events', () => {
  const { stats, options } = scenario()
  const { totals } = stats.aggregate({ range: 'all', ...options })
  assert.deepEqual(totals, {
    monitoredSessions: 2,
    activeSessions: 1,
    relayDue: 3,
    handoffs: 3,
    failovers: 1,
    routeSwitches: 0,
    compactionBlocked: 0,
    compactionGuardLost: 0,
    compactionGuardFailed: 0,
    reviewerPicks: 2,
    avgActiveMs: 5 * MINUTE,
    totalActiveMs: 10 * MINUTE,
    peakPressure: 470_000,
  })
  // Without scanned handoff rows the count is zero, bootstrap events notwithstanding.
  assert.equal(stats.aggregate({ range: 'all', ...options, handoffs: [] }).totals.handoffs, 0)
  assert.equal(stats.aggregate({ range: 'all', ...options, handoffs: undefined }).totals.handoffs, 0)
  assert.equal(stats.aggregate({ range: 'all', ...options, handoffs: 'garbage' }).totals.handoffs, 0)
})

test('range filters events, sessions and handoffs: 24h, 7d, 30d, all', () => {
  const { stats, options } = scenario()
  assert.equal(rangeStart('24h', NOW), NOW - DAY)
  assert.equal(rangeStart('7d', NOW), NOW - 7 * DAY)
  assert.equal(rangeStart('30d', NOW), NOW - 30 * DAY)
  assert.equal(rangeStart('all', NOW), 0)
  assert.equal(rangeStart('fortnight', NOW), null, 'unknown ranges are refused by the caller')

  const day = stats.aggregate({ range: '24h', ...options })
  assert.deepEqual(day.totals, { monitoredSessions: 1, activeSessions: 1, relayDue: 1, handoffs: 0, failovers: 0, routeSwitches: 0, compactionBlocked: 0, compactionGuardLost: 0, compactionGuardFailed: 0, reviewerPicks: 2, avgActiveMs: 8 * MINUTE, totalActiveMs: 8 * MINUTE, peakPressure: 460_000 })
  assert.deepEqual(day.sessions.map(session => session.id), ['s1'])
  assert.deepEqual(day.sessions.map(session => [session.activeMs, session.activeMsInRange]), [[8 * MINUTE, 8 * MINUTE]], 'a row keeps the lifetime total next to the part inside the range')
  assert.deepEqual(day.byDay.map(row => row.date), [dayKey(NOW - DAY), dayKey(NOW)], 'continuous local days through today')
  assert.deepEqual(day.byDay.map(row => row.relayDue), [0, 1])
  assert.deepEqual(day.byDay.map(row => row.activeSessions), [0, 1])
  assert.deepEqual(day.byDay.map(row => [row.handoffs, row.failovers]), [[0, 0], [0, 0]])

  const week = stats.aggregate({ range: '7d', ...options })
  assert.deepEqual(week.totals, { monitoredSessions: 1, activeSessions: 1, relayDue: 2, handoffs: 2, failovers: 1, routeSwitches: 0, compactionBlocked: 0, compactionGuardLost: 0, compactionGuardFailed: 0, reviewerPicks: 2, avgActiveMs: 8 * MINUTE, totalActiveMs: 8 * MINUTE, peakPressure: 460_000 })
  // A rolling window that starts mid-day spans one calendar day more than its length.
  assert.equal(week.byDay.length, 8)
  assert.equal(week.byDay[0].date, dayKey(NOW - 7 * DAY))
  assert.equal(week.byDay.at(-1).date, dayKey(NOW))
  assert.equal(week.byDay.reduce((sum, row) => sum + row.relayDue, 0), 2)
  assert.equal(week.byDay.reduce((sum, row) => sum + row.failovers, 0), 1)
  assert.equal(week.byDay.reduce((sum, row) => sum + row.handoffs, 0), 2, 'both handoffs of the week are inside its day buckets')
  assert.equal(week.byDay.find(row => row.date === dayKey(NOW - 25 * HOUR)).failovers, 1)

  const month = stats.aggregate({ range: '30d', ...options })
  assert.deepEqual(month.totals, { monitoredSessions: 2, activeSessions: 1, relayDue: 3, handoffs: 2, failovers: 1, routeSwitches: 0, compactionBlocked: 0, compactionGuardLost: 0, compactionGuardFailed: 0, reviewerPicks: 2, avgActiveMs: 5 * MINUTE, totalActiveMs: 10 * MINUTE, peakPressure: 470_000 })
  assert.equal(month.byDay.length, 31)
  assert.equal(month.byDay[0].date, dayKey(NOW - 30 * DAY))
  assert.deepEqual(month.sessions.map(session => [session.id, session.activeMs, session.activeMsInRange]), [['s1', 8 * MINUTE, 8 * MINUTE], ['s2', 2 * MINUTE, 2 * MINUTE]], 'the whole month holds every segment of both sessions')
  assert.equal(month.byDay.reduce((sum, row) => sum + row.relayDue, 0), 3)
  assert.equal(month.byDay.reduce((sum, row) => sum + row.handoffs, 0), 2)
  assert.equal(month.byDay.reduce((sum, row) => sum + row.activeSessions, 0), 2, 'one day with activity per monitored session')

  const all = stats.aggregate({ range: 'all', ...options })
  assert.equal(all.totals.handoffs, 3, 'a handoff older than the day buckets still counts')
  assert.equal(all.byDay.length, 9, 'the all-range buckets start at the first monitored session')
  assert.equal(all.byDay[0].date, dayKey(NOW - 8 * DAY))
  assert.equal(all.byDay.reduce((sum, row) => sum + row.handoffs, 0), 2, '…so the 200-day-old handoff is outside the buckets')
  // The default range is 7d and the session cap is 200.
  assert.equal(stats.aggregate(options).range, '7d')
  assert.equal(stats.aggregate({ range: 'nonsense', ...options }).range, '7d')
  assert.equal(stats.aggregate({ range: 'all', limitSessions: 1, ...options }).sessions.length, 1)
  assert.equal(stats.aggregate({ range: 'all', limitSessions: 0, ...options }).sessions.length, 2, 'zero or invalid means the default limit')
  assert.equal(stats.aggregate({ range: 'all', limitSessions: -5, ...options }).sessions.length, 1, 'a negative limit is clamped to one row')
  assert.ok(stats.aggregate({ range: 'all', limitSessions: 10_000, ...options }).sessions.length <= SESSIONS_LIMIT)
  assert.equal(BY_DAY_LIMIT, 90)
})

test('byWorkspace, byReviewer and the session rows', () => {
  const { stats, options } = scenario()
  const all = stats.aggregate({ range: 'all', ...options })
  assert.deepEqual(all.byWorkspace, [
    { workspaceId: 'alpha', label: 'Alpha', sessions: 1, relayDue: 2, handoffs: 2 },
    { workspaceId: 'beta', label: 'Beta', sessions: 1, relayDue: 1, handoffs: 1 },
  ])
  assert.deepEqual(
    all.byReviewer.map(row => `${row.provider ?? '?'}/${row.model}:${row.picks}/${row.handoffs}`),
    ['kimi-a/k3.1-pro:1/1', 'kimi-b/k3.1-pro:1/1', '?/someone-else:0/1'],
    'picks come from reviewer_pick events, handoffs from the approval records',
  )
  assert.deepEqual(
    all.sessions.map(session => [session.id, session.workspaceId, session.activeMs, session.wallMs, session.pressurePeak, session.relayDue, session.failovers, session.bootstrap, session.bootstrapKind]),
    [['s1', 'alpha', 8 * MINUTE, 2 * DAY - 4 * MINUTE, 460_000, 2, 1, true, 'granted'], ['s2', 'beta', 2 * MINUTE, 2 * MINUTE, 470_000, 1, 0, false, null]],
  )
  assert.deepEqual(all.sessions.map(session => session.activeMsInRange), [8 * MINUTE, 2 * MINUTE], 'the all-range rows: in range is the lifetime')
  // Without configured rules the rows fall back to the label the sessions carry.
  const extra = stats.aggregate({ range: 'all', ...options, rules: [] })
  assert.deepEqual(extra.byWorkspace.map(row => row.label), ['Alpha', 'Beta'])
  // Many rules are capped; the table always names the configured ones first.
  const many = stats.aggregate({ range: 'all', ...options, rules: Array.from({ length: 40 }, (_, index) => pathRule(`/ws/rule-${index}`, { id: `rule-${index}` })) })
  assert.equal(many.byWorkspace.length, 20)
  // Without candidates an approval reviewer is kept with an unknown provider.
  const bare = stats.aggregate({ range: 'all', ...options, reviewerCandidates: [] })
  assert.equal(bare.byReviewer.length, 3)
})

test('the aggregate cache lives five seconds and is invalidated by new events', () => {
  const time = clock(NOW)
  const stats = new StatsStore({ dataDir: join(tempHome('stats-cache'), 'session-relay'), now: time.fn })
  stats.append(relayDue('r1', NOW))
  const first = stats.aggregate({ range: 'all' })
  assert.equal(stats.aggregate({ range: 'all' }), first, 'the same object is handed back inside the cache window')
  time.tick(4_000)
  assert.equal(stats.aggregate({ range: 'all' }), first)
  time.tick(1_001)
  const second = stats.aggregate({ range: 'all' })
  assert.notEqual(second, first, 'expired after five seconds')
  stats.append(relayDue('r2', NOW + 6_000))
  const third = stats.aggregate({ range: 'all' })
  assert.notEqual(third, second, 'a new event invalidates the cache')
  assert.equal(third.totals.relayDue, 2)
  // Every input of the aggregate is part of the cache key.
  assert.equal(stats.aggregate({ range: 'all', limitSessions: SESSIONS_LIMIT }), third, 'the default session limit is the same query')
  const varied = [
    { range: '7d' },
    { range: 'all', limitSessions: 5 },
    { range: 'all', handoffs: [{ id: 'h1', at: NOW, workspaceId: 'alpha' }] },
    { range: 'all', rules: [{ id: 'x' }] },
    { range: 'all', reviewerCandidates: [{ id: 'c', provider: 'p', model: 'm' }] },
  ]
  for (const query of varied) assert.notEqual(stats.aggregate(query), third, JSON.stringify(query))
  // The cache holds the most recent query; repeating it is free.
  const latest = varied.at(-1)
  const cached = stats.aggregate(latest)
  assert.equal(stats.aggregate(latest), cached)
  assert.notEqual(stats.aggregate({ range: 'all' }), cached, 'a different query replaces the cached one')
})

test('the key set is bounded with the oldest identity evicted first', () => {
  const stats = store()
  for (let index = 0; index < KEY_LIMIT + 500; index += 1) stats.remember(`relay_due#k${index}`)
  assert.equal(stats.keys.size, KEY_LIMIT)
  assert.equal(stats.has('relay_due#k0'), false, 'the oldest key made room')
  assert.equal(stats.has(`relay_due#k${KEY_LIMIT + 499}`), true)
  assert.equal(stats.exportedKeys().length, PERSIST_KEY_LIMIT, 'only the most recent keys travel through the watermark file')
  assert.equal(stats.exportedKeys().at(-1), `relay_due#k${KEY_LIMIT + 499}`)
  assert.equal(stats.exportedKeys(2).length, 2)
  stats.rememberKeys(['a', 'b', 42, null, '', 'a'])
  assert.equal(stats.has('a') && stats.has('b'), true)
  assert.equal(stats.has(''), false)
  assert.equal(stats.has(undefined), false)
})

test('reset clears events, sessions and keys but leaves the configured limits alone', () => {
  const stats = store()
  stats.append(relayDue('r1', NOW))
  stats.noteActivity({ sessionId: 's1', at: NOW, workspaceId: 'alpha' })
  stats.flush()
  appendFileSync(join(stats.dir, `events.${ROTATE_KEEP + 1}.jsonl`), '')
  stats.reset()
  assert.deepEqual(stats.events, [])
  assert.equal(stats.sessions.size, 0)
  assert.equal(stats.has('relay_due#r1'), false)
  assert.equal(existsSync(stats.eventsPath), false)
  assert.equal(existsSync(stats.sessionsPath), false)
  assert.equal(existsSync(join(stats.dir, `events.${ROTATE_KEEP + 1}.jsonl`)), false, 'the overflow file of the rotation is removed too')
  assert.equal(stats.retentionDays, 180, 'configure() values are kept')
  assert.deepEqual(stats.aggregate({ range: 'all' }).totals.relayDue, 0)
})

test('live injection → forced backfill: the relay_due is counted once, across restarts too', async () => {
  const home = tempHome('stats-live')
  const workspace = join(home, 'ws')
  mkdirSync(workspace, { recursive: true })
  const time = clock(NOW)
  const made = makeCtx({ pressure: 460_000 })
  const plugin = mountPlugin(made.ctx, demoConfig(workspace), { home, now: time.fn })
  const id = 'session-fixture-live'
  const agent = makeAgent({ cwd: workspace, id, createdAt: NOW - 3 * HOUR })
  const notice = (await preStep(made, { agent })).messages[0]
  assert.equal(plugin.stats.aggregate({ range: 'all' }).totals.relayDue, 1)

  // DSH flushes the session log in three frames: header + step, the notice + reply, a later step.
  const header = sessionHeader({ id, cwd: workspace, createdAt: NOW - 3 * HOUR })
  writeSessionLog({
    sessionsDir: plugin.sessionsDir,
    cwd: workspace,
    id,
    header,
    frames: 3,
    events: [
      userEvent({ seq: 0, time: NOW - MINUTE, id: 'msg-fixture-user', text: 'go on' }),
      logEventOf(notice, { seq: 1, time: NOW }),
      otherEvent({ seq: 2, time: NOW + 30_000 }),
      otherEvent({ seq: 3, time: NOW + MINUTE }),
    ],
  })
  const forced = await plugin.runBackfill({ force: true })
  assert.equal(forced.started, true)
  assert.equal(forced.summary.filesScanned, 1)
  assert.equal(forced.summary.relayDue, 0, 'the backfilled copy of the live notice is not a new event')
  assert.equal(forced.summary.eventsImported, 0)
  assert.equal(plugin.stats.aggregate({ range: 'all' }).totals.relayDue, 1)
  assert.equal(plugin.stats.session(id).relayDue, 1)
  assert.deepEqual(plugin.stats.recent({ kind: 'relay_due' }).map(event => [event.key, event.origin]), [[`relay_due#${notice.id}`, 'live']], 'the live record is the one that stays')
  // The log holds the minute before the live observation as well as the one after it.
  assert.equal(plugin.stats.session(id).activeMs, 2 * MINUTE, 'the earlier event of the log is activity too: it is not dropped for arriving after the live observation')
  plugin.dispose()

  // A restart loses nothing: the ledger keys keep the identity.
  const again = mountPlugin(makeCtx().ctx, demoConfig(workspace), { home, now: time.fn })
  assert.equal(again.stats.has(`relay_due#${notice.id}`), true)
  const refilled = await again.runBackfill({ force: true })
  assert.equal(refilled.summary.relayDue, 0)
  assert.equal(again.stats.aggregate({ range: 'all' }).totals.relayDue, 1)

  // The other way round: a notice that only the log knows is imported once,
  // and a later live report of the same message is refused.
  const only = logEventOf(notice, { seq: 1, time: NOW + HOUR })
  only.data.id = 'msg-fixture-log-only'
  writeSessionLog({ sessionsDir: again.sessionsDir, cwd: workspace, id: 'session-fixture-log-only', header: sessionHeader({ id: 'session-fixture-log-only', cwd: workspace }), events: [only] })
  assert.equal((await again.runBackfill()).summary.relayDue, 1)
  assert.equal(again.stats.append({ kind: 'relay_due', key: 'relay_due#msg-fixture-log-only', origin: 'live', at: NOW + 2 * HOUR, sessionId: 'session-fixture-log-only' }), false)
  assert.equal((await again.runBackfill({ force: true })).summary.relayDue, 0)
  assert.equal(again.stats.aggregate({ range: 'all' }).totals.relayDue, 2)
  again.dispose()
})

test('retention pruning does not let a forced backfill resurrect a pruned event', async () => {
  const home = tempHome('stats-retention')
  const workspace = join(home, 'ws')
  mkdirSync(workspace, { recursive: true })
  const old = NOW - 200 * DAY
  const header = sessionHeader({ id: 'session-fixture-old', cwd: workspace, createdAt: old })
  // A log whose relay notice lies beyond the retention (think of a restored backup).
  const events = [userEvent({ seq: 0, time: old, id: 'msg-fixture-old', sourceKind: 'session-relay', text: NOTICE }), otherEvent({ seq: 1, time: old + MINUTE })]

  const first = mountPlugin(makeCtx().ctx, demoConfig(workspace), { home, now: () => NOW })
  writeSessionLog({ sessionsDir: first.sessionsDir, cwd: workspace, id: 'session-fixture-old', header, events })
  assert.equal((await first.runBackfill({ force: true })).summary.relayDue, 1, 'the forced pass imports the historical notice once')
  assert.equal(first.stats.aggregate({ range: 'all' }).totals.relayDue, 1)
  first.dispose()

  // The next start prunes it from the ledger (older than 180 days)…
  const second = mountPlugin(makeCtx().ctx, demoConfig(workspace), { home, now: () => NOW })
  assert.equal(second.stats.aggregate({ range: 'all' }).totals.relayDue, 0, 'pruned at load')
  assert.deepEqual(second.stats.recent({ kind: 'relay_due' }), [])
  // …and the keys persisted with the watermark keep a forced backfill from bringing it back.
  const again = await second.runBackfill({ force: true })
  assert.equal(again.summary.filesScanned, 1)
  assert.equal(again.summary.filesUnchanged, 0, 'the watermark was ignored: the file was really re-read')
  assert.equal(again.summary.relayDue, 0, 'not resurrected')
  assert.equal(second.stats.aggregate({ range: 'all' }).totals.relayDue, 0)
  // A brand-new identity is still imported.
  writeSessionLog({
    sessionsDir: second.sessionsDir,
    cwd: workspace,
    id: 'session-fixture-old-2',
    header: sessionHeader({ id: 'session-fixture-old-2', cwd: workspace, createdAt: old }),
    events: [userEvent({ seq: 0, time: old, id: 'msg-fixture-old-2', sourceKind: 'session-relay', text: NOTICE })],
  })
  assert.equal((await second.runBackfill({ force: true })).summary.relayDue, 1)
  second.dispose()
})

test('resetting the statistics clears the watermark too, so the logs are imported afresh', async () => {
  const home = tempHome('stats-reset')
  const workspace = join(home, 'ws')
  mkdirSync(workspace, { recursive: true })
  const plugin = mountPlugin(makeCtx().ctx, demoConfig(workspace), { home, now: () => NOW })
  writeSessionLog({
    sessionsDir: plugin.sessionsDir,
    cwd: workspace,
    events: [userEvent({ seq: 0, time: NOW - HOUR, id: 'msg-fixture-1', sourceKind: 'session-relay', text: NOTICE })],
  })
  assert.equal((await plugin.runBackfill()).summary.relayDue, 1)
  const server = await serve(plugin.router)
  try {
    const post = body => rawRequest(server.port, { method: 'POST', path: `${PREFIX}/stats/reset`, headers: { origin: server.origin, 'content-type': 'application/json' }, body })
    const denied = await post('{}')
    assert.equal(denied.status, 400, 'the reset needs a confirmation')
    assert.equal(denied.json().error.code, 'confirmation_required')
    assert.equal(plugin.stats.events.length, 1, 'a refused reset changes nothing')
    const accepted = await post('{"confirm":true}')
    assert.equal(accepted.status, 200)
    assert.deepEqual(accepted.json(), { ok: true })
  } finally {
    await server.close()
  }
  assert.equal(plugin.stats.events.length, 0)
  assert.equal(plugin.stats.sessions.size, 0)
  assert.deepEqual(plugin.backfill.state.files, {})
  assert.deepEqual(plugin.backfill.state.keys, [])
  assert.equal((await plugin.runBackfill({ force: true })).summary.relayDue, 1, 'everything is imported again')
  plugin.dispose()
})

test('relay_stats answers summary, sessions and ledger with validated ranges and limits', async () => {
  const home = tempHome('stats-tool')
  const workspace = join(home, 'ws')
  mkdirSync(workspace, { recursive: true })
  const made = makeCtx()
  const plugin = mountPlugin(made.ctx, demoConfig(workspace), { home, now: () => NOW })
  const relayStats = made.tools.get('relay_stats')
  assert.ok(relayStats)
  assert.deepEqual(Object.keys(relayStats.parameters.properties).sort(), ['action', 'limit', 'range'])
  plugin.stats.append(relayDue('r1', NOW - 2 * HOUR, { sessionId: 's1', workspaceId: 'demo', cwd: workspace }))
  plugin.stats.noteActivity({ sessionId: 's1', at: NOW, workspaceId: 'demo', label: 'Demo', cwd: workspace })
  plugin.stats.noteSeen({ sessionId: 's2', at: NOW, cwd: '/ws/other' })

  const summary = await relayStats.execute({ action: 'summary', range: 'all' })
  assert.equal(summary.ok, true)
  assert.equal(summary.range, 'all')
  assert.equal(summary.totals.relayDue, 1)
  assert.equal(summary.totals.handoffs, 0)
  assert.ok(Array.isArray(summary.byDay) && Array.isArray(summary.byWorkspace) && Array.isArray(summary.byReviewer) && Array.isArray(summary.sessions))
  assert.equal((await relayStats.execute({ action: 'summary' })).range, 'all', 'the tool defaults to the complete history')
  assert.equal((await relayStats.execute({})).range, 'all')
  assert.equal((await relayStats.execute({ action: 'summary', range: '7d' })).range, '7d')
  assert.deepEqual(await relayStats.execute({ action: 'summary', range: 'year' }), { ok: false, reason: 'range must be one of 24h, 7d, 30d, all' })
  const narrow = await relayStats.execute({ action: 'summary', range: '24h', limit: 1 })
  assert.equal(narrow.totals.relayDue, 1)
  assert.equal(narrow.sessions.length, 1)

  const sessions = await relayStats.execute({ action: 'sessions' })
  assert.equal(sessions.ok, true)
  assert.deepEqual(sessions.sessions.map(row => [row.id, row.cwd, row.workspaceId, row.relayDue, row.bootstrap]), [['s1', workspace, 'demo', 1, false]], 'only monitored sessions are listed')
  assert.equal((await relayStats.execute({ action: 'sessions', limit: 1 })).sessions.length, 1)
  const ledger = await relayStats.execute({ action: 'ledger', limit: 5 })
  assert.deepEqual(ledger.events.map(event => event.key), ['r1'])
  assert.deepEqual(await relayStats.execute({ action: 'export' }), { ok: false, reason: 'action must be summary, sessions or ledger' })
  // The render hook returns the value as text for the model.
  assert.deepEqual(relayStats.output.render({}, { ok: true }), [{ type: 'text', text: '{\n  "ok": true\n}' }])
  plugin.dispose()
})
