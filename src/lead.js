/**
 * Lead / worker route directory.
 *
 * The relay owns three roles:
 *
 * - **lead** — the session model that decomposes, commands, verifies and
 *   closes. `lead.strategy` decides how it is picked (inherit / lock /
 *   availability / round-robin); its candidates carry a per-route effort and
 *   the order is also the failover order.
 * - **worker** — the model the lead hands the main implementation to
 *   (`subagent` with an explicit provider/model). Candidates are ordered
 *   accounts (primary, then backups) and share one effort.
 * - **reviewer** — unchanged, see `src/reviewers.js`.
 *
 * Vocabulary is deliberately strict: `catalogAvailable` only means
 * `ctx.llm.listModels(provider)` lists the model. This module never claims
 * quota, credentials or a verified reasoning tier — no request is made.
 */

import { EFFORTS, LEAD_STRATEGIES } from './config.js'
import { effortsOf, modelEntriesOf } from './reviewers.js'

/** How long a provider catalog answer is reused. */
export const CATALOG_CACHE_MS = 60_000

export const ROUTE_NOTE = '目录可见仅表示模型目录已登记；额度、凭据与思考档均未探测（probed=false）。'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Same normalization as the reviewer directory. */
export function normalizeRoutes(config) {
  const list = Array.isArray(config?.candidates) ? config.candidates : []
  const fallbackEffort = typeof config?.effort === 'string' ? config.effort.trim().toLowerCase() : ''
  return list
    .filter(candidate => isObject(candidate))
    .map(candidate => ({
      id: String(candidate.id || `${candidate.provider}/${candidate.model}`),
      provider: String(candidate.provider ?? ''),
      model: String(candidate.model ?? ''),
      label: String(candidate.label || `${candidate.provider} / ${candidate.model}`),
      effort: typeof candidate.effort === 'string' ? candidate.effort.trim().toLowerCase() : fallbackEffort,
      enabled: candidate.enabled !== false,
    }))
}

/** Enabled routes in configured order. */
export function enabledRoutes(config) {
  return normalizeRoutes(config).filter(route => route.enabled)
}

/** `A`, `B`, `C` … for the first eight routes; the index afterwards. */
export function priorityOf(index) {
  return index >= 0 && index < 26 ? String.fromCharCode(65 + index) : String(index + 1)
}

/**
 * The routes `relay_route` may select. `lock` pins the lead to the first
 * enabled candidate; every other strategy allows the whole enabled chain
 * (failover still walks it in order).
 */
export function selectableRoutes(config) {
  const routes = enabledRoutes(config)
  return config?.strategy === 'lock' ? routes.slice(0, 1) : routes
}

export function routeMatches(route, current) {
  return route !== null
    && current !== null
    && typeof current === 'object'
    && route.provider === current.provider
    && route.model === current.model
}

export class RouteDirectory {
  /**
   * @param {{ listModels: (provider: string) => Promise<any>, now?: () => number, cacheMs?: number }} options
   */
  constructor({ listModels, now = Date.now, cacheMs = CATALOG_CACHE_MS } = {}) {
    this.listModels = typeof listModels === 'function' ? listModels : async () => []
    this.now = now
    this.cacheMs = cacheMs
    this.entries = new Map()
  }

  invalidate() {
    this.entries.clear()
  }

  /**
   * Model catalogs of the candidate providers only (a lead chain must not
   * probe unrelated providers), cached per provider.
   * @returns {Promise<{ probedAt: number, providers: string[], models: Record<string, object[]>, states: Record<string, 'listed'|'error'> }>}
   */
  async catalog(routes) {
    const now = this.now()
    const providers = [...new Set(routes.map(route => route.provider))].filter(provider => provider !== '')
    await Promise.all(providers.map(async provider => {
      const cached = this.entries.get(provider)
      if (cached !== undefined && now - cached.at <= this.cacheMs) return
      try {
        this.entries.set(provider, { at: now, state: 'listed', models: modelEntriesOf(await this.listModels(provider)) })
      } catch {
        // The raw message stays in the host log; callers only learn that the
        // catalog could not be read.
        this.entries.set(provider, { at: now, state: 'error', models: [] })
      }
    }))
    const models = {}
    const states = {}
    for (const provider of providers) {
      const entry = this.entries.get(provider)
      models[provider] = entry?.models ?? []
      states[provider] = entry?.state ?? 'error'
    }
    return { probedAt: now, providers, models, states }
  }

  /** Candidates annotated with what the catalog proves about them. */
  describe(config, catalog) {
    return normalizeRoutes(config).map(route => {
      const base = { ...route, catalogAvailable: null, catalogState: 'not-probed', efforts: null, effortSupported: null }
      if (catalog === undefined || catalog === null) return base
      const state = catalog.states?.[route.provider]
      if (state !== 'listed') return { ...base, catalogAvailable: false, catalogState: state === 'error' ? 'provider-error' : 'provider-unknown' }
      const entry = (catalog.models?.[route.provider] ?? []).find(model => model?.id === route.model)
      if (entry === undefined) return { ...base, catalogAvailable: false, catalogState: 'model-missing' }
      const efforts = effortsOf(entry)
      return {
        ...base,
        catalogAvailable: true,
        catalogState: 'listed',
        efforts,
        effortSupported: efforts === null ? null : efforts.includes(route.effort),
      }
    })
  }

  /** First enabled route whose catalog entry is visible and accepts its effort. */
  firstAvailable(view) {
    for (const route of view) {
      if (!route.enabled) continue
      if (route.catalogAvailable !== true) continue
      if (route.effortSupported === false) continue
      return route
    }
    return null
  }

  /**
   * Pick the lead route for a matched session.
   *
   * - `inherit`: no selection (`candidate: null`); the caller leaves the
   *   session model alone.
   * - `lock`: first enabled candidate, no catalog lookup.
   * - `availability`: first enabled candidate the provider catalog lists.
   * - `round-robin`: rotate the starting candidate across sessions, then walk
   *   forward (wrapping) to the first catalog-visible one.
   *
   * `skip(route)` names the routes the caller knows to be closed (a quota
   * window this mount is waiting on). They are left out before any strategy
   * picks — `lock` included — and listed in `skipped` as `provider/model`, in
   * configured order; `candidates` still describes every configured route.
   * When no enabled candidate is left the answer is `ok: false` with
   * `all-lead-candidates-closed`; otherwise each strategy keeps its own
   * reason, and round-robin takes the rotation modulo what is left.
   */
  async selectLead(config, { rotation = 0, skip } = {}) {
    const strategy = LEAD_STRATEGIES.includes(config?.strategy) ? config.strategy : 'inherit'
    const routes = normalizeRoutes(config)
    const skipRoute = typeof skip === 'function' ? skip : () => false
    /**
     * The closed routes, read once per pick so that `skipped` and the pick
     * agree: a window may reopen or close while the catalog is being listed,
     * and a route the pick chose must never be listed as skipped (K3 R1 P1-2).
     */
    const snapshot = () => {
      const skipped = routes.filter(route => route.enabled && skipRoute(route) === true).map(route => `${route.provider}/${route.model}`)
      return { skipped, open: route => route.enabled && !skipped.includes(`${route.provider}/${route.model}`) }
    }
    const base = skipped => ({ ok: false, strategy, probed: false, semantics: ROUTE_NOTE, candidate: null, candidates: routes, catalogAvailable: null, reason: '', skipped })
    if (strategy === 'inherit') {
      return { ...base([]), ok: true, reason: 'inherit-keeps-the-session-route' }
    }
    if (routes.length === 0) return { ...base([]), reason: 'no-lead-candidate' }
    if (strategy === 'lock') {
      // No catalog read: the closed routes are read right here.
      const { skipped, open } = snapshot()
      const candidate = routes.find(open) ?? null
      return candidate === null
        ? { ...base(skipped), reason: skipped.length > 0 ? 'all-lead-candidates-closed' : 'no-lead-enabled' }
        : { ...base(skipped), ok: true, candidate, reason: 'locked-to-first-enabled-candidate' }
    }
    // The catalog still covers every enabled route, so `candidates` carries
    // the facts of the closed ones too; only the pick leaves them out — and
    // the closed set is taken once the catalog has answered, so a route that
    // reopened meanwhile is picked, not reported as skipped.
    const catalog = await this.catalog(routes.filter(route => route.enabled))
    const view = this.describe(config, catalog)
    const { skipped, open } = snapshot()
    const remaining = view.filter(open)
    if (remaining.length === 0) {
      return { ...base(skipped), candidates: view, catalogAvailable: false, reason: 'all-lead-candidates-closed' }
    }
    if (strategy === 'availability') {
      const candidate = this.firstAvailable(remaining)
      return candidate === null
        ? { ...base(skipped), candidates: view, catalogAvailable: false, reason: 'no-lead-present-in-provider-catalog' }
        : { ...base(skipped), ok: true, candidate, candidates: view, catalogAvailable: true, reason: 'first-enabled-candidate-present-in-provider-catalog' }
    }
    // round-robin: start at the rotating index and wrap to the first visible one.
    const start = Number.isInteger(rotation) && rotation >= 0 ? rotation % remaining.length : 0
    const ordered = [...remaining.slice(start), ...remaining.slice(0, start)]
    const candidate = this.firstAvailable(ordered)
    return candidate === null
      ? { ...base(skipped), candidates: view, catalogAvailable: false, reason: 'no-lead-present-in-provider-catalog' }
      : { ...base(skipped), ok: true, candidate, candidates: view, catalogAvailable: true, reason: `round-robin-from-index-${start}` }
  }

  /**
   * Pick the worker account for the next implementation subagent: first
   * enabled candidate the provider catalog lists and whose declared efforts
   * (when any) include the configured effort.
   */
  async pickWorker(config) {
    const effort = typeof config?.effort === 'string' ? config.effort.trim().toLowerCase() : ''
    const base = { ok: false, strategy: 'availability', probed: false, semantics: ROUTE_NOTE, effort, candidate: null, candidates: [], catalogAvailable: null, reason: '' }
    if (config?.enabled !== true) return { ...base, reason: 'worker-disabled' }
    if (!EFFORTS.includes(effort)) return { ...base, reason: 'invalid-effort' }
    const routes = normalizeRoutes(config)
    if (routes.length === 0) return { ...base, reason: 'no-worker-candidate' }
    const catalog = await this.catalog(routes.filter(route => route.enabled))
    const view = this.describe({ ...config, effort }, catalog)
    const candidate = this.firstAvailable(view)
    if (candidate !== null) {
      return { ...base, ok: true, candidate, candidates: view, catalogAvailable: true, reason: 'first-enabled-candidate-present-in-provider-catalog' }
    }
    const effortBlocked = view.some(route => route.enabled && route.catalogAvailable === true && route.effortSupported === false)
    return { ...base, candidates: view, catalogAvailable: false, reason: effortBlocked ? 'effort-not-supported' : 'no-worker-present-in-provider-catalog' }
  }
}

export default RouteDirectory
