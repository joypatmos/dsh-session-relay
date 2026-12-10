/**
 * Workspace matching.
 *
 * A session belongs to a workspace when one of the configured rules matches
 * its cwd:
 *
 * - `path` — the cwd lies under an absolute path prefix. The test is
 *   `path.relative(rule, cwd)`, which neither shares a string prefix with a
 *   sibling (`/a/foo` vs `/a/foobar`) nor crosses volume boundaries.
 * - `project-id` — some ancestor directory of the cwd, up to the filesystem
 *   root, holds a `project.yaml` whose `project.id` equals the rule. This is
 *   what keeps the default rule free of absolute paths: the project can be
 *   cloned anywhere.
 *
 * Results are cached per cwd (bounded, cleared when the rules change) because
 * project-id matching reads the filesystem on every level.
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path'

export const PROJECT_MANIFEST = 'project.yaml'
export const MANIFEST_MAX_BYTES = 256 * 1024
export const CACHE_LIMIT = 256
/** Negative results expire: a `project.yaml` may appear after the first miss. */
export const NEGATIVE_TTL_MS = 30_000

const NO_CWD = Object.freeze({ matched: false, reason: 'no-cwd' })
const NO_RULES = Object.freeze({ matched: false, reason: 'no-rules' })
const NO_MATCH = Object.freeze({ matched: false, reason: 'no-workspace-rule' })

export function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** `^\s*id:\s*<projectId>\s*$` over the whole manifest (multi-line). */
export function projectIdPattern(projectId) {
  return new RegExp(`^\\s*id:\\s*${escapeRegExp(projectId)}\\s*$`, 'm')
}

/** Epoch milliseconds of a session header `createdAt` (number or ISO string). */
export function createdAtOf(header) {
  const value = header?.createdAt
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value === 'string' && value !== '') {
    const time = Date.parse(value)
    if (Number.isFinite(time)) return time
  }
  return undefined
}

/** Relay is a root/lead concern: subagent children must finish inside their parent turn. */
export function isSubagentHeader(header) {
  return Boolean(header?.parentSession) || header?.origin === 'subagent'
}

/** True when `cwd` is `root` itself or lies below it. */
export function pathWithin(root, cwd) {
  const rel = relative(root, cwd)
  // Exact `..` segment test: a sibling literally named `..foo` is not a parent.
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

export function isAbsolutePath(value) {
  return typeof value === 'string' && value.length > 0 && (isAbsolute(value) || win32.isAbsolute(value))
}

/** Read a manifest if it exists and is small enough; null otherwise. */
export function readManifest(dir) {
  const manifest = join(dir, PROJECT_MANIFEST)
  let text
  try {
    if (!existsSync(manifest)) return null
    text = readFileSync(manifest, 'utf8')
  } catch {
    return null
  }
  if (text.length > MANIFEST_MAX_BYTES) text = text.slice(0, MANIFEST_MAX_BYTES)
  return text
}

/** Normalize and sort the rules of a configuration into a matching table. */
export function normalizeRules(rules) {
  const table = []
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (!rule || typeof rule !== 'object') continue
    const match = rule.match === 'project-id' ? 'project-id' : 'path'
    const entry = match === 'path'
      ? (isAbsolutePath(rule.path)
        ? { root: resolve(rule.path), path: resolve(rule.path) }
        : null)
      : (typeof rule.projectId === 'string' && rule.projectId.length > 0
        ? { projectId: rule.projectId, pattern: projectIdPattern(rule.projectId) }
        : null)
    if (entry === null) continue
    table.push(Object.freeze({
      workspaceId: rule.id || (match === 'path' ? rule.path : rule.projectId),
      label: rule.label || rule.path || rule.projectId,
      match,
      ...entry,
    }))
  }
  return table
}

/**
 * Walk from `cwd` to the filesystem root looking for a `project.yaml` that
 * satisfies one of the project-id rules. The nearest ancestor wins; among the
 * rules tested at one directory, rule order wins.
 */
export function findProjectRoot(cwd, rules) {
  const projectRules = rules.filter(rule => rule.match === 'project-id')
  if (projectRules.length === 0 || typeof cwd !== 'string' || cwd.length === 0) return null
  let dir = resolve(cwd)
  for (let guard = 0; guard < 128; guard += 1) {
    const text = readManifest(dir)
    if (text !== null) {
      for (const rule of projectRules) {
        if (rule.pattern.test(text)) return { root: dir, rule }
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

export class WorkspaceMatcher {
  constructor(options = {}) {
    this.now = options.now ?? Date.now
    this.cache = new Map()
    this.table = []
    this.configure([])
  }

  /** Install a new rule set; every cached answer is dropped. */
  configure(rules) {
    this.table = normalizeRules(rules)
    this.cache.clear()
    return this.table.length
  }

  get rules() {
    return this.table
  }

  /** Invalidate cached answers without changing the rules. */
  clear() {
    this.cache.clear()
  }

  _compute(cwd) {
    if (typeof cwd !== 'string' || cwd.length === 0) return NO_CWD
    if (this.table.length === 0) return NO_RULES
    const target = resolve(cwd)
    for (const rule of this.table) {
      if (rule.match === 'path') {
        if (pathWithin(rule.path, target)) {
          return { matched: true, workspaceId: rule.workspaceId, label: rule.label, root: rule.path, match: rule.match }
        }
      }
    }
    const project = findProjectRoot(target, this.table)
    if (project !== null) {
      const { rule, root } = project
      return { matched: true, workspaceId: rule.workspaceId, label: rule.label, root, match: rule.match, projectId: rule.projectId }
    }
    return NO_MATCH
  }

  /**
   * @param {string} cwd
   * @returns {{ matched: false, reason: string }|{ matched: true, workspaceId: string, label: string, root: string, match: string }}
   */
  match(cwd) {
    const key = typeof cwd === 'string' && cwd.length > 0 ? resolve(cwd) : ''
    const cached = key === '' ? undefined : this.cache.get(key)
    const now = this.now()
    if (cached !== undefined) {
      if (cached.value.matched || now - cached.at <= NEGATIVE_TTL_MS) return cached.value
      this.cache.delete(key)
    }
    const value = this._compute(key === '' ? cwd : key)
    if (key !== '') {
      while (this.cache.size >= CACHE_LIMIT) {
        const oldest = this.cache.keys().next().value
        if (oldest === undefined) break
        this.cache.delete(oldest)
      }
      this.cache.set(key, { value, at: now })
    }
    return value
  }
}

export default WorkspaceMatcher
