/**
 * History backfill from the session logs: multi-frame decoding of the
 * committed fixture, the incremental watermark, repeated and forced passes,
 * cwd attribution, the `bootstrap_seen` naming and a read-only pass over the
 * real `$DSH_HOME/sessions` when one exists.
 */

import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import { test } from 'node:test'

import {
  LOG_FILE, MAX_FILE_BYTES, SESSION_DIR, SLICE_FILES, STATE_FILE, Backfill, decodeLogBuffer, extractEvents, parseSessionLog,
} from '../src/backfill.js'
import { defaultConfig } from '../src/config.js'
import { EVENT_KINDS, StatsStore } from '../src/stats.js'
import { WorkspaceMatcher } from '../src/workspaces.js'
import {
  FIXTURES, FIXTURE_CWD, clock, encodeLog, frameOf, otherEvent, pathRule, sessionHeader, tempHome, userEvent,
} from './helpers.mjs'

const T0 = 1_766_000_000_000
const NOTICE = '[SESSION-RELAY] 上下文已达 451,234 tokens（阈值 450,000）。'
const BOOTSTRAP = '[DSH-RELAY-BOOTSTRAP]\n交接文件：docs/relay/HANDOFF.md\nhandoff sha256：' + 'a'.repeat(64) + '\n'

const plainFixture = () => readFileSync(join(FIXTURES, 'session-log', 'session.demo.jsonl'), 'utf8')
const packedFixture = () => readFileSync(join(FIXTURES, 'session-log', 'session.demo.jsonl.zstd'))

/** A backfill over a temporary home whose one `path` workspace is the fixture cwd. */
function setup({ config, sliceFiles, sliceMs, sessionsDir } = {}) {
  const home = tempHome('backfill')
  const dataDir = join(home, 'session-relay')
  const time = clock(T0)
  const full = { ...defaultConfig(), workspaces: [pathRule(FIXTURE_CWD, { id: 'demo', label: 'Demo' })], ...config }
  const stats = new StatsStore({ dataDir, now: time.fn })
  const matcher = new WorkspaceMatcher({ now: time.fn })
  matcher.configure(full.workspaces)
  const warnings = []
  const backfill = new Backfill({
    sessionsDir: sessionsDir ?? join(home, 'sessions'),
    stats,
    matcher,
    config: () => full,
    dataDir,
    logger: { warn: text => warnings.push(String(text)) },
    now: time.fn,
    sliceFiles,
    sliceMs,
  })
  return { home, dataDir, time, full, stats, matcher, backfill, warnings, sessionsDir: backfill.sessionsDir }
}

/** Put a log below a sessions directory the way DSH stores it. */
function place(sessionsDir, { id = 'session-fixture-0001', cwdDir = 'workspace-root-demo-project', name = 'session.v4.jsonl.zstd', buffer }) {
  const dir = join(sessionsDir, cwdDir, `session-${id}`)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  writeFileSync(path, buffer)
  return path
}

const logOf = (header, events, frames = 'per-line') => encodeLog([`${JSON.stringify(header)}\n`, ...events.map(event => `${JSON.stringify(event)}\n`)], frames)

/** Relative paths, sizes and mtimes of everything below `root`. */
function snapshot(root) {
  const out = []
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name)
      const key = prefix + entry.name
      if (entry.isDirectory()) {
        out.push(`${key}/`)
        walk(path, `${key}/`)
      } else {
        const stat = statSync(path)
        out.push(`${key} ${stat.size} ${stat.mtimeMs}`)
      }
    }
  }
  if (readdirSync(root, { withFileTypes: true }).length > 0) walk(root, '')
  return out
}

test('the multi-frame fixture decodes completely and yields exactly its relay events', () => {
  const decoded = decodeLogBuffer(packedFixture())
  assert.equal(decoded.frames, 3, 'DSH appends one zstd frame per flush')
  assert.equal(decoded.truncated, false)
  assert.deepEqual(decoded.warnings, [])
  assert.equal(decoded.text, plainFixture(), 'every frame is decoded, not only the first')
  assert.equal(decodeLogBuffer(Buffer.from(plainFixture())).frames, 0, 'a plain JSONL log is passed through')
  assert.equal(decodeLogBuffer(Buffer.alloc(0)).text, '')

  const parsed = parseSessionLog(decoded.text)
  assert.equal(parsed.lines, 6)
  assert.equal(parsed.skipped, 0)
  assert.deepEqual(parsed.header, { type: 'session', version: 4, id: 'session-fixture-0001', createdAt: 1765000000000, cwd: FIXTURE_CWD, isSeeded: false, delegationDepth: 0 })
  assert.equal(parsed.events.length, 5)
  assert.deepEqual(parsed.events[1], { seq: 2, time: 1765000030000, type: 'assistant/message' }, 'activity-only events keep seq and time')
  assert.equal(parsed.events[2].type, 'user/message')
  assert.equal(parsed.events[2].data.id, 'msg-fixture-0002', 'user messages keep their data')

  const events = extractEvents({ sessionId: 'session-fixture-0001', cwd: FIXTURE_CWD, workspaceId: 'demo', events: parsed.events })
  assert.deepEqual(events, [
    {
      kind: 'bootstrap_seen',
      origin: 'backfill',
      key: 'bootstrap_seen#session-fixture-0001',
      at: 1765000120000,
      sessionId: 'session-fixture-0001',
      cwd: FIXTURE_CWD,
      workspaceId: 'demo',
    },
    {
      kind: 'relay_due',
      origin: 'backfill',
      key: 'relay_due#msg-fixture-0003',
      at: 1765000600000,
      sessionId: 'session-fixture-0001',
      cwd: FIXTURE_CWD,
      workspaceId: 'demo',
      pressureTokens: 455_000,
      thresholdTokens: 450_000,
      soft: 430_000,
      emergency: 480_000,
    },
  ])
  assert.ok(EVENT_KINDS.includes('bootstrap_seen') && EVENT_KINDS.includes('bootstrap_grant'))
})

test('one pass imports the fixture once, records activity and leaves the sessions directory untouched', async () => {
  const { backfill, stats, sessionsDir, dataDir } = setup()
  place(sessionsDir, { buffer: packedFixture() })
  const before = snapshot(sessionsDir)
  const result = await backfill.run()
  assert.equal(result.started, true)
  const summary = result.summary
  assert.equal(summary.filesSeen, 1)
  assert.equal(summary.filesScanned, 1)
  assert.equal(summary.filesUnchanged, 0)
  assert.equal(summary.eventsImported, 2)
  assert.equal(summary.relayDue, 1)
  assert.equal(summary.bootstrapSeen, 1)
  assert.equal(summary.truncated, false)
  assert.equal(summary.pending, false)
  assert.deepEqual(snapshot(sessionsDir), before, 'the log store is read-only for the backfill')

  const session = stats.session('session-fixture-0001')
  assert.equal(session.matched, true)
  assert.equal(session.workspaceId, 'demo')
  assert.equal(session.cwd, FIXTURE_CWD)
  assert.equal(session.firstSeen, 1765000000000, 'firstSeen is the header creation time')
  assert.equal(session.lastSeen, 1765000604000)
  assert.equal(session.activeMs, 30_000 + 90_000 + 4_000, 'gaps of at most five minutes between logged events')
  assert.equal(session.relayDue, 1)
  assert.equal(session.bootstrap, 'seen', 'the log cannot prove a grant')
  assert.deepEqual(
    stats.recent().map(event => [event.kind, event.key, event.origin]),
    [['relay_due', 'relay_due#msg-fixture-0003', 'backfill'], ['bootstrap_seen', 'bootstrap_seen#session-fixture-0001', 'backfill']],
    'newest first, both marked as backfilled',
  )
  assert.deepEqual(stats.recent({ kind: 'bootstrap_grant' }), [], 'a backfill never records a grant')

  const state = JSON.parse(readFileSync(join(dataDir, STATE_FILE), 'utf8'))
  assert.equal(state.v, 1)
  const [entry] = Object.values(state.files)
  assert.deepEqual(Object.keys(entry).sort(), ['lastSeq', 'mtimeMs', 'size'])
  assert.equal(entry.lastSeq, 5)
  assert.deepEqual(state.keys.sort(), ['bootstrap_seen#session-fixture-0001', 'relay_due#msg-fixture-0003'])
})

test('the watermark skips unchanged files and processes only the new tail of a grown log', async () => {
  const { backfill, stats, sessionsDir: dir } = setup()
  const header = sessionHeader({ id: 'session-fixture-grow' })
  const first = [userEvent({ seq: 0, time: T0, id: 'msg-fixture-0', text: 'start' })]
  const path = place(dir, { id: 'session-fixture-grow', buffer: logOf(header, first) })
  const initial = await backfill.run()
  assert.equal(initial.summary.filesScanned, 1)
  assert.equal(stats.session('session-fixture-grow').activeMs, 0)
  // A log whose highest seq is 0 (DSH numbers events from 0) gets a real watermark.
  const key = relative(dir, path)
  assert.equal(backfill.state.files[key].lastSeq, 0)
  assert.equal(JSON.parse(readFileSync(join(backfill.dataDir, STATE_FILE), 'utf8')).files[key].lastSeq, 0)

  // Nothing changed: the file is skipped without being read.
  const idle = await backfill.run()
  assert.equal(idle.summary.filesSeen, 1)
  assert.equal(idle.summary.filesUnchanged, 1)
  assert.equal(idle.summary.filesScanned, 0)
  // DSH flushed one more frame.
  writeFileSync(path, Buffer.concat([readFileSync(path), encodeLog([
    `${JSON.stringify(otherEvent({ seq: 1, time: T0 + 30_000 }))}\n`,
    `${JSON.stringify(otherEvent({ seq: 2, time: T0 + 60_000 }))}\n`,
    `${JSON.stringify(userEvent({ seq: 3, time: T0 + 90_000, id: 'msg-fixture-1', sourceKind: 'session-relay', text: NOTICE }))}\n`,
  ], 'single')]))
  const grown = await backfill.run()
  assert.equal(grown.summary.filesUnchanged, 0)
  assert.equal(grown.summary.filesScanned, 1)
  assert.equal(grown.summary.eventsImported, 1, 'only the new notice is an event')
  assert.equal(grown.summary.relayDue, 1)
  const session = stats.session('session-fixture-grow')
  assert.equal(session.activeMs, 90_000, 'the event of the first pass is not observed a second time')
  assert.equal(session.relayDue, 1)
  assert.equal(backfill.state.files[relative(dir, path)].lastSeq, 3)

  // A forced pass re-reads everything and still imports nothing twice.
  const forced = await backfill.run({ force: true })
  assert.equal(forced.summary.forced, true)
  assert.equal(forced.summary.filesScanned, 1)
  assert.equal(forced.summary.eventsImported, 0)
  assert.equal(stats.aggregate({ range: 'all' }).totals.relayDue, 1)
})

test('a repeated backfill of an unchanged history never counts twice, not even after a restart', async () => {
  const { backfill, stats, sessionsDir: dir, dataDir } = setup()
  const events = [userEvent({ seq: 0, time: T0, id: 'msg-fixture-a', sourceKind: 'session-relay', text: NOTICE })]
  place(dir, { id: 'session-fixture-repeat', buffer: logOf(sessionHeader({ id: 'session-fixture-repeat' }), events) })
  assert.equal((await backfill.run()).summary.relayDue, 1)
  assert.equal((await backfill.run()).summary.relayDue, 0, 'unchanged: skipped through the watermark')
  assert.equal((await backfill.run({ force: true })).summary.relayDue, 0, 'forced: refused through the ledger identity')
  assert.equal(stats.aggregate({ range: 'all' }).totals.relayDue, 1)
  // A new plugin instance in the same home knows the identity from disk.
  const restarted = new Backfill({ sessionsDir: dir, stats: new StatsStore({ dataDir, now: () => T0 }), matcher: backfill.matcher, config: backfill.config, dataDir, now: () => T0 })
  assert.equal((await restarted.run({ force: true })).summary.relayDue, 0)
  assert.equal(restarted.stats.aggregate({ range: 'all' }).totals.relayDue, 1)
  // A second notice in the same log is a second event.
  const path = join(dir, 'workspace-root-demo-project', 'session-session-fixture-repeat', 'session.v4.jsonl.zstd')
  writeFileSync(path, logOf(sessionHeader({ id: 'session-fixture-repeat' }), [...events, otherEvent({ seq: 1, time: T0 + 1000 }), userEvent({ seq: 2, time: T0 + 2000, id: 'msg-fixture-b', sourceKind: 'session-relay', text: NOTICE })]))
  const added = await restarted.run()
  assert.equal(added.summary.relayDue, 1, 'only the appended notice is new')
  assert.equal(restarted.stats.aggregate({ range: 'all' }).totals.relayDue, 2)
})

test('the header cwd decides the workspace; the directory name is irrelevant', async () => {
  const { backfill, stats, sessionsDir: dir } = setup()
  const elsewhere = tempHome('elsewhere')
  const relay = (id) => userEvent({ seq: 0, time: T0, id, sourceKind: 'session-relay', text: NOTICE })
  // Stored under a misleading directory, attributed by the header.
  place(dir, { id: 'session-fixture-inside', cwdDir: 'totally-unrelated-name', buffer: logOf(sessionHeader({ id: 'session-fixture-inside', cwd: `${FIXTURE_CWD}/nested/deep` }), [relay('msg-fixture-inside')]) })
  // A relay notice of a session outside every workspace is not counted.
  place(dir, { id: 'session-fixture-outside', buffer: logOf(sessionHeader({ id: 'session-fixture-outside', cwd: join(elsewhere, 'other') }), [relay('msg-fixture-outside'), otherEvent({ seq: 1, time: T0 + 1000 })]) })
  const result = await backfill.run()
  assert.deepEqual(result.summary.reasons, { 'no-workspace': 1 })
  assert.equal(result.summary.relayDue, 1)
  const inside = stats.session('session-fixture-inside')
  assert.equal(inside.matched, true)
  assert.equal(inside.workspaceId, 'demo')
  assert.equal(inside.cwd, `${FIXTURE_CWD}/nested/deep`)
  const outside = stats.session('session-fixture-outside')
  assert.equal(outside.matched, false, 'only remembered for the workspace dropdown')
  assert.equal(outside.cwd, join(elsewhere, 'other'))
  assert.equal(outside.activeMs, 0, 'an unmonitored session adds no activity')
  assert.equal(outside.relayDue, 0)
  assert.deepEqual(Object.fromEntries(stats.seenCwds().map(row => [row.cwd, [row.matched, row.workspaceId]])), {
    [`${FIXTURE_CWD}/nested/deep`]: [true, 'demo'],
    [join(elsewhere, 'other')]: [false, null],
  })

  // Without a readable header the directory name supplies the session id.
  place(dir, { id: 'session-fixture-noheader', buffer: encodeLog([`${JSON.stringify(otherEvent({ seq: 0, time: T0 }))}\n`]) })
  place(dir, { id: 'session-fixture-noid', cwdDir: 'x', buffer: logOf({ type: 'session', version: 4 }, []) })
  const again = await backfill.run({ force: true })
  assert.equal(again.summary.reasons['no-workspace'], 3, 'no header: no cwd, so no workspace')
  assert.ok(stats.session('session-fixture-noheader'), 'the id falls back to the directory name')
  assert.ok(stats.session('session-fixture-noid'))
})

test('skipped logs are watermarked: they are not re-read on every pass and never starve the slice', async () => {
  const { backfill, sessionsDir: dir, dataDir } = setup({ sliceFiles: 2 })
  const child = sessionHeader({ id: 'session-fixture-child', extra: { origin: 'subagent' } })
  const notice = [userEvent({ seq: 0, time: T0, id: 'msg-fixture-child', sourceKind: 'session-relay', text: NOTICE })]
  // Three subagent logs and one root log: more skipped files than one slice holds.
  // Logs are listed newest first: the root log is made the oldest, so the
  // subagent logs sit in front of it.
  const stamp = (path, age) => utimesSync(path, new Date(T0 * 2), new Date(T0 * 2 - age * 1000))
  for (const [index, id] of ['a', 'b', 'c'].entries()) {
    stamp(place(dir, { id: `session-fixture-${id}`, cwdDir: `ws-${id}`, buffer: logOf(sessionHeader({ id: `session-fixture-${id}`, extra: { origin: 'subagent', parentSession: 'session-fixture-root' }, cwd: `${FIXTURE_CWD}/${id}` }), notice) }), index)
  }
  stamp(place(dir, { id: 'session-fixture-root', buffer: logOf(sessionHeader({ id: 'session-fixture-root' }), [userEvent({ seq: 0, time: T0, id: 'msg-fixture-root', sourceKind: 'session-relay', text: NOTICE })]) }), 10)
  const first = await backfill.run()
  assert.equal(first.summary.pending, true)
  assert.equal(first.summary.filesScanned, 2)
  assert.equal(backfill.stats.aggregate({ range: 'all' }).totals.relayDue, 0, 'the slice stopped before the root log')
  // Without a watermark for skipped files the second pass would read the same
  // two subagent logs again and never get past them.
  const second = await backfill.run()
  assert.equal(second.summary.filesUnchanged, 2)
  assert.equal(second.summary.filesScanned, 2)
  assert.equal(second.summary.pending, false, 'the cycle completes')
  assert.equal(backfill.stats.aggregate({ range: 'all' }).totals.relayDue, 1, 'the root log behind the subagent logs was reached')
  const state = JSON.parse(readFileSync(join(dataDir, STATE_FILE), 'utf8'))
  const skipped = Object.values(state.files).filter(entry => entry.skip === 'subagent')
  assert.equal(skipped.length, 3)
  assert.deepEqual(Object.keys(skipped[0]).sort(), ['cwd', 'lastSeq', 'mtimeMs', 'size', 'skip'])
  assert.equal(skipped[0].lastSeq, -1)
  // From now on nothing is read at all.
  const idle = await backfill.run()
  assert.equal(idle.summary.filesScanned, 0)
  assert.equal(idle.summary.filesUnchanged, 4)
  assert.deepEqual(idle.summary.reasons, {})
})

test('a skipped log is re-read once its reason stops to apply', async () => {
  const { backfill, full, matcher, sessionsDir: dir } = setup()
  const elsewhere = tempHome('elsewhere')
  const notice = [userEvent({ seq: 0, time: T0, id: 'msg-fixture-x', sourceKind: 'session-relay', text: NOTICE })]
  // A subagent log, and a root log of a cwd that is not a workspace (yet).
  place(dir, { id: 'session-fixture-child', cwdDir: 'ws-child', buffer: logOf(sessionHeader({ id: 'session-fixture-child', extra: { origin: 'subagent' }, cwd: `${FIXTURE_CWD}/child` }), notice) })
  place(dir, { id: 'session-fixture-later', cwdDir: 'ws-later', buffer: logOf(sessionHeader({ id: 'session-fixture-later', cwd: join(elsewhere, 'project') }), [userEvent({ seq: 0, time: T0, id: 'msg-fixture-later', sourceKind: 'session-relay', text: NOTICE }), otherEvent({ seq: 1, time: T0 + 1000 })]) })
  const first = await backfill.run()
  assert.deepEqual(first.summary.reasons, { subagent: 1, 'no-workspace': 1 })
  assert.equal(first.summary.eventsImported, 0)

  // Subagents are included from now on: the unchanged log is read and imported.
  full.excludeSubagents = false
  const included = await backfill.run()
  assert.equal(included.summary.filesUnchanged, 1)
  assert.equal(included.summary.filesScanned, 1)
  assert.equal(included.summary.relayDue, 1)
  assert.equal(backfill.stats.session('session-fixture-child').relayDue, 1)
  assert.equal(backfill.state.files['ws-child/session-session-fixture-child/session.v4.jsonl.zstd'].skip, undefined)

  // A workspace rule is added for the other cwd: its history is imported too, whole.
  full.workspaces = [...full.workspaces, pathRule(join(elsewhere, 'project'), { id: 'later', label: 'Later' })]
  matcher.configure(full.workspaces)
  const matched = await backfill.run()
  assert.equal(matched.summary.filesScanned, 1)
  assert.equal(matched.summary.relayDue, 1)
  const later = backfill.stats.session('session-fixture-later')
  assert.equal(later.workspaceId, 'later')
  assert.equal(later.relayDue, 1)
  assert.equal(later.activeMs, 1_000, 'the complete log was read, not only a tail')
})

test('bootstrap deliveries are recorded as bootstrap_seen — one per log, only for the configured marker', async () => {
  const { backfill, stats, sessionsDir: dir } = setup()
  const scheduled = (seq, time, prompt) => ({ type: 'user/message', seq, time, data: { id: `msg-fixture-s${seq}`, role: 'user', content: [{ type: 'text', text: `reminder_prompt_json: ${JSON.stringify(prompt)}` }], source: { kind: 'schedule' } } })
  place(dir, {
    buffer: logOf(sessionHeader({ id: 'session-fixture-bootstrap' }), [
      scheduled(0, T0, 'an ordinary reminder'),
      scheduled(1, T0 + 1000, BOOTSTRAP),
      scheduled(2, T0 + 2000, BOOTSTRAP),
      userEvent({ seq: 3, time: T0 + 3000, text: BOOTSTRAP }),
    ]),
  })
  const result = await backfill.run()
  assert.equal(result.summary.bootstrapSeen, 1)
  assert.equal(result.summary.eventsImported, 1)
  const [event] = stats.recent({ kind: 'bootstrap_seen' })
  assert.equal(event.kind, 'bootstrap_seen', 'never bootstrap_grant: a log cannot prove that access was granted')
  assert.equal(event.origin, 'backfill')
  assert.equal(event.at, T0 + 1000, 'the first scheduled delivery of the marker')
  assert.equal(stats.session('session-fixture-bootstrap').bootstrap, 'seen')

  // The marker is a policy setting.
  const custom = setup({ config: { policy: { bootstrapMarker: '[MY-RELAY-START]' } } })
  place(custom.sessionsDir, {
    buffer: logOf(sessionHeader({ id: 'session-fixture-custom' }), [scheduled(0, T0, BOOTSTRAP), scheduled(1, T0 + 1000, '[MY-RELAY-START]\nsomething else')]),
  })
  const customResult = await custom.backfill.run()
  assert.equal(customResult.summary.bootstrapSeen, 1)
  assert.equal(custom.stats.recent({ kind: 'bootstrap_seen' })[0].at, T0 + 1000)

  // K3 R1 P1-2 / R2: a batch delivery is searched with the configured marker,
  // so a custom bootstrap in the second slot is seen too — and the bracket-less
  // spelling of the default marker (0.7.3 online) is seen under the default.
  const batched = (seq, time, prompts) => ({ type: 'user/message', seq, time, data: { id: `msg-fixture-b${seq}`, role: 'user', content: [{ type: 'text', text: `reminders_json: ${JSON.stringify(prompts.map(reminder_prompt => ({ schedule_id: 'schedule-fixture', occurrence_at: '2026-12-01T09:00:00+08:00', reminder_prompt })))}` }], source: { kind: 'schedule' } } })
  place(custom.sessionsDir, {
    id: 'fixture-custom-batch',
    buffer: logOf(sessionHeader({ id: 'session-fixture-custom-batch' }), [batched(0, T0, ['unrelated reminder', '[MY-RELAY-START]\n交接文件：docs/relay/HANDOFF.md'])]),
  })
  const customBatched = await custom.backfill.run()
  assert.equal(customBatched.summary.bootstrapSeen, 1)
  assert.equal(custom.stats.recent({ kind: 'bootstrap_seen' })[0].sessionId, 'session-fixture-custom-batch')
  const bracketless = setup()
  place(bracketless.sessionsDir, {
    id: 'fixture-bracketless',
    buffer: logOf(sessionHeader({ id: 'session-fixture-bracketless' }), [
      scheduled(0, T0, '【DSH RELAY BOOTSTRAP · relay-fixture-0001】你是接力会话的新 lead。'),
    ]),
  })
  const bracketlessResult = await bracketless.backfill.run()
  assert.equal(bracketlessResult.summary.bootstrapSeen, 1, 'the bracket-less default spelling is a bootstrap for the backfill too')
  assert.equal(bracketless.stats.session('session-fixture-bracketless').bootstrap, 'seen')
})

test('relay notices and failovers are read back from the log, with and without a message id', async () => {
  const { backfill, stats, sessionsDir: dir } = setup()
  const failoverText = '[DSH-RELAY-FAILOVER] 路由 ollama 失败（QUOTA）。下一步已切到 ollama-b/deepseek-v4.1-flash:1017（high）。\n[relay-meta kind=failover from=ollama to=ollama-b/deepseek-v4.1-flash:1017 code=QUOTA]'
  place(dir, {
    buffer: logOf(sessionHeader({ id: 'session-fixture-mixed' }), [
      // A notice of the previous plugin version: no relay-meta trailer, but an id.
      userEvent({ seq: 0, time: T0, id: 'msg-fixture-legacy', sourceKind: 'session-relay', text: NOTICE }),
      // No id at all: the session/seq identity is used.
      userEvent({ seq: 1, time: T0 + 1000, sourceKind: 'session-relay', text: NOTICE }),
      // A failover follow-up.
      userEvent({ seq: 2, time: T0 + 2000, id: 'msg-fixture-failover', sourceKind: 'session-relay', text: failoverText }),
      // A plugin message without any marker is not a relay event.
      userEvent({ seq: 3, time: T0 + 3000, id: 'msg-fixture-plain', sourceKind: 'session-relay', text: 'nothing to see' }),
      // The same markers from an ordinary user are ignored.
      userEvent({ seq: 4, time: T0 + 4000, id: 'msg-fixture-user', text: NOTICE }),
    ]),
  })
  const result = await backfill.run()
  assert.equal(result.summary.relayDue, 2)
  assert.equal(result.summary.failover, 1)
  assert.equal(result.summary.eventsImported, 3)
  assert.deepEqual(
    stats.recent({ limit: 10 }).reverse().map(event => [event.kind, event.key, event.origin, event.pressureTokens, event.from, event.to?.provider, event.to?.model, event.code]),
    [
      ['relay_due', 'relay_due#msg-fixture-legacy', 'backfill', undefined, undefined, undefined, undefined, undefined],
      ['relay_due', 'relay_due#session-fixture-mixed#1', 'backfill', undefined, undefined, undefined, undefined, undefined],
      ['failover', 'failover#msg-fixture-failover', 'backfill', undefined, 'ollama', 'ollama-b', 'deepseek-v4.1-flash:1017', 'QUOTA'],
    ],
  )
  const session = stats.session('session-fixture-mixed')
  assert.equal(session.relayDue, 2)
  assert.equal(session.failovers, 1)
  // A failover without a readable target is still an event.
  const loose = extractEvents({ sessionId: 's', events: [{ seq: 1, time: T0, type: 'user/message', data: { id: 'm', content: [{ type: 'text', text: '[DSH-RELAY-FAILOVER] no trailer' }], source: { kind: 'session-relay' } } }] })
  assert.equal(loose[0].kind, 'failover')
  assert.equal(loose[0].to, undefined)
  assert.equal(loose[0].from, undefined)
})

test('subagent logs are skipped unless they are explicitly included', async () => {
  const skipped = setup()
  const child = { id: 'session-fixture-child', extra: { parentSession: 'session-fixture-parent', origin: 'subagent', delegationDepth: 1 } }
  const notice = [userEvent({ seq: 0, time: T0, id: 'msg-fixture-child', sourceKind: 'session-relay', text: NOTICE })]
  place(skipped.sessionsDir, { id: 'session-fixture-child', buffer: logOf(sessionHeader(child), notice) })
  // The layout of a real subagent session: a bare id directory, no `session-` prefix.
  const bare = join(skipped.sessionsDir, 'another-cwd', '0f98-4359-af12')
  mkdirSync(bare, { recursive: true })
  writeFileSync(join(bare, 'session.v4.jsonl.zstd'), logOf(sessionHeader({ id: '0f98-4359-af12', extra: { parentSession: 'session-fixture-parent', origin: 'subagent' } }), notice))
  const result = await skipped.backfill.run()
  assert.deepEqual(result.summary.reasons, { subagent: 2 })
  assert.equal(result.summary.filesSeen, 2, 'both directory forms are listed')
  assert.equal(result.summary.eventsImported, 0)
  assert.equal(skipped.stats.session('session-fixture-child'), undefined)
  assert.equal(skipped.stats.session('0f98-4359-af12'), undefined)

  const open = setup({ config: { excludeSubagents: false } })
  mkdirSync(join(open.sessionsDir, 'another-cwd', '0f98-4359-af12'), { recursive: true })
  writeFileSync(join(open.sessionsDir, 'another-cwd', '0f98-4359-af12', 'session.v4.jsonl.zstd'), logOf(sessionHeader({ id: '0f98-4359-af12', extra: { origin: 'subagent' } }), [userEvent({ seq: 0, time: T0, id: 'msg-fixture-child', sourceKind: 'session-relay', text: NOTICE })]))
  const included = await open.backfill.run()
  assert.equal(included.summary.relayDue, 1)
  assert.equal(open.stats.aggregate({ range: 'all' }).totals.relayDue, 1, 'with excludeSubagents=false the subagent history counts')
})

test('only session logs are read: other files, symlinks, oversized and unreadable files', async (t) => {
  const { backfill, sessionsDir: dir, warnings } = setup()
  const born = T0 - 120_000
  const log = place(dir, { id: 'session-fixture-kept', buffer: logOf(sessionHeader({ id: 'session-fixture-kept', createdAt: born }), [userEvent({ seq: 0, time: T0, id: 'msg-fixture-kept', sourceKind: 'session-relay', text: NOTICE })]) })
  assert.match(log, /session\.v4\.jsonl\.zstd$/)
  for (const name of ['session.lock', 'session.v4.jsonl.zstd.tmp', 'session.jsonl.zstd', 'notes.jsonl', 'session.v4.jsonl.zstd.bak']) {
    writeFileSync(join(dir, 'workspace-root-demo-project', 'session-session-fixture-kept', name), 'not a log')
  }
  assert.equal(LOG_FILE.test('session.v4.jsonl.zstd'), true)
  assert.equal(LOG_FILE.test('session.v3.jsonl'), true)
  assert.equal(LOG_FILE.test('session.v4.jsonl.zstd.tmp'), false)
  // Root sessions live in `session-<id>`, subagent sessions in a bare `<id>` directory.
  assert.equal(SESSION_DIR.test('session-abc'), true)
  assert.equal(SESSION_DIR.test('0f98-4359-af12'), true)
  assert.equal('session-abc'.replace(SESSION_DIR, '$1'), 'abc')
  assert.equal('0f98-4359-af12'.replace(SESSION_DIR, '$1'), '0f98-4359-af12')
  // An older log format next to the current one belongs to the same session.
  writeFileSync(join(dir, 'workspace-root-demo-project', 'session-session-fixture-kept', 'session.v3.jsonl'), `${JSON.stringify(sessionHeader({ id: 'session-fixture-kept', createdAt: born }))}\n${JSON.stringify(otherEvent({ seq: 0, time: T0 - 60_000 }))}\n`)
  // An oversized log is skipped without being read.
  const huge = place(dir, { id: 'session-fixture-huge', buffer: '' })
  truncateSync(huge, MAX_FILE_BYTES + 1)
  // A symbolic link may lead out of the log store: it is never followed.
  const outside = tempHome('outside')
  const outsideLog = logOf(sessionHeader({ id: 'session-fixture-outside-link' }), [userEvent({ seq: 0, time: T0, id: 'msg-fixture-link', sourceKind: 'session-relay', text: NOTICE })])
  mkdirSync(join(outside, 'session-session-fixture-link'), { recursive: true })
  writeFileSync(join(outside, 'session-session-fixture-link', 'session.v4.jsonl.zstd'), outsideLog)
  mkdirSync(join(dir, 'linked'), { recursive: true })
  symlinkSync(join(outside, 'session-session-fixture-link'), join(dir, 'linked', 'session-session-fixture-link'))

  const result = await backfill.run()
  assert.equal(result.summary.filesSeen, 3, 'the v4 log, the v3 log and the oversized one')
  assert.deepEqual(result.summary.reasons, { 'too-large': 1 })
  assert.equal(result.summary.relayDue, 1)
  const session = backfill.stats.session('session-fixture-kept')
  assert.equal(session.firstSeen, born, 'the header creation time is the session start')
  assert.equal(session.lastSeen, T0, 'the older format contributes its activity')
  assert.equal(backfill.stats.session('session-fixture-link'), undefined, 'the symbolic link was not followed')

  // A file that cannot be read is reported, not thrown.
  const unreadable = place(dir, { id: 'session-fixture-unreadable', buffer: logOf(sessionHeader({ id: 'session-fixture-unreadable' }), []) })
  if (process.getuid?.() !== 0) {
    chmodSync(unreadable, 0o000)
    const failed = await backfill.run({ force: true })
    chmodSync(unreadable, 0o600)
    assert.equal(failed.summary.reasons['read-error'], 1, JSON.stringify(failed.summary.reasons))
    assert.ok(warnings.some(line => line.includes('could not read one session log')), 'the host log names the problem, never the client')
    assert.ok(warnings.every(line => !line.includes(dir)), 'the warning text carries no path')
  } else {
    t.diagnostic('running as root: the unreadable-file check is skipped')
  }
})

test('runs are sliced by file count and by time, and resume where they stopped', async () => {
  const make = (id, seq) => logOf(sessionHeader({ id }), [userEvent({ seq, time: T0 + seq, id: `msg-fixture-${id}`, sourceKind: 'session-relay', text: NOTICE })])
  const counted = setup({ sliceFiles: 1 })
  place(counted.sessionsDir, { id: 'session-fixture-a', buffer: make('session-fixture-a', 0) })
  place(counted.sessionsDir, { id: 'session-fixture-b', buffer: make('session-fixture-b', 1) })
  const first = await counted.backfill.run()
  assert.equal(first.summary.filesSeen, 2)
  assert.equal(first.summary.filesScanned, 1)
  assert.equal(first.summary.pending, true)
  assert.equal(Object.keys(counted.backfill.state.files).length, 1, 'the watermark of the file that was not reached is kept for the next pass')
  const second = await counted.backfill.run()
  assert.equal(second.summary.filesScanned, 1, 'the file that was not reached is read now')
  assert.equal(second.summary.filesUnchanged, 1, 'the file of the first pass is skipped')
  assert.equal(second.summary.pending, false)
  assert.equal(Object.keys(counted.backfill.state.files).length, 2)
  assert.equal(counted.stats.aggregate({ range: 'all' }).totals.relayDue, 2)
  assert.equal(SLICE_FILES, 300)

  const timed = setup({ sliceMs: 0 })
  place(timed.sessionsDir, { id: 'session-fixture-a', buffer: make('session-fixture-a', 0) })
  place(timed.sessionsDir, { id: 'session-fixture-b', buffer: make('session-fixture-b', 1) })
  let calls = 0
  const base = timed.time.fn()
  // Reading one file takes "five seconds" of backfill time: the budget check after the first file fails.
  timed.backfill.now = () => base + (calls++ < 2 ? 0 : 5_000)
  const slow = await timed.backfill.run()
  assert.equal(slow.summary.filesScanned, 1, 'the time budget stops the pass after the first file')
  assert.equal(slow.summary.pending, true)
})

test('a concurrent pass is refused and a vanished log is dropped from the watermark', async () => {
  const { backfill, sessionsDir: dir } = setup()
  const path = place(dir, { buffer: packedFixture() })
  assert.equal((await Promise.all([backfill.run(), backfill.run()])).find(result => result.started === false).reason, 'already-running')
  rmSync(path)
  const after = await backfill.run()
  assert.equal(after.summary.filesSeen, 0)
  assert.deepEqual(backfill.state.files, {}, 'watermarks of files that no longer exist are dropped')
})

test('a truncated tail frame: the complete records are imported, the torn one is not, and the grown file completes the history', async () => {
  const { backfill, stats, sessionsDir: dir } = setup()
  const header = frameOf(`${JSON.stringify(sessionHeader({ id: 'session-fixture-torn' }))}\n`)
  const second = frameOf(`${JSON.stringify(userEvent({ seq: 0, time: T0, id: 'msg-fixture-0', sourceKind: 'session-relay', text: NOTICE }))}\n`)
  // A large frame of many records, cut in the middle.
  const records = Array.from({ length: 3_000 }, (_unused, index) => userEvent({ seq: index + 1, time: T0 + 1000 * (index + 1), id: `msg-fixture-torn-${index}`, sourceKind: 'session-relay', text: `${NOTICE} ${'x'.repeat(120)}` }))
  const big = frameOf(records.map(record => `${JSON.stringify(record)}\n`).join(''))
  const path = place(dir, { id: 'session-fixture-torn', buffer: Buffer.concat([header, second, big.subarray(0, big.length >> 1)]) })
  const torn = await backfill.run()
  assert.equal(torn.summary.truncated, true)
  assert.ok(torn.summary.warnings >= 1)
  const imported = stats.aggregate({ range: 'all' }).totals.relayDue
  assert.ok(imported > 1 && imported < records.length + 1, 'the whole records of the cut frame are kept, the torn one is not')
  const keys = stats.events.filter(event => event.kind === 'relay_due').map(event => event.key).sort()
  assert.equal(keys.length, imported)
  assert.ok(keys.every(key => /^relay_due#msg-fixture-(torn-\d+|0)$/.test(key)), 'only complete records: every key is a complete id')
  const ids = new Set(keys.map(key => key.slice('relay_due#'.length)))
  for (let index = 0; index < imported - 1; index += 1) assert.ok(ids.has(`msg-fixture-torn-${index}`), 'the kept records are a contiguous prefix')
  // The file grows (DSH rewrites the frame completely): the rest is imported.
  writeFileSync(path, Buffer.concat([header, second, big]))
  const completed = await backfill.run()
  assert.equal(completed.summary.truncated, false)
  assert.equal(stats.aggregate({ range: 'all' }).totals.relayDue, records.length + 1)
  assert.equal(completed.summary.eventsImported, records.length + 1 - imported)
})

test('the watermark survives a restart and a damaged state file starts fresh', async () => {
  const { backfill, stats, sessionsDir: dir, dataDir } = setup()
  place(dir, { buffer: packedFixture() })
  await backfill.run()
  // A new plugin instance in the same home.
  const restarted = new Backfill({ sessionsDir: dir, stats: new StatsStore({ dataDir, now: () => T0 }), matcher: backfill.matcher, config: backfill.config, dataDir })
  const result = await restarted.run()
  assert.equal(result.summary.filesUnchanged, 1, 'the file is known and unchanged')
  assert.equal(result.summary.filesScanned, 0)
  const forced = await restarted.run({ force: true })
  assert.equal(forced.summary.relayDue, 0, 'the persisted keys still refuse the known events')
  assert.equal(restarted.stats.aggregate({ range: 'all' }).totals.relayDue, 1, 'the event itself was loaded from the ledger')

  writeFileSync(join(dataDir, STATE_FILE), '{ not json')
  const fresh = new Backfill({ sessionsDir: dir, stats: new StatsStore({ dataDir, now: () => T0 }), matcher: backfill.matcher, config: backfill.config, dataDir })
  assert.deepEqual(fresh.loadState(), { v: 1, files: {}, keys: [] })
  assert.equal((await fresh.run()).summary.filesScanned, 1, 'the file is read again: nothing is known about it')
  assert.equal((await fresh.run()).summary.relayDue, 0, '…but the ledger it loads still refuses the known event')
  assert.equal(fresh.stats.aggregate({ range: 'all' }).totals.relayDue, 1)
})

test('sample of the real session store (read-only; skipped when there is no $DSH_HOME/sessions)', async (t) => {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  const sessionsDir = join(home, 'sessions')
  let listed
  try {
    listed = readdirSync(sessionsDir)
  } catch (error) {
    const reason = error?.code === 'ENOENT' ? 'the directory does not exist' : `it cannot be listed (${error?.code ?? 'unknown error'})`
    t.skip(`no session store to sample: ${reason}`)
    return
  }
  if (listed.length === 0) {
    t.skip('the session store is empty')
    return
  }
  // Everything the pass writes goes to a temporary data directory. The real
  // home is only read; the plugin's own data directory there must not change.
  const relayData = join(home, 'session-relay')
  const relayDataExisted = exists(relayData)
  const topBefore = [...listed].sort()
  const { backfill, stats } = setup({ sessionsDir })
  const started = process.hrtime.bigint()
  const result = await backfill.run()
  const ms = Number(process.hrtime.bigint() - started) / 1e6
  assert.equal(result.started, true)
  const summary = result.summary
  assert.ok(summary.filesSeen > 0, 'logs were found')
  assert.ok(summary.filesScanned > 0, 'at least one slice was read')
  assert.ok(summary.filesScanned <= SLICE_FILES, 'the pass respects the file slice')
  // Every listed file is either skipped through the watermark or read; the
  // skipped ones (subagent logs, other workspaces…) are a subset of the read ones.
  assert.ok(summary.filesSkipped <= summary.filesScanned)
  assert.equal(Object.values(summary.reasons).reduce((sum, count) => sum + count, 0), summary.filesSkipped)
  if (!summary.pending) assert.equal(summary.filesScanned + summary.filesUnchanged, summary.filesSeen, 'every listed file is accounted for')
  for (const name of ['eventsImported', 'relayDue', 'failover', 'bootstrapSeen', 'warnings']) {
    assert.ok(Number.isInteger(summary[name]) && summary[name] >= 0, `${name} is a non-negative count`)
  }
  assert.ok(summary.relayDue + summary.failover + summary.bootstrapSeen === summary.eventsImported, 'every imported event is one of the three log kinds')
  // The parsed history is sane: monitored sessions have real activity times.
  const sessions = stats.allSessions()
  assert.equal(sessions.length > 0, true)
  for (const session of sessions) {
    if (!session.matched) continue
    assert.ok(Number.isFinite(session.firstSeen) && Number.isFinite(session.lastSeen), 'time bounds are numbers')
    assert.ok(session.lastSeen >= session.firstSeen, 'time bounds are ordered')
    assert.ok(session.activeMs >= 0 && session.activeMs <= session.lastSeen - session.firstSeen, 'active time lies inside the time bounds')
  }
  // Read-only: nothing was written into the real home by this pass.
  assert.deepEqual([...readdirSync(sessionsDir)].sort(), topBefore, 'the log store keeps its layout')
  if (!relayDataExisted) assert.equal(exists(relayData), false, "the pass did not create the plugin's real data directory")
  t.diagnostic(
    `sampled ${summary.filesScanned} of ${summary.filesSeen} logs in ${ms.toFixed(0)} ms: `
    + `${sessions.length} sessions, ${summary.eventsImported} events (relay_due ${summary.relayDue}, failover ${summary.failover}, bootstrap_seen ${summary.bootstrapSeen})`,
  )
})

function exists(path) {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}
