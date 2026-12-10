/**
 * Handoff ledger: the on-disk handoff documents of every effective workspace.
 *
 * This scan is the only source of the "handoffs" statistic. Bootstrap events
 * are never counted as handoffs — a granted bootstrap only proves a session
 * started from an approved handoff, and counting both would double count.
 *
 * Scan roots are the `path` workspaces plus the project roots recently hit by
 * `project-id` rules. Under `<root>/docs` the walk is bounded (depth ≤ 4,
 * directories ≤ 500, entries ≤ 20000, rows ≤ 500) and never follows symbolic
 * links, so a link cannot lead the scan out of the workspace.
 *
 * Everything is read-only. Only the first 64 KB of a handoff are parsed for
 * `relay_status` / the old session; the content hash covers at most 512 KB.
 */

import { createHash } from 'node:crypto'
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

export const HANDOFF_NAME = /HANDOFF_[^/\\]*\.md$/i
export const MAX_DEPTH = 4
export const MAX_DIRS = 500
export const MAX_ENTRIES = 20_000
export const MAX_ROWS = 500
export const HEAD_BYTES = 64 * 1024
export const SHA_BYTES = 512 * 1024
export const APPROVAL_BYTES = 256 * 1024
export const ROW_LIMIT = 200
export const SCAN_CACHE_MS = 60_000
export const PROJECT_ROOTS_LIMIT = 5
export const RELAY_STATUSES = Object.freeze(['CONTINUE', 'WAIT_USER', 'COMPLETE', 'BLOCKED'])

/** The last `relay_status:` value of a handoff (section 11 wins over earlier mentions). */
export function parseRelayStatus(text) {
  const matches = typeof text === 'string' ? [...text.matchAll(/relay_status:\s*([A-Za-z_]+)/g)] : []
  if (matches.length === 0) return null
  return matches[matches.length - 1][1].toUpperCase()
}

/** The old (read-only) session a handoff hands over from, when it names one. */
export function parseOldSession(text) {
  if (typeof text !== 'string') return null
  const match = /旧会话(?:\s*id)?\*{0,2}\s*[：:]\s*`?([A-Za-z0-9._-]{4,128})/.exec(text)
  return match === null ? null : match[1]
}

/**
 * `approved_at` of an approval record as epoch milliseconds. The project tool
 * writes local time without a zone (`2026-12-10 08:10:03`); values with a
 * zone designator are honoured as written.
 */
export function parseApprovedAt(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value !== 'string' || value.trim() === '') return null
  const normalized = value.trim().replace(' ', 'T')
  const time = Date.parse(normalized)
  return Number.isFinite(time) ? time : null
}

function readHead(path, limit) {
  let fd
  try {
    fd = openSync(path, 'r')
    const buffer = Buffer.alloc(limit)
    // readSync returns the byte count itself when given a buffer.
    const bytesRead = readSync(fd, buffer, 0, limit, 0)
    return { head: buffer.subarray(0, bytesRead).toString('utf8'), size: statSync(path).size }
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function shaOf(path, size) {
  const limit = Math.min(size, SHA_BYTES)
  let fd
  try {
    fd = openSync(path, 'r')
    const buffer = Buffer.alloc(limit)
    const bytesRead = readSync(fd, buffer, 0, limit, 0)
    return { sha256: createHash('sha256').update(buffer.subarray(0, bytesRead)).digest('hex'), partial: size > SHA_BYTES }
  } catch {
    return { sha256: null, partial: false }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Bounded JSON read of `<handoff><approvalSuffix>`; null when absent or unreadable. */
export function readApproval(approvalPath) {
  let stat
  try {
    stat = statSync(approvalPath)
  } catch {
    return null
  }
  if (!stat.isFile() || stat.size > APPROVAL_BYTES) return null
  try {
    const parsed = JSON.parse(readFileSyncText(approvalPath))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function readFileSyncText(path) {
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(APPROVAL_BYTES)
    const bytesRead = readSync(fd, buffer, 0, APPROVAL_BYTES, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

function approvalOf(approvalPath, sha256) {
  const record = readApproval(approvalPath)
  if (record === null) return null
  const reviewer = typeof record.reviewer === 'string' && record.reviewer.trim() !== '' ? record.reviewer.trim().slice(0, 120) : null
  const verdict = typeof record.verdict === 'string' && record.verdict.trim() !== '' ? record.verdict.trim().slice(0, 40) : null
  const handoffSha256 = typeof record.handoff_sha256 === 'string' ? record.handoff_sha256.toLowerCase().slice(0, 64) : null
  const approvedAt = parseApprovedAt(record.approved_at)
  return {
    reviewer,
    verdict,
    handoffSha256,
    relayId: typeof record.relay_id === 'string' ? record.relay_id.slice(0, 120) : null,
    relayStatus: typeof record.relay_status === 'string' ? record.relay_status.slice(0, 40) : null,
    approvedAt,
    matchesFile: sha256 === null || handoffSha256 === null ? null : handoffSha256 === sha256,
  }
}

/** Read one handoff document into a ledger row. */
export function readHandoff(path, { workspaceId, root, approvalSuffix = '.approval.json', now = Date.now() } = {}) {
  let stat
  try {
    stat = statSync(path)
  } catch {
    return null
  }
  const source = readHead(path, HEAD_BYTES)
  if (source === null) return null
  const { sha256, partial } = shaOf(path, source.size)
  const approval = approvalOf(`${path}${approvalSuffix}`, sha256)
  const mtimeMs = Math.floor(stat.mtimeMs)
  const approvedAt = approval?.approvedAt ?? null
  return {
    id: createHash('sha256').update(relative(root, path)).digest('hex').slice(0, 16),
    workspaceId,
    root,
    file: relative(root, path).split(sep).join('/'),
    name: path.split(/[\\/]/).pop(),
    relayStatus: parseRelayStatus(source.head),
    oldSession: parseOldSession(source.head),
    sha256,
    shaPartial: partial,
    size: source.size,
    mtimeMs,
    at: approvedAt ?? mtimeMs,
    approvedAt,
    approval,
  }
}

/**
 * Every distinct handoff of `rows`, newest first: identical documents are
 * one handoff (the approved copy, else the newest one); rows without a hash
 * stay apart.
 */
function mergeHandoffs(rows) {
  const bySha = new Map()
  const rest = []
  for (const row of rows) {
    if (row === null) continue
    if (row.sha256 === null) {
      rest.push(row)
      continue
    }
    const existing = bySha.get(row.sha256)
    // Keep the approved copy, else the newest one.
    if (existing === undefined || (existing.approval === null && row.approval !== null)
      || (existing.approval === null) === (row.approval === null) && row.at > existing.at) {
      bySha.set(row.sha256, row)
    }
  }
  return [...bySha.values(), ...rest].sort((a, b) => (b.at - a.at) || a.file.localeCompare(b.file))
}

/** De-duplicate identical documents and order newest first (≤ `limit`). */
export function finalizeHandoffs(rows, limit = ROW_LIMIT) {
  return mergeHandoffs(rows).slice(0, limit)
}

function priority(entry) {
  if (HANDOFF_NAME.test(entry.name)) return 0
  if (entry.isDirectory() && /^(relay|evidence)$/i.test(entry.name)) return 1
  if (entry.isDirectory()) return 2
  return 3
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Scan every root for handoff documents.
 *
 * @param {{ roots: Array<{workspaceId: string, root: string}>, now?: () => number, approvalSuffix?: string }} options
 * @returns {{ rows: object[], dirs: number, entries: number, truncated: boolean, warnings: string[] }}
 */
export function scanHandoffs({ roots = [], now = Date.now, approvalSuffix = '.approval.json' } = {}) {
  const rows = []
  const warnings = []
  const seen = new Set()
  let dirs = 0
  let entries = 0
  let truncated = false
  for (const item of roots) {
    const root = typeof item?.root === 'string' ? item.root : ''
    if (root === '' || seen.has(root)) continue
    seen.add(root)
    const docs = join(root, 'docs')
    if (!isDirectory(docs)) continue
    const queue = [{ dir: docs, depth: 1 }]
    for (let index = 0; index < queue.length; index += 1) {
      const { dir, depth } = queue[index]
      dirs += 1
      if (dirs > MAX_DIRS) {
        truncated = true
        break
      }
      let list
      try {
        list = readdirSync(dir, { withFileTypes: true })
      } catch {
        warnings.push(`unreadable-dir:${dirs}`)
        continue
      }
      list.sort((a, b) => priority(a) - priority(b) || a.name.localeCompare(b.name))
      for (const entry of list) {
        entries += 1
        if (entries > MAX_ENTRIES) {
          truncated = true
          break
        }
        // A symbolic link may point outside the workspace: never follow it.
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          if (depth < MAX_DEPTH) queue.push({ dir: join(dir, entry.name), depth: depth + 1 })
          else truncated = true
          continue
        }
        if (!entry.isFile() || !HANDOFF_NAME.test(entry.name)) continue
        if (rows.length >= MAX_ROWS) {
          truncated = true
          break
        }
        const row = readHandoff(join(dir, entry.name), { workspaceId: item.workspaceId, root, approvalSuffix, now })
        if (row !== null) rows.push(row)
      }
    }
  }
  const merged = mergeHandoffs(rows)
  // Truncated means a handoff may be missing: a bound cut the walk short, or
  // the row limit cut the ledger. Identical copies collapsing into one row
  // lose nothing and are not truncation.
  return { rows: merged.slice(0, ROW_LIMIT), dirs, entries, truncated: truncated || merged.length > ROW_LIMIT, warnings }
}

/**
 * Roots to scan: every `path` rule plus the project roots recently matched by
 * `project-id` rules (at most five per rule, most recent first).
 *
 * @param {Array<{id?: string, match?: string, path?: string}>} rules
 * @param {Array<{workspaceId?: string, root?: string, lastSeen?: number}>} sessions
 */
export function handoffRoots(rules, sessions) {
  const roots = []
  const seen = new Set()
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (!rule || typeof rule.id !== 'string') continue
    if (rule.match === 'path' && typeof rule.path === 'string') {
      if (!seen.has(rule.path)) {
        seen.add(rule.path)
        roots.push({ workspaceId: rule.id, root: rule.path })
      }
      continue
    }
    const hits = new Map()
    for (const session of Array.isArray(sessions) ? sessions : []) {
      if (session?.workspaceId !== rule.id || typeof session.root !== 'string' || session.root === '') continue
      hits.set(session.root, Math.max(hits.get(session.root) ?? 0, session.lastSeen ?? 0))
    }
    for (const [root] of [...hits.entries()].sort((a, b) => b[1] - a[1]).slice(0, PROJECT_ROOTS_LIMIT)) {
      if (seen.has(root)) continue
      seen.add(root)
      roots.push({ workspaceId: rule.id, root })
    }
  }
  return roots
}

export default scanHandoffs
