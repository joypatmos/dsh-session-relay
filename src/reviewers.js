/**
 * Reviewer directory: candidate catalog, provider catalog visibility and the
 * selection strategy.
 *
 * Vocabulary is deliberately strict, because the two facts are easy to
 * confuse and only one of them is observable here:
 *
 * - `catalogAvailable` — `ctx.llm.listModels(provider)` lists the model. This
 *   only proves the **model directory is registered**.
 * - `probed` — a real call proved quota, credentials and the reasoning tier.
 *   This version never does that, so `probed` is always `false`.
 *
 * No output of this module may call a candidate "available" or "verified".
 */

import { EFFORTS } from './config.js'

/** How long a provider catalog answer is reused. */
export const CATALOG_CACHE_MS = 60_000

export const SEMANTICS = 'catalog-only: listModels registration; quota, credentials and reasoning tier are NOT probed'
export const PICK_NOTE = '目录可见仅表示模型目录已登记；额度、凭据与思考档均未探测（probed=false）。'

export function normalizeEffort(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

/** Normalized candidate list of a `reviewers` config block. */
export function normalizeCandidates(config) {
  const list = Array.isArray(config?.candidates) ? config.candidates : []
  return list
    .filter(candidate => candidate && typeof candidate === 'object')
    .map(candidate => ({
      id: String(candidate.id || `${candidate.provider}/${candidate.model}`),
      provider: String(candidate.provider ?? ''),
      model: String(candidate.model ?? ''),
      label: String(candidate.label || `${candidate.provider} / ${candidate.model}`),
      enabled: candidate.enabled !== false,
    }))
}

/** Accept both `ModelInfo[]` and `{ models: ModelInfo[] }` shapes. */
export function modelEntriesOf(result) {
  if (Array.isArray(result)) return result
  if (result && Array.isArray(result.models)) return result.models
  return []
}

/** Effort ids a catalog entry declares, or null when it declares none. */
export function effortsOf(entry) {
  const efforts = entry?.reasoning?.efforts
  if (!Array.isArray(efforts) || efforts.length === 0) return null
  const ids = efforts.map(effort => (typeof effort === 'string' ? effort : effort?.id)).filter(id => typeof id === 'string')
  return ids.length > 0 ? ids : null
}

/**
 * Attribute a free-form reviewer string (from an approval record) to a
 * provider/model pair. `provider/model` is used as is; a bare model name is
 * matched against the configured candidates, and otherwise kept with an
 * unknown provider.
 */
export function resolveReviewer(reviewer, candidates) {
  if (typeof reviewer !== 'string' || reviewer.trim() === '') return null
  const text = reviewer.trim()
  const slash = text.indexOf('/')
  if (slash > 0 && slash < text.length - 1) return { provider: text.slice(0, slash), model: text.slice(slash + 1) }
  const match = normalizeCandidates({ candidates }).find(candidate => candidate.model === text || candidate.id === text)
  if (match !== undefined) return { provider: match.provider, model: match.model }
  return { provider: null, model: text }
}

/**
 * Resolve a free-form reviewer string to the candidates of the chain it can
 * name, in order:
 *
 * 1. exact candidate `id` match (`primary`, or a default `provider/model` id);
 * 2. `provider/model` split at the first `/` (provider and model compared
 *    case-insensitively), when any candidate matches that pair;
 * 3. the whole string as a bare model name (case-insensitive) — which also
 *    covers model ids that themselves contain `/`, such as
 *    `meta-llama/llama-3.3-70b` or `openrouter/meta-llama/llama-3.3-70b`.
 *
 * @param {string} text reviewer string (from an approval record or a receipt)
 * @param {object[]|object} candidates normalized/raw candidate array, or a `reviewers` config block
 * @returns {object[]} the matched candidates (empty when none match)
 */
export function parseReviewerName(text, candidates) {
  const list = Array.isArray(candidates) ? normalizeCandidates({ candidates }) : normalizeCandidates(candidates)
  const value = typeof text === 'string' ? text.trim() : ''
  if (value === '') return []
  const byId = list.filter(candidate => candidate.id === value)
  if (byId.length > 0) return byId
  const slash = value.indexOf('/')
  if (slash > 0 && slash < value.length - 1) {
    const provider = value.slice(0, slash).toLowerCase()
    const model = value.slice(slash + 1).toLowerCase()
    const byPair = list.filter(candidate => candidate.provider.toLowerCase() === provider && candidate.model.toLowerCase() === model)
    if (byPair.length > 0) return byPair
  }
  const bareModel = value.toLowerCase()
  return list.filter(candidate => candidate.model.toLowerCase() === bareModel)
}

/** Enabled chain candidates as `provider/model` joined by `、`, or `无`. */
export function enabledChainLabel(config) {
  const enabled = normalizeCandidates(config).filter(candidate => candidate.enabled).map(candidate => `${candidate.provider}/${candidate.model}`)
  return enabled.length > 0 ? enabled.join('、') : '无'
}

/**
 * Binding check of a reviewer named by an approval record (or by the receipt's
 * terminal block) against the configured chain — the rule the bootstrap gate
 * enforces.
 *
 * Matching is deliberately generous where the chain is unambiguous and
 * strict where it is not:
 *
 * - names resolve via `parseReviewerName` (exact `id`, then `provider/model`,
 *   then the whole string as model id — provider and model case-insensitive);
 * - a bare model name is on the chain when **any** matching candidate is
 *   enabled — so `k3.2-flash` is fine while at least one account of that
 *   model is enabled, and is refused once every matched account is disabled
 *   (a `provider/model` spelling only matches that provider's candidates);
 * - a chain without an enabled candidate has nothing to enforce: the result
 *   is `enforced: false` and the gate stays with its byte-binding checks
 *   (the config validator already refuses such a chain).
 *
 * @param {string} reviewer free-form reviewer string of the approval record
 * @param {object} config the `reviewers` config block
 * @returns {{ ok: boolean, enforced: boolean, reason: string, reviewer?: string, provider?: string|null, model?: string, candidate?: object }}
 */
export function checkReviewerChain(reviewer, config) {
  const candidates = normalizeCandidates(config)
  if (!candidates.some(candidate => candidate.enabled)) {
    return { ok: true, enforced: false, reason: 'no-enabled-candidate' }
  }
  const text = typeof reviewer === 'string' ? reviewer.trim() : ''
  if (text === '') return { ok: false, enforced: true, reason: 'reviewer-missing' }
  const slash = text.indexOf('/')
  const provider = slash > 0 && slash < text.length - 1 ? text.slice(0, slash) : null
  const model = provider === null ? text : text.slice(slash + 1)
  const matches = parseReviewerName(text, candidates)
  if (matches.length === 0) {
    return { ok: false, enforced: true, reason: 'reviewer-not-in-chain', reviewer: text, provider, model }
  }
  const enabledMatch = matches.find(candidate => candidate.enabled)
  if (enabledMatch === undefined) {
    return { ok: false, enforced: true, reason: 'reviewer-disabled', reviewer: text, provider, model, candidate: matches[0] }
  }
  return { ok: true, enforced: true, reason: 'reviewer-in-chain', reviewer: text, provider, model, candidate: enabledMatch }
}

export class ReviewerDirectory {
  /**
   * @param {{ listModels: (provider: string) => Promise<any>, listProviders?: () => any, now?: () => number, cacheMs?: number }} options
   */
  constructor({ listModels, listProviders, now = Date.now, cacheMs = CATALOG_CACHE_MS } = {}) {
    this.listModels = typeof listModels === 'function' ? listModels : async () => []
    this.listProviders = typeof listProviders === 'function' ? listProviders : () => []
    this.now = now
    this.cacheMs = cacheMs
    this.entries = new Map()
  }

  invalidate() {
    this.entries.clear()
  }

  _providers(config) {
    const names = new Set()
    for (const candidate of normalizeCandidates(config)) names.add(candidate.provider)
    try {
      const listed = this.listProviders()
      for (const name of Array.isArray(listed) ? listed : []) {
        const id = typeof name === 'string' ? name : name?.id ?? name?.provider
        if (typeof id === 'string') names.add(id)
      }
    } catch {
      /* provider listing is optional */
    }
    return [...names].filter(name => name.length > 0)
  }

  /**
   * Model catalogs of every candidate provider, cached per provider.
   * @returns {Promise<{ probedAt: number, providers: string[], models: Record<string, object[]>, states: Record<string, 'listed'|'error'> }>}
   */
  async catalog(config) {
    const now = this.now()
    const providers = this._providers(config)
    await Promise.all(providers.map(async provider => {
      const cached = this.entries.get(provider)
      if (cached !== undefined && now - cached.at <= this.cacheMs) return
      try {
        const result = await this.listModels(provider)
        this.entries.set(provider, { at: now, state: 'listed', models: modelEntriesOf(result) })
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

  /**
   * The cached catalog and nothing else: no provider is contacted. Returns
   * null unless every candidate provider has a fresh cached answer, so a
   * polling view never shows a stale or partial answer as current.
   */
  peek(config) {
    const now = this.now()
    const providers = [...new Set(normalizeCandidates(config).map(candidate => candidate.provider))]
    if (providers.length === 0) return null
    const models = {}
    const states = {}
    let probedAt = 0
    for (const provider of providers) {
      const cached = this.entries.get(provider)
      if (cached === undefined || now - cached.at > this.cacheMs) return null
      models[provider] = cached.models
      states[provider] = cached.state
      probedAt = Math.max(probedAt, cached.at)
    }
    return { probedAt, providers, models, states }
  }

  /**
   * Candidates annotated with what the catalog proves about them.
   * @returns {Array<object>} `catalogAvailable` is true/false when the catalog
   *   answers, null when nothing was probed; `effortSupported` is null unless
   *   the entry declares its efforts.
   */
  describe(config, catalog) {
    const effort = normalizeEffort(config?.effort)
    return normalizeCandidates(config).map(candidate => {
      const base = { ...candidate, catalogAvailable: null, catalogState: 'not-probed', efforts: null, effortSupported: null }
      if (catalog === undefined || catalog === null) return base
      const state = catalog.states?.[candidate.provider]
      if (state !== 'listed') return { ...base, catalogAvailable: false, catalogState: state === 'error' ? 'provider-error' : 'provider-unknown' }
      const entry = (catalog.models?.[candidate.provider] ?? []).find(model => model?.id === candidate.model)
      if (entry === undefined) return { ...base, catalogAvailable: false, catalogState: 'model-missing' }
      const efforts = effortsOf(entry)
      return {
        ...base,
        catalogAvailable: true,
        catalogState: 'listed',
        efforts,
        effortSupported: efforts === null ? null : efforts.includes(effort),
      }
    })
  }

  /** `relay_reviewers(action=list)` and the `/state` reviewer block. */
  async list(config) {
    const catalog = await this.catalog(config)
    return {
      ok: true,
      action: 'list',
      probed: false,
      semantics: SEMANTICS,
      strategy: config?.strategy,
      effort: normalizeEffort(config?.effort),
      enforce: config?.enforce !== false,
      probedAt: catalog.probedAt,
      providers: catalog.providers,
      candidates: this.describe(config, catalog),
    }
  }

  /**
   * Select the reviewer for the next handoff review.
   *
   * - `priority`: first enabled candidate, no catalog lookup
   *   (`catalogAvailable: null`).
   * - `first-available`: first enabled candidate whose model the provider
   *   catalog lists and whose declared efforts (when any) include the
   *   configured effort.
   */
  async pick(config) {
    const effort = normalizeEffort(config?.effort)
    const base = { probed: false, semantics: SEMANTICS, strategy: config?.strategy, effort }
    if (!EFFORTS.includes(effort)) return { ...base, ok: false, reason: 'invalid-effort', catalogAvailable: null }
    if (config?.strategy === 'priority') {
      const candidate = normalizeCandidates(config).find(item => item.enabled)
      if (candidate === undefined) return { ...base, ok: false, reason: 'no-reviewer-enabled', catalogAvailable: null }
      const view = normalizeCandidates(config).map(item => ({ ...item, catalogAvailable: null, catalogState: 'not-probed', efforts: null, effortSupported: null }))
      return {
        ...base,
        ok: true,
        candidate: view.find(item => item.enabled),
        candidates: view,
        catalogAvailable: null,
        reason: 'first-enabled-candidate-by-priority',
        note: PICK_NOTE,
      }
    }
    const catalog = await this.catalog(config)
    const view = this.describe(config, catalog)
    let effortBlocked = false
    for (const candidate of view) {
      if (!candidate.enabled) continue
      if (candidate.catalogAvailable !== true) continue
      if (candidate.effortSupported === false) {
        effortBlocked = true
        continue
      }
      return {
        ...base,
        ok: true,
        candidate,
        candidates: view,
        catalogAvailable: true,
        reason: 'first-enabled-candidate-present-in-provider-catalog',
        note: PICK_NOTE,
      }
    }
    return {
      ...base,
      ok: false,
      catalogAvailable: false,
      reason: effortBlocked ? 'effort-not-supported' : 'no-reviewer-registered',
      candidates: view,
    }
  }

  /**
   * Lines of the reviewer chain for the injected relay text: enabled
   * candidates in order with their catalog state. Disabled candidates are
   * summarized by count so the chain lists exactly the effective candidates.
   */
  chainLines(config, view) {
    const strategy = config?.strategy === 'priority' ? 'priority' : 'first-available'
    const effort = normalizeEffort(config?.effort)
    const state = candidate => {
      if (strategy === 'priority') return '未探测目录'
      if (candidate.catalogAvailable === true) return candidate.effortSupported === false ? '目录可见但不含该 effort' : '目录可见'
      if (candidate.catalogAvailable === false) return '目录不可见'
      return '未探测目录'
    }
    const enabled = view.filter(candidate => candidate.enabled)
    const disabled = view.length - enabled.length
    const lines = enabled.map((candidate, index) => `${index + 1}. ${candidate.provider}/${candidate.model}（effort=${effort}；${state(candidate)}；策略 ${strategy}）`)
    const note = `以上仅表示模型目录登记情况，未验证额度/凭据；${strategy === 'priority' ? '按固定优先级取第一个已启用候选' : '按顺序取第一个目录可见的已启用候选'}。`
    lines.push(disabled > 0 ? `${note}另有 ${disabled} 个已禁用候选未列入。` : note)
    return lines
  }
}

export default ReviewerDirectory
