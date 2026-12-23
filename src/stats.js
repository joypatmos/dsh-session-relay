/**
 * Relay statistics: the event ledger, the session index and the aggregates
 * shown in the panel.
 *
 * Data files live in `$DSH_HOME/session-relay/` (directory 0700, files 0600):
 *
 * - `events.jsonl` — append-only ledger; rotated at 8 MB (`events.1.jsonl`,
 *   `events.2.jsonl`) and pruned by `stats.retentionDays` at load.
 * - `sessions.json` — the session index (first/last seen, the active-time
 *   segments and their total, peak pressure, per-day activity), written
 *   atomically after a 5 s debounce.
 *
 * Identity across live and backfill: `relay_due` and `failover` events carry
 * the plugin-generated id of the injected message (`relay_due#<message.id>`,
 * falling back to `relay_due#<sessionId>#<seq>` for id-less history). The
 * in-memory key set is what makes a forced backfill of a session that already
 * recorded its live event a no-op.
 *
 * `workspace_grant` is live only and keyed by the session
 * (`workspace_grant#<sessionId>`): the key set — reloaded from the ledger —
 * keeps it at one row per session, whatever plugin remounts happen in between.
 *
 * `route_switch` is live only and unkeyed: one row per route change the
 * plugin itself made outside a failure — the first-step lead selection
 * (`meta.source: auto`) and a `relay_route` call (`meta.source: tool`,
 * `meta.refused` when the strategy turned it down). It is what makes a
 * voluntary switch explainable in the ledger; an automatic failover keeps
 * its own `failover` rows.
 *
 * Only session metadata is stored (cwd, timestamps, token counts, model
 * names) — never conversation text, and never secret-shaped fields.
 *
 * Active time: a session keeps its observation times as ordered segments
 * (`intervalsOf`) and `activeMs` is their total length, so a backfill that
 * arrives after newer observations merges into the history instead of being
 * dropped. A range reports the part of the segments inside its window
 * (`activeMsInRange`), never the lifetime of the sessions it lists.
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDataDir, writeFileAtomic } from './config.js'
import { resolveReviewer } from './reviewers.js'

export const EVENT_KINDS = Object.freeze(['relay_due', 'bootstrap_grant', 'workspace_grant', 'bootstrap_seen', 'failover', 'failover_scheduled', 'failover_resume', 'reviewer_pick', 'handoff_seen', 'decision_nudge', 'route_switch', 'compaction_blocked', 'compaction_guard'])
export const LEDGER_VERSION = 1
export const ROTATE_BYTES = 8 * 1024 * 1024
export const ROTATE_KEEP = 2
export const KEY_LIMIT = 200_000
export const PERSIST_KEY_LIMIT = 20_000
export const ACTIVITY_GAP_MS = 5 * 60_000
/**
 * The most active-time segments one session keeps. It is a bound on the size
 * of the index and of the aggregate, not a realistic count: a session needs
 * this many separate bursts (more than five minutes apart) to reach it.
 */
export const INTERVAL_LIMIT = 256
export const DAY_MS = 86_400_000
export const CACHE_MS = 5_000
export const FLUSH_DELAY_MS = 5_000
export const SESSION_DAY_LIMIT = 64
export const BY_DAY_LIMIT = 90
export const BY_WORKSPACE_LIMIT = 20
export const BY_REVIEWER_LIMIT = 16
export const SESSIONS_LIMIT = 200
export const RANGES = Object.freeze(['24h', '7d', '30d', 'all'])

/** Field names that must never appear in a stored event (secret-shaped). */
const SECRET_FIELD = /(api[-_]?key|^access[-_]?token|^token$|^tokens$|secret|pass(word|wd|phrase)?|authorization|credential|cookie|bearer)/i
const META_VALUE_LIMIT = 200

/**
 * A list of short names for a scalar-only meta field, packed within
 * `META_VALUE_LIMIT`: as many whole `provider/model` entries as fit, then
 * `…(+N)` for the ones that did not. Never a half route — the panel reads the
 * field with `split(',')` and could not tell a cut name from a whole one.
 */
export function packMetaList(names, limit = META_VALUE_LIMIT) {
  const kept = []
  let length = 0
  for (const name of names) {
    const cost = name.length + (kept.length === 0 ? 0 : 1)
    if (length + cost > limit) break
    kept.push(name)
    length += cost
  }
  const suffixFor = rest => `…(+${rest})`
  if (names.length === kept.length) return kept.join(',')
  /** `kept` plus the suffix, with the comma between them when something is kept. */
  const withSuffix = () => (kept.length === 0 ? suffixFor(names.length) : `${kept.join(',')},${suffixFor(names.length - kept.length)}`)
  let packed = withSuffix()
  while (kept.length > 0 && packed.length > limit) {
    kept.pop()
    packed = withSuffix()
  }
  return packed
}

export function dayKey(ms) {
  const date = new Date(ms)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

export function rangeStart(range, now) {
  switch (range) {
    case '24h': return now - DAY_MS
    case '7d': return now - 7 * DAY_MS
    case '30d': return now - 30 * DAY_MS
    case 'all': return 0
    default: return null
  }
}

/**
 * The active-time segments of a list of observation times, whatever their
 * order: the times are sorted and de-duplicated, and every run of consecutive
 * times at most five minutes apart becomes one segment `[start, end]` — the
 * span from the first to the last observation of one burst of activity.
 *
 * The active time of a session is the total length of its segments. As the
 * segments are built from the set of times, the result does not depend on
 * the order the observations arrive in: a backfill of older history merges
 * into them as if it had been seen first.
 *
 * @param {number[]} times observation times (ms); what is not a finite number is skipped
 * @returns {number[][]} `[start, end]` pairs, ordered, disjoint, and more than
 *   `ACTIVITY_GAP_MS` apart
 */
export function intervalsOf(times) {
  const points = []
  for (const value of Array.isArray(times) ? times : []) {
    const time = Number(value)
    if (Number.isFinite(time)) points.push(time)
  }
  points.sort((a, b) => a - b)
  const intervals = []
  let previous
  for (const time of points) {
    if (previous === undefined) intervals.push([time, time])
    else if (time > previous) {
      if (time - previous <= ACTIVITY_GAP_MS) intervals[intervals.length - 1][1] = time
      else intervals.push([time, time])
    }
    previous = time
  }
  return intervals
}

/** The total length of segments: `[start, end]` pairs as `intervalsOf` returns them. */
export function sumIntervals(intervals) {
  let total = 0
  for (const pair of Array.isArray(intervals) ? intervals : []) {
    if (Array.isArray(pair)) total += pair[1] - pair[0]
  }
  return total
}

/**
 * Active time of a list of observation times: the total length of their
 * segments (`intervalsOf`), independent of the order they are listed in.
 */
export function activeMsOf(times) {
  return sumIntervals(intervalsOf(times))
}

/**
 * The part of the segments that lies inside `[since, until]` — the active
 * time of a range. A segment that crosses either edge counts for its overlap
 * only; an observation is a point in time, so a session seen once inside the
 * range has no active time there.
 */
export function activeMsInWindow(intervals, since, until) {
  let total = 0
  for (const pair of Array.isArray(intervals) ? intervals : []) {
    if (Array.isArray(pair)) total += Math.max(0, Math.min(pair[1], until) - Math.max(pair[0], since))
  }
  return total
}

/**
 * Add one observation time to the segments of a session, in place. The time
 * joins the segment before it, the segment after it, both at once (which
 * fuses the two), or starts a new segment; a time a segment already covers
 * changes nothing.
 *
 * Beyond `INTERVAL_LIMIT` segments the two oldest adjacent ones are fused
 * into the span of both. That is a bound, not a normal case: the segments
 * above it stay exact and the session keeps every millisecond it observed,
 * but the total of that oldest part becomes an approximation — it grows by
 * the pause that was fused in, and never beyond the wall time of the span.
 *
 * @returns {boolean} whether the segments changed (a repeated time is not new activity)
 */
function insertPoint(intervals, time) {
  // The first segment that ends at or after `time`: everything before it ends earlier.
  let low = 0
  let high = intervals.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (intervals[middle][1] < time) low = middle + 1
    else high = middle
  }
  const next = intervals[low]
  const previous = intervals[low - 1]
  if (next !== undefined && time >= next[0]) return false
  const joinsPrevious = previous !== undefined && time - previous[1] <= ACTIVITY_GAP_MS
  const joinsNext = next !== undefined && next[0] - time <= ACTIVITY_GAP_MS
  if (joinsPrevious && joinsNext) {
    previous[1] = next[1]
    intervals.splice(low, 1)
  } else if (joinsPrevious) previous[1] = time
  else if (joinsNext) next[0] = time
  else intervals.splice(low, 0, [time, time])
  while (intervals.length > INTERVAL_LIMIT) {
    intervals[0][1] = intervals[1][1]
    intervals.splice(1, 1)
  }
  return true
}

/**
 * Segments as they are read back from the index, in the canonical form
 * `insertPoint` maintains: ordered, fused where they overlap or lie within
 * the gap of each other, and at most `INTERVAL_LIMIT` of them.
 */
function normalizeIntervals(pairs) {
  pairs.sort((a, b) => a[0] - b[0])
  const intervals = []
  for (const [start, end] of pairs) {
    const last = intervals[intervals.length - 1]
    if (last !== undefined && start - last[1] <= ACTIVITY_GAP_MS) last[1] = Math.max(last[1], end)
    else intervals.push([start, end])
  }
  while (intervals.length > INTERVAL_LIMIT) {
    intervals[0][1] = intervals[1][1]
    intervals.splice(1, 1)
  }
  return intervals
}

/**
 * The segments of a stored session row. Rows written since the segments
 * exist carry them (`intervals`). A row of an earlier version has only
 * `firstSeen` / `lastSeen` / `lastAt` / `activeMs`: its recorded time becomes
 * one segment of that length ending at the last observation — an
 * approximation (the bursts it was made of are lost) that keeps the total
 * and where the session was last active. Unreadable segments never throw:
 * what is not a pair of finite numbers is dropped (a reversed pair is kept
 * as its span), and a row left without any falls back to the single-segment
 * form.
 */
function rowIntervals(row) {
  const pairs = []
  for (const pair of Array.isArray(row.intervals) ? row.intervals : []) {
    if (!Array.isArray(pair)) continue
    // Numbers only: anything else (null, "", a nested list) is damage, not a time.
    const [start, end] = pair
    if (typeof start !== 'number' || typeof end !== 'number' || !Number.isFinite(start) || !Number.isFinite(end)) continue
    pairs.push(start <= end ? [start, end] : [end, start])
  }
  if (pairs.length > 0) return normalizeIntervals(pairs)
  const anchor = [row.lastAt, row.lastSeen, row.firstSeen].find(value => typeof value === 'number' && Number.isFinite(value))
  const ms = typeof row.activeMs === 'number' && Number.isFinite(row.activeMs) ? row.activeMs : 0
  return ms > 0 && anchor !== undefined ? [[anchor - ms, anchor]] : []
}

export function isKnownKind(kind) {
  return EVENT_KINDS.includes(kind)
}

/** Guard against secret-shaped keys or oversized values in free-form meta. */
export function sanitizeMeta(meta) {
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) return {}
  const out = {}
  for (const [key, value] of Object.entries(meta).slice(0, 32)) {
    if (SECRET_FIELD.test(key)) continue
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
      out[key] = typeof value === 'string' ? value.slice(0, META_VALUE_LIMIT) : value
    }
  }
  return out
}

/**
 * Reduce an event to the documented shape. Unknown fields are dropped so no
 * conversation text or secret-shaped value can leak into the ledger.
 */
export function normalizeEvent(event, now) {
  const kind = String(event?.kind ?? '')
  if (!isKnownKind(kind)) throw new Error(`unknown event kind: ${kind}`)
  const record = {
    v: LEDGER_VERSION,
    id: typeof event.id === 'string' && event.id ? event.id : randomUUID(),
    at: Number.isFinite(event.at) ? event.at : now,
    kind,
  }
  for (const field of ['key', 'origin', 'sessionId', 'cwd', 'workspaceId', 'model', 'provider']) {
    if (typeof event[field] === 'string' && event[field].length > 0) record[field] = event[field].slice(0, 4_096)
  }
  for (const field of ['pressureTokens', 'thresholdTokens', 'soft', 'emergency', 'budgetTokens', 'relayLineTokens']) {
    if (typeof event[field] === 'number' && Number.isFinite(event[field])) record[field] = event[field]
  }
  if (kind === 'failover' || kind === 'route_switch') {
    // A turned-down `route_switch` names the route asked for (`provider` /
    // `model`) and never a route switched to, whatever the writer put in.
    if (kind !== 'route_switch' || typeof event.meta?.refused !== 'string') {
      if (typeof event.from === 'string') record.from = event.from.slice(0, 80)
      if (event.to && typeof event.to === 'object') record.to = { provider: String(event.to.provider ?? '').slice(0, 80), model: String(event.to.model ?? '').slice(0, 80), priority: String(event.to.priority ?? '').slice(0, 8) }
    }
    if (typeof event.code === 'string') record.code = event.code.slice(0, 40)
  }
  if (kind === 'failover_scheduled' && typeof event.code === 'string') record.code = event.code.slice(0, 40)
  if (kind === 'bootstrap_grant' || kind === 'handoff_seen') {
    for (const field of ['handoff', 'sha256', 'reviewer', 'verdict', 'relayId']) {
      if (typeof event[field] === 'string' && event[field]) record[field] = event[field].slice(0, 512)
    }
  }
  if (kind === 'reviewer_pick' && typeof event.strategy === 'string') record.strategy = event.strategy.slice(0, 40)
  // `workspace_grant` has no field of its own: the rule the session was
  // lifted by travels in `meta.ruleId`, bounded and secret-filtered like any
  // meta value, and everything else about the event is dropped above.
  const meta = sanitizeMeta(event.meta)
  if (Object.keys(meta).length > 0) record.meta = meta
  return record
}

function newSession(id) {
  return {
    id,
    cwd: null,
    workspaceId: null,
    label: null,
    root: null,
    matched: false,
    firstSeen: undefined,
    lastSeen: undefined,
    lastAt: undefined,
    /** Active-time segments `[start, end]` (see `intervalsOf`); `activeMs` is their total length. */
    intervals: [],
    activeMs: 0,
    pressurePeak: 0,
    relayDue: 0,
    failovers: 0,
    routeSwitches: 0,
    /** Automatic compactions the no-compaction guard turned away for this session (one ledger row per trigger). */
    compactionBlocked: 0,
    compactionGuardFailed: 0,
    bootstrap: null,
    days: {},
  }
}

function bumpDay(session, at) {
  const key = dayKey(at)
  session.days[key] = (session.days[key] ?? 0) + 1
  const days = Object.keys(session.days)
  if (days.length > SESSION_DAY_LIMIT) {
    days.sort()
    for (const stale of days.slice(0, days.length - SESSION_DAY_LIMIT)) delete session.days[stale]
  }
}

function serializeSession(session) {
  const out = { id: session.id }
  for (const key of ['cwd', 'workspaceId', 'label', 'root', 'firstSeen', 'lastSeen', 'lastAt', 'bootstrap']) {
    if (session[key] !== undefined && session[key] !== null) out[key] = session[key]
  }
  out.matched = session.matched === true
  out.activeMs = session.activeMs
  out.intervals = (session.intervals ?? []).map(([start, end]) => [start, end])
  out.pressurePeak = session.pressurePeak
  out.relayDue = session.relayDue
  out.failovers = session.failovers
  out.routeSwitches = session.routeSwitches
  out.compactionBlocked = session.compactionBlocked
  out.compactionGuardFailed = session.compactionGuardFailed ?? 0
  out.days = { ...session.days }
  return out
}

export class StatsStore {
  constructor({ dataDir, retentionDays = 180, maxSessions = 2_000, now = Date.now } = {}) {
    this.dir = dataDir
    this.now = now
    this.eventsPath = join(dataDir, 'events.jsonl')
    this.sessionsPath = join(dataDir, 'sessions.json')
    this.retentionDays = retentionDays
    this.maxSessions = maxSessions
    this.events = []
    this.sessions = new Map()
    this.keys = new Set()
    this.cache = undefined
    this.flushTimer = undefined
    this.loaded = false
    this.lastLoad = { events: 0, pruned: 0, sessions: 0 }
  }

  configure({ retentionDays, maxSessions } = {}) {
    if (Number.isInteger(retentionDays) && retentionDays > 0) this.retentionDays = retentionDays
    if (Number.isInteger(maxSessions) && maxSessions > 0) this.maxSessions = maxSessions
    this.cache = undefined
  }

  rotatedPaths() {
    const paths = []
    for (let index = ROTATE_KEEP; index >= 1; index -= 1) {
      const path = join(this.dir, `events.${index}.jsonl`)
      if (existsSync(path)) paths.push(path)
    }
    return paths
  }

  /** Read the ledger and the session index; prune events past retention. */
  load() {
    const cutoff = this.now() - this.retentionDays * DAY_MS
    const sources = [...this.rotatedPaths(), this.eventsPath]
    const events = []
    let pruned = 0
    let damaged = 0
    for (const path of sources) {
      let text
      try {
        text = readFileSync(path, 'utf8')
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        throw error
      }
      for (const line of text.split('\n')) {
        if (line.trim() === '') continue
        let event
        try {
          event = JSON.parse(line)
        } catch {
          damaged += 1
          continue
        }
        if (!event || !isKnownKind(event.kind)) {
          damaged += 1
          continue
        }
        if (Number(event.at) < cutoff) {
          pruned += 1
          continue
        }
        events.push(event)
      }
    }
    events.sort((a, b) => Number(a.at) - Number(b.at))
    this.events = events
    for (const event of events) {
      if (event.key) this.remember(event.key)
    }
    if (pruned > 0 || damaged > 0) {
      // Compact once so pruned or damaged lines do not come back at the next start.
      try {
        ensureDataDir(this.dir)
        writeFileAtomic(this.eventsPath, events.map(event => `${JSON.stringify(event)}\n`).join(''))
        for (const path of this.rotatedPaths()) rmSync(path, { force: true })
      } catch {
        /* the in-memory ledger is still authoritative for this run */
      }
    }

    this.sessions = new Map()
    try {
      const parsed = JSON.parse(readFileSync(this.sessionsPath, 'utf8'))
      const list = Array.isArray(parsed?.sessions) ? parsed.sessions : []
      for (const row of list) {
        if (typeof row?.id !== 'string') continue
        const session = {
          ...newSession(row.id),
          ...row,
          days: row.days && typeof row.days === 'object' ? { ...row.days } : {},
          intervals: rowIntervals(row),
        }
        // The segments are the record; the stored total follows from them.
        session.activeMs = sumIntervals(session.intervals)
        this.sessions.set(session.id, session)
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // Keep an unreadable index aside; the ledger rebuilds what it can.
        try {
          renameSync(this.sessionsPath, `${this.sessionsPath}.broken-${this.now()}`)
        } catch { /* best effort */ }
      }
      // Events of this run rebuild their own session rows.
      for (const event of events) this.applyToSession(event, { quiet: true })
    }
    this.lastLoad = { events: events.length, pruned, sessions: this.sessions.size }
    this.loaded = true
    this.cache = undefined
    return this.lastLoad
  }

  ensureLoaded() {
    if (!this.loaded) this.load()
    return this
  }

  /** Register a dedupe key (bounded, oldest dropped first). */
  remember(key) {
    if (typeof key !== 'string' || key === '') return
    if (this.keys.has(key)) return
    this.keys.add(key)
    if (this.keys.size > KEY_LIMIT) {
      const oldest = this.keys.values().next().value
      if (oldest !== undefined) this.keys.delete(oldest)
    }
  }

  rememberKeys(keys) {
    for (const key of Array.isArray(keys) ? keys : []) this.remember(key)
  }

  has(key) {
    return typeof key === 'string' && key !== '' && this.keys.has(key)
  }

  /** Keys to persist alongside the backfill watermark (most recent first). */
  exportedKeys(limit = PERSIST_KEY_LIMIT) {
    const all = [...this.keys]
    return all.slice(Math.max(0, all.length - limit))
  }

  ensureDir() {
    if (!existsSync(this.dir)) ensureDataDir(this.dir)
    else {
      try {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      } catch {
        /* exists */
      }
    }
  }

  rotate() {
    for (let index = ROTATE_KEEP - 1; index >= 1; index -= 1) {
      const from = join(this.dir, `events.${index}.jsonl`)
      const to = join(this.dir, `events.${index + 1}.jsonl`)
      if (!existsSync(from)) continue
      rmSync(to, { force: true })
      renameSync(from, to)
    }
    renameSync(this.eventsPath, join(this.dir, 'events.1.jsonl'))
    const overflow = join(this.dir, `events.${ROTATE_KEEP + 1}.jsonl`)
    rmSync(overflow, { force: true })
  }

  /**
   * Append an event. When it carries a `key` that was recorded before — by the
   * live guard or by an earlier backfill — nothing is written.
   * @returns {boolean} true when the event was new.
   */
  append(event) {
    this.ensureLoaded()
    const now = this.now()
    const record = normalizeEvent(event, now)
    if (record.key) {
      if (this.keys.has(record.key)) return false
      this.remember(record.key)
    }
    this.events.push(record)
    this.applyToSession(record)
    this.cache = undefined
    try {
      this.ensureDir()
      let size = 0
      try {
        size = statSync(this.eventsPath).size
      } catch {
        size = 0
      }
      if (size >= ROTATE_BYTES) this.rotate()
      appendFileSync(this.eventsPath, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    } catch {
      /* the ledger stays correct in memory for this run */
    }
    return true
  }

  applyToSession(event, { quiet = false } = {}) {
    if (typeof event.sessionId !== 'string' || event.sessionId === '') return
    let session = this.sessions.get(event.sessionId)
    if (session === undefined) {
      session = newSession(event.sessionId)
      this.sessions.set(event.sessionId, session)
    }
    const matched = typeof event.workspaceId === 'string' && event.workspaceId !== ''
    if (matched) {
      session.matched = true
      session.workspaceId = event.workspaceId
      session.root = session.root ?? null
    }
    if (typeof event.cwd === 'string' && session.cwd === null) session.cwd = event.cwd
    if (typeof event.pressureTokens === 'number' && event.pressureTokens > session.pressurePeak) session.pressurePeak = event.pressureTokens
    const at = Number.isFinite(event.at) ? event.at : this.now()
    if (session.firstSeen === undefined || at < session.firstSeen) session.firstSeen = at
    if (session.lastSeen === undefined || at > session.lastSeen) session.lastSeen = at
    if (event.kind === 'relay_due') session.relayDue += 1
    else if (event.kind === 'failover') session.failovers += 1
    else if (event.kind === 'route_switch' && typeof event.meta?.refused !== 'string') session.routeSwitches += 1
    else if (event.kind === 'compaction_blocked') session.compactionBlocked = (session.compactionBlocked ?? 0) + 1
    else if (event.kind === 'compaction_guard' && event.meta?.state === 'failed') session.compactionGuardFailed = (session.compactionGuardFailed ?? 0) + 1
    else if (event.kind === 'bootstrap_grant') session.bootstrap = 'granted'
    else if (event.kind === 'bootstrap_seen' && session.bootstrap === null) session.bootstrap = 'seen'
    if (!quiet) this.scheduleFlush()
  }

  /**
   * Record one activity observation of a session — from the live guard or
   * from a backfill, in whatever order they arrive. The session keeps its
   * de-duplicated observation times as ordered segments (`intervalsOf`) and
   * `activeMs` is their total length: a new time extends the segment before
   * it, the one after it, both, or starts a new one. So a late backfill of
   * older history adds exactly what it saw (never less for arriving late),
   * and a repeated observation — the re-scan of the same log — changes
   * nothing: live and backfilled observations cannot double count.
   */
  noteActivity({ sessionId, at, cwd, workspaceId, label, root, pressure, firstSeen } = {}) {
    this.ensureLoaded()
    if (typeof sessionId !== 'string' || sessionId === '') return
    const now = this.now()
    let session = this.sessions.get(sessionId)
    if (session === undefined) {
      session = newSession(sessionId)
      this.sessions.set(sessionId, session)
    }
    if (typeof workspaceId === 'string' && workspaceId !== '') {
      session.matched = true
      session.workspaceId = workspaceId
      session.label = label ?? workspaceId
      session.root = root ?? null
    }
    if (typeof cwd === 'string' && cwd !== '') session.cwd = cwd
    const time = Number.isFinite(at) ? at : now
    const born = Number.isFinite(firstSeen) ? firstSeen : undefined
    if (born !== undefined && (session.firstSeen === undefined || born < session.firstSeen)) session.firstSeen = born
    if (session.firstSeen === undefined) session.firstSeen = time
    if (session.lastAt === undefined || time > session.lastAt) session.lastAt = time
    const intervals = session.intervals ?? (session.intervals = [])
    if (insertPoint(intervals, time)) {
      // A time the segments did not cover yet is new activity: it adds its
      // length and marks its day. A repeated time adds neither.
      session.activeMs = sumIntervals(intervals)
      bumpDay(session, time)
    }
    if (session.lastSeen === undefined || time > session.lastSeen) session.lastSeen = time
    if (typeof pressure === 'number' && Number.isFinite(pressure) && pressure > session.pressurePeak) session.pressurePeak = pressure
    this.cache = undefined
    this.scheduleFlush()
  }

  /**
   * Lightweight observation of a session the guard does not monitor (its cwd
   * matches no rule). It only feeds the "seen workspaces" dropdown; it adds
   * no active time and no statistics.
   */
  noteSeen({ sessionId, at, cwd } = {}) {
    this.ensureLoaded()
    if (typeof sessionId !== 'string' || sessionId === '') return
    let session = this.sessions.get(sessionId)
    if (session === undefined) {
      session = newSession(sessionId)
      this.sessions.set(sessionId, session)
    }
    if (typeof cwd === 'string' && cwd !== '') session.cwd = cwd
    const time = Number.isFinite(at) ? at : undefined
    if (time !== undefined) {
      if (session.firstSeen === undefined || time < session.firstSeen) session.firstSeen = time
      if (session.lastSeen === undefined || time > session.lastSeen) session.lastSeen = time
    }
    this.cache = undefined
    this.scheduleFlush()
  }

  scheduleFlush() {
    if (this.flushTimer !== undefined) return
    const timer = setTimeout(() => {
      this.flushTimer = undefined
      try {
        this.flush()
      } catch {
        /* retried on the next activity */
      }
    }, FLUSH_DELAY_MS)
    timer.unref?.()
    this.flushTimer = timer
  }

  evict() {
    if (this.sessions.size <= this.maxSessions) return 0
    const ordered = [...this.sessions.values()].sort((a, b) => (a.lastSeen ?? 0) - (b.lastSeen ?? 0))
    let evicted = 0
    for (const session of ordered) {
      if (this.sessions.size <= this.maxSessions) break
      this.sessions.delete(session.id)
      evicted += 1
    }
    return evicted
  }

  /** Write the session index now (atomic). */
  flush() {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    this.evict()
    this.ensureDir()
    const sessions = [...this.sessions.values()]
      .sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0))
      .map(serializeSession)
    writeFileAtomic(this.sessionsPath, `${JSON.stringify({ v: LEDGER_VERSION, updatedAt: new Date(this.now()).toISOString(), sessions }, null, 1)}\n`)
    this.cache = undefined
    return sessions.length
  }

  /** Clear events and sessions; the configuration is not touched. */
  reset() {
    this.ensureDir()
    rmSync(this.eventsPath, { force: true })
    for (let index = 1; index <= ROTATE_KEEP + 1; index += 1) rmSync(join(this.dir, `events.${index}.jsonl`), { force: true })
    rmSync(this.sessionsPath, { force: true })
    this.events = []
    this.sessions.clear()
    this.keys.clear()
    this.cache = undefined
    this.loaded = true
  }

  session(id) {
    this.ensureLoaded()
    const session = this.sessions.get(id)
    return session === undefined ? undefined : copySession(session)
  }

  allSessions() {
    this.ensureLoaded()
    return [...this.sessions.values()].map(copySession)
  }

  /** Newest first, optional kind (comma-separated) and session filters, ≤ `limit`. */
  recent({ limit = 30, kind, sessionId } = {}) {
    this.ensureLoaded()
    const kinds = typeof kind === 'string' && kind !== '' ? new Set(kind.split(',').map(item => item.trim()).filter(isKnownKind)) : undefined
    const cap = Math.max(0, Math.min(Number(limit) || 0, 500))
    const out = []
    for (let index = this.events.length - 1; index >= 0 && out.length < cap; index -= 1) {
      const event = this.events[index]
      if (kinds !== undefined && !kinds.has(event.kind)) continue
      if (typeof sessionId === 'string' && sessionId !== '' && event.sessionId !== sessionId) continue
      out.push(event)
    }
    return out
  }

  /**
   * Distinct cwds of the session index, most recently seen first — the
   * suggestions of the workspace dropdown.
   */
  seenCwds(limit = 30) {
    this.ensureLoaded()
    const map = new Map()
    for (const session of this.sessions.values()) {
      if (typeof session.cwd !== 'string' || session.cwd === '') continue
      const row = map.get(session.cwd) ?? { cwd: session.cwd, workspaceId: null, label: null, matched: false, lastSeen: 0, sessions: 0 }
      row.sessions += 1
      row.lastSeen = Math.max(row.lastSeen, session.lastSeen ?? 0)
      if (session.matched && row.workspaceId === null) {
        row.matched = true
        row.workspaceId = session.workspaceId
        row.label = session.label
      }
      map.set(session.cwd, row)
    }
    return [...map.values()].sort((a, b) => b.lastSeen - a.lastSeen).slice(0, Math.max(0, limit))
  }

  aggregate(options = {}) {
    this.ensureLoaded()
    const range = RANGES.includes(options.range) ? options.range : '7d'
    const limitSessions = Math.max(1, Math.min(Number(options.limitSessions) || SESSIONS_LIMIT, SESSIONS_LIMIT))
    const handoffs = Array.isArray(options.handoffs) ? options.handoffs : []
    const rules = Array.isArray(options.rules) ? options.rules : []
    const candidates = Array.isArray(options.reviewerCandidates) ? options.reviewerCandidates : []
    const revision = `${handoffs.length}:${handoffs.reduce((sum, row) => sum + (row.at ?? 0) + (row.sha256 ?? '').length, 0)}`
    const now = this.now()
    const cacheKey = `${range}|${limitSessions}|${revision}|${rules.length}|${candidates.length}`
    if (this.cache !== undefined && this.cache.key === cacheKey && now - this.cache.at <= CACHE_MS) return this.cache.value

    const since = rangeStart(range, now)
    const events = since > 0 ? this.events.filter(event => Number(event.at) >= since) : this.events
    const handoffRows = handoffs.filter(row => Number(row.at ?? 0) >= since)
    const sessions = [...this.sessions.values()].filter(session => session.matched && Number(session.lastSeen ?? 0) >= since)
    const sessionById = new Map(sessions.map(session => [session.id, session]))

    // Day buckets: continuous local days from the range start (never more
    // than the last 90 days) through today, zero-filled.
    const firstDay = dayKey(Math.max(since > 0 ? since : minFirstSeen(sessions, now), now - (BY_DAY_LIMIT - 1) * DAY_MS))
    const dayList = dayKeysFrom(firstDay, dayKey(now), BY_DAY_LIMIT)
    const byDayMap = new Map()
    for (const key of dayList) byDayMap.set(key, { date: key, relayDue: 0, handoffs: 0, failovers: 0, activeSessions: 0 })

    for (const event of events) {
      const row = byDayMap.get(dayKey(event.at))
      if (row === undefined) continue
      if (event.kind === 'relay_due') row.relayDue += 1
      else if (event.kind === 'failover') row.failovers += 1
    }
    for (const row of handoffRows) {
      const day = byDayMap.get(dayKey(row.at ?? 0))
      if (day !== undefined) day.handoffs += 1
    }
    for (const session of sessions) {
      for (const key of Object.keys(session.days ?? {})) {
        const day = byDayMap.get(key)
        if (day !== undefined) day.activeSessions += 1
      }
    }

    const workspaceMap = new Map()
    const workspaceOf = id => {
      let row = workspaceMap.get(id)
      if (row === undefined) {
        const rule = rules.find(item => item.id === id)
        row = { workspaceId: id, label: rule?.label ?? sessions.find(session => session.workspaceId === id)?.label ?? id, sessions: 0, relayDue: 0, handoffs: 0 }
        workspaceMap.set(id, row)
      }
      return row
    }
    for (const rule of rules.slice(0, BY_WORKSPACE_LIMIT)) workspaceOf(rule.id)
    for (const session of sessions) workspaceOf(session.workspaceId).sessions += 1
    for (const event of events) {
      if (event.kind === 'relay_due' && typeof event.workspaceId === 'string') workspaceOf(event.workspaceId).relayDue += 1
    }
    for (const row of handoffRows) {
      if (typeof row.workspaceId === 'string') workspaceOf(row.workspaceId).handoffs += 1
    }

    const reviewerMap = new Map()
    const reviewerOf = key => {
      let row = reviewerMap.get(key)
      if (row === undefined) {
        row = { provider: null, model: key, picks: 0, handoffs: 0 }
        reviewerMap.set(key, row)
      }
      return row
    }
    for (const event of events) {
      if (event.kind !== 'reviewer_pick' || typeof event.model !== 'string') continue
      const key = `${event.provider ?? ''}/${event.model}`
      const row = reviewerOf(key)
      row.provider = event.provider ?? null
      row.model = event.model
      row.picks += 1
    }
    for (const row of handoffRows) {
      const resolved = resolveReviewer(row.approval?.reviewer, candidates)
      if (resolved === null) continue
      const key = `${resolved.provider ?? ''}/${resolved.model}`
      const target = reviewerOf(key)
      target.provider = resolved.provider
      target.model = resolved.model
      target.handoffs += 1
    }

    const monitored = sessions.length
    // The active time of a range is the part of the segments inside its
    // window `[since, now]`; the "all" range has no window and shows the
    // lifetime total. A session row carries both: `activeMs` is its lifetime
    // total, `activeMsInRange` what the current range holds of it.
    const activeInRange = session => (range === 'all' ? session.activeMs ?? 0 : activeMsInWindow(session.intervals, since, now))
    const totalActiveMs = sessions.reduce((sum, session) => sum + activeInRange(session), 0)
    const totals = {
      monitoredSessions: monitored,
      activeSessions: [...this.sessions.values()].filter(session => session.matched && Number(session.lastSeen ?? 0) >= now - DAY_MS).length,
      relayDue: events.filter(event => event.kind === 'relay_due').length,
      handoffs: handoffRows.length,
      failovers: events.filter(event => event.kind === 'failover').length,
      routeSwitches: events.filter(event => event.kind === 'route_switch' && typeof event.meta?.refused !== 'string').length,
      compactionBlocked: events.filter(event => event.kind === 'compaction_blocked').length,
      compactionGuardLost: events.filter(event => event.kind === 'compaction_guard' && event.meta?.state === 'lost').length,
      compactionGuardFailed: events.filter(event => event.kind === 'compaction_guard' && event.meta?.state === 'failed').length,
      reviewerPicks: events.filter(event => event.kind === 'reviewer_pick').length,
      avgActiveMs: monitored > 0 ? Math.round(totalActiveMs / monitored) : 0,
      totalActiveMs,
      peakPressure: sessions.reduce((peak, session) => Math.max(peak, session.pressurePeak ?? 0), 0),
    }

    const sessionRows = sessions
      .sort((a, b) => Number(b.lastSeen ?? 0) - Number(a.lastSeen ?? 0))
      .slice(0, limitSessions)
      .map(session => ({
        id: session.id,
        cwd: session.cwd,
        workspaceId: session.workspaceId,
        firstSeen: session.firstSeen ?? null,
        lastSeen: session.lastSeen ?? null,
        activeMs: session.activeMs,
        activeMsInRange: activeInRange(session),
        wallMs: Math.max(0, (session.lastSeen ?? 0) - (session.firstSeen ?? 0)),
        pressurePeak: session.pressurePeak,
        relayDue: session.relayDue,
        failovers: session.failovers,
        routeSwitches: session.routeSwitches,
        compactionBlocked: session.compactionBlocked ?? 0,
        compactionGuardFailed: session.compactionGuardFailed ?? 0,
        bootstrap: session.bootstrap !== null,
        bootstrapKind: session.bootstrap,
      }))

    const value = {
      range,
      generatedAt: now,
      totals,
      byDay: dayList.map(key => byDayMap.get(key)),
      byWorkspace: [...workspaceMap.values()]
        .sort((a, b) => (b.sessions - a.sessions) || (b.relayDue - a.relayDue) || (b.handoffs - a.handoffs))
        .slice(0, BY_WORKSPACE_LIMIT),
      byReviewer: [...reviewerMap.values()]
        .sort((a, b) => (b.handoffs - a.handoffs) || (b.picks - a.picks))
        .slice(0, BY_REVIEWER_LIMIT),
      sessions: sessionRows,
    }
    this.cache = { key: cacheKey, at: now, value }
    return value
  }
}

/** Calendar day keys from `firstKey` through `today` (local dates, DST-safe). */
function dayKeysFrom(firstKey, today, limit) {
  const [year, month, day] = firstKey.split('-').map(Number)
  const out = []
  for (let offset = 0; out.length < limit; offset += 1) {
    const date = new Date(Date.UTC(year, month - 1, day + offset))
    const key = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`
    if (key > today) break
    out.push(key)
  }
  return out
}

/** A session as callers get it: a copy, the segments and the day counts included. */
function copySession(session) {
  return { ...session, days: { ...session.days }, intervals: (session.intervals ?? []).map(([start, end]) => [start, end]) }
}

function minFirstSeen(sessions, fallback) {
  let min = fallback
  for (const session of sessions) {
    if (session.firstSeen !== undefined && session.firstSeen < min) min = session.firstSeen
  }
  return min
}

export default StatsStore
