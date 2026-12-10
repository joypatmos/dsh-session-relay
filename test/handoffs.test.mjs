/**
 * Handoff ledger (P0): the bounded read-only scan of the workspaces, approval
 * records (or their absence), content hashes, de-duplication, and the fact
 * that the "handoffs" KPI comes from this scan and from nothing else.
 */

import assert from 'node:assert/strict'
import { chmodSync, cpSync, mkdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  HANDOFF_NAME, MAX_DEPTH, MAX_DIRS, MAX_ROWS, PROJECT_ROOTS_LIMIT, ROW_LIMIT, SCAN_CACHE_MS, SHA_BYTES, finalizeHandoffs,
  handoffRoots, parseApprovedAt, parseOldSession, parseRelayStatus, readApproval, readHandoff, scanHandoffs,
} from '../src/handoffs.js'
import { PREFIX } from '../src/http.js'
import { clock, demoConfig, FIXTURES, makeCtx, mountPlugin, pathRule, rawRequest, serve, sha256, tempHome } from './helpers.mjs'

const FIXTURE_ROOT = join(FIXTURES, 'handoff')
const APPROVED = 'docs/relay/HANDOFF_20260101_DEMO.md'
const DRAFT = 'docs/evidence/demo-phase/HANDOFF_20260105_DEMO_UNAPPROVED.md'
const APPROVED_SHA = '7502d2907eba0a28197ca1c65207c068881c597859f23e3cd80c1dc7c207b3b2'
const rowOf = (rows, file) => rows.find(row => row.file === file)
const local = (month, day, hour) => new Date(2026, month - 1, day, hour).getTime()

/** Write a fictional handoff at `<root>/docs/<...dirs>/<name>` and return its path. */
function writeDocument(root, dirs, name, text = '# handoff (fixture)\n\nrelay_status: CONTINUE\n') {
  const dir = join(root, 'docs', ...dirs)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  writeFileSync(path, text)
  return path
}

async function pluginHandoffs(plugin) {
  const server = await serve(plugin.router)
  try {
    const response = await rawRequest(server.port, { path: `${PREFIX}/handoffs`, headers: { host: `127.0.0.1:${server.port}` } })
    assert.equal(response.status, 200)
    return response
  } finally {
    await server.close()
  }
}

test('the fixture workspace scans to two rows with every parsed field', () => {
  const result = scanHandoffs({ roots: [{ workspaceId: 'demo', root: FIXTURE_ROOT }] })
  assert.equal(result.truncated, false)
  assert.deepEqual(result.warnings, [])
  assert.equal(result.dirs, 4, 'docs, relay, evidence and the evidence phase')
  assert.equal(result.entries, 7)
  assert.equal(result.rows.length, 2, 'the template is not a handoff')
  assert.equal(rowOf(result.rows, 'docs/relay/TEMPLATE_HANDOFF.md'), undefined)

  const approved = rowOf(result.rows, APPROVED)
  assert.ok(approved)
  assert.match(approved.id, /^[0-9a-f]{16}$/, 'the id is derived from the path inside the workspace')
  assert.equal(approved.workspaceId, 'demo')
  assert.equal(approved.root, FIXTURE_ROOT)
  assert.equal(approved.name, 'HANDOFF_20260101_DEMO.md')
  assert.equal(approved.relayStatus, 'CONTINUE')
  assert.equal(approved.oldSession, 'session-fixture-old-0000')
  assert.equal(approved.sha256, APPROVED_SHA, 'the content hash of the document')
  assert.equal(approved.sha256, sha256(readFileSync(join(FIXTURE_ROOT, APPROVED))))
  assert.equal(approved.shaPartial, false)
  assert.equal(approved.size, statSync(join(FIXTURE_ROOT, APPROVED)).size)
  assert.equal(approved.mtimeMs, Math.floor(statSync(join(FIXTURE_ROOT, APPROVED)).mtimeMs))
  assert.equal(approved.approvedAt, local(1, 1, 10), 'the project tool writes local time without a zone')
  assert.equal(approved.at, approved.approvedAt, 'an approved handoff is dated by its approval')
  assert.deepEqual(approved.approval, {
    reviewer: 'kimi-b/k3.1-pro',
    verdict: 'READY',
    handoffSha256: APPROVED_SHA,
    relayId: 'relay-20260101100000-demo00001',
    relayStatus: 'CONTINUE',
    approvedAt: local(1, 1, 10),
    matchesFile: true,
  })

  const draft = rowOf(result.rows, DRAFT)
  assert.ok(draft)
  assert.equal(draft.relayStatus, 'WAIT_USER')
  assert.equal(draft.oldSession, 'session-fixture-old-0001')
  assert.equal(draft.approval, null, 'no approval record sits next to the draft')
  assert.equal(draft.approvedAt, null)
  assert.equal(draft.approval?.reviewer ?? null, null, 'the reviewer is unknown without an approval')
  assert.equal(draft.approval?.verdict ?? null, null, 'so is the verdict')
  assert.equal(draft.at, draft.mtimeMs, 'an unapproved handoff is dated by its modification time')
  assert.equal(draft.sha256, sha256(readFileSync(join(FIXTURE_ROOT, DRAFT))))
  assert.notEqual(draft.sha256, approved.sha256)
  // Newest first.
  for (let index = 1; index < result.rows.length; index += 1) assert.ok(result.rows[index - 1].at >= result.rows[index].at)
})

test('the document parsers take the last relay_status, the old session id and the approval time', () => {
  assert.equal(parseRelayStatus('relay_status: wait_user\n…\nrelay_status: CONTINUE'), 'CONTINUE')
  assert.equal(parseRelayStatus('relay_status:BLOCKED'), 'BLOCKED')
  assert.equal(parseRelayStatus('no status here'), null)
  assert.equal(parseRelayStatus(undefined), null)
  for (const text of [
    '> **旧会话**：`session-fixture-old-0000`（lead）',
    '- 旧会话 id：`session-fixture-old-0001`',
    '旧会话: `abcdefghijklmnop`',
    '旧会话id： `abcdefghijklmnop`',
  ]) {
    assert.equal(typeof parseOldSession(text), 'string', text)
  }
  assert.equal(parseOldSession('旧会话：`abc`'), null, 'too short to be a session id')
  assert.equal(parseOldSession('a handoff without an old session'), null)
  assert.equal(parseOldSession(null), null)
  assert.equal(parseApprovedAt('2026-12-10 08:10:03'), new Date(2026, 11, 10, 8, 10, 3).getTime(), 'local time, as the project tool writes it')
  assert.equal(parseApprovedAt('2026-12-10T08:10:03'), new Date(2026, 11, 10, 8, 10, 3).getTime())
  assert.equal(parseApprovedAt('2026-12-10T00:10:03Z'), Date.parse('2026-12-10T00:10:03Z'), 'a zone designator is honoured')
  assert.equal(parseApprovedAt(1_765_330_000_000), 1_765_330_000_000)
  for (const value of ['', '  ', 'yesterday', 0, -5, null, undefined, {}]) assert.equal(parseApprovedAt(value), null, String(value))
})

test('the content hash covers at most 512 KB and says so', (t) => {
  const root = tempHome('handoff-sha')
  const body = `# big (fixture)\n\nrelay_status: CONTINUE\n\n${'x'.repeat(40)}\n`
  const text = body.repeat(Math.ceil((SHA_BYTES + 4096) / body.length))
  const big = writeDocument(root, ['relay'], 'HANDOFF_big.md', text)
  const row = readHandoff(big, { workspaceId: 'demo', root })
  assert.equal(row.shaPartial, true)
  assert.equal(row.sha256, sha256(Buffer.from(text).subarray(0, SHA_BYTES)), 'the hash is that of the first 512 KB')
  assert.equal(row.size, Buffer.byteLength(text))
  assert.equal(row.relayStatus, 'CONTINUE', 'parsed from the head of the document')
  const small = writeDocument(root, ['relay'], 'HANDOFF_small.md', '# small (fixture)\n')
  assert.equal(readHandoff(small, { workspaceId: 'demo', root }).shaPartial, false)
  assert.equal(readHandoff(join(root, 'docs', 'relay', 'HANDOFF_missing.md'), { workspaceId: 'demo', root }), null)
  if (process.getuid?.() !== 0) {
    chmodSync(small, 0o000)
    assert.equal(readHandoff(small, { workspaceId: 'demo', root }), null, 'an unreadable document is skipped')
    chmodSync(small, 0o600)
  } else {
    t.diagnostic('running as root: the unreadable-document check is skipped')
  }
})

test('approval records: the fields that are read, normalized and refused', () => {
  const root = tempHome('handoff-approval')
  mkdirSync(root, { recursive: true })
  const document = writeDocument(root, ['relay'], 'HANDOFF_A.md', '# a (fixture)\n')
  const record = {
    handoff_sha256: 'AB'.repeat(32),
    reviewer: '  kimi-a/k3.1-pro  ',
    verdict: 'READY',
    relay_id: 'r'.repeat(200),
    relay_status: 'CONTINUE',
    approved_at: '2026-01-02 10:00:00',
    approved_by: 'session-fixture-old',
  }
  writeFileSync(`${document}.approval.json`, JSON.stringify(record))
  const parsed = readApproval(`${document}.approval.json`)
  assert.equal(parsed.reviewer, '  kimi-a/k3.1-pro  ', 'readApproval returns the record as written')
  const attributed = readHandoff(document, { workspaceId: 'demo', root })
  assert.deepEqual(attributed.approval, {
    reviewer: 'kimi-a/k3.1-pro',
    verdict: 'READY',
    handoffSha256: 'ab'.repeat(32),
    relayId: 'r'.repeat(120),
    relayStatus: 'CONTINUE',
    approvedAt: local(1, 2, 10),
    matchesFile: false,
  }, 'the record names another document than the one it sits next to')
})

test('unreadable or malformed approval records count as absent', () => {
  const root = tempHome('handoff-approval-bad')
  mkdirSync(root, { recursive: true })
  const approval = join(root, 'HANDOFF.fixture.md.approval.json')
  for (const content of ['[]', '{ broken', 'null', '"text"', '42']) {
    writeFileSync(approval, content)
    assert.equal(readApproval(approval), null, JSON.stringify(content))
  }
  writeFileSync(approval, `{"pad":"${'x'.repeat(256 * 1024)}"}`)
  assert.equal(readApproval(approval), null, 'an oversized record is not read')
  assert.equal(readApproval(join(root, 'missing.approval.json')), null)
  mkdirSync(join(root, 'dir.approval.json'))
  assert.equal(readApproval(join(root, 'dir.approval.json')), null, 'only regular files')
})

test('identical documents are one handoff; the approved copy is the one shown', () => {
  const root = tempHome('handoff-dedupe')
  const text = '# same handoff (fixture)\n\nrelay_status: COMPLETE\n'
  const a = writeDocument(root, ['relay'], 'HANDOFF_same.md', text)
  writeDocument(root, ['evidence', 'phase-x'], 'HANDOFF_same_copy.md', text)
  writeDocument(root, ['relay'], 'HANDOFF_other.md', '# another handoff (fixture)\n')
  writeFileSync(`${a}.approval.json`, JSON.stringify({ handoff_sha256: sha256(text), reviewer: 'kimi-c/k3.1-pro', verdict: 'READY', approved_at: '2026-01-03 10:00:00' }))
  const result = scanHandoffs({ roots: [{ workspaceId: 'demo', root }] })
  assert.equal(result.rows.length, 2, 'two distinct documents')
  const kept = result.rows.find(row => row.sha256 === sha256(text))
  assert.equal(kept.file, 'docs/relay/HANDOFF_same.md', 'the approved copy wins over the bare duplicate')
  assert.equal(kept.approval.reviewer, 'kimi-c/k3.1-pro')
  assert.equal(result.truncated, false, 'de-duplication is not truncation')

  // Without an approval the newest copy is kept; rows without a hash stay apart.
  // The order is by time alone: an approval does not jump the queue.
  const fresh = finalizeHandoffs([
    { file: 'a.md', sha256: 'same', at: 10, approval: null },
    { file: 'b.md', sha256: 'same', at: 20, approval: null },
    { file: 'c.md', sha256: 'other', at: 15, approval: { reviewer: 'x' } },
    { file: 'd.md', sha256: null, at: 5, approval: null },
    { file: 'e.md', sha256: null, at: 6, approval: null },
    null,
  ])
  assert.deepEqual(fresh.map(row => row.file), ['b.md', 'c.md', 'e.md', 'd.md'])
  assert.equal(finalizeHandoffs(fresh, 2).length, 2)
  assert.equal(ROW_LIMIT, 200)
})

test('the scan stays inside the workspace and inside its bounds', (t) => {
  const root = tempHome('handoff-bounds')
  // Only `docs/` is scanned, up to four levels deep.
  writeFileSync(join(root, 'HANDOFF_root.md'), '# at the workspace root (fixture)\n')
  writeDocument(root, ['a', 'b', 'c'], 'HANDOFF_level4.md')
  writeDocument(root, ['a', 'b', 'c', 'd'], 'HANDOFF_level5.md')
  const deep = scanHandoffs({ roots: [{ workspaceId: 'demo', root }] })
  assert.deepEqual(deep.rows.map(row => row.file), ['docs/a/b/c/HANDOFF_level4.md'])
  assert.equal(deep.truncated, true, 'a directory below the depth limit reports truncation')
  assert.equal(MAX_DEPTH, 4)

  // Symbolic links are never followed, inside or outside the workspace.
  const outside = tempHome('handoff-outside')
  const linked = tempHome('handoff-links')
  writeDocument(linked, ['relay'], 'HANDOFF_real.md')
  const outsideDocument = writeDocument(outside, ['relay'], 'HANDOFF_outside.md')
  symlinkSync(outsideDocument, join(linked, 'docs', 'relay', 'HANDOFF_link.md'))
  mkdirSync(join(linked, 'docs', 'evidence'), { recursive: true })
  symlinkSync(join(outside, 'docs', 'relay'), join(linked, 'docs', 'evidence', 'linked-dir'))
  const safe = scanHandoffs({ roots: [{ workspaceId: 'demo', root: linked }] })
  assert.deepEqual(safe.rows.map(row => row.file), ['docs/relay/HANDOFF_real.md'])

  // Names: the prefix is matched case-insensitively; other files are not
  // handoffs. The three carry distinct texts: identical copies would be
  // de-duplicated into one row.
  const named = tempHome('handoff-names')
  writeDocument(named, ['relay'], 'HANDOFF_upper.md', '# upper (fixture)\n')
  writeDocument(named, ['relay'], 'handoff_lower.md', '# lower (fixture)\n')
  writeDocument(named, ['relay', 'sub'], 'HANDOFF_nested.md', '# nested (fixture)\n')
  writeDocument(named, ['relay'], 'HANDOFF.md.txt')
  writeDocument(named, ['relay'], 'HANDOFF.md.approval.json')
  writeDocument(named, ['relay'], 'NOTES.md')
  writeDocument(named, ['relay'], 'HANDOFFX.md')
  assert.equal(HANDOFF_NAME.test('HANDOFF_20260101_DEMO.md'), true)
  assert.equal(HANDOFF_NAME.test('handoff_lower.md'), true)
  assert.equal(HANDOFF_NAME.test('HANDOFFX.md'), false)
  const found = scanHandoffs({ roots: [{ workspaceId: 'demo', root: named }] })
  assert.deepEqual(found.rows.map(row => row.file).sort(), ['docs/relay/HANDOFF_upper.md', 'docs/relay/handoff_lower.md', 'docs/relay/sub/HANDOFF_nested.md'])

  // Row and directory limits.
  const many = tempHome('handoff-many')
  for (let index = 0; index < MAX_ROWS + 5; index += 1) writeDocument(many, ['relay'], `HANDOFF_${String(index).padStart(4, '0')}.md`, `# handoff ${index} (fixture)\n`)
  const limited = scanHandoffs({ roots: [{ workspaceId: 'demo', root: many }] })
  assert.equal(limited.truncated, true)
  assert.ok(limited.rows.length <= ROW_LIMIT)
  assert.equal(ROW_LIMIT < MAX_ROWS, true)

  const wide = tempHome('handoff-wide')
  writeDocument(wide, ['relay'], 'HANDOFF_one.md')
  for (let index = 0; index < MAX_DIRS + 1; index += 1) mkdirSync(join(wide, 'docs', `dir-${String(index).padStart(4, '0')}`), { recursive: true })
  const dirs = scanHandoffs({ roots: [{ workspaceId: 'demo', root: wide }] })
  assert.equal(dirs.truncated, true, 'the directory limit stops the walk')
  assert.equal(dirs.dirs, MAX_DIRS + 1)
  assert.equal(dirs.rows.length, 1, 'what was found before the limit is kept')
  t.diagnostic(`directory limit: stopped after ${dirs.dirs} directories, row limit: ${limited.rows.length} rows kept`)
})

test('a root without docs, a missing root, a duplicate root and a custom approval suffix', () => {
  const empty = tempHome('handoff-empty')
  mkdirSync(join(empty, 'other'), { recursive: true })
  assert.deepEqual(
    scanHandoffs({ roots: [{ workspaceId: 'demo', root: empty }, { workspaceId: 'x', root: join(empty, 'missing') }, { workspaceId: 'again', root: empty }] }),
    { rows: [], dirs: 0, entries: 0, truncated: false, warnings: [] },
  )
  assert.deepEqual(scanHandoffs({}), { rows: [], dirs: 0, entries: 0, truncated: false, warnings: [] })
  const root = tempHome('handoff-suffix')
  const document = writeDocument(root, ['relay'], 'HANDOFF_s.md', '# fixture\n')
  writeFileSync(`${document}.ok.json`, JSON.stringify({ handoff_sha256: sha256('# fixture\n'), reviewer: 'kimi-a/k3.1-pro', verdict: 'READY' }))
  assert.equal(scanHandoffs({ roots: [{ workspaceId: 'demo', root }] }).rows[0].approval, null, 'the default suffix looks for another file')
  assert.equal(scanHandoffs({ roots: [{ workspaceId: 'demo', root }], approvalSuffix: '.ok.json' }).rows[0].approval.reviewer, 'kimi-a/k3.1-pro')
})

test('an approval for another document is reported as not matching, not dropped', () => {
  const root = tempHome('handoff-mismatch')
  const document = writeDocument(root, ['relay'], 'HANDOFF_edited.md', '# edited after approval (fixture)\n')
  const approval = `${document}.approval.json`
  writeFileSync(approval, JSON.stringify({ handoff_sha256: '0'.repeat(64), reviewer: 'kimi-a/k3.1-pro', verdict: 'READY', approved_at: '2026-01-02 10:00:00' }))
  const [row] = scanHandoffs({ roots: [{ workspaceId: 'demo', root }] }).rows
  assert.equal(row.approval.matchesFile, false)
  assert.equal(row.approval.reviewer, 'kimi-a/k3.1-pro')
  assert.equal(row.at, local(1, 2, 10))
  // An approval that lost its sha can be matched neither way.
  writeFileSync(approval, JSON.stringify({ reviewer: 'kimi-a/k3.1-pro', verdict: 'READY' }))
  const [unknown] = scanHandoffs({ roots: [{ workspaceId: 'demo', root }] }).rows
  assert.equal(unknown.approval.matchesFile, null)
  assert.equal(unknown.approval.handoffSha256, null)
  assert.equal(SCAN_CACHE_MS, 60_000)
})

test('scan roots: every path rule, and the recent project roots of project-id rules', () => {
  const rules = [
    pathRule('/ws/alpha', { id: 'alpha' }),
    { id: 'legacy', match: 'project-id', projectId: 'demo' },
    pathRule('/ws/alpha', { id: 'alpha-again' }),
    { id: 'orphan', match: 'project-id', projectId: 'other' },
    { match: 'path', path: '/ws/no-id' },
    null,
  ]
  const sessions = [
    { workspaceId: 'legacy', root: '/clones/a', lastSeen: 5 },
    { workspaceId: 'legacy', root: '/clones/b', lastSeen: 9 },
    { workspaceId: 'legacy', root: '/clones/c', lastSeen: 7 },
    { workspaceId: 'legacy', root: '/clones/d', lastSeen: 1 },
    { workspaceId: 'legacy', root: '/clones/e', lastSeen: 3 },
    { workspaceId: 'legacy', root: '/clones/f', lastSeen: 2 },
    { workspaceId: 'legacy', root: '/clones/a', lastSeen: 4 },
    { workspaceId: 'legacy', lastSeen: 8 },
    { workspaceId: 'orphan' },
    { workspaceId: 'some-old-rule', root: '/gone', lastSeen: 50 },
  ]
  // Five most recent roots; a root hit by two sessions ranks by its latest hit.
  assert.deepEqual(handoffRoots(rules, sessions), [
    { workspaceId: 'alpha', root: '/ws/alpha' },
    { workspaceId: 'legacy', root: '/clones/b' },
    { workspaceId: 'legacy', root: '/clones/c' },
    { workspaceId: 'legacy', root: '/clones/a' },
    { workspaceId: 'legacy', root: '/clones/e' },
    { workspaceId: 'legacy', root: '/clones/f' },
  ])
  assert.equal(PROJECT_ROOTS_LIMIT, 5)
  assert.deepEqual(handoffRoots([], sessions), [])
  assert.deepEqual(handoffRoots(rules, undefined), [{ workspaceId: 'alpha', root: '/ws/alpha' }])
})

test('through the plugin: the ledger route, the KPI source, the range and the scan cache', async () => {
  const home = tempHome('handoff-plugin')
  const root = join(home, 'ws')
  cpSync(FIXTURE_ROOT, root, { recursive: true })
  // Fixed times: the draft was written on Jan 5, the plugin runs on Jan 8.
  // (`utimesSync` reads a plain number as seconds, so it takes Date objects.)
  const draftTime = new Date(local(1, 5, 9))
  utimesSync(join(root, DRAFT), draftTime, draftTime)
  const time = clock(local(1, 8, 12))
  const made = makeCtx()
  const plugin = mountPlugin(made.ctx, demoConfig(root), { home, now: time.fn })

  // Three bootstrap grants in the ledger are not three handoffs. The grants
  // belong to the session that is already monitored, as they do live.
  plugin.stats.noteActivity({ sessionId: 's0', at: local(1, 1, 12), workspaceId: 'demo', label: 'Demo', cwd: root })
  for (const key of ['g1', 'g2', 'g3']) plugin.stats.append({ kind: 'bootstrap_grant', key, at: local(1, 6, 12), sessionId: 's0', workspaceId: 'demo' })
  assert.equal(plugin.stats.aggregate({ range: 'all' }).totals.handoffs, 0, 'the bare aggregate knows no scan; the plugin passes it in')
  const scanned = plugin.scanHandoffsNow()
  assert.equal(scanned.rows.length, 2)
  assert.deepEqual(scanned.meta, { roots: 1, dirs: 4, entries: 7, truncated: false, warnings: [] })
  const kpi = plugin.stats.aggregate({ range: 'all', handoffs: scanned.rows, rules: plugin.get().workspaces, reviewerCandidates: plugin.get().reviewers.candidates })
  assert.equal(kpi.totals.handoffs, 2, 'the KPI counts the scanned documents, never the grants')
  assert.equal(kpi.totals.relayDue, 0)
  assert.deepEqual(kpi.byWorkspace, [{ workspaceId: 'demo', label: 'Demo', sessions: 1, relayDue: 0, handoffs: 2 }])
  assert.deepEqual(kpi.byReviewer, [{ provider: 'kimi-b', model: 'k3.1-pro', picks: 0, handoffs: 1 }], 'only the approved handoff names its reviewer')
  assert.deepEqual(kpi.byDay.filter(day => day.handoffs > 0).map(day => [day.date, day.handoffs]), [[localDay(local(1, 1, 10)), 1], [localDay(local(1, 5, 9)), 1]])

  const server = await serve(plugin.router)
  try {
    const get = async path => {
      const response = await rawRequest(server.port, { path: `${PREFIX}${path}`, headers: { host: `127.0.0.1:${server.port}` } })
      assert.equal(response.status, 200, path)
      return response
    }
    const ledger = await get('/handoffs')
    const body = ledger.json()
    assert.equal(body.ok, true)
    assert.equal(body.truncated, false)
    assert.deepEqual(body.scanned, { roots: 1, dirs: 4, entries: 7 })
    assert.equal(body.warnings, 0)
    assert.equal(body.scannedAt, time.now, 'the scan that just ran is reused inside its cache window')
    assert.equal(body.rows.length, 2)
    const approved = body.rows.find(row => row.file === APPROVED)
    assert.deepEqual(Object.keys(approved).sort(), [
      'approval', 'approvedAt', 'at', 'file', 'id', 'mtimeMs', 'name', 'oldSession', 'relayStatus', 'sha256', 'shaPartial', 'size', 'workspaceId',
    ])
    assert.equal(approved.approval.reviewer, 'kimi-b/k3.1-pro')
    assert.equal(approved.approval.matchesFile, true)
    const draft = body.rows.find(row => row.file === DRAFT)
    assert.equal(draft.approval, null)
    assert.equal(draft.approvedAt, null)
    assert.equal(ledger.text.includes(root), false, 'the workspace root is never echoed')
    assert.equal(ledger.text.includes(home), false, 'neither is any other host path of this test')

    // The range is applied to the scan result exactly as to the events.
    for (const [range, expected, reviewers] of [['24h', 0, 0], ['7d', 1, 0], ['30d', 2, 1], ['all', 2, 1]]) {
      const stats = (await get(`/stats?range=${range}`)).json()
      assert.equal(stats.totals.handoffs, expected, range)
      assert.equal(stats.byReviewer.reduce((sum, row) => sum + row.handoffs, 0), reviewers, range)
      assert.equal(stats.byWorkspace.reduce((sum, row) => sum + row.handoffs, 0), expected, range)
    }
    const state = (await get('/state')).json()
    assert.equal(state.kpi.handoffs, 2)
    assert.deepEqual(state.handoffs, { total: 2, truncated: false, scannedAt: time.now })
    const tool = await made.tools.get('relay_stats').execute({ action: 'summary', range: '7d' })
    assert.equal(tool.totals.handoffs, 1)
    assert.equal(tool.totals.bootstrap !== undefined, false, 'bootstrap events are no KPI of their own')
  } finally {
    await server.close()
  }

  // The scan is cached for a minute and refreshed afterwards. (Each new
  // document has its own text: identical copies would be de-duplicated.)
  plugin.scanHandoffsNow()
  const before = time.now
  writeDocument(root, ['relay'], 'HANDOFF_20260108_NEW.md', '# new (fixture)\n')
  const cached = (await pluginHandoffs(plugin)).json()
  assert.equal(cached.scannedAt, before, 'inside the cache window nothing is rescanned')
  assert.equal(cached.rows.length, 2)
  time.tick(SCAN_CACHE_MS + 1)
  const refreshed = (await pluginHandoffs(plugin)).json()
  assert.ok(refreshed.scannedAt > before)
  assert.equal(refreshed.rows.length, 3, 'the new handoff appears once the cache expired')
  // A backfill invalidates the scan at once (new sessions may add project roots).
  writeDocument(root, ['relay'], 'HANDOFF_20260109_NEWER.md', '# newer (fixture)\n')
  await plugin.runBackfill()
  assert.equal((await pluginHandoffs(plugin)).json().rows.length, 4)
  // Saving the workspace rules reaches the scan as well.
  await plugin.saveConfig({ workspaces: [] })
  const empty = plugin.scanHandoffsNow()
  assert.deepEqual(empty.rows, [])
  assert.equal(empty.meta.roots, 0)
  plugin.dispose()
})

/** `YYYY-MM-DD` of a local time, the way day keys are built. */
function localDay(ms) {
  const date = new Date(ms)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}
