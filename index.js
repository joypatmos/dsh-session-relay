/**
 * dsh-session-relay — host entry.
 *
 * What runs here (everything else lives in ./src):
 *
 * 1. Configuration. The schemastery schema is loaded through an optional peer
 *    (`@deepseek-ai/schemastery`) with `createRequire`; when it is available
 *    the module exports it as `Config` with every GUI-editable field
 *    `.volatile()`, and `configEditor.edit()` saves GUI writes into the active
 *    profile patch without remounting the plugin. When any part of that path
 *    is unavailable the plugin falls back to `$DSH_HOME/session-relay/
 *    config.json`; `/state.persistence` reports which mode is active and why.
 * 2. Guard. `agent/pre-step` records session activity, grants full access to
 *    a bootstrap session whose handoff, approval record and reviewer receipt
 *    bind by sha256, lifts a session whose path rule is listed in the
 *    read-only host authorisation file (the user's standing authorisation for
 *    a trusted directory), and folds one relay notice into the step when the
 *    context pressure reaches the hard line. A gate denial adds a separate
 *    notice and still records why. A matched workspace also gets one decision
 *    rule per turn, and `agent/turn-stopping` steers one decision nudge when
 *    a turn's terminal text is not the documented completion line. The
 *    no-compaction guard wraps the compaction engine (`ctx.compaction`) so a
 *    matched session is never compacted automatically — DSH's pressure
 *    threshold can sit below the relay lines (0.7.5 online: 380,928 against a
 *    430k soft line, and session 9db56b9c compacted at 380k instead of
 *    handing off) — and every turned-away trigger is a ledger row.
 *    `agent/request-error`
 *    performs the bounded failover along the configured lead chain and, once
 *    the failed turn has closed, re-queues the notice so the next turn
 *    continues on the new route (the same sweep resumes a reopened session
 *    whose notice is still parked in its inbox).
 * 3. Tools: `relay_status`, `relay_route`, `relay_stats`, `relay_reviewers`,
 *    `relay_handoff_check`, `relay_lead`, `relay_worker`.
 * 4. HTTP API under `/api/dsh-session-relay` (same-origin guarded) for the
 *    web client, plus the backfill and handoff scans behind the statistics.
 *
 * Every observer path is defensive: a failure logs and returns the untouched
 * decision, so the plugin can never break a model step or turn.
 *
 * Only Node built-ins and ./src/*.js are imported.
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { Backfill } from './src/backfill.js'
import {
  CONFIG_VERSION, ConfigError, DATA_DIR_NAME, FileConfigStore, buildConfigSchema, dataDirOf, defaultConfig, isPlainObject,
  isVolatileRef, sanitizeConfig, unwrapVolatile, validateAndMerge, validateConfig,
} from './src/config.js'
import { FULL_ACCESS_FILE, fullAccessFilePath, readFullAccessFile } from './src/full-access.js'
import { checkApproval, evaluateBootstrap } from './src/handoff-gate.js'
import { SCAN_CACHE_MS, handoffRoots, scanHandoffs } from './src/handoffs.js'
import { HttpError, PREFIX, createRouter, sanitizeMessage } from './src/http.js'
import {
  BOOTSTRAP_LOG_SCAN_EVENTS, DEFAULT_BOOTSTRAP_MARKER, alreadyInjected, bootstrapMessageOf, buildDecisionNudgeMessage,
  buildDecisionRuleMessage, buildFailoverMessage, buildHandoffGateMessage, buildQuotaResumeMessage, buildRelayDueMessage,
  hasDecisionMessage, isBootstrapPrompt, isQuotaFailure, isRouteFailure, logUserMessages, parseMeta, parseResetAt,
  pendingFailover, surfaceMessages, scheduledPrompt, textOf,
} from './src/protocol.js'
import { RouteDirectory, enabledRoutes, normalizeRoutes, priorityOf, routeMatches, selectableRoutes } from './src/lead.js'
import { ReviewerDirectory } from './src/reviewers.js'
import { precheckRRule, suggestRRule } from './src/rrule-precheck.js'
import { SESSIONS_LIMIT, StatsStore, packMetaList, rangeStart } from './src/stats.js'
import { UpdateCheckError, createUpdateChecker } from './src/update-check.js'
import { WorkspaceMatcher, createdAtOf, isSubagentHeader, pathWithin } from './src/workspaces.js'

export const name = 'session-relay'
export const inject = ['tools', 'tokenMeter', 'llm']
/** Keep in sync with package.json (the packaging test asserts it). */
export const version = '0.7.9'
export const REPOSITORY_URL = 'https://github.com/joypatmos/dsh-session-relay'
export const START_DELAY_MS = 30_000
/** Wait past a window's stated reset before resuming on it (clock skew, propagation). */
export const QUOTA_RESUME_BUFFER_MS = 30_000
/** The longest the plugin waits for a window to reopen; a weekly limit is left to the user. */
export const QUOTA_RESUME_MAX_WAIT_MS = 8 * 3600_000
/** How long a quota failure that states no reset keeps its route out of the walk. */
const QUOTA_COOLDOWN_MS = 5 * 60_000
const DECISION_MAP_LIMIT = 5_000
const TURN_SCAN_LIMIT = 20_000
/** The only terminal text that exempts a turn from the decision nudge. */
const DECISION_DONE_LINE = '已完成，无需决策'
/** The one sentence every lead / worker catalog answer carries: registration only, never a probe. */
const ROUTE_SEMANTICS = 'catalog-only: listModels registration; quota, credentials and reasoning tier are NOT probed'

// ---------------------------------------------------------------------------
// Native schema (optional peer)
// ---------------------------------------------------------------------------

function loadSchema() {
  try {
    const require = createRequire(import.meta.url)
    const loaded = require('@deepseek-ai/schemastery')
    const Schema = typeof loaded === 'function' ? loaded : loaded?.default
    if (typeof Schema !== 'function' || typeof Schema.object !== 'function') {
      return { Schema: null, reason: 'schema-shape-unexpected' }
    }
    return { Schema, reason: null }
  } catch (error) {
    const notFound = error?.code === 'MODULE_NOT_FOUND' || error?.code === 'ERR_MODULE_NOT_FOUND'
    return { Schema: null, reason: notFound ? 'schemastery-not-resolvable' : 'schemastery-load-failed' }
  }
}

function buildNativeConfig() {
  const loaded = loadSchema()
  if (loaded.Schema === null) return { Config: undefined, reason: loaded.reason }
  try {
    return { Config: buildConfigSchema(loaded.Schema), reason: null }
  } catch {
    // A schema bug must not keep the plugin from starting: fall back to file mode.
    return { Config: undefined, reason: 'schema-build-failed' }
  }
}

const native = buildNativeConfig()

/** schemastery `Config`, or `undefined` when the optional peer is unavailable. */
const Config = native.Config
export { Config }

export function schemaStatus() {
  return { available: Config !== undefined, reason: native.reason }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function safeWarn(ctx, message, error) {
  try {
    if (error === undefined) ctx?.logger?.warn?.(message)
    else ctx?.logger?.warn?.(message, error)
  } catch { /* logging must never break the step */ }
}

function toJson(value) {
  return JSON.parse(JSON.stringify(value))
}

function pressureOf(ctx, agent) {
  try {
    const pressure = ctx.tokenMeter.contextPressure(agent.session)
    const tokens = pressure && pressure.pressureTokens
    return typeof tokens === 'number' && Number.isFinite(tokens) ? tokens : null
  } catch {
    return null
  }
}

  function contextWindowOf(ctx, agent) {
    try {
      const pressure = ctx.tokenMeter.contextPressure(agent.session)
      const window = pressure && pressure.contextWindow
      return typeof window === 'number' && Number.isFinite(window) ? window : null
    } catch {
      return null
    }
  }

async function routeAvailable(ctx, route) {
  try {
    await ctx.llm.listModels(route.provider)
    return true
  } catch {
    return false
  }
}

function currentRouteOf(agent) {
  try {
    return agent.model.current() ?? null
  } catch {
    return null
  }
}

function modelOf(agent) {
  const route = currentRouteOf(agent)
  return { model: typeof route?.model === 'string' ? route.model : undefined, provider: typeof route?.provider === 'string' ? route.provider : undefined }
}

/** The configured lead chain: enabled candidates in order, with A/B/C priorities. */
function leadChainOf(cfg) {
  return enabledRoutes(cfg.lead).map((route, index) => ({ ...route, priority: priorityOf(index) }))
}

/** The optional worker block, or `{ enabled: false }` when the role is off. */
function workerOf(cfg) {
  if (cfg.worker?.enabled !== true) return { enabled: false }
  return { enabled: true, effort: cfg.worker.effort, candidates: enabledRoutes(cfg.worker) }
}

/** Whether the session's current route is one the configured lead chain allows (and its effort matches). */
function leadAllowed(cfg, current) {
  if (current === null || current === undefined) return false
  const index = enabledRoutes(cfg.lead).findIndex(route => routeMatches(route, current))
  return index >= 0 && current.reasoningEffort === enabledRoutes(cfg.lead)[index].effort
}

function okRender(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

const EMPTY_PARAMETERS = { type: 'object', additionalProperties: false, properties: {} }
const OPEN_OUTPUT = { type: 'object', additionalProperties: true }

/**
 * Verify a bootstrap prompt against the handoff file, its approval record and
 * the reviewer receipt it binds. The actual checks live in `src/handoff-gate.js`;
 * this wrapper keeps the public shape used by the guard and the tests:
 * the verified proof, or null (no bootstrap marker, or any gate denial).
 *
 * The public proof stays `{ handoff, sha, reviewer, verdict, relayId }`: the
 * receipt binding is internal to the gate and is not part of this shape.
 *
 * `reviewers` is optional: when passed (turn 1 / step 1 grant, pre-flight)
 * and `enforce` is on, an approval or receipt naming a reviewer outside the
 * enabled chain is denied. Session recognition (`isBootstrapSession`) omits
 * `reviewers` so already-delivered byte-bound bootstraps keep recognition.
 *
 * @returns {{ handoff: string, sha: string, reviewer: string|null, verdict: string|null, relayId: string|null }|null}
 */
export function verifyBootstrap({ root, cwd, prompt, approvalSuffix = '.approval.json', reviewers }) {
  const result = evaluateBootstrap({ root, cwd, prompt, approvalSuffix, reviewers })
  if (result.status !== 'grant') return null
  return {
    handoff: result.proof.handoff,
    sha: result.proof.sha,
    reviewer: result.proof.reviewer,
    verdict: result.proof.verdict,
    relayId: result.proof.relayId,
  }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

/**
 * Mount the plugin. `apply(ctx, config)` is the cordis entry; the extra
 * `options` are for tests (data directory, clock, schema availability).
 */
export function mount(ctx, config, options = {}) {
  const now = options.now ?? Date.now
  /** Timer primitives, injectable so the quota-resume tests are deterministic. */
  const setTimer = options.setTimeout ?? setTimeout
  const clearTimer = options.clearTimeout ?? clearTimeout
  const startedAt = now()
  const schemaAvailable = options.schemaAvailable ?? (Config !== undefined)
  const home = options.home ?? process.env.DSH_HOME?.trim() ?? join(homedir(), '.dsh')
  const dataDir = options.dataDir ?? dataDirOf(home)
  const sessionsDir = options.sessionsDir ?? join(home, 'sessions')
  const fileStore = options.fileStore ?? new FileConfigStore(dataDir)
  const startupWarnings = []
  const warn = (field, code, message) => startupWarnings.push({ field, code, message })

  const matcher = new WorkspaceMatcher({ now })
  const stats = new StatsStore({ dataDir, now })
  const reviewerDirectory = new ReviewerDirectory({
    now,
    listModels: provider => ctx.llm.listModels(provider),
    listProviders: () => ctx.llm.listProviders?.(),
  })
  /** Catalog cache for the lead / worker routes (a separate cache from reviewers). */
  const routeDirectory = new RouteDirectory({
    now,
    listModels: provider => ctx.llm.listModels(provider),
  })
  const backfill = new Backfill({ sessionsDir, stats, matcher, config: () => current, dataDir, logger: ctx?.logger, now })
  const verifiedBootstrapSessions = new Set()
  /**
   * Sessions this mount has already dealt with for an authorised workspace
   * rule — lifted, or found at `danger-full-access` already. It is what makes
   * the lift at most once per session and mount: a preset the user lowers by
   * hand afterwards is not raised again behind their back (and a second lift
   * would leave no ledger row, its key being taken already).
   */
  const grantedFullAccess = new Set()
  const fullAccessFile = fullAccessFilePath(dataDir)
  /** Last authorisation-file error announced, so a bad file warns once. */
  let fullAccessWarned = null
  const failoverCounts = new Map()
  /**
   * Routes whose quota window is known to be closed, process-wide (an
   * account's quota is shared by every session): `provider/model` → the
   * failure that closed it and when it reopens. Entries expire by themselves
   * and are pruned on read; a remount starts empty (the next failure refills
   * it). Only quota-class failures are recorded: auth, server and transport
   * trouble heals for other reasons and keeps the plain per-session cap.
   */
  const exhaustedRoutes = new Map()
  /** One pending quota-resume timer per session: `{ timer, at, route, seq }`; `seq` keys each arming in the ledger. */
  const quotaResumeTimers = new Map()
  /** Scheduled resumes handed over per session and mount, bounded like `maxFailovers`. */
  const quotaResumeCounts = new Map()
  /** Sessions whose quota wait the user's stop ended; a timer resume owed to them is dropped, not parked. */
  const cancelledQuotaWaits = new Set()
  /** Monotonic id of fired hand-overs, so a stale idle callback can be told from the current one. */
  let firedGeneration = 0
  /** Per session, the newest timer hand-over generation ever armed (bounded like the other per-session maps). */
  const timerGenerations = new Map()
  /**
   * Sessions the lead strategy already attempted (at most once per session and
   * mount). Marked before the first async step, so a missing catalog, a
   * refused selection or a thrown error is never retried on a later step.
   */
  const leadAttempted = new Set()
  /** Sessions whose lead selection already warned, so an unavailable chain does not flood the log. */
  const leadSelectionWarned = new Set()
  /** In-process round-robin cursor for `lead.strategy = round-robin`. */
  let leadRotation = 0
  /** Per-session last turn that received the decision rule (bounded to 5000). */
  const decisionRuleTurns = new Map()
  /** Per-session last turn that received a turn-stopping decision nudge (bounded to 5000). */
  const decisionNudgeTurns = new Map()
  /** Live compaction wrap summary for `/state` and `relay_status`: how many instances are wrapped, last methods, diagnostics. */
  const compactionWrap = {
    engine: false,
    engines: 0,
    methods: [],
    detail: {
      inject: typeof ctx.inject === 'function' ? 'pending' : 'unavailable',
      attempts: 0,
      lastAt: null,
      lastError: null,
      host: null,
      realm: null,
      level: null,
      failed: [],
      healed: 0,
      lostAt: null,
      lostReason: null,
    },
  }
  /** The newest finding that the configured lines exceed a routed model's message budget (no-compaction mode), for the GUI and the tools. */
  let budgetFinding = null
  let current = defaultConfig()
  let webServer = null
  let disposed = false

  const hasVolatileRefs = () => schemaAvailable && isVolatileRef(config?.enabled)
  const cordisConfig = () => {
    if (!config || typeof config !== 'object') return {}
    const out = {}
    for (const key of Object.keys(defaultConfig())) out[key] = unwrapVolatile(config[key])
    return out
  }

  /** `native` when the schema, volatile refs, the editor and the entry line up. */
  function persistence() {
    if (!schemaAvailable) return { mode: 'file', reason: native.reason ?? 'schema-unavailable', schemaAvailable: false }
    if (!hasVolatileRefs()) return { mode: 'file', reason: 'no-volatile-refs', schemaAvailable: true }
    let editor = null
    try {
      editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : null
    } catch {
      editor = null
    }
    if (!editor || typeof editor.edit !== 'function') return { mode: 'file', reason: 'config-editor-unavailable', schemaAvailable: true }
    if (!ctx.fiber?.entry) return { mode: 'file', reason: 'no-loader-entry', schemaAvailable: true }
    return { mode: 'native', reason: 'schema+config-editor', schemaAvailable: true }
  }

  /** Apply the sanitized configuration to every derived piece of state. */
  function applyConfig() {
    startupWarnings.length = 0
    current = sanitizeConfig(rawConfig(), { warn }).config
    matcher.configure(current.workspaces)
    stats.configure({ retentionDays: current.stats.retentionDays, maxSessions: current.stats.maxSessions })
  }

  /** Re-read the configuration from its live source and re-derive cached state. */
  function resync(reason = 'startup', { quiet = false } = {}) {
    applyConfig()
    // A strategy change must reach sessions a previous strategy already
    // handled: forget the per-session selection marks (the catalog cache stays).
    leadAttempted.clear()
    leadSelectionWarned.clear()
    scheduleBackfillTimer()
    if (!quiet) safeWarn(ctx, `session-relay: configuration reloaded (${reason})`)
  }

  function rawConfig() {
    if (hasVolatileRefs() && persistence().mode === 'native') return cordisConfig()
    const stored = fileStore.exists() ? fileStore.load() : null
    if (stored?.config) return stored.config
    return cordisConfig()
  }

  const get = () => current
  let fileModeWarned = false

  /** Issues of a save for the GUI: what the validator dropped, then what the reload found. */
  function issuesOf(...lists) {
    const seen = new Set()
    const out = []
    for (const issue of lists.flat()) {
      const key = `${issue.field}\u0000${issue.code}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ ...issue })
    }
    return out
  }

  /** Announce the fallback once per reason instead of on every save. */
  function warnFileModeOnce(reason) {
    if (fileModeWarned) return
    fileModeWarned = true
    safeWarn(ctx, `session-relay: native config unavailable (${reason}); using the file fallback`)
  }

  async function saveConfig(candidate) {
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new ConfigError('invalid_config', 'config must be an object', { config: 'config must be an object' })
    }
    const mode = persistence()
    let warnings = []
    if (mode.mode === 'native') {
      const editor = ctx.get('configEditor')
      const entry = ctx.fiber.entry
      // Validate first so a bad candidate is a 400 before anything is touched;
      // the callback validates again against the entry's current raw config.
      warnings = validateAndMerge(entry.options?.config ?? {}, candidate).warnings
      await editor.edit(entry, (active) => {
        const result = validateAndMerge(active, candidate)
        warnings = result.warnings
        return toJson(result.config)
      })
      if (!disposed) resync('config-editor', { quiet: true })
    } else {
      const result = validateAndMerge(rawConfig(), candidate)
      warnings = result.warnings
      fileStore.save(toJson(result.config), CONFIG_VERSION)
      resync('file-config', { quiet: true })
      warnFileModeOnce(mode.reason)
    }
    // The validator's warnings (unknown fields that were dropped, §5.3) are
    // reported here: the stored config is already clean when it is re-read.
    return { ok: true, config: toJson(current), warnings: issuesOf(warnings, startupWarnings), persistence: persistence(), fullAccess: fullAccessView() }
  }

  async function resetConfig() {
    const mode = persistence()
    if (mode.mode === 'native') {
      await ctx.get('configEditor').edit(ctx.fiber.entry, () => toJson(defaultConfig()))
      if (!disposed) resync('config-reset', { quiet: true })
    } else {
      fileStore.reset(toJson(defaultConfig()))
      resync('config-reset', { quiet: true })
    }
    return { ok: true, config: toJson(current), warnings: [], persistence: persistence(), fullAccess: fullAccessView() }
  }

  // --- backfill schedule ---------------------------------------------------

  const timers = { startup: null, interval: null, startupArmed: true, nextAt: null }

  function clearTimers() {
    clearBackfillTimers()
    clearQuotaResumeTimers()
  }

  /** The backfill schedule only; the quota waits are none of its business (a config resync must not cancel them). */
  function clearBackfillTimers() {
    if (timers.startup !== null) clearTimeout(timers.startup)
    if (timers.interval !== null) clearInterval(timers.interval)
    timers.startup = null
    timers.interval = null
    timers.nextAt = null
  }

  /** Every pending quota wait — only dispose calls this (and a re-arm replaces one). */
  function clearQuotaResumeTimers() {
    for (const pending of quotaResumeTimers.values()) clearTimer(pending.timer)
    quotaResumeTimers.clear()
  }

  function scheduleBackfillTimer() {
    const settings = current.stats
    if (!settings.autoBackfill) {
      clearBackfillTimers()
      return
    }
    if (timers.interval === null || timers.intervalMinutes !== settings.rescanMinutes) {
      if (timers.interval !== null) clearInterval(timers.interval)
      timers.intervalMinutes = settings.rescanMinutes
      timers.interval = settings.rescanMinutes > 0
        ? setInterval(() => {
          timers.nextAt = now() + settings.rescanMinutes * 60_000
          void runBackfill()
        }, settings.rescanMinutes * 60_000)
        : null
      timers.interval?.unref?.()
    }
    if (timers.startup === null && timers.startupArmed) {
      // First automatic backfill shortly after start, then on the rescan interval.
      timers.startupArmed = false
      timers.startup = setTimeout(() => {
        timers.startup = null
        timers.nextAt = timers.interval === null ? null : now() + current.stats.rescanMinutes * 60_000
        void runBackfill()
      }, START_DELAY_MS)
      timers.startup.unref?.()
    }
    timers.nextAt = timers.startup !== null
      ? now() + START_DELAY_MS
      : (timers.interval === null ? null : now() + Math.max(1, (timers.nextAt ?? now()) - now()))
  }

  async function runBackfill({ force = false } = {}) {
    try {
      const result = await backfill.run({ force })
      // New sessions may add project roots to the handoff scan.
      handoffs.at = 0
      return result
    } catch (error) {
      safeWarn(ctx, 'session-relay: backfill failed', error)
      return { started: false, reason: 'backfill-failed', summary: backfill.status()?.lastSummary ?? null }
    }
  }

  // --- handoff ledger ------------------------------------------------------

  const handoffs = { at: 0, rows: [], meta: { dirs: 0, entries: 0, truncated: false, warnings: [] } }

  function scanHandoffsNow() {
    const cfg = get()
    const roots = handoffRoots(cfg.workspaces, stats.allSessions())
    const result = scanHandoffs({ roots, now, approvalSuffix: cfg.policy.approvalSuffix })
    handoffs.at = now()
    handoffs.rows = result.rows
    handoffs.meta = { roots: roots.length, dirs: result.dirs, entries: result.entries, truncated: result.truncated, warnings: result.warnings }
    return handoffs
  }

  function handoffRows() {
    if (now() - handoffs.at > SCAN_CACHE_MS) return scanHandoffsNow().rows
    return handoffs.rows
  }

  // --- views ---------------------------------------------------------------

  const reviewerCandidates = () => get().reviewers.candidates

  function aggregate(range, limitSessions) {
    const cfg = get()
    return stats.aggregate({ range, limitSessions, handoffs: handoffRows(), rules: cfg.workspaces, reviewerCandidates: reviewerCandidates() })
  }

  function sessionRow(session) {
    return {
      id: session.id,
      cwd: session.cwd ?? null,
      workspaceId: session.workspaceId ?? null,
      firstSeen: session.firstSeen ?? null,
      lastSeen: session.lastSeen ?? null,
      activeMs: session.activeMs,
      wallMs: Math.max(0, (session.lastSeen ?? 0) - (session.firstSeen ?? 0)),
      pressurePeak: session.pressurePeak,
      relayDue: session.relayDue,
      failovers: session.failovers,
      bootstrap: session.bootstrap !== null,
      bootstrapKind: session.bootstrap,
    }
  }

  function workspaceSeen() {
    return stats.seenCwds(30).map(row => {
      const match = matcher.match(row.cwd)
      return { ...row, matched: match.matched === true, workspaceId: match.matched ? match.workspaceId : null, label: match.matched ? match.label : null }
    })
  }

  /**
   * Read the host authorisation file, announcing a new problem once (a bad
   * file is re-read on every step; it must not flood the log). Failures grant
   * nothing: `grants` is empty unless the file is valid.
   */
  function loadFullAccess() {
    const result = readFullAccessFile(fullAccessFile)
    const signature = result.status !== 'invalid'
      ? result.status
      : `${result.error.code}:${result.error.details?.mode ?? ''}`
    if (signature !== fullAccessWarned) {
      fullAccessWarned = signature
      if (result.status === 'invalid') {
        safeWarn(ctx, `session-relay: full-access file ignored (${result.error.code}: ${result.error.message})`)
      }
    }
    return result
  }

  /**
   * What the panel is allowed to know about the authorisation file.
   *
   * The file is the user's own host-side list and may hold dormant or private
   * paths that no configured rule can use. The unauthenticated read API must
   * not turn into a disclosure of that list, so only paths a configured
   * `path` rule can actually use are returned (plus the total count), never
   * the raw file entries.
   */
  function fullAccessView() {
    const result = loadFullAccess()
    const visible = []
    const matched = new Set()
    for (const rule of get().workspaces) {
      if (rule.match !== 'path') continue
      const path = String(rule.path ?? '').trim()
      if (path === '') continue
      const normalized = resolve(path)
      if (!result.grants.has(normalized) || matched.has(normalized)) continue
      matched.add(normalized)
      visible.push(path)
    }
    return {
      file: `${DATA_DIR_NAME}/${FULL_ACCESS_FILE}`,
      status: result.status,
      error: result.error === null ? null : { code: result.error.code, message: result.error.message },
      pathCount: result.paths.length,
      paths: visible,
      hiddenCount: Math.max(0, result.paths.length - matched.size),
    }
  }

  function stateView() {
    const cfg = get()
    const sessions = stats.allSessions().filter(session => session.matched).sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0))
    return {
      ok: true,
      version,
      uptimeMs: Math.max(0, now() - startedAt),
      generatedAt: now(),
      enabled: cfg.enabled,
      persistence: persistence(),
      config: toJson(cfg),
      thresholds: { soft: cfg.softThresholdTokens, hard: cfg.thresholdTokens, emergency: cfg.emergencyThresholdTokens },
      warnings: startupWarnings.map(issue => ({ ...issue })),
      fullAccess: fullAccessView(),
      compaction: compactionView(),
      budget: budgetFinding,
      workspace: {
        rules: cfg.workspaces.length,
        seen: workspaceSeen(),
      },
      reviewers: {
        strategy: cfg.reviewers.strategy,
        effort: cfg.reviewers.effort,
        enforce: cfg.reviewers.enforce !== false,
        candidates: reviewerDirectory.describe(cfg.reviewers, reviewerDirectory.peek(cfg.reviewers)),
      },
      kpi: aggregate('all').totals,
      recentSessions: sessions.slice(0, 20).map(sessionRow),
      recentEvents: stats.recent({ limit: 30 }),
      backfill: { ...backfill.status(), auto: cfg.stats.autoBackfill, rescanMinutes: cfg.stats.rescanMinutes, nextAutoAt: nextAutoAt() },
      handoffs: { total: handoffs.rows.length, truncated: handoffs.meta.truncated, scannedAt: handoffs.at },
      schema: { available: schemaAvailable },
    }
  }

  /** The no-compaction guard as the GUI and the tools see it: the switch, what is wrapped right now, and why not when idle. */
  function compactionView() {
    return {
      block: get().compaction.block === true,
      engine: compactionWrap.engine,
      methods: [...compactionWrap.methods],
      engines: liveInstances.size,
      detail: { ...compactionWrap.detail, failed: [...compactionWrap.detail.failed] },
    }
  }

  /** When the next automatic backfill starts; null when none is scheduled. */
  function nextAutoAt() {
    return timers.nextAt === null ? null : Math.max(now(), timers.nextAt)
  }

  function statsView(query) {
    const range = String(query?.get?.('range') ?? '7d')
    if (rangeStart(range, now()) === null) throw new HttpError(400, 'invalid_range', 'range must be one of 24h, 7d, 30d, all')
    const limit = Math.max(1, Math.min(Math.floor(Number(query?.number?.('limitSessions', SESSIONS_LIMIT)) || SESSIONS_LIMIT), SESSIONS_LIMIT))
    return { ok: true, ...aggregate(range, limit) }
  }

  function handoffView() {
    const rows = handoffRows()
    const cfg = get()
    return {
      ok: true,
      generatedAt: now(),
      scannedAt: handoffs.at,
      truncated: handoffs.meta.truncated,
      scanned: { roots: handoffs.meta.roots ?? 0, dirs: handoffs.meta.dirs, entries: handoffs.meta.entries },
      warnings: handoffs.meta.warnings.length,
      rows: rows.map(row => ({
        id: row.id,
        workspaceId: row.workspaceId,
        file: row.file,
        name: row.name,
        relayStatus: row.relayStatus,
        oldSession: row.oldSession,
        sha256: row.sha256,
        shaPartial: row.shaPartial,
        size: row.size,
        mtimeMs: row.mtimeMs,
        at: row.at,
        approvedAt: row.approvedAt ?? null,
        approval: row.approval,
      })),
    }
  }

  /**
   * The reviewers block a probe should describe. `/probe` never writes, so the
   * panel may hand over its current (possibly unsaved) list and see the
   * catalog for exactly what it shows. The block still runs through the save
   * validator, so a probed list is one that could actually persist; the saved
   * block remains the default and is what `relay_reviewers` reads.
   */
  function probeReviewers(input) {
    if (!isPlainObject(input)) throw new HttpError(400, 'invalid_reviewers', 'reviewers must be an object')
    const result = validateConfig({ ...get(), reviewers: input })
    const issue = result.errors.find(item => item.field === 'reviewers' || item.field.startsWith('reviewers.'))
    if (issue !== undefined) throw new HttpError(400, 'invalid_reviewers', issue.message)
    return result.config.reviewers
  }

  /**
   * Refresh the provider catalogs (cached 60 s; `force` bypasses the cache).
   * Without a `reviewers` block the saved configuration is described; with one,
   * the panel's current draft is, and `source` says which answered.
   */
  async function probeView({ force = false, reviewers = null } = {}) {
    const cfg = get()
    if (force) reviewerDirectory.invalidate()
    const draft = reviewers !== null && reviewers !== undefined
    const list = await reviewerDirectory.list(draft ? probeReviewers(reviewers) : cfg.reviewers)
    return {
      ok: true,
      ...list,
      source: draft ? 'draft' : 'saved',
      note: 'catalogAvailable only means the provider catalog lists the model; quota and credentials are not probed (probed=false)',
    }
  }

  /**
   * The lead or worker block `/probe-routes` should describe. The route never
   * writes, so the panel may hand over the card's current (possibly unsaved)
   * block and see the catalog for exactly what it shows. The block still runs
   * through the save validator, so a probed chain is one that could actually
   * persist; only that block's errors count here (the rest of the saved
   * configuration is not re-judged).
   */
  function probeRouteBlock(group, input) {
    if (!isPlainObject(input)) throw new HttpError(400, 'invalid_routes', `${group} must be an object`)
    const result = validateConfig({ ...get(), [group]: input })
    const issue = result.errors.find(item => item.field === group || item.field.startsWith(`${group}.`))
    if (issue !== undefined) throw new HttpError(400, 'invalid_routes', issue.message)
    return result.config[group]
  }

  /**
   * Refresh the route catalogs (cached 60 s; `force` bypasses the cache) and
   * describe the lead and/or worker blocks. Without a block in the body the
   * saved lead and worker are described and `source` is `saved`; with one or
   * both, exactly the supplied drafts are and it is `draft`. Every route of a
   * block is probed, enabled or not, so each row of the card can carry its
   * catalog fact. The blocks are validated before anything is read, so a
   * refused probe leaves the cache as it was.
   */
  async function probeRoutesView({ force = false, lead = null, worker = null } = {}) {
    const cfg = get()
    const draftLead = lead !== null && lead !== undefined
    const draftWorker = worker !== null && worker !== undefined
    const blocks = {
      lead: draftLead || !draftWorker ? (draftLead ? probeRouteBlock('lead', lead) : cfg.lead) : null,
      worker: draftWorker || !draftLead ? (draftWorker ? probeRouteBlock('worker', worker) : cfg.worker) : null,
    }
    if (force) routeDirectory.invalidate()
    const routes = [...normalizeRoutes(blocks.lead), ...normalizeRoutes(blocks.worker)]
    const catalog = await routeDirectory.catalog(routes)
    const view = {
      ok: true,
      source: draftLead || draftWorker ? 'draft' : 'saved',
      probed: false,
      semantics: ROUTE_SEMANTICS,
      probedAt: catalog.probedAt,
    }
    if (blocks.lead !== null) {
      view.lead = { strategy: blocks.lead.strategy, candidates: routeDirectory.describe(blocks.lead, catalog) }
    }
    if (blocks.worker !== null) {
      view.worker = { enabled: blocks.worker.enabled, effort: blocks.worker.effort, candidates: routeDirectory.describe({ ...blocks.worker, effort: blocks.worker.effort }, catalog) }
    }
    return view
  }

  /**
   * The read-only release check. It runs only when the panel asks for it, and
   * its failure is a 502 with a classed code rather than a generic 500: the
   * message is short and carries no path, so it is safe to show in the panel.
   */
  const checkUpdates = createUpdateChecker({
    repo: REPOSITORY_URL.replace(/^https:\/\/github\.com\//, ''),
    currentVersion: version,
    // Resolve `fetch` at call time: a mount must never depend on a global that
    // a different runtime may not provide.
    fetchImpl: (url, options) => (typeof globalThis.fetch === 'function'
      ? globalThis.fetch(url, options)
      : Promise.reject(new UpdateCheckError('update_check_unavailable', 'This runtime provides no fetch'))),
  })
  async function updateView(options) {
    try {
      return await checkUpdates(options)
    } catch (error) {
      if (error instanceof UpdateCheckError) throw new HttpError(502, error.code, error.message)
      throw error
    }
  }

  // --- HTTP ---------------------------------------------------------------

  /** Host paths that must never reach a client. */
  const sensitiveLiterals = () => {
    const literals = [
      { value: dataDir, label: '<data-dir>' },
      { value: fullAccessFile, label: '<full-access-file>' },
      { value: sessionsDir, label: '<sessions-dir>' },
      { value: home, label: '<dsh-home>' },
      { value: homedir(), label: '<home>' },
      { value: process.cwd(), label: '<cwd>' },
    ]
    for (const rule of get().workspaces) {
      if (rule.path) literals.push({ value: rule.path, label: '<workspace>' })
    }
    return literals
  }

  /**
   * A refused edit reaches the GUI with the editor's own words (§5.1:
   * "editor 拒绝/高优先层覆盖时原样报告给 GUI"), sanitized — an editor
   * error may name a profile file. Validation errors keep their 400.
   */
  const editFailure = (error) => {
    if (error instanceof HttpError || error?.name === 'ConfigError') return error
    return new HttpError(409, 'config_edit_failed', sanitizeMessage(error?.message ?? String(error), sensitiveLiterals()), {})
  }

  /** A native write: after validation only the editor can fail here. */
  const nativeWrite = async (write) => {
    if (persistence().mode !== 'native') return write()
    try {
      return await write()
    } catch (error) {
      throw editFailure(error)
    }
  }

  const router = createRouter({
    getOrigin: () => (webServer ? webServer.getOrigin?.() : undefined),
    sensitive: sensitiveLiterals,
    onError: error => safeWarn(ctx, 'session-relay: request failed', error),
    health: () => ({ ok: true, version, active: get().enabled, uptimeMs: Math.max(0, now() - startedAt) }),
    version: () => ({ name: 'dsh-session-relay', version, repositoryUrl: REPOSITORY_URL }),
    state: () => stateView(),
    stats: query => statsView(query),
    ledger: query => stats.recent({ limit: Math.max(0, Math.min(Math.floor(Number(query.number('limit', 100)) || 0), 500)), kind: query.get('kind'), sessionId: query.get('sessionId') }),
    config: () => ({ ok: true, config: toJson(get()), warnings: startupWarnings.map(issue => ({ ...issue })), persistence: persistence(), fullAccess: fullAccessView() }),
    saveConfig: body => nativeWrite(() => saveConfig(body)),
    resetConfig: () => nativeWrite(() => resetConfig()),
    probe: body => probeView({ force: body?.force === true, reviewers: body?.reviewers ?? null }),
    probeRoutes: body => probeRoutesView({ force: body?.force === true, lead: body?.lead ?? null, worker: body?.worker ?? null }),
    backfill: async body => {
      const result = await runBackfill({ force: body?.force === true })
      handoffs.at = 0
      return { ok: result.started === true, started: result.started === true, reason: result.reason ?? null, summary: result.summary ?? null, backfill: backfill.status() }
    },
    resetStats: () => {
      stats.reset()
      backfill.state.files = {}
      backfill.state.keys = []
      handoffs.at = 0
      return { ok: true }
    },
    handoffs: () => handoffView(),
    updateCheck: options => updateView(options),
  })

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      webServer = webCtx.webServer
      webCtx.effect(() => webCtx.webServer.register({ kind: 'prefix', path: PREFIX, handler: router }))
    })
  }

  // --- no-compaction guard -----------------------------------------------

  /**
   * Per-engine record of this plugin's wrap: the methods it replaced and the
   * function that puts the originals back. A global symbol, so a
   * re-instantiated module still recognises its own earlier wrap.
   */
  const COMPACTION_WRAP = Symbol.for('dsh-session-relay.compaction.wrap')
  /** Cordis wraps services in a traceable proxy; this symbol on the proxy reads the instance underneath. */
  const CORDIS_ORIGINAL = Symbol.for('cordis.original')

  /**
   * The instance behind a cordis traceable proxy, or the value itself. The
   * wrap must land on the instance: the proxy's set trap would write through
   * a shadow receiver (and recurse on an own data property), while the
   * backend's `this.<method>` lookups resolve on the instance.
   */
  function unwrapTraceable(value) {
    try {
      const original = value?.[CORDIS_ORIGINAL]
      return original !== null && typeof original === 'object' ? original : value
    } catch {
      return value
    }
  }
  /**
   * The engine entry points the guard turns a matched session away from:
   * `compactIfNeeded`, the public seam (`'pressure'` at a step boundary,
   * `'context-overflow'` after a provider rejection — pruning included), and
   * `compactPressure`, the backend-private method the model-switch branch of
   * `agent/pre-step` calls directly (a route failover is such a switch),
   * wrapped only when the backend has it.
   *
   * DSH asks the pressure seam on *every* step and the switch branch on every
   * switch, and answers `null` itself most of the time. So the wrapper does
   * not block blindly: it reproduces the backend's own threshold arithmetic
   * (`wouldBackendCompact`) and only when DSH was about to compact for real
   * does it answer `null` in its place and write the ledger row (K3-flash R1
   * P1-1: recording at the entry wrote a row per matched session, not per
   * turned-away compaction). Below the line the original runs untouched, so
   * DSH's own `null` flows back exactly as before.
   */
  const COMPACTION_GUARDS = Object.freeze(['compactIfNeeded', 'compactPressure'])
  /**
   * The compaction sink, `compactRegion(start, end, agent, signal)`: the one
   * method every real compaction ends in. Our guards return before it on the
   * paths they own; the sink wrap is the net under a backend that calls it
   * directly from a path they do not — then the row says `region`.
   */
  const COMPACTION_SINK = 'compactRegion'
  /** compaction-basic's defaults (`config.ts`): the pressure fraction, the headroom, and the formula that caps the threshold. */
  const BASIC_DEFAULT_THRESHOLD_RATIO = 0.8
  const BASIC_DEFAULT_HEADROOM_TOKENS = 65_536
  /** Kept outside the budget-capped relay line (K3.2 P1-1): the room a step's input and the relay notice need. The backend's own headroom. */
  const BUDGET_RESERVE_TOKENS = BASIC_DEFAULT_HEADROOM_TOKENS
  /** Warn-once flags for the ledger write and the wrap. */
  let compactionLedgerWarned = false
  let compactionGuardLedgerWarned = false
  let compactionWrapWarned = false
  let compactionBackendWarned = false
  /** Reasons a self-heal failure already warned about on this mount (warn once per reason). */
  const compactionGuardWarnedReasons = new Set()
  /** Monotonic counter keeping `compaction_guard` transition keys distinct even within one millisecond. */
  let compactionGuardSeq = 0
  /**
   * Agents whose `compactIfNeeded` the guard already decided "not yet" for
   * and let through: the backend then calls `this.compactPressure` itself,
   * and that inner call is the same decision (K3.2 P2-3) — one measurement,
   * one verdict, never a `model-switch` row for a step-pressure block.
   * WeakSet: one entry per live agent, gone with it.
   */
  const reentrant = new WeakSet()
  /** The live wrap records of this mount, so `dispose()` can restore every engine it wrapped (K3.2 P2-5). */
  const liveWraps = new Set()
  /**
   * Per-instance wrap bookkeeping (one engine instance per preset realm in
   * DSH web-app, plus an optional host-plane one): unwrapped instance → live
   * record, and the set of wrapped instances. `liveWraps` mirrors the records.
   */
  const wrapped = new WeakMap()
  const liveInstances = new Set()
  /** The wrapped host-plane instance, if this composition exposes `compaction` on the host plane. */
  let hostTarget = null
  /** The most recently armed record, for `compactionWrap.methods`. */
  let lastLiveRecord = null
  /** True while the guard has NO wrapped instance after a loss (`liveInstances.size === 0` in `markLost`); consumed by the next successful fresh wrap. */
  let lossOpen = false
  /**
   * Short-lived cache of `resolveModelInfo` per `provider/model` (K3-flash
   * R2 P2-6): the guard asks for the same route on every matched step (the
   * threshold verdict and the budget), while DSH itself asks once per step;
   * a 60 s answer keeps the extra calls off the adapter. Failures are not
   * cached; the map is bounded by the distinct routes seen.
   */
  const modelInfoCache = new Map()
  const MODEL_INFO_TTL_MS = 60_000
  async function resolveModelInfoCached(provider, model) {
    const key = `${provider}/${model}`
    const hit = modelInfoCache.get(key)
    if (hit !== undefined && now() - hit.at < MODEL_INFO_TTL_MS) return hit.info
    const info = await ctx.llm.resolveModelInfo(provider, model)
    modelInfoCache.set(key, { at: now(), info })
    if (modelInfoCache.size > 64) modelInfoCache.delete(modelInfoCache.keys().next().value)
    return info
  }

  /**
   * The matched-workspace block a compaction request is held to, or null
   * when the guard does not apply: the plugin is off, the block is off, the
   * session is an excluded subagent, or its cwd matches no rule.
   */
  function compactionGuardOf(agent) {
    if (disposed) return null
    const cfg = get()
    if (!cfg.enabled || cfg.compaction?.block !== true) return null
    const session = agent?.session
    if (cfg.excludeSubagents && isSubagentHeader(session?.header)) return null
    const cwd = session?.header?.cwd
    const workspace = matcher.match(cwd)
    if (!workspace.matched) return null
    const sessionId = session?.id
    if (typeof sessionId !== 'string' || sessionId === '') return null
    return { workspace, cwd, sessionId }
  }

  /**
   * The compaction-basic policy the backend would apply to `header`'s exact
   * provider/model: its resolved `config` (public on `BasicCompactionEngine`)
   * merged with the matching `modelPolicies` override, falling back to the
   * package defaults when the engine exposes none.
   */
  function backendPolicyOf(engine, header) {
    const config = engine?.config
    const provider = header?.config?.provider
    const model = header?.config?.model
    const override = Array.isArray(config?.modelPolicies)
      ? config.modelPolicies.find(policy => policy?.provider === provider && policy?.model === model)
      : undefined
    const pick = (key, fallback) => {
      const value = override?.[key] ?? config?.[key]
      return typeof value === 'number' && Number.isFinite(value) ? value : fallback
    }
    return {
      thresholdRatio: pick('thresholdRatio', BASIC_DEFAULT_THRESHOLD_RATIO),
      headroomTokens: pick('headroomTokens', BASIC_DEFAULT_HEADROOM_TOKENS),
    }
  }

  /**
   * Whether compaction-basic, asked to compact `agent` under `header` for
   * step pressure, would actually do it — the same two ingredients as its
   * `compactPressure` (K3-flash R2 P1-1: the *same* measurement, not a
   * proxy). The threshold: `floor(min(contextWindow × thresholdRatio,
   * contextWindow − reservedOutput − headroomTokens))`, the reserved output
   * being the header's own `maxTokens`, else the adapter's
   * `defaultMaxTokens`, else nothing (the backend's `reservedCompletionTokens`).
   * The measurement: `ctx.tokenMeter.measure(session, header).totalTokens`,
   * exactly what the backend compares — the last successful request's usage
   * plus the surface delta since, not the last prompt alone. Returns
   * `{ compact, threshold, measured }`; `threshold` is `null` and the verdict
   * "compact" when capacity cannot be read (fail closed), and `unverified`
   * is set when the verdict rests on no measurement.
   */
  async function wouldBackendCompact(engine, agent, header) {
    const target = header?.config
    const unknown = { compact: true, threshold: null, measured: null, unverified: true }
    if (target === undefined || typeof target.provider !== 'string' || typeof target.model !== 'string') return { compact: false, threshold: null, measured: null, unverified: false }
    const policy = backendPolicyOf(engine, header)
    let contextWindow
    let defaultMaxTokens
    try {
      const info = await resolveModelInfoCached(target.provider, target.model)
      contextWindow = info?.context?.contextWindow
      defaultMaxTokens = info?.defaultMaxTokens
    } catch {
      return unknown
    }
    if (!Number.isInteger(contextWindow) || contextWindow <= 0) return unknown
    const reserved = Number.isInteger(header.config.maxTokens) && header.config.maxTokens >= 0
      ? header.config.maxTokens
      : (Number.isInteger(defaultMaxTokens) && defaultMaxTokens >= 0 ? defaultMaxTokens : 0)
    const messageBudget = contextWindow - reserved
    const pressureBudget = messageBudget - policy.headroomTokens
    if (pressureBudget <= 0) return unknown
    const thresholdTokens = Math.floor(Math.min(contextWindow * policy.thresholdRatio, pressureBudget))
    const measured = backendMeasureOf(agent, header)
    if (measured === null) return { ...unknown, threshold: thresholdTokens }
    return { compact: measured >= thresholdTokens, threshold: thresholdTokens, measured, unverified: false }
  }

  /**
   * The measurement the backend's `compactPressure` compares:
   * `ctx.tokenMeter.measure(session, header).totalTokens` — the anchored
   * usage of the last request on this route plus the priced surface delta,
   * or the full heuristic when the header changed (a model switch). `null`
   * when the meter cannot measure (no meter, a throw); callers then fail
   * closed and say so.
   */
  function backendMeasureOf(agent, header) {
    try {
      const meter = ctx?.tokenMeter
      if (typeof meter?.measure !== 'function') return null
      const measurement = meter.measure(agent?.session, header)
      const total = measurement?.totalTokens
      return typeof total === 'number' && Number.isFinite(total) ? total : null
    } catch {
      return null
    }
  }

  /**
   * The header of the request this step is about to make — the one the
   * backend would measure and compact under. It is the session's durable
   * request header, unless this step selects another route (a lead switch,
   * a failover): then the previous header re-pointed at the selection the
   * way the backend's `switchedHeader` does it (K3.2 P1-2: the budget of
   * the *target* model governs the target's first request, not the model
   * the session is leaving). `undefined` when there is nothing to go on.
   */
  function targetHeaderOf(agent, modelSelection) {
    const previous = agent?.session?.requestHeader?.()
    if (previous === undefined || previous === null || typeof previous !== 'object') return undefined
    const selection = modelSelection && typeof modelSelection === 'object' && typeof modelSelection.provider === 'string' && typeof modelSelection.model === 'string'
      ? modelSelection
      : null
    if (selection === null || (selection.provider === previous.config?.provider && selection.model === previous.config?.model)) return previous
    const config = { ...previous.config, ...selection }
    if (selection.reasoningEffort === undefined) delete config.reasoningEffort
    if (previous.adapterDefaults?.maxTokens === true) delete config.maxTokens
    const header = { ...previous, config }
    delete header.adapterDefaults
    return header
  }

  /**
   * The message budget of the target model — the adapter's context window
   * minus the output the request reserves (the header's own `maxTokens`,
   * else the adapter's `defaultMaxTokens`, else nothing), the same
   * subtraction compaction-basic bases its threshold on — together with the
   * projected size of the *next* request (`measure(session, header)`). A
   * relay line at the budget cannot be acted on: a provider that charges the
   * reserved output to the window refuses the request first, and with the
   * no-compaction guard on there is no overflow recovery behind it. `null`
   * when the model's capacity cannot be read (the configured lines then
   * stand as they are).
   */
  async function messageBudgetOf(agent, header = undefined) {
    const targetHeader = header === undefined ? targetHeaderOf(agent) : header
    const target = targetHeader?.config
    if (target === undefined || typeof target.provider !== 'string' || typeof target.model !== 'string') return null
    let info
    try {
      info = await resolveModelInfoCached(target.provider, target.model)
    } catch {
      return null
    }
    const contextWindow = info?.context?.contextWindow
    if (!Number.isInteger(contextWindow) || contextWindow <= 0) return null
    const reserved = Number.isInteger(targetHeader.config.maxTokens) && targetHeader.config.maxTokens >= 0
      ? targetHeader.config.maxTokens
      : (Number.isInteger(info?.defaultMaxTokens) && info.defaultMaxTokens >= 0 ? info.defaultMaxTokens : 0)
    const budget = contextWindow - reserved
    if (budget <= 0) return null
    return { budget, measured: backendMeasureOf(agent, targetHeader) }
  }

  /**
   * The relay line in effect for a step: the configured hard line, capped by
   * the model's message budget less a reserve, when a budget is known.
   *
   * The reserve (K3.2 P1-1) is what the cap exists for: `measure` prices
   * the surface as it stood at the end of the last step — it does not
   * contain this step's input, nor the `relay_due` notice itself, which the
   * loop appends after the pre-step decided. A line at the bare budget
   * would send the handoff request over the window before the model ever
   * read the notice, and with overflow recovery blocked there is nothing
   * behind it. The reserve is the headroom the backend keeps outside its
   * own threshold (`headroomTokens`, 65,536 by default) — well above the
   * notice (~1–2k tokens) and a typical step's input. It does not cover a
   * single step that adds more than ~65k tokens (a huge paste, many large
   * images): that step can still overflow first, and the docs say so. A
   * configured line equal to the capped line is the configured line.
   */
  function relayLineOf(cfg, budget, reserve = BUDGET_RESERVE_TOKENS) {
    if (budget === null || budget === undefined) return cfg.thresholdTokens
    const capped = budget - reserve
    return capped > 0 && capped < cfg.thresholdTokens ? capped : cfg.thresholdTokens
  }

  /**
   * The budget finding for the GUI and the tools: `null` when the configured
   * lines sit at or below the capped line, else the budget, the reserve, the
   * capped line and the lines that exceed it. Shares `relayLineOf` so the
   * finding and the cap can never disagree.
   */
  function budgetFindingOf(cfg, budget, reserve = BUDGET_RESERVE_TOKENS) {
    if (budget === null || budget === undefined) return null
    const line = relayLineOf(cfg, budget, reserve)
    // The budget-capped ceiling, independent of the configured hard line: the
    // highest line a request could honour and still fit the window. A finding
    // exists only for configured lines above that ceiling; below it the lines
    // run as designed (a 4M-window route at 480k has nothing to report).
    const ceiling = budget - reserve
    if (ceiling <= 0) return null
    const lines = [['hard', cfg.thresholdTokens], ['emergency', cfg.emergencyThresholdTokens]].filter(([, value]) => value > ceiling)
    return lines.length === 0 ? null : { budget, reserve, line, over: Object.fromEntries(lines) }
  }

  /**
   * One ledger row per session and trigger: `append` drops a key it has seen,
   * so a session held above its pressure line for a hundred steps writes one
   * row, not a hundred — carrying the pressure of the first block, and the
   * backend's threshold the block was measured against. Ledger trouble never
   * reaches the caller: a read error must not turn the model-switch path's
   * `null` into `MODEL_SWITCH_COMPACTION_FAILED` (K3-flash R1 P1-2), so a
   * failure warns once and the block stands.
   */
  function recordCompactionBlocked({ agent, guard, trigger, threshold, measured, unverified, method = 'compactRegion' }) {
    const key = `compaction_blocked#${guard.sessionId}#${trigger}`
    try {
      if (stats.has(key)) return
      stats.append({
        kind: 'compaction_blocked',
        key,
        origin: 'live',
        sessionId: guard.sessionId,
        cwd: guard.cwd,
        workspaceId: guard.workspace.workspaceId,
        pressureTokens: pressureOf(ctx, agent) ?? undefined,
        ...modelOf(agent),
        meta: {
          trigger,
          method,
          ...(threshold === null || threshold === undefined ? {} : { threshold }),
          ...(measured === null || measured === undefined ? {} : { measured }),
          ...(unverified === true ? { unverified: true } : {}),
        },
      })
    } catch (error) {
      if (compactionLedgerWarned) return
      compactionLedgerWarned = true
      safeWarn(ctx, 'session-relay: compaction_blocked ledger write failed', error)
    }
  }

  /**
   * Wrap the engine so a matched session is never compacted automatically.
   * The entry wrappers decide with the backend's own threshold *and* its own
   * measurement (so a verdict of "not yet" is trustworthy), answer `null` in
   * its place when it would compact, and record the row there. The
   * `compactRegion` sink stays as the net under a path the entry wrappers do
   * not own; with a faithful reproduction it is not reached on the three
   * known paths (K3-flash R2 P1-1: it must never be what catches the
   * threshold-crossing step, or the backend's retry loop would throw).
   */
  function wrapCompaction(engine) {
    compactionWrap.detail.failed = []
    compactionWrap.detail.attempts += 1
    compactionWrap.detail.lastAt = now()
    if (engine === null || typeof engine !== 'object') return null
    // Cordis hands out a traceable proxy; the wrap must land on the instance
    // itself, where the backend's `this.<method>` lookups resolve.
    const target = unwrapTraceable(engine)
    const previous = target[COMPACTION_WRAP]
    if (previous !== undefined && typeof previous.restore === 'function') {
      previous.restore()
      liveWraps.delete(previous)
    }
    const record = { target, methods: [], restore: null }
    const restores = []
    const replace = (name, makeWrapper) => {
      const original = target[name]
      if (typeof original !== 'function') {
        compactionWrap.detail.failed.push({ name, message: 'not-a-function' })
        return false
      }
      const own = Object.prototype.hasOwnProperty.call(target, name)
      const descriptor = own ? Object.getOwnPropertyDescriptor(target, name) : null
      try {
        Object.defineProperty(target, name, {
          value: makeWrapper(original),
          writable: true,
          enumerable: descriptor?.enumerable ?? true,
          configurable: true,
        })
      } catch (error) {
        compactionWrap.detail.failed.push({ name, message: String(error?.message ?? error) })
        // A frozen engine keeps its methods: say so once instead of claiming a wrap.
        if (!compactionWrapWarned) {
          compactionWrapWarned = true
          safeWarn(ctx, `session-relay: compaction engine refused the wrap of ${name}`, error)
        }
        return false
      }
      record.methods.push(name)
      restores.push(() => {
        try {
          if (descriptor) Object.defineProperty(target, name, descriptor)
          else delete target[name]
        } catch { /* an engine that froze itself meanwhile keeps the wrapper */ }
      })
      return true
    }
    for (const name of COMPACTION_GUARDS) {
      replace(name, original => async function (...args) {
        // Decide first, run second (K3.2 round-2 P2-1): the guard's own
        // try/catch wraps the verdict only, so the original is applied
        // exactly once, outside it — a backend that throws is not re-run,
        // and its error reaches DSH as it always did. The guard itself must
        // never throw into DSH: on the model-switch path any throw becomes
        // MODEL_SWITCH_COMPACTION_FAILED.
        let block = null
        let guard = null
        let agent
        let header
        let asked
        try {
          agent = args[0]
          guard = compactionGuardOf(agent)
          if (guard !== null) {
            // The backend's `compactIfNeeded('pressure')` calls
            // `this.compactPressure` itself (K3.2 P2-3): that inner call is
            // the same decision already made here, so the inner wrapper
            // passes straight through — one measurement, and never a
            // `model-switch` row for a step-pressure block.
            header = name === 'compactIfNeeded' ? agent?.session?.requestHeader?.() : args[1]
            asked = name === 'compactIfNeeded' ? String(args[1] ?? 'pressure') : 'model-switch'
            if (asked === 'context-overflow') {
              // The provider has just refused the request for size: the one
              // trigger that is a compaction by proof, whatever the pressure says.
              block = {}
            } else if (!(name === 'compactPressure' && reentrant.has(agent))) {
              // Step pressure and model-switch pressure: block only what DSH
              // was about to do. Unknown capacity or an unmeasurable session
              // blocks too (fail closed: the user's rule is "never compact");
              // the row says so (`unverified`, no `threshold`/`measured`).
              const decision = await wouldBackendCompact(target, agent, header)
              if (decision.compact !== false) block = decision
            }
          }
        } catch (error) {
          if (!compactionWrapWarned) {
            compactionWrapWarned = true
            safeWarn(ctx, `session-relay: compaction guard failed on ${name}; the step is not disturbed`, error)
          }
          // A matched session fails closed (its rule is "never compact"), and
          // the model-switch path must never see the throw; a session the
          // guard does not own reaches its original as if nothing happened.
          block = guard !== null ? {} : null
        }
        if (block !== null) {
          try {
            recordCompactionBlocked({ agent, guard, trigger: asked, method: name, ...block })
          } catch { /* the ledger never reaches the caller */ }
          return null
        }
        if (name === 'compactIfNeeded' && typeof agent === 'object' && agent !== null) {
          reentrant.add(agent)
          try {
            return await original.apply(this, args)
          } finally {
            reentrant.delete(agent)
          }
        }
        return await original.apply(this, args)
      })
    }
    // The sink: a path our entry wrappers do not own. Block and record it as
    // `region`. Async, like the seam it wraps (K3.2 P2-4: a caller that
    // chains `.then()` on it must get a promise). The guard read is on its
    // own here too: an unowned session reaches its original whatever the
    // guard did.
    replace(COMPACTION_SINK, original => async function (...args) {
      const agent = args[2]
      let guard = null
      try {
        guard = compactionGuardOf(agent)
      } catch (error) {
        safeWarn(ctx, `session-relay: compaction guard failed on ${COMPACTION_SINK}; the call is not disturbed`, error)
      }
      if (guard === null) return original.apply(this, args)
      try {
        recordCompactionBlocked({ agent, guard, trigger: 'region', method: COMPACTION_SINK, unverified: true })
      } catch { /* the ledger never reaches the caller */ }
      return null
    })
    if (record.methods.length === 0) return null
    record.restore = () => {
      for (const undo of restores.splice(0).reverse()) {
        try {
          undo()
        } catch { /* an engine that froze itself keeps the wrapper */ }
      }
      try {
        if (target[COMPACTION_WRAP] === record) delete target[COMPACTION_WRAP]
      } catch { /* an engine that froze itself meanwhile keeps the symbol record */ }
    }
    target[COMPACTION_WRAP] = record
    if (!compactionBackendWarned && !record.methods.includes('compactPressure')) {
      compactionBackendWarned = true
      safeWarn(ctx, 'session-relay: compaction backend exposes no compactPressure; the model-switch path is covered through the public seam only')
    }
    return record
  }

  /**
   * Write one lifecycle row of the guard itself: `armed` when a wrap is put
   * in place after a loss or by a self-heal hook, `lost` when an armed wrap
   * goes away, `failed` when a self-heal could not arm for a matched session.
   * Only `failed` rows carry `meta.error`. Never throws into a host hook.
   */
  function recordCompactionGuard({ state, reason, trigger, agent, realm } = {}) {
    try {
      const detail = compactionWrap.detail
      const guard = agent ? compactionGuardOf(agent) : null
      const at = now()
      compactionGuardSeq += 1
      const key = state === 'failed'
        ? `compaction_guard#failed#${guard?.sessionId ?? 'global'}#${reason ?? ''}`
        : `compaction_guard#${guard?.sessionId ?? 'global'}#${state}#${trigger ?? reason ?? 'ok'}#${at}#${compactionGuardSeq}`
      if (stats.has(key)) return
      stats.append({
        kind: 'compaction_guard',
        key,
        origin: 'live',
        ...(guard !== null
          ? { sessionId: guard.sessionId, cwd: guard.cwd, workspaceId: guard.workspace?.workspaceId, ...modelOf(agent) }
          : {}),
        meta: {
          state,
          ...(reason !== undefined && reason !== null ? { reason } : {}),
          ...(trigger !== undefined && trigger !== null ? { trigger } : {}),
          ...(realm !== undefined && realm !== null ? { realm } : {}),
          inject: detail.inject,
          attempts: detail.attempts,
          ...(detail.level !== null ? { level: detail.level } : {}),
          ...(state === 'failed' && detail.lastError !== null ? { error: detail.lastError } : {}),
        },
      })
    } catch (error) {
      if (!compactionGuardLedgerWarned) {
        compactionGuardLedgerWarned = true
        safeWarn(ctx, 'session-relay: compaction_guard ledger write failed', error)
      }
    }
  }

  /** True when `inst` (an unwrapped instance) currently carries our live wrapper record. */
  function isInstanceWrapped(inst) {
    try {
      if (inst === null || typeof inst !== 'object') return false
      const record = wrapped.get(inst)
      return record !== undefined && liveWraps.has(record) && liveInstances.has(inst) && inst[COMPACTION_WRAP] === record
    } catch {
      return false
    }
  }

  /** Recompute `engine` / `engines` / `methods` from the set of still-wrapped instances. */
  function syncWrapState(preferred = lastLiveRecord) {
    if (preferred !== null && liveWraps.has(preferred) && liveInstances.has(preferred.target)) {
      lastLiveRecord = preferred
    } else {
      let last = null
      for (const record of liveWraps) if (liveInstances.has(record.target)) last = record
      lastLiveRecord = last
    }
    compactionWrap.engine = liveInstances.size > 0
    compactionWrap.engines = liveInstances.size
    compactionWrap.methods = lastLiveRecord ? lastLiveRecord.methods : []
  }

  /** Drop bookkeeping for an unwrapped/lost instance (clearing `hostTarget` if it points at it) without touching other wrapped instances. */
  function forgetInstance(inst, expectedRecord = undefined) {
    const record = wrapped.get(inst)
    if (expectedRecord !== undefined && record !== expectedRecord) return
    wrapped.delete(inst)
    liveInstances.delete(inst)
    if (record !== undefined) liveWraps.delete(record)
    if (expectedRecord !== undefined) liveWraps.delete(expectedRecord)
    if (hostTarget === inst) hostTarget = null
    syncWrapState()
  }

  /**
   * Remove a live instance from the per-instance tables and record an
   * engine-level `lost` row (`meta.realm` = `realm`, no session ownership).
   */
  function markLost(reason, inst = hostTarget, realm = 'host') {
    if (inst === null || inst === undefined || !liveInstances.has(inst)) {
      syncWrapState()
      compactionWrap.detail.host = isHostWrapped() ? 'armed' : 'engine-unavailable'
      return
    }
    const record = wrapped.get(inst)
    forgetInstance(inst, record)
    if (record && typeof record.restore === 'function') {
      try { record.restore() } catch { /* best effort */ }
    }
    compactionWrap.detail.lostAt = now()
    compactionWrap.detail.lostReason = reason
    compactionWrap.detail.level = liveInstances.size > 0 ? 'instance' : null
    compactionWrap.detail.host = isHostWrapped() ? 'armed' : 'engine-unavailable'
    if (liveInstances.size === 0) {
      // Only an engine-level outage (no wrapped instance left) is an open loss;
      // partial replacement / sweep while other realms stay armed is not.
      lossOpen = true
      compactionWrap.detail.realm = null
    }
    recordCompactionGuard({ state: 'lost', reason, realm })
  }

  /** Keep a failure reason inside the ledger's 200-char meta scalar limit so `meta.reason` and `detail.lastError` stay identical. */
  const capWrapReason = reason => String(reason ?? 'engine-unavailable').slice(0, 200)

  /**
   * Ensure ONE engine instance (passed in, or the host-plane `compaction`) is
   * wrapped. Per-instance: an already-wrapped live instance is a no-op success,
   * other already-wrapped instances are never disturbed. Never throws, never
   * writes `detail.lastError`, returns `{ ok, reason }` with THIS attempt's own
   * failure reason on failure (`null` on success), and adds no cordis effect
   * (`dispose()` restores all of `liveWraps`).
   */
  function ensureCompactionWrap(engine, realm = 'host') {
    if (disposed) return { ok: false, reason: 'engine-unavailable' }
    const detail = compactionWrap.detail
    try {
      let source = engine
      if (source === undefined) {
        try {
          source = typeof ctx.get === 'function' ? ctx.get('compaction', false) : undefined
        } catch {
          source = undefined
        }
      }
      if (source === null || typeof source !== 'object') {
        detail.level = liveInstances.size > 0 ? detail.level : null
        syncWrapState()
        return { ok: false, reason: 'engine-unavailable' }
      }
      const inst = unwrapTraceable(source)
      if (isInstanceWrapped(inst)) {
        const existing = wrapped.get(inst)
        if (existing) existing.realm = realm
        syncWrapState(existing)
        detail.level = 'instance'
        return { ok: true, reason: null }
      }
      let record
      try {
        record = wrapCompaction(source)
      } catch (error) {
        const reason = capWrapReason(error?.message ?? error)
        safeWarn(ctx, 'session-relay: compaction wrap failed', error)
        forgetInstance(inst)
        detail.level = liveInstances.size > 0 ? 'instance' : null
        return { ok: false, reason }
      }
      if (record === null) {
        forgetInstance(inst)
        const reason = capWrapReason(detail.failed.length ? detail.failed.map(f => `${f.name}: ${f.message}`).join('; ') : 'no-method-replaced')
        detail.level = liveInstances.size > 0 ? 'instance' : null
        return { ok: false, reason }
      }
      record.realm = realm
      wrapped.set(record.target, record)
      liveInstances.add(record.target)
      liveWraps.add(record)
      syncWrapState(record)
      detail.level = 'instance'
      // Back from a loss: count a recovery once and close the loss. A first
      // attach (`lossOpen` still false) is not a recovery.
      if (lossOpen) {
        detail.healed += 1
        lossOpen = false
      }
      return { ok: true, reason: null }
    } catch (error) {
      syncWrapState()
      return { ok: false, reason: capWrapReason(error?.message ?? error) }
    }
  }

  /** Host-plane `compaction` wrapped right now (`hostTarget`). */
  function isHostWrapped() {
    return hostTarget !== null && isInstanceWrapped(hostTarget)
  }

  /**
   * Host-plane path (b): wrap `ctx.get('compaction', false)` when this composition
   * provides it (and it differs from the agent's realm instance). Updates
   * `detail.host` (`armed` / `engine-unavailable`) without touching `lastError`,
   * which belongs solely to whether the protected agent itself is guarded.
   */
  function healHostCompaction(trigger, agent, excludeInst) {
    let hostSource
    try {
      hostSource = typeof ctx.get === 'function' ? ctx.get('compaction', false) : undefined
    } catch {
      hostSource = undefined
    }
    if (hostSource === null || typeof hostSource !== 'object') {
      compactionWrap.detail.host = isHostWrapped() ? 'armed' : 'engine-unavailable'
      return isHostWrapped()
    }
    const hostInst = unwrapTraceable(hostSource)
    if (excludeInst !== undefined && hostInst === excludeInst) {
      if (isInstanceWrapped(hostInst)) {
        hostTarget = hostInst
        compactionWrap.detail.host = 'armed'
        return true
      }
      return false
    }
    if (hostTarget !== null && hostTarget !== hostInst && liveInstances.has(hostTarget)) {
      markLost('service-replaced', hostTarget, 'host')
    }
    const wasWrapped = isInstanceWrapped(hostInst)
    const hostWrap = ensureCompactionWrap(hostSource) // host-plane outcome only; never overwrites a realm attempt's reason
    if (hostWrap.ok) {
      hostTarget = hostInst
      compactionWrap.detail.host = 'armed'
      if (!wasWrapped) {
        compactionWrap.detail.lastError = null
        recordCompactionGuard({ state: 'armed', trigger, agent, realm: 'host' })
      }
      return true
    }
    compactionWrap.detail.host = isHostWrapped() ? 'armed' : 'engine-unavailable'
    return false
  }

  /** The ONLY place `detail.lastError` is given a non-null value: this agent is NOT protected and why. */
  function reportHealFailed(agent, realm, reason) {
    if (compactionGuardOf(agent) === null) return
    const cause = capWrapReason(reason)
    compactionWrap.detail.lastError = cause
    recordCompactionGuard({ state: 'failed', reason: cause, agent, realm })
    if (!compactionGuardWarnedReasons.has(cause)) {
      compactionGuardWarnedReasons.add(cause)
      safeWarn(ctx, `session-relay: compaction guard could not arm (${cause}); retrying on next step`)
    }
  }

  /**
   * Resolve the compaction engine instance for ONE agent, in order (each in try/catch):
   *  (a) `agentPresets.serviceFor(agent, 'compaction')` — DSH web-app mounts compaction inside
   *      the agent's preset (`isolate: { compaction: true }`) and links `agent.ctx` to its preset
   *      generation through dsh-scope parent keys, NOT cordis isolate inheritance. Accept a
   *      service only when its provider fiber is ACTIVE (`state === 2`), LOADING (`state === 1`)
   *      or state is not a number, and it has at least one compaction method. A LOADING provider
   *      always proceeds to ACTIVE and its constructor has already registered engine hooks, so
   *      wrapping it early is safe and is the only way to cover that pre-ACTIVE window; states
   *      `0` / `3` / `4` / `5` are still rejected. (`realm: 'preset'`.)
   *  (b) `agent.ctx.get('compaction', false)` — for hosts whose agent context inherits the realm. (`realm: 'agent'`)
   *  (c) host `ctx.get('compaction', false)` — for compositions exposing compaction on the host. (`realm: 'host'`)
   * Returns `{ source, instance, realm }` (or `{ source: undefined, instance: undefined, failedRealm }` when none resolves).
   */
  function resolveAgentEngine(agent) {
    const methods = ['compactIfNeeded', 'compactPressure', 'compactRegion']
    let sawPresetCandidate = false
    try {
      const presets = typeof ctx.get === 'function' ? ctx.get('agentPresets', false) : undefined
      if (presets && typeof presets.serviceFor === 'function' && agent !== null && typeof agent === 'object') {
        const svc = presets.serviceFor(agent, 'compaction')
        if (svc !== null && typeof svc === 'object') {
          sawPresetCandidate = true
          const inst = unwrapTraceable(svc)
          if (inst !== null && typeof inst === 'object') {
            const fiberState = inst.ctx?.fiber?.state
            const fiberActive = typeof fiberState !== 'number' || fiberState === 2 || fiberState === 1
            if (fiberActive && methods.some(name => typeof inst[name] === 'function')) {
              return { source: svc, instance: inst, realm: 'preset' }
            }
          }
        }
      }
    } catch { /* fall through to (b) */ }

    const hasAgentCtxGet = agent !== null && typeof agent === 'object' && agent.ctx !== null && typeof agent.ctx === 'object' && typeof agent.ctx.get === 'function'
    const failedRealm = sawPresetCandidate ? 'preset' : (hasAgentCtxGet ? 'agent' : 'host')

    try {
      const agentSource = hasAgentCtxGet ? agent.ctx.get('compaction', false) : undefined
      if (agentSource !== null && typeof agentSource === 'object') {
        return { source: agentSource, instance: unwrapTraceable(agentSource), realm: 'agent' }
      }
    } catch { /* fall through to (c) */ }

    try {
      const hostSource = typeof ctx.get === 'function' ? ctx.get('compaction', false) : undefined
      if (hostSource !== null && typeof hostSource === 'object') {
        return { source: hostSource, instance: unwrapTraceable(hostSource), realm: 'host' }
      }
    } catch { /* nothing resolved */ }
    return { source: undefined, instance: undefined, realm: undefined, failedRealm }
  }

  /**
   * Self-heal on a model step or overflow recovery, before the host listener
   * reaches `next()`. Resolves the agent's engine via `resolveAgentEngine`
   * (`agentPresets.serviceFor` first, then `agent.ctx.get`, then host `ctx.get`)
   * and wraps per instance. One `armed` row per newly wrapped instance with
   * `meta.realm` (`preset` / `agent` / `host`) and `detail.realm` set to that
   * realm; a matched session gets one `failed` row per reason while unarmed.
   * Before resolving, sweeps wrapped instances whose provider fiber reached an
   * inactive/terminal state (`state` in {0, 3, 4}: PENDING after completed unload,
   * FAILED, DISPOSED — disposers have run) as `service-disposed`. LOADING (`1`),
   * ACTIVE (`2`) and UNLOADING (`5`) are skipped: during UNLOADING old listeners
   * can still be in the event chain until disposers finish, so the old instance
   * must stay wrapped until unload completes (and then lands in 3 / 4 / 0 and is
   * swept). Next, an identity-free same-realm replacement probe retires wrapped
   * instances that are ACTIVE (`2` / non-numeric state) whose own realm's
   * `ctx.get('compaction', false)` now resolves to a DIFFERENT instance (in-place
   * fiber restart replaced the store slot) as `service-replaced`. Coexisting preset
   * generations in separate isolate realms each resolve to themselves and are
   * never retired by another generation's agent; the host `hostTarget` check also
   * remains (`markLost` is a no-op on already-forgotten instances).
   */
  function healCompactionGuard(agent, trigger = 'pre-step') {
    try {
      if (disposed || get().compaction?.block !== true) return
      for (const inst of [...liveInstances]) {
        const fiberState = inst?.ctx?.fiber?.state
        // Cordis Fiber states: 0 PENDING, 1 LOADING, 2 ACTIVE, 3 FAILED, 4 DISPOSED, 5 UNLOADING.
        // 3/4/0 are post-unload inactive/terminal states (listeners disposed); 5 UNLOADING
        // still has its old listeners in flight, so only sweep 0, 3 and 4 (never 5).
        if (fiberState === 0 || fiberState === 3 || fiberState === 4) {
          markLost('service-disposed', inst, wrapped.get(inst)?.realm ?? 'host')
        }
      }
      // Same-realm replacement (e.g. in-place `fiber.restart()` on one provider fiber): old O and
      // new N share `inst.ctx`, so once the fiber is ACTIVE again O.ctx.get resolves N (store slot
      // moved) and O is retired here instead of leaking forever. Coexisting generations live in
      // distinct isolate realms where `inst.ctx.get` returns each instance's own slot owner (`inst`).
      for (const inst of [...liveInstances]) {
        const fiberState = inst?.ctx?.fiber?.state
        // Only probe ACTIVE (2) / non-numeric states: never touch instances in LOADING (1) or UNLOADING (5).
        if (typeof fiberState === 'number' && fiberState !== 2) continue
        if (typeof inst?.ctx?.get !== 'function') continue
        let current
        try {
          current = unwrapTraceable(inst.ctx.get('compaction', false))
        } catch {
          continue // lookup failed — cannot tell whether replaced, leave the wrap untouched
        }
        if (current !== null && typeof current === 'object' && current !== inst) {
          markLost('service-replaced', inst, wrapped.get(inst)?.realm ?? 'host')
        }
      }
      const resolved = resolveAgentEngine(agent)
      if (resolved.source === undefined || resolved.instance === undefined) {
        // Keep `detail.host` current for the missing host plane.
        healHostCompaction(trigger, agent, undefined)
        if (!compactionWrap.engine) compactionWrap.detail.realm = null
        reportHealFailed(agent, resolved.failedRealm ?? 'host', 'engine-unavailable')
        return
      }
      const { source, instance, realm } = resolved
      if (realm === 'host' && hostTarget !== null && hostTarget !== instance && liveInstances.has(hostTarget)) {
        markLost('service-replaced', hostTarget, 'host')
      }
      if (isInstanceWrapped(instance)) {
        compactionWrap.detail.lastError = null // this agent IS protected
        compactionWrap.detail.realm = realm
        if (realm === 'host') {
          hostTarget = instance
          compactionWrap.detail.host = 'armed'
        } else {
          healHostCompaction(trigger, agent, instance) // keep a distinct host instance armed; never touches lastError
        }
        return
      }
      const attempt = ensureCompactionWrap(source, realm)
      if (attempt.ok) {
        compactionWrap.detail.realm = realm
        compactionWrap.detail.lastError = null
        if (realm === 'host') {
          hostTarget = instance
          compactionWrap.detail.host = 'armed'
        }
        recordCompactionGuard({ state: 'armed', trigger, agent, realm })
      }
      if (realm !== 'host') healHostCompaction(trigger, agent, instance)
      if (attempt.ok && isInstanceWrapped(instance)) return
      reportHealFailed(agent, realm, attempt.reason ?? 'engine-unavailable')
    } catch (error) {
      safeWarn(ctx, 'session-relay: compaction guard heal failed', error)
    }
  }

  /**
   * Whether THIS agent's compaction calls hit a wrapped engine: resolved by the
   * same order as `healCompactionGuard` (`resolveAgentEngine`), fallback host.
   */
  function compactionEnforcedFor(agent) {
    try {
      const resolved = resolveAgentEngine(agent)
      if (resolved.instance !== undefined && resolved.instance !== null) return isInstanceWrapped(resolved.instance)
    } catch { /* fall through to host */ }
    return isHostWrapped()
  }

  // The engine may load before or after this plugin: the callback runs once
  // it is there, and again (restored, then re-wrapped) when it is reloaded. The
  // callback never throws (a throw marks the cordis child fiber FAILED forever);
  // `internal/service` and `agent/pre-step` below self-heal if it ever fails.
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['compaction'], (cCtx) => {
        if (disposed) return
        compactionWrap.detail.inject = 'called'
        try {
          const inst = unwrapTraceable(cCtx.compaction)
          const wasWrapped = isInstanceWrapped(inst)
          if (!ensureCompactionWrap(cCtx.compaction).ok) {
            const wasLive = liveInstances.has(inst)
            if (wasLive || hostTarget === inst) markLost('inject-reload', inst)
            if (!wasWrapped && liveInstances.size === 0) compactionWrap.detail.level = null
            syncWrapState()
            compactionWrap.detail.host = isHostWrapped() ? 'armed' : 'engine-unavailable'
            return
          }
          hostTarget = inst
          compactionWrap.detail.host = 'armed'
          compactionWrap.detail.lastError = null
          const record = wrapped.get(inst)
          // Pair with `lost` rows only on a real unwrapped → wrapped transition.
          if (!wasWrapped) recordCompactionGuard({ state: 'armed', trigger: 'inject', realm: 'host' })
          if (!record) return
          cCtx.effect(() => () => {
            try {
              record.restore()
            } finally {
              liveWraps.delete(record)
              if (wrapped.get(inst) === record) markLost('inject-cleanup', inst)
              else forgetInstance(inst, record)
              compactionWrap.detail.host = isHostWrapped() ? 'armed' : 'engine-unavailable'
            }
          })
        } catch (error) {
          if (hostTarget !== null && liveInstances.has(hostTarget)) markLost('inject-reload', hostTarget)
          compactionWrap.detail.inject = 'threw'
          compactionWrap.detail.host = isHostWrapped() ? 'armed' : 'engine-unavailable'
          safeWarn(ctx, 'session-relay: compaction wrap failed', error)
        }
      })
      // Inject child fiber not called synchronously (e.g. service absent): host-plane inject still pending.
      if (compactionWrap.detail.inject === 'pending') compactionWrap.detail.host = isHostWrapped() ? 'armed' : 'inject-pending'
    } catch (error) {
      compactionWrap.detail.inject = 'threw'
      compactionWrap.detail.host = isHostWrapped() ? 'armed' : 'engine-unavailable'
      safeWarn(ctx, 'session-relay: compaction wrap failed', error)
    }
  }
  // Cordis ReflectService.notify emits (name, rawImplValue) when `compaction`
  // changes; `value` undefined means the service was unregistered.
  ctx.on('internal/service', (name, value) => {
    try {
      if (name !== 'compaction') return
      if (value === undefined) {
        markLost('service-unset', hostTarget)
      } else {
        const inst = unwrapTraceable(value)
        const wasWrapped = isInstanceWrapped(inst)
        if (ensureCompactionWrap(value).ok) {
          hostTarget = inst
          compactionWrap.detail.host = 'armed'
          compactionWrap.detail.lastError = null
          if (!wasWrapped) recordCompactionGuard({ state: 'armed', trigger: 'internal/service', realm: 'host' })
        } else {
          compactionWrap.detail.host = isHostWrapped() ? 'armed' : 'engine-unavailable'
        }
      }
    } catch (error) {
      safeWarn(ctx, 'session-relay: compaction guard service hook failed', error)
    }
  })

  // --- agent hooks ---------------------------------------------------------

  /**
   * Heal-only hooks PREPENDED ahead of every other listener: compaction-basic
   * loads before this plugin and registers its `agent/pre-step` and
   * `agent/request-error` (context-overflow recovery) listeners first, so a
   * plain listener would heal AFTER the host already ran `compactIfNeeded`.
   * Both are fully transparent: heal in a try/catch, then `next()` once.
   */
  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      healCompactionGuard(payload?.agent)
    } catch (error) {
      safeWarn(ctx, 'session-relay: pre-step compaction heal hook failed', error)
    }
    return next()
  }, true)

  /**
   * Apply the configured lead strategy once per matched session. `inherit`
   * never selects; subagents are always skipped because they may be the
   * worker and must keep the explicit provider/model the lead spawned them
   * with.
   *
   * The attempt is recorded before the first `await`: a session whose chain
   * has no catalog-visible candidate, whose host has no `model.select` or
   * whose selection is refused must not re-probe and re-warn on every later
   * step (and must not advance the round-robin cursor per step).
   *
   * A session past its first step is *running*: it keeps the route it is on
   * — the one the first step chose, a failover moved it to, or the user
   * picked by hand — unless that route is no longer in the chain (removed or
   * disabled) or is known closed in this mount. Only then is it moved, by
   * strategy. The marks are forgotten on a config reload, so this is what a
   * remount does to a running session: nothing, as a rule (0.7.5 online: a
   * remount re-selected session c1ed473b from the user's B back to A at
   * 11:49:46, and A answered 429 seventeen seconds later). `lock` follows
   * the same rule — a session a failover moved to B stays on B after a
   * remount — while it still pins the first step and `relay_route` still
   * admits the first candidate only. An effort that differs from the
   * configuration is no reason to move a running session: it is in the chain
   * by provider/model, and `relay_status.currentRouteAllowed` reports the
   * effort as it is. Routes known closed are skipped on every path, the
   * first step included.
   *
   * A selection that moves the session to another route is written to the
   * ledger as `route_switch` (`meta.source: auto`): the switch a session
   * shows at its first step must be explainable there like any other
   * (0.7.5: a session whose route changed twice in two minutes — first the
   * strategy, then a `relay_route` call — looked like a "sudden jump" with
   * an empty ledger). `meta.trigger` says why: `first-step`, or for a
   * running session `route-off-chain` / `route-closed` / `route-unknown`;
   * `meta.skipped` lists the routes left out because they are known closed.
   */
  async function applyLeadStrategy(agent, cfg, sessionId, workspace, { turn, step } = {}) {
    const strategy = cfg.lead.strategy
    if (strategy === 'inherit' || leadAttempted.has(sessionId)) return
    if (isSubagentHeader(agent?.session?.header)) return
    leadAttempted.add(sessionId)
    const chain = leadChainOf(cfg)
    const current = currentRouteOf(agent)
    const running = !(turn === 1 && step === 1)
    // A running session is kept only when its route is readable, still in the
    // chain and open. "In the chain" is by provider/model over every matching
    // candidate, not the first one: the configuration forbids duplicate ids
    // but not duplicate provider/model pairs, and a disabled duplicate listed
    // first must not shadow an enabled one further down (K3 R1 P1-1). The
    // session is on the chain through its first enabled match and off it
    // (off-chain) when every match is disabled; only an enabled route can be
    // known closed.
    const matches = current === null ? [] : normalizeRoutes(cfg.lead).filter(route => routeMatches(route, current))
    const currentRoute = matches.find(route => route.enabled) ?? null
    const currentOffChain = current !== null && currentRoute === null
    const currentClosed = currentRoute !== null && exhaustionOf(currentRoute) !== null
    if (running && current !== null && !currentOffChain && !currentClosed) return
    // Only a real round-robin session consumes a cursor slot, exactly once.
    const rotation = strategy === 'round-robin' ? leadRotation++ : 0
    let result
    try {
      result = await routeDirectory.selectLead(cfg.lead, { rotation, skip: route => exhaustionOf(route) !== null })
    } catch (error) {
      safeWarn(ctx, 'session-relay: lead selection failed', error)
      return
    }
    if (!result.ok || result.candidate === null) {
      if (!leadSelectionWarned.has(sessionId)) {
        leadSelectionWarned.add(sessionId)
        safeWarn(ctx, `session-relay: lead strategy ${strategy} selected no route (${result.reason})`)
      }
      return
    }
    const target = result.candidate
    if (current !== null && routeMatches(target, current) && current.reasoningEffort === target.effort) return
    if (typeof agent?.model?.select !== 'function') {
      if (!leadSelectionWarned.has(sessionId)) {
        leadSelectionWarned.add(sessionId)
        safeWarn(ctx, 'session-relay: lead strategy cannot select a route (the host exposes no model.select)')
      }
      return
    }
    try {
      agent.model.select({ provider: target.provider, model: target.model, reasoningEffort: target.effort })
    } catch (error) {
      if (!leadSelectionWarned.has(sessionId)) {
        leadSelectionWarned.add(sessionId)
        safeWarn(ctx, 'session-relay: lead route selection was refused', error)
      }
      return
    }
    recordRouteSwitch({
      sessionId, cwd: agent?.session?.header?.cwd, workspace, source: 'auto', from: current, to: target, chain,
      reason: `${strategy}:${result.reason}`,
      trigger: running ? (current === null ? 'route-unknown' : currentClosed ? 'route-closed' : 'route-off-chain') : 'first-step',
      skipped: result.skipped,
    })
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    healCompactionGuard(payload?.agent)
    const decision = await next()
    try {
      const cfg = get()
      if (!cfg.enabled || decision?.kind !== 'enter') return decision
      const agent = payload?.agent
      const header = agent?.session?.header
      const cwd = header?.cwd
      if (cfg.excludeSubagents && isSubagentHeader(header)) return decision
      const workspace = matcher.match(cwd)
      if (!workspace.matched) return decision
      const sessionId = agent.session.id
      const pressure = pressureOf(ctx, agent)
      stats.noteActivity({
        sessionId,
        at: now(),
        cwd,
        workspaceId: workspace.workspaceId,
        label: workspace.label,
        root: workspace.root,
        pressure: pressure ?? undefined,
        firstSeen: createdAtOf(header),
      })

      // The lead strategy runs before the threshold notice so the reported
      // route and the next model step agree.
      await applyLeadStrategy(agent, cfg, sessionId, workspace, { turn: payload.turn, step: payload.step })

      /** Messages folded into this step after the entering batch. */
      const folded = []

      if (cfg.autoFullAccess && payload.turn === 1 && payload.step === 1) {
        const bootstrap = bootstrapMessageOf(decision.messages, cfg.policy.bootstrapMarker)
        if (bootstrap !== undefined) {
          const evaluation = evaluateBootstrap({
            root: workspace.root,
            cwd,
            prompt: bootstrap.prompt,
            approvalSuffix: cfg.policy.approvalSuffix,
            reviewers: cfg.reviewers,
          })
          // Only a verified scheduled bootstrap escalates; a pasted marker does not.
          if (evaluation.status === 'grant' && grantFullAccess(ctx, agent)) {
            verifiedBootstrapSessions.add(sessionId)
            stats.append({
              kind: 'bootstrap_grant',
              key: `bootstrap_grant#${sessionId}`,
              origin: 'live',
              sessionId,
              cwd,
              workspaceId: workspace.workspaceId,
              handoff: evaluation.proof.handoff,
              sha256: evaluation.proof.sha,
              reviewer: evaluation.proof.reviewer ?? undefined,
              verdict: evaluation.proof.verdict ?? undefined,
              relayId: evaluation.proof.relayId ?? undefined,
            })
          } else if (evaluation.status === 'deny') {
            // A denied auto-grant is not a denied execution: the session keeps
            // its default preset, the ledger records why, and the notice uses
            // its own source kind so it cannot suppress a later relay_due.
            const code = evaluation.reasons[0]?.code ?? 'denied'
            stats.append({
              kind: 'handoff_seen',
              key: `handoff_gate#${bootstrap.message?.id ?? sessionId}`,
              origin: 'live',
              sessionId,
              cwd,
              workspaceId: workspace.workspaceId,
              handoff: evaluation.handoff,
              sha256: evaluation.sha,
              meta: { gate: 'deny', code, reasons: evaluation.reasons.length },
            })
            folded.push(buildHandoffGateMessage({
              handoff: evaluation.handoff,
              sha: evaluation.sha,
              reasons: evaluation.reasons,
              reviewerEnforce: cfg.reviewers.enforce !== false,
            }))
          }
        }
      }

      // A path rule listed in the read-only host authorisation file is the
      // user's standing authorisation for that trusted directory: the session
      // is lifted before the step runs, on whatever turn or step. The HTTP
      // configuration cannot arm this (`fullAccess` is not a config field), a
      // project-id rule is never honoured (its manifest is writable from the
      // workspace), and a session whose own cwd contains the authorisation
      // file is skipped — it could have written the file itself. Subagents are
      // always excluded from this lift, whatever `excludeSubagents` says.
      // Like the bootstrap grant above, a lift is never rolled back: removing
      // the path only stops the lifts still to come.
      const fullAccess = loadFullAccess()
      const rule = cfg.workspaces.find(item => item.id === workspace.workspaceId)
      const authorised = fullAccess.status === 'ok'
        && rule?.match === 'path'
        && fullAccess.grants.has(resolve(rule.path))
        && !pathWithin(cwd, dataDir)
        && !isSubagentHeader(header)
      if (authorised && !grantedFullAccess.has(sessionId)) {
        if (currentPresetOf(ctx, agent.session) === 'danger-full-access') {
          // Already there — a verified bootstrap a moment ago, the grant of an
          // earlier mount, a manual choice. Dealt with, and no ledger row for
          // a lift this plugin did not perform.
          grantedFullAccess.add(sessionId)
        } else if (grantFullAccess(ctx, agent)) {
          grantedFullAccess.add(sessionId)
          stats.append({
            kind: 'workspace_grant',
            key: `workspace_grant#${sessionId}`,
            origin: 'live',
            sessionId,
            cwd,
            workspaceId: workspace.workspaceId,
            meta: { ruleId: rule.id },
          })
        }
        // A failed grant (no preset service, a refused switch) logs a warning
        // and leaves the session unmarked: nothing is recorded for a lift that
        // did not happen, and the next step tries again.
      }

      // With compaction blocked there is no overflow recovery behind the hard
      // line, so the line is capped by the model's message budget: a session
      // must be told to hand off before the provider refuses it for size
      // (K3-flash R1 P1-3). Below the budget the configured line stands.
      const budget = cfg.compaction.block === true ? await messageBudgetOf(agent, targetHeaderOf(agent, payload?.modelSelection)) : null
      const budgetTokens = budget?.budget ?? null
      const relayLine = relayLineOf(cfg, budgetTokens)
      const finding = budgetFindingOf(cfg, budgetTokens)
      if (finding !== null) budgetFinding = finding
      else if (cfg.compaction.block === true) budgetFinding = null
      // What the next request will carry: the backend's own projection for
      // this header (usage so far plus the priced surface), falling back to
      // the last prompt's pressure when the meter cannot measure. The
      // cap exists for the request itself, so it is judged on this, not on
      // the lagging prompt figure (K3-flash R2 P1-2).
      const projected = budget !== null && budget.measured !== null ? budget.measured : pressure
      if (cfg.injectOnThreshold && !alreadyInjected(agent) && projected !== null && projected >= relayLine) {
        let chain = []
        try {
          const pick = await reviewerDirectory.pick(cfg.reviewers)
          chain = reviewerDirectory.chainLines(cfg.reviewers, pick.candidates ?? reviewerDirectory.describe(cfg.reviewers, null))
        } catch (error) {
          safeWarn(ctx, 'session-relay: reviewer lookup failed', error)
          chain = reviewerDirectory.chainLines(cfg.reviewers, reviewerDirectory.describe(cfg.reviewers, null))
        }
        const workerConfig = workerOf(cfg)
        const workerLine = workerConfig.enabled ? (workerConfig.candidates[0] ?? null) : null
        const capped = finding !== null && relayLine < cfg.thresholdTokens
        const message = buildRelayDueMessage({
          pressure,
          thresholds: { soft: cfg.softThresholdTokens, hard: cfg.thresholdTokens, emergency: cfg.emergencyThresholdTokens },
          policyPath: cfg.policy.policyPath,
          reviewerLines: chain,
          worker: workerLine === null ? null : { ...workerLine, effort: workerConfig.effort },
          emergency: projected >= cfg.emergencyThresholdTokens,
          relayTool: existsSync(join(workspace.root, 'tools', 'session_relay.py')),
          budget: capped ? { budget: budgetTokens, reserve: BUDGET_RESERVE_TOKENS, line: relayLine } : null,
          reviewerEnforce: cfg.reviewers.enforce !== false,
        })
        stats.append({
          kind: 'relay_due',
          key: `relay_due#${message.id}`,
          origin: 'live',
          sessionId,
          cwd,
          workspaceId: workspace.workspaceId,
          pressureTokens: projected,
          thresholdTokens: cfg.thresholdTokens,
          ...(capped ? { budgetTokens: budgetTokens, relayLineTokens: relayLine } : {}),
          soft: cfg.softThresholdTokens,
          emergency: cfg.emergencyThresholdTokens,
          ...modelOf(agent),
          ...(capped ? { meta: { budgetCapped: true } } : {}),
        })
        folded.push(message)
      }

      if (cfg.decision.enabled) {
        const turn = typeof payload.turn === 'number' && Number.isFinite(payload.turn) ? payload.turn : 1
        if (decisionRuleTurns.get(sessionId) !== turn) {
          const existingRule = hasDecisionMessage(agent, 'decision_rule', turn)
          if (existingRule === null) {
            // A partial surface read is not evidence that the rule is absent:
            // warn, leave the Map unmarked, and let a later step retry.
            safeWarn(ctx, 'session-relay: decision surface unavailable; skip rule injection')
          } else {
            rememberTurn(decisionRuleTurns, sessionId, turn)
            if (!existingRule) folded.push(buildDecisionRuleMessage({ turn, compaction: cfg.compaction, compactionEnforced: compactionEnforcedFor(agent) }))
          }
        }
      }

      return folded.length === 0 ? decision : { ...decision, messages: [...decision.messages, ...folded] }
    } catch (error) {
      safeWarn(ctx, 'session-relay: pre-step guard failed', error)
      return decision
    }
  })

  ctx.on('agent/turn-stopping', async (payload) => {
    // The user stopped a turn of a session that is waiting for a quota
    // window: that wait ends here. Stopping is not "resume me in hours".
    if (payload?.signal?.aborted === true) cancelQuotaResume(payload?.agent, 'user-stop')
    try {
      const cfg = get()
      if (!cfg.enabled || !cfg.decision.enabled || !cfg.decision.enforce) return
      if (payload?.signal?.aborted) return
      const agent = payload?.agent
      const session = agent?.session
      const header = session?.header
      const sessionId = session?.id
      if (typeof sessionId !== 'string' || sessionId === '') return
      if (cfg.excludeSubagents && isSubagentHeader(header)) return
      const cwd = header?.cwd
      const workspace = matcher.match(cwd)
      if (!workspace.matched) return
      const turn = payload?.turn
      if (typeof turn !== 'number' || !Number.isFinite(turn)) return
      if (decisionNudgeTurns.get(sessionId) === turn) return
      const existingNudge = hasDecisionMessage(agent, 'decision_nudge', turn)
      if (existingNudge === null) {
        // Unknown is not "absent": skip this nudge rather than risk a duplicate.
        safeWarn(ctx, 'session-relay: decision surface unavailable; skip decision nudge')
        return
      }
      if (existingNudge) {
        rememberTurn(decisionNudgeTurns, sessionId, turn)
        return
      }
      const compliant = turnTerminalCompliant(session, turn)
      if (compliant === null) {
        safeWarn(ctx, 'session-relay: decision scan unavailable')
        return
      }
      if (compliant === true) return
      rememberTurn(decisionNudgeTurns, sessionId, turn)
      if (typeof agent.steer !== 'function') {
        safeWarn(ctx, 'session-relay: decision nudge skipped (agent.steer unavailable)')
        return
      }
      const message = buildDecisionNudgeMessage({ turn })
      try {
        agent.steer(message)
      } catch (error) {
        safeWarn(ctx, 'session-relay: decision nudge steer failed', error)
        return
      }
      stats.append({
        kind: 'decision_nudge',
        key: `decision_nudge#${sessionId}#${turn}`,
        origin: 'live',
        sessionId,
        cwd,
        workspaceId: workspace.workspaceId,
        meta: { turn },
      })
    } catch (error) {
      safeWarn(ctx, 'session-relay: turn-stopping guard failed', error)
    }
  })

  // Prepended for the same reason on overflow recovery: compaction-basic's
  // `agent/request-error` listener runs `compactIfNeeded('context-overflow')`.
  ctx.on('agent/request-error', async (payload, next) => {
    try {
      healCompactionGuard(payload?.agent, 'request-error')
    } catch (error) {
      safeWarn(ctx, 'session-relay: request-error compaction heal hook failed', error)
    }
    return next()
  }, true)

  ctx.on('agent/request-error', async (payload, next) => {
    try {
      const cfg = get()
      if (!cfg.enabled || !cfg.autoFailover) return next()
      const { agent, provider, failure } = payload
      const header = agent?.session?.header
      if (cfg.excludeSubagents && isSubagentHeader(header)) return next()
      const workspace = matcher.match(header?.cwd)
      if (!workspace.matched) return next()
      const sessionId = agent.session.id
      // The route failure is checked first: it is free, and a non-route
      // failure must not read the session log for a bootstrap delivery.
      if (!isRouteFailure(failure)) return next()
      const bootstrap = await isBootstrapSession({ ctx, agent, workspace, cfg })
      if (!bootstrap) return next()
      const chain = leadChainOf(cfg)
      // A provider may carry several models: locate the exact route that
      // failed instead of the first candidate of that provider. `current()`
      // answers the model when it still matches the failure's provider;
      // only when that is unknowable do we fall back to the first candidate
      // of the provider (recorded in the ledger meta).
      const current = currentRouteOf(agent)
      const failedModel = current !== null && current.provider === provider && typeof current.model === 'string' ? current.model : null
      let fromIndex = failedModel === null
        ? chain.findIndex(route => route.provider === provider)
        : chain.findIndex(route => route.provider === provider && route.model === failedModel)
      const exactRoute = failedModel !== null && fromIndex >= 0
      if (fromIndex < 0) fromIndex = chain.findIndex(route => route.provider === provider)
      const attempts = failoverCounts.get(sessionId) ?? 0
      if (fromIndex < 0) return next()
      let target = null
      let wrap = false
      const failedRoute = failedModel !== null ? { provider, model: failedModel } : chain[fromIndex]
      // A closed quota window is remembered for every session, before the cap:
      // the walk must not try the account again while it is closed, and a
      // stated reset is what a later scheduled resume waits for.
      if (isQuotaFailure(failure)) rememberExhausted(failedRoute, failure)
      if (attempts < cfg.maxFailovers) {
        // Walk forward from the failed route, then wrap to the front of the
        // chain: the last candidate must not be a dead end when an earlier
        // route has recovered (0.7.1 online: a session sat on a rate-limited B
        // while A was back). `maxFailovers` still bounds the total, so two
        // exhausted routes ping-pong at most until the cap — and a route whose
        // window is known to be closed is skipped altogether.
        const forward = chain.length - 1 - fromIndex
        const ordered = [...chain.slice(fromIndex + 1), ...chain.slice(0, fromIndex)]
        for (const [offset, route] of ordered.entries()) {
          // Never retry the route that just failed, even when the fallback had
          // to start from the provider's first candidate.
          if (failedModel !== null && route.provider === provider && route.model === failedModel) continue
          if (exhaustionOf(route) !== null) continue
          if (await routeAvailable(ctx, route)) {
            target = route
            wrap = offset >= forward
            break
          }
        }
      }
      if (target === null) {
        // Nothing to switch to right now (or the cap is reached): when every
        // closed window says when it reopens, wait for the earliest one
        // instead of leaving the session idle until the user returns. The
        // failed turn still closes as before — the wake is a later turn.
        scheduleQuotaResume({ chain, sessionId, header, workspace, from: failedRoute, code: failure?.code })
        return next()
      }
      const message = buildFailoverMessage({ from: provider, to: target, code: failure?.code })
      agent.model.select({ provider: target.provider, model: target.model, reasoningEffort: target.effort })
      // This listener answers no `{ kind: 'retry' }`: the loop closes the failed
      // step as terminal, and a retry would reuse the step's fixed selection
      // anyway (the route that just failed). The notice therefore must reach
      // the *next* turn — see `continueAfterFailover`.
      const resume = continueAfterFailover({ agent, message, signal: payload?.signal, sessionId, cwd: header?.cwd, workspaceId: workspace.workspaceId, target, code: failure?.code })
      failoverCounts.set(sessionId, attempts + 1)
      stats.append({
        kind: 'failover',
        key: `failover#${message.id}`,
        origin: 'live',
        sessionId,
        cwd: header?.cwd,
        workspaceId: workspace.workspaceId,
        from: provider,
        to: target,
        code: failure?.code,
        meta: { fromModel: failedModel ?? '', fromModelKnown: failedModel !== null, exactRoute, resume, wrap },
      })
      return undefined
    } catch (error) {
      safeWarn(ctx, 'session-relay: failover failed', error)
      return next()
    }
  })

  // A session resumed or reopened with a failover notice still in its inbox
  // was left idle by the 0.7.0 failover (queued from inside the failing turn,
  // which cannot wake the driver). Re-queueing the notice is the wake.
  ctx.on('agent/created', (payload) => {
    resumePendingFailover(payload?.agent, 'created')
  })

  ctx.on('loader/volatile-update', () => {
    try {
      resync('volatile-update')
    } catch (error) {
      safeWarn(ctx, 'session-relay: config resync failed', error)
    }
  })

  /**
   * Whether `agent` is a verified bootstrap session, for the failover and for
   * `relay_status.bootstrapSession`.
   *
   * Three places tell, fastest first: the mount's own live grant
   * (`verifiedBootstrapSessions`, the short-circuit), the scheduled delivery
   * on the model-visible surface, and — when the surface carries none — the
   * head of the session log. The delivery leaves the surface when DSH
   * compacts the session (the surface deliberately shadows the replaced
   * range; 0.7.5 online: session c1ed473b, `shadowedRange 12–868`), while it
   * stays in the append-only log; and after a remount or a restart the
   * in-mount memory of the grant is gone too. Wherever the prompt is read
   * from, the proof is the same: a scheduled delivery, the configured
   * marker, and a handoff sha that matches the approval record and the
   * reviewer receipt (`verifyBootstrap` without `reviewers` — chain
   * membership is checked only at the turn 1 / step 1 grant, never on
   * recognition, so a reviewer later disabled or granted under 0.7.7 does
   * not revoke an already-delivered bootstrap's recognition or failover).
   * The log read is bounded to
   * `BOOTSTRAP_LOG_SCAN_EVENTS` events and starts at seq 0: with today's
   * delivery path a bootstrap delivery sits at the start of the log (one
   * logged beyond the bound is not seen on this path), and a fork's
   * inherited prefix is included — the inheritance the surface path has
   * too, so a child of a bootstrap session is recognised by the parent's
   * delivery, which grants nothing.
   */
  async function isBootstrapSession({ agent, workspace, cfg }) {
    if (verifiedBootstrapSessions.has(agent?.session?.id)) return true
    const cwd = agent?.session?.header?.cwd
    const onSurface = surfaceMessages(agent).some(message => {
      if (message?.source?.kind !== 'schedule') return false
      const prompt = scheduledPrompt(textOf(message), cfg.policy.bootstrapMarker)
      if (!isBootstrapPrompt(prompt, cfg.policy.bootstrapMarker)) return false
      // A surface marker alone is not proof: re-check the handoff/approval sha
      // (byte binding only; the reviewer chain is not re-checked on recognition).
      return verifyBootstrap({ root: workspace.root, cwd, prompt, approvalSuffix: cfg.policy.approvalSuffix }) !== null
    })
    if (onSurface) return true
    // Not on the surface: compacted away, or a fresh mount — the log's head
    // may still carry the delivery. Same marker, same proof.
    const marker = cfg.policy?.bootstrapMarker ?? DEFAULT_BOOTSTRAP_MARKER
    const logged = bootstrapMessageOf(await logUserMessages(agent, BOOTSTRAP_LOG_SCAN_EVENTS), marker)
    if (logged === undefined) return false
    return verifyBootstrap({ root: workspace.root, cwd, prompt: logged.prompt, approvalSuffix: cfg.policy.approvalSuffix }) !== null
  }

  // --- failover continuation ---------------------------------------------

  /**
   * Hand the failover notice to the session so that the next turn continues
   * on the route just selected. DSH's loop only latches a wake for a driver in
   * maintenance or already aborted; a live driver "claims queued work itself"
   * at its next turn boundary — but the failing turn never reaches one: this
   * listener leaves the failure terminal, so the turn closes with an error and
   * the driver goes idle with the notice parked in `next-turn` (the stuck
   * shape of 0.7.0). So the notice waits for quiescence: once `whenIdle()`
   * resolves, `followup()` finds an idle driver and opens the next turn, which
   * claims the notice and runs on the new route.
   *
   * Returns the delivery mode for the ledger: `deferred`, or `immediate` when
   * the host exposes no `whenIdle()` or it answers no promise (the notice is
   * queued at once, as before). A mount released before the turn closes parks
   * the notice the same way instead of dropping it.
   */
  function continueAfterFailover({ agent, message, signal, sessionId, cwd, workspaceId, target, code, trigger = 'idle', generation = 0 }) {
    if (typeof agent.whenIdle !== 'function') {
      agent.followup(message)
      return 'immediate'
    }
    let idle
    try {
      idle = agent.whenIdle()
    } catch (error) {
      safeWarn(ctx, 'session-relay: failover resume unavailable; the notice is queued for the next turn', error)
      agent.followup(message)
      return 'immediate'
    }
    if (typeof idle?.then !== 'function') {
      // A `whenIdle()` that answers no promise is no proof of quiescence:
      // queue at once, as 0.7.0 did, instead of resuming a turn that may
      // still be failing.
      safeWarn(ctx, 'session-relay: failover resume: whenIdle() answered no promise; the notice is queued for the next turn')
      agent.followup(message)
      return 'immediate'
    }
    Promise.resolve(idle).then(
      () => resumeFailover({ agent, message, signal, trigger, sessionId, cwd, workspaceId, target, code, generation }),
      (error) => {
        // The driver's settlement is unknowable: park the notice the way 0.7.0
        // did, so the user's next message still carries it — unless a timer
        // hand-over was cancelled or superseded meanwhile: then the notice
        // is dropped, not parked behind the user's back.
        safeWarn(ctx, 'session-relay: failover resume waits for the next turn', error)
        // A timer hand-over that is no longer the session's newest — cancelled,
        // superseded by a later wait that may already have been delivered (a
        // newer generation), or by one merely armed (a live timer entry) — is
        // stale: its notice is dropped, not parked. Disposal parks as before
        // (see `resumeFailover`); the plain failover path keeps 0.7.0 untouched.
        releaseFiredHandover(sessionId, generation)
        if (trigger === 'timer' && (cancelledQuotaWaits.has(sessionId) || latestTimerGenerationOf(sessionId) !== generation || quotaResumeTimers.has(sessionId))) return
        parkFailover(agent, message)
      },
    ).catch(error => safeWarn(ctx, 'session-relay: failover resume failed', error))
    return 'deferred'
  }

  /**
   * Re-queue the failover notice once the failed turn has closed, and record
   * it. Runs from a promise callback, so nothing here may throw.
   */
  function resumeFailover({ agent, message, signal, trigger, sessionId, cwd, workspaceId, target, code, generation = 0 }) {
    // The user stopped the failing turn: a resume would run behind their back.
    if (signal?.aborted) return
    // A timer resume whose wait was cancelled while the turn was closing.
    if (trigger === 'timer' && cancelledQuotaWaits.has(sessionId)) return
    // A timer resume owed to an older arming of this session: a newer wait
    // (or a cancel) superseded it, and it must not touch the newer entry.
    if (trigger === 'timer' && firedGenerationOf(sessionId) !== generation) return
    // Delivered (or parked below): the hand-over is no longer pending.
    if (trigger === 'timer') releaseFiredHandover(sessionId, generation)
    if (disposed) {
      // The mount was released while the failed turn was closing: hand the
      // notice over the way 0.7.0 did (no ledger row), so the next mount's
      // sweep — or the user's next message — still carries it.
      parkFailover(agent, message)
      return
    }
    try {
      agent.followup(message)
    } catch (error) {
      safeWarn(ctx, 'session-relay: failover resume failed', error)
      return
    }
    try {
      recordResume({ message, trigger, sessionId, cwd, workspaceId, target, code })
    } catch (error) {
      // The notice is already handed over; only the ledger row is lost.
      safeWarn(ctx, 'session-relay: failover resume could not be recorded', error)
    }
  }

  /** The generation of a session's fired-but-undelivered hand-over, or null when none is owed. */
  function firedGenerationOf(sessionId) {
    const pending = quotaResumeTimers.get(sessionId)
    return pending !== undefined && pending.fired === true ? pending.generation : null
  }

  /** The newest timer hand-over generation of a session, whether still owed, delivered or cancelled. */
  function latestTimerGenerationOf(sessionId) {
    return timerGenerations.get(sessionId) ?? 0
  }

  /** Forget a fired hand-over — only if it is still the one this callback belongs to. */
  function releaseFiredHandover(sessionId, generation) {
    if (firedGenerationOf(sessionId) === generation) quotaResumeTimers.delete(sessionId)
  }

  /**
   * Queue the notice for a driver whose state the plugin cannot vouch for,
   * without a ledger row: the next mount's sweep or the user's next message
   * carries it.
   */
  function parkFailover(agent, message) {
    try {
      agent.followup(message)
    } catch { /* the agent is gone: the ledger already holds the switch */ }
  }

  /**
   * Ledger row of one handed-over resume. `target` is the route the resumed
   * turn runs on when known (the failover's choice, or the sweep's
   * `agent.model.current()`); the notice's `relay-meta` `to` is the fallback.
   */
  function recordResume({ message, trigger, sessionId, cwd, workspaceId, target, code }) {
    const meta = parseMeta(textOf(message)) ?? {}
    // `to` is `<provider>/<model>`; only the first slash separates them (a
    // model id may carry slashes of its own).
    const slash = typeof meta.to === 'string' ? meta.to.indexOf('/') : -1
    const provider = slash > 0 ? meta.to.slice(0, slash) : ''
    const model = slash >= 0 ? meta.to.slice(slash + 1) : ''
    stats.append({
      kind: 'failover_resume',
      key: `failover_resume#${message.id}`,
      origin: 'live',
      sessionId,
      cwd,
      workspaceId,
      provider: target?.provider ?? (provider || undefined),
      model: target?.model ?? (model || undefined),
      meta: { trigger, code: code ?? (typeof meta.code === 'string' ? meta.code : undefined) },
    })
  }

  /**
   * Ledger row of a route change the plugin made outside a failure: the
   * lead strategy's selection (`source: 'auto'`) or a `relay_route` call
   * (`source: 'tool'`). A call the strategy turned down is written with
   * `meta.refused` and the route asked for in `provider` / `model` — the
   * attempt stays visible without counting as a switch. Unkeyed and live
   * only: one row per change, never deduplicated, never backfilled.
   *
   * A strategy row carries `meta.trigger` — `first-step`, or the reason a
   * running session was moved (`route-off-chain` / `route-closed` /
   * `route-unknown`) — and, when some were left out, `meta.skipped` with the
   * routes known closed in this mount. Tool rows carry neither.
   */
  function recordRouteSwitch({ sessionId, cwd, workspace, source, from = null, to = null, chain = [], reason = '', refused = '', requested = null, trigger = 'first-step', skipped = [] }) {
    try {
      const applied = refused === '' && to !== null
      const index = applied ? chain.findIndex(route => routeMatches(route, to)) : -1
      const meta = { source }
      if (refused !== '') meta.refused = refused
      if (from !== null && typeof from.model === 'string') meta.fromModel = from.model
      if (from !== null && typeof from.reasoningEffort === 'string') meta.fromEffort = from.reasoningEffort
      if (applied) meta.effort = to.effort ?? to.reasoningEffort
      if (reason !== '') meta.reason = reason
      if (source === 'auto') {
        meta.trigger = trigger
        // The ledger keeps scalar meta only (`sanitizeMeta`, 200 characters):
        // the list travels comma-joined, whole entries first and `…(+N)` for
        // the rest, read back with `split(',')`.
        if (Array.isArray(skipped) && skipped.length > 0) meta.skipped = packMetaList(skipped)
      }
      stats.append({
        kind: 'route_switch',
        origin: 'live',
        sessionId,
        cwd,
        workspaceId: workspace?.workspaceId,
        ...(applied && typeof from?.provider === 'string' ? { from: from.provider } : {}),
        ...(applied
          ? { to: { provider: to.provider, model: to.model, priority: index >= 0 ? priorityOf(index) : '' }, provider: to.provider, model: to.model }
          : requested !== null ? { provider: requested.provider, model: requested.model } : {}),
        meta,
      })
    } catch (error) {
      // The selection itself already happened; only the ledger row is lost.
      safeWarn(ctx, 'session-relay: route switch could not be recorded', error)
    }
  }

  /**
   * The resume sweep for an agent whose inbox still holds a failover notice:
   * re-queue that same notice through `followup()`, which wakes an idle driver
   * — or, while the agent is still being created (DSH holds waking input until
   * `agent/created` settles), latches the wake DSH releases right after. Only
   * the plugin's own notice is touched; everything else pending is left alone.
   *
   * @returns {boolean} whether a resume was handed to the driver.
   */
  function resumePendingFailover(agent, trigger) {
    try {
      const cfg = get()
      if (disposed || !cfg.enabled || !cfg.autoFailover) return false
      const header = agent?.session?.header
      if (cfg.excludeSubagents && isSubagentHeader(header)) return false
      const workspace = matcher.match(header?.cwd)
      if (!workspace.matched) return false
      if (typeof agent.inbox?.remove !== 'function' || typeof agent.followup !== 'function') return false
      const pending = pendingFailover(agent)
      if (pending === undefined || typeof pending.id !== 'string') return false
      const position = agent.inbox.nextTurn.findIndex(message => message?.id === pending.id)
      // Remove before re-queueing: a turn claims one queued prompt, so a
      // second copy would spend an extra turn on the same notice.
      if (position === -1 || !agent.inbox.remove(pending.id)) return false
      try {
        agent.followup(pending)
      } catch (error) {
        // The session must not lose its continuation: put the notice back.
        try {
          agent.inbox.splice('next-turn', Math.min(position, agent.inbox.nextTurn.length), 0, [pending])
        } catch { /* the agent is gone; the ledger keeps the switch */ }
        throw error
      }
      // The route the resumed turn actually runs on is the selection the
      // switch recorded (`current()` answers that pending projection). The
      // notice's own `relay-meta` is only the fallback: a 0.7.0 notice carries
      // a provider id mangled by the old ASCII `metaToken` (`智谱-glm-b` →
      // `-glm-b`), which must not reach the ledger.
      recordResume({ message: pending, trigger, sessionId: agent.session.id, cwd: header?.cwd, workspaceId: workspace.workspaceId, target: currentRouteOf(agent) })
      return true
    } catch (error) {
      safeWarn(ctx, 'session-relay: pending failover resume failed', error)
      return false
    }
  }

  // --- quota windows: wait for the earliest reopen --------------------------

  const routeKeyOf = route => `${route.provider}/${route.model}`

  /** Remember that `route`'s quota window is closed, and when it reopens if the failure says. */
  function rememberExhausted(route, failure) {
    const at = now()
    const resetAt = parseResetAt(failure, at)
    exhaustedRoutes.set(routeKeyOf(route), {
      provider: route.provider,
      model: route.model,
      code: String(failure?.code ?? 'QUOTA').slice(0, 40),
      at,
      resetAt,
      expiresAt: resetAt === null ? at + QUOTA_COOLDOWN_MS : resetAt + QUOTA_RESUME_BUFFER_MS,
    })
  }

  /** The still-valid record of a closed window on `route`, or null; prunes what has expired. */
  function exhaustionOf(route) {
    const at = now()
    for (const [key, record] of exhaustedRoutes) if (record.expiresAt <= at) exhaustedRoutes.delete(key)
    const record = exhaustedRoutes.get(routeKeyOf(route))
    return record !== undefined && record.expiresAt > at ? record : null
  }

  /** The live agent of a session id, through the host registry; null when it is gone. */
  function findAgent(sessionId) {
    try {
      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : null
      if (agents === null || typeof agents.list !== 'function') return null
      return agents.list().find(agent => agent?.session?.id === sessionId) ?? null
    } catch {
      return null
    }
  }

  /**
   * Nothing is switchable right now and the chain holds closed windows: arm
   * the session's timer at the earliest stated reopen (+ buffer) on that
   * route. A timer already armed for an earlier (or the same) instant stays;
   * a later failure that reopens earlier moves it, one that reopens later
   * does not. At most `maxFailovers` scheduled resumes are handed over per
   * session and mount, so a window that never really reopens cannot loop.
   */
  function scheduleQuotaResume({ chain, sessionId, header, workspace, from, code }) {
    if (disposed || from === undefined || (quotaResumeCounts.get(sessionId) ?? 0) >= get().maxFailovers) return null
    const at = now()
    const failedKey = routeKeyOf(from)
    let best = null
    for (const [order, route] of chain.entries()) {
      const record = exhaustionOf(route)
      if (record === null || record.resetAt === null) continue
      const fireAt = record.resetAt + QUOTA_RESUME_BUFFER_MS
      if (fireAt <= at || fireAt - at > QUOTA_RESUME_MAX_WAIT_MS) continue
      // The earliest reopen wins; a tie goes to the chain order, and the
      // route that just failed is only waited for when it reopens strictly
      // earlier than every other closed window (waiting for the account the
      // session is already on would "switch" to where it is).
      const candidate = { route, record, fireAt, order, current: routeKeyOf(route) === failedKey }
      if (best === null) {
        best = candidate
        continue
      }
      if (candidate.fireAt < best.fireAt
        || (candidate.fireAt === best.fireAt && !candidate.current && best.current)
        || (candidate.fireAt === best.fireAt && candidate.current === best.current && order < best.order)) {
        best = candidate
      }
    }
    if (best === null) return null
    const pending = quotaResumeTimers.get(sessionId)
    if (pending !== undefined && pending.at <= best.fireAt) return null
    if (pending !== undefined) clearTimer(pending.timer)
    return armQuotaResume({
      sessionId, route: best.route, from, code: best.record.code, fireAt: best.fireAt, resetAt: best.record.resetAt, failedAt: best.record.at,
      header, workspaceId: workspace.workspaceId, rearmed: pending !== undefined,
      exhausted: chain.filter(route => exhaustionOf(route) !== null).map(routeKeyOf).join(','),
      fromProvider: from.provider, fromModel: from.model,
    })
  }

  function armQuotaResume({ sessionId, route, from, code, fireAt, resetAt, failedAt, header, workspaceId, rearmed, exhausted = '', fromProvider, fromModel }) {
    // Each arming is its own ledger row (a re-arm after a remount, or a move
    // to an earlier reopen, must not be deduped away by the first one's key).
    // After a remount the in-memory seq is gone: the session's own ledger rows keep the count.
    const seq = Math.max(quotaResumeTimers.get(sessionId)?.seq ?? 0, ...stats.recent({ sessionId, kind: 'failover_scheduled', limit: 200 }).map(event => Number(event.meta?.seq) || 0)) + 1
    const timer = setTimer(() => {
      quotaResumeTimers.delete(sessionId)
      fireQuotaResume({ sessionId, route, from, code, fireAt, resetAt, failedAt, header, workspaceId })
    }, Math.max(0, fireAt - now()))
    timer.unref?.()
    quotaResumeTimers.set(sessionId, { timer, at: fireAt, route, seq })
    cancelledQuotaWaits.delete(sessionId)
    stats.append({
      kind: 'failover_scheduled',
      key: `failover_scheduled#${sessionId}#${fireAt}#${seq}`,
      origin: 'live',
      sessionId,
      cwd: header?.cwd,
      workspaceId,
      provider: route.provider,
      model: route.model,
      code,
      meta: { at: fireAt, resetAt, waitMs: Math.max(0, fireAt - now()), rearmed, seq, exhausted, fromProvider, fromModel },
    })
    return { at: fireAt, route }
  }

  /**
   * End a session's wait for a quota window: clear its timer and write a
   * `failover_scheduled` row with `meta.cancelled` so a remount — which has
   * no memory of the cancel — reads the wait as over (the row is newer than
   * the arming, so `rearmQuotaResumes` sees the session as moved on).
   */
  function cancelQuotaResume(agent, reason) {
    try {
      const sessionId = agent?.session?.id
      if (typeof sessionId !== 'string' || sessionId === '') return
      const pending = quotaResumeTimers.get(sessionId)
      if (pending === undefined) {
        // Nothing armed and nothing owed: forget an earlier cancel so a
        // later wait of this session can be scheduled afresh.
        return
      }
      // `timer: null` is a fired wait whose notice is still owed (waiting
      // for `whenIdle()`): there is nothing to clear, the hand-over is dropped.
      if (pending.timer !== null) clearTimer(pending.timer)
      quotaResumeTimers.delete(sessionId)
      cancelledQuotaWaits.add(sessionId)
      // Keyed by the ledger's own seq (max over this session's rows, so it
      // survives a remount where every in-memory counter restarts).
      const seq = Math.max(1, ...stats.recent({ sessionId, kind: 'failover_scheduled', limit: 200 }).map(event => Number(event.meta?.seq) || 0)) + 1
      stats.append({
        kind: 'failover_scheduled',
        key: `failover_scheduled#${sessionId}#cancel#${seq}`,
        origin: 'live',
        sessionId,
        cwd: agent.session.header?.cwd,
        provider: pending.route.provider,
        model: pending.route.model,
        meta: { at: pending.at, resetAt: null, waitMs: 0, rearmed: true, seq, cancelled: reason, fired: pending.fired === true },
      })
    } catch (error) {
      safeWarn(ctx, 'session-relay: quota wait cancel failed', error)
    }
  }

  /**
   * The waited-for window has reopened (by the provider's word): switch the
   * session to that route and hand over the notice so the next turn continues
   * there — from idle at once, otherwise once the current turn closes. The
   * target is looked up again in the *current* lead chain (a route the user
   * removed or disabled meanwhile is never selected, and the current effort
   * wins), the resume budget is re-read, and a session the user moved off
   * the chain meanwhile is left alone.
   */
  function fireQuotaResume({ sessionId, route, from, code, fireAt, resetAt, failedAt, header, workspaceId }) {
    if (disposed) return
    try {
      const cfg = get()
      if (!cfg.enabled || !cfg.autoFailover) return
      if (cfg.excludeSubagents && isSubagentHeader(header)) return
      if (!matcher.match(header?.cwd).matched) return
      if ((quotaResumeCounts.get(sessionId) ?? 0) >= cfg.maxFailovers) return
      const target = enabledRoutes(cfg.lead).find(candidate => routeMatches(candidate, route))
      if (target === undefined) {
        safeWarn(ctx, 'session-relay: quota resume skipped; the route is no longer in the lead chain')
        return
      }
      exhaustedRoutes.delete(routeKeyOf(target))
      const agent = findAgent(sessionId)
      if (agent === null) return
      const current = currentRouteOf(agent)
      // The session must still sit on the route the wait was armed for (the
      // one that failed, persisted in the ledger across a remount) or on the
      // target (moved there by hand). Any other route — a third chain route
      // included — is the user's call and the wait is dropped.
      if (current !== null && !routeMatches(current, from) && !routeMatches(current, target)) {
        safeWarn(ctx, 'session-relay: quota resume skipped; the session moved to another route')
        return
      }
      quotaResumeCounts.set(sessionId, (quotaResumeCounts.get(sessionId) ?? 0) + 1)
      agent.model.select({ provider: target.provider, model: target.model, reasoningEffort: target.effort })
      const generation = ++firedGeneration
      rememberTurn(timerGenerations, sessionId, generation)
      // From here until `whenIdle()` settles the resume is owed but not yet
      // delivered: a user stop in that window must still be able to drop it,
      // so the session stays registered as having a live timer hand-over.
      const seq = Math.max(1, ...stats.recent({ sessionId, kind: 'failover_scheduled', limit: 200 }).map(event => Number(event.meta?.seq) || 0))
      quotaResumeTimers.set(sessionId, { timer: null, at: fireAt, route: target, seq, fired: true, generation })
      const message = buildQuotaResumeMessage({
        from: from?.provider ?? current?.provider ?? target.provider, to: target, code, resetAt, waitedMs: Math.max(0, now() - failedAt), id: randomUUID(),
      })
      const settled = continueAfterFailover({ agent, message, sessionId, cwd: header?.cwd, workspaceId, target, code, trigger: 'timer', generation })
      if (settled === 'immediate') releaseFiredHandover(sessionId, generation)
    } catch (error) {
      safeWarn(ctx, 'session-relay: quota resume failed', error)
    }
  }

  /**
   * A remount loses the in-memory timers; the ledger still says which
   * sessions were waiting and until when. Re-arm the waits whose instant is
   * still ahead and that nothing since has ended (a later switch or resume
   * means the session moved on). The closed-window records are not rebuilt:
   * the timer only needs the route it was told to resume on.
   */
  function rearmQuotaResumes() {
    const at = now()
    for (const event of stats.recent({ kind: 'failover_scheduled', limit: 200 })) {
      const fireAt = event.meta?.at
      if (typeof fireAt !== 'number' || fireAt <= at || fireAt - at > QUOTA_RESUME_MAX_WAIT_MS) continue
      // A cancelled wait is over for good, and the newest row of a session is
      // the one that counts (a cancel or a re-arm supersedes the first row).
      if (typeof event.meta?.cancelled === 'string') continue
      // `recent()` lists newest first: anything listed before the wait (a
      // later switch, a resume, a later wait) means the session moved on.
      // Position, not timestamps — the clock may not have moved between them.
      const history = stats.recent({ sessionId: event.sessionId, limit: 50 })
      const index = history.findIndex(other => other.id === event.id)
      const moved = index > 0 && history.slice(0, index).some(other => other.kind === 'failover' || other.kind === 'failover_resume' || other.kind === 'failover_scheduled')
      if (moved || index < 0) continue
      const route = enabledRoutes(get().lead).find(candidate => candidate.provider === event.provider && candidate.model === event.model)
      const agent = findAgent(event.sessionId)
      if (route === undefined || agent === null || quotaResumeTimers.has(event.sessionId)) continue
      // The route the wait was armed for (persisted), never the session's
      // current route — a user who moved the session meanwhile must still be
      // recognised as having moved it.
      const fromProvider = typeof event.meta?.fromProvider === 'string' ? event.meta.fromProvider : route.provider
      const fromModel = typeof event.meta?.fromModel === 'string' ? event.meta.fromModel : route.model
      armQuotaResume({
        sessionId: event.sessionId, route, from: { provider: fromProvider, model: fromModel }, code: event.code, fireAt, resetAt: event.meta.resetAt,
        failedAt: event.at, header: agent.session.header, workspaceId: event.workspaceId, rearmed: true, exhausted: event.meta.exhausted, fromProvider, fromModel,
      })
    }
  }

  // --- tools ---------------------------------------------------------------

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register({
      name: 'relay_status',
      description:
        'Read this session\'s relay state: context pressure against the live soft/hard/emergency thresholds, the workspace rule that matched, '
        + 'whether the relay notice was already injected, the effective permission preset, the lead route chain, the reviewer catalog '
        + '(catalog registration only — quota and credentials are NOT verified), the decision-gate settings, and a statistics summary. Use it at turn start and after large steps; '
        + 'With `compaction.block` true for a matched workspace, the guard wraps the compaction engine of the agent\'s own preset realm through `agentPresets.serviceFor(agent, \'compaction\')` (DSH mounts compaction inside the agent\'s preset, parented by dsh-scope, not by cordis isolate inheritance, and disables the host-plane copy), with `agent.ctx.get(\'compaction\', false)` and host `ctx.get(\'compaction\', false)` as fallbacks; `compaction.engines` counts wrapped instances, `compaction.detail.realm` names the realm (`preset` / `agent` / `host`) that armed the agent\'s engine, `compaction.detail.inject` reflects the host plane (it can stay \'pending\' when compaction lives in preset realms), and `compaction.engine` is true once at least one instance is wrapped. When this session\'s compaction engine is wrapped, DSH never compacts this session automatically — the full context stays up to the relay lines, so a session past the hard line must hand off, never compact; whatever `compaction.engine` says, never compact or shorten the context yourself (no summaries, no subagent-remembering, no history trimming); '
        + 'exit-state mapping is in the policy document named by `policy`. When `decision.enabled` is true for a matched workspace, choices that require user sign-off must go through `ask_user_question` (and `decision.enforce` attempts at most one turn-end nudge per turn when the terminal text is not exactly the documented completion line).',
      parameters: EMPTY_PARAMETERS,
      output: { schema: OPEN_OUTPUT, render: okRender },
      execute: async (_args, exec) => {
        const agent = exec.agent
        if (!agent) return { ok: false, reason: 'relay_status requires an owning agent session' }
        const cfg = get()
        const session = agent.session
        const cwd = session?.header?.cwd
        const pressure = pressureOf(ctx, agent)
        const window = contextWindowOf(ctx, agent)
        let preset = 'unknown'
        try {
          const presets = typeof ctx.get === 'function' ? ctx.get('permissionPresets') : null
          if (presets && typeof presets.current === 'function') preset = presets.current(session)
        } catch { /* keep unknown */ }
        // The line in effect for this session: the hard line, capped by the
        // model's message budget when the no-compaction guard is on and the
        // lines exceed it (K3-flash R2 P3: the state must agree with the
        // line `relay_due` actually fires at). Budget and finding are
        // computed for *this* session, not remembered from another.
        const budget = cfg.compaction.block === true ? await messageBudgetOf(agent) : null
        const budgetTokens = budget?.budget ?? null
        const relayLine = relayLineOf(cfg, budgetTokens)
        const finding = budgetFindingOf(cfg, budgetTokens)
        const projected = budget !== null && budget.measured !== null ? budget.measured : pressure
        const state = projected === null
          ? 'UNKNOWN'
          : projected >= relayLine
            ? 'RELAY_DUE'
            : projected >= cfg.softThresholdTokens
              ? 'SOFT'
              : 'NORMAL'
        const currentRoute = currentRouteOf(agent)
        const chain = leadChainOf(cfg)
        const matchedRoute = currentRoute === null ? undefined : chain.find(route => routeMatches(route, currentRoute))
        const workspace = matcher.match(cwd)
        let reviewers
        try {
          reviewers = await reviewerDirectory.list(cfg.reviewers)
        } catch {
          reviewers = { ok: false, candidates: reviewerDirectory.describe(cfg.reviewers, null) }
        }
        const bootstrapSession = verifiedBootstrapSessions.has(session?.id) || (workspace.matched && await isBootstrapSession({ agent, workspace, cfg }))
        return {
          ok: true,
          policy: cfg.policy.policyPath,
          sessionId: session?.id ?? null,
          cwd: cwd ?? null,
          inProject: workspace.matched === true,
          pressureTokens: pressure,
          contextWindow: window,
          thresholdTokens: cfg.thresholdTokens,
          relayLineTokens: relayLine,
          projectedTokens: projected,
          softThresholdTokens: cfg.softThresholdTokens,
          emergencyThresholdTokens: cfg.emergencyThresholdTokens,
          ratio: pressure !== null && window ? Number((pressure / window).toFixed(3)) : null,
          state,
          relayInjected: alreadyInjected(agent),
          bootstrapSession,
          permissionPreset: preset,
          currentRoute,
          currentRouteAllowed: matchedRoute !== undefined && currentRoute.reasoningEffort === matchedRoute.effort,
          lead: {
            strategy: cfg.lead.strategy,
            autoSelect: cfg.lead.strategy !== 'inherit',
            candidates: chain,
            lockedTo: cfg.lead.strategy === 'lock' ? (chain[0] ?? null) : null,
          },
          worker: workerOf(cfg),
          injectOnThreshold: cfg.injectOnThreshold,
          autoFullAccess: cfg.autoFullAccess,
          autoFailover: cfg.autoFailover,
          maxFailovers: cfg.maxFailovers,
          decision: { enabled: cfg.decision.enabled, enforce: cfg.decision.enforce },
          compaction: compactionView(),
          budget: finding,
          routes: chain.map(route => ({ ...route })),
          persistence: persistence().mode,
          configSource: persistence().mode === 'native' ? 'profile patch (config editor)' : 'file fallback',
          workspace: { ...workspace },
          thresholds: { soft: cfg.softThresholdTokens, hard: cfg.thresholdTokens, emergency: cfg.emergencyThresholdTokens, emergencyActive: pressure !== null && pressure >= cfg.emergencyThresholdTokens },
          reviewers,
          statsSummary: aggregate('all').totals,
          backfill: backfill.status(),
        }
      },
    })

    ctx.tools.register({
      name: 'relay_route',
      description:
        'Select the lead model route for the next model step in this session. Only the configured lead chain is accepted; call relay_lead first to see it. '
        + 'Each candidate has its own reasoning effort and that exact effort must be passed. With lead.strategy = lock only the locked candidate is accepted: '
        + 'a route failure still triggers the bounded automatic failover, but a manual switch to another candidate is refused. '
        + 'Every other strategy accepts any chain candidate at any time, so a voluntary switch moves the whole session: '
        + 'do it only on the user\'s instruction or a workspace rule, never on your own judgement of quota. '
        + 'Every applied switch and every refusal is written to the relay ledger as route_switch (a call without an owning agent, one that re-affirms '
        + 'the route the session is already on, or one that finds the plugin disabled, the session off its workspaces or an excluded subagent, writes nothing); '
        + 'still record the reason in the handoff; never downgrade to an unlisted model.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['provider', 'model'],
        properties: {
          provider: { type: 'string', description: 'A provider id from the configured lead chain.' },
          model: { type: 'string', description: 'A model id from the configured lead chain.' },
          reasoningEffort: { type: 'string', description: 'The candidate\'s configured effort on / low / medium / high / max. Omitted uses the candidate default.' },
        },
      },
      output: { schema: OPEN_OUTPUT, render: okRender },
      execute: async (args, exec) => {
        const agent = exec.agent
        if (!agent) return { ok: false, reason: 'relay_route requires an owning agent session' }
        const cfg = get()
        const input = args ?? {}
        const chain = enabledRoutes(cfg.lead)
        const allowed = selectableRoutes(cfg.lead)
        const session = agent.session
        const workspace = matcher.match(session?.header?.cwd)
        // Ledger rows keep the guard's own scope: a disabled plugin, an
        // unmatched cwd and — with `excludeSubagents` — a subagent record
        // nothing (K3 P1-2). The selection stays the manual tool it always was.
        const tracked = cfg.enabled && workspace.matched && Boolean(session?.id) && !(cfg.excludeSubagents && isSubagentHeader(session?.header))
        const record = (fields) => {
          if (tracked) {
            // `from` is read when the row is written, never cached across the
            // catalog check below: two calls in flight together must each
            // record the change they really made (K3 P1-1).
            recordRouteSwitch({ sessionId: session.id, cwd: session.header?.cwd, workspace, source: 'tool', from: currentRouteOf(agent), chain: leadChainOf(cfg), ...fields })
          }
        }
        /** A turned-down call: kept in the ledger as an attempt (`meta.refused`), never counted as a switch. */
        const refuse = (code, requested, answer) => {
          record({ refused: code, requested })
          return answer
        }
        const route = allowed.find(candidate => candidate.provider === input.provider && candidate.model === input.model)
        if (!route) {
          const inChain = chain.find(candidate => candidate.provider === input.provider && candidate.model === input.model)
          if (cfg.lead.strategy === 'lock' && inChain !== undefined) {
            return refuse('locked', inChain, {
              ok: false,
              reason: 'lead is locked to the first enabled candidate',
              locked: { provider: allowed[0].provider, model: allowed[0].model, effort: allowed[0].effort },
            })
          }
          return refuse('not-in-chain', { provider: String(input.provider ?? ''), model: String(input.model ?? '') }, {
            ok: false,
            reason: 'route not in the configured lead chain',
            allowed: allowed.map(candidate => ({ provider: candidate.provider, model: candidate.model, effort: candidate.effort })),
          })
        }
        const effort = input.reasoningEffort ?? route.effort
        if (effort !== route.effort) {
          return refuse('effort', { ...route, effort }, { ok: false, reason: `effort ${effort} is not the configured effort for ${route.provider}/${route.model}`, allowedEffort: route.effort })
        }
        if (!(await routeAvailable(ctx, route))) {
          return refuse('unregistered', route, { ok: false, reason: `provider ${route.provider} is not registered` })
        }
        // Read after the await: a concurrent call may have moved the session
        // while the catalog was being checked.
        const current = currentRouteOf(agent)
        const selection = { provider: route.provider, model: route.model, reasoningEffort: route.effort }
        agent.model.select(selection)
        // Re-affirming the route the session is already on is not a switch.
        if (current === null || !routeMatches(route, current) || current.reasoningEffort !== route.effort) record({ to: route, from: current })
        return { ok: true, selection, appliedTo: 'next model step' }
      },
    })

    ctx.tools.register({
      name: 'relay_lead',
      description:
        'Read-only view of the lead command chain: the lead strategy (inherit / lock / availability / round-robin), the configured lead candidates '
        + 'with what the provider catalog proves about each, the route the strategy would pick now (known-closed routes skipped), the current session route and whether it is allowed, '
        + 'and the worker role (the model the lead hands the main implementation to). Catalog availability is registration only; quota, credentials '
        + 'and the reasoning tier are never probed. Use relay_route to switch the lead and relay_worker to pick an implementation account.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          probe: { type: 'boolean', description: 'Refresh the provider catalogs (cached 60 s by the host).' },
        },
      },
      output: { schema: OPEN_OUTPUT, render: okRender },
      execute: async (args, exec) => {
        const agent = exec.agent
        const cfg = get()
        if (args?.probe === true) routeDirectory.invalidate()
        const chain = normalizeRoutes(cfg.lead)
        let selection
        try {
          selection = await routeDirectory.selectLead(cfg.lead, { rotation: leadRotation, skip: route => exhaustionOf(route) !== null })
        } catch {
          selection = { ok: false, reason: 'lead-catalog-failed', candidate: null }
        }
        const current = agent ? currentRouteOf(agent) : null
        const worker = workerOf(cfg)
        return {
          ok: true,
          strategy: cfg.lead.strategy,
          autoSelect: cfg.lead.strategy !== 'inherit',
          semantics: ROUTE_SEMANTICS,
          candidates: selection.candidates ?? chain.map(candidate => ({ ...candidate, catalogAvailable: null, catalogState: 'not-probed' })),
          selected: selection.candidate ?? null,
          selectionReason: selection.reason,
          skipped: selection.skipped ?? [],
          current,
          currentAllowed: agent ? leadAllowed(cfg, current) : null,
          worker,
          lockedTo: cfg.lead.strategy === 'lock' ? (enabledRoutes(cfg.lead)[0] ?? null) : null,
          next: cfg.lead.strategy === 'inherit'
            ? 'The plugin does not select a lead route (inherit): the session keeps its own model. Use relay_route to switch inside the configured chain.'
            : selection.ok
              ? '`selected` is the strategy\'s pick now, with routes known closed in this mount left out (`skipped`). At the first step of a session the next model step uses it; a running session keeps its current route unless that route is no longer in the chain or is known closed. Failover walks the remaining candidates in order.'
              : 'No lead candidate is open: every enabled candidate is known closed or missing from the provider catalog. Fix the chain or the catalogs, or wait for the closed window to reopen, before relying on automatic selection.',
        }
      },
    })

    ctx.tools.register({
      name: 'relay_worker',
      description:
        'List or pick the worker account for the next implementation subagent. action=list returns every configured worker candidate with what the '
        + 'provider catalog proves; action=pick returns the first enabled candidate the catalog lists (and whose declared efforts include the configured '
        + 'effort). Catalog availability is registration only: quota, credentials and the reasoning tier are never probed. Create the implementation '
        + 'subagent with that provider/model and the configured effort; the lead keeps decomposition, command, verification and closure.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', description: 'list | pick (default list).' },
        },
      },
      output: { schema: OPEN_OUTPUT, render: okRender },
      execute: async (args) => {
        const input = args ?? {}
        const cfg = get()
        const worker = cfg.worker
        if (input.action === undefined || input.action === 'list') {
          if (worker?.enabled !== true) return { ok: true, action: 'list', enabled: false, candidates: [], note: 'the worker role is disabled' }
          const routes = normalizeRoutes(worker)
          const catalog = await routeDirectory.catalog(routes.filter(candidate => candidate.enabled))
          return {
            ok: true,
            action: 'list',
            enabled: true,
            probed: false,
            semantics: ROUTE_SEMANTICS,
            effort: worker.effort,
            probedAt: catalog.probedAt,
            candidates: routeDirectory.describe({ ...worker, effort: worker.effort }, catalog),
          }
        }
        if (input.action !== 'pick') return { ok: false, reason: 'action must be list or pick' }
        let result
        try {
          result = await routeDirectory.pickWorker(worker)
        } catch {
          return { ok: false, reason: 'worker-catalog-failed' }
        }
        return {
          ...result,
          next: result.ok
            ? `Create the implementation subagent with provider "${result.candidate.provider}", model "${result.candidate.model}", reasoningEffort "${worker.effort}" (write access), then verify its result yourself.`
            : 'Nothing to delegate to: enable a worker candidate whose model the provider catalog lists, or turn the worker role off and implement the work in this session.',
        }
      },
    })

    ctx.tools.register({
      name: 'relay_stats',
      description:
        'Read the relay statistics ledger. action=summary returns the totals and the by-day / by-workspace / by-reviewer breakdown of a range '
        + '(24h | 7d | 30d | all); action=sessions lists monitored sessions; action=ledger returns the newest events (relay_due, bootstrap_grant, '
        + 'workspace_grant, bootstrap_seen, failover, failover_scheduled, failover_resume, reviewer_pick, decision_nudge, route_switch). Handoffs come from the on-disk handoff scan, never from bootstrap events. '
        + 'route_switch is a route change made outside a failure (the first-step lead selection or a relay_route call; meta.refused marks a turned-down call) — read it to explain a jump that no failover row accounts for.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', description: 'summary | sessions | ledger (default summary).' },
          range: { type: 'string', description: 'summary only: 24h | 7d | 30d | all (default all).' },
          limit: { type: 'number', description: 'Max sessions or events to return (1–500).' },
        },
      },
      output: { schema: OPEN_OUTPUT, render: okRender },
      execute: async (args) => {
        const input = args ?? {}
        const action = input.action === undefined || input.action === 'summary' ? 'summary' : String(input.action)
        const limit = Math.max(1, Math.min(Math.floor(Number(input.limit) || 50), 500))
        if (action === 'summary') {
          const range = input.range === undefined ? 'all' : String(input.range)
          if (rangeStart(range, now()) === null) return { ok: false, reason: 'range must be one of 24h, 7d, 30d, all' }
          return { ok: true, ...aggregate(range, Math.min(limit, SESSIONS_LIMIT)) }
        }
        if (action === 'sessions') {
          const sessions = stats.allSessions().filter(session => session.matched).sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0))
          return { ok: true, sessions: sessions.slice(0, limit).map(sessionRow) }
        }
        if (action === 'ledger') {
          return { ok: true, events: stats.recent({ limit }) }
        }
        return { ok: false, reason: 'action must be summary, sessions or ledger' }
      },
    })

    ctx.tools.register({
      name: 'relay_reviewers',
      description:
        'List or pick the reviewer for the next handoff review. action=list returns every configured candidate with `catalogAvailable`; action=pick selects one. '
        + '`catalogAvailable: true` only means the provider catalog registers the model. Nothing here proves quota, credentials or the reasoning tier: '
        + '`probed` is always false. On a successful pick, create the review subagent with that provider/model and the configured effort. '
        + 'With `enforce: true` the bootstrap approval gate refuses an approval record whose reviewer is not an enabled candidate of this chain, '
        + 'so a review run on any other model (even one listed but disabled) has to be redone before the relay can proceed.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', description: 'list | pick (default list).' },
        },
      },
      output: { schema: OPEN_OUTPUT, render: okRender },
      execute: async (args, exec) => {
        const input = args ?? {}
        const cfg = get()
        if (input.action === undefined || input.action === 'list') return reviewerDirectory.list(cfg.reviewers)
        if (input.action !== 'pick') return { ok: false, reason: 'action must be list or pick' }
        const result = await reviewerDirectory.pick(cfg.reviewers)
        const sessionId = exec?.agent?.session?.id ?? null
        if (result.ok) {
          stats.append({
            kind: 'reviewer_pick',
            sessionId,
            cwd: exec?.agent?.session?.header?.cwd,
            workspaceId: matcher.match(exec?.agent?.session?.header?.cwd).workspaceId,
            provider: result.candidate.provider,
            model: result.candidate.model,
            strategy: cfg.reviewers.strategy,
            meta: { reason: result.reason, catalogAvailable: String(result.catalogAvailable) },
          })
        }
        return {
          ...result,
          next: result.ok
            ? `Create the review subagent with provider "${result.candidate.provider}", model "${result.candidate.model}", reasoningEffort "${cfg.reviewers.effort}", read-only`
              + (cfg.reviewers.enforce === false
                ? '.'
                : `; the approval gate only accepts this chain, so the approval record's reviewer and the receipt's reviewer line must name "${result.candidate.provider}/${result.candidate.model}" (or its bare model "${result.candidate.model}").`)
            : 'Fix the reviewer configuration (enable a candidate whose model the provider catalog lists) before starting the review.',
        }
      },
    })

    ctx.tools.register({
      name: 'relay_handoff_check',
      description:
        'Read-only dry-run pre-flight check of a handoff document, its approval record, and the bound reviewer receipt against the matched workspace root. '
        + 'Uses the exact same binding rules as the bootstrap approval gate without granting full access, relaxing gate semantics, or writing any file/ledger entry. '
        + 'Call this after approve and before schedule_create(target=new_once) to verify ok=true (+1min policy, default implementation is suggested_rrule at now+2min).'
        + " Prechecks the planned rrule's DTSTART and returns a ready-to-copy suggested_rrule (local TZID or UTC Z fallback) computed from the host clock; if writing DTSTART via date, use date '+%Y%m%dT%H%M%S' (seconds required).",
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['handoff'],
        properties: {
          handoff: { type: 'string', description: 'Workspace-relative path to the handoff document.' },
          sha256: { type: 'string', description: 'Optional expected 64-hex sha256 of the handoff document.' },
          approval_suffix: { type: 'string', description: 'Optional approval file suffix (defaults to policy.approvalSuffix).' },
          rrule: { type: 'string', description: 'Optional two-line rrule (DTSTART + RRULE) planned for schedule_create; prechecks DTSTART syntax (DSH 6-digit time, IANA TZID, DST gaps), year mismatch and past occurrence, plus non-BY* COUNT/UNTIL exhaustion (BY* recurrence/exhaustion is left to DSH).' },
        },
      },
      output: { schema: OPEN_OUTPUT, render: okRender },
      execute: async (args, exec) => {
        const agent = exec?.agent
        const cwd = agent?.session?.header?.cwd
        const workspace = matcher.match(cwd)
        if (!workspace.matched) {
          return { ok: false, reason: 'no workspace rule matched this cwd; relay_handoff_check runs against a matched workspace root' }
        }
        const cfg = get()
        const input = args ?? {}
        const result = checkApproval({
          root: workspace.root,
          handoff: input.handoff,
          sha256: typeof input.sha256 === 'string' && input.sha256.trim() !== '' ? input.sha256.trim() : undefined,
          approvalSuffix: typeof input.approval_suffix === 'string' && input.approval_suffix.trim() !== ''
            ? input.approval_suffix.trim()
            : cfg.policy.approvalSuffix,
          reviewers: cfg.reviewers,
        })
        const nowMs = Date.now()
        const rrule_check = precheckRRule(input.rrule, { nowMs })
        const suggested_rrule = suggestRRule({ nowMs })
        const gate_ok = result.ok
        let next
        if (gate_ok) {
          if (rrule_check.ok) {
            next = '预检通过：审批记录、handoff 与复核回执相互匹配。排程请原样复制 suggested_rrule（host 时钟生成，+1min 政策的安全实现 now+2min；本地时区 TZID 或回退 UTC Z，年份已核对）；若自写 DTSTART，用 `date \'+%Y%m%dT%H%M%S\'` 程序生成（含秒）并核对年份=当前年份。被 schedule_create 拒 `not_future` 只代表规则没有未来出现（先查年份/日期），严禁归因 TZID 形式——TZID 合法、历史 TZID 任务全部正常投递。'
          } else {
            const details = (rrule_check.reasons ?? []).map(item => item.message).join('；')
            next = `审批门禁通过，但 rrule 预检未过：${details}。改用 suggested_rrule 原样排程，或修正后重新预检。`
          }
        } else {
          const chainCodeOrder = ['approval-reviewer-not-in-chain', 'approval-reviewer-disabled', 'review-reviewer-not-in-chain', 'review-reviewer-mismatch']
          const chainCode = chainCodeOrder.find(code => result.reasons.some(reason => reason.code === code))
          const firstCode = chainCode ?? result.reasons[0]?.code
          if (firstCode === 'approval-reviewer-not-in-chain' || firstCode === 'approval-reviewer-disabled' || firstCode === 'review-reviewer-not-in-chain') {
            const chain = reviewerDirectory.describe(cfg.reviewers, null).filter(candidate => candidate.enabled).map(candidate => `${candidate.provider}/${candidate.model}`).join('、')
            if (firstCode === 'approval-reviewer-disabled') {
              next = `这次复核的写法命中的候选已禁用（已启用候选：${chain || '无'}）；先 relay_reviewers(action=pick) 选定候选，用该 provider/model 重新创建只读复核子代理并出新回执，再 approve 重新绑定。审批门禁同样会拒绝已禁用候选的提权。`
            } else if (firstCode === 'review-reviewer-not-in-chain') {
              next = `复核回执终审块写的复核方不在已启用链内（已启用候选：${chain || '无'}）：用链内候选重新复核，回执与审批记录写同一个，再 approve。`
            } else {
              next = `这次复核用的模型不在当前复核方链（已启用候选：${chain || '无'}）；先 relay_reviewers(action=pick) 选定候选，用该 provider/model 重新创建只读复核子代理并出新回执，再 approve 重新绑定。审批门禁同样会拒绝链外复核方的提权。`
            }
          } else if (firstCode === 'review-reviewer-mismatch') {
            next = '审批记录与复核回执终审块写的复核方不一致：以实际复核的模型统一两处（approve --reviewer 与回执 reviewer 行），再重新 approve。'
          } else if (firstCode === 'review-verdict-block-missing') {
            next = '回执末尾补 ```yaml 代码块（verdict: READY / p0: 0）后重新 approve；不要改正文结论。'
          } else if (firstCode === 'review-sha-mismatch') {
            next = '回执在签批后又被改过：重新 approve 绑定新 sha。'
          } else if (firstCode === 'approval-missing') {
            next = '先运行 approve 生成审批记录。'
          } else if (firstCode === 'handoff-sha-mismatch') {
            next = '确认预检的是当前 handoff，不要用排程前的旧 sha。'
          } else {
            next = '按 reasons 修复后重新 approve，再预检。'
          }
        }
        return { ...result, ok: gate_ok && rrule_check.ok, gate_ok, rrule_check, suggested_rrule, next }
      },
    })
  }

  // --- lifecycle ----------------------------------------------------------

  // Configuration first, then the ledger: pruning uses the configured retention.
  try {
    applyConfig()
  } catch (error) {
    safeWarn(ctx, 'session-relay: configuration could not be read; defaults are in effect', error)
  }
  try {
    stats.load()
  } catch (error) {
    safeWarn(ctx, 'session-relay: statistics could not be loaded', error)
  }
  scheduleBackfillTimer()
  if (persistence().mode === 'file') warnFileModeOnce(persistence().reason)

  function dispose() {
    disposed = true
    clearTimers()
    // Every engine this mount wrapped goes back to its own methods (K3.2
    // P2-5): an embedder that calls `dispose()` directly, without unloading
    // the cordis fiber, must not leave the guard running on the engine.
    const hadLive = liveInstances.size > 0
    const disposeRealms = new Set()
    for (const record of liveWraps) disposeRealms.add(record?.realm ?? 'host')
    for (const record of liveWraps) {
      try {
        record.restore()
      } catch { /* best effort */ }
    }
    liveWraps.clear()
    for (const inst of liveInstances) wrapped.delete(inst)
    liveInstances.clear()
    hostTarget = null
    lastLiveRecord = null
    compactionWrap.engine = false
    compactionWrap.engines = 0
    compactionWrap.methods = []
    compactionWrap.detail.level = null
    compactionWrap.detail.realm = null
    if (hadLive) {
      compactionWrap.detail.lostAt = now()
      compactionWrap.detail.lostReason = 'dispose'
      // `lost{dispose}` meta.realm: the common realm when every live wrap shares one realm;
      // omitted (`undefined`) when wrapped instances span multiple realms (global teardown).
      const realm = disposeRealms.size === 1 ? disposeRealms.values().next().value : undefined
      recordCompactionGuard({ state: 'lost', reason: 'dispose', realm })
    }
    try {
      stats.flush()
    } catch { /* best effort */ }
  }
  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => dispose, 'session-relay: timers and statistics')
    } catch {
      /* an inactive context owns no timers: nothing to register */
    }
  }

  // Agents that were already live before this mount (a plugin reload keeps
  // them) get the same sweep as the ones created afterwards, and the waits
  // a previous mount armed for closed quota windows are re-armed.
  try {
    const agents = typeof ctx.get === 'function' ? ctx.get('agents') : null
    if (agents && typeof agents.list === 'function') {
      for (const agent of agents.list()) resumePendingFailover(agent, 'mount')
    }
  } catch (error) {
    safeWarn(ctx, 'session-relay: failover resume sweep failed', error)
  }
  try {
    rearmQuotaResumes()
  } catch (error) {
    safeWarn(ctx, 'session-relay: quota resume re-arm failed', error)
  }

  return {
    get,
    persistence,
    saveConfig,
    resetConfig,
    resync,
    runBackfill,
    scanHandoffsNow,
    matcher,
    stats,
    backfill,
    router,
    dispose,
    dataDir,
    sessionsDir,
  }
}

function rememberTurn(map, sessionId, turn) {
  if (map.has(sessionId)) map.delete(sessionId)
  map.set(sessionId, turn)
  while (map.size > DECISION_MAP_LIMIT) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/**
 * Backward scan of `session` events from `session.seq - 1` down to `turn/start`
 * or `0` (with a safety cap of `TURN_SCAN_LIMIT` events) to inspect the turn's
 * terminal assistant message. A turn may contain many earlier decision
 * prompts; only the closing text decides whether the turn ended compliantly.
 *
 * Returns a tri-state:
 * - `true`  — the latest assistant message is exactly the completion line
 *             (`已完成，无需决策`) and carries no pending tool-call block;
 * - `false` — the turn ends with any other assistant text, or with no assistant
 *             message before `turn/start`/seq `0`;
 * - `null`  — indeterminate (`eventAt` missing or threw, `session.seq` not a
 *             non-negative safe integer, a hole in the scanned range, or hit
 *             `TURN_SCAN_LIMIT` before `turn/start`/seq 0).
 */
function turnTerminalCompliant(session, turn) {
  if (typeof session?.eventAt !== 'function') return null
  const nextSeq = session.seq
  if (!Number.isSafeInteger(nextSeq) || nextSeq < 0) return null
  if (nextSeq === 0) return false
  const start = nextSeq - 1
  const floor = Math.max(0, start - TURN_SCAN_LIMIT + 1)
  for (let seq = start; seq >= floor; seq -= 1) {
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      return null
    }
    // A hole could hide the terminal assistant message: unknown, not a verdict.
    if (!event) return null
    if (event.type === 'turn/start') return false
    if (event.type !== 'assistant/message') continue
    if (typeof event.data?.turn === 'number' && event.data.turn !== turn) continue
    const message = event.data?.message
    const blocks = Array.isArray(message?.content) ? message.content : []
    // A pending tool call is not a compliant terminal text.
    if (blocks.some(block => block?.type === 'tool-call')) return false
    return isDecisionDoneText(textOf(message))
  }
  return floor > 0 ? null : false
}

/** True when the whole normalized text is exactly the completion line. */
function isDecisionDoneText(text) {
  return String(text ?? '')
    .replace(/\s+/gu, '')
    .replace(/[。．.!！]+$/u, '')
    === DECISION_DONE_LINE
}

function grantFullAccess(ctx, agent) {
  try {
    const presets = typeof ctx.get === 'function' ? ctx.get('permissionPresets') : null
    if (!presets || typeof presets.set !== 'function') return false
    if (presets.current(agent.session) === 'danger-full-access') return true
    presets.set(agent.session, 'danger-full-access')
    return true
  } catch (error) {
    safeWarn(ctx, 'session-relay: full-access grant failed', error)
    return false
  }
}

/**
 * The permission preset a session runs with right now, or null when the host
 * has no `permissionPresets` service or cannot answer. Read-only: the guard
 * uses it to tell a lift it performs from a preset the session already has.
 */
function currentPresetOf(ctx, session) {
  try {
    const presets = typeof ctx.get === 'function' ? ctx.get('permissionPresets') : null
    return typeof presets?.current === 'function' ? presets.current(session) : null
  } catch {
    return null
  }
}

/**
 * cordis entry.
 *
 * A plugin body may hand back only a disposer or nothing: an API object makes
 * cordis fail the fiber with `TypeError: Invalid effect`. The cleanup is
 * registered through `ctx.effect` inside `mount`; the mounted API itself is
 * reached through `mount()` (tests and embedders).
 *
 * The module deliberately has no default export. The Loader unwraps a module
 * with `exports.default ?? exports`, so a default export would hide the
 * sibling `Config` / `inject` / `name` exports from it: no schema (hence no
 * volatile references and no native persistence) and no service gating.
 */
export function apply(ctx, config = {}) {
  mount(ctx, config)
}
