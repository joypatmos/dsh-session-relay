/**
 * No-compaction guard against the REAL Cordis runtime (`@deepseek-ai/cordis`
 * 4.2.0, vendored under `test/vendor/node_modules` together with its single
 * runtime dependency `@deepseek-ai/cosmokit` 1.10.0 — both MIT, test-only,
 * never in `package.json` `files`).
 *
 * Why a real runtime and not only `makeCtx`: the online "禁止压缩未生效" failure
 * is a Cordis fiber behaviour, invisible to a hand-rolled `inject` fake:
 * `ctx.inject(['compaction'], cb)` runs in a child fiber, and a throw or an
 * unload of that fiber leaves the guard unarmed without re-running `cb`, while
 * the rest of the plugin (its own fiber) stays healthy. Cases 1–8 pin real
 * provider order, late service arrival, service unload/reload, direct disposal
 * of the `inject` child fiber, a frozen engine instance, an engine that runs
 * `compactIfNeeded` inside its own `agent/pre-step` hook (incl. remount
 * `lost` → `armed(inject)` pairing), two production-order cases (engine
 * registered before the relay) for the prepended heal-only hooks on pre-step
 * and overflow `request-error` (cases 7–8). Case 9 reproduces DSH web-app's REAL
 * preset topology with vendored `@deepseek-ai/dsh-scope` (`createScope` +
 * `bindScopeParent`): `agent.ctx` is linked to its preset only via dsh-scope
 * parent keys, so `agent.ctx.get('compaction')` is undefined, host `inject`
 * stays PENDING, and `agentPresets.serviceFor` resolves and wraps the preset
 * engine (`realm: 'preset'`). Case 10 covers fallback (b) via `agent.ctx.get`
 * when `serviceFor` resolves nothing, and case 11 covers `serviceFor` returning a torn-down
 * provider fiber in a terminal state (not ACTIVE 2 / LOADING 1 → not wrapped, one `failed{realm: 'preset'}` row).
 * Case 12 pins per-attempt failure reasons on a frozen preset engine with an empty
 * host plane (`failed` reason/`error`/`detail.lastError` never clobbered by host
 * `engine-unavailable`). Cases 13–16 pin terminal-provider cleanup (`service-disposed`
 * with `meta.realm` on a disposed old provider followed by a live or unwrappable new
 * instance, `service-disposed` with no replacement, and fallback `'agent'` keeping a
 * live old instance wrapped until its provider terminates). Case 17 pins `failed`-only
 * `meta.error` and `healed` counting only engine-level outage recoveries (first attach
 * `healed === 0`). Case 18 pins why preset/agent realms never replace by identity: two
 * live generations of the SAME `presetId` serving their own bound agents stay both
 * wrapped with zero `lost` rows, zero re-arm churn and both agents' compactions blocked.
 * Case 19 pins `lossOpen` opening only on engine-level outage (`liveInstances.size === 0`):
 * partial loss with another preset engine still wrapped never increments `healed`.
 * Case 20 pins sweep terminal-state boundary on REAL cordis fibers: a LOADING (state 1)
 * provider whose service is already in the store is not swept (`service-disposed`), and
 * once DISPOSED (state 4) it is swept. Case 21 pins `lost{dispose}` `meta.realm` (the
 * common realm when homogeneous, omitted when wrapping spans multiple realms).
 * Case 22 pins preset LOADING (`state: 1`) acceptance: wrapped immediately on the next
 * pre-step (`armed{pre-step, realm:'preset'}`), 390k blocked, no `failed`, stays wrapped
 * on reaching state 2. Case 23 pins UNLOADING (`state: 5`) protection: an immediate
 * pre-step during `restart()` keeps O wrapped (`service-disposed` never fires at 5),
 * blocks 390k, and retires O once reload completes. Cases 24–25 pin same-realm
 * `service-replaced` on in-place `restart()`: old O (sharing `inst.ctx` with new N)
 * retires via its own `ctx.get` lookup, leaving `engines === 1`; a frozen N leaves
 * `engine === false` / `engines === 0` with the real per-method `failed` reason.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from './vendor/node_modules/@deepseek-ai/cordis/lib/index.js'
import { createScope, bindScopeParent, scopeOf, scopeParentOf, scopeTarget } from './vendor/node_modules/@deepseek-ai/dsh-scope/lib/index.js'
import * as relay from '../index.js'
import { demoConfig, makeAgent } from './helpers.mjs'

const METHODS = ['compactIfNeeded', 'compactPressure', 'compactRegion']
const WRAP_KEY = Symbol.for('dsh-session-relay.compaction.wrap')
const ORIGINAL = Symbol.for('cordis.original')

function rawOf(value) {
  return value?.[ORIGINAL] ?? value
}

const ownsCompactIfNeeded = inst => Object.prototype.hasOwnProperty.call(inst, 'compactIfNeeded')
const wrappedOn = inst => ownsCompactIfNeeded(inst) && inst[WRAP_KEY] !== undefined

// Faithful JS copies of `withinFiber` and `serviceForMount` from DSH 0.3.0-rc.2's
// `@deepseek-ai/dsh-agent-preset-registry` (`src/mount.ts`): fiber ownership is object
// identity up the `parent.fiber` chain, and store slots are matched by `impl.name`.
function withinFiber(fiber, root) {
  let current = fiber
  while (true) {
    if (current === root) return true
    const parent = current.parent.fiber
    if (parent === current) return false
    current = parent
  }
}

function serviceForMount(ctx, mount, name) {
  const store = ctx.reflect.store
  for (const key of Object.getOwnPropertySymbols(store)) {
    const impl = store[key]
    if (impl === undefined) continue
    if (impl.name !== name) continue
    if (withinFiber(impl.ctx.fiber, mount.fiber)) return impl.value
  }
  return undefined
}

/**
 * Dispatch `agent/pre-step` through a `dsh-scope` `scopeTarget` carrier (the DSH routing seam): listeners
 * in the agent's scope chain (`agentKey` → bound `presetKey`) and root untagged listeners run; sibling
 * preset generations' engine listeners do not.
 */
function stepInAgentScope(ctx, agent, agentKey, turn = 1, inner = { kind: 'enter', messages: [] }) {
  return ctx.waterfall(scopeTarget(ctx, agentKey), 'agent/pre-step', { agent, turn, step: 1, messages: [], signal: undefined }, async () => inner)
}

async function until(predicate, label, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 15))
  }
}

/**
 * A `Service` subclass providing `compaction`, shaped like compaction-basic:
 * prototype methods, `static inject = ['tokenMeter']`, async `cordis.init`
 * generator, and optional `agent/pre-step` / `agent/request-error` hooks
 * written like compaction-basic (`await this.compactIfNeeded(...)` then ALWAYS
 * `return next()`, never `result ?? next()`).
 */
class FakeEngine extends Service {
  static inject = ['tokenMeter']

  constructor(ctx, options = {}) {
    super(ctx, 'compaction')
    this.config = { thresholdRatio: 0.8, headroomTokens: 65_536 }
    this.calls = []
    if (options.preStepHook === true) {
      ctx.on('agent/pre-step', async (payload, next) => {
        await this.compactIfNeeded(payload.agent, 'pressure', payload.signal)
        return next()
      })
    }
    if (options.requestErrorHook === true) {
      ctx.on('agent/request-error', async (payload, next) => {
        if (payload?.failure?.code === 'CONTEXT_WINDOW_EXCEEDED') {
          await this.compactIfNeeded(payload.agent, 'context-overflow', payload.signal)
        }
        return next()
      })
    }
  }

  async *[Symbol.for('cordis.init')]() {
    yield () => {}
  }

  async compactIfNeeded(agent, trigger) {
    this.calls.push(['compactIfNeeded', trigger])
    return { compacted: true, method: 'compactIfNeeded' }
  }

  async compactPressure() {
    this.calls.push(['compactPressure'])
    return { compacted: true, method: 'compactPressure' }
  }

  async compactRegion() {
    this.calls.push(['compactRegion'])
    return { compacted: true, method: 'compactRegion' }
  }

  async compactNow() {
    this.calls.push(['compactNow'])
    return { compacted: true }
  }
}

/**
 * Fresh root Context + isolated temp home. Nothing is mounted by default;
 * tests call `mountEngine()` / `mountRelay()` in the order under test.
 * The root `ctx` is never disposed (root `Fiber.dispose` restarts); every
 * plugin fiber mounted here is disposed in `t.after` and temp files removed.
 */
function createEnv(t, { config = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'relay-cordis-'))
  const workspace = join(home, 'ws')
  mkdirSync(workspace, { recursive: true })

  const ctx = new Context()
  const tools = new Map()
  const fibers = []
  const handles = []
  let meterTokens = 120_000
  let api = null
  let relayHandle = null

  ctx.provide('tools', {
    register(tool) {
      tools.set(tool.name, tool)
      return () => tools.delete(tool.name)
    },
    get(name) { return tools.get(name) },
    getAll() { return [...tools.values()] },
  })
  ctx.provide('tokenMeter', {
    contextPressure() { return { pressureTokens: meterTokens, contextWindow: 512_000 } },
    measure() { return { totalTokens: meterTokens } },
  })
  ctx.provide('llm', {
    async listModels() { return [] },
    listProviders() { return [] },
    async resolveModelInfo() { return { context: { contextWindow: 512_000 }, defaultMaxTokens: 65_536 } },
  })

  // Host-plane `agentPresets` registry matching DSH's `AgentPresetRegistry` resolution
  // (`generationFor` + `serviceFor` in `src/index.ts`, `serviceForMount` in `src/mount.ts`).
  // Tests that never mount a preset scope leave `presetGenerations` empty, so `serviceFor`
  // returns `undefined` and the guard falls back to `agent.ctx` or host `ctx.get`.
  const presetGenerations = new Map()
  const override = { active: false, value: undefined }
  const presetRegistry = {
    generationFor(agentCtx) {
      const key = scopeOf(agentCtx)
      const parent = key === undefined ? undefined : scopeParentOf(key)
      return parent === undefined ? undefined : presetGenerations.get(parent)
    },
    serviceFor(agent, name) {
      if (override.active) return override.value
      const mount = this.generationFor(agent.ctx)?.mount
      return mount === undefined ? undefined : serviceForMount(ctx, mount, name)
    },
  }
  ctx.provide('agentPresets', presetRegistry)
  ctx.on('internal/plugin', fiber => { fibers.push(fiber) })

  t.after(async () => {
    for (const handle of [...handles].reverse()) {
      try { await handle.dispose() } catch { /* best-effort teardown */ }
    }
    rmSync(home, { recursive: true, force: true })
  })

  const mountEngine = async (options = {}) => {
    const handle = ctx.plugin(FakeEngine, options)
    handles.push(handle)
    await until(() => ctx.get('compaction') !== undefined, 'compaction service active')
    const fiber = fibers.filter(f => f.runtime?.callback === FakeEngine && f.uid !== null).at(-1)
    return { handle, fiber, inst: rawOf(ctx.get('compaction')) }
  }

  const mountRelay = async (extraConfig = {}) => {
    relayHandle = ctx.plugin({
      name: 'session-relay-test',
      inject: ['tools', 'tokenMeter', 'llm'],
      apply(c, cfg) {
        api = relay.mount(c, cfg, {
          schemaAvailable: false,
          home,
          dataDir: join(home, 'session-relay'),
          sessionsDir: join(home, 'sessions'),
        })
      },
    }, { ...demoConfig(workspace), ...config, ...extraConfig })
    handles.push(relayHandle)
    await until(() => api !== null && typeof tools.get('relay_status')?.execute === 'function', 'relay_status registered')
    return api
  }

  const defaultAgent = () => makeAgent({ cwd: join(workspace, 'sub'), createdAt: Date.now() - 60_000 })
  const status = (agent = defaultAgent()) => tools.get('relay_status').execute({}, { agent })
  const compactionStatus = async agent => (await status(agent)).compaction
  const guardRows = () => api.stats.recent({ limit: 500, kind: 'compaction_guard' }).slice().reverse()
  const step = (agent = defaultAgent(), inner = { kind: 'enter', messages: [] }, turn = 1) =>
    ctx.waterfall('agent/pre-step', { agent, turn, step: 1, messages: [], signal: undefined }, async () => inner)

  /**
   * Mount a preset subtree the way DSH does: `createScope(ctx, key).ctx.extend({})`
   * with `FakeEngine` provided inside an `isolate('compaction')` realm, and a
   * `mount` record shaped like `mountPreset`'s (`fiber: presetContext.fiber`).
   */
  const mountPresetEngine = async (options = {}) => {
    const key = {}
    const scope = createScope(ctx, key)
    handles.push({ dispose: () => scope.dispose() }) // disposed AFTER engine handle below (LIFO)
    const presetContext = scope.ctx.extend({})
    const realm = presetContext.isolate('compaction')
    const handle = realm.plugin(options.engineClass ?? FakeEngine, options)
    handles.push(handle)
    const mount = { presetId: options.presetId ?? 'fixture-preset', fiber: presetContext.fiber, tree: null, key: scopeOf(presetContext) }
    presetGenerations.set(key, { scope, key, mount, users: 0, retired: false })
    await until(() => serviceForMount(ctx, mount, 'compaction') !== undefined, 'preset compaction engine active')
    return { key, scope, mount, realm, presetContext, handle, inst: rawOf(serviceForMount(ctx, mount, 'compaction')) }
  }

  /**
   * Create an Agent context the way dsh-agent-loop does: its own scope context
   * (`createScope(ctx, otherKey).ctx`), linked to the preset generation ONLY by
   * `bindScopeParent(otherKey, presetKey)` — not by cordis context inheritance.
   */
  const createPresetAgent = (presetKey, extra = {}) => {
    const agentKey = {}
    const agentScope = createScope(ctx, agentKey)
    const binding = bindScopeParent(agentKey, presetKey)
    handles.push({ dispose: () => agentScope.dispose() }) // disposed FIRST on teardown (LIFO)
    const agent = makeAgent({ cwd: join(workspace, 'sub'), id: 'session-fixture-preset-agent', createdAt: Date.now() - 60_000, ...extra, ctx: agentScope.ctx })
    return { agent, agentKey, agentScope, binding }
  }

  const setPresetServiceOverride = (value) => {
    override.active = true
    override.value = value
  }

  return {
    ctx, home, workspace, tools, fibers,
    get api() { return api },
    setMeter(value) { meterTokens = value },
    mountEngine, mountRelay, mountPresetEngine, createPresetAgent, setPresetServiceOverride, agentPresets: presetRegistry,
    rawOf: () => rawOf(ctx.get('compaction')),
    defaultAgent, status, compactionStatus, guardRows, step,
  }
}

// 1. Engine present before relay: `ctx.inject` wraps the real instance.
test('cordis: engine loaded before relay is wrapped on the raw instance', async (t) => {
  const env = createEnv(t)
  const { inst } = await env.mountEngine()
  await env.mountRelay()
  const c = await until(async () => { const view = await env.compactionStatus(); return view.engine ? view : null }, 'guard armed')
  assert.equal(c.engine, true)
  assert.equal(c.detail.host, 'armed')
  assert.deepEqual(c.methods, METHODS)
  assert.equal(c.detail.inject, 'called')
  assert.equal(c.detail.level, 'instance')
  assert.equal(c.detail.healed, 0, 'first attach is not counted as healed')
  assert.equal(wrappedOn(inst), true, 'the symbol record and own wrapper are on the raw engine instance')
  assert.ok(env.guardRows().some(row => row.meta?.state === 'armed' && row.meta?.trigger === 'inject'), 'mount via ctx.inject writes an armed{trigger: inject} row')

  // A remount over the same live engine pairs its `lost{dispose}` row with a subsequent `armed{trigger: inject}` row.
  const relayFiber = env.fibers.filter(f => f.uid !== null && f.runtime?.name === 'session-relay-test').at(-1)
  assert.ok(relayFiber, 'relay fiber found')
  await relayFiber.dispose()
  await until(async () => {
    const view = await env.compactionStatus()
    return view.engine === false && env.guardRows().some(row => row.meta?.state === 'lost' && row.meta?.reason === 'dispose')
  }, 'dispose wrote lost{dispose}')
  await env.mountRelay()
  await until(async () => (await env.compactionStatus()).engine === true, 're-wrapped after remount')
  const rows = env.guardRows()
  const lostDispose = rows.findIndex(row => row.meta?.state === 'lost' && row.meta?.reason === 'dispose')
  const armedInjectAfter = rows.findIndex((row, index) => index > lostDispose && row.meta?.state === 'armed' && row.meta?.trigger === 'inject')
  assert.ok(lostDispose >= 0 && armedInjectAfter > lostDispose, 'remount produces lost → armed(inject) in that order')
  assert.ok(rows[armedInjectAfter].at >= rows[lostDispose].at)
})

// 2. Relay first (inject child pending), then the engine: `internal/service` arms it.
test('cordis: relay loaded before the engine arms on internal/service and records trigger internal/service', async (t) => {
  const env = createEnv(t)
  await env.mountRelay()
  const idle = await env.compactionStatus()
  assert.equal(idle.engine, false)
  assert.deepEqual(idle.methods, [])
  assert.equal(idle.detail.inject, 'pending')

  const { inst } = await env.mountEngine()
  await until(async () => (await env.compactionStatus()).engine === true, 'guard armed after engine arrival')
  assert.equal(ownsCompactIfNeeded(inst), true, 'the new engine instance itself is wrapped')
  const armed = env.guardRows().find(row => row.meta?.state === 'armed' && row.meta?.trigger === 'internal/service')
  assert.ok(armed, 'compaction_guard armed row with trigger internal/service recorded')
  assert.equal(armed.meta.level, 'instance')
})

// 3. Engine unload then a new engine plugin: lost → armed on the new instance, old instance restored.
test('cordis: engine unload records lost and unwraps old instance; a new engine is armed again', async (t) => {
  const env = createEnv(t)
  const first = await env.mountEngine()
  await env.mountRelay()
  await until(async () => (await env.compactionStatus()).engine === true, 'initially armed')
  assert.equal(ownsCompactIfNeeded(first.inst), true)
  assert.equal((await env.compactionStatus()).detail.healed, 0, 'first attach has healed 0')

  await first.handle.dispose()
  await until(async () => (await env.compactionStatus()).engine === false, 'guard lost on engine unload')
  assert.equal(ownsCompactIfNeeded(first.inst), false, 'old instance prototype restored')
  assert.ok(env.guardRows().some(row => row.meta?.state === 'lost'), 'lost row written')

  const second = await env.mountEngine()
  assert.notEqual(second.inst, first.inst, 'a fresh engine instance')
  await until(async () => (await env.compactionStatus()).engine === true, 're-armed on new engine')
  assert.equal(wrappedOn(second.inst), true, 'new instance is wrapped')
  assert.equal(ownsCompactIfNeeded(first.inst), false, 'old instance stays unwrapped')

  const rows = env.guardRows()
  const firstLost = rows.findIndex(row => row.meta?.state === 'lost')
  const armedAfter = rows.findIndex((row, index) => index > firstLost && row.meta?.state === 'armed')
  assert.ok(firstLost >= 0 && armedAfter > firstLost, 'a lost row precedes an armed row in ledger order')
  assert.ok(rows[armedAfter].at >= rows[firstLost].at)
  const c = await env.compactionStatus()
  assert.equal(c.detail.healed, 1, 'healed counter is exactly 1 after one loss and re-arming')
})

// 4. Losing only the `ctx.inject` child fiber (host still healthy, engine still provided):
//    pre-step self-heals before the next call reaches the backend.
test('cordis: losing the compaction inject child fiber self-heals on the next agent/pre-step', async (t) => {
  const env = createEnv(t)
  await env.mountEngine()
  await env.mountRelay()
  await until(async () => (await env.compactionStatus()).engine === true, 'initially armed')
  const inst = env.rawOf()
  assert.equal((await env.compactionStatus()).detail.healed, 0, 'initial attach has healed 0')
  const children = env.fibers.filter(f => f.uid !== null && Object.keys(f.inject ?? {}).includes('compaction') && f.runtime?.callback !== FakeEngine)
  assert.equal(children.length, 1, 'one compaction inject child fiber exists')

  await children[0].dispose()
  await until(async () => (await env.compactionStatus()).engine === false, 'inject cleanup marked the guard lost')
  assert.equal(ownsCompactIfNeeded(inst), false, 'inject cleanup restored the instance')
  const lost = env.guardRows().find(row => row.meta?.state === 'lost' && row.meta?.reason === 'inject-cleanup')
  assert.ok(lost, 'lost row with reason inject-cleanup')

  const agent = env.defaultAgent()
  const decision = await env.step(agent)
  assert.equal(decision?.kind, 'enter', 'pre-step runs through normally')

  const c = await env.compactionStatus(agent)
  assert.equal(c.engine, true)
  assert.deepEqual(c.methods, METHODS)
  assert.equal(wrappedOn(inst), true, 'self-heal wrapped the live engine again')
  assert.ok(env.guardRows().some(row => row.meta?.state === 'armed' && row.meta?.trigger === 'pre-step'), 'armed row with trigger pre-step')
  assert.equal(c.detail.healed, 1, 'one loss and self-heal increments healed to 1')
  assert.equal(c.detail.lostReason, 'inject-cleanup')
  t.diagnostic(`case4.final.compaction=${JSON.stringify(c)}`)
})

// 5. Frozen engine instance: every method lands in detail.failed with a message, never throws, and
//    repeated failing pre-steps for one matched session record exactly ONE failed row per reason.
test('cordis: a frozen engine is reported unarmed with per-method failures and one failed ledger row per reason', async (t) => {
  const env = createEnv(t)
  const { inst } = await env.mountEngine()
  Object.freeze(inst)
  await env.mountRelay()
  await until(async () => (await env.compactionStatus()).detail.inject === 'called', 'inject callback ran')

  const initial = await env.compactionStatus()
  assert.equal(initial.engine, false)
  assert.equal(initial.detail.inject, 'called')
  assert.equal(initial.detail.failed.length, 3, 'all three method failures reported')
  assert.deepEqual(initial.detail.failed.map(f => f.name).sort(), [...METHODS].sort())
  for (const failure of initial.detail.failed) {
    assert.equal(typeof failure.message, 'string')
    assert.ok(failure.message.length > 0, 'failure message is non-empty')
  }

  const agent = env.defaultAgent()
  await env.step(agent)
  const afterFirst = await env.compactionStatus(agent)
  assert.equal(afterFirst.engine, false, 'still not armed after pre-step 1')
  await env.step(agent)
  const afterSecond = await env.compactionStatus(agent)
  assert.equal(afterSecond.engine, false, 'still not armed after pre-step 2')
  assert.ok(afterSecond.detail.attempts > afterFirst.detail.attempts, 'each pre-step re-attempted wrapping')
  assert.ok(afterFirst.detail.attempts >= 2, 'inject attempt plus pre-step attempt counted')

  const failedRows = env.guardRows().filter(row => row.meta?.state === 'failed')
  assert.equal(failedRows.length, 1, 'one failed row per reason despite two failed pre-steps')
  assert.equal(failedRows[0].sessionId, agent.session.id)
  assert.equal(typeof failedRows[0].meta.error, 'string')
  assert.ok(env.api.stats.aggregate({ range: 'all' }).totals.compactionGuardFailed === 1, 'failed counter is 1')
})

// 6. Engine's own `agent/pre-step` hook compacting at 390,000 tokens against a 380,928 backend threshold:
//    the original compaction body never runs; below threshold it runs untouched.
test('cordis: engine pre-step hook calling compactIfNeeded at threshold is blocked without running original, and passes below it', async (t) => {
  const env = createEnv(t)
  await env.mountRelay()
  const { inst } = await env.mountEngine({ preStepHook: true })
  await until(async () => (await env.compactionStatus()).engine === true, 'guard armed')
  env.setMeter(390_000) // backend threshold = floor(min(512000*0.8, 512000 - 65536 - 65536)) = 380,928; soft line is 430,000

  const agent = env.defaultAgent()
  const decision = await env.step(agent)
  assert.equal(decision?.kind, 'enter', 'the step proceeds without compaction')
  assert.deepEqual(inst.calls, [], 'the original compactIfNeeded body never ran for a threshold-crossing request')
  assert.equal(env.api.stats.recent({ limit: 50, kind: 'compaction_blocked' }).length, 1, 'one compaction_blocked row')

  env.setMeter(120_000)
  await env.step(agent)
  assert.equal(inst.calls.length, 1, 'below the backend threshold the original runs untouched')
  assert.equal(inst.calls[0][0], 'compactIfNeeded')
  assert.equal(env.api.stats.recent({ limit: 50, kind: 'compaction_blocked' }).length, 1, 'no second compaction_blocked row')
})

async function loseCompactionInjectChild(env) {
  const children = env.fibers.filter(f => f.uid !== null && Object.keys(f.inject ?? {}).includes('compaction') && f.runtime?.callback !== FakeEngine)
  assert.equal(children.length, 1, 'exactly one compaction inject child fiber')
  await children[0].dispose()
  await until(async () => (await env.compactionStatus()).engine === false, 'guard unarmed after inject child loss')
}

// 7. PRODUCTION LISTENER ORDER for pre-step: engine mounted FIRST, so compaction-basic's
//    `agent/pre-step` hook is registered BEFORE relay mounts. After an inject loss, the
//    prepended heal-only hook must re-arm before the host hook calls `compactIfNeeded`.
test('cordis: engine pre-step registered before relay heals before host compactIfNeeded at 390k after inject loss', async (t) => {
  const env = createEnv(t)
  const { inst } = await env.mountEngine({ preStepHook: true })
  await env.mountRelay()
  await until(async () => (await env.compactionStatus()).engine === true, 'initially armed via inject')

  await loseCompactionInjectChild(env)
  const lostView = await env.compactionStatus()
  assert.equal(lostView.engine, false)
  assert.equal(lostView.detail.level, null, 'markLost clears detail.level')
  assert.equal(lostView.detail.lastError, null, 'a clean unmount/loss has no lastError')
  assert.equal(wrappedOn(inst), false, 'after loss the raw engine is back to its own prototype method')
  const healedBefore = lostView.detail.healed
  assert.equal(healedBefore, 0, 'initial attach plus loss still has healed 0 before recovery')
  assert.ok(env.guardRows().some(row => row.meta?.state === 'lost' && row.meta?.reason === 'inject-cleanup'), 'inject-cleanup lost row recorded')

  env.setMeter(390_000) // above 380,928 backend threshold, below 430k soft line
  const agent = env.defaultAgent()
  const decision = await env.step(agent)
  assert.equal(decision?.kind, 'enter', 'the host engine hook always calls next(), and the step proceeds')
  assert.deepEqual(inst.calls, [], 'heal ran ahead of the host pre-step hook: original compactIfNeeded ran 0 times')

  const blocked = env.api.stats.recent({ limit: 50, kind: 'compaction_blocked' })
  assert.equal(blocked.length, 1, 'the host hook hit the wrapped seam and wrote exactly one compaction_blocked row')
  assert.equal(blocked[0].meta.trigger, 'pressure')
  assert.ok(env.guardRows().some(row => row.meta?.state === 'armed' && row.meta?.trigger === 'pre-step'), 'armed{trigger: pre-step} row exists')
  const after = await env.compactionStatus(agent)
  assert.equal(after.engine, true)
  assert.equal(after.detail.healed, healedBefore + 1, 'healed counter increased by 1 on recovery')
  assert.equal(after.detail.healed, 1, 'healed is 1 after loss and recovery')
})

// 8. PRODUCTION LISTENER ORDER for request-error (context-overflow recovery): engine
//    mounted FIRST registers its overflow recovery `agent/request-error` listener first.
//    After an inject loss, the prepended heal-only hook re-arms before overflow compaction,
//    and the relay's own request-error listener and downstream `next()` chain still run.
test('cordis: engine request-error hook registered before relay blocks overflow compaction after loss and keeps next() chain', async (t) => {
  const env = createEnv(t)
  const { inst } = await env.mountEngine({ requestErrorHook: true })
  await env.mountRelay()
  await until(async () => (await env.compactionStatus()).engine === true, 'initially armed via inject')
  assert.equal((await env.compactionStatus()).detail.healed, 0, 'initial attach has healed 0')

  await loseCompactionInjectChild(env)
  assert.equal(wrappedOn(inst), false, 'after loss the raw engine is unwrapped')

  let probeCalls = 0
  let terminalNextCalls = 0
  const offProbe = env.ctx.on('agent/request-error', async (payload, next) => {
    probeCalls += 1
    return next()
  })
  t.after(() => { try { offProbe?.() } catch { /* already removed */ } })

  const agent = env.defaultAgent()
  await env.ctx.waterfall('agent/request-error', {
    agent, turn: 1, step: 1, provider: 'ollama',
    failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context window exceeded' },
    signal: undefined,
  }, async () => {
    terminalNextCalls += 1
    return undefined
  })

  assert.deepEqual(inst.calls, [], 'original compactIfNeeded("context-overflow") body ran 0 times')
  const blocked = env.api.stats.recent({ limit: 50, kind: 'compaction_blocked' })
  assert.equal(blocked.length, 1, 'overflow compaction hit the wrapped seam once')
  assert.equal(blocked[0].meta.trigger, 'context-overflow')
  assert.equal(probeCalls, 1, 'downstream request-error listener ran exactly once (relay listeners called next() cleanly)')
  assert.equal(terminalNextCalls, 1, 'terminal next() ran exactly once')

  const after = await env.compactionStatus(agent)
  assert.equal(after.engine, true, 'guard re-armed during request-error')
  assert.equal(after.detail.healed, 1, 'healed is 1 after loss and recovery')
  assert.ok(env.guardRows().some(row => row.meta?.state === 'armed' && row.meta?.trigger === 'request-error'), 'armed{trigger: request-error} row written by the overflow-path heal')
})

// 9. PRIMARY live topology (DSH 0.3.0-rc.2): presets mount via `createScope(this.owner, key).ctx.extend({})`
//    and agents link to the preset generation through `bindScopeParent` (dsh-scope), NOT cordis inheritance.
//    `agent.ctx.get('compaction')` is `undefined`, host `inject` stays PENDING, and the ONLY lookup that finds
//    the engine is `agentPresets.serviceFor(agent, 'compaction')`.
test('cordis: DSH preset topology via serviceFor (agent.ctx.get undefined, host inject pending) wraps per preset realm', async (t) => {
  const env = createEnv(t)
  const preset1 = await env.mountPresetEngine({ presetId: 'preset-alpha', preStepHook: true })
  const { agent: agent1 } = env.createPresetAgent(preset1.key, { id: 'session-fixture-preset-alpha-agent' })

  assert.equal(env.ctx.get('compaction'), undefined, 'host plane does not see preset-isolated compaction')
  assert.equal(agent1.ctx.get('compaction'), undefined, 'real DSH topology: agent.ctx.get(compaction) is undefined (dsh-scope parent, not isolate inheritance)')
  assert.equal(rawOf(env.agentPresets.serviceFor(agent1, 'compaction')), preset1.inst, 'agentPresets.serviceFor resolves preset 1 engine instance')
  assert.equal(preset1.inst.ctx.fiber.state, 2, 'preset 1 provider fiber is ACTIVE (state 2)')

  await env.mountRelay()
  const before = await env.compactionStatus()
  assert.equal(before.detail.inject, 'pending')
  assert.equal(before.engine, false)
  assert.equal(before.engines, 0)
  assert.equal(before.detail.realm, null)
  const injectChildren = () => env.fibers.filter(f => f.uid !== null && Object.keys(f.inject ?? {}).includes('compaction'))
  assert.equal(injectChildren().length, 1)
  assert.equal(injectChildren()[0].state, 0, 'host compaction inject child fiber is PENDING (state 0)')

  env.setMeter(390_000)
  const decision1 = await env.step(agent1)
  assert.equal(decision1?.kind, 'enter')
  assert.deepEqual(preset1.inst.calls, [], 'realm engine original compactIfNeeded body ran 0 times via serviceFor wrap')
  assert.equal(wrappedOn(preset1.inst), true, 'wrap landed on preset 1 raw engine instance')

  const after1 = await env.compactionStatus(agent1)
  assert.equal(after1.engine, true)
  assert.equal(after1.engines, 1)
  assert.equal(after1.detail.realm, 'preset')
  assert.equal(after1.detail.lastError, null)
  assert.equal(after1.detail.healed, 0, 'first attach of preset 1 engine is not a heal')
  assert.equal(after1.detail.host, 'engine-unavailable')
  assert.equal(after1.detail.inject, 'pending')
  assert.equal(injectChildren()[0].state, 0, 'inject child fiber still PENDING after preset wrap')
  assert.equal(env.api.stats.recent({ limit: 50, kind: 'compaction_blocked' }).length, 1, 'compaction_blocked row recorded')
  assert.ok(env.guardRows().some(row => row.meta?.state === 'armed' && row.meta?.trigger === 'pre-step' && row.meta?.realm === 'preset'), 'armed{trigger: pre-step, realm: preset} row written')
  const ruleText1 = decision1.messages.map(item => (item.content ?? []).map(part => part.text ?? '').join('')).join('\n')
  assert.ok(ruleText1.includes('已被插件拦截'), 'rule text for that agent says 已被插件拦截')

  // Second preset generation + its own agent scope: `serviceFor` resolves each agent's own preset engine.
  const preset2 = await env.mountPresetEngine({ presetId: 'preset-beta', preStepHook: true })
  const { agent: agent2 } = env.createPresetAgent(preset2.key, { id: 'session-fixture-preset-beta-agent' })
  assert.notEqual(preset2.inst, preset1.inst)
  assert.equal(agent2.ctx.get('compaction'), undefined)
  assert.equal(rawOf(env.agentPresets.serviceFor(agent2, 'compaction')), preset2.inst, 'serviceFor maps agent 2 to preset 2 (not preset 1)')
  assert.equal(ownsCompactIfNeeded(preset2.inst), false, 'preset 2 engine not wrapped before its agent steps')

  const decision2 = await env.step(agent2)
  assert.equal(decision2?.kind, 'enter')
  assert.equal(ownsCompactIfNeeded(preset2.inst), true, 'preset 2 engine wrapped on its agent first step')
  assert.deepEqual(preset2.inst.calls, [])
  const after2 = await env.compactionStatus(agent2)
  assert.equal(after2.engines, 2)
  assert.equal(after2.detail.realm, 'preset')
  assert.equal(after2.detail.lastError, null)
  assert.equal(after2.detail.healed, 0, 'first attach of another preset engine is not a heal (no loss occurred)')
  assert.ok(env.guardRows().some(row => row.meta?.state === 'armed' && row.meta?.realm === 'preset' && row.sessionId === agent2.session.id), 'second preset agent gets its own armed{realm: preset} row')
})

// 10. Fallback (b) path: `agentPresets.serviceFor` resolves nothing (agent context is NOT scope-linked to
//     a preset generation), but `agent.ctx` directly inherits an isolated realm (`realm.extend({})`).
test('cordis: fallback (b) via agent.ctx.get wraps an isolated realm engine when agentPresets resolves none', async (t) => {
  const env = createEnv(t)
  const realmHandles = []
  t.after(async () => {
    for (const handle of realmHandles.reverse()) {
      try { await handle.dispose() } catch { /* best effort */ }
    }
  })

  // Preset 1 realm, mounted FIRST, DSH-like always-`next()` pre-step hook on its own engine ctx.
  const realm1 = env.ctx.isolate('compaction')
  const handle1 = realm1.plugin(FakeEngine, { preStepHook: true })
  realmHandles.push(handle1)
  const agentCtx1 = realm1.extend({})
  await until(() => agentCtx1.get('compaction', false) !== undefined, 'realm 1 compaction active')
  const raw1 = rawOf(agentCtx1.get('compaction', false))

  assert.equal(env.ctx.get('compaction'), undefined, 'host plane does not see the realm-isolated compaction service')

  // Relay mounts at the host plane: its `compaction` inject child fiber must stay PENDING.
  await env.mountRelay()
  const before = await env.compactionStatus()
  assert.equal(before.detail.inject, 'pending')
  assert.equal(before.detail.host, 'inject-pending')
  assert.equal(before.engine, false)
  assert.equal(before.engines, 0)
  const injectChildren = () => env.fibers.filter(f => f.uid !== null && Object.keys(f.inject ?? {}).includes('compaction'))
  assert.equal(injectChildren().length, 1, 'one compaction inject child fiber on host')
  assert.equal(injectChildren()[0].state, 0, 'compaction inject child fiber stays PENDING (state 0)')

  const agent1 = makeAgent({ cwd: join(env.workspace, 'sub'), id: 'session-realm-preset-one', createdAt: Date.now() - 60_000 })
  agent1.ctx = agentCtx1
  env.setMeter(390_000) // above 380,928 backend threshold, below 430k soft line

  const decision1 = await agentCtx1.waterfall('agent/pre-step', { agent: agent1, turn: 1, step: 1, messages: [], signal: undefined }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(decision1?.kind, 'enter', 'the realm pre-step chain completes with next()')
  assert.deepEqual(raw1.calls, [], 'realm engine original compactIfNeeded body ran 0 times: wrapped before its own pre-step hook')
  assert.equal(wrappedOn(raw1), true, 'wrap landed on the raw realm engine instance')

  const after1 = await env.compactionStatus(agent1)
  assert.equal(after1.engine, true)
  assert.equal(after1.engines, 1, 'one wrapped engine instance')
  assert.equal(after1.detail.realm, 'agent', 'fallback (b) records detail.realm = agent')
  assert.equal(after1.detail.lastError, null, 'a protected agent-realm session has no lastError despite host plane lacking an engine')
  assert.equal(after1.detail.host, 'engine-unavailable', 'host-plane outcome lives in detail.host (engine-unavailable), not lastError')
  assert.equal(after1.detail.inject, 'pending', 'host-plane inject is still pending: no host-plane engine exists')
  assert.equal(injectChildren()[0].state, 0, 'inject child fiber still PENDING after wrapping via agent ctx')

  const blocked1 = env.api.stats.recent({ limit: 50, kind: 'compaction_blocked' })
  assert.equal(blocked1.length, 1)
  assert.equal(blocked1[0].meta.trigger, 'pressure')
  assert.ok(env.guardRows().some(row => row.meta?.state === 'armed' && row.meta?.trigger === 'pre-step' && row.meta?.realm === 'agent'), 'armed{trigger: pre-step, realm: agent} row written')
  const ruleText1 = decision1.messages.map(item => (item.content ?? []).map(part => part.text ?? '').join('')).join('\n')
  assert.ok(ruleText1.includes('已被插件拦截'), 'decision rule for this agent says 已被插件拦截')

  // Preset 2 realm (another preset): its own engine instance is unwrapped until its agent steps.
  const realm2 = env.ctx.isolate('compaction')
  const handle2 = realm2.plugin(FakeEngine, { preStepHook: true })
  realmHandles.push(handle2)
  const agentCtx2 = realm2.extend({})
  await until(() => agentCtx2.get('compaction', false) !== undefined, 'realm 2 compaction active')
  const raw2 = rawOf(agentCtx2.get('compaction', false))
  assert.notEqual(raw2, raw1, 'each preset realm has its own engine instance')
  assert.equal(ownsCompactIfNeeded(raw2), false, 'second realm engine not wrapped yet')
  assert.equal((await env.compactionStatus(agent1)).engines, 1)

  const agent2 = makeAgent({ cwd: join(env.workspace, 'sub'), id: 'session-realm-preset-two', createdAt: Date.now() - 60_000, ctx: agentCtx2 })
  const decision2 = await agentCtx2.waterfall('agent/pre-step', { agent: agent2, turn: 1, step: 1, messages: [], signal: undefined }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(decision2?.kind, 'enter')
  assert.equal(ownsCompactIfNeeded(raw2), true, 'second realm engine wrapped on its agent\'s first step')
  assert.deepEqual(raw2.calls, [], 'second realm engine original body also ran 0 times')

  const after2 = await env.compactionStatus(agent2)
  assert.equal(after2.engines, 2, 'two wrapped engine instances, one per preset realm')
  assert.equal(after2.engine, true)
  assert.equal(after2.detail.realm, 'agent')
  assert.equal(after2.detail.lastError, null)
  assert.equal(after2.detail.host, 'engine-unavailable')
  assert.equal(after2.detail.inject, 'pending')
  assert.equal(env.api.stats.recent({ limit: 50, kind: 'compaction_blocked' }).length, 2, 'one block row for each preset session')
  const ruleText2 = decision2.messages.map(item => (item.content ?? []).map(part => part.text ?? '').join('')).join('\n')
  assert.ok(ruleText2.includes('已被插件拦截'), 'second realm agent rule also says 已被插件拦截')

  // A subsequent step of an already-wrapped agent realm is a no-op (no duplicate armed row, engines unchanged).
  await agentCtx1.waterfall('agent/pre-step', { agent: agent1, turn: 2, step: 1, messages: [], signal: undefined }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal((await env.compactionStatus(agent1)).engines, 2)
  assert.equal(env.guardRows().filter(row => row.meta?.state === 'armed' && row.meta?.realm === 'agent').length, 2, 'exactly two realm armed rows (one per instance)')
})

// 11. `agentPresets.serviceFor` returns an engine whose providing fiber has been torn down (terminal
//     state 4 DISPOSED; only ACTIVE 2 and LOADING 1 are accepted): the guard must NOT wrap that stale instance and records one `failed{realm: 'preset'}` row.
test('cordis: serviceFor returning a torn-down preset provider is not wrapped and records one failed row (realm preset)', async (t) => {
  const env = createEnv(t)
  const preset = await env.mountPresetEngine({ presetId: 'preset-torn', preStepHook: true })
  const { agent } = env.createPresetAgent(preset.key, { id: 'session-fixture-preset-torn-agent' })
  await env.mountRelay()

  const staleInst = preset.inst
  await preset.handle.dispose()
  assert.equal(staleInst.ctx.fiber.state, 4, 'provider fiber is torn down (terminal DISPOSED state 4, not LOADING 1)')
  // DSH deletes store slots on unload so serviceFor returns undefined; a stale generation can also
  // still hand back the torn-down implementation. Simulate `serviceFor` returning that stale object.
  env.setPresetServiceOverride(staleInst)

  await env.step(agent)
  await env.step(agent)

  assert.equal(wrappedOn(staleInst), false, 'torn-down provider instance was not wrapped')
  assert.equal(ownsCompactIfNeeded(staleInst), false, 'no wrapper property on torn-down instance')
  assert.deepEqual(staleInst.calls, [], 'torn-down engine original body never ran')

  const failedRows = env.guardRows().filter(row => row.meta?.state === 'failed')
  assert.equal(failedRows.length, 1, 'exactly one failed row despite two pre-steps')
  assert.equal(failedRows[0].meta.realm, 'preset', 'failed row records meta.realm = preset')
  assert.equal(failedRows[0].sessionId, agent.session.id)
  assert.equal(typeof failedRows[0].meta.error, 'string')
  assert.ok(!env.guardRows().some(row => row.meta?.state === 'armed'), 'no armed row written for torn-down provider')

  const view = await env.compactionStatus(agent)
  assert.equal(view.engine, false)
  assert.equal(view.engines, 0)
  assert.equal(view.detail.realm, null, 'detail.realm stays null when nothing armed')
  assert.equal(view.detail.lastError, 'engine-unavailable')
  assert.equal(view.detail.host, 'engine-unavailable')
})

// 12. P2-1: preset engine present but unwrappable (frozen, per-method defineProperty throws) while host plane is
//     empty: `healHostCompaction` must NOT overwrite the realm attempt's reason — one `failed` row whose
//     `meta.reason` / `meta.error` / `detail.lastError` all carry the per-method failure summary.
test('cordis: frozen preset engine keeps its real per-method failure reason (no host engine-unavailable overwrite)', async (t) => {
  const env = createEnv(t)
  const preset = await env.mountPresetEngine({ presetId: 'preset-frozen-reason', preStepHook: true })
  const { agent } = env.createPresetAgent(preset.key, { id: 'session-fixture-preset-frozen-reason' })
  Object.freeze(preset.inst)
  await env.mountRelay()

  assert.equal(env.ctx.get('compaction'), undefined, 'host plane has no compaction engine')
  const before = await env.compactionStatus(agent)
  assert.equal(before.engine, false)
  assert.equal(before.detail.inject, 'pending')

  await env.step(agent)

  const failedRows = env.guardRows().filter(row => row.meta?.state === 'failed')
  assert.equal(failedRows.length, 1, 'exactly one failed row after one agent/pre-step')
  const failed = failedRows[0]
  assert.equal(failed.meta.realm, 'preset')
  assert.equal(failed.sessionId, agent.session.id)
  assert.equal(typeof failed.meta.reason, 'string')
  assert.ok(failed.meta.reason.includes('compactIfNeeded'), `reason names compactIfNeeded: ${failed.meta.reason}`)
  assert.ok(failed.meta.reason.includes('compactPressure'), 'reason names compactPressure too')
  assert.notEqual(failed.meta.reason, 'engine-unavailable')
  assert.equal(failed.meta.error, failed.meta.reason, 'failed row meta.error equals meta.reason')
  assert.ok(!env.guardRows().some(row => row.meta?.state === 'failed' && row.meta?.reason === 'engine-unavailable'), 'no engine-unavailable failed row')
  assert.ok(!env.guardRows().some(row => row.meta?.state === 'armed'), 'no armed row written')

  const view = await env.compactionStatus(agent)
  assert.equal(view.engine, false)
  assert.equal(view.engines, 0)
  assert.equal(view.detail.host, 'engine-unavailable', 'host plane emptiness lives in detail.host only')
  assert.equal(view.detail.lastError, failed.meta.reason, 'detail.lastError equals the failed row reason')
  assert.equal(view.detail.failed.length, 3, 'detail.failed keeps the three realm per-method failures')
  assert.equal(wrappedOn(preset.inst), false)
})

// 13. Terminal sweep + re-arm in one step: old preset provider O is disposed (fiber state 4 ≥ 3), agent moves to a
//     NEW live generation N of the same preset → sweep writes `lost{service-disposed, realm: 'preset'}`, restores O,
//     then N is wrapped (`armed{pre-step, realm: 'preset'}`), `engines === 1`, `healed === 1`.
test('cordis: disposed old preset provider is swept service-disposed and new live instance wrapped in one step', async (t) => {
  const env = createEnv(t)
  const preset = await env.mountPresetEngine({ presetId: 'preset-alpha', preStepHook: true })
  const { agent, binding } = env.createPresetAgent(preset.key, { id: 'session-fixture-preset-replace-a' })
  const O = preset.inst
  const originalIfNeeded = O.compactIfNeeded
  const originalPressure = O.compactPressure
  const originalRegion = O.compactRegion
  await env.mountRelay()

  env.setMeter(390_000)
  await env.step(agent)
  assert.equal(wrappedOn(O), true)
  assert.notEqual(O.compactIfNeeded, originalIfNeeded, 'O carries our wrapper before disposal')
  assert.equal((await env.compactionStatus(agent)).engines, 1)
  assert.equal((await env.compactionStatus(agent)).detail.healed, 0)

  // New live generation N mounts; old provider O is disposed (terminal fiber state) before the next step.
  const next = await env.mountPresetEngine({ presetId: 'preset-alpha', preStepHook: true })
  const N = next.inst
  assert.notEqual(N, O)
  assert.equal(N.ctx.fiber.state, 2, 'new provider fiber is ACTIVE')
  await preset.handle.dispose()
  assert.equal(O.ctx.fiber.state, 4, 'disposed old provider reached terminal state 4')
  binding.rebind(next.key)
  assert.equal(rawOf(env.agentPresets.serviceFor(agent, 'compaction')), N, 'serviceFor now resolves live N')

  const decision = await env.step(agent, { kind: 'enter', messages: [] }, 2)
  assert.equal(decision?.kind, 'enter')

  const lostRows = env.guardRows().filter(row => row.meta?.state === 'lost')
  assert.equal(lostRows.length, 1, 'exactly one lost row')
  assert.equal(lostRows[0].meta.reason, 'service-disposed')
  assert.equal(lostRows[0].meta.realm, 'preset', 'lost row carries meta.realm = preset')
  assert.equal(lostRows[0].sessionId, undefined, 'lost row is engine-level without session ownership')

  assert.equal(ownsCompactIfNeeded(O), false, 'O own wrapper removed')
  assert.equal(O.compactIfNeeded, originalIfNeeded, 'O compactIfNeeded restored to original function')
  assert.equal(O.compactPressure, originalPressure, 'O compactPressure restored to original function')
  assert.equal(O.compactRegion, originalRegion, 'O compactRegion restored to original function')
  assert.equal(O[WRAP_KEY], undefined, 'O wrap symbol record removed')

  assert.equal(wrappedOn(N), true, 'N is wrapped')
  assert.equal(N[WRAP_KEY]?.realm, 'preset', 'N wrap record carries realm preset')
  const rows = env.guardRows()
  const lostIdx = rows.findIndex(row => row.meta?.state === 'lost' && row.meta?.reason === 'service-disposed')
  const armedIdx = rows.findIndex((row, index) => index > lostIdx && row.meta?.state === 'armed' && row.meta?.trigger === 'pre-step' && row.meta?.realm === 'preset')
  assert.ok(lostIdx >= 0 && armedIdx > lostIdx, 'lost(service-disposed) followed by armed(pre-step) for N')
  const view = await env.compactionStatus(agent)
  assert.equal(view.engine, true)
  assert.equal(view.engines, 1, 'only N remains wrapped')
  assert.equal(view.detail.healed, 1, 'sweep left zero wrapped instances, so wrapping N recovers from an outage')
  assert.equal(view.detail.realm, 'preset')
  assert.equal(view.detail.lastError, null)
  const ruleText = decision.messages.map(item => (item.content ?? []).map(part => part.text ?? '').join('')).join('\n')
  assert.ok(ruleText.includes('已被插件拦截'), 'decision rule still says 已被插件拦截 after sweep + re-arm')
})

// 14. Disposed old provider O swept FIRST, then unwrappable (frozen) live instance N fails to wrap → `engine: false`,
//     `engines: 0` (O already forgotten, N not wrapped) and the single `failed` row keeps N's per-method reason.
test('cordis: disposed old preset provider swept before frozen new instance fails with real method reason', async (t) => {
  const env = createEnv(t)
  const preset = await env.mountPresetEngine({ presetId: 'preset-replace-frozen', preStepHook: true })
  const { agent, binding } = env.createPresetAgent(preset.key, { id: 'session-fixture-preset-replace-b' })
  const O = preset.inst
  const originalIfNeeded = O.compactIfNeeded
  await env.mountRelay()

  await env.step(agent)
  assert.equal(wrappedOn(O), true)
  assert.equal((await env.compactionStatus(agent)).engines, 1)

  const next = await env.mountPresetEngine({ presetId: 'preset-replace-frozen-next' })
  const N = next.inst
  Object.freeze(N)
  assert.equal(N.ctx.fiber.state, 2, 'frozen new provider is still ACTIVE (so it is not skipped by sweep)')
  await preset.handle.dispose()
  assert.equal(O.ctx.fiber.state, 4, 'old provider O disposed (terminal state 4)')
  binding.rebind(next.key)

  await env.step(agent, { kind: 'enter', messages: [] }, 2)

  const lostRows = env.guardRows().filter(row => row.meta?.state === 'lost')
  assert.equal(lostRows.length, 1, 'one lost row for swept dead O')
  assert.equal(lostRows[0].meta.reason, 'service-disposed')
  assert.equal(lostRows[0].meta.realm, 'preset')
  assert.equal(ownsCompactIfNeeded(O), false, 'O restored by terminal sweep before N wrap attempt')
  assert.equal(O.compactIfNeeded, originalIfNeeded)
  assert.equal(wrappedOn(N), false, 'frozen N is not wrapped')

  const failedRows = env.guardRows().filter(row => row.meta?.state === 'failed')
  assert.equal(failedRows.length, 1, 'one failed row for the frozen new instance')
  assert.equal(failedRows[0].meta.realm, 'preset')
  assert.ok(failedRows[0].meta.reason.includes('compactIfNeeded'), 'failed reason carries per-method detail')
  assert.notEqual(failedRows[0].meta.reason, 'engine-unavailable')

  const view = await env.compactionStatus(agent)
  assert.equal(view.engine, false, 'engine is false when only N is resolved and it cannot be wrapped')
  assert.equal(view.engines, 0)
  assert.equal(view.detail.lastError, failedRows[0].meta.reason)
  assert.equal(failedRows[0].meta.error, failedRows[0].meta.reason)
  assert.equal(view.detail.host, 'engine-unavailable')

  // Next step still fails for the same reason: deduped failed row, no new lost rows.
  await env.step(agent, { kind: 'enter', messages: [] }, 3)
  assert.equal(env.guardRows().filter(row => row.meta?.state === 'failed').length, 1)
  assert.equal(env.guardRows().filter(row => row.meta?.state === 'lost').length, 1)
})

// 15. P2-2 C: preset provider disposed in its realm (host plane never sees `internal/service`) and `serviceFor`
//     returns undefined (no replacement): dead-instance sweep writes one `lost{service-disposed, realm: 'preset'}`.
test('cordis: disposed preset provider with no replacement is swept as service-disposed on next pre-step', async (t) => {
  const env = createEnv(t)
  const preset = await env.mountPresetEngine({ presetId: 'preset-disposed-sweep', preStepHook: true })
  const { agent } = env.createPresetAgent(preset.key, { id: 'session-fixture-preset-disposed-c' })
  const O = preset.inst
  const originalIfNeeded = O.compactIfNeeded
  await env.mountRelay()

  await env.step(agent)
  assert.equal(wrappedOn(O), true)
  assert.equal((await env.compactionStatus(agent)).engines, 1)

  await preset.handle.dispose()
  assert.notEqual(O.ctx.fiber.state, 2, 'provider fiber is no longer ACTIVE after dispose')
  env.setPresetServiceOverride(undefined) // serviceFor resolves nothing; nobody takes over
  assert.equal(env.ctx.get('compaction'), undefined, 'host plane still has no compaction engine')

  await env.step(agent, { kind: 'enter', messages: [] }, 2)

  const lostRows = env.guardRows().filter(row => row.meta?.state === 'lost')
  assert.equal(lostRows.length, 1, 'exactly one lost row from the sweep')
  assert.equal(lostRows[0].meta.reason, 'service-disposed')
  assert.equal(lostRows[0].meta.realm, 'preset', 'lost row realm comes from the wrapped record (preset), not hardcoded host')
  assert.equal(lostRows[0].sessionId, undefined)

  const view = await env.compactionStatus(agent)
  assert.equal(view.engines, 0)
  assert.equal(view.engine, false)
  assert.equal(view.detail.lostReason, 'service-disposed')
  assert.equal(ownsCompactIfNeeded(O), false, 'dead instance O methods restored')
  assert.equal(O.compactIfNeeded, originalIfNeeded)
})

// 16. Fallback (b) `realm: 'agent'` does NO identity-based replacement either: when `agent.ctx.get` starts resolving
//     a new instance N1 while O1's provider is still ACTIVE, BOTH stay wrapped (`engines: 2`, no `lost` row). Once O1's
//     provider is disposed (state 4), the next step sweeps O1 alone with `lost{service-disposed, realm: 'agent'}`.
test('cordis: fallback agent realm keeps a live old instance wrapped beside a new one and sweeps it once disposed', async (t) => {
  const env = createEnv(t)
  const realmHandles = []
  t.after(async () => {
    for (const handle of realmHandles.reverse()) {
      try { await handle.dispose() } catch { /* best effort */ }
    }
  })
  const mountIsolatedEngine = async label => {
    const realm = env.ctx.isolate('compaction')
    const handle = realm.plugin(FakeEngine, { preStepHook: true })
    realmHandles.push(handle)
    const agentCtx = realm.extend({})
    await until(() => agentCtx.get('compaction', false) !== undefined, `${label} compaction active`)
    return { agentCtx, handle, inst: rawOf(agentCtx.get('compaction', false)) }
  }

  const one = await mountIsolatedEngine('realm1')
  assert.equal(env.ctx.get('compaction'), undefined, 'host plane sees no isolated engine')

  let current1 = one.inst
  const agent1 = makeAgent({
    cwd: join(env.workspace, 'sub'), id: 'session-agent-realm-d-one', createdAt: Date.now() - 60_000,
    ctx: { get: (name, strict) => (name === 'compaction' ? current1 : one.agentCtx.get(name, strict)) },
  })

  await env.mountRelay()
  assert.equal((await env.compactionStatus(agent1)).detail.inject, 'pending', 'host inject pending: fallback (b) only')

  await env.step(agent1)
  assert.equal(wrappedOn(one.inst), true)
  assert.equal((await env.compactionStatus(agent1)).engines, 1)
  assert.ok(env.guardRows().some(row => row.meta?.state === 'armed' && row.meta?.realm === 'agent'), 'wrapped via realm agent')

  // Agent 1 now resolves a new live instance N1 while old O1's provider is STILL ACTIVE (state 2).
  const oneNext = await mountIsolatedEngine('realm1-next')
  current1 = oneNext.inst
  assert.equal(one.inst.ctx.fiber.state, 2, 'old O1 provider still ACTIVE')
  await env.step(agent1, { kind: 'enter', messages: [] }, 2)

  assert.equal(env.guardRows().filter(row => row.meta?.state === 'lost').length, 0, 'no lost row while old provider is alive')
  assert.equal(ownsCompactIfNeeded(one.inst), true, 'old O1 stays wrapped')
  assert.equal(wrappedOn(oneNext.inst), true, 'new N1 wrapped')
  assert.equal(oneNext.inst[WRAP_KEY]?.realm, 'agent')

  const bothLive = await env.compactionStatus(agent1)
  assert.equal(bothLive.engines, 2, 'both O1 and N1 counted as wrapped while both providers are live')
  assert.equal(bothLive.engine, true)
  assert.equal(bothLive.detail.healed, 0)
  assert.equal(bothLive.detail.realm, 'agent')
  assert.equal(bothLive.detail.lastError, null)

  // Now dispose old O1's provider → next step sweeps ONLY O1 with realm 'agent' from its wrap record.
  await one.handle.dispose()
  await until(() => one.inst.ctx.fiber.state === 4, 'old O1 fiber reached state 4 DISPOSED')
  await env.step(agent1, { kind: 'enter', messages: [] }, 3)

  const lostRows = env.guardRows().filter(row => row.meta?.state === 'lost')
  assert.equal(lostRows.length, 1, 'exactly one lost row, after provider termination')
  assert.equal(lostRows[0].meta.reason, 'service-disposed')
  assert.equal(lostRows[0].meta.realm, 'agent')
  assert.equal(wrappedOn(one.inst), false, 'disposed O1 restored')
  assert.equal(wrappedOn(oneNext.inst), true, 'N1 remains wrapped')
  const afterSweep = await env.compactionStatus(agent1)
  assert.equal(afterSweep.engines, 1)
  assert.equal(afterSweep.engine, true)
  assert.equal(afterSweep.detail.healed, 0, 'partial sweep never took the guard offline')
})

// 17. P3-3 + P3-4: `healed` counts only recoveries after a loss (`lossOpen`), and `meta.error` is attached only to
//     `failed` rows (and `lastError` is cleared before writing `armed`): loss → failed step → re-arm on pre-step.
test('cordis: healed counts only loss recovery and armed row after a failed step carries no meta.error', async (t) => {
  const env = createEnv(t)
  const preset1 = await env.mountPresetEngine({ presetId: 'preset-rearm-1', preStepHook: true })
  const { agent } = env.createPresetAgent(preset1.key, { id: 'session-fixture-preset-rearm-17' })
  await env.mountRelay()
  env.setMeter(390_000)

  await env.step(agent, { kind: 'enter', messages: [] }, 1)
  const attached = await env.compactionStatus(agent)
  assert.equal(attached.engine, true)
  assert.equal(attached.detail.healed, 0, 'first attach leaves healed at 0')
  assert.equal(attached.detail.lastError, null)
  const firstArmed = env.guardRows().find(row => row.meta?.state === 'armed')
  assert.ok(firstArmed, 'first attach wrote an armed row')
  assert.equal('error' in firstArmed.meta, false, 'armed row has no meta.error')

  // Lose O in its preset domain, then run a step with no engine resolvable → failed step sets lastError.
  await preset1.handle.dispose()
  env.setPresetServiceOverride(undefined)
  await env.step(agent, { kind: 'enter', messages: [] }, 2)
  const afterFail = await env.compactionStatus(agent)
  assert.equal(afterFail.engine, false)
  assert.equal(afterFail.detail.healed, 0, 'loss plus failed step does not increment healed')
  assert.equal(afterFail.detail.lastError, 'engine-unavailable', 'failed step leaves a non-null lastError')
  const failedRows = env.guardRows().filter(row => row.meta?.state === 'failed')
  assert.equal(failedRows.length, 1)
  assert.equal(failedRows[0].meta.error, 'engine-unavailable', 'failed row DOES carry meta.error')

  // A replacement preset engine arrives; the next pre-step self-heal wraps it (no host inject / internal/service involved).
  const preset2 = await env.mountPresetEngine({ presetId: 'preset-rearm-2', preStepHook: true })
  env.setPresetServiceOverride(preset2.inst)
  const decision = await env.step(agent, { kind: 'enter', messages: [] }, 3)
  assert.equal(decision?.kind, 'enter')

  const rows = env.guardRows()
  const failedIndex = rows.findIndex(row => row.meta?.state === 'failed')
  const armedAfter = rows.find((row, index) => index > failedIndex && row.meta?.state === 'armed' && row.meta?.trigger === 'pre-step')
  assert.ok(failedIndex >= 0 && armedAfter, 'an armed{trigger: pre-step} row was written after the failed row')
  assert.equal('error' in armedAfter.meta, false, 're-arm armed row carries no stale meta.error from previous step')
  assert.equal(armedAfter.meta.error, undefined)
  assert.equal(armedAfter.meta.realm, 'preset')

  const view = await env.compactionStatus(agent)
  assert.equal(view.engine, true)
  assert.equal(view.engines, 1)
  assert.equal(view.detail.lastError, null, 'detail.lastError cleared on recovery')
  assert.equal(view.detail.healed, 1, 'healed is 1 after one loss and one recovery')
  assert.equal(view.detail.lostReason, 'service-disposed', 'lostAt / lostReason kept as last-loss diagnostics')
  assert.deepEqual(preset2.inst.calls, [], 'new preset engine original compactIfNeeded ran 0 times (wrapped before engine hook)')
  const ruleText = decision.messages.map(item => (item.content ?? []).map(part => part.text ?? '').join('')).join('\n')
  assert.ok(ruleText.includes('已被插件拦截'))
})

// 18. Two live generations of the SAME presetId (DSH keeps a retired generation alive while `users > 0`, and old
//     agents do NOT auto-rebind): old agent resolves O, new agent resolves N, both providers ACTIVE. Alternating
//     steps after initial attach must produce NO `lost` rows and NO new `armed` rows (no identity-based replacement
//     in preset realm), keep `engines === 2` and `healed === 0`, and block 390k compaction for BOTH agents.
test('cordis: two live generations of the same presetId both stay wrapped with no lost or armed churn while alternately stepped', async (t) => {
  const env = createEnv(t)
  const gen1 = await env.mountPresetEngine({ presetId: 'preset-alpha', preStepHook: true })
  const gen2 = await env.mountPresetEngine({ presetId: 'preset-alpha', preStepHook: true })
  const O = gen1.inst
  const N = gen2.inst
  assert.notEqual(O, N)
  assert.notEqual(gen1.key, gen2.key)
  assert.equal(gen1.mount.presetId, gen2.mount.presetId, 'both generations belong to the same presetId')

  const { agent: oldAgent, agentKey: oldAgentKey } = env.createPresetAgent(gen1.key, { id: 'session-fixture-alpha-old-gen' })
  const { agent: newAgent, agentKey: newAgentKey } = env.createPresetAgent(gen2.key, { id: 'session-fixture-alpha-new-gen' })
  assert.equal(rawOf(env.agentPresets.serviceFor(oldAgent, 'compaction')), O, 'old agent resolves old generation O')
  assert.equal(rawOf(env.agentPresets.serviceFor(newAgent, 'compaction')), N, 'new agent resolves new generation N')

  await env.mountRelay()
  env.setMeter(390_000)

  // Dispatch `agent/pre-step` through a `scopeTarget` carrier via `stepInAgentScope` (the dsh-scope routing seam).
  const stepInScope = (agent, agentKey, turn) => stepInAgentScope(env.ctx, agent, agentKey, turn)

  // Initial attach: each engine is wrapped once on its own agent's first step (two initial `armed` rows).
  await stepInScope(oldAgent, oldAgentKey, 1)
  await stepInScope(newAgent, newAgentKey, 1)
  assert.equal(wrappedOn(O), true)
  assert.equal(wrappedOn(N), true)
  assert.equal(env.guardRows().filter(row => row.meta?.state === 'lost').length, 0)
  const armedAfterInitial = env.guardRows().filter(row => row.meta?.state === 'armed').length
  assert.equal(armedAfterInitial, 2, 'one armed row per instance on initial attach only')

  // Alternate both agents for 2 more turns each while both generations' providers stay ACTIVE.
  for (let turn = 2; turn <= 3; turn++) {
    await stepInScope(oldAgent, oldAgentKey, turn)
    await stepInScope(newAgent, newAgentKey, turn)
    const mid = await env.compactionStatus(oldAgent)
    assert.equal(mid.engines, 2, `engines stays 2 on turn ${turn}`)
    assert.equal(mid.detail.healed, 0, `healed stays 0 on turn ${turn}`)
  }

  assert.equal(env.guardRows().filter(row => row.meta?.state === 'lost').length, 0, 'zero lost rows across all steps')
  assert.equal(env.guardRows().filter(row => row.meta?.state === 'armed').length, armedAfterInitial, 'zero new armed rows during alternation')
  assert.equal(O.ctx.fiber.state, 2, 'old provider still ACTIVE')
  assert.equal(N.ctx.fiber.state, 2, 'new provider still ACTIVE')
  assert.equal(wrappedOn(O), true, 'old generation O still wrapped')
  assert.equal(wrappedOn(N), true, 'new generation N still wrapped')
  assert.deepEqual(O.calls, [], 'old generation original compaction never ran (all 390k calls blocked)')
  assert.deepEqual(N.calls, [], 'new generation original compaction never ran (all 390k calls blocked)')

  const blockedRows = env.api.stats.recent({ limit: 50, kind: 'compaction_blocked' })
  const oldBlocked = blockedRows.filter(row => row.sessionId === oldAgent.session.id)
  const newBlocked = blockedRows.filter(row => row.sessionId === newAgent.session.id)
  assert.equal(oldBlocked.length, 1, 'old generation agent has one compaction_blocked row')
  assert.equal(newBlocked.length, 1, 'new generation agent has one compaction_blocked row')
})

// 19. `lossOpen` opens ONLY when a loss leaves `liveInstances` empty (engine-level outage): losing alpha's engine
//     while beta's engine stays wrapped records `lost{service-disposed}` and `engines: 1` with `healed: 0`, and
//     re-wrapping alpha's new engine still leaves `healed: 0`. Contrast for `healed === 1` after full outage: case 17.
test('cordis: partial preset loss while another instance stays wrapped never increments healed', async (t) => {
  const env = createEnv(t)
  const alpha = await env.mountPresetEngine({ presetId: 'preset-alpha' })
  const beta = await env.mountPresetEngine({ presetId: 'preset-beta' })
  const O1 = alpha.inst
  const O2 = beta.inst
  const { agent: agentA, binding: bindingA } = env.createPresetAgent(alpha.key, { id: 'session-fixture-alpha-partial-loss' })
  const { agent: agentB } = env.createPresetAgent(beta.key, { id: 'session-fixture-beta-still-live' })
  await env.mountRelay()

  await env.step(agentA)
  await env.step(agentB)
  assert.equal(wrappedOn(O1), true)
  assert.equal(wrappedOn(O2), true)
  const initial = await env.compactionStatus(agentA)
  assert.equal(initial.engines, 2)
  assert.equal(initial.detail.healed, 0)

  await alpha.handle.dispose()
  assert.notEqual(O1.ctx.fiber.state, 2, 'O1 provider disposed')
  // `serviceFor` returns undefined for alpha while beta still resolves O2 (no global override).
  const baseServiceFor = env.agentPresets.serviceFor.bind(env.agentPresets)
  env.agentPresets.serviceFor = (agent, name) => {
    const parentKey = agent?.ctx ? scopeParentOf(scopeOf(agent.ctx)) : undefined
    if (parentKey === alpha.key) return undefined // old alpha generation lost its engine
    return baseServiceFor(agent, name)
  }
  assert.equal(env.agentPresets.serviceFor(agentA, 'compaction'), undefined)
  assert.equal(env.agentPresets.serviceFor(agentB, 'compaction'), O2)

  await env.step(agentB)

  const lostRows = env.guardRows().filter(row => row.meta?.state === 'lost')
  assert.equal(lostRows.length, 1)
  assert.equal(lostRows[0].meta.reason, 'service-disposed')
  assert.equal(lostRows[0].meta.realm, 'preset')
  assert.equal(wrappedOn(O1), false, 'dead O1 swept and restored')
  assert.equal(wrappedOn(O2), true, 'O2 still wrapped')
  const mid = await env.compactionStatus(agentB)
  assert.equal(mid.engines, 1, 'O2 keeps engines at 1')
  assert.equal(mid.engine, true)
  assert.equal(mid.detail.healed, 0, 'guard never went offline → healed stays 0')

  // Alpha gets a new live instance and is wrapped again: still not a recovery from offline.
  const alphaNext = await env.mountPresetEngine({ presetId: 'preset-alpha' })
  const N1 = alphaNext.inst
  bindingA.rebind(alphaNext.key)
  await env.step(agentA)

  assert.equal(wrappedOn(N1), true)
  assert.equal(wrappedOn(O2), true)
  const after = await env.compactionStatus(agentB)
  assert.equal(after.engines, 2)
  assert.equal(after.engine, true)
  assert.equal(after.detail.healed, 0, 'recovery after partial loss is not counted in healed')
  assert.equal(env.guardRows().filter(row => row.meta?.state === 'lost').length, 1)
})

// 20. Terminal-state sweep boundary (0 PENDING, 1 LOADING, 2 ACTIVE, 3 FAILED, 4 DISPOSED, 5 UNLOADING):
//     Part 1 uses a REAL cordis fiber in state 1 (LOADING) whose async `init` is still pending while `compaction` is
//     already in `reflect.store` — a wrapped instance in state 1 is NOT swept. Part 2 uses a preset-realm engine in
//     real state 4 (DISPOSED) — host hooks never saw it, so the next-step sweep records `lost{service-disposed}`.
test('cordis: sweep skips a real LOADING (state 1) wrapped engine and sweeps a DISPOSED (state 4) one', async (t) => {
  const env = createEnv(t)
  let releaseGate
  const gate = new Promise(resolve => { releaseGate = resolve })
  class LoadingEngine extends FakeEngine {
    async *[Symbol.for('cordis.init')]() {
      yield () => {} // registered cleanly; async init blocks below while service is already provided
      await gate
    }
  }
  const handle = env.ctx.plugin(LoadingEngine)
  t.after(async () => {
    releaseGate() // never block teardown on a pending gate
    try { await handle.dispose() } catch { /* best effort */ }
  })

  const inst = await until(() => {
    const value = env.ctx.get('compaction', false)
    return value === undefined ? null : rawOf(value)
  }, 'LOADING provider registered compaction in store')
  assert.equal(inst.ctx.fiber.state, 1, 'real cordis fiber is state 1 LOADING with service already in store')

  await env.mountRelay()
  await env.step()
  assert.equal(wrappedOn(inst), true, 'instance wrapped while provider is in LOADING')
  assert.equal(inst.ctx.fiber.state, 1, 'still LOADING before next step')

  // Second step while still LOADING: sweep must NOT touch it.
  await env.step()
  assert.equal(inst.ctx.fiber.state, 1)
  assert.equal(wrappedOn(inst), true, 'LOADING (state 1) instance NOT unwrapped by sweep')
  assert.equal(env.guardRows().filter(row => row.meta?.state === 'lost').length, 0, 'no lost row while LOADING')
  assert.equal((await env.compactionStatus()).engines, 1)
  assert.equal((await env.compactionStatus()).detail.healed, 0)

  // Let async init finish → provider becomes ACTIVE (state 2); wrapper stays on the same instance (no loss/heal).
  releaseGate()
  await until(() => inst.ctx.fiber.state === 2, 'provider fiber ACTIVE after gate release')
  await env.step()
  assert.equal(wrappedOn(inst), true)
  assert.equal(env.guardRows().filter(row => row.meta?.state === 'lost').length, 0)
  assert.equal((await env.compactionStatus()).detail.healed, 0)

  // Part 2: preset-realm provider disposed to real state 4 (no host internal/service or ctx.inject cleanup) → sweep.
  const envB = createEnv(t)
  const preset = await envB.mountPresetEngine({ presetId: 'preset-terminal-sweep' })
  const { agent: agentB } = envB.createPresetAgent(preset.key, { id: 'session-fixture-terminal-sweep-4' })
  const O = preset.inst
  await envB.mountRelay()
  await envB.step(agentB)
  assert.equal(wrappedOn(O), true)
  assert.equal(O.ctx.fiber.state, 2, 'O provider ACTIVE before dispose')

  await preset.handle.dispose()
  await until(() => O.ctx.fiber.state === 4, 'preset provider fiber reached state 4 DISPOSED')
  envB.setPresetServiceOverride(undefined)
  await envB.step(agentB)

  const lostRows = envB.guardRows().filter(row => row.meta?.state === 'lost')
  assert.equal(lostRows.length, 1, 'exactly one lost row from sweeping state 4 provider')
  assert.equal(lostRows[0].meta.reason, 'service-disposed')
  assert.equal(lostRows[0].meta.realm, 'preset')
  assert.equal(wrappedOn(O), false, 'disposed preset instance restored')
  assert.equal((await envB.compactionStatus(agentB)).engine, false)
  assert.equal((await envB.compactionStatus(agentB)).engines, 0)
})

// 21. `lost{dispose}` realm semantics: a single common wrap realm is written as `meta.realm`; when live wrapped
//     instances span more than one realm, `meta.realm` is omitted (global teardown, not one realm's loss).
test('cordis: lost dispose row carries its common realm or omits realm when multiple realms are wrapped', async (t) => {
  // Single wrapped realm ('preset'):
  const envA = createEnv(t)
  const presetA = await envA.mountPresetEngine({ presetId: 'preset-alpha' })
  const { agent: agentA } = envA.createPresetAgent(presetA.key, { id: 'session-fixture-dispose-single-realm' })
  const apiA = await envA.mountRelay()
  await envA.step(agentA)
  assert.equal((await envA.compactionStatus(agentA)).engines, 1)
  apiA.dispose()
  const lostA = envA.guardRows().filter(row => row.meta?.state === 'lost' && row.meta?.reason === 'dispose')
  assert.equal(lostA.length, 1)
  assert.equal(lostA[0].meta.realm, 'preset', 'homogeneous preset-only teardown writes meta.realm = preset')

  // Two wrapped realms ('host' via ctx.inject + 'preset' via serviceFor):
  const envB = createEnv(t)
  const hostB = await envB.mountEngine()
  const presetB = await envB.mountPresetEngine({ presetId: 'preset-beta' })
  const { agent: agentB } = envB.createPresetAgent(presetB.key, { id: 'session-fixture-dispose-multi-realm' })
  const apiB = await envB.mountRelay()
  await until(async () => (await envB.compactionStatus()).engine === true, 'host engine wrapped on mount')
  await envB.step(agentB)
  assert.equal(wrappedOn(hostB.inst), true, 'host instance wrapped')
  assert.equal(wrappedOn(presetB.inst), true, 'preset instance wrapped')
  assert.equal((await envB.compactionStatus(agentB)).engines, 2, 'both realms wrapped before dispose')

  apiB.dispose()
  const lostB = envB.guardRows().filter(row => row.meta?.state === 'lost' && row.meta?.reason === 'dispose')
  assert.equal(lostB.length, 1)
  assert.equal('realm' in lostB[0].meta, false, 'multi-realm teardown omits meta.realm')
  assert.equal(lostB[0].meta.realm, undefined)
})

// 22. Preset provider in LOADING (`state: 1`, async init pending, `compaction` already in store, constructor hooks
//     already registered) is accepted by `resolveAgentEngine` path (a) and wrapped on the very first pre-step —
//     closing the pre-ACTIVE protection window where the engine's own `agent/pre-step` hook would otherwise compact.
test('cordis: preset engine in LOADING (state 1) is wrapped pre-ACTIVE and blocks 390k with no failed row', async (t) => {
  const env = createEnv(t)
  let releaseGate
  const gate = new Promise(resolve => { releaseGate = resolve })
  class LoadingPresetEngine extends FakeEngine {
    async *[Symbol.for('cordis.init')]() {
      yield () => {}
      await gate
    }
  }
  // Registered after createEnv's teardown → runs first (LIFO) so async init never hangs disposal.
  t.after(() => { releaseGate() })

  const preset = await env.mountPresetEngine({ presetId: 'preset-loading-wrap', engineClass: LoadingPresetEngine, preStepHook: true })
  const O = preset.inst
  const { agent, agentKey } = env.createPresetAgent(preset.key, { id: 'session-fixture-preset-loading-1' })
  assert.equal(O.ctx.fiber.state, 1, 'provider fiber is real state 1 LOADING with service already in store')
  assert.equal(rawOf(env.agentPresets.serviceFor(agent, 'compaction')), O, 'serviceFor resolves the LOADING instance')
  await env.mountRelay()
  env.setMeter(390_000)

  await stepInAgentScope(env.ctx, agent, agentKey, 1)

  assert.equal(O.ctx.fiber.state, 1, 'still LOADING after first pre-step (gate unreleased)')
  assert.equal(wrappedOn(O), true, 'LOADING preset instance is wrapped immediately (pre-ACTIVE)')
  assert.equal(O[WRAP_KEY]?.realm, 'preset')
  const armedRows = env.guardRows().filter(row => row.meta?.state === 'armed')
  assert.equal(armedRows.length, 1, 'exactly one armed row')
  assert.equal(armedRows[0].meta.trigger, 'pre-step')
  assert.equal(armedRows[0].meta.realm, 'preset')
  assert.equal(env.guardRows().filter(row => row.meta?.state === 'failed').length, 0, 'no failed rows while LOADING wrap succeeded')
  const view = await env.compactionStatus(agent)
  assert.equal(view.engine, true)
  assert.equal(view.engines, 1)
  assert.equal(view.detail.healed, 0, 'first attach during LOADING is not a heal')
  assert.equal(view.detail.realm, 'preset')
  assert.equal(view.detail.lastError, null)
  assert.deepEqual(O.calls, [], 'original compactIfNeeded never ran on the 390k step')
  const blocked = env.api.stats.recent({ limit: 50, kind: 'compaction_blocked' }).filter(row => row.sessionId === agent.session.id)
  assert.equal(blocked.length, 1, 'one compaction_blocked row from the LOADING engine hook at 390k')

  // Opening the gate transitions state 1 → state 2 on the same instance: wrapper stays, no churn.
  releaseGate()
  await until(() => O.ctx.fiber.state === 2, 'LOADING preset provider reaches ACTIVE (state 2)')
  await stepInAgentScope(env.ctx, agent, agentKey, 2)
  assert.equal(wrappedOn(O), true, 'same instance stays wrapped after reaching ACTIVE')
  assert.equal(env.guardRows().filter(row => row.meta?.state === 'lost').length, 0)
  assert.equal(env.guardRows().filter(row => row.meta?.state === 'armed').length, 1, 'no re-arm on LOADING → ACTIVE transition')
  assert.equal(env.guardRows().filter(row => row.meta?.state === 'failed').length, 0)
  assert.equal((await env.compactionStatus(agent)).detail.healed, 0)
})

// 23. UNLOADING (`state: 5`) during `restart()` keeps old instance O wrapped: its old listeners may still be in the
//     waterfall chain until disposers complete, so neither the sweep (state 5) nor the ACTIVE-only replacement
//     probe may retire O yet. Once restart completes (state 2, new instance N), next step retires O and wraps N.
test('cordis: UNLOADING (state 5) during preset restart keeps old engine wrapped and blocking until reload completes', async (t) => {
  const env = createEnv(t)
  const preset = await env.mountPresetEngine({ presetId: 'preset-unloading', preStepHook: true })
  const { agent, agentKey } = env.createPresetAgent(preset.key, { id: 'session-fixture-preset-unloading-5' })
  const O = preset.inst
  await env.mountRelay()
  env.setMeter(390_000)

  await stepInAgentScope(env.ctx, agent, agentKey, 1)
  assert.equal(wrappedOn(O), true)
  assert.deepEqual(O.calls, [], 'initial 390k step blocked')

  // Fire restart() WITHOUT awaiting, then step synchronously: fiber is state 5 and old listener is still in hooks.
  const restarting = preset.handle.restart()
  assert.equal(O.ctx.fiber.state, 5, 'synchronously in state 5 UNLOADING after calling restart()')
  await stepInAgentScope(env.ctx, agent, agentKey, 2)

  assert.equal(wrappedOn(O), true, 'old instance O still wrapped throughout UNLOADING')
  assert.equal(ownsCompactIfNeeded(O), true, 'O wrapper property not removed during UNLOADING')
  assert.deepEqual(O.calls, [], 'old engine original compactIfNeeded never ran during UNLOADING')
  assert.equal(env.guardRows().filter(row => row.meta?.state === 'lost').length, 0, 'no lost rows during UNLOADING')
  const blockedRows = env.api.stats.recent({ limit: 50, kind: 'compaction_blocked' }).filter(row => row.sessionId === agent.session.id)
  assert.equal(blockedRows.length, 1, '390k compaction still blocked during UNLOADING (one compaction_blocked row)')

  // Restart settles: fiber ACTIVE (state 2) with new N on the same ctx → next step retires O, wraps N, engines = 1.
  await restarting
  await until(() => O.ctx.fiber.state === 2, 'restarted preset fiber ACTIVE')
  const N = rawOf(env.agentPresets.serviceFor(agent, 'compaction'))
  assert.notEqual(N, O, 'restart constructed a new engine instance N')
  await stepInAgentScope(env.ctx, agent, agentKey, 3)

  assert.equal(ownsCompactIfNeeded(O), false, 'old O restored once restart completed and next step ran')
  assert.equal(wrappedOn(N), true, 'new N wrapped')
  assert.equal(N[WRAP_KEY]?.realm, 'preset')
  const lostRows = env.guardRows().filter(row => row.meta?.state === 'lost')
  assert.equal(lostRows.length, 1, 'one lost row total across the whole restart')
  assert.equal(lostRows[0].meta.reason, 'service-replaced', 'same fiber restarted: old instance retired via service-replaced')
  assert.equal(lostRows[0].meta.realm, 'preset')
  const view = await env.compactionStatus(agent)
  assert.equal(view.engine, true)
  assert.equal(view.engines, 1)
  assert.deepEqual(N.calls, [], 'new engine N also intercepts compaction (its original never runs)')
})

// 24. Same-fiber in-place restart (`await restart()`): O and N share `inst.ctx`, store slot moved to N while fiber
//     is ACTIVE again, so the ACTIVE-only realm self-resolution probe retires O as `service-replaced` and wraps N.
test('cordis: same-fiber restart retires old wrapped instance as service-replaced and wraps new one', async (t) => {
  const env = createEnv(t)
  const preset = await env.mountPresetEngine({ presetId: 'preset-restart-replace', preStepHook: true })
  const { agent, agentKey } = env.createPresetAgent(preset.key, { id: 'session-fixture-preset-restart-replace' })
  const O = preset.inst
  await env.mountRelay()
  env.setMeter(390_000)

  await stepInAgentScope(env.ctx, agent, agentKey, 1)
  assert.equal(wrappedOn(O), true)
  assert.equal((await env.compactionStatus(agent)).detail.healed, 0)

  await preset.handle.restart()
  assert.equal(O.ctx.fiber.state, 2, 'same provider fiber is ACTIVE again after restart')
  const N = rawOf(env.agentPresets.serviceFor(agent, 'compaction'))
  assert.notEqual(N, O)
  assert.equal(N.ctx, O.ctx, 'old O and new N share the same fiber context (in-place reload)')

  await stepInAgentScope(env.ctx, agent, agentKey, 2)

  assert.equal(ownsCompactIfNeeded(O), false, 'O restored and forgotten via realm self-resolution')
  assert.equal(wrappedOn(O), false)
  assert.equal(wrappedOn(N), true, 'new N wrapped')
  const lostRows = env.guardRows().filter(row => row.meta?.state === 'lost')
  assert.equal(lostRows.length, 1, 'exactly one lost row')
  assert.equal(lostRows[0].meta.reason, 'service-replaced')
  assert.equal(lostRows[0].meta.realm, 'preset')
  const view = await env.compactionStatus(agent)
  assert.equal(view.engine, true)
  assert.equal(view.engines, 1, 'engines does not double-count O and N')
  // O was the sole wrapped instance: retiring it emptied liveInstances (lossOpen=true), so wrapping N in the
  // same heal step consumes lossOpen as an engine-level outage recovery (+1 by the lossOpen definition).
  assert.equal(view.detail.healed, 1, 'O retirement zeroed wrapped instances → N wrap increments healed to 1')
  assert.equal(view.detail.lastError, null)
})

// 25. Same-fiber restart where the new instance N is UNWRAPPABLE (frozen): old O is still retired (`service-replaced`,
//     restored), N fails to wrap → `engine: false`, `engines: 0`, `failed` carries N's real per-method reason.
test('cordis: same-fiber restart to a frozen new instance retires old one and leaves guard false with real failed reason', async (t) => {
  const env = createEnv(t)
  let freezeOnConstruct = false
  class RestartFreezeEngine extends FakeEngine {
    constructor(ctx, options = {}) {
      super(ctx, options)
      if (freezeOnConstruct) Object.freeze(this)
    }
  }
  const preset = await env.mountPresetEngine({ presetId: 'preset-restart-frozen', engineClass: RestartFreezeEngine, preStepHook: true })
  const { agent, agentKey } = env.createPresetAgent(preset.key, { id: 'session-fixture-preset-restart-frozen' })
  const O = preset.inst
  await env.mountRelay()

  await stepInAgentScope(env.ctx, agent, agentKey, 1)
  assert.equal(wrappedOn(O), true)

  freezeOnConstruct = true
  await preset.handle.restart()
  const N = rawOf(env.agentPresets.serviceFor(agent, 'compaction'))
  assert.notEqual(N, O)
  assert.equal(Object.isFrozen(N), true, 'reloaded instance N is frozen')
  assert.equal(N.ctx.fiber.state, 2, 'new provider fiber is ACTIVE (state 2)')

  await stepInAgentScope(env.ctx, agent, agentKey, 2)

  assert.equal(ownsCompactIfNeeded(O), false, 'old O restored by same-realm replacement before N wrap attempt')
  assert.equal(wrappedOn(N), false, 'frozen N is not wrapped')
  const lostRows = env.guardRows().filter(row => row.meta?.state === 'lost')
  assert.equal(lostRows.length, 1)
  assert.equal(lostRows[0].meta.reason, 'service-replaced')
  assert.equal(lostRows[0].meta.realm, 'preset')

  const failedRows = env.guardRows().filter(row => row.meta?.state === 'failed')
  assert.equal(failedRows.length, 1)
  assert.equal(failedRows[0].meta.realm, 'preset')
  assert.ok(failedRows[0].meta.reason.includes('compactIfNeeded'), 'failed reason carries per-method detail')
  assert.notEqual(failedRows[0].meta.reason, 'engine-unavailable')
  assert.equal(failedRows[0].meta.error, failedRows[0].meta.reason)

  const view = await env.compactionStatus(agent)
  assert.equal(view.engine, false)
  assert.equal(view.engines, 0)
  assert.equal(view.detail.lastError, failedRows[0].meta.reason)
  assert.equal(view.detail.healed, 0, 'lossOpen never consumed because nothing wrapped')
  assert.equal(view.detail.host, 'engine-unavailable')
})
