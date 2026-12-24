/**
 * Configuration model of dsh-session-relay.
 *
 * Three layers live here:
 *
 * 1. `defaultConfig()` / `validateConfig()` — the single semantic source of
 *    truth. The HTTP API validates every write with it before anything reaches
 *    disk or the config editor, and the native schema (when schemastery is
 *    available) mirrors the same per-field bounds so hand-written patch values
 *    are rejected by Loader as well.
 * 2. `buildConfigSchema(Schema)` — the schemastery schema exported as `Config`
 *    by index.js. Every GUI-editable field is `.volatile()`, so the Loader
 *    commits changed values into the running plugin without a remount.
 * 3. `FileConfigStore` — the documented fallback that persists to
 *    `$DSH_HOME/session-relay/config.json` (0600, atomic replace) when the
 *    native path is unavailable. `/state` reports which mode is active.
 *
 * Only Node built-ins are imported.
 */

import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve, win32 } from 'node:path'

export const CONFIG_VERSION = 1
export const DATA_DIR_NAME = 'session-relay'
export const CONFIG_FILE = 'config.json'

/** Reasoning-effort vocabulary used in the injected relay text. */
export const EFFORTS = Object.freeze(['off', 'low', 'medium', 'high', 'max'])
/** Reviewer selection strategies. (`round-robin` is listed in the Backlog.) */
export const STRATEGIES = Object.freeze(['first-available', 'priority'])
/**
 * Lead route strategies:
 * - `inherit`: never select; the session keeps whatever model it started with.
 * - `lock`: pin every matched session to the first enabled candidate.
 * - `availability`: walk the candidates in order and take the first one whose
 *   provider catalog lists the model.
 * - `round-robin`: rotate the candidates across sessions (in-process cursor).
 */
export const LEAD_STRATEGIES = Object.freeze(['inherit', 'lock', 'availability', 'round-robin'])
/** Workspace rule kinds. */
export const MATCH_KINDS = Object.freeze(['path', 'project-id'])

export const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/
export const PROJECT_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/
/**
 * A provider or model id: printable identifiers including the CJK provider
 * ids some installed routes use (`智谱-glm-a`), plus the separators provider
 * registries allow. No whitespace, no markup.
 */
export const PROVIDER_MODEL_PATTERN = /^[\p{L}\p{N}._:/@+-]{1,80}$/u
export const DEFAULT_POLICY_PATH = 'docs/SESSION_RELAY_POLICY_2b9998bd.md'
export const DEFAULT_BOOTSTRAP_MARKER = '[DSH-RELAY-BOOTSTRAP]'
export const DEFAULT_APPROVAL_SUFFIX = '.approval.json'

export const LIMITS = Object.freeze({
  minTokens: 10_000,
  maxTokens: 1_000_000,
  maxEmergencyTokens: 1_048_576,
  stepTokens: 1_000,
  maxWorkspaces: 20,
  maxCandidates: 8,
  maxLabel: 80,
  maxFailovers: 5,
  minRetentionDays: 7,
  maxRetentionDays: 3_650,
  maxRescanMinutes: 1_440,
  minMaxSessions: 100,
  maxMaxSessions: 10_000,
  minRefreshMs: 5_000,
  maxRefreshMs: 300_000,
})

const BOOLEAN_KEYS = Object.freeze([
  'enabled', 'injectOnThreshold', 'autoFullAccess', 'autoFailover', 'excludeSubagents',
])
const THRESHOLD_KEYS = Object.freeze(['softThresholdTokens', 'thresholdTokens', 'emergencyThresholdTokens'])

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

/** Fresh default configuration (a new object on every call). */
export function defaultConfig() {
  return {
    enabled: true,
    workspaces: [],
    thresholdTokens: 450_000,
    softThresholdTokens: 430_000,
    emergencyThresholdTokens: 480_000,
    injectOnThreshold: true,
    autoFullAccess: true,
    autoFailover: true,
    maxFailovers: 2,
    excludeSubagents: true,
    reviewers: {
      strategy: 'first-available',
      effort: 'high',
      enforce: true,
      candidates: [
        { id: 'kimi-a/k3.1-pro', provider: 'kimi-a', model: 'k3.1-pro', label: 'Kimi A · K3.1 Pro', enabled: true },
        { id: 'kimi-b/k3.1-pro', provider: 'kimi-b', model: 'k3.1-pro', label: 'Kimi B · K3.1 Pro', enabled: true },
        { id: 'kimi-c/k3.1-pro', provider: 'kimi-c', model: 'k3.1-pro', label: 'Kimi C · K3.1 Pro', enabled: true },
      ],
    },
    lead: {
      strategy: 'inherit',
      candidates: [
        { id: 'ollama/deepseek-v4.1-flash:1017', provider: 'ollama', model: 'deepseek-v4.1-flash:1017', label: 'A · Ollama · DeepSeek V4.1 Flash', effort: 'high', enabled: true },
        { id: 'ollama-b/deepseek-v4.1-flash:1017', provider: 'ollama-b', model: 'deepseek-v4.1-flash:1017', label: 'B · Ollama B · DeepSeek V4.1 Flash', effort: 'high', enabled: true },
        { id: 'deepseek-account/deepseek-flash', provider: 'deepseek-account', model: 'deepseek-flash', label: 'C · DeepSeek Account · Flash', effort: 'max', enabled: true },
      ],
    },
    worker: {
      enabled: true,
      effort: 'high',
      candidates: [
        { id: '智谱-glm-a/glm-5.4', provider: '智谱-glm-a', model: 'glm-5.4', label: '智谱 GLM A · GLM-5.4', enabled: true },
        { id: '智谱-glm-b/glm-5.4', provider: '智谱-glm-b', model: 'glm-5.4', label: '智谱 GLM B · GLM-5.4', enabled: true },
      ],
    },
    policy: {
      policyPath: DEFAULT_POLICY_PATH,
      bootstrapMarker: DEFAULT_BOOTSTRAP_MARKER,
      approvalSuffix: DEFAULT_APPROVAL_SUFFIX,
    },
    decision: { enabled: true, enforce: true },
    compaction: { block: true },
    stats: { retentionDays: 180, maxSessions: 2_000, rescanMinutes: 5, autoBackfill: true },
    ui: { refreshMs: 15_000 },
  }
}

/**
 * Overlay `patch` onto `base`, one level deep: nested config objects merge key
 * by key, arrays replace wholesale, and absent keys keep the base value. Keys
 * that the model does not declare are dropped and reported through `warn`.
 */
export function mergeConfig(base, patch, options = {}) {
  const warn = typeof options.warn === 'function' ? options.warn : () => {}
  const out = {}
  if (!isPlainObject(patch)) {
    for (const key of Object.keys(base)) out[key] = clone(base[key])
    return out
  }
  for (const key of Object.keys(base)) {
    const current = base[key]
    const next = patch[key]
    if (next === undefined) {
      out[key] = clone(current)
      continue
    }
    if (isPlainObject(current)) {
      if (!isPlainObject(next)) {
        // Keep the offending value so the validator reports it by field.
        out[key] = clone(next)
        continue
      }
      const merged = { ...current }
      for (const inner of Object.keys(next)) {
        if (inner in current) merged[inner] = clone(next[inner])
        else warn(`${key}.${inner}`, 'unknown_field', `unknown field "${key}.${inner}" is ignored`)
      }
      out[key] = merged
      continue
    }
    out[key] = clone(next)
  }
  for (const key of Object.keys(patch)) {
    if (!(key in base)) warn(key, 'unknown_field', `unknown field "${key}" is ignored`)
  }
  return out
}

function normalizeEffort(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : value
}

function isAbsoluteOnAnyPlatform(value) {
  return isAbsolute(value) || win32.isAbsolute(value)
}

function normalizeAbsolutePath(value) {
  // `resolve` on the host platform: collapses `..`, removes trailing separators.
  return resolve(value)
}

function stringField(value, field, { min = 0, max = Infinity, pattern = null } = {}, error) {
  if (typeof value !== 'string') {
    error(field, 'not_string', `${field} must be a string`)
    return undefined
  }
  const text = value.trim()
  if (text.length < min) {
    error(field, 'too_short', `${field} must not be empty`)
    return undefined
  }
  if (text.length > max) {
    error(field, 'too_long', `${field} must be at most ${max} characters`)
    return undefined
  }
  if (pattern !== null && !pattern.test(text)) {
    error(field, 'pattern', `${field} must match ${pattern}`)
    return undefined
  }
  return text
}

function intField(value, field, { min = -Infinity, max = Infinity, step = 1 } = {}, error) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    error(field, 'not_integer', `${field} must be an integer`)
    return undefined
  }
  if (value < min || value > max) {
    error(field, 'out_of_range', `${field} must be between ${min} and ${max}`)
    return undefined
  }
  if (step > 1 && (value - min) % step !== 0) {
    error(field, 'step', `${field} must be a multiple of ${step}`)
    return undefined
  }
  return value
}

function validateWorkspaces(value, error, warn) {
  if (!Array.isArray(value)) {
    error('workspaces', 'not_array', 'workspaces must be an array')
    return undefined
  }
  if (value.length > LIMITS.maxWorkspaces) {
    error('workspaces', 'too_many', `at most ${LIMITS.maxWorkspaces} workspace rules are allowed`)
    return undefined
  }
  const rules = []
  const ids = new Set()
  const paths = new Set()
  const projectIds = new Set()
  value.forEach((raw, index) => {
    const field = `workspaces[${index}]`
    if (!isPlainObject(raw)) {
      error(field, 'invalid_type', `${field} must be an object`)
      return
    }
    for (const key of Object.keys(raw)) {
      if (!['id', 'match', 'path', 'projectId', 'label'].includes(key)) {
        warn(`${field}.${key}`, 'unknown_field', `unknown field "${field}.${key}" is ignored`)
      }
    }
    const match = raw.match === undefined ? 'path' : raw.match
    if (!MATCH_KINDS.includes(match)) {
      error(`${field}.match`, 'enum', `${field}.match must be one of ${MATCH_KINDS.join(', ')}`)
      return
    }
    const rule = { id: '', match }
    let fallbackLabel = ''
    if (match === 'path') {
      const path = stringField(raw.path, `${field}.path`, { min: 1, max: 4_096 }, error)
      if (path === undefined) return
      if (!isAbsoluteOnAnyPlatform(path)) {
        error(`${field}.path`, 'not_absolute', `${field}.path must be an absolute path`)
        return
      }
      rule.path = normalizeAbsolutePath(path)
      if (paths.has(rule.path)) {
        error(`${field}.path`, 'duplicate', `${field}.path duplicates another workspace rule`)
        return
      }
      paths.add(rule.path)
      fallbackLabel = basename(rule.path) || rule.path
    } else {
      const projectId = stringField(raw.projectId, `${field}.projectId`, { min: 1, pattern: PROJECT_ID_PATTERN }, error)
      if (projectId === undefined) return
      if (projectIds.has(projectId)) {
        error(`${field}.projectId`, 'duplicate', `${field}.projectId duplicates another workspace rule`)
        return
      }
      projectIds.add(projectId)
      rule.projectId = projectId
      fallbackLabel = projectId
    }
    let id = raw.id
    if (id === undefined || id === '') {
      do id = `ws-${randomUUID().replace(/-/g, '').slice(0, 12)}`
      while (ids.has(id))
    } else if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
      error(`${field}.id`, 'pattern', `${field}.id must match ${ID_PATTERN}`)
      return
    } else if (ids.has(id)) {
      error(`${field}.id`, 'duplicate', `${field}.id duplicates another workspace rule`)
      return
    }
    ids.add(id)
    rule.id = id
    if (raw.label === undefined || raw.label === '') {
      rule.label = fallbackLabel.slice(0, LIMITS.maxLabel)
    } else {
      const label = stringField(raw.label, `${field}.label`, { min: 1, max: LIMITS.maxLabel }, error)
      if (label === undefined) return
      rule.label = label
    }
    rules.push({ id: rule.id, match: rule.match, ...(rule.path !== undefined ? { path: rule.path } : {}), ...(rule.projectId !== undefined ? { projectId: rule.projectId } : {}), label: rule.label })
  })
  return rules
}

function validateReviewers(value, error, warn) {
  if (!isPlainObject(value)) {
    error('reviewers', 'invalid_type', 'reviewers must be an object')
    return undefined
  }
  const defaults = defaultConfig().reviewers
  const src = mergeConfig(defaults, value, { warn })
  let strategyOk = true
  if (!STRATEGIES.includes(src.strategy)) {
    error('reviewers.strategy', 'enum', `reviewers.strategy must be one of ${STRATEGIES.join(', ')}`)
    strategyOk = false
  }
  const effort = normalizeEffort(src.effort)
  if (!EFFORTS.includes(effort)) {
    error('reviewers.effort', 'enum', `reviewers.effort must be one of ${EFFORTS.join(', ')}`)
    strategyOk = false
  }
  const enforce = typeof src.enforce === 'boolean' ? src.enforce : undefined
  if (enforce === undefined) {
    error('reviewers.enforce', 'not_boolean', 'reviewers.enforce must be a boolean')
    strategyOk = false
  }
  if (!strategyOk) return undefined
  if (!Array.isArray(value.candidates)) {
    if (value.candidates !== undefined) {
      error('reviewers.candidates', 'not_array', 'reviewers.candidates must be an array')
      return undefined
    }
    // Only strategy/effort/enforce were supplied: keep the default candidates.
    return { strategy: src.strategy, effort, enforce, candidates: clone(defaults.candidates) }
  }
  if (value.candidates.length < 1 || value.candidates.length > LIMITS.maxCandidates) {
    error('reviewers.candidates', 'count', `reviewers.candidates must contain 1 to ${LIMITS.maxCandidates} entries`)
    return undefined
  }
  const candidates = []
  const ids = new Set()
  value.candidates.forEach((raw, index) => {
    const field = `reviewers.candidates[${index}]`
    if (!isPlainObject(raw)) {
      error(field, 'invalid_type', `${field} must be an object`)
      return
    }
    for (const key of Object.keys(raw)) {
      if (!['id', 'provider', 'model', 'label', 'enabled'].includes(key)) {
        warn(`${field}.${key}`, 'unknown_field', `unknown field "${field}.${key}" is ignored`)
      }
    }
    const provider = stringField(raw.provider, `${field}.provider`, { min: 1, pattern: PROVIDER_MODEL_PATTERN }, error)
    const model = stringField(raw.model, `${field}.model`, { min: 1, pattern: PROVIDER_MODEL_PATTERN }, error)
    if (provider === undefined || model === undefined) return
    const fallbackId = `${provider}/${model}`
    let id = raw.id === undefined || raw.id === '' ? fallbackId : raw.id
    if (typeof id !== 'string' || id.length > 160) {
      error(`${field}.id`, 'invalid', `${field}.id must be a string of at most 160 characters`)
      return
    }
    if (ids.has(id)) {
      error(`${field}.id`, 'duplicate', `${field}.id duplicates another candidate`)
      return
    }
    ids.add(id)
    const enabled = raw.enabled === undefined ? true : raw.enabled
    if (typeof enabled !== 'boolean') {
      error(`${field}.enabled`, 'not_boolean', `${field}.enabled must be a boolean`)
      return
    }
    const label = raw.label === undefined || raw.label === ''
      ? `${provider} / ${model}`
      : stringField(raw.label, `${field}.label`, { min: 1, max: LIMITS.maxLabel }, error)
    if (label === undefined) return
    candidates.push({ id, provider, model, label, enabled })
  })
  if (candidates.length !== value.candidates.length) return undefined
  if (!candidates.some(candidate => candidate.enabled)) {
    error('reviewers.candidates', 'none_enabled', 'at least one reviewer candidate must be enabled')
    return undefined
  }
  return { strategy: src.strategy, effort, enforce, candidates }
}

/**
 * Candidate list shared by `lead` (per-candidate effort) and `worker` (one
 * effort for the whole list). Field names and messages follow the reviewer
 * validator so the GUI can reuse its issue mapping.
 */
function validateRouteCandidates(value, prefix, { withEffort }, error, warn) {
  if (!Array.isArray(value)) {
    error(prefix, 'not_array', `${prefix} must be an array`)
    return undefined
  }
  if (value.length < 1 || value.length > LIMITS.maxCandidates) {
    error(prefix, 'count', `${prefix} must contain 1 to ${LIMITS.maxCandidates} entries`)
    return undefined
  }
  const candidates = []
  const ids = new Set()
  value.forEach((raw, index) => {
    const field = `${prefix}[${index}]`
    if (!isPlainObject(raw)) {
      error(field, 'invalid_type', `${field} must be an object`)
      return
    }
    const allowed = withEffort
      ? ['id', 'provider', 'model', 'label', 'effort', 'enabled']
      : ['id', 'provider', 'model', 'label', 'enabled']
    for (const key of Object.keys(raw)) {
      if (!allowed.includes(key)) warn(`${field}.${key}`, 'unknown_field', `unknown field "${field}.${key}" is ignored`)
    }
    const provider = stringField(raw.provider, `${field}.provider`, { min: 1, pattern: PROVIDER_MODEL_PATTERN }, error)
    const model = stringField(raw.model, `${field}.model`, { min: 1, pattern: PROVIDER_MODEL_PATTERN }, error)
    if (provider === undefined || model === undefined) return
    let id = raw.id === undefined || raw.id === '' ? `${provider}/${model}` : raw.id
    if (typeof id !== 'string' || id.length > 160) {
      error(`${field}.id`, 'invalid', `${field}.id must be a string of at most 160 characters`)
      return
    }
    if (ids.has(id)) {
      error(`${field}.id`, 'duplicate', `${field}.id duplicates another candidate`)
      return
    }
    ids.add(id)
    const enabled = raw.enabled === undefined ? true : raw.enabled
    if (typeof enabled !== 'boolean') {
      error(`${field}.enabled`, 'not_boolean', `${field}.enabled must be a boolean`)
      return
    }
    const label = raw.label === undefined || raw.label === ''
      ? `${provider} / ${model}`
      : stringField(raw.label, `${field}.label`, { min: 1, max: LIMITS.maxLabel }, error)
    if (label === undefined) return
    const candidate = { id, provider, model, label, enabled }
    if (withEffort) {
      const effort = normalizeEffort(raw.effort === undefined ? 'high' : raw.effort)
      if (!EFFORTS.includes(effort)) {
        error(`${field}.effort`, 'enum', `${field}.effort must be one of ${EFFORTS.join(', ')}`)
        return
      }
      candidate.effort = effort
    }
    candidates.push(candidate)
  })
  if (candidates.length !== value.length) return undefined
  if (!candidates.some(candidate => candidate.enabled)) {
    error(prefix, 'none_enabled', `at least one candidate in ${prefix} must be enabled`)
    return undefined
  }
  return candidates
}

function validateLead(value, error, warn) {
  const defaults = defaultConfig().lead
  if (value === undefined) return clone(defaults)
  if (!isPlainObject(value)) {
    error('lead', 'invalid_type', 'lead must be an object')
    return undefined
  }
  const src = mergeConfig(defaults, value, { warn })
  if (!LEAD_STRATEGIES.includes(src.strategy)) {
    error('lead.strategy', 'enum', `lead.strategy must be one of ${LEAD_STRATEGIES.join(', ')}`)
    return undefined
  }
  const candidates = validateRouteCandidates(src.candidates, 'lead.candidates', { withEffort: true }, error, warn)
  if (candidates === undefined) return undefined
  return { strategy: src.strategy, candidates }
}

function validateWorker(value, error, warn) {
  const defaults = defaultConfig().worker
  if (value === undefined) return clone(defaults)
  if (!isPlainObject(value)) {
    error('worker', 'invalid_type', 'worker must be an object')
    return undefined
  }
  const src = mergeConfig(defaults, value, { warn })
  const enabled = typeof src.enabled === 'boolean' ? src.enabled : undefined
  if (enabled === undefined) error('worker.enabled', 'not_boolean', 'worker.enabled must be a boolean')
  const effort = normalizeEffort(src.effort)
  if (!EFFORTS.includes(effort)) error('worker.effort', 'enum', `worker.effort must be one of ${EFFORTS.join(', ')}`)
  if (enabled === undefined || !EFFORTS.includes(effort)) return undefined
  const candidates = validateRouteCandidates(src.candidates, 'worker.candidates', { withEffort: false }, error, warn)
  if (candidates === undefined) return undefined
  return { enabled, effort, candidates }
}

function validatePolicy(value, error, warn) {
  const defaults = defaultConfig().policy
  if (value === undefined) return clone(defaults)
  if (!isPlainObject(value)) {
    error('policy', 'invalid_type', 'policy must be an object')
    return undefined
  }
  const src = mergeConfig(defaults, value, { warn })
  const policyPath = stringField(src.policyPath, 'policy.policyPath', { min: 1, max: 500 }, error)
  const bootstrapMarker = stringField(src.bootstrapMarker, 'policy.bootstrapMarker', { min: 1, max: 64 }, error)
  const approvalSuffix = stringField(src.approvalSuffix, 'policy.approvalSuffix', { min: 1, max: 32 }, error)
  if (approvalSuffix !== undefined && !approvalSuffix.startsWith('.')) {
    error('policy.approvalSuffix', 'pattern', 'policy.approvalSuffix must start with a dot')
    return undefined
  }
  if (policyPath === undefined || bootstrapMarker === undefined || approvalSuffix === undefined) return undefined
  return { policyPath, bootstrapMarker, approvalSuffix }
}

function validateDecision(value, error, warn) {
  const defaults = defaultConfig().decision
  if (value === undefined) return clone(defaults)
  if (!isPlainObject(value)) {
    error('decision', 'invalid_type', 'decision must be an object')
    return undefined
  }
  const src = mergeConfig(defaults, value, { warn })
  const enabled = typeof src.enabled === 'boolean' ? src.enabled : undefined
  if (enabled === undefined) error('decision.enabled', 'not_boolean', 'decision.enabled must be a boolean')
  const enforce = typeof src.enforce === 'boolean' ? src.enforce : undefined
  if (enforce === undefined) error('decision.enforce', 'not_boolean', 'decision.enforce must be a boolean')
  if (enabled === undefined || enforce === undefined) return undefined
  return { enabled, enforce }
}

/**
 * The no-compaction guard for matched workspaces: DSH's automatic compaction
 * (step-boundary pressure, model-switch pressure and context-overflow
 * recovery) is suppressed so a session keeps its whole context up to the
 * relay lines and hands off instead. A manual `/compact` stays the user's own.
 */
function validateCompaction(value, error, warn) {
  const defaults = defaultConfig().compaction
  if (value === undefined) return clone(defaults)
  if (!isPlainObject(value)) {
    error('compaction', 'invalid_type', 'compaction must be an object')
    return undefined
  }
  const src = mergeConfig(defaults, value, { warn })
  const block = typeof src.block === 'boolean' ? src.block : undefined
  if (block === undefined) error('compaction.block', 'not_boolean', 'compaction.block must be a boolean')
  if (block === undefined) return undefined
  return { block }
}

function validateStats(value, error, warn) {
  const defaults = defaultConfig().stats
  if (value === undefined) return clone(defaults)
  if (!isPlainObject(value)) {
    error('stats', 'invalid_type', 'stats must be an object')
    return undefined
  }
  const src = mergeConfig(defaults, value, { warn })
  const retentionDays = intField(src.retentionDays, 'stats.retentionDays', { min: LIMITS.minRetentionDays, max: LIMITS.maxRetentionDays }, error)
  const maxSessions = intField(src.maxSessions, 'stats.maxSessions', { min: LIMITS.minMaxSessions, max: LIMITS.maxMaxSessions }, error)
  const rescanMinutes = intField(src.rescanMinutes, 'stats.rescanMinutes', { min: 0, max: LIMITS.maxRescanMinutes }, error)
  const autoBackfill = typeof src.autoBackfill === 'boolean' ? src.autoBackfill : undefined
  if (autoBackfill === undefined) error('stats.autoBackfill', 'not_boolean', 'stats.autoBackfill must be a boolean')
  if (retentionDays === undefined || maxSessions === undefined || rescanMinutes === undefined || autoBackfill === undefined) return undefined
  return { retentionDays, maxSessions, rescanMinutes, autoBackfill }
}

function validateUi(value, error, warn) {
  const defaults = defaultConfig().ui
  if (value === undefined) return clone(defaults)
  if (!isPlainObject(value)) {
    error('ui', 'invalid_type', 'ui must be an object')
    return undefined
  }
  const src = mergeConfig(defaults, value, { warn })
  const refreshMs = intField(src.refreshMs, 'ui.refreshMs', { min: LIMITS.minRefreshMs, max: LIMITS.maxRefreshMs }, error)
  if (refreshMs === undefined) return undefined
  return { refreshMs }
}

function dedupeIssues(list) {
  const seen = new Set()
  return list.filter(issue => {
    const key = `${issue.field}\u0000${issue.code}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Semantic validation of a complete candidate configuration.
 *
 * Unknown fields are dropped with a warning; every rule of docs/DETAIL.md is
 * enforced here first. The returned `config` is always a complete object: when
 * `ok` is false it holds the defaults for every rejected field.
 *
 * @returns {{ ok: boolean, config: object, errors: Array<{field:string,code:string,message:string}>, warnings: Array<{field:string,code:string,message:string}> }}
 */
export function validateConfig(input) {
  const errors = []
  const warnings = []
  const error = (field, code, message) => errors.push({ field, code, message })
  const warn = (field, code, message) => warnings.push({ field, code, message })
  const defaults = defaultConfig()
  if (!isPlainObject(input)) {
    error('', 'invalid_type', 'config must be an object')
    return { ok: false, config: defaults, errors, warnings }
  }
  const src = mergeConfig(defaults, input, { warn })
  const out = defaults

  for (const key of BOOLEAN_KEYS) {
    if (typeof src[key] === 'boolean') out[key] = src[key]
    else error(key, 'not_boolean', `${key} must be a boolean`)
  }

  const threshold = (key, max) => {
    const value = intField(src[key], key, { min: LIMITS.minTokens, max, step: LIMITS.stepTokens }, error)
    if (value !== undefined) out[key] = value
  }
  threshold('softThresholdTokens', LIMITS.maxTokens)
  threshold('thresholdTokens', LIMITS.maxTokens)
  threshold('emergencyThresholdTokens', LIMITS.maxEmergencyTokens)
  const thresholdClean = THRESHOLD_KEYS.every(key => errors.every(issue => issue.field !== key))
  if (thresholdClean) {
    if (out.softThresholdTokens >= out.thresholdTokens) {
      error('softThresholdTokens', 'soft_not_below_hard', 'softThresholdTokens must be lower than thresholdTokens')
    }
    if (out.thresholdTokens >= out.emergencyThresholdTokens) {
      error('thresholdTokens', 'hard_not_below_emergency', 'thresholdTokens must be lower than emergencyThresholdTokens')
    }
  }

  const maxFailovers = intField(src.maxFailovers, 'maxFailovers', { min: 0, max: LIMITS.maxFailovers }, error)
  if (maxFailovers !== undefined) out.maxFailovers = maxFailovers

  const workspaces = validateWorkspaces(src.workspaces, error, warn)
  if (workspaces !== undefined) out.workspaces = workspaces
  const reviewers = validateReviewers(src.reviewers, error, warn)
  if (reviewers !== undefined) out.reviewers = reviewers
  const lead = validateLead(src.lead, error, warn)
  if (lead !== undefined) out.lead = lead
  const worker = validateWorker(src.worker, error, warn)
  if (worker !== undefined) out.worker = worker
  const policy = validatePolicy(src.policy, error, warn)
  if (policy !== undefined) out.policy = policy
  const decision = validateDecision(src.decision, error, warn)
  if (decision !== undefined) out.decision = decision
  const compaction = validateCompaction(src.compaction, error, warn)
  if (compaction !== undefined) out.compaction = compaction
  const stats = validateStats(src.stats, error, warn)
  if (stats !== undefined) out.stats = stats
  const ui = validateUi(src.ui, error, warn)
  if (ui !== undefined) out.ui = ui

  return { ok: errors.length === 0, config: out, errors, warnings: dedupeIssues(warnings) }
}

/**
 * Minimal repair for the three thresholds: keep every individually valid value
 * and move only the lines that break `soft < hard < emergency` by one step.
 * Returns undefined when an individual value is unusable (the caller then
 * resets the whole group).
 */
function repairThresholds(candidate, defaults) {
  const { minTokens, stepTokens, maxTokens, maxEmergencyTokens } = LIMITS
  const single = value => typeof value === 'number' && Number.isInteger(value)
    && value >= minTokens && value <= maxTokens && (value - minTokens) % stepTokens === 0
  let soft = candidate.softThresholdTokens
  let hard = candidate.thresholdTokens
  let emergency = candidate.emergencyThresholdTokens
  if (!single(soft) || !single(hard) || !single(emergency)) return undefined
  if (emergency > maxEmergencyTokens) emergency = defaults.emergencyThresholdTokens
  if (soft >= hard) soft = hard - stepTokens
  if (hard >= emergency) emergency = hard + stepTokens
  if (soft < minTokens || emergency > maxEmergencyTokens || !(soft < hard && hard < emergency)) return undefined
  return { ...candidate, softThresholdTokens: soft, thresholdTokens: hard, emergencyThresholdTokens: emergency }
}

/**
 * Repair an arbitrary (possibly partial or hand-written) configuration so the
 * plugin can always start: fields the validator rejects fall back to their
 * defaults one group at a time. Writes from the GUI never use this path — they
 * get strict `validateConfig` errors instead.
 */
export function sanitizeConfig(raw, options = {}) {
  const warn = typeof options.warn === 'function' ? options.warn : () => {}
  const warned = []
  const collect = (field, code, message) => {
    warned.push({ field, code, message })
    warn(field, code, message)
  }
  let candidate = mergeConfig(defaultConfig(), isPlainObject(raw) ? raw : {}, { warn: collect })
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const result = validateConfig(candidate)
    if (result.ok) return { ...result, warnings: dedupeIssues([...warned, ...result.warnings]) }
    for (const issue of result.errors) warn(issue.field, issue.code, `${issue.message} (reset to default)`)
    const roots = new Set(result.errors.map(issue => issue.field.split(/[.[]/)[0]).filter(Boolean))
    if (roots.size === 0) break
    const defaults = defaultConfig()
    const repaired = roots.has('softThresholdTokens') || roots.has('thresholdTokens') || roots.has('emergencyThresholdTokens')
      ? repairThresholds(candidate, defaults)
      : undefined
    if (repaired !== undefined) {
      candidate = repaired
      continue
    }
    for (const key of THRESHOLD_KEYS) {
      if (roots.has(key)) candidate[key] = defaults[key]
    }
    for (const root of roots) {
      if (THRESHOLD_KEYS.includes(root)) continue
      if (root in defaults) candidate[root] = clone(defaults[root])
    }
  }
  return { ...validateConfig(defaultConfig()), warnings: dedupeIssues(warned) }
}

/** Read the current value of a config field that may be a volatile reference. */
export function unwrapVolatile(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
}

/** True when `value` is a schemastery/cosmokit volatile reference. */
export function isVolatileRef(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function' && Object.isFrozen(value)
}

/**
 * Build the native schemastery schema. Mirrors the semantic bounds of
 * `validateConfig`; cross-field rules (soft < hard < emergency) run in the
 * config-editor callback. Every top-level field is volatile.
 */
export function buildConfigSchema(Schema) {
  const id = Schema.string().pattern(ID_PATTERN)
  const WorkspaceRule = Schema.object({
    id: id.description('Stable rule id; generated by the host when omitted.'),
    match: Schema.union(['path', 'project-id']).default('path').description('How the rule matches a session cwd.'),
    path: Schema.string().min(1).max(4096).description('Absolute path prefix (match = path).'),
    projectId: Schema.string().pattern(PROJECT_ID_PATTERN).description('project.yaml project.id (match = project-id).'),
    label: Schema.string().min(1).max(LIMITS.maxLabel).description('Display label.'),
  })
  const Candidate = Schema.object({
    id: Schema.string().max(160).description('Stable candidate id; defaults to provider/model.'),
    provider: Schema.string().pattern(PROVIDER_MODEL_PATTERN).description('Provider route id.'),
    model: Schema.string().pattern(PROVIDER_MODEL_PATTERN).description('Provider-owned model id.'),
    label: Schema.string().min(1).max(LIMITS.maxLabel).description('Display label.'),
    enabled: Schema.boolean().default(true).description('Whether the candidate takes part in selection.'),
  })
  const Reviewers = Schema.object({
    strategy: Schema.union(STRATEGIES).default('first-available'),
    effort: Schema.union(EFFORTS).default('high'),
    enforce: Schema.boolean().default(true).description('Refuse the bootstrap auto-grant when the approval record names a reviewer outside the enabled chain.'),
    candidates: Schema.array(Candidate).min(1).max(LIMITS.maxCandidates).default(defaultConfig().reviewers.candidates),
  })
  const LeadCandidate = Schema.object({
    id: Schema.string().max(160).description('Stable candidate id; defaults to provider/model.'),
    provider: Schema.string().pattern(PROVIDER_MODEL_PATTERN).description('Provider route id.'),
    model: Schema.string().pattern(PROVIDER_MODEL_PATTERN).description('Provider-owned model id.'),
    label: Schema.string().min(1).max(LIMITS.maxLabel).description('Display label.'),
    effort: Schema.union(EFFORTS).default('high').description('Reasoning effort for this lead route.'),
    enabled: Schema.boolean().default(true).description('Whether the candidate takes part in selection.'),
  })
  const Lead = Schema.object({
    strategy: Schema.union(LEAD_STRATEGIES).default('inherit'),
    candidates: Schema.array(LeadCandidate).min(1).max(LIMITS.maxCandidates).default(defaultConfig().lead.candidates),
  })
  const Worker = Schema.object({
    enabled: Schema.boolean().default(true),
    effort: Schema.union(EFFORTS).default('high'),
    candidates: Schema.array(Candidate).min(1).max(LIMITS.maxCandidates).default(defaultConfig().worker.candidates),
  })
  const Policy = Schema.object({
    policyPath: Schema.string().min(1).max(500).default(DEFAULT_POLICY_PATH),
    bootstrapMarker: Schema.string().min(1).max(64).default(DEFAULT_BOOTSTRAP_MARKER),
    approvalSuffix: Schema.string().min(1).max(32).default(DEFAULT_APPROVAL_SUFFIX),
  })
  const Decision = Schema.object({
    enabled: Schema.boolean().default(true),
    enforce: Schema.boolean().default(true),
  })
  const Compaction = Schema.object({
    block: Schema.boolean().default(true).description('Suppress automatic context compaction for matched workspaces so the session hands off instead.'),
  })
  const Stats = Schema.object({
    retentionDays: Schema.number().step(1).min(LIMITS.minRetentionDays).max(LIMITS.maxRetentionDays).default(180),
    maxSessions: Schema.number().step(1).min(LIMITS.minMaxSessions).max(LIMITS.maxMaxSessions).default(2_000),
    rescanMinutes: Schema.number().step(1).min(0).max(LIMITS.maxRescanMinutes).default(5),
    autoBackfill: Schema.boolean().default(true),
  })
  const Ui = Schema.object({
    refreshMs: Schema.number().step(1).min(LIMITS.minRefreshMs).max(LIMITS.maxRefreshMs).default(15_000),
  })
  return Schema.object({
    enabled: Schema.boolean().default(true).volatile(),
    workspaces: Schema.array(WorkspaceRule).max(LIMITS.maxWorkspaces).default(defaultConfig().workspaces).volatile(),
    thresholdTokens: Schema.number().step(LIMITS.stepTokens).min(LIMITS.minTokens).max(LIMITS.maxTokens).default(450_000).volatile(),
    softThresholdTokens: Schema.number().step(LIMITS.stepTokens).min(LIMITS.minTokens).max(LIMITS.maxTokens).default(430_000).volatile(),
    emergencyThresholdTokens: Schema.number().step(LIMITS.stepTokens).min(LIMITS.minTokens).max(LIMITS.maxEmergencyTokens).default(480_000).volatile(),
    injectOnThreshold: Schema.boolean().default(true).volatile(),
    autoFullAccess: Schema.boolean().default(true).volatile(),
    autoFailover: Schema.boolean().default(true).volatile(),
    maxFailovers: Schema.number().step(1).min(0).max(LIMITS.maxFailovers).default(2).volatile(),
    excludeSubagents: Schema.boolean().default(true).volatile(),
    reviewers: Reviewers.volatile(),
    lead: Lead.volatile(),
    worker: Worker.volatile(),
    policy: Policy.volatile(),
    decision: Decision.volatile(),
    compaction: Compaction.volatile(),
    stats: Stats.volatile(),
    ui: Ui.volatile(),
  })
}

export class ConfigError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'ConfigError'
    this.code = code
    this.details = details
  }
}

/** Strict validation used by every write path; throws `ConfigError`. */
export function assertValidConfig(candidate) {
  const result = validateConfig(candidate)
  if (!result.ok) {
    const details = {}
    for (const issue of result.errors) details[issue.field || 'config'] = issue.message
    throw new ConfigError('invalid_config', result.errors[0]?.message ?? 'invalid configuration', details)
  }
  return result
}

/**
 * Merge a (possibly partial) candidate onto the currently persisted raw config
 * and validate the result. This is the callback body used with
 * `configEditor.edit()` and the file-mode save path.
 */
export function validateAndMerge(current, candidate) {
  const base = isPlainObject(current) ? current : {}
  if (!isPlainObject(candidate)) {
    throw new ConfigError('invalid_config', 'config must be an object', { config: 'config must be an object' })
  }
  // `current` may be sparse or hand-written (a profile row without a config
  // block, or one threshold pinned by hand): repair it to a complete object
  // before overlaying the candidate, exactly as startup would.
  const currentConfig = sanitizeConfig(base).config
  // The merge is what drops an unknown field of the candidate; collect those
  // so the caller can report them next to the validator's own warnings.
  const dropped = []
  const merged = mergeConfig(currentConfig, candidate, { warn: (field, code, message) => dropped.push({ field, code, message }) })
  const result = assertValidConfig(merged)
  return { ...result, warnings: dedupeIssues([...dropped, ...result.warnings]) }
}

/** Data directory of the plugin: `$DSH_HOME/session-relay`. */
export function dataDirOf(home) {
  const root = home ?? process.env.DSH_HOME?.trim() ?? join(homedir(), '.dsh')
  return join(root, DATA_DIR_NAME)
}

export function ensureDataDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    // Tighten a directory created earlier with wider permissions (best effort).
    if ((statSync(dir).mode & 0o077) !== 0) chmodSync(dir, 0o700)
  } catch {
    /* best effort */
  }
  return dir
}

/** Atomic replace: write a sibling temp file, then rename over the target. */
export function writeFileAtomic(path, data, { mode = 0o600 } = {}) {
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, data, { mode })
  renameSync(temp, path)
}

export function readJsonFile(path) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * File-mode persistence: `$DSH_HOME/session-relay/config.json`.
 * Directory 0700, file 0600, atomic replace; invalid writes never touch disk.
 */
export class FileConfigStore {
  constructor(dataDir) {
    this.dir = dataDir
    this.path = join(dataDir, CONFIG_FILE)
  }

  exists() {
    return existsSync(this.path)
  }

  /** @returns {{ config: object|null, version: number, warnings: Array<{code:string,message:string}> }|null} null when no file exists. */
  load() {
    let text
    try {
      text = readFileSync(this.path, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
    try {
      const parsed = JSON.parse(text)
      const config = isPlainObject(parsed) && isPlainObject(parsed.config) ? parsed.config : null
      return { config, version: isPlainObject(parsed) && Number.isInteger(parsed.v) ? parsed.v : CONFIG_VERSION, warnings: [] }
    } catch {
      // Keep the unreadable file for forensics; start from defaults.
      const backup = `${this.path}.broken-${Date.now()}`
      try {
        renameSync(this.path, backup)
      } catch {
        /* best effort */
      }
      return { config: null, version: CONFIG_VERSION, warnings: [{ code: 'config_unreadable', message: 'config.json was not valid JSON and was moved aside; defaults are in effect' }] }
    }
  }

  save(config, version = CONFIG_VERSION) {
    ensureDataDir(this.dir)
    const payload = { v: version, updatedAt: new Date().toISOString(), config }
    writeFileAtomic(this.path, `${JSON.stringify(payload, null, 2)}\n`)
    return this.path
  }

  reset(config) {
    const current = this.load()
    return this.save(config, current?.version ?? CONFIG_VERSION)
  }
}
