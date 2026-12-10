/**
 * Read-only sample of the real session logs: the parse statistics of the
 * backfill, without running one.
 *
 *   node scripts/sample-backfill.mjs [--limit N] [--json]
 *
 * The logs are listed the way the backfill lists them — below
 * `$DSH_HOME/sessions`, newest first — and the first N (20 by default) are
 * read through the very functions a backfill pass uses (`listSessionLogs`,
 * `decodeLogBuffer`, `parseSessionLog`, `extractEvents`). What is printed is
 * what the backfill would make of them: logs found and sampled, sessions
 * parsed, lines, events, zstd frames, torn lines, the `relay_due` /
 * `bootstrap_seen` / `failover` counts, the earliest and latest event time,
 * and the logs that could not be parsed.
 *
 * Nothing is written — no watermark, no ledger, not a single directory: the
 * `Backfill` class is never instantiated. Nothing is filtered either: every
 * sampled log is parsed, subagent logs included, which the backfill skips by
 * default, and no workspace rule is applied, so a damaged log or a relay
 * notice shows up wherever it sits.
 *
 * The output names no path, user name or session id (a sampled log is its row
 * number, in listing order), so it can be pasted into a report. Keep the
 * output and this file that way: the sessions directory is resolved from the
 * environment at run time.
 */

import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { MAX_FILE_BYTES, decodeLogBuffer, extractEvents, listSessionLogs, parseSessionLog } from '../src/backfill.js'
import { isSubagentHeader } from '../src/workspaces.js'
import { ZSTD_MAGIC } from '../src/zstd-frames.js'

const DEFAULT_LIMIT = 20
/** Above this many sampled logs the text table lists only rows with something to report. */
const TABLE_ROWS = 40
const USAGE = 'usage: node scripts/sample-backfill.mjs [--limit N] [--json]'
const HEADERS = ['#', 'bytes', 'frames', 'lines', 'events', 'torn', 'kind', 'relay_due', 'bootstrap', 'failover', 'skip']

class UsageError extends Error {}

/** `--limit N` (also `--limit=N`) and `--json`; anything else is a usage error. */
function parseArgs(argv) {
  const options = { limit: DEFAULT_LIMIT, json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') options.json = true
    else if (arg === '--limit' || arg.startsWith('--limit=')) {
      const raw = arg === '--limit' ? argv[index += 1] : arg.slice('--limit='.length)
      if (raw === undefined || !/^\d+$/.test(raw) || Number(raw) < 1) {
        throw new UsageError(`--limit expects a positive whole number of logs, got ${raw ?? 'nothing'}`)
      }
      options.limit = Number(raw)
    } else throw new UsageError(`unknown argument: ${arg}`)
  }
  return options
}

/** Epoch milliseconds as an ISO string; null for anything that is not a valid time. */
function iso(time) {
  return Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? new Date(time).toISOString() : null
}

/**
 * Read and parse one session log the way the backfill's `processFile` does,
 * stopping where it stops (`skip`). The row carries numbers only.
 */
function sampleFile(file, index) {
  const row = {
    index,
    size: file.size,
    bytesRead: 0,
    compressed: null,
    frames: 0,
    lines: 0,
    events: 0,
    tornLines: 0,
    warnings: 0,
    truncated: false,
    version: null,
    subagent: null,
    relayDue: 0,
    bootstrapSeen: 0,
    failover: 0,
    firstAt: null,
    lastAt: null,
    skip: null,
  }
  if (file.size > MAX_FILE_BYTES) {
    row.skip = 'too-large'
    return row
  }
  let raw
  try {
    raw = readFileSync(file.path)
  } catch {
    row.skip = 'read-error'
    return row
  }
  row.bytesRead = raw.length
  row.compressed = raw.subarray(0, 4).equals(ZSTD_MAGIC)
  let decoded
  let parsed
  try {
    decoded = decodeLogBuffer(raw)
    parsed = parseSessionLog(decoded.text)
  } catch {
    row.skip = 'decode-error'
    return row
  }
  row.frames = decoded.frames
  row.warnings = decoded.warnings.length
  row.truncated = decoded.truncated
  row.lines = parsed.lines
  row.tornLines = parsed.skipped
  const header = parsed.header
  if (header === null) {
    row.skip = decoded.text.trim() === '' ? 'empty' : 'no-header'
    return row
  }
  row.version = typeof header.version === 'number' ? header.version : null
  row.subagent = isSubagentHeader(header)
  row.events = parsed.events.length
  for (const event of parsed.events) {
    if (typeof event.time !== 'number') continue
    if (row.firstAt === null || event.time < row.firstAt) row.firstAt = event.time
    if (row.lastAt === null || event.time > row.lastAt) row.lastAt = event.time
  }
  const sessionId = typeof header.id === 'string' && header.id !== '' ? header.id : file.sessionId
  const cwd = typeof header.cwd === 'string' && header.cwd !== '' ? header.cwd : null
  for (const event of extractEvents({ sessionId, cwd, workspaceId: 'sample', events: parsed.events })) {
    if (event.kind === 'relay_due') row.relayDue += 1
    else if (event.kind === 'bootstrap_seen') row.bootstrapSeen += 1
    else if (event.kind === 'failover') row.failover += 1
  }
  return row
}

/** The row as printed: times as ISO strings. */
function publicRow(row) {
  const { firstAt, lastAt, ...rest } = row
  return { ...rest, firstEventAt: iso(firstAt), lastEventAt: iso(lastAt) }
}

/** Read the first `limit` logs and total what was made of them. */
function sample(files, limit, source) {
  const rows = files.slice(0, limit).map((file, index) => sampleFile(file, index + 1))
  const parsed = rows.filter(row => row.skip === null)
  const sum = key => parsed.reduce((total, row) => total + row[key], 0)
  const count = test => parsed.filter(test).length
  const skipReasons = {}
  for (const row of rows) {
    if (row.skip !== null) skipReasons[row.skip] = (skipReasons[row.skip] ?? 0) + 1
  }
  let firstAt = null
  let lastAt = null
  for (const row of parsed) {
    for (const time of [row.firstAt, row.lastAt]) {
      if (time === null) continue
      if (firstAt === null || time < firstAt) firstAt = time
      if (lastAt === null || time > lastAt) lastAt = time
    }
  }
  return {
    ok: true,
    readOnly: true,
    source,
    limit,
    filesSeen: files.length,
    filesSampled: rows.length,
    sessionsParsed: parsed.length,
    rootSessions: count(row => row.subagent === false),
    subagentSessions: count(row => row.subagent === true),
    filesSkipped: rows.length - parsed.length,
    skipReasons,
    compressedFiles: count(row => row.compressed === true),
    plainFiles: count(row => row.compressed === false),
    bytesRead: rows.reduce((total, row) => total + row.bytesRead, 0),
    frames: sum('frames'),
    lines: sum('lines'),
    events: sum('events'),
    tornLines: sum('tornLines'),
    decodeWarnings: sum('warnings'),
    truncatedFiles: count(row => row.truncated),
    relayDue: sum('relayDue'),
    bootstrapSeen: sum('bootstrapSeen'),
    failover: sum('failover'),
    firstEventAt: iso(firstAt),
    lastEventAt: iso(lastAt),
    files: rows.map(publicRow),
  }
}

/** A left-aligned text table. */
function table(header, rows) {
  const widths = header.map((title, column) => rows.reduce((width, row) => Math.max(width, String(row[column]).length), title.length))
  const line = cells => cells.map((cell, column) => String(cell).padEnd(widths[column])).join('  ').trimEnd()
  return [line(header), ...rows.map(line)]
}

const troubled = row => row.skip !== null || row.tornLines > 0 || row.truncated || row.warnings > 0
const cellsOf = row => [
  row.index, row.size, row.frames, row.lines, row.events, row.tornLines,
  row.subagent === null ? '-' : row.subagent ? 'subagent' : 'root',
  row.relayDue, row.bootstrapSeen, row.failover, row.skip ?? '-',
]

function printText(report) {
  const reasons = Object.entries(report.skipReasons).map(([reason, count]) => `${reason}: ${count}`).join(', ')
  console.log('sample-backfill: read-only, nothing is written')
  console.log(`sessions dir: ${report.source}`)
  console.log(`logs found: ${report.filesSeen}   sampled: ${report.filesSampled} (limit ${report.limit}, newest first, the backfill's order)`)
  if (report.filesSeen === 0) console.log('(no session.v*.jsonl or session.v*.jsonl.zstd below the sessions directory)')
  console.log(`sessions parsed: ${report.sessionsParsed}   root: ${report.rootSessions}   subagent: ${report.subagentSessions}   skipped: ${report.filesSkipped}${reasons === '' ? '' : ` (${reasons})`}`)
  console.log(`zstd logs: ${report.compressedFiles}   plain: ${report.plainFiles}   zstd frames: ${report.frames}   bytes read: ${report.bytesRead}`)
  console.log(`lines: ${report.lines}   events: ${report.events}   torn lines: ${report.tornLines}   decode warnings: ${report.decodeWarnings}   truncated logs: ${report.truncatedFiles}`)
  console.log(`relay_due: ${report.relayDue}   bootstrap_seen: ${report.bootstrapSeen}   failover: ${report.failover}`)
  console.log(`first event: ${report.firstEventAt ?? '-'}   last event: ${report.lastEventAt ?? '-'}`)
  const rows = report.files
  const shown = rows.length > TABLE_ROWS ? rows.filter(troubled) : rows
  if (shown.length < rows.length) console.log(`logs with something to report: ${shown.length} of ${rows.length} (the others parsed cleanly)`)
  if (shown.length > 0) for (const line of table(HEADERS, shown.map(cellsOf))) console.log(line)
}

function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE)
    return
  }
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    console.error(USAGE)
    console.error(error.message)
    process.exitCode = 2
    return
  }
  // The same resolution as the plugin: `$DSH_HOME`, else `~/.dsh`.
  const sessionsDir = join(process.env.DSH_HOME?.trim() ?? join(homedir(), '.dsh'), 'sessions')
  const source = process.env.DSH_HOME === undefined ? '~/.dsh/sessions (DSH_HOME is not set)' : '$DSH_HOME/sessions'
  const missing = reason => {
    console.log(options.json
      ? JSON.stringify({ ok: false, reason, source, filesSeen: 0, filesSampled: 0 })
      : `${reason === 'sessions-dir-not-found' ? 'no sessions directory' : 'cannot read the sessions directory'} at ${source}: nothing to sample`)
  }
  try {
    if (!statSync(sessionsDir).isDirectory()) return missing('sessions-dir-not-found')
  } catch {
    return missing('sessions-dir-not-found')
  }
  const files = listSessionLogs(sessionsDir)
  if (files.length === 0) {
    try {
      accessSync(sessionsDir, constants.R_OK | constants.X_OK)
    } catch {
      return missing('sessions-dir-unreadable')
    }
  }
  const report = sample(files, options.limit, source)
  if (options.json) console.log(JSON.stringify(report, null, 2))
  else printText(report)
}

main()
