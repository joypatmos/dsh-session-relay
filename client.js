/**
 * dsh-session-relay — client side (Web GUI).
 *
 * Two slot contributions:
 *   1. `sidebar.panellist` — the sidebar entry (18px icon drawn in `currentColor`).
 *   2. `main` (key `session-relay`) — the relay panel with the tabs
 *      overview / statistics / settings / ledger.
 *
 * Hand-written ModuleLoader bundle: no build step and no `@deepseek-ai/*`
 * import. React comes from the shell's module table (`require('react')`).
 * The `id` handed to `window.__ModuleLoader__.load` must be exactly the npm
 * package name of package.json: the shell addresses client bundles by that
 * name, and a bundle that registers any other id is reported as
 * `loaded without registering "<package name>"` and its UI never appears.
 * Data is read from the plugin's own same-origin routes under
 * `/api/dsh-session-relay`; aggregation happens on the host, the browser
 * only renders.
 *
 * Rules this file follows:
 * - Every colour is a theme token (`--dsw-alias-*`), so light/dark follows
 *   the host without any `[data-theme]` rule of its own. The monospace font
 *   and the two shadows are the host's own variables for them, each with a
 *   plain fallback (see `STYLE_TEXT`).
 * - Visible text goes through the Client locale service (`t()`); zh and en
 *   dictionaries below always carry the same keys.
 * - Controls are written here (button / input / switch / select / tab /
 *   table / dialog) with role, aria and keyboard support, because a throwing
 *   imported primitive blanks the whole slot.
 * - Resources (stylesheet, auto-refresh interval, locale subscription) are
 *   owned by `ctx.effect` and removed on disposal.
 * - Writes are pending-aware and a failed save keeps the draft: the host is
 *   the only validator that counts, the client only mirrors it for inline
 *   errors.
 */
window.__ModuleLoader__.load({
  id: '@joypatmos/dsh-session-relay',
  factory(require) {
    'use strict'
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const { createElement: h, useState, useEffect, useCallback, useMemo, useRef } = React

    // -----------------------------------------------------------------------
    // Constants
    // -----------------------------------------------------------------------

    /** Locale namespace of every visible string of this panel. */
    const NS = 'plugin.sessionRelay'
    /** Sidebar entry id and `main` panel key (the same id addresses both). */
    const PANEL_ID = 'session-relay'
    /** Same-origin HTTP prefix of the host (src/http.js `PREFIX`). */
    const API = '/api/dsh-session-relay'

    const name = 'dsh-session-relay-client'
    // Only the services that are really used: slots carry the two
    // registrations, locale provides the copy. `layout` is not required.
    const inject = ['slots', 'locale']

    const DEFAULT_RANGE = '7d'
    const RANGES = ['24h', '7d', '30d', 'all']
    /** Standard auto-refresh choices; 0 means "off for this page session". */
    const REFRESH_OPTIONS = [5_000, 15_000, 30_000, 60_000]
    const DEFAULT_REFRESH_MS = 15_000
    const DEFAULT_CONTEXT_WINDOW = 1_048_576
    const TOAST_MS = 6_000
    const COPY_RESET_MS = 1_600
    const DOWNLOAD_RELEASE_MS = 1_500

    const EFFORTS = ['off', 'low', 'medium', 'high', 'max']
    const STRATEGIES = ['first-available', 'priority']
    const LEAD_STRATEGIES = ['inherit', 'lock', 'availability', 'round-robin']
    const MATCH_KINDS = ['path', 'project-id']
    const EVENT_KINDS = ['relay_due', 'bootstrap_grant', 'workspace_grant', 'bootstrap_seen', 'failover', 'failover_scheduled', 'failover_resume', 'reviewer_pick', 'handoff_seen', 'decision_nudge', 'route_switch', 'compaction_blocked', 'compaction_guard']
    const THRESHOLD_KEYS = ['softThresholdTokens', 'thresholdTokens', 'emergencyThresholdTokens']

    /** Bounds mirrored from the host (src/config.js `LIMITS`). */
    const LIMITS = Object.freeze({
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
    })
    const PROJECT_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/
    const PROVIDER_MODEL_PATTERN = /^[\p{L}\p{N}._:/@+-]{1,80}$/u

    /**
     * Threshold presets, ordered soft / hard / emergency. They only fill the
     * three inputs; nothing is saved until the user presses Save.
     */
    const PRESETS = Object.freeze([
      { id: 'default', softThresholdTokens: 430_000, thresholdTokens: 450_000, emergencyThresholdTokens: 480_000 },
      { id: 'early', softThresholdTokens: 380_000, thresholdTokens: 400_000, emergencyThresholdTokens: 430_000 },
      { id: 'late', softThresholdTokens: 560_000, thresholdTokens: 600_000, emergencyThresholdTokens: 640_000 },
    ])

    /**
     * Mirror of the host defaults (src/config.js `defaultConfig()`), limited
     * to the fields this panel edits. It is only a fallback so the form has
     * every field when an older host omits one; it is never written on its
     * own (the host's `/config/reset` is the source of defaults).
     */
    const DEFAULTS = Object.freeze({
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
      decision: { enabled: true, enforce: true },
      compaction: { block: true },
      stats: { retentionDays: 180, maxSessions: 2_000, rescanMinutes: 5, autoBackfill: true },
      ui: { refreshMs: 15_000 },
    })

    /** Top-level fields the panel edits; everything else is left untouched. */
    const EDIT_KEYS = [
      'enabled', 'workspaces', 'softThresholdTokens', 'thresholdTokens', 'emergencyThresholdTokens',
      'injectOnThreshold', 'autoFullAccess', 'autoFailover', 'maxFailovers', 'excludeSubagents',
    ]
    /** Nested groups the panel edits, with the keys inside each group. */
    const EDIT_GROUPS = Object.freeze({
      reviewers: ['strategy', 'effort', 'enforce', 'candidates'],
      lead: ['strategy', 'candidates'],
      worker: ['enabled', 'effort', 'candidates'],
      decision: ['enabled', 'enforce'],
      compaction: ['block'],
      stats: ['retentionDays', 'maxSessions', 'rescanMinutes', 'autoBackfill'],
      ui: ['refreshMs'],
    })
    /**
     * The cards with a catalog probe and the host route each one asks: the
     * reviewers card `/probe`, the lead and worker cards `/probe-routes`.
     */
    const PROBE_PATHS = Object.freeze({ reviewers: '/probe', lead: '/probe-routes', worker: '/probe-routes' })

    // -----------------------------------------------------------------------
    // Small helpers
    // -----------------------------------------------------------------------

    function clone(value) {
      return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
    }

    function deepEqual(left, right) {
      if (left === right) return true
      if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) {
        return typeof left === 'number' && typeof right === 'number' && Number.isNaN(left) && Number.isNaN(right)
      }
      if (Array.isArray(left) !== Array.isArray(right)) return false
      const keys = Object.keys(left)
      if (keys.length !== Object.keys(right).length) return false
      return keys.every(key => Object.prototype.hasOwnProperty.call(right, key) && deepEqual(left[key], right[key]))
    }

    function isObject(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    }

    function moveItem(list, index, delta) {
      const target = index + delta
      if (!Array.isArray(list) || index < 0 || index >= list.length || target < 0 || target >= list.length) return list
      const out = [...list]
      const [item] = out.splice(index, 1)
      out.splice(target, 0, item)
      return out
    }

    /** A controlled number input holds `null` while it is empty or unparsable. */
    function parseNumberInput(text) {
      if (text === null || text === undefined) return null
      const raw = String(text).trim()
      if (raw === '') return null
      const value = Number(raw)
      return Number.isFinite(value) ? value : null
    }

    function clamp(value, min, max) {
      return Math.min(max, Math.max(min, value))
    }

    function shortId(id) {
      const text = String(id ?? '')
      return text.length > 14 ? `${text.slice(0, 10)}…` : text
    }

    /** Keep the last path segments so a table column stays readable. */
    function shortPath(path, keep = 2) {
      const text = String(path ?? '')
      if (text.length <= 36) return text
      const separator = text.includes('\\') ? '\\' : '/'
      const parts = text.split(/[\\/]/).filter(Boolean)
      return `…${separator}${parts.slice(-keep).join(separator)}`
    }

    function localDateKey(ms) {
      const date = new Date(ms)
      const month = String(date.getMonth() + 1).padStart(2, '0')
      const day = String(date.getDate()).padStart(2, '0')
      return `${date.getFullYear()}-${month}-${day}`
    }

    function formatPercent(ratio) {
      return typeof ratio === 'number' && Number.isFinite(ratio) ? `${(ratio * 100).toFixed(1)}%` : '—'
    }

    // Formatters are cached per locale: creating an Intl object per table cell
    // is measurable on the sessions table.
    const formatters = new Map()
    function formatter(kind, locale, options) {
      const key = `${kind}|${locale}`
      let value = formatters.get(key)
      if (value === undefined) {
        try {
          value = kind === 'number' ? new Intl.NumberFormat(locale, options) : new Intl.DateTimeFormat(locale, options)
        } catch {
          value = null
        }
        formatters.set(key, value)
      }
      return value
    }

    function formatInt(value, locale) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      const format = formatter('number', locale, { maximumFractionDigits: 1 })
      return format !== null ? format.format(value) : String(value)
    }

    function formatDateTime(ms, locale, { withSeconds = true } = {}) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—'
      const format = formatter('datetime', locale, {
        month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', ...(withSeconds ? { second: '2-digit' } : {}),
      })
      return format !== null ? format.format(new Date(ms)) : new Date(ms).toISOString()
    }

    function formatDate(ms, locale) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—'
      const format = formatter('date', locale, { year: 'numeric', month: '2-digit', day: '2-digit' })
      return format !== null ? format.format(new Date(ms)) : new Date(ms).toISOString().slice(0, 10)
    }

    /** Active time as "x 秒 / x 分钟 / x 小时 y 分 / x 天 y 小时". */
    function formatDuration(ms, t, locale) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return t('duration.zero')
      const total = Math.round(ms / 1000)
      const n = value => formatInt(value, locale)
      if (total < 60) return t('duration.seconds', { n: n(total) })
      const minutes = Math.floor(total / 60)
      if (minutes < 60) return t('duration.minutes', { n: n(minutes) })
      const hours = Math.floor(minutes / 60)
      if (hours < 24) {
        const rest = minutes % 60
        return rest > 0 ? t('duration.hoursMinutes', { h: n(hours), m: n(rest) }) : t('duration.hours', { h: n(hours) })
      }
      const days = Math.floor(hours / 24)
      const restHours = hours % 24
      return restHours > 0 ? t('duration.daysHours', { d: n(days), h: n(restHours) }) : t('duration.days', { d: n(days) })
    }

    function normalizeLocale(id) {
      return String(id ?? '').toLowerCase().startsWith('zh') ? 'zh' : 'en'
    }

    /** BCP 47 tag used for Intl formatting. */
    function intlLocale(locale) {
      return locale === 'zh' ? 'zh-CN' : 'en-US'
    }

    /** POSIX absolute, a Windows drive or a UNC share. */
    function isAbsolutePath(value) {
      return /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\])/.test(value)
    }

    // -----------------------------------------------------------------------
    // Configuration shaping
    // -----------------------------------------------------------------------

    /** A complete editable config: every field of `DEFAULTS`, overlaid with `raw`. */
    function configOf(raw) {
      const src = isObject(raw) ? raw : {}
      const out = {}
      for (const key of Object.keys(DEFAULTS)) {
        const base = DEFAULTS[key]
        const value = src[key]
        if (Array.isArray(base)) out[key] = Array.isArray(value) ? clone(value) : clone(base)
        else if (isObject(base)) out[key] = { ...clone(base), ...(isObject(value) ? clone(value) : {}) }
        else out[key] = value === undefined ? base : value
      }
      return out
    }

    function rulePayload(rule) {
      const src = isObject(rule) ? rule : {}
      const match = src.match === 'project-id' ? 'project-id' : 'path'
      const out = {}
      // An empty id lets the host generate one.
      if (typeof src.id === 'string' && src.id !== '') out.id = src.id
      out.match = match
      if (match === 'project-id') out.projectId = String(src.projectId ?? '').trim()
      else out.path = String(src.path ?? '').trim()
      const label = String(src.label ?? '').trim()
      if (label !== '') out.label = label
      // `fullAccess` is deliberately absent: the host does not accept it from
      // the HTTP configuration, and the settings page cannot arm the lift.
      return out
    }

    function candidatePayload(candidate) {
      const src = isObject(candidate) ? candidate : {}
      const provider = String(src.provider ?? '').trim()
      const model = String(src.model ?? '').trim()
      const out = { provider, model, enabled: src.enabled !== false }
      if (typeof src.id === 'string' && src.id !== '') out.id = src.id
      const label = String(src.label ?? '').trim()
      if (label !== '') out.label = label
      return out
    }

    /** A lead candidate also carries its own reasoning effort. */
    function leadCandidatePayload(candidate) {
      const out = candidatePayload(candidate)
      const effort = String(candidate?.effort ?? '').trim().toLowerCase()
      out.effort = EFFORTS.includes(effort) ? effort : 'high'
      return out
    }

    /**
     * The body of `POST /config`: only the fields this panel edits. The host
     * merges a candidate onto the stored config, so fields it does not send
     * (`policy`, anything edited by hand in a profile patch) are never
     * overwritten by a stale form. Also the unit of the dirty comparison,
     * so it must stay deterministic (no clock, no generated ids).
     */
    function payloadOf(config) {
      const src = configOf(config)
      const out = {}
      for (const key of EDIT_KEYS) out[key] = clone(src[key])
      for (const [group, keys] of Object.entries(EDIT_GROUPS)) {
        out[group] = {}
        for (const key of keys) out[group][key] = clone(src[group]?.[key])
      }
      out.workspaces = (Array.isArray(src.workspaces) ? src.workspaces : []).map(rulePayload)
      out.reviewers.candidates = (Array.isArray(src.reviewers.candidates) ? src.reviewers.candidates : []).map(candidatePayload)
      out.lead.candidates = (Array.isArray(src.lead?.candidates) ? src.lead.candidates : []).map(leadCandidatePayload)
      out.worker.candidates = (Array.isArray(src.worker?.candidates) ? src.worker.candidates : []).map(candidatePayload)
      return out
    }

    function isDirty(draft, saved) {
      return draft !== null && saved !== null && !deepEqual(payloadOf(draft), payloadOf(saved))
    }

    /**
     * Fold a server config into `{ saved, draft }`.
     * - pristine form: the draft follows the server (initial load, refresh).
     * - dirty form, `mode: 'refresh'`: keep both sides unchanged, so the dirty
     *   mark stays stable while the user is typing.
     * - dirty form, `mode: 'write'`: this panel itself wrote `touch` keys
     *   through the top bar (enabled / refresh interval). The server config
     *   becomes the baseline and only those keys follow it in the draft, and
     *   only where the user had not edited them.
     */
    function adoptConfig(prev, serverConfig, { mode = 'refresh', touch = [] } = {}) {
      const saved = configOf(serverConfig)
      const hadDraft = prev !== null && prev !== undefined && prev.draft !== null && prev.saved !== null
      if (!hadDraft || !isDirty(prev.draft, prev.saved)) return { saved, draft: clone(saved) }
      if (mode !== 'write') return { saved: prev.saved, draft: prev.draft }
      const draft = clone(prev.draft)
      for (const key of touch) {
        if (deepEqual(draft[key], prev.saved[key])) draft[key] = clone(saved[key])
      }
      return { saved, draft }
    }

    let ruleCounter = 0
    /** A pattern-valid, unique rule id (the id links sessions to a rule). */
    function uniqueRuleId(existing) {
      const used = new Set((Array.isArray(existing) ? existing : []).map(rule => rule?.id))
      const stamp = Date.now().toString(36)
      for (let attempt = 0; attempt < 200; attempt += 1) {
        ruleCounter = (ruleCounter + 1) % 1_296
        const id = `ws-${stamp}${ruleCounter.toString(36).padStart(2, '0')}`
        if (!used.has(id)) return id
      }
      return `ws-${stamp}x`
    }

    function newRule(existing, kind, value = '') {
      const match = kind === 'project-id' ? 'project-id' : 'path'
      return { id: uniqueRuleId(existing), match, label: '', ...(match === 'project-id' ? { projectId: value } : { path: value }) }
    }

    function newCandidate(existing, { provider, model, label }) {
      const id = `${provider}/${model}`
      const used = new Set((Array.isArray(existing) ? existing : []).map(candidate => candidate?.id))
      return { id: used.has(id) ? `${id}-${existing.length + 1}` : id, provider, model, label, enabled: true }
    }

    /**
     * Edit one threshold from its slider. A dragged line never crosses its
     * neighbours: the lines below/above it move by one step instead, so a
     * drag always ends on a valid triple. Typed numbers take the plain path
     * (`setField`) and may be invalid until the inline error is resolved.
     */
    function applyThresholdEdit(draft, key, value) {
      const step = LIMITS.stepTokens
      const snap = raw => (typeof raw === 'number' && Number.isFinite(raw)
        ? clamp(Math.round((raw - LIMITS.minTokens) / step) * step + LIMITS.minTokens, LIMITS.minTokens, LIMITS.maxTokens)
        : raw)
      const next = { ...draft }
      next[key] = value
      if (key === 'softThresholdTokens') {
        if (next.softThresholdTokens >= next.thresholdTokens) next.thresholdTokens = Math.min(LIMITS.maxTokens, next.softThresholdTokens + step)
        if (next.thresholdTokens >= next.emergencyThresholdTokens) next.emergencyThresholdTokens = Math.min(LIMITS.maxEmergencyTokens, next.thresholdTokens + step)
      } else if (key === 'thresholdTokens') {
        if (next.thresholdTokens >= next.emergencyThresholdTokens) next.emergencyThresholdTokens = Math.min(LIMITS.maxEmergencyTokens, next.thresholdTokens + step)
        if (next.softThresholdTokens >= next.thresholdTokens) next.softThresholdTokens = Math.max(LIMITS.minTokens, next.thresholdTokens - step)
      } else if (key === 'emergencyThresholdTokens') {
        if (next.emergencyThresholdTokens <= next.thresholdTokens) next.thresholdTokens = Math.max(LIMITS.minTokens, next.emergencyThresholdTokens - step)
        if (next.softThresholdTokens >= next.thresholdTokens) next.softThresholdTokens = Math.max(LIMITS.minTokens, next.thresholdTokens - step)
      }
      // Neighbours that had to move are re-snapped to the host's 1000 grid.
      for (const other of THRESHOLD_KEYS) {
        if (other !== key && typeof next[other] === 'number') next[other] = snap(next[other])
      }
      return next
    }

    function normalizeRefreshMs(value) {
      const ms = Number(value)
      return Number.isFinite(ms) && ms >= 5_000 ? Math.round(ms) : DEFAULT_REFRESH_MS
    }

    /** Standard choices plus the saved interval when it is not one of them. */
    function refreshOptions(current) {
      const options = REFRESH_OPTIONS.map(ms => ({ ms, labelKey: `refresh.${ms}` }))
      if (Number.isFinite(current) && current > 0 && !REFRESH_OPTIONS.includes(current)) options.push({ ms: current, labelKey: 'refresh.custom' })
      return options
    }

    // -----------------------------------------------------------------------
    // Validation mirror (the host validates again on every write)
    // -----------------------------------------------------------------------

    /**
     * @returns {Array<{field: string, code: string, params?: object}>} in form order.
     */
    function validateDraft(draft) {
      const issues = []
      const add = (field, code, params) => issues.push({ field, code, params: params ?? {} })
      const integer = (value, field, { min, max, step = 1 }) => {
        if (value === null || value === undefined || value === '') return add(field, 'required')
        if (typeof value !== 'number' || !Number.isInteger(value)) return add(field, 'integer')
        if (value < min || value > max) return add(field, 'range', { min, max })
        if (step > 1 && (value - min) % step !== 0) return add(field, 'step', { step })
        return true
      }
      const src = configOf(draft)

      for (const key of THRESHOLD_KEYS) {
        integer(src[key], key, { min: LIMITS.minTokens, max: key === 'emergencyThresholdTokens' ? LIMITS.maxEmergencyTokens : LIMITS.maxTokens, step: LIMITS.stepTokens })
      }
      if (THRESHOLD_KEYS.every(key => issues.every(issue => issue.field !== key))) {
        if (src.softThresholdTokens >= src.thresholdTokens) add('softThresholdTokens', 'softBelowHard')
        if (src.thresholdTokens >= src.emergencyThresholdTokens) add('thresholdTokens', 'hardBelowEmergency')
      }

      const rules = Array.isArray(src.workspaces) ? src.workspaces : []
      if (rules.length > LIMITS.maxWorkspaces) add('workspaces', 'tooMany', { max: LIMITS.maxWorkspaces })
      const paths = new Set()
      const projectIds = new Set()
      rules.forEach((rule, index) => {
        const base = `workspaces[${index}]`
        if (!MATCH_KINDS.includes(rule?.match)) add(`${base}.match`, 'enum', { values: MATCH_KINDS.join(' | ') })
        if (String(rule?.label ?? '').trim().length > LIMITS.maxLabel) add(`${base}.label`, 'tooLong', { max: LIMITS.maxLabel })
        if (rule?.match === 'project-id') {
          const id = String(rule.projectId ?? '').trim()
          if (id === '') add(`${base}.projectId`, 'required')
          else if (!PROJECT_ID_PATTERN.test(id)) add(`${base}.projectId`, 'pattern', { pattern: PROJECT_ID_PATTERN.source })
          else if (projectIds.has(id)) add(`${base}.projectId`, 'duplicate')
          projectIds.add(id)
        } else {
          const value = String(rule?.path ?? '').trim()
          if (value === '') add(`${base}.path`, 'required')
          else if (!isAbsolutePath(value)) add(`${base}.path`, 'absolutePath')
          else if (paths.has(value)) add(`${base}.path`, 'duplicate')
          paths.add(value)
        }
      })

      const reviewers = src.reviewers
      if (!STRATEGIES.includes(reviewers.strategy)) add('reviewers.strategy', 'enum', { values: STRATEGIES.join(' | ') })
      if (!EFFORTS.includes(reviewers.effort)) add('reviewers.effort', 'enum', { values: EFFORTS.join(' | ') })
      const candidates = Array.isArray(reviewers.candidates) ? reviewers.candidates : []
      if (candidates.length < 1) add('reviewers.candidates', 'atLeastOne')
      if (candidates.length > LIMITS.maxCandidates) add('reviewers.candidates', 'tooMany', { max: LIMITS.maxCandidates })
      const ids = new Set()
      candidates.forEach((candidate, index) => {
        const base = `reviewers.candidates[${index}]`
        const provider = String(candidate?.provider ?? '').trim()
        const model = String(candidate?.model ?? '').trim()
        if (provider === '' || model === '') return add(`${base}.provider`, 'required')
        if (!PROVIDER_MODEL_PATTERN.test(provider) || !PROVIDER_MODEL_PATTERN.test(model)) return add(`${base}.provider`, 'pattern', { pattern: PROVIDER_MODEL_PATTERN.source })
        const id = typeof candidate.id === 'string' && candidate.id !== '' ? candidate.id : `${provider}/${model}`
        if (ids.has(id)) add(`${base}.id`, 'duplicate')
        ids.add(id)
        if (String(candidate.label ?? '').trim().length > LIMITS.maxLabel) add(`${base}.label`, 'tooLong', { max: LIMITS.maxLabel })
      })
      const candidateClean = issues.every(issue => !issue.field.startsWith('reviewers.candidates['))
      if (candidateClean && candidates.length > 0 && !candidates.some(candidate => candidate?.enabled === true)) add('reviewers.candidates', 'noneEnabled')

      // Lead and worker route lists share the same shape; only lead candidates
      // carry their own effort.
      const routeCandidates = (group, list, withEffort) => {
        if (list.length < 1) add(`${group}.candidates`, 'atLeastOne')
        if (list.length > LIMITS.maxCandidates) add(`${group}.candidates`, 'tooMany', { max: LIMITS.maxCandidates })
        const seen = new Set()
        list.forEach((candidate, index) => {
          const base = `${group}.candidates[${index}]`
          const provider = String(candidate?.provider ?? '').trim()
          const model = String(candidate?.model ?? '').trim()
          if (provider === '' || model === '') return add(`${base}.provider`, 'required')
          if (!PROVIDER_MODEL_PATTERN.test(provider) || !PROVIDER_MODEL_PATTERN.test(model)) {
            return add(`${base}.provider`, 'pattern', { pattern: PROVIDER_MODEL_PATTERN.source })
          }
          const id = typeof candidate.id === 'string' && candidate.id !== '' ? candidate.id : `${provider}/${model}`
          if (seen.has(id)) add(`${base}.id`, 'duplicate')
          seen.add(id)
          if (String(candidate.label ?? '').trim().length > LIMITS.maxLabel) add(`${base}.label`, 'tooLong', { max: LIMITS.maxLabel })
          if (withEffort) {
            const effort = String(candidate.effort ?? '').trim().toLowerCase()
            if (!EFFORTS.includes(effort)) add(`${base}.effort`, 'enum', { values: EFFORTS.join(' | ') })
          }
        })
      }
      const noRouteRowIssues = group => issues.every(issue => !issue.field.startsWith(`${group}.candidates[`))

      const lead = src.lead
      if (!LEAD_STRATEGIES.includes(lead.strategy)) add('lead.strategy', 'enum', { values: LEAD_STRATEGIES.join(' | ') })
      const leadCandidates = Array.isArray(lead.candidates) ? lead.candidates : []
      routeCandidates('lead', leadCandidates, true)
      if (noRouteRowIssues('lead') && leadCandidates.length > 0 && !leadCandidates.some(candidate => candidate?.enabled === true)) add('lead.candidates', 'noneEnabled')

      const worker = src.worker
      if (!EFFORTS.includes(worker.effort)) add('worker.effort', 'enum', { values: EFFORTS.join(' | ') })
      const workerCandidates = Array.isArray(worker.candidates) ? worker.candidates : []
      routeCandidates('worker', workerCandidates, false)
      if (noRouteRowIssues('worker') && workerCandidates.length > 0 && !workerCandidates.some(candidate => candidate?.enabled === true)) add('worker.candidates', 'noneEnabled')

      integer(src.maxFailovers, 'maxFailovers', { min: 0, max: LIMITS.maxFailovers })
      integer(src.stats.retentionDays, 'stats.retentionDays', { min: LIMITS.minRetentionDays, max: LIMITS.maxRetentionDays })
      integer(src.stats.rescanMinutes, 'stats.rescanMinutes', { min: 0, max: LIMITS.maxRescanMinutes })
      integer(src.stats.maxSessions, 'stats.maxSessions', { min: LIMITS.minMaxSessions, max: LIMITS.maxMaxSessions })
      return issues
    }

    /** Server issues grouped under a prefix (`workspaces`, `reviewers`, a row, a field). */
    function issuesUnder(issues, prefix) {
      return issues.filter(issue => issue.field === prefix || issue.field.startsWith(`${prefix}.`) || issue.field.startsWith(`${prefix}[`))
    }

    // -----------------------------------------------------------------------
    // HTTP
    // -----------------------------------------------------------------------

    class ApiError extends Error {
      constructor(code, message, details = {}, status = 0) {
        super(message)
        this.name = 'ApiError'
        this.code = code
        this.message = message
        this.details = details
        this.status = status
      }
    }

    /** Any thrown value as `{ code, message, details }`. */
    function errorInfo(error) {
      if (error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code !== '') {
        return { code: error.code, message: typeof error.message === 'string' ? error.message : '', details: isObject(error.details) ? error.details : {} }
      }
      return { code: 'unknown_error', message: typeof error?.message === 'string' ? error.message : String(error ?? ''), details: {} }
    }

    /**
     * The only release link the panel will render: HTTPS on github.com.
     *
     * The host rebuilds a canonical URL from the tag, but the panel does not
     * trust that blindly: a compromised or older host must not be able to put
     * `javascript:`, a foreign origin, credentials or another repository
     * behind a button that looks like this plugin's release page. Only this
     * repository's `/releases/tag/<tag>` URL on github.com is accepted;
     * anything else renders as text, with no link.
     */
    function safeReleaseHref(value) {
      if (typeof value !== 'string' || value === '') return null
      try {
        const url = new URL(value)
        if (url.protocol !== 'https:') return null
        if (url.port !== '') return null
        if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') return null
        if (url.username !== '' || url.password !== '') return null
        if (!/^\/joypatmos\/dsh-session-relay\/releases\/tag\/[^/]+$/.test(url.pathname)) return null
        return url.href
      } catch {
        return null
      }
    }

    /**
     * Same-origin JSON call. A rejected fetch is reported as `network_error`
     * (the host is unreachable); an error response keeps the host's
     * `error.code` / `error.message` / `error.details` verbatim — they are
     * already sanitized on the host.
     */
    async function request(path, { method = 'GET', body } = {}) {
      const headers = { accept: 'application/json' }
      if (body !== undefined) headers['content-type'] = 'application/json'
      let response
      try {
        response = await fetch(`${API}${path}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          credentials: 'same-origin',
          cache: 'no-store',
        })
      } catch (error) {
        throw new ApiError('network_error', '')
      }
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (!response.ok) {
        const remote = isObject(payload) && isObject(payload.error) ? payload.error : {}
        throw new ApiError(
          typeof remote.code === 'string' && remote.code !== '' ? remote.code : `http_${response.status}`,
          typeof remote.message === 'string' ? remote.message : '',
          isObject(remote.details) ? remote.details : {},
          response.status,
        )
      }
      if (!isObject(payload)) throw new ApiError('invalid_response', '')
      return payload
    }

    // -----------------------------------------------------------------------
    // Export
    // -----------------------------------------------------------------------

    /**
     * RFC 4180 cell. A text that starts with `= + - @` could run as a formula
     * in a spreadsheet, so it is prefixed with an apostrophe (numbers are
     * left alone: a negative count is just a number).
     */
    function csvCell(value) {
      let text = value === null || value === undefined ? '' : String(value)
      if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`
      if (/[",\r\n]/.test(text)) text = `"${text.replace(/"/g, '""')}"`
      return text
    }

    function toCsv(columns, rows) {
      return [
        columns.map(column => csvCell(column.label)).join(','),
        ...rows.map(row => columns.map(column => csvCell(column.value(row))).join(',')),
      ].join('\r\n')
    }

    /** The session detail of a stats payload, one row per session. */
    function statsCsv(data, t) {
      const sessions = Array.isArray(data?.sessions) ? data.sessions : []
      const labelOf = id => (Array.isArray(data?.byWorkspace) ? data.byWorkspace : []).find(row => row?.workspaceId === id)?.label ?? id ?? ''
      const columns = [
        { label: t('col.session'), value: row => row.id },
        { label: t('col.workspace'), value: row => labelOf(row.workspaceId) },
        { label: t('col.cwd'), value: row => row.cwd },
        { label: t('col.firstSeen'), value: row => (row.firstSeen ? new Date(row.firstSeen).toISOString() : '') },
        { label: t('col.lastSeen'), value: row => (row.lastSeen ? new Date(row.lastSeen).toISOString() : '') },
        { label: t('col.activeMs'), value: row => row.activeMs },
        { label: t('col.wallMs'), value: row => row.wallMs },
        { label: t('col.pressurePeak'), value: row => row.pressurePeak },
        { label: t('col.relayDue'), value: row => row.relayDue },
        { label: t('col.failovers'), value: row => row.failovers },
        { label: t('col.bootstrap'), value: row => (row.bootstrap === true ? 'true' : 'false') },
      ]
      // The byte-order mark makes desktop spreadsheets read the UTF-8 headers.
      return `\ufeff${toCsv(columns, sessions)}`
    }

    /**
     * Save `text` as a download. The anchor is attached inside the panel's
     * own root (never `document.body`), removed and the object URL released
     * shortly after the click — removing it synchronously can cancel the
     * download in some engines.
     */
    function download(filename, text, mime, host) {
      if (typeof Blob !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || typeof document === 'undefined') return false
      const blob = new Blob([text], { type: mime })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = filename
      anchor.rel = 'noopener'
      if (typeof anchor.setAttribute === 'function') anchor.setAttribute('hidden', '')
      const attached = host !== null && host !== undefined && typeof host.appendChild === 'function'
      if (attached) host.appendChild(anchor)
      try {
        anchor.click()
      } finally {
        const release = () => {
          if (attached && typeof host.removeChild === 'function') host.removeChild(anchor)
          URL.revokeObjectURL(url)
        }
        const timer = setTimeout(release, DOWNLOAD_RELEASE_MS)
        if (timer !== undefined && timer !== null && typeof timer.unref === 'function') timer.unref()
      }
      return true
    }

    function niceCeiling(value) {
      if (!Number.isFinite(value) || value <= 0) return 1
      if (value <= 5) return Math.ceil(value)
      const base = 10 ** Math.floor(Math.log10(value))
      const fraction = value / base
      return (fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10) * base
    }

    // -----------------------------------------------------------------------
    // Copy. `zh` and `en` always carry the same keys and the same named
    // `{placeholders}`; an unknown key is shown as the key itself by the
    // locale service, so a missing entry is visible in the page.
    // -----------------------------------------------------------------------

    const zh = {
      'panel.title': '会话接力',
      'panel.subtitle': '上下文接力守卫：阈值、工作区、复核方、Lead 指挥链与干活模型，以及交接统计',
      'tab.label': '页面',
      'tab.overview': '概览',
      'tab.stats': '统计',
      'tab.settings': '设置',
      'tab.ledger': '台账',
      'version.title': '插件版本',
      'toggle.enabled': '启用',
      'toggle.failed': '写入启用开关失败',
      'refresh.auto': '自动刷新',
      'refresh.off': '关闭',
      'refresh.5000': '5 秒',
      'refresh.15000': '15 秒',
      'refresh.30000': '30 秒',
      'refresh.60000': '60 秒',
      'refresh.custom': '每 {duration}',
      'refresh.hint': '「关闭」只在本次页面有效；其余间隔会保存为配置 ui.refreshMs',
      'refresh.saveFailed': '保存刷新间隔失败',

      'common.loading': '正在读取…',
      'common.refresh': '刷新',
      'common.refreshing': '刷新中…',
      'common.retry': '重试',
      'common.retryLoading': '正在重试…',
      'common.save': '保存',
      'common.saving': '保存中…',
      'common.working': '处理中…',
      'common.probing': '探测中…',
      'common.cancel': '取消',
      'common.copy': '复制',
      'common.copied': '已复制',
      'common.copyFailed': '复制失败：浏览器未授予剪贴板权限',
      'common.remove': '删除',
      'common.moveUp': '上移',
      'common.moveDown': '下移',
      'common.unknown': '未知',

      'status.enabled': '已启用',
      'status.disabled': '已停用',
      'status.enabledHint': '守卫、bootstrap 提权与故障转移生效',
      'status.disabledHint': '已停用：不注入、不提权、不切换；统计与工具仍然工作',
      'status.updatedAt': '更新于 {time}',
      'status.persistenceNative': '配置：原生',
      'status.persistenceNativeHint': '配置通过 profile 的 config editor 持久化（热生效）',
      'status.persistenceFile': '配置：文件回退',
      'status.persistenceFileHint': '原生配置不可用，已回退到插件数据目录中的 config.json（{reason}）',
      'state.failed': '读取状态失败',
      'state.stale': '刷新失败，以下为上次读到的数据',
      'error.network': '无法连接到会话接力插件服务，请确认插件已安装并启用',
      'error.notFoundHint': '（插件服务未注册该路由：请确认插件版本）',
      'error.unknown': '未知错误',

      'kpi.monitored': '监控会话',
      'kpi.monitoredHint': '近 24 小时活跃 {active} 个',
      'kpi.relayDue': '接力触发（硬线）',
      'kpi.relayDueHint': '历史峰值压力 {peak}',
      'kpi.handoffs': '累计交接',
      'kpi.handoffsHint': '来自 HANDOFF 文件扫描',
      'kpi.avgActive': '平均活跃时长',
      'kpi.avgActiveHint': '合计 {total}',
      'sessions.title': '最近会话',
      'sessions.count': '{n} 个',
      'sessions.empty': '还没有监控到任何会话',
      'events.title': '最近事件',
      'events.count': '{n} 条',
      'events.empty': '还没有事件',
      'overview.empty': '还没有任何接力数据',
      'overview.compactionGuard': '禁止压缩守卫',
      'overview.emptyHint': '在设置里确认至少有一条工作区规则命中你的项目目录，并保持「启用」打开；会话进入匹配的目录并达到硬线后，这里会出现统计。也可以点上方「回填历史」导入已有会话日志。',
      'session.activeTitle': '墙钟时长 {wall} · 最近活跃 {last}',
      'session.failoversShort': '切换 {n} 次',
      'session.peakBar': '峰值压力 {peak}，硬线 {hard}',
      'col.session': '会话',
      'col.workspace': '工作区',
      'col.workspaceId': '工作区 ID',
      'col.firstSeen': '首见',
      'col.lastSeen': '最近活跃',
      'col.active': '活跃时长',
      'col.wallMs': '墙钟时长 (ms)',
      'col.peak': '峰值压力 / 硬线',
      'col.relayDue': '触发次数',
      'col.failovers': '故障转移',
      'col.bootstrap': 'Bootstrap',
      'col.sessions': '会话数',
      'col.handoffs': '交接',
      'col.picks': '选定次数',
      'col.reviewer': '复核方',
      'col.cwd': '工作目录',
      'col.activeMs': '活跃时长 (ms)',
      'col.pressurePeak': '峰值压力 (token)',
      'col.time': '时间',
      'col.kind': '事件',
      'col.detail': '详情',
      'bootstrap.granted': '已提权',
      'bootstrap.seen': '仅日志',
      'bootstrap.seenHint': '只在会话日志中看到 bootstrap 标记，未据此提权',
      'kind.relay_due': '接力触发',
      'kind.bootstrap_grant': '提权',
      'kind.workspace_grant': '工作区提权',
      'kind.bootstrap_seen': 'bootstrap（日志）',
      'kind.failover': '故障转移',
      'kind.failover_scheduled': '等待额度恢复',
      'kind.failover_resume': '切换后续跑',
      'kind.reviewer_pick': '选定复核方',
      'kind.handoff_seen': '交接记录',
      'kind.decision_nudge': '决策催办',
      'kind.route_switch': '路由切换',
      'kind.compaction_blocked': '拦截压缩',
      'kind.compaction_guard': '拦截守卫',
      'event.relayDue': '压力 {pressure} ≥ 硬线 {hard}',
      'event.relayDueEmergency': '压力 {pressure} ≥ 紧急线（硬线 {hard}）',
      'event.bootstrapGrant': '已授予完全访问：{handoff} · 复核 {reviewer} · 结论 {verdict}',
      'event.workspaceGrant': '按工作区规则「{rule}」自动授予完全访问',
      'event.bootstrapSeen': '日志中出现 bootstrap 标记（仅记录，不推断提权）',
      'event.failover': '路由 {from} → {to}（{code}）',
      'event.failoverScheduled': '全部候选限额打满，已订时 {at} 切到 {route}（{code}）',
      'event.failoverResume': '切换后已自动继续：{route}（{trigger}）',
      'event.routeSwitch': '路由 {from} → {to}（{source}）',
      'event.routeSwitchRefused': '请求切到 {to} 被拒绝：{refused}',
      'event.routeSwitchSkipped': '路由 {from} → {to}（{source}；跳过已知关闭的 {routes}）',
      'routeSource.auto': '首个 step 自动选择',
      'routeSource.tool': 'relay_route',
      'routeTrigger.first-step': '首个 step 自动选择',
      'routeTrigger.route-off-chain': '运行中会话的路由已不在链内，自动移到',
      'routeTrigger.route-closed': '运行中会话的路由已知限额关闭，自动移到',
      'routeTrigger.route-unknown': '运行中会话的当前路由不可知，按策略选到',
      'routeRefused.locked': 'lock 只放行锁定的候选',
      'routeRefused.not-in-chain': '不在 Lead 链内',
      'routeRefused.effort': 'effort 与配置不一致',
      'routeRefused.unregistered': 'provider 未注册',
      'resumeTrigger.idle': '失败回合结束后',
      'resumeTrigger.created': '会话重新打开时',
      'resumeTrigger.mount': '插件重新加载时',
      'resumeTrigger.timer': '额度恢复订时到点',
      'event.reviewerPick': '选定复核方 {route}（策略 {strategy}）',
      'event.handoffSeen': '交接文件 {handoff}',
      'event.decisionNudge': '第 {turn} 回合未向用户提出决策，已催办',
      'event.compactionBlocked': '{trigger}压缩已拦截（{method}），后端阈值 {threshold}，上下文 {pressure} tokens 完整保留，到线后 handoff',
      'event.compactionGuardLost': '禁止压缩拦截器丢失（{reason}），自愈将自动重接',
      'event.compactionGuardFailed': '禁止压缩拦截器未能就位（{reason}），下一步自动重试',
      'event.compactionGuardArmed': '禁止压缩拦截器已就位（{trigger}）',
      'compactionTrigger.pressure': '步间压力',
      'compactionTrigger.context-overflow': '溢出恢复',
      'compactionTrigger.model-switch': '模型切换',
      'compactionTrigger.region': '压缩区间',
      'compactionMethod.compactIfNeeded': '公开入口',
      'compactionMethod.compactPressure': '模型切换入口',
      'compactionMethod.compactRegion': '压缩汇点',
      'compactionUnverified': '（未实测，fail-closed）',
      'event.session': '会话 {id}',
      'event.originBackfill': '回填',

      'backfill.title': '历史回填',
      'backfill.never': '尚未回填',
      'backfill.running': '回填进行中…',
      'backfill.lastRun': '上次 {time} · 扫描 {files}/{seen} 个文件 · 导入 {events} 条事件',
      'backfill.autoOn': '自动：每 {minutes} 分钟（下次 {next}）',
      'backfill.autoOnce': '自动：启动后执行一次',
      'backfill.autoOff': '自动回填已关闭',
      'backfill.run': '回填历史',
      'backfill.done': '回填完成：扫描 {files} 个文件，导入 {events} 条事件',
      'backfill.busy': '回填正在进行中，请稍候',
      'backfill.notStarted': '回填未启动：{reason}',
      'backfill.failed': '回填失败',

      'stats.range': '统计范围',
      'range.24h': '24 小时',
      'range.7d': '7 天',
      'range.30d': '30 天',
      'range.all': '全部',
      'stats.export': '导出',
      'stats.exportCsv': '导出 CSV',
      'stats.exportJson': '导出 JSON',
      'stats.exported': '已导出 {name}',
      'stats.exportFailed': '导出失败：当前环境不支持下载',
      'stats.failed': '读取统计失败',
      'stats.generatedAt': '生成于 {time}',
      'stats.chartTitle': '按日：接力触发 / 交接',
      'stats.chartEmpty': '该范围内没有接力触发或交接记录',
      'stats.chartTip': '{date} · 接力触发 {relayDue} · 交接 {handoffs}',
      'stats.legend.relayDue': '接力触发',
      'stats.legend.handoffs': '交接',
      'stats.byWorkspace': '按工作区',
      'stats.byReviewer': '按复核方',
      'stats.sessions': '会话明细',
      'stats.tableEmpty': '该范围内没有数据',

      'settings.unavailable': '读取配置失败',
      'settings.general': '常规',
      'settings.enabledTitle': '启用会话接力',
      'settings.injectTitle': '达到硬线时注入接力提醒',
      'settings.injectHint': '关闭后守卫只记录统计，不再向会话注入接力指令',
      'settings.thresholds': '阈值（token）',
      'settings.thresholdsHint': '必须满足 软线 < 硬线 < 紧急线。拖动滑杆时相邻的线会自动让位；直接输入的数字由行内提示校验，保存时主机还会再校验一次。',
      'threshold.soft': '软线',
      'threshold.hard': '硬线',
      'threshold.emergency': '紧急线',
      'threshold.presets': '预设',
      'threshold.preset.default': '默认 430k / 450k / 480k',
      'threshold.preset.early': '提前 380k / 400k / 430k',
      'threshold.preset.late': '延后 560k / 600k / 640k',
      'threshold.hint': '整数，{min} – {max}，步长 {step}',
      'threshold.empty': '未填写',
      'threshold.sliderLabel': '{name}滑杆',
      'threshold.ratioOfWindow': '占窗口 {percent}',
      'threshold.contextWindow': '上下文窗口（token）',
      'threshold.contextWindowHint': '只用于计算占比提示，不会保存',
      'threshold.contextWindowValue': '窗口 {value}',
      'threshold.ratioLabel': '阈值在上下文窗口中的位置：软线 {soft}，硬线 {hard}，紧急线 {emergency}',
      'threshold.ratioSummary': '占上下文窗口：软线 {soft} · 硬线 {hard} · 紧急线 {emergency}',
      'threshold.ratioWarn': '硬线 {hard} 已超过上下文窗口（{window}）的 90%：到达硬线前上下文可能已经溢出，建议调低。',
      'unit.tokens': 'token',
      'settings.workspaces': '工作区规则',
      'settings.workspacesHint': '按顺序匹配会话的工作目录，第一条命中的规则生效。「路径前缀」匹配绝对路径（含子目录）；「项目标记」从工作目录向上查找 project.yaml 的 project.id。',
      'settings.workspaceMatch': '匹配方式',
      'settings.matchPath': '路径前缀',
      'settings.matchProjectId': '项目标记',
      'settings.path': '绝对路径',
      'settings.pathHint': '目录及其子目录下的会话都会命中',
      'settings.projectId': 'project.id',
      'settings.projectIdHint': 'project.yaml 中 project.id 的值',
      'settings.label': '显示名称',
      'settings.labelPlaceholder': '可选',
      'settings.fullAccessTitle': '完全权限（宿主授权文件）',
      'settings.fullAccessHint': '只有路径恰好列在授权文件中的路径规则，才会在 step 开始时把命中的非子代理会话切到 danger-full-access。文件默认位于 ~/.dsh/session-relay/full-access.json（或 $DSH_HOME/session-relay/full-access.json），只能由你在宿主侧维护，本页和 HTTP 配置都不能修改它。',
      'settings.fullAccessFile': '授权文件：',
      'settings.fullAccessFileExample': '{\n  "version": 1,\n  "paths": ["/absolute/path/to/trusted"]\n}',
      'settings.fullAccessMissing': '文件不存在：当前没有任何规则被授权。',
      'settings.fullAccessInvalid': '文件不可用（{code}）：内容被忽略，当前没有任何规则被授权。',
      'settings.fullAccessUnknown': '授权状态尚未加载。',
      'settings.fullAccessPaths': '已授权路径（{n}）',
      'settings.fullAccessHidden': '另有 {n} 条路径没有匹配任何已配置的路径规则，未在此显示。',
      'settings.fullAccessRuleOn': '已授权',
      'settings.fullAccessRuleOff': '未授权',
      'settings.fullAccessRuleProject': '项目标记规则不可授权',
      'settings.fullAccessRuleProjectHint': '项目标记来自工作区可写的 project.yaml，不能作为完全权限的授权凭据；请改用路径规则。',
      'settings.fullAccessActive': '有 {n} 条规则已获完全权限：命中它们的会话会在 step 开始时切到 danger-full-access，且已授予的不会回滚；只对可信目录启用。',
      'settings.fullAccessSessionGuard': '工作目录包含授权文件的会话不会被提权；文件须由你创建，属主为当前用户，group/other 无权限（0600；owner-only 的 0400/0700 也可）。',
      'settings.workspacesEmpty': '还没有工作区规则：没有规则时不会有会话被监控。',
      'settings.addPath': '添加路径规则',
      'settings.addProject': '添加项目标记规则',
      'settings.addSeen': '从最近会话添加',
      'settings.pickSeen': '选择一个尚未命中的目录…',
      'settings.noSeen': '没有未命中的最近工作区',
      'settings.seenTitle': '最近会话的工作目录（{n}）',
      'settings.seenMatched': '命中 {label}',
      'settings.seenUnmatched': '未命中',
      'settings.issueAt': '{field}：{message}',
      'settings.rangeHint': '{min} – {max} 的整数',
      'settings.reviewers': '复核方候选',
      'settings.reviewersHint': '按顺序列出候选。lead 通过 relay_reviewers 工具选定其中之一来创建复核子代理；这里不会发起任何真实调用。',
      'reviewers.enforceTitle': '链外复核方拒绝提权',
      'reviewers.enforceHint': '审批门禁只接受当前链中已启用的候选：审批记录或回执终审块里的 reviewer 是链外 / 已禁用模型时，下一会话不自动提权，须用链内候选重新复核；关闭后退回只校验字节绑定',
      'reviewers.strategy': '选择策略',
      'reviewers.strategyFirstAvailable': '任意已注册（自动探测）',
      'reviewers.strategyPriority': '固定优先级',
      'reviewers.strategyHint': '自动探测按顺序取第一个已启用且模型目录已登记的候选；固定优先级直接取第一个已启用的候选，不读取目录。',
      'reviewers.effort': 'effort',
      'reviewers.effortHint': '写入接力指令与 relay_reviewers 的建议档位',
      'effort.off': 'off',
      'effort.low': 'low',
      'effort.medium': 'medium',
      'effort.high': 'high',
      'effort.max': 'max',
      'reviewers.semantics': '「探测」只查询模型目录：目录已登记仅表示 provider 目录里有该模型，不代表额度或凭据可用，也没有发起过真实请求。',
      'reviewers.probeUsesSaved': '当前列表有未保存的修改：探测按这份列表查询目录，但 relay_reviewers 仍只读取已保存配置，保存后才生效。',
      'reviewers.enabledLabel': '启用候选 {name}',
      'reviewers.rank': '第 {n} 顺位',
      'reviewers.rankHint': '在已启用候选中的顺序',
      'reviewers.disabledTag': '已禁用',
      'reviewers.notProbed': '未探测',
      'reviewers.listed': '目录已登记',
      'reviewers.listedHint': '模型目录里有该模型；额度与凭据未验证',
      'reviewers.notListed': '目录未见',
      'reviewers.providerError': '无法读取该 provider 的模型目录',
      'reviewers.modelMissing': 'provider 目录里没有该模型',
      'reviewers.effortUnsupported': '目录不含该 effort',
      'reviewers.effortUnsupportedHint': '目录声明的档位：{efforts}',
      'reviewers.effortsDeclared': '目录声明的档位：{efforts}',
      'reviewers.probe': '探测',
      'reviewers.probeHint': '查询各 provider 的模型目录（主机缓存 60 秒）',
      'reviewers.probedAt': '探测于 {time}',
      'reviewers.probedDraftAt': '探测于 {time}（当前列表，含未保存修改）',
      'reviewers.probeFailed': '探测失败：{message}',
      'reviewers.provider': 'provider',
      'reviewers.model': 'model',
      'reviewers.label': '显示名称',
      'reviewers.labelPlaceholder': '可选，默认 provider / model',
      'reviewers.addCustom': '添加候选',
      'settings.lead': 'Lead 指挥链',
      'settings.leadHint': '按顺序列出 lead 的候选路由与各自的思考强度。这张卡片同时决定 relay_route 的白名单、故障转移顺序与 relay_status 的判定；relay_lead 会返回当前策略会选中的路由。',
      'lead.strategy': '选择方式',
      'lead.strategyInherit': '继承（不干预）',
      'lead.strategyLock': '锁定首个候选',
      'lead.strategyAvailability': '按可用性顺序',
      'lead.strategyRoundRobin': '按会话轮询',
      'lead.strategyHint': '继承：插件不选，会话保持启动时的模型；锁定：匹配会话首个 step 固定到第一个启用候选，relay_route 拒绝切到其他候选；可用性：按顺序取第一个模型目录可见的候选；轮询：按会话轮转候选，把负载分散到不同账号。',
      'lead.autoFailoverTitle': '额度耗尽自动切换',
      'lead.autoFailoverHint': '路由失败（额度 / 限流 / 鉴权 / 传输 / 5xx）时按候选顺序切到下一个可用路由（链尾回到链首）并自动继续；全部限额打满时订时到最早恢复的账号自动切回。与「高级」里的「路由失败时自动切换」是同一个开关',
      'lead.semantics': '「目录可见」只表示 provider 模型目录登记了该模型；额度、凭据与思考档均未探测。lead 负责拆解、指挥、验收、收口，不包办主力实现。',
      'lead.enabledLabel': '启用候选 {name}',
      'lead.rank': '第 {n} 顺位',
      'lead.rankHint': '在已启用候选中的顺序（也是故障转移顺序）',
      'lead.effort': '思考强度',
      'lead.effortFor': '候选 {name} 的思考强度',
      'lead.addLead': '添加 lead 候选',
      'lead.addWorker': '添加 worker 候选',
      'settings.worker': '干活模型（Worker）',
      'settings.workerHint': 'lead 把主力实现交给这个子代理，自己只做拆解、指挥、验收与收口。这里只写配置；relay_worker(action=pick) 会按顺序返回第一个目录可见的账号。',
      'lead.workerEnabled': '启用干活模型',
      'lead.workerEnabledHint': '开启后 relay_due 与 relay_status 会给出干活模型；关闭则 lead 自己实现。',
      'lead.workerEffort': 'worker 思考强度',
      'lead.workerEffortHint': '写入 relay_due 与 relay_worker 的建议档位',
      'lead.workerSemantics': '按顺序取第一个目录可见的账号（GLM A 优先，GLM B 备用）；只表示模型目录已登记，不代表额度或凭据可用。',
      'lead.probe': '探测',
      'lead.probeHint': '查询各 provider 的模型目录（主机缓存 60 秒）',
      'lead.probedAt': '探测于 {time}',
      'lead.probedDraftAt': '探测于 {time}（当前列表，含未保存修改）',
      'lead.probeFailed': '探测失败：{message}',
      'lead.probeUsesSaved': '当前列表有未保存的修改：探测按这份列表查询目录，但 relay_lead / relay_route 仍只读取已保存配置，保存后才生效。',
      'lead.workerProbeUsesSaved': '当前列表有未保存的修改：探测按这份列表查询目录，但 relay_worker 仍只读取已保存配置，保存后才生效。',
      'settings.advanced': '高级',
      'settings.advancedHint': '这些选项保留原有守卫行为，一般无需修改。',
      'settings.autoFullAccessTitle': 'bootstrap 自动授予完全访问',
      'settings.autoFullAccessHint': '仅当 handoff 文件与审批记录的 sha256 校验通过时提权；手写标记不会提权',
      'settings.autoFailoverTitle': '路由失败时自动切换',
      'settings.autoFailoverHint': '请求路由出错时按 A → B → C（链尾回到 A）切换，全部限额打满时订时等待最早恢复；非路由错误不切换',
      'settings.maxFailovers': '最多切换次数',
      'settings.maxFailoversHint': '每个会话允许的故障转移上限',
      'settings.excludeSubagentsTitle': '子代理不参与接力',
      'settings.excludeSubagentsHint': '子代理会话既不注入也不切换',
      'settings.autoBackfillTitle': '自动回填历史会话',
      'settings.autoBackfillHint': '启动 30 秒后首次回填，之后按重扫间隔增量执行',
      'settings.decisionTitle': '工作区决策交互约束',
      'settings.decisionHint': '命中工作区的会话每回合首步注入约束：需拍板事项必须调用 ask_user_question 给选项',
      'settings.decisionEnforceTitle': '回合末催办（decision gate）',
      'settings.decisionEnforceHint': '回合末检查终态：未以「已完成，无需决策」收尾时催办一次；关闭后仅注入规则，不催办',
      'settings.compactionTitle': '禁止上下文压缩（只允许 handoff）',
      'settings.compactionHint': '命中工作区的会话不再自动压缩：DSH 的步间压力 / 模型切换 / 溢出恢复三条压缩路径全部拦下，完整上下文保留到接力线并写 handoff；手动 /compact 仍可用；每次拦截记入台账',
      'settings.rescanMinutes': '重扫间隔（分钟）',
      'settings.rescanHint': '0 表示只在启动后回填一次',
      'settings.retentionDays': '保留天数',
      'settings.retentionHint': '事件台账与会话索引的保留期',
      'settings.maxSessions': '会话索引上限',
      'settings.maxSessionsHint': '超出后按最近活跃时间淘汰',

      'update.title': '版本与更新',
      'update.hint': '只读检查：仅在点击按钮时向 api.github.com 请求本仓库的最新 Release；不会下载、安装或修改任何内容。',
      'update.current': '当前版本',
      'update.check': '检查更新',
      'update.checkAgain': '再次检查',
      'update.checking': '检查中…',
      'update.latest': '已是最新版本 v{version}',
      'update.available': '发现新版本 v{latest}（当前 v{current}）',
      'update.open': '打开 Release',
      'update.checkedAt': '检查于 {time}',
      'update.cached': '缓存结果',
      'update.rateLimited': 'GitHub 的匿名限额已用尽（每小时 60 次），请稍后再试',
      'update.noRelease': '仓库还没有已发布的版本',
      'update.network': '无法连接 GitHub，请检查网络后重试',
      'update.timeout': 'GitHub 响应超时，请稍后重试',
      'update.refused': 'GitHub 拒绝了检查请求，请稍后重试',
      'update.badResponse': 'GitHub 返回了无法识别的响应',
      'update.unavailable': '当前运行时不支持联网检查',
      'update.failed': '检查失败：{message}',
      'update.privacy': '这是插件唯一的联网功能：请求不带凭据、Cookie 或会话数据，也不会自动重试。',

      'save.barLabel': '配置保存',
      'save.dirty': '有未保存的更改',
      'save.pristine': '与已保存的配置一致',
      'save.clean': '所有更改均已保存',
      'save.ok': '已保存并生效',
      'save.failed': '保存失败：草稿已保留',
      'save.invalid': '有 {n} 处需要修正，尚未保存',
      'save.invalidDetail': '共 {n} 处，见各行内提示',
      'save.discard': '放弃更改',
      'save.reset': '恢复默认',
      'save.resetTitle': '恢复默认配置？',
      'save.resetBody': '工作区、阈值、复核方与高级选项都会回到内置默认值，当前未保存的更改也会丢失。统计数据不受影响。',
      'save.resetConfirm': '恢复默认',
      'save.resetOk': '已恢复默认配置',
      'save.resetFailed': '恢复默认失败',
      'save.persistedNative': '已写入 profile 配置（原生 config editor）',
      'save.persistedFile': '已写入插件数据目录的 config.json（文件回退）',

      'ledger.handoffs': '交接文件台账',
      'ledger.handoffsEmpty': '没有扫描到 HANDOFF 文件',
      'ledger.scanMeta': '扫描 {roots} 个根目录 · {dirs} 个目录 · {entries} 个条目 · {time}',
      'ledger.truncated': '已截断',
      'ledger.file': '交接文件',
      'ledger.copyPath': '复制相对路径',
      'ledger.copySha': '复制 sha256',
      'ledger.reviewer': '审批人',
      'ledger.noApproval': '无审批记录',
      'ledger.verdict': '结论',
      'ledger.shaPartial': '部分哈希',
      'ledger.shaMismatch': 'sha 与审批记录不一致',
      'ledger.approvedAt': '审批时间',
      'ledger.approvedRecord': '取自审批记录',
      'ledger.fileModified': '文件修改于 {time}',
      'ledger.oldSession': '旧会话',
      'ledger.events': '事件台账',
      'ledger.eventsCount': '最近 {n} 条',
      'ledger.eventsEmpty': '没有符合条件的事件',
      'ledger.loadFailed': '读取台账失败',
      'ledger.filter': '事件类型',
      'ledger.allKinds': '全部类型',

      'v.required': '必填',
      'v.integer': '必须是整数',
      'v.range': '需在 {min} – {max} 之间',
      'v.step': '必须是 {step} 的倍数',
      'v.softBelowHard': '软线必须低于硬线',
      'v.hardBelowEmergency': '硬线必须低于紧急线',
      'v.tooMany': '最多 {max} 项',
      'v.absolutePath': '必须是绝对路径',
      'v.duplicate': '与另一条重复',
      'v.pattern': '格式不正确（需匹配 {pattern}）',
      'v.tooLong': '最多 {max} 个字符',
      'v.enum': '必须是：{values}',
      'v.atLeastOne': '至少需要一个候选',
      'v.noneEnabled': '至少启用一个候选',

      'duration.zero': '0 秒',
      'duration.seconds': '{n} 秒',
      'duration.minutes': '{n} 分钟',
      'duration.hours': '{h} 小时',
      'duration.hoursMinutes': '{h} 小时 {m} 分',
      'duration.days': '{d} 天',
      'duration.daysHours': '{d} 天 {h} 小时',
    }

    const en = {
      'panel.title': 'Session Relay',
      'panel.subtitle': 'Context relay guard: thresholds, workspaces, reviewer candidates, the lead command chain and the worker model, plus handoff statistics',
      'tab.label': 'Sections',
      'tab.overview': 'Overview',
      'tab.stats': 'Statistics',
      'tab.settings': 'Settings',
      'tab.ledger': 'Ledger',
      'version.title': 'Plugin version',
      'toggle.enabled': 'Enabled',
      'toggle.failed': 'Could not write the enabled switch',
      'refresh.auto': 'Auto refresh',
      'refresh.off': 'Off',
      'refresh.5000': '5 s',
      'refresh.15000': '15 s',
      'refresh.30000': '30 s',
      'refresh.60000': '60 s',
      'refresh.custom': 'Every {duration}',
      'refresh.hint': '"Off" lasts for this page only; the other intervals are saved as ui.refreshMs',
      'refresh.saveFailed': 'Could not save the refresh interval',

      'common.loading': 'Loading…',
      'common.refresh': 'Refresh',
      'common.refreshing': 'Refreshing…',
      'common.retry': 'Retry',
      'common.retryLoading': 'Retrying…',
      'common.save': 'Save',
      'common.saving': 'Saving…',
      'common.working': 'Working…',
      'common.probing': 'Probing…',
      'common.cancel': 'Cancel',
      'common.copy': 'Copy',
      'common.copied': 'Copied',
      'common.copyFailed': 'Copy failed: the browser did not grant clipboard access',
      'common.remove': 'Remove',
      'common.moveUp': 'Move up',
      'common.moveDown': 'Move down',
      'common.unknown': 'unknown',

      'status.enabled': 'Enabled',
      'status.disabled': 'Disabled',
      'status.enabledHint': 'Guard, bootstrap grant and failover are active',
      'status.disabledHint': 'Disabled: no injection, grant or failover; statistics and tools keep working',
      'status.updatedAt': 'Updated {time}',
      'status.persistenceNative': 'Config: native',
      'status.persistenceNativeHint': 'Saved through the profile config editor (hot reload)',
      'status.persistenceFile': 'Config: file fallback',
      'status.persistenceFileHint': 'Native config unavailable; saved to config.json in the plugin data directory ({reason})',
      'state.failed': 'Could not read the state',
      'state.stale': 'Refresh failed; the data below is from the last successful read',
      'error.network': 'The session-relay plugin service is unreachable. Check that the plugin is installed and enabled',
      'error.notFoundHint': '(the plugin service does not expose this route: check the plugin version)',
      'error.unknown': 'Unknown error',

      'kpi.monitored': 'Monitored sessions',
      'kpi.monitoredHint': '{active} active in the last 24 h',
      'kpi.relayDue': 'Relay due (hard line)',
      'kpi.relayDueHint': 'Peak pressure {peak}',
      'kpi.handoffs': 'Handoffs',
      'kpi.handoffsHint': 'From the HANDOFF file scan',
      'kpi.avgActive': 'Avg active time',
      'kpi.avgActiveHint': '{total} in total',
      'sessions.title': 'Recent sessions',
      'sessions.count': '{n}',
      'sessions.empty': 'No session has been monitored yet',
      'events.title': 'Recent events',
      'events.count': '{n}',
      'events.empty': 'No events yet',
      'overview.empty': 'No relay data yet',
      'overview.compactionGuard': 'No-compaction guard',
      'overview.emptyHint': 'In Settings, make sure a workspace rule matches your project directory and "Enabled" is on. Once a session in a matching directory reaches the hard line, statistics appear here. "Backfill history" imports existing session logs.',
      'session.activeTitle': 'Wall time {wall} · last active {last}',
      'session.failoversShort': '{n} failovers',
      'session.peakBar': 'Peak pressure {peak}, hard line {hard}',
      'col.session': 'Session',
      'col.workspace': 'Workspace',
      'col.workspaceId': 'Workspace ID',
      'col.firstSeen': 'First seen',
      'col.lastSeen': 'Last active',
      'col.active': 'Active time',
      'col.wallMs': 'Wall time (ms)',
      'col.peak': 'Peak / hard line',
      'col.relayDue': 'Relay due',
      'col.failovers': 'Failovers',
      'col.bootstrap': 'Bootstrap',
      'col.sessions': 'Sessions',
      'col.handoffs': 'Handoffs',
      'col.picks': 'Picks',
      'col.reviewer': 'Reviewer',
      'col.cwd': 'Working directory',
      'col.activeMs': 'Active time (ms)',
      'col.pressurePeak': 'Peak pressure (tokens)',
      'col.time': 'Time',
      'col.kind': 'Event',
      'col.detail': 'Detail',
      'bootstrap.granted': 'Granted',
      'bootstrap.seen': 'Log only',
      'bootstrap.seenHint': 'The bootstrap marker was only seen in the session log; nothing was granted from it',
      'kind.relay_due': 'Relay due',
      'kind.bootstrap_grant': 'Grant',
      'kind.workspace_grant': 'Workspace grant',
      'kind.bootstrap_seen': 'Bootstrap (log)',
      'kind.failover': 'Failover',
      'kind.failover_scheduled': 'Quota wait scheduled',
      'kind.failover_resume': 'Failover resume',
      'kind.reviewer_pick': 'Reviewer pick',
      'kind.handoff_seen': 'Handoff',
      'kind.decision_nudge': 'Decision nudge',
      'kind.route_switch': 'Route switch',
      'kind.compaction_blocked': 'Compaction blocked',
      'kind.compaction_guard': 'Compaction guard',
      'event.relayDue': 'Pressure {pressure} ≥ hard line {hard}',
      'event.relayDueEmergency': 'Pressure {pressure} ≥ emergency line (hard line {hard})',
      'event.bootstrapGrant': 'Full access granted: {handoff} · reviewer {reviewer} · verdict {verdict}',
      'event.workspaceGrant': 'Full access granted by workspace rule "{rule}"',
      'event.bootstrapSeen': 'Bootstrap marker found in the log (recorded only, no grant inferred)',
      'event.failover': 'Route {from} → {to} ({code})',
      'event.failoverScheduled': 'Every candidate is out of quota; scheduled to switch to {route} at {at} ({code})',
      'event.failoverResume': 'Resumed after the switch: {route} ({trigger})',
      'event.routeSwitch': 'Route {from} → {to} ({source})',
      'event.routeSwitchRefused': 'Switch to {to} refused: {refused}',
      'event.routeSwitchSkipped': 'Route {from} → {to} ({source}; known-closed {routes} skipped)',
      'routeSource.auto': 'first-step selection',
      'routeSource.tool': 'relay_route',
      'routeTrigger.first-step': 'first-step selection',
      'routeTrigger.route-off-chain': "running session's route left the chain — moved to",
      'routeTrigger.route-closed': "running session's route is known closed — moved to",
      'routeTrigger.route-unknown': "running session's route unknown — selected",
      'routeRefused.locked': 'lock accepts only the pinned candidate',
      'routeRefused.not-in-chain': 'not in the lead chain',
      'routeRefused.effort': 'effort differs from the configured one',
      'routeRefused.unregistered': 'provider not registered',
      'resumeTrigger.idle': 'once the failed turn closed',
      'resumeTrigger.created': 'when the session was reopened',
      'resumeTrigger.mount': 'when the plugin reloaded',
      'resumeTrigger.timer': 'when the quota window reopened',
      'event.reviewerPick': 'Reviewer picked: {route} (strategy {strategy})',
      'event.handoffSeen': 'Handoff {handoff}',
      'event.decisionNudge': 'Turn {turn} ended without a user decision; nudge sent',
      'event.compactionBlocked': '{trigger} compaction turned away ({method}) against the backend line {threshold}; the {pressure}-token context stays whole for the handoff',
      'event.compactionGuardLost': 'No-compaction interceptor lost ({reason}); self-heal will re-arm it',
      'event.compactionGuardFailed': 'No-compaction interceptor not armed ({reason}); retrying on the next step',
      'event.compactionGuardArmed': 'No-compaction interceptor armed ({trigger})',
      'compactionTrigger.pressure': 'Step-boundary pressure',
      'compactionTrigger.context-overflow': 'Overflow recovery',
      'compactionTrigger.model-switch': 'Model-switch',
      'compactionTrigger.region': 'Compaction region',
      'compactionMethod.compactIfNeeded': 'public seam',
      'compactionMethod.compactPressure': 'model-switch seam',
      'compactionMethod.compactRegion': 'compaction sink',
      'compactionUnverified': ' (not measured; failed closed)',
      'event.session': 'session {id}',
      'event.originBackfill': 'backfill',

      'backfill.title': 'History backfill',
      'backfill.never': 'Not backfilled yet',
      'backfill.running': 'Backfill running…',
      'backfill.lastRun': 'Last {time} · scanned {files}/{seen} files · imported {events} events',
      'backfill.autoOn': 'Automatic: every {minutes} min (next {next})',
      'backfill.autoOnce': 'Automatic: once after start',
      'backfill.autoOff': 'Automatic backfill is off',
      'backfill.run': 'Backfill history',
      'backfill.done': 'Backfill finished: scanned {files} files, imported {events} events',
      'backfill.busy': 'A backfill is already running',
      'backfill.notStarted': 'Backfill did not start: {reason}',
      'backfill.failed': 'Backfill failed',

      'stats.range': 'Statistics range',
      'range.24h': '24 hours',
      'range.7d': '7 days',
      'range.30d': '30 days',
      'range.all': 'All time',
      'stats.export': 'Export',
      'stats.exportCsv': 'Export CSV',
      'stats.exportJson': 'Export JSON',
      'stats.exported': 'Exported {name}',
      'stats.exportFailed': 'Export failed: downloads are not supported here',
      'stats.failed': 'Could not read the statistics',
      'stats.generatedAt': 'Generated {time}',
      'stats.chartTitle': 'By day: relay due / handoffs',
      'stats.chartEmpty': 'No relay due or handoff in this range',
      'stats.chartTip': '{date} · relay due {relayDue} · handoffs {handoffs}',
      'stats.legend.relayDue': 'Relay due',
      'stats.legend.handoffs': 'Handoffs',
      'stats.byWorkspace': 'By workspace',
      'stats.byReviewer': 'By reviewer',
      'stats.sessions': 'Session details',
      'stats.tableEmpty': 'No data in this range',

      'settings.unavailable': 'Could not read the configuration',
      'settings.general': 'General',
      'settings.enabledTitle': 'Enable session relay',
      'settings.injectTitle': 'Inject the relay notice at the hard line',
      'settings.injectHint': 'When off, the guard only records statistics and injects nothing',
      'settings.thresholds': 'Thresholds (tokens)',
      'settings.thresholdsHint': 'Soft < hard < emergency is required. Dragging a slider moves its neighbours out of the way; typed numbers are checked inline and the host validates again on save.',
      'threshold.soft': 'Soft',
      'threshold.hard': 'Hard',
      'threshold.emergency': 'Emergency',
      'threshold.presets': 'Presets',
      'threshold.preset.default': 'Default 430k / 450k / 480k',
      'threshold.preset.early': 'Earlier 380k / 400k / 430k',
      'threshold.preset.late': 'Later 560k / 600k / 640k',
      'threshold.hint': 'Integer, {min} – {max}, steps of {step}',
      'threshold.empty': 'Not set',
      'threshold.sliderLabel': '{name} slider',
      'threshold.ratioOfWindow': '{percent} of the window',
      'threshold.contextWindow': 'Context window (tokens)',
      'threshold.contextWindowHint': 'Only for the ratio hints; never saved',
      'threshold.contextWindowValue': 'window {value}',
      'threshold.ratioLabel': 'Thresholds inside the context window: soft {soft}, hard {hard}, emergency {emergency}',
      'threshold.ratioSummary': 'Share of the context window: soft {soft} · hard {hard} · emergency {emergency}',
      'threshold.ratioWarn': 'The hard line {hard} is above 90% of the context window ({window}): the context may overflow before the relay fires. Lower the thresholds.',
      'unit.tokens': 'tokens',
      'settings.workspaces': 'Workspace rules',
      'settings.workspacesHint': 'Session working directories are matched in order and the first hit wins. "Path prefix" matches an absolute path (subdirectories included); "Project id" walks up from the directory to find project.yaml and compares project.id.',
      'settings.workspaceMatch': 'Match',
      'settings.matchPath': 'Path prefix',
      'settings.matchProjectId': 'Project id',
      'settings.path': 'Absolute path',
      'settings.pathHint': 'Sessions in this directory and below match',
      'settings.projectId': 'project.id',
      'settings.projectIdHint': 'Value of project.id in project.yaml',
      'settings.label': 'Label',
      'settings.labelPlaceholder': 'Optional',
      'settings.fullAccessTitle': 'Full access (host authorization file)',
      'settings.fullAccessHint': 'Only a path rule whose path is listed exactly in the authorization file lifts a matching non-subagent session to danger-full-access when its step starts. The file defaults to ~/.dsh/session-relay/full-access.json (or $DSH_HOME/session-relay/full-access.json); only you can maintain it on the host side, and neither this page nor the HTTP config can modify it.',
      'settings.fullAccessFile': 'Authorization file: ',
      'settings.fullAccessFileExample': '{\n  "version": 1,\n  "paths": ["/absolute/path/to/trusted"]\n}',
      'settings.fullAccessMissing': 'The file does not exist: no rule is authorized.',
      'settings.fullAccessInvalid': 'The file is unusable ({code}): its content is ignored and no rule is authorized.',
      'settings.fullAccessUnknown': 'The authorization state has not loaded yet.',
      'settings.fullAccessPaths': 'Authorized paths ({n})',
      'settings.fullAccessHidden': '{n} more path(s) match no configured path rule and are not shown here.',
      'settings.fullAccessRuleOn': 'Authorized',
      'settings.fullAccessRuleOff': 'Not authorized',
      'settings.fullAccessRuleProject': 'Project rules cannot be authorized',
      'settings.fullAccessRuleProjectHint': 'A project id comes from a project.yaml inside the workspace, so it cannot authorize full access; use a path rule instead.',
      'settings.fullAccessActive': '{n} rule(s) have full access: matching sessions switch to danger-full-access when their step starts, and a granted session is not rolled back; trusted directories only.',
      'settings.fullAccessSessionGuard': 'A session whose working directory contains the authorization file is never lifted. The file must be created by you, owned by the current user, with no group/other access (mode 0600; owner-only 0400/0700 are accepted too).',
      'settings.workspacesEmpty': 'No workspace rule yet: without a rule no session is monitored.',
      'settings.addPath': 'Add path rule',
      'settings.addProject': 'Add project-id rule',
      'settings.addSeen': 'Add from recent sessions',
      'settings.pickSeen': 'Pick a directory that does not match yet…',
      'settings.noSeen': 'No unmatched recent workspace',
      'settings.seenTitle': 'Working directories of recent sessions ({n})',
      'settings.seenMatched': 'Matches {label}',
      'settings.seenUnmatched': 'No match',
      'settings.issueAt': '{field}: {message}',
      'settings.rangeHint': 'Integer between {min} and {max}',
      'settings.reviewers': 'Reviewer candidates',
      'settings.reviewersHint': 'Candidates in order. The lead picks one through the relay_reviewers tool to create the review subagent; nothing here makes a real request.',
      'reviewers.enforceTitle': 'Refuse off-chain reviewers',
      'reviewers.enforceHint': 'The approval gate accepts only the enabled candidates of this chain: when the approval record or the receipt block names a model outside the chain or disabled, the next session is not auto-granted and the review has to be redone on the chain; off restores the byte-binding checks alone',
      'reviewers.strategy': 'Strategy',
      'reviewers.strategyFirstAvailable': 'Any registered (auto probe)',
      'reviewers.strategyPriority': 'Fixed priority',
      'reviewers.strategyHint': 'Auto probe takes the first enabled candidate whose model the provider catalog lists; fixed priority takes the first enabled candidate without reading the catalog.',
      'reviewers.effort': 'Effort',
      'reviewers.effortHint': 'Suggested tier written into the relay notice and relay_reviewers',
      'effort.off': 'off',
      'effort.low': 'low',
      'effort.medium': 'medium',
      'effort.high': 'high',
      'effort.max': 'max',
      'reviewers.semantics': '"Probe" only reads the model catalogs: listed means the provider catalog registers the model — not that quota or credentials work, and no request was made.',
      'reviewers.probeUsesSaved': 'The current list has unsaved changes: probe reads this list, but relay_reviewers still reads the saved configuration until you save.',
      'reviewers.enabledLabel': 'Enable candidate {name}',
      'reviewers.rank': 'No. {n}',
      'reviewers.rankHint': 'Order among the enabled candidates',
      'reviewers.disabledTag': 'Disabled',
      'reviewers.notProbed': 'Not probed',
      'reviewers.listed': 'Listed in catalog',
      'reviewers.listedHint': 'The provider catalog lists the model; quota and credentials are not verified',
      'reviewers.notListed': 'Not in catalog',
      'reviewers.providerError': 'The provider catalog could not be read',
      'reviewers.modelMissing': 'The provider catalog does not list this model',
      'reviewers.effortUnsupported': 'Effort not in catalog',
      'reviewers.effortUnsupportedHint': 'Efforts declared by the catalog: {efforts}',
      'reviewers.effortsDeclared': 'Efforts declared by the catalog: {efforts}',
      'reviewers.probe': 'Probe',
      'reviewers.probeHint': 'Reads the provider catalogs (cached 60 s by the host)',
      'reviewers.probedAt': 'Probed {time}',
      'reviewers.probedDraftAt': 'Probed {time} (current list, unsaved changes included)',
      'reviewers.probeFailed': 'Probe failed: {message}',
      'reviewers.provider': 'Provider',
      'reviewers.model': 'Model',
      'reviewers.label': 'Label',
      'reviewers.labelPlaceholder': 'Optional, defaults to provider / model',
      'reviewers.addCustom': 'Add candidate',
      'settings.lead': 'Lead command chain',
      'settings.leadHint': 'Lead routes in order, each with its own reasoning effort. This card also decides the relay_route whitelist, the failover order and the relay_status verdict; relay_lead returns the route the strategy would pick now.',
      'lead.strategy': 'Selection',
      'lead.strategyInherit': 'Inherit (leave alone)',
      'lead.strategyLock': 'Lock to first',
      'lead.strategyAvailability': 'First available',
      'lead.strategyRoundRobin': 'Round-robin per session',
      'lead.strategyHint': 'Inherit: the plugin never selects, the session keeps the model it started with. Lock: the first enabled candidate is pinned on the first step and relay_route refuses other candidates. Availability: the first candidate whose model the provider catalog lists. Round-robin: rotate candidates across sessions to spread accounts.',
      'lead.autoFailoverTitle': 'Switch on quota exhaustion',
      'lead.autoFailoverHint': 'On a route failure (quota, rate limit, auth, transport, 5xx) take the next available candidate in order (wrapping to the front of the chain at its end) and continue by itself; when every candidate is out of quota, wait for the earliest reset and switch back by itself. This is the same switch as "Fail over on route errors" under Advanced',
      'lead.semantics': '"Listed" only means the provider catalog registers the model; quota, credentials and the reasoning tier are not probed. The lead decomposes, commands, verifies and closes; it does not do the main implementation.',
      'lead.enabledLabel': 'Enable candidate {name}',
      'lead.rank': 'No. {n}',
      'lead.rankHint': 'Order among the enabled candidates (also the failover order)',
      'lead.effort': 'Effort',
      'lead.effortFor': 'Effort of candidate {name}',
      'lead.addLead': 'Add lead candidate',
      'lead.addWorker': 'Add worker candidate',
      'settings.worker': 'Worker model',
      'settings.workerHint': 'The lead hands the main implementation to this subagent and keeps decomposition, command, verification and closure. This card only stores configuration; relay_worker(action=pick) returns the first account the catalog lists.',
      'lead.workerEnabled': 'Enable the worker model',
      'lead.workerEnabledHint': 'On: relay_due and relay_status name the worker; off: the lead implements the work itself.',
      'lead.workerEffort': 'Worker effort',
      'lead.workerEffortHint': 'Suggested tier written into relay_due and relay_worker',
      'lead.workerSemantics': 'The first listed account wins (GLM A first, GLM B as backup); listed only means the catalog registers the model — not that quota or credentials work.',
      'lead.probe': 'Probe',
      'lead.probeHint': 'Reads the provider catalogs (cached 60 s by the host)',
      'lead.probedAt': 'Probed {time}',
      'lead.probedDraftAt': 'Probed {time} (current list, unsaved changes included)',
      'lead.probeFailed': 'Probe failed: {message}',
      'lead.probeUsesSaved': 'The current list has unsaved changes: probe reads this list, but relay_lead / relay_route still read the saved configuration until you save.',
      'lead.workerProbeUsesSaved': 'The current list has unsaved changes: probe reads this list, but relay_worker still reads the saved configuration until you save.',
      'settings.advanced': 'Advanced',
      'settings.advancedHint': 'These options keep the original guard behaviour; they rarely need to change.',
      'settings.autoFullAccessTitle': 'Grant full access on bootstrap',
      'settings.autoFullAccessHint': 'Only when the handoff file and its approval record verify by sha256; a pasted marker never grants',
      'settings.autoFailoverTitle': 'Fail over on route errors',
      'settings.autoFailoverHint': 'Switches A → B → C (then back to A) when a request route fails; waits for the earliest quota reset when all are out of quota; other errors do not switch',
      'settings.maxFailovers': 'Max failovers',
      'settings.maxFailoversHint': 'Per session',
      'settings.excludeSubagentsTitle': 'Exclude subagents',
      'settings.excludeSubagentsHint': 'Subagent sessions are neither injected nor failed over',
      'settings.autoBackfillTitle': 'Backfill history automatically',
      'settings.autoBackfillHint': 'First pass 30 s after start, then incremental on the rescan interval',
      'settings.decisionTitle': 'Workspace decision gate',
      'settings.decisionHint': 'Injects a rule on the first step of each turn in matched workspaces: decisions must use ask_user_question',
      'settings.decisionEnforceTitle': 'Turn-end decision nudge',
      'settings.decisionEnforceHint': 'Checks the turn\'s terminal text: nudges once unless it ends exactly with the completion line; when off, only injects the rule',
      'settings.compactionTitle': 'Never compact (hand off instead)',
      'settings.compactionHint': 'Matched sessions are never compacted automatically: step-boundary pressure, model-switch pressure and overflow recovery are all turned away, the full context stays up to the relay lines and the session writes a handoff; a manual /compact still works; every block is a ledger row',
      'settings.rescanMinutes': 'Rescan interval (minutes)',
      'settings.rescanHint': '0 means once after start only',
      'settings.retentionDays': 'Retention (days)',
      'settings.retentionHint': 'Retention of the event ledger and the session index',
      'settings.maxSessions': 'Session index limit',
      'settings.maxSessionsHint': 'Least recently active sessions are evicted first',

      'update.title': 'Version and updates',
      'update.hint': 'A read-only check: only pressing the button asks api.github.com for this repository\'s latest release; nothing is downloaded, installed or modified.',
      'update.current': 'Current version',
      'update.check': 'Check for updates',
      'update.checkAgain': 'Check again',
      'update.checking': 'Checking…',
      'update.latest': 'Up to date: v{version}',
      'update.available': 'New release v{latest} (current v{current})',
      'update.open': 'Open release',
      'update.checkedAt': 'Checked {time}',
      'update.cached': 'cached result',
      'update.rateLimited': 'GitHub\'s anonymous rate limit is exhausted (60 per hour); try again later',
      'update.noRelease': 'This repository has no published release yet',
      'update.network': 'Could not reach GitHub; check the network and try again',
      'update.timeout': 'GitHub did not answer in time; try again later',
      'update.refused': 'GitHub refused the check; try again later',
      'update.badResponse': 'GitHub returned a response this panel could not read',
      'update.unavailable': 'This runtime provides no network access',
      'update.failed': 'Check failed: {message}',
      'update.privacy': 'This is the plugin\'s only network feature: the request carries no credentials, cookies or session data, and it never retries on its own.',

      'save.barLabel': 'Configuration save',
      'save.dirty': 'Unsaved changes',
      'save.pristine': 'Identical to the saved configuration',
      'save.clean': 'All changes saved',
      'save.ok': 'Saved and in effect',
      'save.failed': 'Save failed: your draft is kept',
      'save.invalid': '{n} fields need a fix; nothing was saved',
      'save.invalidDetail': '{n} in total, see the inline hints below',
      'save.discard': 'Discard changes',
      'save.reset': 'Reset to defaults',
      'save.resetTitle': 'Reset to the default configuration?',
      'save.resetBody': 'Workspaces, thresholds, reviewers and the advanced options return to the built-in defaults, and unsaved changes are lost. Statistics are not affected.',
      'save.resetConfirm': 'Reset to defaults',
      'save.resetOk': 'Default configuration restored',
      'save.resetFailed': 'Reset failed',
      'save.persistedNative': 'Written to the profile config (native config editor)',
      'save.persistedFile': 'Written to config.json in the plugin data directory (file fallback)',

      'ledger.handoffs': 'Handoff ledger',
      'ledger.handoffsEmpty': 'No HANDOFF file was found',
      'ledger.scanMeta': 'Scanned {roots} roots · {dirs} directories · {entries} entries · {time}',
      'ledger.truncated': 'Truncated',
      'ledger.file': 'Handoff file',
      'ledger.copyPath': 'Copy relative path',
      'ledger.copySha': 'Copy sha256',
      'ledger.reviewer': 'Reviewer',
      'ledger.noApproval': 'No approval record',
      'ledger.verdict': 'Verdict',
      'ledger.shaPartial': 'Partial hash',
      'ledger.shaMismatch': 'sha does not match the approval record',
      'ledger.approvedAt': 'Approved',
      'ledger.approvedRecord': 'From the approval record',
      'ledger.fileModified': 'File modified {time}',
      'ledger.oldSession': 'Old session',
      'ledger.events': 'Event ledger',
      'ledger.eventsCount': 'Latest {n}',
      'ledger.eventsEmpty': 'No event of this kind',
      'ledger.loadFailed': 'Could not read the ledger',
      'ledger.filter': 'Event kind',
      'ledger.allKinds': 'All kinds',

      'v.required': 'Required',
      'v.integer': 'Must be an integer',
      'v.range': 'Must be between {min} and {max}',
      'v.step': 'Must be a multiple of {step}',
      'v.softBelowHard': 'The soft line must be below the hard line',
      'v.hardBelowEmergency': 'The hard line must be below the emergency line',
      'v.tooMany': 'At most {max} items',
      'v.absolutePath': 'Must be an absolute path',
      'v.duplicate': 'Duplicates another entry',
      'v.pattern': 'Invalid format (must match {pattern})',
      'v.tooLong': 'At most {max} characters',
      'v.enum': 'Must be one of: {values}',
      'v.atLeastOne': 'At least one candidate is required',
      'v.noneEnabled': 'Enable at least one candidate',

      'duration.zero': '0s',
      'duration.seconds': '{n}s',
      'duration.minutes': '{n}m',
      'duration.hours': '{h}h',
      'duration.hoursMinutes': '{h}h {m}m',
      'duration.days': '{d}d',
      'duration.daysHours': '{d}d {h}h',
    }

    // -----------------------------------------------------------------------
    // Styles
    // -----------------------------------------------------------------------

    /**
     * Panel stylesheet. Every colour is a `--dsw-alias-*` token of the host
     * theme, so light/dark and font preferences follow the shell and this
     * file carries no theme override of its own.
     *
     * The variables that are not colour aliases are the host's own, and every
     * one of them has a plain fallback:
     *
     * - `--ds-font-family-code` — the code font of the shell: the list the
     *   user picked in the appearance settings, then the built-in stack. It
     *   is the variable the host's own components set for monospace text, and
     *   the `--ds-` spelling is the host's. `--dsh-font-family-code-default`
     *   is that built-in stack on its own; past both, `ui-monospace, …`.
     * - `--dsw-shadow-lv2` (the sticky save bar) and `--dsw-shadow-lv3` (the
     *   dialog) — the shell's shadow levels. Without them there is no shadow
     *   and the border of the element does the separation.
     * - the two documented frame insets: `--dsh-frame-top-clearance` (the
     *   strip below the window controls) and `--dsh-frame-leading-clearance`
     *   (the macOS traffic-light band, published only while it is occupied).
     *   Both fall back to 0 on a plain web page.
     *
     * The host has no `--dsw-alias-font-mono` and no `--dsw-alias-shadow-*`:
     * an `--dsw-alias-*` name is a colour (or a border, a fill, a state) of
     * the theme sheets, nothing else. test/client.test.mjs checks every
     * variable of this stylesheet against the names the host really defines.
     */
    const STYLE_TEXT = `
.sr-root {
  height: 100%;
  overflow-y: auto;
  box-sizing: border-box;
  padding: max(28px, var(--dsh-frame-top-clearance, 0px)) 32px 48px;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-base);
  font-size: 13px;
  line-height: 1.5;
}
.sr-root *,
.sr-root *::before,
.sr-root *::after { box-sizing: inherit; }

/* 顶栏 */
.sr-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  margin-bottom: 14px;
  padding-left: var(--dsh-frame-leading-clearance, 0px);
}
.sr-title {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  letter-spacing: 0.01em;
}
.sr-subtitle {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--dsw-alias-label-secondary);
}
.sr-status {
  display: flex;
  align-items: center;
  gap: 6px 12px;
  flex-wrap: wrap;
  margin-top: 8px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.sr-headtools {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex: none;
  flex-wrap: wrap;
}
.sr-chip {
  display: inline-flex;
  align-items: center;
  padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 999px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

/* 控件 */
.sr-button {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  padding: 6px 12px;
  font: inherit;
  font-size: 13px;
  line-height: 1.35;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, border-color 120ms ease;
}
.sr-button:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  border-color: var(--dsw-alias-border-l2);
}
.sr-button:disabled { opacity: 0.55; cursor: default; }
.sr-button-primary {
  background: var(--dsw-alias-brand-primary);
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary-foreground);
}
.sr-button-primary:hover:not(:disabled) {
  background: var(--dsw-alias-brand-primary);
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary-foreground);
  opacity: 0.86;
}
.sr-button-danger { color: var(--dsw-alias-state-error-primary); }
.sr-button-danger:hover:not(:disabled) { border-color: var(--dsw-alias-state-error-primary); }
.sr-button-xs { padding: 2px 8px; font-size: 12px; border-radius: 6px; }
.sr-iconbtn { width: 26px; height: 26px; padding: 0; border-radius: 6px; font-size: 12px; }
.sr-button:focus-visible,
.sr-tab:focus-visible,
.sr-switch:focus-visible,
.sr-chipbtn:focus-visible,
.sr-input:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 2px;
}

.sr-switch-wrap {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
}
.sr-switch {
  appearance: none;
  position: relative;
  flex: none;
  width: 34px;
  height: 20px;
  margin: 0;
  padding: 0;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 999px;
  background: var(--dsw-alias-bg-overlay);
  cursor: pointer;
  transition: background 140ms ease, border-color 140ms ease;
}
.sr-switch[data-on='true'] {
  background: var(--dsw-alias-brand-primary);
  border-color: var(--dsw-alias-brand-primary);
}
.sr-switch:disabled { opacity: 0.55; cursor: default; }
.sr-switch-knob {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--dsw-alias-label-secondary);
  transition: left 140ms ease, background 140ms ease;
}
.sr-switch[data-on='true'] .sr-switch-knob {
  left: calc(100% - 16px);
  background: var(--dsw-alias-label-primary-foreground);
}

.sr-input {
  appearance: none;
  width: 100%;
  min-width: 0;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
  line-height: 1.4;
  padding: 6px 10px;
  transition: border-color 130ms ease;
}
.sr-input::placeholder { color: var(--dsw-alias-label-secondary); opacity: 0.6; }
.sr-input:focus { outline: none; border-color: var(--dsw-alias-brand-primary); }
.sr-input:disabled {
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  opacity: 0.55;
  cursor: not-allowed;
}
.sr-input[aria-invalid='true'] { border-color: var(--dsw-alias-state-error-primary); }
.sr-input-num { font-variant-numeric: tabular-nums; }
.sr-input-xs { padding: 3px 8px; font-size: 12px; border-radius: 6px; }
.sr-select {
  width: auto;
  padding-right: 28px;
  cursor: pointer;
  background-image: linear-gradient(45deg, transparent 50%, currentColor 50%),
    linear-gradient(135deg, currentColor 50%, transparent 50%);
  background-position: calc(100% - 15px) 50%, calc(100% - 10px) 50%;
  background-size: 5px 5px, 5px 5px;
  background-repeat: no-repeat;
}
.sr-select:disabled { cursor: not-allowed; }
.sr-check {
  flex: none;
  width: 15px;
  height: 15px;
  margin: 0;
  accent-color: var(--dsw-alias-brand-primary);
  cursor: pointer;
}
.sr-radio {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12.5px;
  cursor: pointer;
}
.sr-radio[data-on='true'] { border-color: var(--dsw-alias-brand-primary); }
.sr-radio input { margin: 0; accent-color: var(--dsw-alias-brand-primary); }
.sr-range {
  display: block;
  width: 100%;
  margin: 0;
  accent-color: var(--dsw-alias-brand-primary);
  cursor: pointer;
}

.sr-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.sr-label { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.sr-hint { font-size: 11.5px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
.sr-error { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-state-error-primary); }
.sr-error-list,
.sr-warning-list {
  margin: 4px 0 0;
  padding-left: 18px;
  font-size: 12px;
  line-height: 1.5;
}
.sr-error-list { color: var(--dsw-alias-state-error-primary); }
.sr-warning-list { color: var(--dsw-alias-state-warn-primary); }
.sr-error-list li,
.sr-warning-list li { margin: 2px 0; }
.sr-note {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 10px 0;
  padding: 9px 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 9px;
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary);
}

/* 错误条 / 加载 / 空状态 */
.sr-errorbar {
  display: flex;
  align-items: center;
  gap: 8px 12px;
  flex-wrap: wrap;
  margin: 0 0 14px;
  padding: 10px 12px 10px 14px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-left: 3px solid var(--dsw-alias-state-error-primary);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12.5px;
}
.sr-errorbar-title { font-weight: 600; }
.sr-errorbar-detail {
  flex: 1 1 240px;
  min-width: 0;
  color: var(--dsw-alias-label-secondary);
  word-break: break-word;
}
.sr-errorbar-code {
  font-family: var(--ds-font-family-code, var(--dsh-font-family-code-default, ui-monospace, SFMono-Regular, Menlo, monospace));
  font-size: 11.5px;
  color: var(--dsw-alias-state-error-primary);
}
.sr-loading,
.sr-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 44px 16px;
  text-align: center;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
}
.sr-empty-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.sr-empty-hint { max-width: 540px; font-size: 12.5px; line-height: 1.6; }
.sr-spinner {
  display: inline-block;
  width: 14px;
  height: 14px;
  border: 2px solid var(--dsw-alias-border-l2);
  border-top-color: var(--dsw-alias-brand-primary);
  border-radius: 50%;
  vertical-align: -2px;
  animation: sr-spin 800ms linear infinite;
}
@keyframes sr-spin { to { transform: rotate(360deg); } }

/* 页签 */
.sr-tabs {
  display: inline-flex;
  gap: 2px;
  padding: 3px;
  margin-bottom: 18px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 9px;
  background: var(--dsw-alias-bg-layer-1);
}
.sr-tab {
  appearance: none;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  padding: 5px 14px;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.sr-tab[data-active='true'] {
  background: var(--dsw-alias-bg-overlay);
  color: var(--dsw-alias-label-primary);
}
.sr-tab:hover:not([data-active='true']) { color: var(--dsw-alias-label-primary); }

/* KPI */
.sr-kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px;
  margin-bottom: 22px;
}
.sr-kpi {
  min-width: 0;
  padding: 13px 15px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 11px;
  background: var(--dsw-alias-bg-layer-1);
}
.sr-kpi-label {
  margin-bottom: 6px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.sr-kpi-value {
  font-size: 22px;
  font-weight: 600;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
  word-break: break-all;
}
.sr-kpi-hint {
  margin-top: 4px;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
}

/* 区块与表格 */
.sr-section { margin-bottom: 24px; }
.sr-section-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px 12px;
  flex-wrap: wrap;
  margin-bottom: 9px;
}
.sr-section-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}
.sr-section-sub { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.sr-section-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.sr-table-wrap {
  overflow: auto;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 11px;
  background: var(--dsw-alias-bg-layer-1);
}
.sr-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}
.sr-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: 8px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  font-weight: 500;
  text-align: left;
  white-space: nowrap;
}
.sr-table td {
  padding: 8px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  vertical-align: top;
}
.sr-table tbody tr:last-child td { border-bottom: 0; }
.sr-table tbody tr:hover td { background: var(--dsw-alias-interactive-bg-hover); }
.sr-table td.sr-table-empty {
  padding: 22px 12px;
  text-align: center;
  color: var(--dsw-alias-label-secondary);
}
.sr-cell-num {
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.sr-mono { font-family: var(--ds-font-family-code, var(--dsh-font-family-code-default, ui-monospace, SFMono-Regular, Menlo, monospace)); font-size: 12px; }
.sr-muted { color: var(--dsw-alias-label-secondary); }
.sr-cell-sub {
  display: block;
  margin-top: 2px;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
}
.sr-ellipsis {
  display: inline-block;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  vertical-align: bottom;
  white-space: nowrap;
}
.sr-scroll { max-height: 380px; }

.sr-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0 7px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  line-height: 18px;
  white-space: nowrap;
}
.sr-tag[data-tone='ok'] { color: var(--dsw-alias-state-success-primary); }
.sr-tag[data-tone='warn'] { color: var(--dsw-alias-state-warn-primary); }
.sr-tag[data-tone='err'] { color: var(--dsw-alias-state-error-primary); }
.sr-tag[data-tone='brand'] { color: var(--dsw-alias-brand-primary); }
.sr-tag[data-tone='muted'] { color: var(--dsw-alias-label-tertiary); }

/* 进度条 */
.sr-pressure {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 120px;
}
.sr-bar {
  position: relative;
  height: 6px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--dsw-alias-bg-overlay);
}
.sr-bar-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-brand-primary);
  transition: width 200ms ease;
}
.sr-bar-fill[data-tone='ok'] { background: var(--dsw-alias-state-success-primary); }
.sr-bar-fill[data-tone='warn'] { background: var(--dsw-alias-state-warn-primary); }
.sr-bar-mark {
  position: absolute;
  top: -1px;
  bottom: -1px;
  width: 2px;
  margin-left: -1px;
  border-radius: 1px;
  background: var(--dsw-alias-label-secondary);
}
.sr-bar-label {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}

/* 事件列表 */
.sr-events {
  max-height: 340px;
  overflow: auto;
  margin: 0;
  padding: 0;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 11px;
  background: var(--dsw-alias-bg-layer-1);
  list-style: none;
}
.sr-event {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 7px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  font-size: 12.5px;
}
.sr-event:last-child { border-bottom: 0; }
.sr-event-time {
  flex: none;
  width: 58px;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}
.sr-event .sr-tag { flex: none; }
.sr-event-body { flex: 1 1 auto; min-width: 0; }
.sr-event-detail { word-break: break-word; }
.sr-event-sub {
  margin-top: 1px;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
}

/* 工具条 / 图表 */
.sr-toolbar {
  display: flex;
  align-items: center;
  gap: 8px 10px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}
.sr-toolbar-group {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 1 1 auto;
  flex-wrap: wrap;
}
.sr-chipbtn {
  appearance: none;
  padding: 3px 11px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
}
.sr-chipbtn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.sr-chipbtn[aria-pressed='true'] {
  background: var(--dsw-alias-brand-primary);
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary-foreground);
}
.sr-chipbtn:disabled { opacity: 0.55; cursor: default; }
.sr-chart {
  overflow-x: auto;
  margin-bottom: 8px;
  padding: 12px 12px 8px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 11px;
  background: var(--dsw-alias-bg-layer-1);
}
.sr-chart-svg { display: block; width: 100%; height: auto; }
.sr-chart-text { fill: var(--dsw-alias-label-tertiary); font-size: 11px; }
.sr-chart-grid { stroke: var(--dsw-alias-border-l2); stroke-width: 1; }
.sr-legend {
  display: flex;
  gap: 16px;
  flex-wrap: wrap;
  margin-bottom: 20px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.sr-swatch {
  display: inline-block;
  width: 10px;
  height: 10px;
  margin-right: 6px;
  border-radius: 3px;
  vertical-align: -1px;
  background: var(--dsw-alias-brand-primary);
}
.sr-swatch[data-series='handoffs'] { background: var(--dsw-alias-state-success-primary); }
.sr-summary {
  display: flex;
  gap: 6px 18px;
  flex-wrap: wrap;
  margin-bottom: 14px;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
}
.sr-summary strong {
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

/* 回填状态条 */
.sr-strip {
  display: flex;
  align-items: center;
  gap: 8px 12px;
  flex-wrap: wrap;
  margin-bottom: 16px;
  padding: 8px 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
}
.sr-strip-text { flex: 1 1 260px; min-width: 0; }
.sr-strip-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* 设置表单 */
.sr-form { max-width: 920px; }
.sr-card {
  margin-bottom: 16px;
  padding: 16px 18px 18px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 11px;
  background: var(--dsw-alias-bg-layer-1);
}
.sr-card-title {
  margin: 0 0 4px;
  font-size: 14px;
  font-weight: 600;
}
.sr-card-hint {
  margin: 0 0 14px;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary);
}

/* 版本与更新 */
.sr-update-row {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.sr-update-current {
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
}
.sr-update-result {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin: 2px 0 8px;
  font-size: 12.5px;
  line-height: 1.6;
}
.sr-update-result[data-tone='available'] .sr-update-line {
  color: var(--dsw-alias-state-success-primary);
  font-weight: 600;
}
.sr-update-line { color: var(--dsw-alias-label-primary); }
.sr-update-result a.sr-button { text-decoration: none; }

.sr-presets {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
  margin-bottom: 14px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.sr-thr-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 12px;
}
.sr-thr {
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
  padding: 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
}
.sr-thr-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.sr-thr-label { font-size: 12.5px; font-weight: 600; }
.sr-thr-ratio {
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}
.sr-thr-inputs {
  display: flex;
  align-items: center;
  gap: 8px;
}
.sr-thr-inputs .sr-input { flex: none; width: 118px; }
.sr-thr-formatted {
  min-width: 0;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
  word-break: break-all;
}
.sr-ratio { margin-top: 14px; }
.sr-ratio-track {
  position: relative;
  height: 10px;
  margin: 6px 0 4px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-overlay);
}
.sr-ratio-mark {
  position: absolute;
  top: -3px;
  bottom: -3px;
  width: 3px;
  margin-left: -1.5px;
  border-radius: 2px;
  background: var(--dsw-alias-label-secondary);
}
.sr-ratio-mark[data-line='thresholdTokens'] { background: var(--dsw-alias-brand-primary); }
.sr-ratio-mark[data-line='emergencyThresholdTokens'] { background: var(--dsw-alias-state-warn-primary); }
.sr-ratio-labels {
  display: flex;
  justify-content: space-between;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
}

.sr-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 10px;
}
.sr-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
}
.sr-row[data-disabled='true'] { opacity: 0.7; }
.sr-row-index {
  flex: none;
  width: 20px;
  padding-top: 7px;
  text-align: right;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}
.sr-row-main {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.sr-row-title {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
  font-size: 13px;
  word-break: break-word;
}
.sr-row-fields {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  flex-wrap: wrap;
}
.sr-row-fields .sr-field { flex: 1 1 150px; }
.sr-row-fields .sr-field-slim { flex: 0 0 auto; }
.sr-row-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
  flex-wrap: wrap;
  justify-content: flex-end;
}
.sr-addbar {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 10px;
  padding: 10px 12px;
  border: 1px dashed var(--dsw-alias-border-l2);
  border-radius: 10px;
}
.sr-addbar .sr-field { flex: 1 1 150px; }
.sr-addbar-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.sr-seen {
  margin-top: 12px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.sr-seen-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 6px;
}
.sr-seen-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.sr-seen-path {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--ds-font-family-code, var(--dsh-font-family-code-default, ui-monospace, SFMono-Regular, Menlo, monospace));
  font-size: 11.5px;
}

.sr-grid2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: 8px 22px;
}
.sr-switchrow {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 6px 0;
}
.sr-switchrow-main { flex: 1 1 auto; min-width: 0; }
.sr-switchrow-title { font-size: 13px; }
.sr-switchrow .sr-switch { margin-top: 1px; }
.sr-lead-autofailover { padding-left: 2px; }
.sr-checkbox {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12.5px;
  cursor: pointer;
}
.sr-checkbox[data-on='true'] { border-color: var(--dsw-alias-brand-primary); }
.sr-checkbox input { margin: 0; accent-color: var(--dsw-alias-brand-primary); }
.sr-checkbox:focus-within { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.sr-numrow {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 130px;
  gap: 10px;
  align-items: start;
  padding: 6px 0;
}

/* 保存条 */
.sr-savebar {
  position: sticky;
  bottom: 0;
  z-index: 5;
  margin: 20px -32px -48px;
  padding: 10px 32px 14px;
  border-top: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
  box-shadow: var(--dsw-shadow-lv2, none);
}
.sr-savebar-inner {
  display: flex;
  align-items: center;
  gap: 8px 12px;
  flex-wrap: wrap;
  max-width: 920px;
}
.sr-savebar-status {
  display: flex;
  align-items: center;
  gap: 8px 12px;
  flex: 1 1 240px;
  flex-wrap: wrap;
  min-width: 0;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
}
.sr-dirty { color: var(--dsw-alias-state-warn-primary); font-weight: 600; }
.sr-savebar-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.sr-toast {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  max-width: 100%;
  font-size: 12.5px;
}
.sr-toast-title { font-weight: 600; }
.sr-toast[data-level='ok'] .sr-toast-title { color: var(--dsw-alias-state-success-primary); }
.sr-toast[data-level='error'] .sr-toast-title { color: var(--dsw-alias-state-error-primary); }
.sr-toast-detail {
  color: var(--dsw-alias-label-secondary);
  word-break: break-word;
}

/* 确认对话框 */
.sr-dialog-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 12vh 16px 16px;
  background: color-mix(in srgb, var(--dsw-alias-bg-base) 74%, transparent);
}
.sr-dialog {
  width: min(440px, 100%);
  padding: 20px 22px 18px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 14px;
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: var(--dsw-shadow-lv3, none);
  color: var(--dsw-alias-label-primary);
}
.sr-dialog-title {
  margin: 0 0 8px;
  font-size: 15px;
  font-weight: 600;
}
.sr-dialog-body {
  margin: 0 0 18px;
  font-size: 13px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary);
}
.sr-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.sr-warn {
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-state-warn-primary);
}
.sr-check-wrap {
  display: flex;
  align-items: center;
  padding-top: 7px;
  cursor: pointer;
}
/* 完全权限：只读的宿主授权状态，与可编辑的规则字段在视觉上分开 */
.sr-fullaccess {
  display: grid;
  gap: 6px;
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--dsw-alias-border-l2);
}
.sr-fullaccess-title {
  margin: 0;
  font-size: 13px;
}
.sr-fullaccess code {
  font-family: var(--ds-font-family-code, var(--dsh-font-family-code-default, ui-monospace, SFMono-Regular, Menlo, monospace));
  font-size: 12px;
}
.sr-fullaccess-example {
  margin: 0;
  padding: 8px 10px;
  overflow-x: auto;
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-1);
  font-family: var(--ds-font-family-code, var(--dsh-font-family-code-default, ui-monospace, SFMono-Regular, Menlo, monospace));
  font-size: 12px;
  white-space: pre;
}
.sr-fullaccess-paths {
  margin: 0;
  padding-left: 18px;
  font-size: 12px;
}
.sr-rule-note {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
}
.sr-rule-note .sr-hint {
  margin: 0;
}
.sr-visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  clip-path: inset(50%);
  white-space: nowrap;
  border: 0;
}

@media (prefers-reduced-motion: reduce) {
  .sr-spinner { animation: none; }
  .sr-button,
  .sr-switch,
  .sr-switch-knob,
  .sr-bar-fill { transition: none; }
}
`

    // -----------------------------------------------------------------------
    // Pure building blocks. None of them calls a hook: every piece of state
    // lives in RelayPanel, which keeps the components below trivially
    // re-renderable and the panel testable with a plain element tree.
    // -----------------------------------------------------------------------

    function Tag({ tone, title, children }) {
      return h('span', { className: 'sr-tag', 'data-tone': tone ?? 'idle', title }, children)
    }

    function Spinner() {
      return h('span', { className: 'sr-spinner', 'aria-hidden': true })
    }

    /** `<button type="button">` with the panel's class set. */
    function Btn(props) {
      const { primary, danger, xs, icon, extra, children, ...rest } = props
      const classes = ['sr-button']
      if (primary === true) classes.push('sr-button-primary')
      if (danger === true) classes.push('sr-button-danger')
      if (xs === true) classes.push('sr-button-xs')
      if (icon === true) classes.push('sr-iconbtn')
      if (typeof extra === 'string' && extra !== '') classes.push(extra)
      return h('button', { type: 'button', ...rest, className: classes.join(' ') }, children)
    }

    /**
     * A switch is a button: Enter and Space come from the platform, the
     * state is announced through `role="switch"` + `aria-checked`.
     */
    function Switch({ checked, onChange, disabled, labelledBy, label }) {
      const on = checked === true
      return h('button', {
        type: 'button',
        className: 'sr-switch',
        role: 'switch',
        'aria-checked': on ? 'true' : 'false',
        ...(labelledBy ? { 'aria-labelledby': labelledBy } : {}),
        ...(label ? { 'aria-label': label } : {}),
        'data-on': on ? 'true' : 'false',
        disabled: disabled === true,
        onClick: () => {
          if (disabled !== true && typeof onChange === 'function') onChange(!on)
        },
      }, h('span', { className: 'sr-switch-knob', 'aria-hidden': true }))
    }

    /** `error.code` + host message, or the localized unreachable sentence. */
    function errorText(error, t) {
      if (error === null || error === undefined) return ''
      if (error.code === 'network_error') return t('error.network')
      const message = typeof error.message === 'string' && error.message !== '' ? error.message : t('error.unknown')
      return error.code === 'not_found' ? `${message} ${t('error.notFoundHint')}` : message
    }

    function ErrorBanner({ error, title, t, onRetry, retrying }) {
      if (error === null || error === undefined) return null
      return h('div', { className: 'sr-errorbar', role: 'alert' },
        h('span', { className: 'sr-errorbar-title' }, title),
        h('span', { className: 'sr-errorbar-detail' }, errorText(error, t)),
        h('code', { className: 'sr-errorbar-code' }, error.code),
        typeof onRetry === 'function'
          ? h(Btn, { onClick: onRetry, disabled: retrying === true }, retrying === true ? t('common.retryLoading') : t('common.retry'))
          : null)
    }

    function Loading({ t, label }) {
      return h('div', { className: 'sr-loading', role: 'status' }, h(Spinner), label ?? t('common.loading'))
    }

    function Empty({ title, hint, children }) {
      return h('div', { className: 'sr-empty' },
        h('div', { className: 'sr-empty-title' }, title),
        hint ? h('div', { className: 'sr-empty-hint' }, hint) : null,
        children ?? null)
    }

    function Section({ id, title, sub, actions, children }) {
      return h('section', { className: 'sr-section', 'aria-labelledby': id },
        h('div', { className: 'sr-section-head' },
          h('h2', { className: 'sr-section-title', id }, title, sub ? h('span', { className: 'sr-section-sub' }, ` ${sub}`) : null),
          actions ? h('div', { className: 'sr-section-actions' }, actions) : null),
        children)
    }

    function KpiCard({ label, value, hint }) {
      return h('div', { className: 'sr-kpi' },
        h('div', { className: 'sr-kpi-label' }, label),
        h('div', { className: 'sr-kpi-value' }, value),
        hint ? h('div', { className: 'sr-kpi-hint' }, hint) : null)
    }

    function SummaryItem({ label, value }) {
      return h('span', null, `${label} `, h('strong', null, value))
    }

    /**
     * Peak pressure against the hard line. The thin mark is the soft line
     * (it only shows state, it never triggers), the fill turns amber once the
     * peak reached the hard line.
     */
    function PeakCell({ peak, soft, hard, t, locale }) {
      if (typeof peak !== 'number' || !Number.isFinite(peak) || peak <= 0 || !(hard > 0)) {
        return h('span', { className: 'sr-muted' }, '—')
      }
      const percent = clamp((peak / hard) * 100, 0, 100)
      const softPercent = Number.isFinite(soft) && soft > 0 ? clamp((soft / hard) * 100, 0, 100) : null
      return h('div', { className: 'sr-pressure' },
        h('div', {
          className: 'sr-bar',
          role: 'progressbar',
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          'aria-valuenow': Math.round(percent),
          'aria-label': t('session.peakBar', { peak: formatInt(peak, locale), hard: formatInt(hard, locale) }),
        },
        h('div', { className: 'sr-bar-fill', 'data-tone': peak >= hard ? 'warn' : 'brand', style: { width: `${percent}%` } }),
        softPercent === null ? null : h('span', { className: 'sr-bar-mark', style: { left: `${softPercent}%` }, title: t('threshold.soft') })),
        h('span', { className: 'sr-bar-label' }, `${formatInt(peak, locale)} / ${formatInt(hard, locale)}`))
    }

    function workspaceLabel(config, workspaceId) {
      if (workspaceId === null || workspaceId === undefined || workspaceId === '') return '—'
      const rules = Array.isArray(config?.workspaces) ? config.workspaces : []
      const rule = rules.find(item => item?.id === workspaceId)
      return rule?.label ?? String(workspaceId)
    }

    function bootstrapTag(kind, t) {
      if (kind === 'granted') return h(Tag, { tone: 'ok' }, t('bootstrap.granted'))
      if (kind === 'seen') return h(Tag, { tone: 'muted', title: t('bootstrap.seenHint') }, t('bootstrap.seen'))
      return h('span', { className: 'sr-muted' }, '—')
    }

    /** Shared by the overview and the statistics session tables. */
    function sessionColumns({ config, thresholds, t, locale, compact }) {
      const hard = typeof thresholds?.hard === 'number' ? thresholds.hard : DEFAULTS.thresholdTokens
      const soft = typeof thresholds?.soft === 'number' ? thresholds.soft : DEFAULTS.softThresholdTokens
      const columns = [
        { key: 'id', label: t('col.session'), render: row => h('span', { className: 'sr-mono', title: row.id }, shortId(row.id)) },
        { key: 'workspaceId', label: t('col.workspace'), render: row => h('span', { title: row.cwd ?? undefined }, workspaceLabel(config, row.workspaceId)) },
        { key: 'firstSeen', label: t('col.firstSeen'), render: row => formatDate(row.firstSeen, locale) },
        {
          key: 'activeMs',
          label: t('col.active'),
          num: true,
          render: row => h('span', {
            title: t('session.activeTitle', { wall: formatDuration(row.wallMs, t, locale), last: formatDateTime(row.lastSeen, locale) }),
          }, formatDuration(row.activeMs, t, locale)),
        },
        { key: 'pressurePeak', label: t('col.peak'), render: row => h(PeakCell, { peak: row.pressurePeak, soft, hard, t, locale }) },
      ]
      if (compact !== true) {
        columns.push({ key: 'lastSeen', label: t('col.lastSeen'), render: row => formatDateTime(row.lastSeen, locale, { withSeconds: false }) })
      }
      columns.push({
        key: 'relayDue',
        label: t('col.relayDue'),
        num: true,
        render: row => h('span', null,
          formatInt(row.relayDue, locale),
          compact === true && row.failovers > 0 ? h('span', { className: 'sr-cell-sub' }, t('session.failoversShort', { n: formatInt(row.failovers, locale) })) : null),
      })
      if (compact !== true) {
        columns.push({ key: 'failovers', label: t('col.failovers'), num: true, render: row => formatInt(row.failovers, locale) })
      }
      columns.push({ key: 'bootstrap', label: t('col.bootstrap'), render: row => bootstrapTag(row.bootstrapKind, t) })
      return columns
    }

    function DataTable({ columns, rows, caption, empty, scroll }) {
      return h('div', { className: scroll === true ? 'sr-table-wrap sr-scroll' : 'sr-table-wrap' },
        h('table', { className: 'sr-table' },
          caption ? h('caption', { className: 'sr-visually-hidden' }, caption) : null,
          h('thead', null, h('tr', null, columns.map(column => h('th', { key: column.key, scope: 'col', className: column.num === true ? 'sr-cell-num' : undefined }, column.label)))),
          h('tbody', null, rows.length === 0
            ? h('tr', null, h('td', { colSpan: columns.length, className: 'sr-table-empty' }, empty))
            : rows.map((row, index) => h('tr', { key: typeof row.id === 'string' ? row.id : index },
              columns.map(column => h('td', { key: column.key, className: column.num === true ? 'sr-cell-num' : undefined }, column.render ? column.render(row, index) : null)))))))
    }

    const KIND_TONES = { relay_due: 'warn', bootstrap_grant: 'ok', workspace_grant: 'ok', bootstrap_seen: 'idle', failover: 'err', failover_scheduled: 'warn', failover_resume: 'ok', reviewer_pick: 'brand', handoff_seen: 'idle', decision_nudge: 'warn', route_switch: 'brand', compaction_blocked: 'warn', compaction_guard: 'warn' }
    /** The `meta.trigger` values a `compaction_blocked` row carries. */
    const COMPACTION_TRIGGERS = ['pressure', 'context-overflow', 'model-switch', 'region']
    /** The `meta.method` values a `compaction_blocked` row carries. */
    const COMPACTION_METHODS = ['compactIfNeeded', 'compactPressure', 'compactRegion']
    /** The `meta.trigger` values a `failover_resume` row carries, each with its own label. */
    const RESUME_TRIGGERS = ['idle', 'created', 'mount', 'timer']
    /** The `meta.source` / `meta.refused` values a `route_switch` row carries, each with its own label. */
    const ROUTE_SOURCES = ['auto', 'tool']
    const ROUTE_REFUSALS = ['locked', 'not-in-chain', 'effort', 'unregistered']
    /** The `meta.trigger` values a strategy (`source: auto`) row carries; rows written before 0.7.5 have none and read as `first-step`. */
    const ROUTE_TRIGGERS = ['first-step', 'route-off-chain', 'route-closed', 'route-unknown']

    function kindTag(kind, t) {
      const known = EVENT_KINDS.includes(kind)
      return h(Tag, { tone: KIND_TONES[kind] ?? 'idle' }, known ? t(`kind.${kind}`) : String(kind ?? ''))
    }

    function eventDetail(event, t, locale) {
      const n = value => formatInt(value, locale)
      switch (event?.kind) {
        case 'relay_due': {
          const emergency = typeof event.emergency === 'number' && typeof event.pressureTokens === 'number' && event.pressureTokens >= event.emergency
          return t(emergency ? 'event.relayDueEmergency' : 'event.relayDue', { pressure: n(event.pressureTokens), hard: n(event.thresholdTokens) })
        }
        case 'bootstrap_grant':
          return t('event.bootstrapGrant', { handoff: event.handoff ?? t('common.unknown'), reviewer: event.reviewer ?? t('common.unknown'), verdict: event.verdict ?? '—' })
        // The rule a session was lifted by is the whole evidence of this
        // grant: there is no handoff behind it, so the row names the rule id.
        case 'workspace_grant':
          return t('event.workspaceGrant', { rule: event.meta?.ruleId ?? t('common.unknown') })
        case 'bootstrap_seen':
          return t('event.bootstrapSeen')
        case 'failover':
          return t('event.failover', { from: event.from ?? '?', to: event.to?.provider ?? '?', code: event.code ?? '—' })
        case 'failover_scheduled':
          return t('event.failoverScheduled', {
            route: `${event.provider ?? '?'}/${event.model ?? '?'}`,
            at: typeof event.meta?.at === 'number' ? formatDateTime(event.meta.at, locale) : '—',
            code: event.code ?? '—',
          })
        case 'failover_resume': {
          const trigger = typeof event.meta?.trigger === 'string' ? event.meta.trigger : ''
          return t('event.failoverResume', {
            route: `${event.provider ?? '?'}/${event.model ?? '?'}`,
            trigger: RESUME_TRIGGERS.includes(trigger) ? t(`resumeTrigger.${trigger}`) : (trigger || '—'),
          })
        }
        case 'reviewer_pick':
          return t('event.reviewerPick', { route: `${event.provider ?? '?'}/${event.model ?? '?'}`, strategy: event.strategy ?? '—' })
        case 'route_switch': {
          const source = typeof event.meta?.source === 'string' ? event.meta.source : ''
          const refused = typeof event.meta?.refused === 'string' ? event.meta.refused : ''
          const trigger = typeof event.meta?.trigger === 'string' ? event.meta.trigger : 'first-step'
          // The ledger keeps scalar meta only, so the skipped routes travel as a comma-joined string.
          const skipped = typeof event.meta?.skipped === 'string' ? event.meta.skipped.split(',').filter(Boolean) : []
          const route = `${event.provider ?? '?'}/${event.model ?? '?'}`
          if (refused !== '') {
            return t('event.routeSwitchRefused', { to: route, refused: ROUTE_REFUSALS.includes(refused) ? t(`routeRefused.${refused}`) : refused })
          }
          const label = source === 'auto'
            ? (ROUTE_TRIGGERS.includes(trigger) ? t(`routeTrigger.${trigger}`) : (trigger || '—'))
            : (ROUTE_SOURCES.includes(source) ? t(`routeSource.${source}`) : (source || '—'))
          return t(skipped.length > 0 ? 'event.routeSwitchSkipped' : 'event.routeSwitch', {
            from: event.from ?? '?',
            to: event.to?.provider ? `${event.to.provider}/${event.to.model ?? '?'}` : route,
            source: label,
            routes: skipped.join(', '),
          })
        }
        case 'handoff_seen':
          return t('event.handoffSeen', { handoff: event.handoff ?? t('common.unknown') })
        case 'decision_nudge':
          return t('event.decisionNudge', { turn: typeof event.meta?.turn === 'number' ? n(event.meta.turn) : '—' })
        case 'compaction_blocked': {
          const trigger = typeof event.meta?.trigger === 'string' ? event.meta.trigger : ''
          return t('event.compactionBlocked', {
            trigger: COMPACTION_TRIGGERS.includes(trigger) ? t(`compactionTrigger.${trigger}`) : (trigger || '—'),
            method: COMPACTION_METHODS.includes(event.meta?.method) ? t(`compactionMethod.${event.meta.method}`) : (event.meta?.method ?? '—'),
            threshold: typeof event.meta?.threshold === 'number' ? n(event.meta.threshold) : '—',
            pressure: typeof event.pressureTokens === 'number' ? n(event.pressureTokens) : '—',
          }) + (event.meta?.unverified === true ? t('compactionUnverified') : '')
        }
        case 'compaction_guard': {
          const state = event.meta?.state
          const key = state === 'lost' ? 'event.compactionGuardLost' : state === 'failed' ? 'event.compactionGuardFailed' : 'event.compactionGuardArmed'
          return t(key, {
            reason: event.meta?.reason ?? event.meta?.error ?? '—',
            trigger: event.meta?.trigger ?? event.meta?.reason ?? '—',
          })
        }
        default:
          return typeof event?.kind === 'string' ? event.kind : ''
      }
    }

    function eventSub(event, config, t) {
      const parts = [workspaceLabel(config, event?.workspaceId), t('event.session', { id: shortId(event?.sessionId) })]
      if (event?.origin === 'backfill') parts.push(t('event.originBackfill'))
      return parts.join(' · ')
    }

    function EventList({ events, config, t, locale }) {
      return h('ul', { className: 'sr-events', 'aria-label': t('events.title') },
        events.map((event, index) => h('li', { key: event.id ?? `${String(event.at)}-${index}`, className: 'sr-event' },
          h('span', { className: 'sr-event-time' }, formatDateTime(event.at, locale)),
          kindTag(event.kind, t),
          h('div', { className: 'sr-event-body' },
            h('div', { className: 'sr-event-detail' }, eventDetail(event, t, locale)),
            h('div', { className: 'sr-event-sub' }, eventSub(event, config, t))))))
    }

    function Notice({ notice, t }) {
      if (notice === null || notice === undefined) return null
      const error = notice.error === null || notice.error === undefined ? null : notice.error
      return h('div', { className: 'sr-toast', 'data-level': notice.level ?? 'info', role: notice.level === 'error' ? 'alert' : 'status' },
        notice.title ? h('span', { className: 'sr-toast-title' }, notice.title) : null,
        notice.text ? h('span', { className: 'sr-toast-detail' }, notice.text) : null,
        notice.detail ? h('span', { className: 'sr-toast-detail' }, notice.detail) : null,
        error !== null ? h('span', { className: 'sr-toast-detail' }, `${errorText(error, t)} (${error.code})`) : null)
    }

    // -----------------------------------------------------------------------
    // Tabs
    // -----------------------------------------------------------------------

    const TABS = [
      { id: 'overview', labelKey: 'tab.overview' },
      { id: 'stats', labelKey: 'tab.stats' },
      { id: 'settings', labelKey: 'tab.settings' },
      { id: 'ledger', labelKey: 'tab.ledger' },
    ]

    /**
     * Tabs with roving focus: the selected tab is in the page's tab order,
     * Arrow / Home / End move the selection (and the focus) inside the list.
     */
    function Tabs({ active, onSelect, tabRefs, t }) {
      const onKeyDown = (event) => {
        const key = event?.key
        if (key !== 'ArrowRight' && key !== 'ArrowLeft' && key !== 'Home' && key !== 'End') return
        const current = Math.max(0, TABS.findIndex(tab => tab.id === active))
        const last = TABS.length - 1
        let next = current
        if (key === 'ArrowRight') next = current >= last ? 0 : current + 1
        else if (key === 'ArrowLeft') next = current <= 0 ? last : current - 1
        else if (key === 'Home') next = 0
        else if (key === 'End') next = last
        if (event?.preventDefault) event.preventDefault()
        if (event?.stopPropagation) event.stopPropagation()
        onSelect(TABS[next].id)
        const target = tabRefs.current[next]
        if (target !== null && target !== undefined && typeof target.focus === 'function') target.focus()
      }
      return h('div', { className: 'sr-tabs', role: 'tablist', 'aria-label': t('tab.label'), onKeyDown },
        TABS.map((tab, index) => {
          const selected = tab.id === active
          return h('button', {
            key: tab.id,
            ref: (element) => { tabRefs.current[index] = element },
            type: 'button',
            className: 'sr-tab',
            role: 'tab',
            id: `sr-tab-${tab.id}`,
            'aria-selected': selected ? 'true' : 'false',
            'aria-controls': `sr-panel-${tab.id}`,
            tabIndex: selected ? 0 : -1,
            'data-active': selected ? 'true' : 'false',
            onClick: () => onSelect(tab.id),
          }, t(tab.labelKey))
        }))
    }

    // -----------------------------------------------------------------------
    // Overview
    // -----------------------------------------------------------------------

    function BackfillStrip({ backfill, pending, notice, t, locale, onBackfill }) {
      const info = backfill ?? {}
      const summary = info.lastSummary ?? null
      const running = info.running === true
      const parts = []
      if (running) parts.push(t('backfill.running'))
      else if (typeof info.lastRunAt === 'number' && info.lastRunAt > 0) {
        parts.push(t('backfill.lastRun', {
          time: formatDateTime(info.lastRunAt, locale, { withSeconds: false }),
          files: formatInt(summary?.filesScanned ?? 0, locale),
          seen: formatInt(summary?.filesSeen ?? 0, locale),
          events: formatInt(summary?.eventsImported ?? 0, locale),
        }))
      } else {
        parts.push(t('backfill.never'))
      }
      if (info.auto === false) parts.push(t('backfill.autoOff'))
      else if (!(info.rescanMinutes > 0)) parts.push(t('backfill.autoOnce'))
      else {
        parts.push(t('backfill.autoOn', {
          minutes: formatInt(info.rescanMinutes, locale),
          next: typeof info.nextAutoAt === 'number' && info.nextAutoAt > 0 ? formatDateTime(info.nextAutoAt, locale, { withSeconds: false }) : '—',
        }))
      }
      return h('div', { className: 'sr-strip' },
        h('div', { className: 'sr-strip-text' },
          h(Tag, { tone: running ? 'warn' : 'idle' }, t('backfill.title')),
          ' ',
          parts.join(' · ')),
        h('div', { className: 'sr-strip-actions' },
          h(Notice, { notice, t }),
          h(Btn, { xs: true, onClick: onBackfill, disabled: pending === true || running }, pending === true ? t('common.working') : t('backfill.run'))))
    }

    function OverviewTab({ state, config, t, locale, backfillPending, backfillNotice, onBackfill }) {
      const kpi = state?.kpi ?? {}
      const sessions = Array.isArray(state?.recentSessions) ? state.recentSessions : []
      const events = Array.isArray(state?.recentEvents) ? state.recentEvents : []
      const isEmpty = sessions.length === 0 && events.length === 0 && !(kpi.handoffs > 0) && !(kpi.monitoredSessions > 0)
      const compaction = state?.compaction
      const compactionEngine = compaction && typeof compaction === 'object' && typeof compaction.engine === 'boolean' ? compaction.engine : null
      const compactionWhy = compaction?.detail?.lastError ?? compaction?.detail?.lostReason ?? compaction?.detail?.inject
      return h('div', null,
        h(BackfillStrip, { backfill: state?.backfill, pending: backfillPending, notice: backfillNotice, t, locale, onBackfill }),
        compactionEngine !== null
          ? h('div', { className: 'sr-strip' }, h('div', { className: 'sr-strip-text' },
            h(Tag, { tone: compactionEngine ? 'ok' : 'err' }, t('overview.compactionGuard')),
            ' ',
            compactionEngine
              ? `engine: true (engines: ${typeof compaction.engines === 'number' ? compaction.engines : 1})`
              : `engine: false${!compactionWhy ? '' : ` — ${compactionWhy}`}`))
          : null,
        h('div', { className: 'sr-kpis' },
          h(KpiCard, { label: t('kpi.monitored'), value: formatInt(kpi.monitoredSessions, locale), hint: t('kpi.monitoredHint', { active: formatInt(kpi.activeSessions, locale) }) }),
          h(KpiCard, { label: t('kpi.relayDue'), value: formatInt(kpi.relayDue, locale), hint: t('kpi.relayDueHint', { peak: formatInt(kpi.peakPressure, locale) }) }),
          h(KpiCard, { label: t('kpi.handoffs'), value: formatInt(kpi.handoffs, locale), hint: t('kpi.handoffsHint') }),
          h(KpiCard, { label: t('kpi.avgActive'), value: formatDuration(kpi.avgActiveMs, t, locale), hint: t('kpi.avgActiveHint', { total: formatDuration(kpi.totalActiveMs, t, locale) }) })),
        isEmpty
          ? h('div', { className: 'sr-table-wrap' }, h(Empty, { title: t('overview.empty'), hint: t('overview.emptyHint') }))
          : h('div', null,
            h(Section, {
              id: 'sr-sessions-title',
              title: t('sessions.title'),
              sub: t('sessions.count', { n: formatInt(sessions.length, locale) }),
            }, h(DataTable, { columns: sessionColumns({ config, thresholds: state?.thresholds, t, locale, compact: true }), rows: sessions, caption: t('sessions.title'), empty: t('sessions.empty') })),
            h(Section, {
              id: 'sr-events-title',
              title: t('events.title'),
              sub: t('events.count', { n: formatInt(events.length, locale) }),
            }, events.length === 0
              ? h('div', { className: 'sr-table-wrap' }, h(Empty, { title: t('events.empty') }))
              : h(EventList, { events, config, t, locale }))))
    }

    // -----------------------------------------------------------------------
    // Statistics
    // -----------------------------------------------------------------------

    /**
     * Daily relay_due / handoffs as a pure SVG column chart: no chart
     * library, a `<title>` tooltip per day, and an invisible full-height hit
     * area so a day without events can still be inspected.
     */
    function BarChart({ days, t, locale }) {
      const list = (Array.isArray(days) ? days : []).filter(day => day !== null && day !== undefined)
      const padLeft = 40
      const padRight = 12
      const padTop = 12
      const padBottom = 28
      const width = Math.max(640, list.length * 16 + padLeft + padRight)
      const height = 220
      const plotWidth = Math.max(1, width - padLeft - padRight)
      const plotHeight = height - padTop - padBottom
      const maxRaw = list.reduce((peak, day) => Math.max(peak, Number(day.relayDue) || 0, Number(day.handoffs) || 0), 0)
      const max = niceCeiling(maxRaw)
      const slot = list.length > 0 ? plotWidth / list.length : plotWidth
      const barWidth = Math.max(1, Math.min(16, slot * 0.3))
      const bottom = padTop + plotHeight
      const yOf = value => bottom - (value / max) * plotHeight
      const radius = Math.min(2, barWidth / 2)
      const labelStep = Math.max(1, Math.ceil(list.length / 8))
      return h('div', { className: 'sr-chart' },
        h('svg', {
          className: 'sr-chart-svg',
          viewBox: `0 0 ${width} ${height}`,
          role: 'img',
          'aria-label': t('stats.chartTitle'),
          style: { minWidth: `${width}px` },
        },
        [0, 0.5, 1].map(ratio => h('g', { key: `grid-${ratio}` },
          h('line', { className: 'sr-chart-grid', x1: padLeft, x2: padLeft + plotWidth, y1: yOf(max * ratio), y2: yOf(max * ratio) }),
          h('text', { className: 'sr-chart-text', x: padLeft - 8, y: yOf(max * ratio) + 4, textAnchor: 'end' }, formatInt(max * ratio, locale)))),
        list.map((day, index) => {
          const center = padLeft + slot * (index + 0.5)
          const relay = Number(day.relayDue) || 0
          const handoffs = Number(day.handoffs) || 0
          const relayHeight = (relay / max) * plotHeight
          const handoffHeight = (handoffs / max) * plotHeight
          return h('g', { key: day.date ?? index },
            h('rect', { 'data-series': 'relayDue', x: center - barWidth - 1, y: bottom - relayHeight, width: barWidth, height: relayHeight, rx: radius, fill: 'var(--dsw-alias-brand-primary)' }),
            h('rect', { 'data-series': 'handoffs', x: center + 1, y: bottom - handoffHeight, width: barWidth, height: handoffHeight, rx: radius, fill: 'var(--dsw-alias-state-success-primary)' }),
            h('rect', { x: center - slot / 2, y: padTop, width: slot, height: plotHeight, fill: 'transparent' },
              h('title', null, t('stats.chartTip', { date: day.date ?? '—', relayDue: formatInt(relay, locale), handoffs: formatInt(handoffs, locale) }))),
            index % labelStep === 0 || index === list.length - 1
              ? h('text', { className: 'sr-chart-text', x: center, y: bottom + 18, textAnchor: 'middle' }, String(day.date ?? '').slice(5))
              : null)
        }),
        h('line', { className: 'sr-chart-grid', x1: padLeft, x2: padLeft + plotWidth, y1: bottom, y2: bottom }),
        maxRaw === 0
          ? h('text', { className: 'sr-chart-text', x: padLeft + plotWidth / 2, y: padTop + plotHeight / 2, textAnchor: 'middle' }, t('stats.chartEmpty'))
          : null))
    }

    function ChartLegend({ t }) {
      return h('div', { className: 'sr-legend' },
        h('span', null, h('span', { className: 'sr-swatch', 'data-series': 'relayDue', 'aria-hidden': true }), t('stats.legend.relayDue')),
        h('span', null, h('span', { className: 'sr-swatch', 'data-series': 'handoffs', 'aria-hidden': true }), t('stats.legend.handoffs')))
    }

    function StatsTab({ view, status, error, range, thresholds, exportNotice, t, locale, onRange, onExportCsv, onExportJson, onRetry, refreshing }) {
      const data = view?.data ?? null
      const toolbar = h('div', { className: 'sr-toolbar' },
        h('div', { className: 'sr-toolbar-group', role: 'group', 'aria-label': t('stats.range') },
          RANGES.map(value => h('button', {
            key: value,
            type: 'button',
            className: 'sr-chipbtn',
            'aria-pressed': range === value ? 'true' : 'false',
            onClick: () => onRange(value),
          }, t(`range.${value}`)))),
        h('div', { className: 'sr-toolbar-group', role: 'group', 'aria-label': t('stats.export') },
          h(Btn, { onClick: onExportCsv, disabled: data === null }, t('stats.exportCsv')),
          h(Btn, { onClick: onExportJson, disabled: data === null }, t('stats.exportJson'))))

      if (data === null) {
        if (status === 'error') {
          return h('div', null, toolbar, h(ErrorBanner, { error, title: t('stats.failed'), t, onRetry, retrying: refreshing === true }))
        }
        return h('div', null, toolbar, h(Loading, { t }))
      }

      const totals = data.totals ?? {}
      const byWorkspace = Array.isArray(data.byWorkspace) ? data.byWorkspace : []
      const byReviewer = Array.isArray(data.byReviewer) ? data.byReviewer : []
      const sessions = Array.isArray(data.sessions) ? data.sessions : []
      const config = { workspaces: byWorkspace.map(row => ({ id: row.workspaceId, label: row.label })) }
      return h('div', null,
        toolbar,
        h(Notice, { notice: exportNotice, t }),
        h('div', { className: 'sr-summary' },
          h(SummaryItem, { label: t('kpi.monitored'), value: formatInt(totals.monitoredSessions, locale) }),
          h(SummaryItem, { label: t('kpi.relayDue'), value: formatInt(totals.relayDue, locale) }),
          h(SummaryItem, { label: t('kpi.handoffs'), value: formatInt(totals.handoffs, locale) }),
          h(SummaryItem, { label: t('col.failovers'), value: formatInt(totals.failovers, locale) }),
          h(SummaryItem, { label: t('kpi.avgActive'), value: formatDuration(totals.avgActiveMs, t, locale) }),
          h('span', { className: 'sr-muted' }, t('stats.generatedAt', { time: formatDateTime(data.generatedAt, locale) }))),
        h(Section, { id: 'sr-chart-title', title: t('stats.chartTitle'), sub: t(`range.${data.range ?? range}`) },
          h(BarChart, { days: data.byDay, t, locale }),
          h(ChartLegend, { t })),
        h(Section, { id: 'sr-ws-title', title: t('stats.byWorkspace') },
          h(DataTable, {
            caption: t('stats.byWorkspace'),
            rows: byWorkspace,
            empty: t('stats.tableEmpty'),
            columns: [
              { key: 'label', label: t('col.workspace'), render: row => h('span', { title: row.workspaceId }, row.label ?? row.workspaceId ?? '—') },
              { key: 'workspaceId', label: t('col.workspaceId'), render: row => h('span', { className: 'sr-mono sr-muted' }, row.workspaceId ?? '—') },
              { key: 'sessions', label: t('col.sessions'), num: true, render: row => formatInt(row.sessions, locale) },
              { key: 'relayDue', label: t('col.relayDue'), num: true, render: row => formatInt(row.relayDue, locale) },
              { key: 'handoffs', label: t('col.handoffs'), num: true, render: row => formatInt(row.handoffs, locale) },
            ],
          })),
        h(Section, { id: 'sr-reviewer-title', title: t('stats.byReviewer') },
          h(DataTable, {
            caption: t('stats.byReviewer'),
            rows: byReviewer,
            empty: t('stats.tableEmpty'),
            columns: [
              { key: 'model', label: t('col.reviewer'), render: row => h('span', { className: 'sr-mono' }, row.provider ? `${row.provider}/${row.model}` : row.model ?? '—') },
              { key: 'picks', label: t('col.picks'), num: true, render: row => formatInt(row.picks, locale) },
              { key: 'handoffs', label: t('col.handoffs'), num: true, render: row => formatInt(row.handoffs, locale) },
            ],
          })),
        h(Section, { id: 'sr-session-detail-title', title: t('stats.sessions'), sub: t('sessions.count', { n: formatInt(sessions.length, locale) }) },
          h(DataTable, {
            caption: t('stats.sessions'),
            rows: sessions,
            scroll: true,
            empty: t('stats.tableEmpty'),
            columns: sessionColumns({ config, thresholds, t, locale, compact: false }),
          })))
    }

    // -----------------------------------------------------------------------
    // Settings
    // -----------------------------------------------------------------------

    const THRESHOLD_LABEL_KEYS = {
      softThresholdTokens: 'threshold.soft',
      thresholdTokens: 'threshold.hard',
      emergencyThresholdTokens: 'threshold.emergency',
    }
    /**
     * Slider bounds stop short of the host limits so that a dragged line can
     * always push its neighbours to a valid position; typed numbers use the
     * host limits themselves.
     */
    const SLIDER_BOUNDS = {
      softThresholdTokens: [LIMITS.minTokens, LIMITS.maxTokens - 2 * LIMITS.stepTokens],
      thresholdTokens: [LIMITS.minTokens + LIMITS.stepTokens, LIMITS.maxTokens],
      emergencyThresholdTokens: [LIMITS.minTokens + 2 * LIMITS.stepTokens, LIMITS.maxEmergencyTokens - (LIMITS.maxEmergencyTokens % LIMITS.stepTokens)],
    }
    const MATCH_LABEL_KEYS = { path: 'settings.matchPath', 'project-id': 'settings.matchProjectId' }
    const STRATEGY_LABEL_KEYS = { 'first-available': 'reviewers.strategyFirstAvailable', priority: 'reviewers.strategyPriority' }
    const EFFORT_LABEL_KEYS = { off: 'effort.off', low: 'effort.low', medium: 'effort.medium', high: 'effort.high', max: 'effort.max' }

    function IssueList({ kind, items, t }) {
      if (items === null || items === undefined || items.length === 0) return null
      return h('ul', { className: kind === 'warning' ? 'sr-warning-list' : 'sr-error-list' },
        items.map((item, index) => h('li', { key: index }, typeof item === 'string'
          ? item
          : t('settings.issueAt', { field: item.field, message: item.text }))))
    }

    /** Label + control + one line that is either the inline error or the hint. */
    function Field({ label, htmlFor, hint, error, slim, children }) {
      const lineId = htmlFor ? `${htmlFor}-hint` : undefined
      return h('div', { className: slim === true ? 'sr-field sr-field-slim' : 'sr-field' },
        label ? h('label', { className: 'sr-label', htmlFor }, label) : null,
        children,
        error
          ? h('span', { className: 'sr-error', id: lineId }, error)
          : (hint ? h('span', { className: 'sr-hint', id: lineId }, hint) : null))
    }

    function TextInput({ id, name, value, placeholder, title, error, disabled, onChange, onKeyDown }) {
      return h('input', {
        id,
        name,
        type: 'text',
        className: 'sr-input sr-input-xs',
        value: value ?? '',
        placeholder,
        title,
        disabled: disabled === true,
        'aria-invalid': error ? 'true' : 'false',
        // The `-hint` line only exists for an error: `Field` is given no
        // `hint` for the text inputs (the tooltip carries it), so the
        // reference would dangle without one.
        ...(error ? { 'aria-describedby': `${id}-hint` } : {}),
        onChange: event => onChange(event?.target?.value ?? ''),
        ...(typeof onKeyDown === 'function' ? { onKeyDown } : {}),
      })
    }

    function NumberInput({ id, name, value, min, max, step, error, onChange }) {
      return h('input', {
        id,
        name,
        type: 'number',
        className: 'sr-input sr-input-num',
        min,
        max,
        step: step ?? 1,
        value: value === null || value === undefined ? '' : String(value),
        'aria-invalid': error ? 'true' : 'false',
        'aria-describedby': `${id}-hint`,
        onChange: event => onChange(parseNumberInput(event?.target?.value)),
      })
    }

    function SwitchRow({ id, checked, onChange, title, hint, disabled }) {
      return h('div', { className: 'sr-switchrow' },
        h(Switch, { checked, onChange, disabled, labelledBy: `${id}-label` }),
        h('div', { className: 'sr-switchrow-main' },
          h('div', { className: 'sr-switchrow-title', id: `${id}-label` }, title),
          hint ? h('div', { className: 'sr-hint' }, hint) : null))
    }

    function NumberRow({ name, label, value, min, max, error, hint, onChange, t, locale }) {
      return h('div', { className: 'sr-numrow' },
        h(Field, {
          label,
          htmlFor: `sr-${name}`,
          error,
          hint: error ? undefined : `${t('settings.rangeHint', { min: formatInt(min, locale), max: formatInt(max, locale) })}${typeof hint === 'string' && hint !== '' ? ` · ${hint}` : ''}`,
        }),
        h(NumberInput, { id: `sr-${name}`, name, value, min, max, error, onChange }))
    }

    function GeneralCard({ draft, t, onField }) {
      return h('section', { className: 'sr-card', 'aria-labelledby': 'sr-general-title' },
        h('h3', { className: 'sr-card-title', id: 'sr-general-title' }, t('settings.general')),
        h('div', { className: 'sr-grid2' },
          h(SwitchRow, {
            id: 'sr-enabled',
            checked: draft.enabled === true,
            onChange: value => onField('enabled', value),
            title: t('settings.enabledTitle'),
            hint: draft.enabled === true ? t('status.enabledHint') : t('status.disabledHint'),
          }),
          h(SwitchRow, {
            id: 'sr-inject',
            checked: draft.injectOnThreshold === true,
            onChange: value => onField('injectOnThreshold', value),
            title: t('settings.injectTitle'),
            hint: t('settings.injectHint'),
          })))
    }

    /** One threshold: number input, slider, share of the context window, inline error. */
    function ThresholdField({ name, label, value, inputMin, inputMax, sliderMin, sliderMax, ratio, error, t, locale, onChange, onSlide }) {
      const invalid = typeof error === 'string' && error !== ''
      const safeValue = typeof value === 'number' && Number.isFinite(value) ? value : sliderMin
      const id = `sr-${name}`
      return h('div', { className: 'sr-thr' },
        h('div', { className: 'sr-thr-head' },
          h('label', { className: 'sr-thr-label', htmlFor: id }, label),
          h('span', { className: 'sr-thr-ratio' }, ratio === null ? '' : t('threshold.ratioOfWindow', { percent: formatPercent(ratio) }))),
        h('div', { className: 'sr-thr-inputs' },
          h(NumberInput, { id, name, value, min: inputMin, max: inputMax, step: LIMITS.stepTokens, error, onChange }),
          h('span', { className: 'sr-thr-formatted' },
            value === null || value === undefined ? t('threshold.empty') : `${formatInt(value, locale)} ${t('unit.tokens')}`)),
        h('input', {
          className: 'sr-range',
          type: 'range',
          name: `${name}.range`,
          min: sliderMin,
          max: sliderMax,
          step: LIMITS.stepTokens,
          value: safeValue,
          'aria-label': t('threshold.sliderLabel', { name: label }),
          onChange: event => onSlide(Number(event?.target?.value)),
        }),
        invalid
          ? h('span', { className: 'sr-error', id: `${id}-hint` }, error)
          : h('span', { className: 'sr-hint', id: `${id}-hint` }, t('threshold.hint', {
            min: formatInt(inputMin, locale),
            max: formatInt(inputMax, locale),
            step: formatInt(LIMITS.stepTokens, locale),
          })))
    }

    /** Where the three lines sit inside the context window (0 … 100%). */
    function RatioTrack({ soft, hard, emergency, contextWindow, t, locale }) {
      if (!(contextWindow > 0)) return null
      const at = value => clamp((value / contextWindow) * 100, 0, 100)
      const mark = (line, value, label) => (typeof value === 'number' && Number.isFinite(value)
        ? h('span', {
          className: 'sr-ratio-mark',
          'data-line': line,
          style: { left: `${at(value)}%` },
          title: `${label} ${formatPercent(value / contextWindow)}`,
        })
        : null)
      return h('div', { className: 'sr-ratio' },
        h('div', {
          className: 'sr-ratio-track',
          role: 'img',
          'aria-label': t('threshold.ratioLabel', {
            soft: formatPercent(soft / contextWindow),
            hard: formatPercent(hard / contextWindow),
            emergency: formatPercent(emergency / contextWindow),
          }),
        }, mark('softThresholdTokens', soft, t('threshold.soft')), mark('thresholdTokens', hard, t('threshold.hard')), mark('emergencyThresholdTokens', emergency, t('threshold.emergency'))),
        h('div', { className: 'sr-ratio-labels' },
          h('span', null, '0'),
          h('span', null, t('threshold.contextWindowValue', { value: formatInt(contextWindow, locale) })),
          h('span', null, '100%')))
    }

    function ThresholdCard({ draft, thresholds, contextWindow, ratioWarning, t, locale, onValue, onSlide, onPreset, onContextWindow }) {
      const ratioOf = value => (typeof value === 'number' && Number.isFinite(value) && contextWindow > 0 ? value / contextWindow : null)
      const contextRatio = ratioOf(draft.thresholdTokens)
      return h('section', { className: 'sr-card', 'aria-labelledby': 'sr-thresholds-title' },
        h('h3', { className: 'sr-card-title', id: 'sr-thresholds-title' }, t('settings.thresholds')),
        h('p', { className: 'sr-card-hint' }, t('settings.thresholdsHint')),
        h('div', { className: 'sr-presets' },
          h('span', { id: 'sr-preset-label' }, t('threshold.presets')),
          PRESETS.map(preset => h(Btn, {
            key: preset.id,
            xs: true,
            'aria-describedby': 'sr-preset-label',
            onClick: () => onPreset(preset.id),
          }, t(`threshold.preset.${preset.id}`)))),
        h('div', { className: 'sr-thr-grid' },
          THRESHOLD_KEYS.map(key => h(ThresholdField, {
            key,
            name: key,
            label: t(THRESHOLD_LABEL_KEYS[key]),
            value: draft[key],
            inputMin: LIMITS.minTokens,
            inputMax: key === 'emergencyThresholdTokens' ? LIMITS.maxEmergencyTokens : LIMITS.maxTokens,
            sliderMin: SLIDER_BOUNDS[key][0],
            sliderMax: SLIDER_BOUNDS[key][1],
            ratio: ratioOf(draft[key]),
            error: thresholds[key] ?? null,
            t,
            locale,
            onChange: value => onValue(key, value),
            onSlide: value => onSlide(key, value),
          }))),
        h('div', { className: 'sr-numrow' },
          h(Field, { label: t('threshold.contextWindow'), htmlFor: 'sr-context-window', hint: t('threshold.contextWindowHint') }),
          h('input', {
            id: 'sr-context-window',
            name: 'contextWindow',
            type: 'number',
            className: 'sr-input sr-input-num',
            min: 1,
            step: 1000,
            value: contextWindow === null ? '' : String(contextWindow),
            'aria-describedby': 'sr-context-window-hint',
            onChange: event => onContextWindow(parseNumberInput(event?.target?.value)),
          })),
        contextRatio === null
          ? null
          : h('p', { className: 'sr-hint' }, t('threshold.ratioSummary', {
            soft: formatPercent(ratioOf(draft.softThresholdTokens)),
            hard: formatPercent(ratioOf(draft.thresholdTokens)),
            emergency: formatPercent(ratioOf(draft.emergencyThresholdTokens)),
          })),
        ratioWarning ? h('p', { className: 'sr-warn', role: 'status' }, ratioWarning) : null,
        h(RatioTrack, {
          soft: draft.softThresholdTokens,
          hard: draft.thresholdTokens,
          emergency: draft.emergencyThresholdTokens,
          contextWindow,
          t,
          locale,
        }))
    }

    function WorkspaceCard({ rules, groupIssues, seen, canAdd, fullAccess, t, locale, onPatch, onRemove, onMove, onAdd, onAddSeen }) {
      const rowIssue = index => groupIssues.rows.find(row => row.index === index) ?? null
      const unmatched = seen.filter(row => row.matched !== true && !rules.some(rule => rule.match !== 'project-id' && String(rule.path ?? '').trim() === row.cwd))
      const authorizedPaths = new Set(Array.isArray(fullAccess?.paths) ? fullAccess.paths : [])
      const authorizedCount = rules.filter(rule => rule.match !== 'project-id' && authorizedPaths.has(String(rule.path ?? '').trim())).length
      // `pathCount` is the file's total; the host only reports paths that a
      // configured rule can use, so an old host without the count falls back
      // to what it did report.
      const pathCount = Number.isFinite(fullAccess?.pathCount) ? fullAccess.pathCount : authorizedPaths.size
      const hiddenCount = Number.isFinite(fullAccess?.hiddenCount) ? fullAccess.hiddenCount : 0
      return h('section', { className: 'sr-card', 'aria-labelledby': 'sr-workspaces-title' },
        h('h3', { className: 'sr-card-title', id: 'sr-workspaces-title' }, t('settings.workspaces'), ` (${formatInt(rules.length, locale)}/${formatInt(LIMITS.maxWorkspaces, locale)})`),
        h('p', { className: 'sr-card-hint' }, t('settings.workspacesHint')),
        h(IssueList, { items: groupIssues.group, t }),
        h('div', { className: 'sr-list' }, rules.map((rule, index) => {
          const issue = rowIssue(index)
          const projectId = rule.match === 'project-id'
          const valueId = `sr-ws-${index}-value`
          const labelId = `sr-ws-${index}-label`
          return h('div', { className: 'sr-row', key: rule.id ?? index },
            h('span', { className: 'sr-row-index', 'aria-hidden': true }, String(index + 1)),
            h('div', { className: 'sr-row-main' },
              h('div', { className: 'sr-row-fields' },
                h('div', { className: 'sr-field sr-field-slim' },
                  h('label', { className: 'sr-label', htmlFor: `sr-ws-${index}-match` }, t('settings.workspaceMatch')),
                  h('select', {
                    id: `sr-ws-${index}-match`,
                    name: `workspaces.${index}.match`,
                    className: 'sr-input sr-select sr-input-xs',
                    value: projectId ? 'project-id' : 'path',
                    onChange: event => onPatch(index, { match: event?.target?.value === 'project-id' ? 'project-id' : 'path' }),
                  }, MATCH_KINDS.map(kind => h('option', { key: kind, value: kind }, t(MATCH_LABEL_KEYS[kind]))))),
                h(Field, {
                  label: projectId ? t('settings.projectId') : t('settings.path'),
                  htmlFor: valueId,
                  error: issue !== null && (issue.key === 'path' || issue.key === 'projectId') ? issue.text : undefined,
                  children: h(TextInput, {
                    id: valueId,
                    name: `workspaces.${index}.${projectId ? 'projectId' : 'path'}`,
                    value: projectId ? rule.projectId : rule.path,
                    placeholder: projectId ? 'the-project-id' : '/absolute/path/to/project',
                    title: projectId ? t('settings.projectIdHint') : t('settings.pathHint'),
                    error: issue !== null && (issue.key === 'path' || issue.key === 'projectId'),
                    onChange: value => onPatch(index, projectId ? { projectId: value } : { path: value }),
                  }),
                }),
                h(Field, {
                  label: t('settings.label'),
                  htmlFor: labelId,
                  error: issue !== null && issue.key === 'label' ? issue.text : undefined,
                  children: h(TextInput, {
                    id: labelId,
                    name: `workspaces.${index}.label`,
                    value: rule.label,
                    placeholder: t('settings.labelPlaceholder'),
                    error: issue !== null && issue.key === 'label',
                    onChange: value => onPatch(index, { label: value }),
                  }),
                }),
              issue !== null && issue.key !== 'path' && issue.key !== 'projectId' && issue.key !== 'label' ? h('span', { className: 'sr-error' }, issue.text) : null),
              // Read-only: the flag lives in the host authorization file, not
              // in the config this page saves. A project rule is never
              // authorisable; a path rule is authorised only when its exact
              // path is listed.
              h('div', { className: 'sr-rule-note' },
                projectId
                  ? h(Tag, { tone: 'idle', title: t('settings.fullAccessRuleProjectHint') }, t('settings.fullAccessRuleProject'))
                  : h(Tag, { tone: authorizedPaths.has(String(rule.path ?? '').trim()) ? 'ok' : 'idle' },
                    authorizedPaths.has(String(rule.path ?? '').trim()) ? t('settings.fullAccessRuleOn') : t('settings.fullAccessRuleOff')))),
            h('div', { className: 'sr-row-actions' },
              h(Btn, { icon: true, 'aria-label': t('common.moveUp'), title: t('common.moveUp'), disabled: index === 0, onClick: () => onMove(index, -1) }, '↑'),
              h(Btn, { icon: true, 'aria-label': t('common.moveDown'), title: t('common.moveDown'), disabled: index === rules.length - 1, onClick: () => onMove(index, 1) }, '↓'),
              h(Btn, { icon: true, danger: true, 'aria-label': t('common.remove'), title: t('common.remove'), onClick: () => onRemove(index) }, '×')))
        })),
        // Read-only authorization state: the page can explain and display it,
        // but nothing here can write it. Shown even when no rule exists yet.
        h('div', { className: 'sr-fullaccess' },
          h('h4', { className: 'sr-fullaccess-title' }, t('settings.fullAccessTitle')),
          h('p', { className: 'sr-hint' }, t('settings.fullAccessHint')),
          h('p', { className: 'sr-hint' }, t('settings.fullAccessFile'), h('code', null, fullAccess?.file ?? 'session-relay/full-access.json')),
          fullAccess === null || fullAccess === undefined
            ? h('p', { className: 'sr-hint' }, t('settings.fullAccessUnknown'))
            : null,
          fullAccess?.status === 'absent' ? h('p', { className: 'sr-hint' }, t('settings.fullAccessMissing')) : null,
          fullAccess?.status === 'invalid'
            ? h('p', { className: 'sr-warn', role: 'alert' }, t('settings.fullAccessInvalid', { code: fullAccess.error?.code ?? 'unknown' }))
            : null,
          fullAccess?.status === 'ok'
            ? h('div', null,
              h('p', { className: 'sr-hint' }, t('settings.fullAccessPaths', { n: formatInt(pathCount, locale) })),
              Array.isArray(fullAccess.paths) && fullAccess.paths.length > 0
                ? h('ul', { className: 'sr-fullaccess-paths' }, fullAccess.paths.map(path => h('li', { key: path }, h('code', null, path))))
                : null,
              hiddenCount > 0 ? h('p', { className: 'sr-hint' }, t('settings.fullAccessHidden', { n: formatInt(hiddenCount, locale) })) : null)
            : null,
          h('pre', { className: 'sr-fullaccess-example' }, t('settings.fullAccessFileExample')),
          authorizedCount > 0 ? h('p', { className: 'sr-warn', role: 'status' }, t('settings.fullAccessActive', { n: formatInt(authorizedCount, locale) })) : null,
          h('p', { className: 'sr-hint' }, t('settings.fullAccessSessionGuard'))),
        rules.length === 0 ? h('p', { className: 'sr-hint' }, t('settings.workspacesEmpty')) : null,
        h('div', { className: 'sr-addbar' },
          h('div', { className: 'sr-addbar-actions' },
            h(Btn, { onClick: () => onAdd('path'), disabled: canAdd !== true }, t('settings.addPath')),
            h(Btn, { onClick: () => onAdd('project-id'), disabled: canAdd !== true }, t('settings.addProject'))),
          h('div', { className: 'sr-field' },
            h('label', { className: 'sr-label', htmlFor: 'sr-ws-seen' }, t('settings.addSeen')),
            h('select', {
              id: 'sr-ws-seen',
              name: 'workspaces.addSeen',
              className: 'sr-input sr-select sr-input-xs',
              value: '',
              disabled: canAdd !== true || unmatched.length === 0,
              onChange: event => {
                const value = event?.target?.value
                if (typeof value === 'string' && value !== '') onAddSeen(value)
              },
            },
            h('option', { value: '' }, unmatched.length === 0 ? t('settings.noSeen') : t('settings.pickSeen')),
            unmatched.map(row => h('option', { key: row.cwd, value: row.cwd }, row.cwd))))),
        seen.length === 0 ? null : h('div', { className: 'sr-seen' },
          t('settings.seenTitle', { n: formatInt(seen.length, locale) }),
          h('div', { className: 'sr-seen-list' }, seen.slice(0, 8).map(row => h('div', { className: 'sr-seen-row', key: row.cwd },
            h('span', { className: 'sr-seen-path', title: row.cwd }, row.cwd),
            h(Tag, { tone: row.matched === true ? 'ok' : 'idle' },
              row.matched === true ? t('settings.seenMatched', { label: row.label ?? row.workspaceId ?? '' }) : t('settings.seenUnmatched')))))))
    }

    /** One candidate's catalog fact. "Listed" is all it ever claims. */
    function catalogTag(entry, t) {
      if (entry === null || entry === undefined || entry.catalogAvailable === null || entry.catalogAvailable === undefined) {
        return h(Tag, { tone: 'muted' }, t('reviewers.notProbed'))
      }
      if (entry.catalogAvailable !== true) {
        const detail = entry.catalogState === 'provider-error' ? t('reviewers.providerError')
          : entry.catalogState === 'model-missing' ? t('reviewers.modelMissing') : t('reviewers.notListed')
        return h(Tag, { tone: 'idle', title: detail }, t('reviewers.notListed'))
      }
      if (entry.effortSupported === false) {
        return h(Tag, { tone: 'warn', title: t('reviewers.effortUnsupportedHint', { efforts: (Array.isArray(entry.efforts) ? entry.efforts : []).join(', ') }) },
          t('reviewers.effortUnsupported'))
      }
      return h(Tag, { tone: 'ok', title: t('reviewers.listedHint') }, t('reviewers.listed'))
    }

    /** The data of a finished probe; null while running, failed or never asked. */
    const probeDataOf = probe => (probe !== null && probe !== undefined && probe.status === 'done' && probe.data !== null ? probe.data : null)

    /** The described entries of a probe by candidate id. */
    const probedByIdOf = probed => new Map((Array.isArray(probed?.candidates) ? probed.candidates : []).map(entry => [entry?.id, entry]))

    /**
     * The probe line under a candidate list: the button, then its hint — the
     * failure, or the time of the last answer (marked when it described an
     * unsaved draft), or what the button does. The reviewer, lead and worker
     * cards share it, so their layout cannot drift; `prefix` picks the keys.
     */
    function ProbeBar({ prefix, probe, dirty, probing, onProbe, t, locale }) {
      const probed = probeDataOf(probe)
      return h('div', { className: 'sr-row-fields' },
        h(Btn, { onClick: onProbe, disabled: probing === true }, probing === true ? t('common.probing') : t(`${prefix}.probe`)),
        h('span', { className: 'sr-hint' },
          probe?.status === 'error'
            ? t(`${prefix}.probeFailed`, { message: errorText(probe.error, t) })
            : typeof probed?.probedAt === 'number' && probed.probedAt > 0
              ? t(probed.source === 'draft' && dirty ? `${prefix}.probedDraftAt` : `${prefix}.probedAt`, { time: formatDateTime(probed.probedAt, locale) })
              : t(`${prefix}.probeHint`)))
    }

    function ReviewerCard({ reviewers, probe, cached, reviewersDirty, groupIssues, form, formError, canAdd, probing, t, locale, onToggle, onMove, onRemove, onStrategy, onEffort, onEnforce, onProbe, onForm, onAdd }) {
      const candidates = Array.isArray(reviewers.candidates) ? reviewers.candidates : []
      const cacheById = new Map((Array.isArray(cached) ? cached : []).map(entry => [entry?.id, entry]))
      const probedById = probedByIdOf(probeDataOf(probe))
      // 1-based order among the enabled candidates: the order the strategies walk.
      const rankOf = index => candidates.slice(0, index + 1).filter(candidate => candidate?.enabled === true).length
      const enterKey = (event) => {
        if (event?.key === 'Enter') {
          if (event.preventDefault) event.preventDefault()
          onAdd()
        }
      }
      const effortKnown = EFFORTS.includes(reviewers.effort)
      return h('section', { className: 'sr-card', 'aria-labelledby': 'sr-reviewers-title' },
        h('h3', { className: 'sr-card-title', id: 'sr-reviewers-title' }, t('settings.reviewers'), ` (${formatInt(candidates.length, locale)}/${formatInt(LIMITS.maxCandidates, locale)})`),
        h('p', { className: 'sr-card-hint' }, t('settings.reviewersHint')),
        h(IssueList, { items: groupIssues, t }),
        h('div', { className: 'sr-row-fields' },
          h('div', { className: 'sr-field' },
            h('span', { className: 'sr-label', id: 'sr-strategy-label' }, t('reviewers.strategy')),
            h('div', { role: 'radiogroup', 'aria-labelledby': 'sr-strategy-label', className: 'sr-row-fields' },
              STRATEGIES.map(strategy => h('label', { key: strategy, className: 'sr-radio', 'data-on': reviewers.strategy === strategy ? 'true' : 'false' },
                h('input', {
                  type: 'radio',
                  name: 'reviewers.strategy',
                  value: strategy,
                  checked: reviewers.strategy === strategy,
                  onChange: () => onStrategy(strategy),
                }),
                t(STRATEGY_LABEL_KEYS[strategy])))),
            h('span', { className: 'sr-hint' }, t('reviewers.strategyHint'))),
          h('div', { className: 'sr-field sr-field-slim' },
            h('label', { className: 'sr-label', htmlFor: 'sr-effort' }, t('reviewers.effort')),
            h('select', {
              id: 'sr-effort',
              name: 'reviewers.effort',
              className: 'sr-input sr-select sr-input-xs',
              value: reviewers.effort,
              'aria-invalid': effortKnown ? 'false' : 'true',
              'aria-describedby': 'sr-effort-hint',
              onChange: event => onEffort(String(event?.target?.value ?? '')),
            },
              effortKnown ? null : h('option', { value: reviewers.effort }, reviewers.effort),
              EFFORTS.map(effort => h('option', { key: effort, value: effort }, t(EFFORT_LABEL_KEYS[effort])))),
            h('span', { className: 'sr-hint', id: 'sr-effort-hint' }, t('reviewers.effortHint')))),
        h(SwitchRow, {
          id: 'sr-reviewers-enforce',
          checked: reviewers.enforce !== false,
          onChange: onEnforce,
          title: t('reviewers.enforceTitle'),
          hint: t('reviewers.enforceHint'),
        }),
        h('div', { className: 'sr-note', role: 'note' },
          h('span', { 'aria-hidden': true }, 'ℹ'),
          h('span', null, t('reviewers.semantics'))),
        reviewersDirty ? h('p', { className: 'sr-warn', role: 'status' }, t('reviewers.probeUsesSaved')) : null,
        h('div', { className: 'sr-list' }, candidates.map((candidate, index) => {
          const route = `${candidate.provider ?? ''}/${candidate.model ?? ''}`
          return h('div', { className: 'sr-row', 'data-disabled': candidate.enabled === true ? 'false' : 'true', key: candidate.id ?? index },
            h('span', { className: 'sr-row-index', 'aria-hidden': true }, String(index + 1)),
            h('label', { className: 'sr-check-wrap', title: t('reviewers.enabledLabel', { name: route }) },
              h('input', {
                type: 'checkbox',
                className: 'sr-check',
                name: `reviewers.candidates.${index}.enabled`,
                checked: candidate.enabled === true,
                'aria-label': t('reviewers.enabledLabel', { name: route }),
                onChange: event => onToggle(index, event?.target?.checked === true),
              })),
            h('div', { className: 'sr-row-main' },
              h('div', { className: 'sr-row-title' },
                h('span', null, candidate.label ? candidate.label : route),
                candidate.label && candidate.label !== route ? h('span', { className: 'sr-mono sr-muted' }, route) : null,
                candidate.enabled === true ? h(Tag, { tone: 'brand', title: t('reviewers.rankHint') }, t('reviewers.rank', { n: formatInt(rankOf(index), locale) })) : h(Tag, { tone: 'muted' }, t('reviewers.disabledTag')),
                catalogTag(probedById.get(candidate.id) ?? cacheById.get(candidate.id), t)),
              probedById.get(candidate.id)?.catalogAvailable === true && Array.isArray(probedById.get(candidate.id).efforts)
                ? h('div', { className: 'sr-hint' }, t('reviewers.effortsDeclared', { efforts: probedById.get(candidate.id).efforts.join(', ') }))
                : null),
            h('div', { className: 'sr-row-actions' },
              h(Btn, { icon: true, 'aria-label': t('common.moveUp'), title: t('common.moveUp'), disabled: index === 0, onClick: () => onMove(index, -1) }, '↑'),
              h(Btn, { icon: true, 'aria-label': t('common.moveDown'), title: t('common.moveDown'), disabled: index === candidates.length - 1, onClick: () => onMove(index, 1) }, '↓'),
              h(Btn, { icon: true, danger: true, 'aria-label': t('common.remove'), title: t('common.remove'), onClick: () => onRemove(index) }, '×')))
        })),
        candidates.length === 0 ? h('p', { className: 'sr-error' }, t('v.atLeastOne')) : null,
        h(ProbeBar, { prefix: 'reviewers', probe, dirty: reviewersDirty, probing, onProbe, t, locale }),
        h('div', { className: 'sr-addbar' },
          h(Field, { label: t('reviewers.provider'), htmlFor: 'sr-reviewer-provider', children: h(TextInput, { id: 'sr-reviewer-provider', name: 'reviewer.provider', value: form.provider, placeholder: 'kimi-a', onChange: value => onForm('provider', value), onKeyDown: enterKey }) }),
          h(Field, { label: t('reviewers.model'), htmlFor: 'sr-reviewer-model', children: h(TextInput, { id: 'sr-reviewer-model', name: 'reviewer.model', value: form.model, placeholder: 'k3.1-pro', onChange: value => onForm('model', value), onKeyDown: enterKey }) }),
          h(Field, { label: t('reviewers.label'), htmlFor: 'sr-reviewer-label', children: h(TextInput, { id: 'sr-reviewer-label', name: 'reviewer.label', value: form.label, placeholder: t('reviewers.labelPlaceholder'), onChange: value => onForm('label', value), onKeyDown: enterKey }) }),
          h('div', { className: 'sr-addbar-actions' }, h(Btn, { primary: true, onClick: onAdd, disabled: canAdd !== true }, t('reviewers.addCustom')))),
        formError ? h('p', { className: 'sr-error', role: 'alert' }, formError) : null)
    }


    /** One lead/worker route row: enable, label, effort (lead only), order, remove; `catalog` is its probed entry. */
    function RouteRow({ index, route, withEffort, rank, isFirst, isLast, catalog, t, locale, onPatch, onMove, onRemove }) {
      const path = `${route.provider ?? ''}/${route.model ?? ''}`
      const effort = EFFORTS.includes(route?.effort) ? route.effort : 'high'
      return h('div', { className: 'sr-row', 'data-disabled': route.enabled === true ? 'false' : 'true' },
        h('span', { className: 'sr-row-index', 'aria-hidden': true }, String(index + 1)),
        h('label', { className: 'sr-check-wrap', title: t('lead.enabledLabel', { name: path }) },
          h('input', {
            type: 'checkbox',
            className: 'sr-check',
            checked: route.enabled === true,
            'aria-label': t('lead.enabledLabel', { name: path }),
            onChange: event => onPatch(index, { enabled: event?.target?.checked === true }),
          })),
        h('div', { className: 'sr-row-main' },
          h('div', { className: 'sr-row-title' },
            h('span', null, route.label ? route.label : path),
            route.label && route.label !== path ? h('span', { className: 'sr-mono sr-muted' }, path) : null,
            route.enabled === true
              ? h(Tag, { tone: 'brand', title: t('lead.rankHint') }, t('lead.rank', { n: formatInt(rank, locale) }))
              : h(Tag, { tone: 'muted' }, t('reviewers.disabledTag')),
            catalogTag(catalog, t)),
          catalog?.catalogAvailable === true && Array.isArray(catalog.efforts)
            ? h('div', { className: 'sr-hint' }, t('reviewers.effortsDeclared', { efforts: catalog.efforts.join(', ') }))
            : null),
        h('div', { className: 'sr-row-actions' },
          withEffort
            ? h('select', {
              className: 'sr-input sr-select sr-input-xs',
              value: effort,
              'aria-label': t('lead.effortFor', { name: path }),
              title: t('lead.effortFor', { name: path }),
              onChange: event => onPatch(index, { effort: String(event?.target?.value ?? 'high') }),
            }, EFFORTS.map(item => h('option', { key: item, value: item }, t(EFFORT_LABEL_KEYS[item]))))
            : null,
          h(Btn, { icon: true, 'aria-label': t('common.moveUp'), title: t('common.moveUp'), disabled: isFirst, onClick: () => onMove(index, -1) }, '↑'),
          h(Btn, { icon: true, 'aria-label': t('common.moveDown'), title: t('common.moveDown'), disabled: isLast, onClick: () => onMove(index, 1) }, '↓'),
          h(Btn, { icon: true, danger: true, 'aria-label': t('common.remove'), title: t('common.remove'), onClick: () => onRemove(index) }, '×')))
    }

    /** The add bar of a route list; its own form state keeps the draft simple. */
    /** The add bar of a route list. Form state lives in the panel: the test
     * harness renders function components outside a hook scope. */
    function RouteAddBar({ group, withEffort, canAdd, addLabel, providerPlaceholder, form, error, onForm, onAdd, t }) {
      const enterKey = event => {
        if (event?.key === 'Enter') {
          if (event.preventDefault) event.preventDefault()
          onAdd()
        }
      }
      return h('div', null,
        h('div', { className: 'sr-addbar' },
          h(Field, { label: t('reviewers.provider'), htmlFor: `sr-${group}-provider`, children: h(TextInput, { id: `sr-${group}-provider`, name: `${group}.provider`, value: form.provider, placeholder: providerPlaceholder ?? 'p', onChange: value => onForm('provider', value), onKeyDown: enterKey }) }),
          h(Field, { label: t('reviewers.model'), htmlFor: `sr-${group}-model`, children: h(TextInput, { id: `sr-${group}-model`, name: `${group}.model`, value: form.model, placeholder: 'glm-5.4', onChange: value => onForm('model', value), onKeyDown: enterKey }) }),
          h(Field, { label: t('reviewers.label'), htmlFor: `sr-${group}-label`, children: h(TextInput, { id: `sr-${group}-label`, name: `${group}.label`, value: form.label, placeholder: t('reviewers.labelPlaceholder'), onChange: value => onForm('label', value), onKeyDown: enterKey }) }),
          withEffort
            ? h(Field, {
              label: t('lead.effort'),
              htmlFor: `sr-${group}-effort`,
              children: h('select', {
                id: `sr-${group}-effort`,
                name: `${group}.effort`,
                className: 'sr-input sr-select sr-input-xs',
                value: form.effort,
                onChange: event => onForm('effort', String(event?.target?.value ?? 'high')),
              }, EFFORTS.map(item => h('option', { key: item, value: item }, t(EFFORT_LABEL_KEYS[item])))),
            })
            : null,
          h('div', { className: 'sr-addbar-actions' }, h(Btn, { primary: true, onClick: onAdd, disabled: canAdd !== true }, addLabel))),
        error === null || error === undefined ? null : h('p', { className: 'sr-error', role: 'alert' }, error))
    }

    const LEAD_STRATEGY_LABEL_KEYS = {
      inherit: 'lead.strategyInherit',
      lock: 'lead.strategyLock',
      availability: 'lead.strategyAvailability',
      'round-robin': 'lead.strategyRoundRobin',
    }

    /** Strategies whose candidates the plugin picks itself: the failover checkbox rides on them. */
    const LEAD_AUTO_STRATEGIES = ['availability', 'round-robin']

    function LeadCard({ lead, probe, leadDirty, groupIssues, canAdd, form, formError, probing, t, locale, autoFailover, onAutoFailover, onStrategy, onPatch, onMove, onRemove, onProbe, onForm, onAdd }) {
      const candidates = Array.isArray(lead.candidates) ? lead.candidates : []
      // `/probe-routes` answers the described block under its own name.
      const probedById = probedByIdOf(probeDataOf(probe)?.lead)
      const rankOf = index => candidates.slice(0, index + 1).filter(candidate => candidate?.enabled === true).length
      const autoStrategy = LEAD_AUTO_STRATEGIES.includes(lead.strategy)
      return h('section', { className: 'sr-card', 'aria-labelledby': 'sr-lead-title' },
        h('h3', { className: 'sr-card-title', id: 'sr-lead-title' }, t('settings.lead'), ` (${formatInt(candidates.length, locale)}/${formatInt(LIMITS.maxCandidates, locale)})`),
        h('p', { className: 'sr-card-hint' }, t('settings.leadHint')),
        h(IssueList, { items: groupIssues, t }),
        h('div', { className: 'sr-field' },
          h('span', { className: 'sr-label', id: 'sr-lead-strategy-label' }, t('lead.strategy')),
          h('div', { role: 'radiogroup', 'aria-labelledby': 'sr-lead-strategy-label', className: 'sr-row-fields' },
            LEAD_STRATEGIES.map(strategy => h('label', { key: strategy, className: 'sr-radio', 'data-on': lead.strategy === strategy ? 'true' : 'false' },
              h('input', {
                type: 'radio',
                name: 'lead.strategy',
                value: strategy,
                checked: lead.strategy === strategy,
                onChange: () => onStrategy(strategy),
              }),
              t(LEAD_STRATEGY_LABEL_KEYS[strategy])))),
          h('span', { className: 'sr-hint' }, t('lead.strategyHint'))),
        // The checkbox is the Advanced card's `autoFailover` shown where the
        // strategies that pick a route themselves live; one switch, two doors.
        autoStrategy ? h('div', { className: 'sr-field sr-lead-autofailover' },
          h('label', { className: 'sr-checkbox', 'data-on': autoFailover === true ? 'true' : 'false' },
            h('input', {
              id: 'sr-lead-auto-failover',
              type: 'checkbox',
              name: 'autoFailover',
              checked: autoFailover === true,
              onChange: event => onAutoFailover(event?.target?.checked === true),
            }),
            h('span', { className: 'sr-checkbox-title' }, t('lead.autoFailoverTitle'))),
          h('span', { className: 'sr-hint' }, t('lead.autoFailoverHint'))) : null,
        h('div', { className: 'sr-note', role: 'note' },
          h('span', { 'aria-hidden': true }, 'ℹ'),
          h('span', null, t('lead.semantics'))),
        leadDirty ? h('p', { className: 'sr-warn', role: 'status' }, t('lead.probeUsesSaved')) : null,
        h('div', { className: 'sr-list' }, candidates.map((route, index) => h(RouteRow, {
          key: route.id ?? index,
          index,
          route,
          withEffort: true,
          rank: rankOf(index),
          isFirst: index === 0,
          isLast: index === candidates.length - 1,
          catalog: probedById.get(route.id),
          t,
          locale,
          onPatch,
          onMove,
          onRemove,
        }))),
        candidates.length === 0 ? h('p', { className: 'sr-error' }, t('v.atLeastOne')) : null,
        h(ProbeBar, { prefix: 'lead', probe, dirty: leadDirty, probing, onProbe, t, locale }),
        h(RouteAddBar, { group: 'lead', withEffort: true, canAdd, addLabel: t('lead.addLead'), providerPlaceholder: 'ollama-b', form, error: formError, onForm, onAdd, t }))
    }

    function WorkerCard({ worker, probe, workerDirty, groupIssues, canAdd, form, formError, probing, t, locale, onField, onPatch, onMove, onRemove, onProbe, onForm, onAdd }) {
      const candidates = Array.isArray(worker.candidates) ? worker.candidates : []
      const effortKnown = EFFORTS.includes(worker.effort)
      const probedById = probedByIdOf(probeDataOf(probe)?.worker)
      const rankOf = index => candidates.slice(0, index + 1).filter(candidate => candidate?.enabled === true).length
      return h('section', { className: 'sr-card', 'aria-labelledby': 'sr-worker-title' },
        h('h3', { className: 'sr-card-title', id: 'sr-worker-title' }, t('settings.worker')),
        h('p', { className: 'sr-card-hint' }, t('settings.workerHint')),
        h(SwitchRow, {
          id: 'sr-worker-enabled',
          checked: worker.enabled === true,
          onChange: value => onField('enabled', value),
          title: t('lead.workerEnabled'),
          hint: t('lead.workerEnabledHint'),
        }),
        h(IssueList, { items: groupIssues, t }),
        h('div', { className: 'sr-row-fields' },
          h('div', { className: 'sr-field sr-field-slim' },
            h('label', { className: 'sr-label', htmlFor: 'sr-worker-effort' }, t('lead.workerEffort')),
            h('select', {
              id: 'sr-worker-effort',
              name: 'worker.effort',
              className: 'sr-input sr-select sr-input-xs',
              value: worker.effort,
              'aria-invalid': effortKnown ? 'false' : 'true',
              disabled: worker.enabled !== true,
              onChange: event => onField('effort', String(event?.target?.value ?? '')),
            },
            effortKnown ? null : h('option', { value: worker.effort }, worker.effort),
            EFFORTS.map(effort => h('option', { key: effort, value: effort }, t(EFFORT_LABEL_KEYS[effort])))),
            h('span', { className: 'sr-hint' }, t('lead.workerEffortHint')))),
        h('div', { className: 'sr-note', role: 'note' },
          h('span', { 'aria-hidden': true }, 'ℹ'),
          h('span', null, t('lead.workerSemantics'))),
        workerDirty ? h('p', { className: 'sr-warn', role: 'status' }, t('lead.workerProbeUsesSaved')) : null,
        h('div', { className: 'sr-list' }, candidates.map((route, index) => h(RouteRow, {
          key: route.id ?? index,
          index,
          route,
          withEffort: false,
          rank: rankOf(index),
          isFirst: index === 0,
          isLast: index === candidates.length - 1,
          catalog: probedById.get(route.id),
          t,
          locale,
          onPatch,
          onMove,
          onRemove,
        }))),
        candidates.length === 0 ? h('p', { className: 'sr-error' }, t('v.atLeastOne')) : null,
        // Both route cards share the `lead.*` probe keys, as they share `lead.worker*`.
        h(ProbeBar, { prefix: 'lead', probe, dirty: workerDirty, probing, onProbe, t, locale }),
        h(RouteAddBar, { group: 'worker', withEffort: false, canAdd, addLabel: t('lead.addWorker'), providerPlaceholder: '智谱-glm-a', form, error: formError, onForm, onAdd, t }))
    }

    function AdvancedCard({ draft, issues, t, locale, onField, onGroup }) {
      return h('section', { className: 'sr-card', 'aria-labelledby': 'sr-advanced-title' },
        h('h3', { className: 'sr-card-title', id: 'sr-advanced-title' }, t('settings.advanced')),
        h('p', { className: 'sr-card-hint' }, t('settings.advancedHint')),
        h('div', { className: 'sr-grid2' },
          h(SwitchRow, {
            id: 'sr-full-access',
            checked: draft.autoFullAccess === true,
            onChange: value => onField('autoFullAccess', value),
            title: t('settings.autoFullAccessTitle'),
            hint: t('settings.autoFullAccessHint'),
          }),
          h(SwitchRow, {
            id: 'sr-failover',
            checked: draft.autoFailover === true,
            onChange: value => onField('autoFailover', value),
            title: t('settings.autoFailoverTitle'),
            hint: t('settings.autoFailoverHint'),
          }),
          h(SwitchRow, {
            id: 'sr-subagents',
            checked: draft.excludeSubagents === true,
            onChange: value => onField('excludeSubagents', value),
            title: t('settings.excludeSubagentsTitle'),
            hint: t('settings.excludeSubagentsHint'),
          }),
          h(SwitchRow, {
            id: 'sr-auto-backfill',
            checked: draft.stats.autoBackfill === true,
            onChange: value => onGroup('stats', 'autoBackfill', value),
            title: t('settings.autoBackfillTitle'),
            hint: t('settings.autoBackfillHint'),
          }),
          h(SwitchRow, {
            id: 'sr-decision-enabled',
            checked: draft.decision.enabled === true,
            onChange: value => onGroup('decision', 'enabled', value),
            title: t('settings.decisionTitle'),
            hint: t('settings.decisionHint'),
          }),
          h(SwitchRow, {
            id: 'sr-decision-enforce',
            checked: draft.decision.enforce === true,
            onChange: value => onGroup('decision', 'enforce', value),
            title: t('settings.decisionEnforceTitle'),
            hint: t('settings.decisionEnforceHint'),
          }),
          h(SwitchRow, {
            id: 'sr-compaction-block',
            checked: draft.compaction.block === true,
            onChange: value => onGroup('compaction', 'block', value),
            title: t('settings.compactionTitle'),
            hint: t('settings.compactionHint'),
          })),
        h('div', { className: 'sr-grid2' },
          h(NumberRow, { name: 'maxFailovers', label: t('settings.maxFailovers'), value: draft.maxFailovers, min: 0, max: LIMITS.maxFailovers, error: issues.fields.maxFailovers, hint: t('settings.maxFailoversHint'), onChange: value => onField('maxFailovers', value), t, locale }),
          h(NumberRow, { name: 'stats.rescanMinutes', label: t('settings.rescanMinutes'), value: draft.stats.rescanMinutes, min: 0, max: LIMITS.maxRescanMinutes, error: issues.fields['stats.rescanMinutes'], hint: t('settings.rescanHint'), onChange: value => onGroup('stats', 'rescanMinutes', value), t, locale }),
          h(NumberRow, { name: 'stats.retentionDays', label: t('settings.retentionDays'), value: draft.stats.retentionDays, min: LIMITS.minRetentionDays, max: LIMITS.maxRetentionDays, error: issues.fields['stats.retentionDays'], hint: t('settings.retentionHint'), onChange: value => onGroup('stats', 'retentionDays', value), t, locale }),
          h(NumberRow, { name: 'stats.maxSessions', label: t('settings.maxSessions'), value: draft.stats.maxSessions, min: LIMITS.minMaxSessions, max: LIMITS.maxMaxSessions, error: issues.fields['stats.maxSessions'], hint: t('settings.maxSessionsHint'), onChange: value => onGroup('stats', 'maxSessions', value), t, locale })))
    }

    function UpdateCard({ current, view, t, locale, onCheck }) {
      const status = view?.status ?? 'idle'
      const checking = status === 'checking'
      const data = view?.data ?? null
      const error = view?.error ?? null
      let result = null
      if (status === 'ready' && data !== null) {
        const available = data.updateAvailable === true
        const checkedAt = typeof data.checkedAt === 'number' && Number.isFinite(data.checkedAt)
          ? t('update.checkedAt', { time: formatDateTime(data.checkedAt, locale, { withSeconds: false }) })
          : ''
        const suffix = [checkedAt, data.cached === true ? t('update.cached') : ''].filter(part => part !== '').join(' · ')
        const href = available ? safeReleaseHref(data.url) : null
        result = h('div', { className: 'sr-update-result', 'data-tone': available ? 'available' : 'current', role: 'status' },
          h('span', { className: 'sr-update-line' }, available
            ? t('update.available', { latest: data.latest, current: data.current })
            : t('update.latest', { version: data.latest })),
          href === null
            ? null
            : h('a', { className: 'sr-button sr-button-primary', href, target: '_blank', rel: 'noreferrer noopener' }, t('update.open')),
          suffix === '' ? null : h('span', { className: 'sr-hint' }, suffix))
      } else if (status === 'error' && error !== null) {
        let message
        if (error.code === 'update_check_rate_limited') message = t('update.rateLimited')
        else if (error.code === 'update_check_no_release') message = t('update.noRelease')
        else if (error.code === 'update_check_network') message = t('update.network')
        else if (error.code === 'update_check_timeout') message = t('update.timeout')
        else if (error.code === 'update_check_refused') message = t('update.refused')
        else if (error.code === 'update_check_bad_response') message = t('update.badResponse')
        else if (error.code === 'update_check_unavailable') message = t('update.unavailable')
        else message = t('update.failed', { message: typeof error.message === 'string' && error.message !== '' ? error.message : t('error.unknown') })
        result = h('p', { className: 'sr-error', role: 'alert' }, message)
      }
      return h('section', { className: 'sr-card', 'aria-labelledby': 'sr-update-title' },
        h('h3', { className: 'sr-card-title', id: 'sr-update-title' }, t('update.title')),
        h('p', { className: 'sr-card-hint' }, t('update.hint')),
        h('div', { className: 'sr-update-row' },
          h('span', { className: 'sr-update-current' }, `${t('update.current')}: v${typeof current === 'string' && current !== '' ? current : '—'}`),
          h(Btn, { onClick: () => onCheck(status === 'error'), disabled: checking },
            checking ? h(Spinner) : null,
            checking ? t('update.checking') : (status === 'idle' ? t('update.check') : t('update.checkAgain')))),
        result,
        h('p', { className: 'sr-hint' }, t('update.privacy')))
    }

    function SaveBar({ dirty, saving, result, extra, hasDraft, onSave, onReset, onDiscard, t }) {
      return h('div', { className: 'sr-savebar', role: 'region', 'aria-label': t('save.barLabel') },
        h('div', { className: 'sr-savebar-inner' },
          h('div', { className: 'sr-savebar-status' },
            h('span', { className: dirty === true ? 'sr-dirty' : undefined, role: 'status' },
              dirty === true ? t('save.dirty') : result !== null && result !== undefined && result.level === 'ok' ? t('save.clean') : t('save.pristine')),
            h(Notice, { notice: result, t }),
            result !== null && result !== undefined && Array.isArray(result.warnings) && result.warnings.length > 0
              ? h(IssueList, { kind: 'warning', items: result.warnings.map(warning => (typeof warning === 'string' ? warning : warning?.message ?? String(warning))), t })
              : null,
            Array.isArray(extra) && extra.length > 0 ? h(IssueList, { items: extra, t }) : null),
          h('div', { className: 'sr-savebar-actions' },
            h(Btn, { onClick: onDiscard, disabled: dirty !== true || saving === true }, t('save.discard')),
            h(Btn, { danger: true, onClick: onReset, disabled: saving === true || hasDraft !== true }, t('save.reset')),
            h(Btn, { primary: true, onClick: onSave, disabled: saving === true || hasDraft !== true }, saving === true ? t('common.saving') : t('common.save')))))
    }

    // -----------------------------------------------------------------------
    // Ledger (handoff documents + event ledger)
    // -----------------------------------------------------------------------

    const RELAY_STATUS_TONES = { CONTINUE: 'ok', WAIT_USER: 'warn', COMPLETE: 'brand', BLOCKED: 'err' }

    function verdictTone(verdict) {
      const text = String(verdict ?? '').toUpperCase()
      if (/^(READY|APPROVED|ACCEPTED?|PASSED?|CONTINUE)$/.test(text)) return 'ok'
      if (/^(REJECTED?|BLOCKED|NEEDS?_?WORK|FAILED?)$/.test(text)) return 'err'
      return 'idle'
    }

    function CopyButton({ text, label, active, onCopy, t }) {
      return h(Btn, {
        xs: true,
        primary: active === true,
        onClick: () => onCopy(text),
        'aria-label': active === true ? t('common.copied') : label,
        title: label,
      }, active === true ? t('common.copied') : t('common.copy'))
    }

    function shortSha(sha) {
      const text = String(sha ?? '')
      return text.length > 16 ? `${text.slice(0, 12)}…` : text
    }

    function LedgerTab({ handoffs, handoffsStatus, handoffsError, ledger, ledgerStatus, ledgerError, filter, config, copiedKey, refreshing, t, locale, onCopy, onFilter, onRetry }) {
      const rows = Array.isArray(handoffs?.rows) ? handoffs.rows : []
      const events = Array.isArray(ledger?.events) ? ledger.events : []
      const scanned = handoffs?.scanned ?? {}
      const meta = handoffs === null
        ? undefined
        : t('ledger.scanMeta', {
          roots: formatInt(scanned.roots ?? 0, locale),
          dirs: formatInt(scanned.dirs ?? 0, locale),
          entries: formatInt(scanned.entries ?? 0, locale),
          time: formatDateTime(handoffs.scannedAt, locale, { withSeconds: false }),
        })
      const dash = h('span', { className: 'sr-muted' }, '—')
      /** The copy button reports the copied text; the key identifies which one flashes. */
      const copy = (key) => (text) => onCopy(key, text)
      const handoffColumns = [
        {
          key: 'file',
          label: t('ledger.file'),
          render: row => {
            const file = String(row.file ?? '')
            const cut = file.lastIndexOf('/')
            return h('div', null,
              h('div', { className: 'sr-row-title' },
                h('span', { className: 'sr-ellipsis', title: file }, (row.name ?? (cut >= 0 ? file.slice(cut + 1) : file)) || '—'),
                file ? h(CopyButton, { text: file, label: t('ledger.copyPath'), active: copiedKey === `file:${row.id}`, onCopy: copy(`file:${row.id}`), t }) : null),
              cut > 0 ? h('span', { className: 'sr-cell-sub', title: file.slice(0, cut) }, file.slice(0, cut)) : null)
          },
        },
        { key: 'workspaceId', label: t('col.workspace'), render: row => workspaceLabel(config, row.workspaceId) },
        { key: 'relayStatus', label: 'RELAY_STATUS', render: row => (row.relayStatus ? h(Tag, { tone: RELAY_STATUS_TONES[row.relayStatus] ?? 'idle' }, row.relayStatus) : dash) },
        {
          key: 'reviewer',
          label: t('ledger.reviewer'),
          render: row => (row.approval?.reviewer ? h('span', { className: 'sr-mono' }, row.approval.reviewer) : h('span', { className: 'sr-muted' }, t('ledger.noApproval'))),
        },
        { key: 'verdict', label: t('ledger.verdict'), render: row => (row.approval?.verdict ? h(Tag, { tone: verdictTone(row.approval.verdict) }, row.approval.verdict) : dash) },
        {
          key: 'sha256',
          label: 'sha256',
          render: row => h('div', null,
            h('div', { className: 'sr-row-title' },
              h('span', { className: 'sr-mono', title: row.sha256 ?? undefined }, row.sha256 ? shortSha(row.sha256) : '—'),
              row.sha256 ? h(CopyButton, { text: row.sha256, label: t('ledger.copySha'), active: copiedKey === `sha:${row.id}`, onCopy: copy(`sha:${row.id}`), t }) : null),
            row.shaPartial === true ? h(Tag, { tone: 'muted' }, t('ledger.shaPartial')) : null,
            row.approval?.matchesFile === false ? h(Tag, { tone: 'err' }, t('ledger.shaMismatch')) : null),
        },
        {
          key: 'at',
          label: t('ledger.approvedAt'),
          render: row => h('div', null,
            formatDateTime(row.at, locale),
            h('span', { className: 'sr-cell-sub' }, typeof row.approvedAt === 'number' && row.approvedAt > 0
              ? t('ledger.approvedRecord')
              : row.shaPartial === true ? '' : t('ledger.fileModified', { time: formatDateTime(row.mtimeMs, locale) }))),
        },
        { key: 'oldSession', label: t('ledger.oldSession'), render: row => (row.oldSession ? h('span', { className: 'sr-mono' }, row.oldSession) : dash) },
      ]
      const eventColumns = [
        { key: 'at', label: t('col.time'), render: row => h('span', { className: 'sr-mono sr-muted' }, formatDateTime(row.at, locale)) },
        { key: 'kind', label: t('col.kind'), render: row => kindTag(row.kind, t) },
        { key: 'sessionId', label: t('col.session'), render: row => h('span', { className: 'sr-mono', title: row.sessionId ?? undefined }, shortId(row.sessionId)) },
        { key: 'workspaceId', label: t('col.workspace'), render: row => workspaceLabel(config, row.workspaceId) },
        { key: 'detail', label: t('col.detail'), render: row => eventDetail(row, t, locale) },
      ]
      return h('div', null,
        h(Section, { id: 'sr-handoffs-title', title: t('ledger.handoffs'), sub: meta, actions: handoffs?.truncated === true ? [h(Tag, { key: 'truncated', tone: 'warn' }, t('ledger.truncated'))] : undefined },
          handoffs === null
            ? (handoffsStatus === 'error'
              ? h(ErrorBanner, { error: handoffsError, title: t('ledger.loadFailed'), t, onRetry, retrying: refreshing === true })
              : h(Loading, { t }))
            : h(DataTable, { caption: t('ledger.handoffs'), columns: handoffColumns, rows, scroll: true, empty: t('ledger.handoffsEmpty') })),
        h(Section, {
          id: 'sr-ledger-title',
          title: t('ledger.events'),
          sub: t('ledger.eventsCount', { n: formatInt(events.length, locale) }),
          actions: [
            h('label', { key: 'filter', className: 'sr-switch-wrap' },
              h('span', null, t('ledger.filter')),
              h('select', {
                className: 'sr-input sr-select sr-input-xs',
                name: 'ledger.kind',
                value: filter,
                'aria-label': t('ledger.filter'),
                onChange: event => onFilter(event?.target?.value ?? ''),
              },
              h('option', { value: '' }, t('ledger.allKinds')),
              EVENT_KINDS.map(kind => h('option', { key: kind, value: kind }, t(`kind.${kind}`))))),
            h(Btn, { key: 'refresh', xs: true, onClick: onRetry, disabled: refreshing === true }, refreshing === true ? t('common.refreshing') : t('common.refresh')),
          ],
        },
        ledger === null
          ? (ledgerStatus === 'error'
            ? h(ErrorBanner, { error: ledgerError, title: t('ledger.loadFailed'), t, onRetry, retrying: refreshing === true })
            : h(Loading, { t }))
          : h(DataTable, { caption: t('ledger.events'), columns: eventColumns, rows: events, scroll: true, empty: t('ledger.eventsEmpty') })))
    }

    /**
     * Confirmation dialog: focus lands on the primary action when it opens,
     * Escape cancels, Tab stays inside, Enter / Space come from the buttons.
     */
    function ConfirmDialog({ titleId, title, body, confirmLabel, cancelLabel, busy, error, onConfirm, onCancel, panelRef, t }) {
      const onKeyDown = (event) => {
        if (event?.key === 'Escape') {
          if (event.preventDefault) event.preventDefault()
          if (event.stopPropagation) event.stopPropagation()
          if (busy !== true) onCancel()
          return
        }
        if (event?.key !== 'Tab' || typeof document === 'undefined') return
        const panel = panelRef?.current
        if (panel === null || panel === undefined || typeof panel.querySelectorAll !== 'function') return
        const focusable = [...panel.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
        if (focusable.length === 0) return
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        const active = document.activeElement
        if (event.shiftKey === true && (active === first || active === panel || !panel.contains(active))) {
          if (event.preventDefault) event.preventDefault()
          last.focus()
        } else if (event.shiftKey !== true && (active === last || !panel.contains(active))) {
          if (event.preventDefault) event.preventDefault()
          first.focus()
        }
      }
      return h('div', { className: 'sr-dialog-backdrop', onKeyDown },
        h('div', { className: 'sr-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId, ref: panelRef, tabIndex: -1 },
          h('h2', { className: 'sr-dialog-title', id: titleId }, title),
          h('p', { className: 'sr-dialog-body' }, body),
          error ? h(ErrorBanner, { error, title: t('save.resetFailed'), t }) : null,
          h('div', { className: 'sr-dialog-actions' },
            h(Btn, { onClick: onCancel, disabled: busy === true }, cancelLabel),
            h(Btn, {
              primary: true,
              disabled: busy === true,
              onClick: onConfirm,
              ref: (element) => {
                if (element !== null && element !== undefined && typeof element.focus === 'function') element.focus()
              },
            }, busy === true ? t('common.working') : confirmLabel))))
    }

    // -----------------------------------------------------------------------
    // Locale hook, auto-refresh ticker, sidebar icon
    // -----------------------------------------------------------------------

    function interpolate(template, params) {
      if (params === null || params === undefined) return template
      return template.replace(/\{(\w+)\}/g, (match, name) => (
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
      ))
    }

    /**
     * `{ read, subscribe }` of the Client locale service, installed by
     * `apply()`. The panel reads the active language on every render and
     * re-renders when the host switches it.
     */
    const localeWatch = { current: null }

    /** Bound `t` of the namespace. It reads the active language on every call. */
    let translate = (key, params) => {
      const language = typeof navigator !== 'undefined' && String(navigator.language ?? '').toLowerCase().startsWith('zh') ? zh : en
      return interpolate(language[key] ?? key, params)
    }

    function useLocale(props) {
      const [revision, setRevision] = useState(0)
      const injected = typeof props?.locale === 'string' ? props.locale : undefined
      const watch = localeWatch.current
      // `watch` is set once by apply(); `revision` re-reads it after a switch.
      const locale = useMemo(
        () => normalizeLocale(watch !== null && typeof watch.read === 'function' ? watch.read() : injected),
        [injected, revision, watch],
      )
      useEffect(() => {
        if (watch === null || typeof watch.subscribe !== 'function') return undefined
        return watch.subscribe(() => setRevision(value => value + 1))
      }, [revision, watch])
      return { t: translate, locale }
    }

    const tickerRef = { current: null }

    /**
     * Page-wide refresh interval. It is a plugin resource (owned by an
     * `ctx.effect`) rather than a component timer, so a plugin reload always
     * clears it; the panel only configures and subscribes to it.
     */
    function createTicker() {
      const listeners = new Set()
      const state = { timer: null, ms: 0 }
      const stop = () => {
        if (state.timer !== null) {
          clearInterval(state.timer)
          state.timer = null
        }
      }
      return {
        configure(ms) {
          const next = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0
          if (next === state.ms) return
          state.ms = next
          stop()
          if (next > 0) {
            state.timer = setInterval(() => {
              for (const listener of [...listeners]) {
                try {
                  listener()
                } catch (error) {
                  console.error('[dsh-session-relay] 自动刷新回调失败：', error)
                }
              }
            }, next)
          }
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        dispose() {
          stop()
          listeners.clear()
        },
      }
    }

    /**
     * Sidebar icon: a context gauge whose needle has crossed its threshold
     * tick, closed into a loop by the relay arrow — "the context filled up,
     * hand the session over". Drawn in `currentColor` at the host's size.
     */
    function RelayIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 18
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { display: 'block', flex: 'none' },
      },
      h('path', { d: 'M4.5 13a7.5 7.5 0 0 1 15 0' }),
      h('path', { d: 'M14.95 7.89l0.8-1.39' }),
      h('path', { d: 'M12 13l5.26-1.92' }),
      h('circle', { cx: 12, cy: 13, r: 1.2, fill: 'currentColor', stroke: 'none' }),
      h('path', { d: 'M19.5 13a7.5 6 0 0 1-15 0' }),
      h('path', { d: 'M4.5 13l1.49 2.13M4.5 13l-1.49 2.13' }))
    }

    function validateNewCandidate(existing, { provider, model, label }) {
      if (provider === '' || model === '') return { code: 'required', params: {} }
      if (!PROVIDER_MODEL_PATTERN.test(provider) || !PROVIDER_MODEL_PATTERN.test(model)) {
        return { code: 'pattern', params: { pattern: PROVIDER_MODEL_PATTERN.source } }
      }
      const id = `${provider}/${model}`
      if ((Array.isArray(existing) ? existing : []).some(candidate => candidate?.id === id)) return { code: 'duplicate', params: {} }
      if (label.length > LIMITS.maxLabel) return { code: 'tooLong', params: { max: LIMITS.maxLabel } }
      return null
    }

    /** Inline issues of the form, split by the place they are shown. */
    function classifyIssues(map) {
      const out = { thresholds: {}, workspaceRows: [], workspaceGroup: [], reviewerGroup: [], leadGroup: [], workerGroup: [], fields: {}, other: [] }
      for (const [field, text] of map) {
        if (THRESHOLD_KEYS.includes(field)) {
          out.thresholds[field] = text
          continue
        }
        const row = /^workspaces\[(\d+)\]\.(path|projectId|label|match)$/.exec(field)
        if (row !== null) {
          out.workspaceRows.push({ index: Number(row[1]), key: row[2], text })
          continue
        }
        if (field === 'workspaces' || field.startsWith('workspaces.') || field.startsWith('workspaces[')) {
          out.workspaceGroup.push(text)
          continue
        }
        if (field === 'reviewers' || field.startsWith('reviewers.') || field.startsWith('reviewers[')) {
          out.reviewerGroup.push({ field, text })
          continue
        }
        if (field === 'lead' || field.startsWith('lead.') || field.startsWith('lead[')) {
          out.leadGroup.push({ field, text })
          continue
        }
        if (field === 'worker' || field.startsWith('worker.') || field.startsWith('worker[')) {
          out.workerGroup.push({ field, text })
          continue
        }
        if (field === 'maxFailovers' || field === 'stats.retentionDays' || field === 'stats.rescanMinutes' || field === 'stats.maxSessions') {
          out.fields[field] = text
          continue
        }
        out.other.push({ field, text })
      }
      return out
    }

    /** Client issues override server issues of the same field (they are live). */
    function buildIssueMap(clientIssues, server, t) {
      const map = new Map()
      for (const issue of Array.isArray(server) ? server : []) {
        if (typeof issue?.field === 'string' && issue.field !== '') map.set(issue.field, String(issue.message ?? ''))
      }
      for (const issue of clientIssues) map.set(issue.field, t(`v.${issue.code}`, issue.params))
      return map
    }

    // -----------------------------------------------------------------------
    // The panel
    // -----------------------------------------------------------------------

    function RelayPanel(props) {
      const { t, locale } = useLocale(props)

      // --- what the host reports ----------------------------------------------
      const [state, setState] = useState(null)
      const [stateStatus, setStateStatus] = useState('loading')
      const [stateError, setStateError] = useState(null)
      const [updatedAt, setUpdatedAt] = useState(0)
      const [refreshing, setRefreshing] = useState(false)

      // --- statistics and ledger ----------------------------------------------
      const [range, setRange] = useState(DEFAULT_RANGE)
      const [statsView, setStatsView] = useState(null)
      const [statsStatus, setStatsStatus] = useState('idle')
      const [statsError, setStatsError] = useState(null)
      const [ledgerFilter, setLedgerFilter] = useState('')
      const [ledgerView, setLedgerView] = useState(null)
      const [ledgerStatus, setLedgerStatus] = useState('idle')
      const [ledgerError, setLedgerError] = useState(null)
      const [handoffs, setHandoffs] = useState(null)
      const [handoffsStatus, setHandoffsStatus] = useState('idle')
      const [handoffsError, setHandoffsError] = useState(null)
      const [exportNotice, setExportNotice] = useState(null)

      // --- the settings form ---------------------------------------------------
      const [configView, setConfigView] = useState({ saved: null, draft: null })
      const [configStatus, setConfigStatus] = useState('idle')
      const [configError, setConfigError] = useState(null)
      const [saveStatus, setSaveStatus] = useState('idle')
      const [saveResult, setSaveResult] = useState(null)
      const [serverIssues, setServerIssues] = useState([])
      const [resetAsk, setResetAsk] = useState(false)
      const [resetError, setResetError] = useState(null)
      const [resetting, setResetting] = useState(false)
      const [probeView, setProbeView] = useState(null)
      // The lead and worker cards each keep their own probe answer.
      const [leadProbeView, setLeadProbeView] = useState(null)
      const [workerProbeView, setWorkerProbeView] = useState(null)
      /** The setter of each card's probe answer, by card; made once (useState setters are stable). */
      const probeSetters = useMemo(() => ({ reviewers: setProbeView, lead: setLeadProbeView, worker: setWorkerProbeView }), [])
      const [reviewerForm, setReviewerForm] = useState({ provider: '', model: '', label: '' })
      const [reviewerFormIssue, setReviewerFormIssue] = useState(null)
      const [leadForm, setLeadForm] = useState({ provider: '', model: '', label: '', effort: 'high' })
      const [leadFormIssue, setLeadFormIssue] = useState(null)
      const [workerForm, setWorkerForm] = useState({ provider: '', model: '', label: '' })
      const [workerFormIssue, setWorkerFormIssue] = useState(null)
      const [contextWindow, setContextWindow] = useState(DEFAULT_CONTEXT_WINDOW)

      // --- this page session ---------------------------------------------------
      const [tab, setTab] = useState('overview')
      const [refreshMs, setRefreshMs] = useState(undefined)
      const [refreshPending, setRefreshPending] = useState(false)
      const [togglePending, setTogglePending] = useState(false)
      const [backfillPending, setBackfillPending] = useState(false)
      const [backfillNotice, setBackfillNotice] = useState(null)
      const [updateView, setUpdateView] = useState({ status: 'idle', data: null, error: null })
      const [actionNotice, setActionNotice] = useState(null)
      const [copiedKey, setCopiedKey] = useState('')

      // --- refs ----------------------------------------------------------------
      const mountedRef = useRef(true)
      const rootRef = useRef(null)
      const dialogRef = useRef(null)
      const tabRefs = useRef([])
      const copyTimer = useRef(null)
      const inFlight = useRef({ state: false, stats: false, ledger: false, handoffs: false, config: false, save: false, toggle: false, refresh: false, reviewersProbe: false, leadProbe: false, workerProbe: false, backfill: false, reset: false, update: false })
      /**
       * Generation token per probed card (`reviewers` / `lead` / `worker`). A
       * probe captures its card's token and applies its answer only while it
       * still owns it; clearing the card (an edit, discard, save, reset) or a
       * newer probe bumps the token, so a late answer never refills the card
       * with facts about a list it did not describe.
       */
      const probeToken = useRef({ reviewers: 0, lead: 0, worker: 0 })
      const latest = useRef({})
      const viewRef = useRef(configView)
      const formRef = useRef(reviewerForm)
      latest.current = { tab, range, ledgerFilter }
      viewRef.current = configView
      formRef.current = reviewerForm

      useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          if (copyTimer.current !== null) {
            clearTimeout(copyTimer.current)
            copyTimer.current = null
          }
        }
      }, [])

      // ---- loading -------------------------------------------------------------
      const loadState = useCallback(async ({ quiet = false } = {}) => {
        if (inFlight.current.state) return
        inFlight.current.state = true
        if (quiet !== true) setRefreshing(true)
        try {
          const data = await request('/state')
          if (mountedRef.current !== true) return
          setState(data)
          setStateStatus('ready')
          setStateError(null)
          setUpdatedAt(Date.now())
          setRefreshMs(previous => (previous === undefined ? normalizeRefreshMs(data?.config?.ui?.refreshMs) : previous))
          if (isObject(data?.config)) setConfigView(previous => adoptConfig(previous, data.config))
        } catch (error) {
          if (mountedRef.current !== true) return
          setStateError(errorInfo(error))
          setStateStatus(previous => (previous === 'ready' ? 'ready' : 'error'))
        } finally {
          inFlight.current.state = false
          if (mountedRef.current === true && quiet !== true) setRefreshing(false)
        }
      }, [])

      /** A range that changed while a request was in flight is loaded right after it. */
      const loadStats = useCallback(function run(nextRange) {
        if (inFlight.current.stats) return Promise.resolve()
        inFlight.current.stats = true
        return request(`/stats?range=${encodeURIComponent(nextRange)}&limitSessions=200`)
          .then((data) => {
            if (mountedRef.current !== true || latest.current.range !== nextRange) return
            setStatsView({ range: nextRange, data })
            setStatsStatus('ready')
            setStatsError(null)
          }, (error) => {
            if (mountedRef.current !== true || latest.current.range !== nextRange) return
            setStatsError(errorInfo(error))
            setStatsStatus(previous => (previous === 'ready' ? 'ready' : 'error'))
          })
          .finally(() => {
            inFlight.current.stats = false
            if (mountedRef.current === true && latest.current.range !== nextRange) return run(latest.current.range)
            return undefined
          })
      }, [])

      const loadLedger = useCallback(function run() {
        if (inFlight.current.ledger) return Promise.resolve()
        inFlight.current.ledger = true
        const kind = latest.current.ledgerFilter
        const query = kind !== '' ? `?limit=100&kind=${encodeURIComponent(kind)}` : '?limit=100'
        return request(`/ledger${query}`)
          .then((data) => {
            if (mountedRef.current !== true) return
            setLedgerView({ filter: kind, events: Array.isArray(data?.events) ? data.events : [] })
            setLedgerStatus('ready')
            setLedgerError(null)
          }, (error) => {
            if (mountedRef.current !== true) return
            setLedgerError(errorInfo(error))
            setLedgerStatus(previous => (previous === 'ready' ? 'ready' : 'error'))
          })
          .finally(() => {
            inFlight.current.ledger = false
            if (mountedRef.current === true && latest.current.ledgerFilter !== kind) return run()
            return undefined
          })
      }, [])

      const loadHandoffs = useCallback(() => {
        if (inFlight.current.handoffs) return Promise.resolve()
        inFlight.current.handoffs = true
        return request('/handoffs')
          .then((data) => {
            if (mountedRef.current !== true) return
            setHandoffs(data)
            setHandoffsStatus('ready')
            setHandoffsError(null)
          }, (error) => {
            if (mountedRef.current !== true) return
            setHandoffsError(errorInfo(error))
            setHandoffsStatus(previous => (previous === 'ready' ? 'ready' : 'error'))
          })
          .finally(() => {
            inFlight.current.handoffs = false
          })
      }, [])

      /**
       * Drop one card's probe answer and disown its pending request: the
       * answer would describe a list that no longer exists. The in-flight
       * slot is released too, so the next probe starts at once instead of
       * waiting for a request whose result is already destined for the bin.
       */
      const clearProbe = useCallback((group) => {
        probeToken.current[group] += 1
        inFlight.current[`${group}Probe`] = false
        probeSetters[group](null)
      }, [])

      /** Drop every probe answer: the lists they described are gone (saved, discarded or reloaded). */
      const clearProbes = useCallback(() => {
        for (const group of Object.keys(PROBE_PATHS)) clearProbe(group)
      }, [clearProbe])

      const reloadConfig = useCallback(function run() {
        if (inFlight.current.config) return Promise.resolve()
        inFlight.current.config = true
        setConfigStatus('loading')
        return request('/config')
          .then((data) => {
            if (mountedRef.current !== true) return
            const next = configOf(data?.config)
            setConfigView({ saved: next, draft: clone(next) })
            setConfigStatus('ready')
            setConfigError(null)
            setServerIssues([])
            setSaveStatus('idle')
            setSaveResult(null)
            clearProbes()
          }, (error) => {
            if (mountedRef.current !== true) return
            setConfigError(errorInfo(error))
            setConfigStatus(previous => (previous === 'ready' ? 'ready' : 'error'))
          })
          .finally(() => {
            inFlight.current.config = false
          })
      }, [clearProbes])

      const refreshAll = useCallback(async ({ quiet = false } = {}) => {
        const current = latest.current
        const jobs = [loadState({ quiet })]
        if (current.tab === 'stats') jobs.push(loadStats(current.range))
        if (current.tab === 'ledger') jobs.push(loadLedger(), loadHandoffs())
        await Promise.all(jobs)
      }, [loadState, loadStats, loadLedger, loadHandoffs])

      useEffect(() => {
        void loadState()
      }, [loadState])

      useEffect(() => {
        if (tab === 'stats' && statsView === null && statsStatus === 'idle') void loadStats(range)
      }, [tab, statsView, statsStatus, range, loadStats])

      useEffect(() => {
        if (tab !== 'ledger') return
        if (ledgerView === null && ledgerStatus === 'idle') void loadLedger()
        if (handoffs === null && handoffsStatus === 'idle') void loadHandoffs()
      }, [tab, ledgerView, ledgerStatus, handoffs, handoffsStatus, loadLedger, loadHandoffs])

      // `/state` carries the config too; `/config` is only needed when the
      // settings tab is opened before any state arrived (or after it failed).
      useEffect(() => {
        if (tab === 'settings' && configView.draft === null && configStatus === 'idle' && stateStatus !== 'loading') void reloadConfig()
      }, [tab, configView.draft, configStatus, stateStatus, reloadConfig])

      // Auto refresh: skips ticks while the page is hidden and catches up
      // when it becomes visible again.
      useEffect(() => {
        const ticker = tickerRef.current
        if (ticker === null || ticker === undefined) return undefined
        ticker.configure(typeof refreshMs === 'number' ? refreshMs : 0)
        const off = ticker.subscribe(() => {
          if (typeof document !== 'undefined' && document.hidden === true) return
          void refreshAll({ quiet: true })
        })
        const onVisible = () => {
          if (typeof document === 'undefined' || document.hidden !== true) void refreshAll({ quiet: true })
        }
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', onVisible)
        return () => {
          off()
          if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') document.removeEventListener('visibilitychange', onVisible)
        }
      }, [refreshMs, refreshAll])

      // Success notices fade; an error stays until the next action.
      useEffect(() => {
        const dismissible = saveResult !== null && saveResult.level === 'ok'
          ? { kind: 'save', value: saveResult }
          : actionNotice !== null && actionNotice.level !== 'error' ? { kind: 'action', value: actionNotice } : null
        if (dismissible === null) return undefined
        const timer = setTimeout(() => {
          if (mountedRef.current !== true) return
          if (dismissible.kind === 'save') setSaveResult(previous => (previous === dismissible.value ? null : previous))
          else setActionNotice(previous => (previous === dismissible.value ? null : previous))
        }, TOAST_MS)
        if (timer !== null && timer !== undefined && typeof timer.unref === 'function') timer.unref()
        return () => clearTimeout(timer)
      }, [saveResult, actionNotice])

      // The dialog gives the focus back to the control that opened it.
      useEffect(() => {
        if (resetAsk !== true || typeof document === 'undefined') return undefined
        const previous = document.activeElement
        return () => {
          if (previous !== null && previous !== undefined && typeof previous.focus === 'function') previous.focus()
        }
      }, [resetAsk])

      // ---- draft edits ---------------------------------------------------------
      const patchDraft = useCallback((update) => {
        setConfigView(previous => (previous.draft === null ? previous : { ...previous, draft: update(previous.draft) }))
      }, [])

      /** Reviewer edits also drop a probe answer: it described the previous list. */
      const patchReviewers = useCallback((update) => {
        setConfigView(previous => (previous.draft === null
          ? previous
          : { ...previous, draft: { ...previous.draft, reviewers: update(previous.draft.reviewers) } }))
        clearProbe('reviewers')
      }, [clearProbe])

      const setField = useCallback((key, value) => patchDraft(draft => ({ ...draft, [key]: value })), [patchDraft])
      const setGroupField = useCallback((group, key, value) => (
        patchDraft(draft => ({ ...draft, [group]: { ...draft[group], [key]: value } }))
      ), [patchDraft])
      const setThresholdValue = useCallback((key, value) => patchDraft(draft => ({ ...draft, [key]: value })), [patchDraft])
      const slideThreshold = useCallback((key, value) => patchDraft(draft => applyThresholdEdit(draft, key, value)), [patchDraft])
      const applyPreset = useCallback((presetId) => {
        const preset = PRESETS.find(item => item.id === presetId)
        if (preset === undefined) return
        patchDraft(draft => ({
          ...draft,
          softThresholdTokens: preset.softThresholdTokens,
          thresholdTokens: preset.thresholdTokens,
          emergencyThresholdTokens: preset.emergencyThresholdTokens,
        }))
      }, [patchDraft])

      const patchRule = useCallback((index, patch) => patchDraft(draft => ({
        ...draft,
        workspaces: draft.workspaces.map((rule, position) => (position === index ? { ...rule, ...patch } : rule)),
      })), [patchDraft])
      const removeRule = useCallback((index) => patchDraft(draft => ({
        ...draft,
        workspaces: draft.workspaces.filter((_rule, position) => position !== index),
      })), [patchDraft])
      const moveRule = useCallback((index, delta) => patchDraft(draft => ({
        ...draft,
        workspaces: moveItem(draft.workspaces, index, delta),
      })), [patchDraft])
      const addRule = useCallback((kind, value = '') => patchDraft(draft => ({
        ...draft,
        workspaces: [...draft.workspaces, newRule(draft.workspaces, kind, value)],
      })), [patchDraft])

      const patchCandidate = useCallback((index, patch) => patchReviewers(reviewers => ({
        ...reviewers,
        candidates: reviewers.candidates.map((candidate, position) => (position === index ? { ...candidate, ...patch } : candidate)),
      })), [patchReviewers])
      const removeCandidate = useCallback((index) => patchReviewers(reviewers => ({
        ...reviewers,
        candidates: reviewers.candidates.filter((_candidate, position) => position !== index),
      })), [patchReviewers])
      const moveCandidate = useCallback((index, delta) => patchReviewers(reviewers => ({
        ...reviewers,
        candidates: moveItem(reviewers.candidates, index, delta),
      })), [patchReviewers])
      const setStrategy = useCallback((strategy) => patchReviewers(reviewers => ({ ...reviewers, strategy })), [patchReviewers])
      const setEffort = useCallback((effort) => patchReviewers(reviewers => ({ ...reviewers, effort })), [patchReviewers])
      const setFormValue = useCallback((key, value) => {
        setReviewerFormIssue(null)
        setReviewerForm(previous => ({ ...previous, [key]: value }))
      }, [])
      const addCandidate = useCallback(() => {
        const view = viewRef.current
        if (view.draft === null) return
        const form = formRef.current
        const provider = String(form.provider ?? '').trim()
        const model = String(form.model ?? '').trim()
        const label = String(form.label ?? '').trim()
        const issue = validateNewCandidate(view.draft.reviewers.candidates, { provider, model, label })
        if (issue !== null) {
          setReviewerFormIssue(issue)
          return
        }
        patchReviewers(reviewers => ({ ...reviewers, candidates: [...reviewers.candidates, newCandidate(reviewers.candidates, { provider, model, label })] }))
        setReviewerForm({ provider: '', model: '', label: '' })
        setReviewerFormIssue(null)
      }, [patchReviewers])

      // Lead and worker route lists: same edit verbs as a reviewer candidate,
      // but the lead list also carries the per-candidate effort. Like reviewer
      // edits, each one drops that card's probe answer: it described the
      // previous list.
      const patchLead = useCallback((update) => {
        patchDraft(draft => ({ ...draft, lead: update(draft.lead) }))
        clearProbe('lead')
      }, [patchDraft, clearProbe])
      const patchWorker = useCallback((update) => {
        patchDraft(draft => ({ ...draft, worker: update(draft.worker) }))
        clearProbe('worker')
      }, [patchDraft, clearProbe])
      const setLeadStrategy = useCallback((strategy) => patchLead(lead => ({ ...lead, strategy })), [patchLead])
      const patchLeadCandidate = useCallback((index, patch) => patchLead(lead => ({
        ...lead,
        candidates: lead.candidates.map((candidate, position) => (position === index ? { ...candidate, ...patch } : candidate)),
      })), [patchLead])
      const removeLeadCandidate = useCallback((index) => patchLead(lead => ({
        ...lead,
        candidates: lead.candidates.filter((_candidate, position) => position !== index),
      })), [patchLead])
      const moveLeadCandidate = useCallback((index, delta) => patchLead(lead => ({
        ...lead,
        candidates: moveItem(lead.candidates, index, delta),
      })), [patchLead])
      const addLeadCandidate = useCallback((input) => patchLead(lead => ({
        ...lead,
        candidates: [...lead.candidates, { ...newCandidate(lead.candidates, input), effort: EFFORTS.includes(input.effort) ? input.effort : 'high' }],
      })), [patchLead])

      const setWorkerField = useCallback((key, value) => patchWorker(worker => ({ ...worker, [key]: value })), [patchWorker])
      const patchWorkerCandidate = useCallback((index, patch) => patchWorker(worker => ({
        ...worker,
        candidates: worker.candidates.map((candidate, position) => (position === index ? { ...candidate, ...patch } : candidate)),
      })), [patchWorker])
      const removeWorkerCandidate = useCallback((index) => patchWorker(worker => ({
        ...worker,
        candidates: worker.candidates.filter((_candidate, position) => position !== index),
      })), [patchWorker])
      const moveWorkerCandidate = useCallback((index, delta) => patchWorker(worker => ({
        ...worker,
        candidates: moveItem(worker.candidates, index, delta),
      })), [patchWorker])
      const addWorkerCandidate = useCallback((input) => patchWorker(worker => ({
        ...worker,
        candidates: [...worker.candidates, newCandidate(worker.candidates, input)],
      })), [patchWorker])

      const setLeadFormValue = useCallback((key, value) => {
        setLeadFormIssue(null)
        setLeadForm(previous => ({ ...previous, [key]: value }))
      }, [])
      const setWorkerFormValue = useCallback((key, value) => {
        setWorkerFormIssue(null)
        setWorkerForm(previous => ({ ...previous, [key]: value }))
      }, [])
      /** Validate the add bar, append the candidate, reset the form. */
      const addLeadFromForm = useCallback(() => {
        const view = viewRef.current
        if (view.draft === null) return
        const provider = String(leadForm.provider ?? '').trim()
        const model = String(leadForm.model ?? '').trim()
        const label = String(leadForm.label ?? '').trim()
        const issue = validateNewCandidate(view.draft.lead.candidates, { provider, model, label })
        if (issue !== null) {
          setLeadFormIssue(issue)
          return
        }
        addLeadCandidate({ provider, model, label, effort: leadForm.effort })
        setLeadForm({ provider: '', model: '', label: '', effort: 'high' })
        setLeadFormIssue(null)
      }, [leadForm, addLeadCandidate])
      const addWorkerFromForm = useCallback(() => {
        const view = viewRef.current
        if (view.draft === null) return
        const provider = String(workerForm.provider ?? '').trim()
        const model = String(workerForm.model ?? '').trim()
        const label = String(workerForm.label ?? '').trim()
        const issue = validateNewCandidate(view.draft.worker.candidates, { provider, model, label })
        if (issue !== null) {
          setWorkerFormIssue(issue)
          return
        }
        addWorkerCandidate({ provider, model, label })
        setWorkerForm({ provider: '', model: '', label: '' })
        setWorkerFormIssue(null)
      }, [workerForm, addWorkerCandidate])

      // ---- writes --------------------------------------------------------------
      /** The top-bar switch writes at once; an untouched draft field follows it. */
      const toggleEnabled = useCallback(async () => {
        const view = viewRef.current
        if (view.saved === null || inFlight.current.toggle) return
        inFlight.current.toggle = true
        const next = view.saved.enabled !== true
        setTogglePending(true)
        setActionNotice(null)
        try {
          const result = await request('/config', { method: 'POST', body: { enabled: next } })
          if (mountedRef.current !== true) return
          setConfigView(previous => adoptConfig(previous, result.config, { mode: 'write', touch: ['enabled'] }))
          setState(previous => (previous === null || typeof previous !== 'object' ? previous : { ...previous, enabled: next }))
        } catch (error) {
          if (mountedRef.current !== true) return
          setActionNotice({ level: 'error', title: t('toggle.failed'), error: errorInfo(error) })
        } finally {
          inFlight.current.toggle = false
          if (mountedRef.current === true) setTogglePending(false)
        }
      }, [t])

      /**
       * 5/15/30/60 s are saved as `ui.refreshMs`; "off" has no config field
       * (the host minimum is 5 s), so it lasts for this page session only.
       */
      const changeRefresh = useCallback(async (raw) => {
        const next = Number(raw)
        if (!Number.isFinite(next) || next < 0) return
        if (next === 0) {
          setRefreshMs(0)
          return
        }
        const view = viewRef.current
        if (inFlight.current.refresh || view.saved === null || view.saved.ui?.refreshMs === next) {
          setRefreshMs(next)
          return
        }
        inFlight.current.refresh = true
        setRefreshMs(next)
        setRefreshPending(true)
        setActionNotice(null)
        try {
          const result = await request('/config', { method: 'POST', body: { ui: { refreshMs: next } } })
          if (mountedRef.current !== true) return
          setConfigView(previous => adoptConfig(previous, result.config, { mode: 'write', touch: ['ui'] }))
        } catch (error) {
          if (mountedRef.current !== true) return
          setRefreshMs(normalizeRefreshMs(view.saved.ui?.refreshMs))
          setActionNotice({ level: 'error', title: t('refresh.saveFailed'), error: errorInfo(error) })
        } finally {
          inFlight.current.refresh = false
          if (mountedRef.current === true) setRefreshPending(false)
        }
      }, [t])

      const save = useCallback(async () => {
        const view = viewRef.current
        if (view.draft === null || inFlight.current.save) return
        const issues = validateDraft(view.draft)
        if (issues.length > 0) {
          // Nothing is sent: the inline errors already name every field.
          setSaveStatus('error')
          setSaveResult({ level: 'error', title: t('save.invalid', { n: formatInt(issues.length, locale) }), detail: t('save.invalidDetail', { n: formatInt(issues.length, locale) }) })
          return
        }
        inFlight.current.save = true
        setSaveStatus('saving')
        setSaveResult(null)
        setServerIssues([])
        try {
          const result = await request('/config', { method: 'POST', body: payloadOf(view.draft) })
          if (mountedRef.current !== true) return
          const next = configOf(result.config)
          setConfigView({ saved: next, draft: clone(next) })
          setSaveStatus('idle')
          setSaveResult({
            level: 'ok',
            title: t('save.ok'),
            detail: persistenceText(result.persistence, t),
            warnings: Array.isArray(result.warnings) ? result.warnings.slice(0, 5) : [],
          })
          clearProbes()
          void loadState({ quiet: true })
        } catch (error) {
          // The draft stays exactly as typed; only the error is added.
          if (mountedRef.current !== true) return
          const info = errorInfo(error)
          setSaveStatus('error')
          setServerIssues(Object.entries(info.details).map(([field, message]) => ({ field, message: String(message) })))
          setSaveResult({
            level: 'error',
            title: t('save.failed'),
            detail: `${errorText(info, t)} (${info.code})`,
            warnings: [],
          })
        } finally {
          inFlight.current.save = false
        }
      }, [t, locale, loadState, clearProbes])

      const resetConfig = useCallback(async () => {
        if (inFlight.current.reset) return
        inFlight.current.reset = true
        setResetError(null)
        setResetting(true)
        try {
          const result = await request('/config/reset', { method: 'POST', body: { confirm: true } })
          if (mountedRef.current !== true) return
          const next = configOf(result.config)
          setConfigView({ saved: next, draft: clone(next) })
          setServerIssues([])
          setSaveStatus('idle')
          setSaveResult({ level: 'ok', title: t('save.resetOk'), warnings: [] })
          clearProbes()
          setResetAsk(false)
          void loadState({ quiet: true })
        } catch (error) {
          // The dialog stays open with the reason; the draft is untouched.
          if (mountedRef.current === true) setResetError(errorInfo(error))
        } finally {
          inFlight.current.reset = false
          if (mountedRef.current === true) setResetting(false)
        }
      }, [t, loadState, clearProbes])

      const discard = useCallback(() => {
        setReviewerFormIssue(null)
        void reloadConfig()
      }, [reloadConfig])

      /**
       * Catalog registration only — the answer never says a candidate works.
       * The card's current draft block is sent along (`reviewers`, `lead` or
       * `worker`), so an unsaved candidate is described too; the relay tools
       * keep reading the saved blocks. The request is read-only and never writes.
       *
       * The answer is applied only while the request still owns the card's
       * token: a clear or a newer probe in the meantime means the card shows
       * another list now, and the late answer is dropped (its `finally` does
       * not release a newer probe's slot either).
       */
      const probe = useCallback(async (group) => {
        const slot = `${group}Probe`
        if (!Object.hasOwn(PROBE_PATHS, group) || inFlight.current[slot]) return
        inFlight.current[slot] = true
        const token = probeToken.current[group] + 1
        probeToken.current[group] = token
        const owns = () => probeToken.current[group] === token
        const setView = probeSetters[group]
        setView({ status: 'running', data: null, error: null })
        try {
          const draft = viewRef.current.draft
          const data = await request(PROBE_PATHS[group], {
            method: 'POST',
            body: draft === null ? { force: true } : { force: true, [group]: draft[group] },
          })
          if (!owns() || mountedRef.current !== true) return
          setView({ status: 'done', data, error: null })
        } catch (error) {
          if (!owns() || mountedRef.current !== true) return
          setView({ status: 'error', data: null, error: errorInfo(error) })
        } finally {
          if (owns()) inFlight.current[slot] = false
        }
      }, [])

      /** One on-demand, read-only release check; the host caches the answer. */
      const checkUpdate = useCallback(async (force = false) => {
        if (inFlight.current.update) return
        inFlight.current.update = true
        setUpdateView({ status: 'checking', data: null, error: null })
        try {
          const data = await request(`/update-check${force === true ? '?force=1' : ''}`)
          if (mountedRef.current !== true) return
          setUpdateView({ status: 'ready', data, error: null })
        } catch (error) {
          if (mountedRef.current !== true) return
          setUpdateView({ status: 'error', data: null, error: errorInfo(error) })
        } finally {
          inFlight.current.update = false
        }
      }, [])

      const runBackfill = useCallback(async () => {
        if (inFlight.current.backfill) return
        inFlight.current.backfill = true
        setBackfillPending(true)
        setBackfillNotice(null)
        try {
          const result = await request('/backfill', { method: 'POST', body: { force: false } })
          if (mountedRef.current !== true) return
          const summary = result?.summary ?? null
          if (result?.started === true) {
            setBackfillNotice({
              level: 'ok',
              text: t('backfill.done', { events: formatInt(summary?.eventsImported ?? 0, locale), files: formatInt(summary?.filesScanned ?? 0, locale) }),
            })
          } else if (result?.reason === 'already-running') {
            setBackfillNotice({ level: 'info', text: t('backfill.busy') })
          } else {
            setBackfillNotice({ level: 'error', text: t('backfill.notStarted', { reason: result?.reason ?? '—' }) })
          }
          await refreshAll({ quiet: true })
        } catch (error) {
          if (mountedRef.current !== true) return
          setBackfillNotice({ level: 'error', title: t('backfill.failed'), error: errorInfo(error) })
        } finally {
          inFlight.current.backfill = false
          if (mountedRef.current === true) setBackfillPending(false)
        }
      }, [t, locale, refreshAll])

      const changeRange = useCallback((next) => {
        if (!RANGES.includes(next) || next === latest.current.range) return
        setRange(next)
        setStatsView(null)
        setStatsStatus('loading')
        setStatsError(null)
        void loadStats(next)
      }, [loadStats])

      const changeLedgerFilter = useCallback((next) => {
        setLedgerFilter(next)
        setLedgerView(null)
        setLedgerStatus('loading')
        setLedgerError(null)
        void loadLedger()
      }, [loadLedger])

      /** `key` identifies the button that flashes "copied"; `text` is copied. */
      const copyText = useCallback(async (key, text) => {
        const value = String(text ?? '')
        let copied = false
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(value)
            copied = true
          }
        } catch {
          copied = false
        }
        if (mountedRef.current !== true) return
        if (copied === false) {
          setExportNotice({ level: 'error', title: t('common.copyFailed') })
          return
        }
        setCopiedKey(String(key))
        if (copyTimer.current !== null) clearTimeout(copyTimer.current)
        copyTimer.current = setTimeout(() => {
          copyTimer.current = null
          if (mountedRef.current === true) setCopiedKey('')
        }, COPY_RESET_MS)
        if (copyTimer.current !== null && copyTimer.current !== undefined && typeof copyTimer.current.unref === 'function') copyTimer.current.unref()
      }, [t])

      const exportStats = useCallback((format) => {
        const view = statsView
        if (view === null || view.data === null || view.data === undefined) return
        const date = localDateKey(Date.now())
        const ok = format === 'json'
          ? download(`dsh-session-relay-stats-${date}.json`, JSON.stringify(view.data, null, 2), 'application/json', rootRef.current)
          : download(`dsh-session-relay-stats-${date}.csv`, statsCsv(view.data, t), 'text/csv;charset=utf-8', rootRef.current)
        if (mountedRef.current !== true) return
        setExportNotice(ok
          ? { level: 'ok', text: t('stats.exported', { name: `dsh-session-relay-stats-${date}.${format}` }) }
          : { level: 'error', title: t('stats.exportFailed') })
      }, [statsView, t])

      // ---- derived -------------------------------------------------------------
      const saved = configView.saved
      const draft = configView.draft
      const clientIssues = useMemo(() => (draft === null ? [] : validateDraft(draft)), [draft])
      const dirty = useMemo(() => isDirty(draft, saved), [draft, saved])
      const issueMap = useMemo(() => buildIssueMap(clientIssues, serverIssues, t), [clientIssues, serverIssues, t])
      const issues = useMemo(() => classifyIssues(issueMap), [issueMap])
      // Which candidate lists differ from the saved configuration: a probe
      // answer that described such a list is marked as unsaved.
      const dirtyGroups = useMemo(() => {
        const dirty = group => {
          if (draft === null || saved === null) return false
          return !deepEqual(payloadOf(draft)[group], payloadOf(saved)[group])
        }
        return { reviewers: dirty('reviewers'), lead: dirty('lead'), worker: dirty('worker') }
      }, [draft, saved])
      const reviewersDirty = dirtyGroups.reviewers

      const enabled = saved !== null && saved.enabled === true
      const version = typeof state?.version === 'string' && state.version !== '' ? state.version : null
      const thresholds = state !== null && state.thresholds !== null && state.thresholds !== undefined
        ? state.thresholds
        : (saved !== null ? { soft: saved.softThresholdTokens, hard: saved.thresholdTokens, emergency: saved.emergencyThresholdTokens } : null)
      const seen = Array.isArray(state?.workspace?.seen) ? state.workspace.seen : []
      const windowOk = typeof contextWindow === 'number' && contextWindow > 0
      const ratioWarning = windowOk && typeof draft?.thresholdTokens === 'number' && draft.thresholdTokens > 0.9 * contextWindow
        ? t('threshold.ratioWarn', { hard: formatInt(draft.thresholdTokens, locale), window: formatInt(contextWindow, locale) })
        : null
      const probing = probeView !== null && probeView !== undefined && probeView.status === 'running'
      const leadProbing = leadProbeView !== null && leadProbeView !== undefined && leadProbeView.status === 'running'
      const workerProbing = workerProbeView !== null && workerProbeView !== undefined && workerProbeView.status === 'running'
      const formError = reviewerFormIssue === null ? null : t(`v.${reviewerFormIssue.code}`, reviewerFormIssue.params)

      // ---- render --------------------------------------------------------------
      const selectValue = refreshMs === undefined ? '0' : String(refreshMs)
      const head = h('header', { className: 'sr-head' },
        h('div', null,
          h('h1', { className: 'sr-title' }, t('panel.title'),
            h('span', { className: 'sr-chip', title: t('version.title') }, version === null ? '—' : `v${version}`)),
          h('p', { className: 'sr-subtitle' }, t('panel.subtitle')),
          h('div', { className: 'sr-status' },
            saved !== null ? h(Tag, { tone: enabled ? 'ok' : 'err' }, enabled ? t('status.enabled') : t('status.disabled')) : null,
            persistenceTag(persistenceOf(state), t),
            updatedAt > 0 ? h('span', null, t('status.updatedAt', { time: formatDateTime(updatedAt, locale, { withSeconds: false }) })) : null)),
        h('div', { className: 'sr-headtools' },
          h('div', { className: 'sr-switch-wrap' },
            h('span', { id: 'sr-enable-label' }, t('toggle.enabled')),
            h(Switch, { checked: enabled, disabled: saved === null || togglePending, onChange: toggleEnabled, labelledBy: 'sr-enable-label' })),
          h('label', { className: 'sr-switch-wrap', title: t('refresh.hint') },
            h('span', null, t('refresh.auto')),
            h('select', {
              className: 'sr-input sr-select sr-input-xs',
              name: 'refreshMs',
              value: selectValue,
              'aria-label': t('refresh.auto'),
              title: t('refresh.hint'),
              disabled: refreshMs === undefined || refreshPending,
              onChange: event => { void changeRefresh(event?.target?.value) },
            },
            h('option', { value: '0' }, t('refresh.off')),
            refreshOptions(refreshMs).map(option => h('option', { key: option.ms, value: String(option.ms) },
              REFRESH_OPTIONS.includes(option.ms) ? t(option.labelKey) : t('refresh.custom', { duration: formatDuration(option.ms, t, locale) }))))),
          h(Btn, { onClick: () => { void refreshAll() }, disabled: refreshing, 'aria-label': refreshing === true ? t('common.refreshing') : t('common.refresh') },
            refreshing === true ? h(Spinner) : null,
            refreshing === true ? t('common.refreshing') : t('common.refresh'))))

      let panel = null
      if (tab === 'overview') {
        panel = state === null
          ? (stateStatus === 'error'
            ? h(ErrorBanner, { error: stateError, title: t('state.failed'), t, onRetry: () => { void loadState() }, retrying: refreshing })
            : h(Loading, { t }))
          : h(OverviewTab, {
            state,
            config: state.config ?? saved ?? DEFAULTS,
            t,
            locale,
            backfillPending,
            backfillNotice,
            onBackfill: runBackfill,
          })
      } else if (tab === 'stats') {
        panel = h(StatsTab, {
          view: statsView,
          status: statsStatus,
          error: statsError,
          range,
          thresholds,
          exportNotice,
          t,
          locale,
          onRange: changeRange,
          onExportCsv: () => exportStats('csv'),
          onExportJson: () => exportStats('json'),
          onRetry: () => { void loadStats(range) },
          refreshing: refreshing === true && statsView !== null,
        })
      } else if (tab === 'ledger') {
        panel = h(LedgerTab, {
          handoffs,
          handoffsStatus,
          handoffsError,
          ledger: ledgerView,
          ledgerStatus,
          ledgerError,
          filter: ledgerFilter,
          config: state?.config ?? saved ?? DEFAULTS,
          copiedKey,
          refreshing,
          t,
          locale,
          onCopy: copyText,
          onFilter: changeLedgerFilter,
          onRetry: () => { void refreshAll() },
        })
      } else {
        panel = draft === null
          ? (configStatus === 'loading' || stateStatus === 'loading'
            ? h(Loading, { t })
            : h(ErrorBanner, {
              error: configError ?? stateError,
              title: t('settings.unavailable'),
              t,
              onRetry: () => { void reloadConfig(); void loadState({ quiet: true }) },
            }))
          : h('div', { className: 'sr-form' },
            h(GeneralCard, { draft, t, onField: setField }),
            h(ThresholdCard, {
              draft,
              thresholds: issues.thresholds,
              contextWindow,
              ratioWarning,
              t,
              locale,
              onValue: setThresholdValue,
              onSlide: slideThreshold,
              onPreset: applyPreset,
              onContextWindow: setContextWindow,
            }),
            h(WorkspaceCard, {
              rules: draft.workspaces,
              groupIssues: { rows: issues.workspaceRows, group: issues.workspaceGroup },
              seen,
              canAdd: draft.workspaces.length < LIMITS.maxWorkspaces,
              fullAccess: state?.fullAccess ?? null,
              t,
              locale,
              onPatch: patchRule,
              onRemove: removeRule,
              onMove: moveRule,
              onAdd: addRule,
              onAddSeen: value => addRule('path', value),
            }),
            h(ReviewerCard, {
              reviewers: draft.reviewers,
              probe: probeView,
              cached: state?.reviewers?.candidates,
              reviewersDirty,
              groupIssues: issues.reviewerGroup,
              form: reviewerForm,
              formError,
              canAdd: draft.reviewers.candidates.length < LIMITS.maxCandidates,
              probing,
              t,
              locale,
              onToggle: (index, value) => patchCandidate(index, { enabled: value }),
              onMove: moveCandidate,
              onRemove: removeCandidate,
              onStrategy: setStrategy,
              onEffort: setEffort,
              onEnforce: value => setGroupField('reviewers', 'enforce', value),
              onProbe: () => { void probe('reviewers') },
              onForm: setFormValue,
              onAdd: addCandidate,
            }),
            h(LeadCard, {
              lead: draft.lead,
              probe: leadProbeView,
              leadDirty: dirtyGroups.lead,
              groupIssues: issues.leadGroup,
              canAdd: draft.lead.candidates.length < LIMITS.maxCandidates,
              form: leadForm,
              formError: leadFormIssue === null ? null : t(`v.${leadFormIssue.code}`, leadFormIssue.params),
              probing: leadProbing,
              t,
              locale,
              autoFailover: draft.autoFailover === true,
              onAutoFailover: value => setField('autoFailover', value),
              onStrategy: setLeadStrategy,
              onPatch: patchLeadCandidate,
              onMove: moveLeadCandidate,
              onRemove: removeLeadCandidate,
              onProbe: () => { void probe('lead') },
              onForm: setLeadFormValue,
              onAdd: addLeadFromForm,
            }),
            h(WorkerCard, {
              worker: draft.worker,
              probe: workerProbeView,
              workerDirty: dirtyGroups.worker,
              groupIssues: issues.workerGroup,
              canAdd: draft.worker.candidates.length < LIMITS.maxCandidates,
              form: workerForm,
              formError: workerFormIssue === null ? null : t(`v.${workerFormIssue.code}`, workerFormIssue.params),
              probing: workerProbing,
              t,
              locale,
              onField: setWorkerField,
              onPatch: patchWorkerCandidate,
              onMove: moveWorkerCandidate,
              onRemove: removeWorkerCandidate,
              onProbe: () => { void probe('worker') },
              onForm: setWorkerFormValue,
              onAdd: addWorkerFromForm,
            }),
            h(AdvancedCard, { draft, issues, t, locale, onField: setField, onGroup: setGroupField }),
            h(UpdateCard, { current: version, view: updateView, t, locale, onCheck: force => { void checkUpdate(force) } }),
            h(SaveBar, {
              dirty,
              saving: saveStatus === 'saving',
              result: saveResult,
              extra: issues.other.map(item => t('settings.issueAt', { field: item.field, message: item.text })),
              hasDraft: true,
              onSave: save,
              onReset: () => { setResetError(null); setResetAsk(true) },
              onDiscard: discard,
              t,
            }))
      }

      return h('div', { className: 'sr-root', ref: rootRef },
        head,
        stateError !== null && state !== null
          ? h(ErrorBanner, { error: stateError, title: t('state.stale'), t, onRetry: () => { void loadState() }, retrying: refreshing })
          : null,
        actionNotice !== null && actionNotice !== undefined && actionNotice.level === 'error'
          ? h(ErrorBanner, { error: actionNotice.error, title: actionNotice.title, t })
          : null,
        actionNotice !== null && actionNotice !== undefined && actionNotice.level !== 'error'
          ? h(Notice, { notice: actionNotice, t })
          : null,
        h(Tabs, { active: tab, onSelect: setTab, tabRefs, t }),
        h('div', { className: 'sr-panel', role: 'tabpanel', id: `sr-panel-${tab}`, 'aria-labelledby': `sr-tab-${tab}` }, panel),
        resetAsk === true
          ? h(ConfirmDialog, {
            titleId: 'sr-reset-title',
            title: t('save.resetTitle'),
            body: t('save.resetBody'),
            confirmLabel: t('save.resetConfirm'),
            cancelLabel: t('common.cancel'),
            busy: resetting,
            error: resetError,
            onConfirm: () => { void resetConfig() },
            onCancel: () => { setResetAsk(false); setResetError(null) },
            panelRef: dialogRef,
            t,
          })
          : null)
    }

    function persistenceOf(state) {
      const value = state?.persistence
      return value !== null && value !== undefined && typeof value === 'object' ? value : null
    }

    function persistenceTag(persistence, t) {
      if (persistence === null) return null
      const mode = persistence.mode === 'native' ? 'native' : 'file'
      return h(Tag, {
        tone: 'idle',
        title: mode === 'native' ? t('status.persistenceNativeHint') : t('status.persistenceFileHint', { reason: persistence.reason ?? '—' }),
      }, mode === 'native' ? t('status.persistenceNative') : t('status.persistenceFile', { reason: persistence.reason ?? '' }))
    }

    function persistenceText(persistence, t) {
      if (persistence === null || persistence === undefined || typeof persistence !== 'object') return undefined
      return persistence.mode === 'native' ? t('save.persistedNative') : t('save.persistedFile')
    }

    // -----------------------------------------------------------------------
    // Plugin entry
    // -----------------------------------------------------------------------

    /**
     * Insert the stylesheet with `document.createElement('style')`: it leaves
     * with the effect that owns it and does not depend on a host style API.
     * A leftover tag from a hot reload is replaced instead of reused, or a
     * changed stylesheet would never reach the page.
     */
    function insertStyles() {
      if (typeof document === 'undefined') return () => {}
      const previous = document.querySelector('style[data-plugin="dsh-session-relay"]')
      if (previous !== null && previous !== undefined && typeof previous.remove === 'function') previous.remove()
      const tag = document.createElement('style')
      if (typeof tag.setAttribute === 'function') tag.setAttribute('data-plugin', 'dsh-session-relay')
      tag.textContent = STYLE_TEXT
      document.head.appendChild(tag)
      return () => {
        if (typeof tag.remove === 'function') tag.remove()
      }
    }

    function apply(ctx) {
      // Every registration is guarded on its own: one failing piece must not
      // take the rest of the panel with it.
      const own = (setup, label) => {
        try {
          if (typeof ctx.effect === 'function') return ctx.effect(setup, label)
        } catch (error) {
          console.error(`[dsh-session-relay] ${label} 注册失败：`, error)
          return () => {}
        }
        try {
          const dispose = setup()
          return typeof dispose === 'function' ? dispose : () => {}
        } catch (error) {
          console.error(`[dsh-session-relay] ${label} 注册失败：`, error)
          return () => {}
        }
      }

      own(() => insertStyles(), 'dsh-session-relay: 样式')

      own(() => {
        const ticker = createTicker()
        tickerRef.current = ticker
        return () => {
          ticker.dispose()
          if (tickerRef.current === ticker) tickerRef.current = null
        }
      }, 'dsh-session-relay: 自动刷新')

      let currentLocale = () => 'zh'
      try {
        if (ctx.locale && typeof ctx.locale.register === 'function') own(() => ctx.locale.register(NS, { zh, en }), 'dsh-session-relay: 文案')
        if (ctx.locale && typeof ctx.locale.bind === 'function') translate = ctx.locale.bind(NS)
        // The locale snapshot's active language is `active` (not locale/id).
        currentLocale = () => {
          try {
            const snapshot = ctx.locale?.getSnapshot?.() ?? ctx.locale?.getLocale?.()
            return normalizeLocale(snapshot?.active)
          } catch {
            return 'zh'
          }
        }
      } catch (error) {
        console.error('[dsh-session-relay] 文案服务不可用，使用内置文案：', error)
        translate = (key, params) => interpolate(zh[key] ?? key, params)
      }

      // Subscriptions of mounted panels are released when the plugin goes away,
      // even if a slot were torn down after this context.
      own(() => {
        const subscriptions = new Set()
        localeWatch.current = {
          read: currentLocale,
          subscribe(listener) {
            if (!ctx.locale || typeof ctx.locale.subscribe !== 'function') return () => {}
            let off
            try {
              off = ctx.locale.subscribe(listener)
            } catch {
              return () => {}
            }
            const done = () => {
              if (typeof off === 'function') off()
              subscriptions.delete(done)
            }
            subscriptions.add(done)
            return done
          },
        }
        return () => {
          for (const done of [...subscriptions]) done()
          subscriptions.clear()
          localeWatch.current = null
        }
      }, 'dsh-session-relay: 语言订阅')

      try {
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          inject: () => ({ t: translate, locale: currentLocale() }),
        }, RelayPanel))
      } catch (error) {
        console.error('[dsh-session-relay] 主面板注册失败：', error)
      }

      try {
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 30,
          label: () => translate('panel.title'),
        }, RelayIcon))
      } catch (error) {
        console.error('[dsh-session-relay] 侧边栏入口注册失败：', error)
      }
    }

    exports.name = name
    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})
