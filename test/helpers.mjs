/**
 * Shared fixtures and fakes of the test-suite (node:test).
 *
 * Everything here is fictional and self-contained: temporary DSH homes under
 * the OS temp directory, fake cordis contexts, and session logs encoded at
 * test time with `zstdCompressSync`. Nothing touches a real `$DSH_HOME` —
 * mount the plugin through `mountPlugin()`, which always uses a temp home.
 *
 * The fakes mirror the contracts of DSH 0.2.2-rc.5 that the plugin relies on:
 *
 * - `agent/pre-step` / `agent/request-error` are waterfall events whose
 *   listener receives `(payload, next)`;
 * - `ctx.inject(deps, callback)` runs the callback only once every service
 *   exists, with the services as properties of the scope it passes;
 * - `ctx.effect(fn)` runs `fn` at once and keeps its return value as the
 *   disposer of the effect.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'

import { mount } from '../index.js'
import { defaultConfig } from '../src/config.js'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const FIXTURES = join(ROOT, 'test', 'fixtures')
export const PROJECT_ID = 'demo-project'

/** One temp root per test process, removed when the process exits. */
export const TEMP_ROOT = mkdtempSync(join(tmpdir(), 'dsh-session-relay-test-'))
process.on('exit', () => {
  try {
    rmSync(TEMP_ROOT, { recursive: true, force: true })
  } catch {
    /* a leftover temp directory is harmless */
  }
})

export function tempHome(label = 'home') {
  return mkdtempSync(join(TEMP_ROOT, `${label}-`))
}

export function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * Lay out a fictional relay project: `project.yaml` with the marker id and a
 * handoff plus a bound approval record (and, by default, the reviewer receipt
 * that record binds).
 *
 * `bound: false` writes the legacy unbound record (sha + reviewer + verdict
 * only) that 0.3.0 no longer auto-grants.
 *
 * @returns {string} sha256 of the handoff document.
 */
export function prepareProject(root, {
  projectId = PROJECT_ID,
  file = 'docs/relay/HANDOFF.md',
  approve = true,
  reviewer = 'kimi-a/k3.1-pro',
  bound = true,
} = {}) {
  mkdirSync(join(root, dirname(file)), { recursive: true })
  writeFileSync(join(root, 'project.yaml'), `project:\n  id: ${projectId}\n`)
  const handoff = '# handoff (fixture)\n\n> **旧会话**：`session-fixture-old`（lead）\n\n## 11. 复核结果\n\nrelay_status: CONTINUE\n'
  writeFileSync(join(root, file), handoff)
  const digest = sha256(handoff)
  if (approve) {
    writeApproval(root, file, bound ? boundApproval(root, file, { handoffSha: digest, reviewer }) : { handoff_sha256: digest, reviewer, verdict: 'READY' })
  }
  return digest
}

export function writeApproval(root, file, record) {
  writeFileSync(join(root, `${file}.approval.json`), JSON.stringify(record, null, 2))
}

/** A reviewer receipt; the last fenced block is the machine-readable verdict. */
export function reviewReceipt({ handoffSha, verdict = 'READY', p0 = 0, rounds = [] } = {}) {
  const history = rounds.map((round, index) => `- 轮 ${index + 1}：verdict: ${round.verdict}，p0: ${round.p0}`).join('\n')
  return `# K3.1 Pro review (fixture)\n\n- 被审 handoff sha256：\`${handoffSha}\`\n- 复核方：kimi-a/k3.1-pro（只读）\n`
    + (history === '' ? '' : `\n## 轮次\n\n${history}\n`)
    + `\n## 结论\n\n\`\`\`yaml\nverdict: ${verdict}\np0: ${p0}\n\`\`\`\n`
}

/** Write the receipt beside the handoff; returns its workspace-relative path and sha. */
export function writeReviewFile(root, file, { handoffSha, verdict = 'READY', p0 = 0, rounds = [], name } = {}) {
  const reviewFile = name ?? `${file.replace(/\.md$/i, '')}_K3_REVIEW.md`
  const text = reviewReceipt({ handoffSha, verdict, p0, rounds })
  mkdirSync(join(root, dirname(reviewFile)), { recursive: true })
  writeFileSync(join(root, reviewFile), text)
  return { file: reviewFile, sha256: sha256(text), text }
}

/**
 * Build the bound approval record of this version: sha + verdict + reviewer
 * plus the receipt binding. `reviewFile` / `reviewSha256` bypass the helper
 * when a test needs a mismatching or foreign receipt.
 */
export function boundApproval(root, file, {
  handoffSha,
  reviewer = 'kimi-a/k3.1-pro',
  verdict = 'READY',
  reviewVerdict = verdict,
  p0 = 0,
  rounds = [],
  reviewFile,
  reviewSha256,
  schema = 'session-relay-approval/v2',
  extra = {},
} = {}) {
  const review = reviewFile !== undefined && reviewSha256 !== undefined
    ? { file: reviewFile, sha256: reviewSha256 }
    : writeReviewFile(root, file, { handoffSha, verdict: reviewVerdict, p0, rounds })
  return {
    schema,
    policy: 'v1.1.0',
    relay_id: 'relay-fixture-0001',
    handoff: file,
    handoff_sha256: handoffSha,
    relay_status: 'CONTINUE',
    reviewer,
    verdict,
    review_file: review.file,
    review_sha256: review.sha256,
    approved_at: '2026-12-10 08:10:03',
    approved_by: 'session-fixture-old',
    ...extra,
  }
}

/** A bootstrap prompt as the project's relay tool prints it. */
export function bootstrapText(digest, file = 'docs/relay/HANDOFF.md') {
  return `[DSH-RELAY-BOOTSTRAP]\n交接文件：${file}\nhandoff sha256：${digest}\n`
}

/**
 * The same bootstrap as a lead writes it when it composes the delivery by
 * hand (the shape of the 0.7.3 online session 283997e5): the marker with the
 * brackets dropped, a relay id inside, the handoff bound by sha.
 */
export function bootstrapTextBracketless(digest, file = 'docs/relay/HANDOFF.md', relayId = 'relay-fixture-0001') {
  return `【DSH RELAY BOOTSTRAP · ${relayId}】你是接力会话的新 lead（唯一 owner）。\n\n**唯一入口**：先完整读取 \`${file}\`（sha256 \`${digest}\`，16,120 B；K3.1 Pro 复核 READY/P0=0；审批记录 \`${file}.approval.json\`）。`
}

// --- plugin mounting -------------------------------------------------------

/**
 * Mount the plugin on a fake context inside a fresh temporary home.
 * `schemaAvailable` defaults to false, so the deterministic file mode is used
 * unless a test asks for the native (volatile-reference) path explicitly.
 */
export function mountPlugin(ctx, config = {}, options = {}) {
  const home = options.home ?? tempHome('home')
  return mount(ctx, config, { schemaAvailable: false, ...options, home })
}

/**
 * Deterministic `setTimeout` / `clearTimeout` for the quota-resume tests:
 * nothing fires by itself, `advance(ms)` runs what has come due, in order.
 * Pass as `options.setTimeout` / `options.clearTimeout` of `mountPlugin`.
 */
export function fakeTimers() {
  let seq = 0
  const pending = new Map()
  const api = {
    pending,
    setTimeout(fn, ms) {
      const timer = { id: ++seq, unref() {} }
      pending.set(timer.id, { timer, fn, left: Math.max(0, Number(ms) || 0) })
      return timer
    },
    clearTimeout(timer) {
      pending.delete(timer?.id)
    },
    size() {
      return pending.size
    },
    async advance(ms) {
      for (const entry of pending.values()) entry.left -= ms
      for (const [id, entry] of [...pending.entries()]) {
        if (entry.left > 0) continue
        pending.delete(id)
        await entry.fn()
      }
    },
  }
  return api
}

/** A workspace rule of kind `path` with a stable id. */
export function pathRule(path, extra = {}) {
  return { id: 'demo', match: 'path', path, label: 'Demo', ...extra }
}

/** One project-marker rule for the fixture project (`PROJECT_ID`). */
export function projectIdRule(projectId = PROJECT_ID, extra = {}) {
  return { id: 'legacy-project', match: 'project-id', projectId, label: projectId, ...extra }
}

/** The default configuration with one `path` workspace rule for `root`. */
export function demoConfig(root, extra = {}) {
  return { ...defaultConfig(), workspaces: [pathRule(root)], ...extra }
}

/**
 * Write the host-side full-access authorization file of a temp home.
 * `paths` are passed through verbatim; `raw` replaces the whole body for
 * malformed-file tests. Mode 0600 is the documented shape.
 */
export function writeFullAccess(home, paths = [], options = {}) {
  const dir = join(home, 'session-relay')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'full-access.json')
  const body = options.raw ?? JSON.stringify({ version: 1, ...(options.version !== undefined ? { version: options.version } : {}), paths })
  writeFileSync(file, body, { mode: options.mode ?? 0o600 })
  chmodSync(file, options.mode ?? 0o600)
  return file
}

/** A manually advanced clock, for everything that has a TTL or a retention. */
export function clock(start = Date.now()) {
  const state = { now: start }
  return {
    fn: () => state.now,
    tick(ms) {
      state.now += ms
      return state.now
    },
    set(time) {
      state.now = time
      return state.now
    },
    get now() {
      return state.now
    },
  }
}

/** Run `fn` with one environment variable replaced; always restored. */
export function withEnv(name, value, fn) {
  const previous = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  try {
    return fn()
  } finally {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  }
}

// --- fake cordis context ---------------------------------------------------

/**
 * Fake cordis context. Records listeners, tools, effects and the scopes the
 * plugin injects; `services.webServer` is handed to `ctx.inject(['webServer'])`
 * and `services.compaction` (the `compaction` option) to the no-compaction
 * guard's `ctx.inject(['compaction'])`.
 *
 * `pressure` is a token count, or a function `(session) => number|null` for
 * per-session or unknown pressure (`ctx.tokenMeter.contextPressure()`, the
 * last prompt's figure); `measure` is the same shape for
 * `ctx.tokenMeter.measure(session, header).totalTokens` — what DSH's
 * compaction actually compares — and defaults to `pressure` so the two agree
 * unless a test drives them apart (the K3-flash R2 P1-1 regression). `models` maps a provider to what
 * `ctx.llm.listModels()` answers (an unlisted provider throws like a missing
 * adapter). `modelInfo` maps `provider/model` to what `ctx.llm.resolveModelInfo()`
 * answers — `{ contextWindow, defaultMaxTokens }`, the inputs of the
 * no-compaction guard's threshold arithmetic and of the budget-aware relay
 * line; an unmapped route answers the fake `contextWindow` with a 65,536
 * reservation, so a test's pressure and its model capacity agree.
 */
export function makeCtx(options = {}) {
  const {
    pressure = 100_000,
    measure = undefined,
    contextWindow = 1_048_576,
    models = {},
    modelInfo: modelInfoMap = {},
    providers = [],
    entry,
    editor,
    preset = 'workspace-write',
    grantFails = false,
    webServer,
    compaction,
    agents,
    /** Awaited inside `listModels`: lets a test move the clock while the catalog is being read. */
    onListModels = null,
  } = options
  const listeners = new Map()
  const listenerDisposers = []
  const tools = new Map()
  const effects = []
  const injected = []
  const injects = []
  const calls = { fullAccess: 0, listModels: [], warnings: [], errors: [], selects: [], follows: [], preset, presets: new Map(), listModelsCalls: 0 }
  // The host keeps one permission preset per session. `calls.preset` stays
  // what it always was — the initial value, then the last one that was set —
  // and `calls.presets` is the per-session truth `current()` answers from.
  const initialPreset = preset
  const ctx = {
    logger: {
      info() {},
      debug() {},
      warn(message, error) {
        calls.warnings.push(`${String(message)}${error === undefined ? '' : ` ${error instanceof Error ? error.message : String(error)}`}`)
      },
      error(message) {
        calls.errors.push(String(message))
      },
    },
    on(event, handler, options) {
      const list = listeners.get(event) ?? []
      // Accept (and honor, like cordis 4.2.0) `prepend` shorthand or `{ prepend: true }`.
      if (options === true || options?.prepend === true) list.unshift(handler)
      else list.push(handler)
      listeners.set(event, list)
      // Like cordis `ctx.on` (a fiber effect): runEffects()/disposal unregisters the
      // listener. Kept in their own list so `made.effects` still reflects only the
      // plugin's own `ctx.effect` calls.
      const off = () => {
        const index = list.indexOf(handler)
        if (index !== -1) list.splice(index, 1)
      }
      listenerDisposers.push(off)
      return off
    },
    effect(fn, label) {
      const dispose = fn()
      effects.push({ label, dispose })
      return () => {}
    },
    inject(deps, callback) {
      if (typeof deps === 'function') return () => {}
      const record = { names: Array.isArray(deps) ? deps : [deps], callback, scope: null }
      injects.push(record)
      runInject(record)
      return () => {}
    },
    services: { webServer, compaction },
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
      },
    },
    tokenMeter: {
      contextPressure(session) {
        if (typeof pressure === 'function') {
          const value = pressure(session)
          return value === null || value === undefined ? {} : { pressureTokens: value, contextWindow }
        }
        return pressure === null || pressure === undefined ? {} : { pressureTokens: pressure, contextWindow }
      },
      measure(session, _header) {
        const source = measure === undefined ? pressure : measure
        const value = typeof source === 'function' ? source(session) : source
        return { totalTokens: value === null || value === undefined ? 0 : value, surfaceTokens: 0, nodes: [] }
      },
    },
    llm: {
      async listModels(provider) {
        calls.listModels.push(provider)
        calls.listModelsCalls += 1
        if (typeof onListModels === 'function') await onListModels(provider)
        if (models[provider] === undefined) throw new Error(`no adapter for ${provider}`)
        return models[provider]
      },
      listProviders() {
        return providers
      },
      async resolveModelInfo(provider, model) {
        const entry = modelInfoMap[`${provider}/${model}`]
        const shape = entry ?? { contextWindow, defaultMaxTokens: 65_536 }
        return { context: { contextWindow: shape.contextWindow }, defaultMaxTokens: shape.defaultMaxTokens }
      },
    },
    get(name) {
      if (name === 'permissionPresets') {
        return {
          current: (session) => calls.presets.get(session?.id) ?? initialPreset,
          set(session, next) {
            if (grantFails) throw new Error('preset service rejected the switch')
            calls.fullAccess += 1
            calls.selects.push(next)
            calls.preset = next
            calls.presets.set(session?.id, next)
          },
        }
      }
      if (name === 'configEditor') return editor
      // The live agent registry, when a test mounts with already-live agents.
      if (name === 'agents') return agents
      // `ctx.get('compaction', false)` / `ctx.get('agentPresets', false)` (no strict flag semantics needed in the fake).
      if (name === 'compaction') return ctx.services.compaction
      if (name === 'agentPresets') return ctx.services.agentPresets
      return undefined
    },
    fiber: entry === undefined ? undefined : { entry },
  }

  /** Like cordis: the callback runs only once every injected service exists. */
  function runInject(record) {
    if (record.names.some(name => ctx.services[name] === undefined)) return false
    const scope = {
      effect(fn) {
        const dispose = fn()
        effects.push({ label: 'inject', dispose, scope })
        return () => {}
      },
    }
    for (const name of record.names) scope[name] = ctx.services[name]
    record.scope = scope
    const dispose = record.callback(scope)
    record.dispose = typeof dispose === 'function' ? dispose : null
    injected.push({ names: record.names, scope })
    return true
  }

  return {
    ctx,
    listeners,
    tools,
    effects,
    injected,
    injects,
    calls,
    /** Deliver a service that appeared after the plugin mounted. */
    flushInjects() {
      for (const record of injects) if (record.scope === null) runInject(record)
    },
    /** Run every disposer registered through `ctx.effect` and `ctx.on`, newest first. */
    async runEffects() {
      for (const dispose of listenerDisposers.splice(0).reverse()) dispose()
      for (const effect of [...effects].reverse()) await effect.dispose?.()
    },
  }
}

/**
 * Fake `webServer` service: `register()` keeps the route and hands back its
 * disposer, `getOrigin()` answers once an origin is known and throws before.
 */
export function fakeWebServer({ origin = null } = {}) {
  const routes = []
  const server = {
    routes,
    origin,
    getOrigin() {
      if (server.origin === null) throw new Error('the web server is not bound yet')
      return server.origin
    },
    register(route) {
      if (routes.some(existing => existing.kind === route.kind && existing.path === route.path)) {
        throw new Error(`duplicate route: ${route.kind} ${route.path}`)
      }
      const registered = { ...route, disposed: false }
      routes.push(registered)
      return () => {
        registered.disposed = true
        const index = routes.indexOf(registered)
        if (index !== -1) routes.splice(index, 1)
      }
    },
    /** Dispatch the way the web server matches: exact, then longest prefix. */
    async dispatch(req, res) {
      const hits = routes.filter(route => route.kind === 'prefix' && String(req.url ?? '').startsWith(route.path))
      if (hits.length === 0) return false
      await hits.sort((a, b) => b.path.length - a.path.length)[0].handler(req, res)
      return true
    },
  }
  return server
}

// --- fake agent ------------------------------------------------------------

/**
 * Fake `Inbox` of DSH 0.2.2-rc.5: the two pending lists plus the structural
 * mutations the plugin may use. `removals` records every `remove()` answer.
 */
export function fakeInbox({ nextTurn = [], nextStep = [] } = {}) {
  const state = { 'next-turn': [...nextTurn], 'next-step': [...nextStep] }
  const removals = []
  const inbox = {
    state,
    removals,
    get nextTurn() {
      return state['next-turn']
    },
    get nextStep() {
      return state['next-step']
    },
    get hasPending() {
      return state['next-turn'].length > 0 || state['next-step'].length > 0
    },
    remove(messageId) {
      for (const target of ['next-step', 'next-turn']) {
        const index = state[target].findIndex(message => message?.id === messageId)
        if (index === -1) continue
        state[target].splice(index, 1)
        removals.push(messageId)
        return true
      }
      removals.push(messageId)
      return false
    },
    splice(target, start, deleteCount, inserted) {
      return state[target].splice(start, deleteCount, ...inserted)
    },
    append(target, message) {
      state[target].push(message)
    },
    prepend(target, message) {
      state[target].unshift(message)
    },
    replace(messageId, newMessage) {
      for (const target of ['next-step', 'next-turn']) {
        const index = state[target].findIndex(message => message?.id === messageId)
        if (index === -1) continue
        state[target][index] = newMessage
        return true
      }
      return false
    },
    clear() {
      state['next-step'].length = 0
      state['next-turn'].length = 0
    },
  }
  return inbox
}

/**
 * Fake agent bound to one session. `surface` holds session-log events; `events` appends extra events (e.g. tool/call, turn/start)
 * that are in the log but not on the surface — the shape of a range a compaction shadowed.
 * Like DSH's log, an event sits at its own `seq` when it carries a non-negative integer one (a surface event with `seq: 12` is read
 * back by `eventAt(12)`, never by `eventAt(0)`); without one it takes the next free seq. `seq` overrides the log length.
 * The fake session reads its log like DSH `Session`: `readEvents(from, to)` (async) and `snapshotEvents(from, to)` answer every
 * logged event of the half-open seq range `[from, to)`, on the surface or not; `surface.nodes` lists the seqs `surface` put there.
 * `idle` is the promise `whenIdle()` answers (a host that exposes it); `inbox` is a fake `Inbox` (see `fakeInbox`), omitted unless given.
 */
export function makeAgent({ cwd, surface = [], events: extraEvents, seq, steer, selected, header = {}, id = 'session-fixture-1', createdAt, idle, inbox, requestHeader: request = undefined, ctx } = {}) {
  const eventMap = new Map()
  const surfaceNodes = []
  let nextSeq = 0
  /** Where an event sits in the log: its own seq when valid, else the next free one. */
  const seqOf = event => (typeof event?.seq === 'number' && Number.isInteger(event.seq) && event.seq >= 0 ? event.seq : nextSeq)
  const log = (event) => {
    const eventSeq = seqOf(event)
    eventMap.set(eventSeq, event)
    nextSeq = Math.max(nextSeq, eventSeq + 1)
    return eventSeq
  }
  surface.forEach((event) => {
    surfaceNodes.push(log(event))
  })
  if (Array.isArray(extraEvents)) {
    extraEvents.forEach(event => log(event))
  }
  const selections = selected ? [...selected] : []
  const followups = []
  const steers = []
  /** How many `selections` entries are the seed, not a selection made for the agent. */
  const seeded = selections.length
  /** Every logged event with `seq` in `[from, to)`, oldest first — on the surface or not. */
  const logEventsIn = (from, to) => [...eventMap.entries()]
    .filter(([seq]) => seq >= from && seq < to)
    .sort((a, b) => a[0] - b[0])
    .map(([, event]) => event)
  const session = {
    id,
    seq: seq ?? nextSeq,
    header: { cwd, ...(createdAt === undefined ? {} : { createdAt }), ...header },
    /**
     * The durable routed request, as DSH's `Session.requestHeader()`: the
     * last selection's provider/model as a `config`. `request` (an `EpochHeader`)
     * replaces it outright — its `config.maxTokens` is a reserved output.
     */
    requestHeader() {
      if (request !== undefined) return typeof request === 'function' ? request() : request
      const route = selections.at(-1) ?? { provider: 'ollama', model: 'deepseek-v4.1-flash:1017' }
      return { config: { ...route } }
    },
    surface: { nodes: surfaceNodes },
    eventAt(index) {
      return eventMap.get(index)
    },
    /** The host's recommended async read of a half-open seq range (DSH `Session.readEvents`). */
    async readEvents(from = 0, to = session.seq) {
      return logEventsIn(from, to)
    },
    /** Its deprecated synchronous twin (DSH `Session.snapshotEvents`). */
    snapshotEvents(from = 0, to = session.seq) {
      return logEventsIn(from, to)
    },
    pushEvent(event) {
      const eventSeq = typeof event?.seq === 'number' && Number.isInteger(event.seq) ? event.seq : session.seq
      eventMap.set(eventSeq, event)
      if (eventSeq >= session.seq) session.seq = eventSeq + 1
      return eventSeq
    },
  }
  const agent = {
    session,
    model: {
      select(selection) {
        selections.push(selection)
      },
      current() {
        return selections[selections.length - 1] ?? { provider: 'ollama', model: 'deepseek-v4.1-flash:1017', reasoningEffort: 'high' }
      },
    },
    followup(message) {
      followups.push(message)
    },
    selections,
    followups,
    steers,
    seeded,
  }
  if (steer === null) {
    // Deliberately absent: tests an agent without a steer method.
  } else if (typeof steer === 'function') {
    agent.steer = steer
  } else {
    agent.steer = (message) => {
      steers.push(message)
    }
  }
  if (idle !== undefined && idle !== null) {
    // A host that exposes `whenIdle()`: the promise settles when the test says so.
    agent.whenIdle = () => idle
    agent.status = 'idle'
  }
  if (inbox !== undefined && inbox !== null) agent.inbox = inbox
  if (ctx !== undefined) agent.ctx = ctx
  return agent
}

export function message(text, sourceKind = 'user', id) {
  return { ...(id === undefined ? {} : { id }), role: 'user', content: [{ type: 'text', text }], source: { kind: sourceKind } }
}

/** DSH's schedule reminder framing (single or batch). */
export function scheduleMessage(prompt, { batch = false } = {}) {
  const framed = batch
    ? `[SCHEDULE REMINDER BATCH]\nThis is a scheduled message from the user\nreminders_json: ${JSON.stringify([{ schedule_id: 'schedule-fixture', occurrence_at: '2026-12-01T09:00:00+08:00', reminder_prompt: prompt }])}`
    : `[SCHEDULE REMINDER]\nThis is a scheduled message from the user\nschedule_id_json: "schedule-fixture"\noccurrence_at: "2026-12-01T09:00:00+08:00"\nreminder_prompt_json: ${JSON.stringify(prompt)}`
  return message(framed, 'schedule')
}

export const enter = messages => ({ kind: 'enter', messages })

/**
 * Run all listeners registered for `event` as a cordis-style waterfall in
 * their stored order (prepend-aware `on()` puts prepended hooks first). Inner
 * listeners receive `next` as `() => dispatch()`; when none is left, the
 * terminal `next` runs (or `undefined` is returned).
 */
export function dispatchListeners(made, event, payload, next) {
  const handlers = (made.listeners.get(event) ?? []).slice()
  assert.ok(handlers.length > 0, `the plugin registered ${event}`)
  let index = 0
  const dispatch = () => {
    const handler = handlers[index++]
    if (!handler) return next ? next() : undefined
    return handler(payload, dispatch)
  }
  return dispatch()
}

/** Run the plugin's `agent/pre-step` waterfall the way the loop does. */
export async function preStep(made, { agent, messages = [], turn = 1, step = 1, next, ...rest } = {}) {
  return dispatchListeners(made, 'agent/pre-step', { agent, messages, turn, step, ...rest }, next ?? (async () => enter(messages)))
}

/** Run the plugin's `agent/turn-stopping` listener the way the loop does. */
export async function turnStopping(made, { agent, turn = 1, signal } = {}) {
  return dispatchListeners(made, 'agent/turn-stopping', { agent, turn, signal })
}

/**
 * Run the plugin's `agent/request-error` waterfall the way the loop does.
 * The defaults are those of a failure on route A; an explicit `undefined` in
 * `payload` is passed through untouched.
 */
export async function requestError(made, { next, ...payload } = {}) {
  const body = { turn: 1, step: 1, provider: 'ollama', failure: { code: 'QUOTA', message: 'quota exhausted' }, ...payload }
  return dispatchListeners(made, 'agent/request-error', body, next ?? (async () => undefined))
}

/** The `user/message` session-log event DSH writes for an admitted message. */
export function logEventOf(messageObject, { seq, time }) {
  return { type: 'user/message', seq, time, data: JSON.parse(JSON.stringify(messageObject)) }
}

// --- session-log fixtures --------------------------------------------------

export const FIXTURE_CWD = '/workspace-root/demo-project'
export const FIXTURE_T0 = 1_765_000_000_000

/** First line of a DSH v4 session log. */
export function sessionHeader({ id, cwd = FIXTURE_CWD, createdAt = FIXTURE_T0, extra = {} } = {}) {
  return { type: 'session', version: 4, id, createdAt, cwd, isSeeded: false, delegationDepth: 0, ...extra }
}

/** A `user/message` event. */
export function userEvent({ seq, time, id, sourceKind = 'user', text = 'hello', extra = {} }) {
  return { type: 'user/message', seq, time, data: { ...(id === undefined ? {} : { id }), role: 'user', content: [{ type: 'text', text }], source: { kind: sourceKind }, ...extra } }
}

/** Any other (activity-only) event. */
export function otherEvent({ seq, time, type = 'assistant/message' }) {
  return { type, seq, time, data: { turn: 1, step: 1 } }
}

export function toLines(events) {
  return events.map(event => `${JSON.stringify(event)}\n`)
}

/**
 * Encode JSONL lines into concatenated zstd frames.
 * @param {string[]} lines
 * @param {'single'|'per-line'|number} frames frame count, or one frame per line
 */
export function encodeLog(lines, frames = 'per-line') {
  const groups = []
  if (frames === 'per-line') {
    for (const line of lines) groups.push([line])
  } else {
    const count = Math.max(1, Math.min(Number(frames) || 1, lines.length))
    const size = Math.ceil(lines.length / count)
    for (let index = 0; index < lines.length; index += size) groups.push(lines.slice(index, index + size))
  }
  return Buffer.concat(groups.map(group => zstdCompressSync(Buffer.from(group.join('')))))
}

export function frameOf(text) {
  return zstdCompressSync(Buffer.from(text))
}

/**
 * Write a fictional session log below a sessions directory.
 * @returns {string} path of the log file.
 */
export function writeSessionLog({ sessionsDir, cwd = FIXTURE_CWD, id = 'session-fixture-1', events, header, frames = 'per-line', plain = false }) {
  const dir = join(sessionsDir, cwd.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, ''), `session-${id}`)
  mkdirSync(dir, { recursive: true })
  const lines = [`${JSON.stringify(header ?? sessionHeader({ id, cwd }))}\n`, ...toLines(events)]
  const path = join(dir, plain ? 'session.v4.jsonl' : 'session.v4.jsonl.zstd')
  writeFileSync(path, plain ? lines.join('') : encodeLog(lines, frames))
  return path
}

/** DSH appends one frame per flush: add one more frame to a log. */
export function appendFrame(path, events) {
  appendFileSync(path, encodeLog(toLines(events), 'single'))
}

/** A catalog answer of `ctx.llm.listModels()`: models with optional efforts. */
export function modelInfo(id, efforts) {
  return efforts === undefined ? { id } : { id, reasoning: { efforts: efforts.map(effort => ({ id: effort })) } }
}

// --- native config fakes ---------------------------------------------------

/** A config object whose fields behave like volatile references. */
export function volatileRefs(config) {
  const store = { ...config }
  const refs = {}
  for (const key of Object.keys(config)) {
    refs[key] = Object.freeze({ get: () => store[key] })
  }
  return {
    refs,
    /** Simulate the Loader committing a volatile-only update. */
    commit(next) {
      for (const key of Object.keys(next)) store[key] = structuredClone(next[key])
    },
  }
}

/** A fake config editor that records `edit()` calls and commits volatile values. */
export function fakeEditor({ reject, entry, volatile, afterEdit } = {}) {
  const edits = []
  return {
    edits,
    async edit(target, change) {
      if (reject !== undefined) throw reject
      const current = structuredClone(target.options.config ?? {})
      const next = change(current, {})
      edits.push({ target, next })
      target.options.config = structuredClone(next)
      volatile?.commit(next)
      await afterEdit?.(next)
    },
  }
}

// --- HTTP ------------------------------------------------------------------

/** Serve `handler` (a `(req, res)` function) on an ephemeral loopback port. */
export async function serve(handler) {
  const server = createServer(handler)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  return {
    server,
    port,
    origin: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

/**
 * One raw HTTP request with full control over the headers (Node's client
 * sends `headers.host` verbatim, which a browser fetch would not).
 */
export function rawRequest(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) })
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}
