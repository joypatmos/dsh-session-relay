/**
 * History backfill from the durable session logs.
 *
 * DSH stores a root session as `$DSH_HOME/sessions/<encoded-cwd>/session-<id>/`
 * and a subagent session as `$DSH_HOME/sessions/<encoded-cwd>/<id>/` (the
 * same layout without the prefix); both hold `session.v*.jsonl[.zstd]`. The
 * first line is the session header
 * (`{"type":"session","version":4,"id":…,"createdAt":…,"cwd":…}`); the
 * following lines are events (`seq`, `time` in ms, `data`). The compressed
 * form is a concatenation of zstd frames — see zstd-frames.js.
 *
 * Both directory forms are listed; the header of the log (not the directory
 * name) decides through `excludeSubagents` whether a subagent log counts.
 *
 * What the backfill derives from a log:
 *
 * - activity: every event time feeds the session index (`activeMs`);
 * - `relay_due` / `failover`: `user/message` events whose
 *   `source.kind === 'session-relay'`, keyed by the message id the guard
 *   generated (`relay_due#<message.id>`, falling back to
 *   `relay_due#<sessionId>#<seq>`), so a live-recorded injection is never
 *   counted twice by a later — even forced — backfill;
 * - `bootstrap_seen`: a scheduled delivery that starts with the bootstrap
 *   marker. The log cannot prove a grant happened, so this is *seen*, never
 *   `bootstrap_grant`.
 *
 * Runs are sliced (≤ 300 files or 8 seconds) and resumable: `backfill.json`
 * keeps a `{mtimeMs, size, lastSeq}` watermark per log plus the imported
 * keys, so unchanged files are skipped and only the new tail is processed.
 * A log that was skipped (subagent, other workspace, too large, unreadable)
 * is watermarked too, with the reason: an unchanged one is not read again,
 * and it is re-read once its reason stops to apply (`skipExpired`).
 *
 * Reading is strictly read-only and bounded: only `$DSH_HOME/sessions`, at
 * most 64 MB per file.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { ensureDataDir, isPlainObject, readJsonFile, writeFileAtomic } from './config.js'
import { RELAY_SOURCE, classifyRelayText, isBootstrapPrompt, parseMeta, scheduledPrompt, textOf } from './protocol.js'
import { inspectZstdFrames } from './zstd-frames.js'
import { createdAtOf, isSubagentHeader } from './workspaces.js'

/**
 * A session directory and its id: `session-<id>` for a root session, a bare
 * `<id>` for a subagent session (verified against real 0.2.2-rc.5 stores).
 * A directory without a session log is never listed, whatever its name.
 */
export const SESSION_DIR = /^(?:session-)?(.+)$/
export const LOG_FILE = /^session\.v\d+\.jsonl(\.zstd)?$/
export const MAX_FILE_BYTES = 64 * 1024 * 1024
export const MAX_LISTED_FILES = 50_000
export const SLICE_FILES = 300
export const SLICE_MS = 8_000
export const STATE_FILE = 'backfill.json'
export const STATE_VERSION = 1
/** Only this prefix of a line is inspected before deciding to JSON-parse it. */
export const FAST_HEAD = 512

/** Decode a session-log buffer (multi-frame zstd or plain JSONL). */
export function decodeLogBuffer(buffer) {
  const input = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? [])
  const compressed = input.length >= 4 && input[0] === 0x28 && input[1] === 0xb5 && input[2] === 0x2f && input[3] === 0xfd
  if (!compressed) return { text: input.toString('utf8'), frames: 0, warnings: [], truncated: false }
  const result = inspectZstdFrames(input)
  return { text: result.buffer.toString('utf8'), frames: result.frames, warnings: result.warnings, truncated: result.truncated }
}

const TYPE_RE = /"type"\s*:\s*"([^"\\]+)"/
const SEQ_RE = /"seq"\s*:\s*(\d+)/
const TIME_RE = /"time"\s*:\s*(\d+)/

/**
 * Parse a session log into a header and a light event list. Only the session
 * header and `user/message` events keep their `data`; every other event keeps
 * `seq` and `time`, which is all the statistics need.
 *
 * @returns {{ header: object|null, events: Array<{seq?: number, time?: number, type: string, data?: object}>, lines: number, skipped: number }}
 */
export function parseSessionLog(text) {
  let head = null
  const events = []
  let lines = 0
  let skipped = 0
  const source = typeof text === 'string' ? text : ''
  let start = 0
  while (start <= source.length) {
    let end = source.indexOf('\n', start)
    if (end === -1) end = source.length
    const line = end > start ? source.slice(start, end) : ''
    start = end + 1
    if (line === '') continue
    lines += 1
    const fast = line.length > FAST_HEAD ? line.slice(0, FAST_HEAD) : line
    const type = TYPE_RE.exec(fast)?.[1]
    const seq = SEQ_RE.exec(fast)?.[1]
    const time = TIME_RE.exec(fast)?.[1]
    if (type !== undefined && type !== 'session' && type !== 'user/message' && time !== undefined) {
      events.push({ seq: seq === undefined ? undefined : Number(seq), time: Number(time), type })
      continue
    }
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      // A torn last line (the log is read while being flushed) is skipped;
      // the next incremental run re-reads the file once it has grown.
      skipped += 1
      continue
    }
    if (!parsed || typeof parsed !== 'object') {
      skipped += 1
      continue
    }
    if (parsed.type === 'session' && head === null) {
      head = parsed
      continue
    }
    events.push({
      seq: Number.isFinite(parsed.seq) ? parsed.seq : undefined,
      time: Number.isFinite(parsed.time) ? parsed.time : undefined,
      type: String(parsed.type ?? ''),
      ...(parsed.type === 'user/message' && parsed.data && typeof parsed.data === 'object' ? { data: parsed.data } : {}),
    })
  }
  return { header: head, events, lines, skipped }
}

export { createdAtOf }

/**
 * The ledger events a (new) slice of parsed log events implies.
 *
 * @returns {Array<object>} events ready for `StatsStore.append()`
 */
export function extractEvents({ sessionId, cwd, workspaceId, events, marker = '[DSH-RELAY-BOOTSTRAP]' }) {
  const out = []
  let bootstrapSeen = false
  for (const event of Array.isArray(events) ? events : []) {
    if (typeof event.time !== 'number') continue
    const seq = typeof event.seq === 'number' ? event.seq : null
    if (event.type !== 'user/message' || !isPlainObject(event.data)) continue
    const source = event.data.source?.kind
    if (source === RELAY_SOURCE) {
      const kind = classifyRelayText(textOf(event.data))
      if (kind === null) continue
      const meta = parseMeta(textOf(event.data)) ?? {}
      const id = typeof event.data.id === 'string' && event.data.id !== '' ? event.data.id : null
      const base = {
        kind,
        origin: 'backfill',
        key: id !== null ? `${kind}#${id}` : `${kind}#${sessionId}#${seq ?? event.time}`,
        at: event.time,
        sessionId,
        cwd,
        workspaceId,
      }
      if (kind === 'relay_due') {
        out.push({
          ...base,
          pressureTokens: Number.isFinite(meta.pressure) ? meta.pressure : undefined,
          thresholdTokens: Number.isFinite(meta.hard) ? meta.hard : undefined,
          soft: Number.isFinite(meta.soft) ? meta.soft : undefined,
          emergency: Number.isFinite(meta.emergency) ? meta.emergency : undefined,
        })
      } else {
        const target = typeof meta.to === 'string' ? meta.to.split('/') : []
        // A quota-resume notice (trailer `resumeTrigger=timer`) carries the
        // failover marker only so the inbox sweep treats it as its own: what
        // happened was a resume on the waited-for route, not a switch. Count
        // it as one, under the same key the live `failover_resume` row uses,
        // so the two dedupe instead of inflating the failover count.
        if (meta.resumeTrigger === 'timer') {
          out.push({
            ...base,
            kind: 'failover_resume',
            key: id !== null ? `failover_resume#${id}` : `failover_resume#${sessionId}#${seq ?? event.time}`,
            provider: target[0] || undefined,
            model: target.length === 2 ? target[1] : undefined,
            code: typeof meta.code === 'string' ? meta.code : undefined,
            meta: { trigger: 'timer', code: typeof meta.code === 'string' ? meta.code : undefined },
          })
          continue
        }
        out.push({
          ...base,
          from: typeof meta.from === 'string' ? meta.from : undefined,
          to: target.length === 2 ? { provider: target[0], model: target[1] } : undefined,
          code: typeof meta.code === 'string' ? meta.code : undefined,
        })
      }
      continue
    }
    if (source === 'schedule' && !bootstrapSeen) {
      const prompt = scheduledPrompt(textOf(event.data), marker)
      if (isBootstrapPrompt(prompt, marker)) {
        bootstrapSeen = true
        out.push({ kind: 'bootstrap_seen', origin: 'backfill', key: `bootstrap_seen#${sessionId}`, at: event.time, sessionId, cwd, workspaceId })
      }
    }
  }
  return out
}

/**
 * Every session log below a sessions directory, newest first (modification
 * time): both directory forms of the store, regular files named like a
 * session log, at most `MAX_LISTED_FILES`. Read-only; symbolic links are
 * never followed and an unreadable directory is left out.
 *
 * @returns {Array<{path: string, rel: string, sessionId: string, mtimeMs: number, size: number}>}
 */
export function listSessionLogs(sessionsDir) {
  const out = []
  let root
  try {
    root = readdirSync(sessionsDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const cwdEntry of root) {
    if (!cwdEntry.isDirectory() || cwdEntry.isSymbolicLink()) continue
    const cwdDir = join(sessionsDir, cwdEntry.name)
    let sessionDirs
    try {
      sessionDirs = readdirSync(cwdDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sessionEntry of sessionDirs) {
      if (!sessionEntry.isDirectory() || sessionEntry.isSymbolicLink() || !SESSION_DIR.test(sessionEntry.name)) continue
      const sessionDir = join(cwdDir, sessionEntry.name)
      let files
      try {
        files = readdirSync(sessionDir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const file of files) {
        if (!file.isFile() || !LOG_FILE.test(file.name)) continue
        const path = join(sessionDir, file.name)
        try {
          const stat = statSync(path)
          out.push({ path, rel: relative(sessionsDir, path), sessionId: sessionEntry.name.replace(SESSION_DIR, '$1'), mtimeMs: Math.floor(stat.mtimeMs), size: stat.size })
        } catch {
          /* vanished between listing and stat */
        }
        if (out.length >= MAX_LISTED_FILES) return out.sort((a, b) => b.mtimeMs - a.mtimeMs)
      }
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

export class Backfill {
  /**
   * @param {{ sessionsDir: string, stats: object, matcher: { match(cwd: string): object }, config: () => object,
   *           dataDir: string, logger?: object, now?: () => number, sliceFiles?: number, sliceMs?: number }} options
   */
  constructor({ sessionsDir, stats, matcher, config, dataDir, logger, now = Date.now, sliceFiles = SLICE_FILES, sliceMs = SLICE_MS }) {
    this.sessionsDir = sessionsDir
    this.stats = stats
    this.matcher = matcher
    this.config = typeof config === 'function' ? config : () => ({})
    this.dataDir = dataDir
    this.statePath = join(dataDir, STATE_FILE)
    this.logger = logger
    this.now = now
    this.sliceFiles = sliceFiles
    this.sliceMs = sliceMs
    this.state = { v: STATE_VERSION, files: {}, keys: [] }
    this.running = false
    this.lastRun = null
    this.lastSummary = null
    this.loaded = false
  }

  loadState() {
    const parsed = readJsonFile(this.statePath)
    this.state = { v: STATE_VERSION, files: {}, keys: [] }
    if (isPlainObject(parsed)) {
      if (isPlainObject(parsed.files)) {
        for (const [key, value] of Object.entries(parsed.files)) {
          if (!isPlainObject(value)) continue
          this.state.files[key] = {
            mtimeMs: Number(value.mtimeMs),
            size: Number(value.size),
            lastSeq: Number.isFinite(value.lastSeq) ? value.lastSeq : -1,
            ...(typeof value.skip === 'string' ? { skip: value.skip } : {}),
            ...(typeof value.cwd === 'string' ? { cwd: value.cwd } : {}),
          }
        }
      }
      if (Array.isArray(parsed.keys)) {
        this.state.keys = parsed.keys.filter(key => typeof key === 'string')
        this.stats.rememberKeys(this.state.keys)
      }
    }
    this.loaded = true
    return this.state
  }

  saveState() {
    if (!this.loaded) this.loadState()
    ensureDataDir(this.dataDir)
    this.state.keys = this.stats.exportedKeys()
    writeFileAtomic(this.statePath, `${JSON.stringify({ v: STATE_VERSION, updatedAt: new Date(this.now()).toISOString(), files: this.state.files, keys: this.state.keys })}\n`)
  }

  /** Every session log under the sessions directory, newest first. */
  listFiles() {
    return listSessionLogs(this.sessionsDir)
  }

  /** Public state of the last and any running pass. */
  status() {
    return {
      running: this.running,
      lastRunAt: this.lastRun?.startedAt ?? null,
      lastDurationMs: this.lastRun?.durationMs ?? null,
      lastSummary: this.lastSummary,
    }
  }

  async yieldLoop() {
    await new Promise(resolve => setImmediate(resolve))
  }

  /**
   * Run one backfill pass.
   *
   * @param {{ force?: boolean }} options `force` ignores the file watermark
   *   (events are still de-duplicated by key).
   */
  async run({ force = false } = {}) {
    if (this.running) return { started: false, reason: 'already-running', summary: this.lastSummary }
    if (!this.loaded) this.loadState()
    this.running = true
    const startedAt = this.now()
    const summary = {
      startedAt,
      forced: force === true,
      filesSeen: 0,
      filesScanned: 0,
      filesUnchanged: 0,
      filesSkipped: 0,
      reasons: {},
      eventsImported: 0,
      relayDue: 0,
      failover: 0,
      bootstrapSeen: 0,
      truncated: false,
      warnings: 0,
      pending: false,
    }
    const config = this.config() ?? {}
    const skip = (file, previous, name, extra = {}) => {
      summary.reasons[name] = (summary.reasons[name] ?? 0) + 1
      summary.filesSkipped += 1
      // A skipped file is watermarked like an imported one. Without that, the
      // subagent logs of a real store (about 45 % of it) would be read and
      // decoded again on every pass and use up every slice for good, so the
      // history behind them would never be reached. `skip` lets a later pass
      // notice when the reason no longer applies (see `skipExpired`).
      this.state.files[file.rel] = { mtimeMs: file.mtimeMs, size: file.size, lastSeq: Number.isFinite(previous?.lastSeq) ? previous.lastSeq : -1, skip: name, ...extra }
    }
    try {
      const files = this.listFiles()
      summary.filesSeen = files.length
      const seenRel = new Set()
      let scanned = 0
      for (const file of files) {
        seenRel.add(file.rel)
        const previous = force ? undefined : this.state.files[file.rel]
        if (previous !== undefined && previous.mtimeMs === file.mtimeMs && previous.size === file.size && !this.skipExpired(previous, config)) {
          summary.filesUnchanged += 1
          continue
        }
        if (scanned >= this.sliceFiles || this.now() - startedAt > this.sliceMs) {
          summary.pending = true
          break
        }
        scanned += 1
        summary.filesScanned += 1
        try {
          this.processFile(file, previous, summary, config, skip)
        } catch {
          // The raw error (it may name a path) stays in the host log only.
          this.logger?.warn?.('session-relay: backfill could not read one session log')
          skip(file, previous, 'read-error')
        }
        await this.yieldLoop()
      }
      if (!summary.pending) {
        for (const rel of Object.keys(this.state.files)) {
          if (!seenRel.has(rel)) delete this.state.files[rel]
        }
      }
      this.saveState()
    } finally {
      this.running = false
      this.lastRun = { startedAt, durationMs: Math.max(0, this.now() - startedAt) }
      summary.durationMs = this.lastRun.durationMs
      this.lastSummary = summary
    }
    return { started: true, summary }
  }

  /**
   * True when a file that was skipped earlier has to be read again because
   * its reason no longer applies: subagent logs once they are included, and
   * logs of a cwd that became a relay workspace. Every other skip clears only
   * when the file itself changes.
   */
  skipExpired(previous, config) {
    if (typeof previous.skip !== 'string') return false
    if (previous.skip === 'subagent') return config?.excludeSubagents === false
    if (previous.skip === 'no-workspace') return typeof previous.cwd === 'string' && this.matcher.match(previous.cwd).matched === true
    return false
  }

  processFile(file, previous, summary, config, skip) {
    if (file.size > MAX_FILE_BYTES) {
      skip(file, previous, 'too-large')
      return
    }
    const decoded = decodeLogBuffer(readFileSync(file.path))
    if (decoded.warnings.length > 0) summary.warnings += decoded.warnings.length
    if (decoded.truncated) {
      summary.truncated = true
      summary.warnings += 1
    }
    const parsed = parseSessionLog(decoded.text)
    const header = isPlainObject(parsed.header) ? parsed.header : {}
    const sessionId = typeof header.id === 'string' && header.id !== '' ? header.id : file.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') {
      skip(file, previous, 'no-session-id')
      return
    }
    if (config.excludeSubagents !== false && isSubagentHeader(header)) {
      skip(file, previous, 'subagent', typeof header.cwd === 'string' ? { cwd: header.cwd } : {})
      return
    }
    const cwd = typeof header.cwd === 'string' && header.cwd !== '' ? header.cwd : null
    const createdAt = createdAtOf(header)
    const workspace = cwd === null ? { matched: false } : this.matcher.match(cwd)
    // `-1` when nothing of this file was imported yet; a log's first seq is 0,
    // so "unknown" must not be `null` (which compares as 0 and would lose it).
    const lastSeq = Number.isFinite(previous?.lastSeq) ? previous.lastSeq : -1
    const events = lastSeq < 0 ? parsed.events : parsed.events.filter(event => event.seq === undefined || event.seq > lastSeq)

    if (!workspace.matched) {
      // Not a relay workspace: only remember the cwd for the dropdown. Nothing
      // is imported, so the watermark keeps `lastSeq` at "nothing yet" — once
      // a rule matches this cwd, the whole log is still to be read.
      this.stats.noteSeen({ sessionId, at: file.mtimeMs, cwd })
      skip(file, previous, 'no-workspace', cwd === null ? {} : { cwd })
      return
    }

    for (const event of events) {
      if (typeof event.time !== 'number') continue
      this.stats.noteActivity({
        sessionId,
        at: event.time,
        cwd,
        workspaceId: workspace.workspaceId,
        label: workspace.label,
        root: workspace.root,
        firstSeen: createdAt,
      })
    }
    const derived = extractEvents({ sessionId, cwd, workspaceId: workspace.workspaceId, events, marker: config.policy?.bootstrapMarker })
    for (const event of derived) {
      if (!this.stats.append(event)) continue
      summary.eventsImported += 1
      if (event.kind === 'relay_due') summary.relayDue += 1
      else if (event.kind === 'failover') summary.failover += 1
      else if (event.kind === 'bootstrap_seen') summary.bootstrapSeen += 1
    }
    this.state.files[file.rel] = { mtimeMs: file.mtimeMs, size: file.size, lastSeq: maxSeq(events, lastSeq) }
  }
}

function maxSeq(events, floor = -1) {
  let max = floor
  for (const event of events) {
    if (typeof event.seq === 'number' && event.seq > max) max = event.seq
  }
  return max
}

export default Backfill
