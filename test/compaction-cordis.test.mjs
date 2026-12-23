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
 * `lost` → `armed(inject)` pairing), and two production-order cases (engine
 * registered before the relay) for the prepended heal-only hooks on pre-step
 * and overflow `request-error`. Case 9 reproduces DSH web-app's REAL preset topology
 * with vendored `@deepseek-ai/dsh-scope` (`createScope` + `bindScopeParent`): `agent.ctx`
 * is linked to its preset only via dsh-scope parent keys, so `agent.ctx.get('compaction')`
 * is undefined, host `inject` stays PENDING, and `agentPresets.serviceFor` resolves and
 * wraps the preset engine (`realm: 'preset'`). Case 10 covers fallback (b) via `agent.ctx.get`
 * when `serviceFor` resolves nothing, and case 11 covers `serviceFor` returning a torn-down
 * provider fiber (state !== 2 → not wrapped, one `failed{realm: 'preset'}` row).
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context, Service } from './vendor/node_modules/@deepseek-ai/cordis/lib/index.js'
import { createScope, bindScopeParent, scopeOf, scopeParentOf } from './vendor/node_modules/@deepseek-ai/dsh-scope/lib/index.js'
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
  const step = (agent = defaultAgent(), inner = { kind: 'enter', messages: [] }) =>
    ctx.waterfall('agent/pre-step', { agent, turn: 1, step: 1, messages: [], signal: undefined }, async () => inner)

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
    const handle = realm.plugin(FakeEngine, options)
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
  assert.ok(c.detail.healed >= 1, 'healed counter reflects re-arming after loss')
})

// 4. Losing only the `ctx.inject` child fiber (host still healthy, engine still provided):
//    pre-step self-heals before the next call reaches the backend.
test('cordis: losing the compaction inject child fiber self-heals on the next agent/pre-step', async (t) => {
  const env = createEnv(t)
  await env.mountEngine()
  await env.mountRelay()
  await until(async () => (await env.compactionStatus()).engine === true, 'initially armed')
  const inst = env.rawOf()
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
  assert.ok(c.detail.healed >= 1)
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
  assert.ok(after.detail.healed >= healedBefore + 1, 'healed counter increased')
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
  assert.ok(after.detail.healed >= 1)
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

// 11. `agentPresets.serviceFor` returns an engine whose providing fiber has been torn down (not ACTIVE,
//     state !== 2): the guard must NOT wrap that stale instance and records one `failed{realm: 'preset'}` row.
test('cordis: serviceFor returning a torn-down preset provider is not wrapped and records one failed row (realm preset)', async (t) => {
  const env = createEnv(t)
  const preset = await env.mountPresetEngine({ presetId: 'preset-torn', preStepHook: true })
  const { agent } = env.createPresetAgent(preset.key, { id: 'session-fixture-preset-torn-agent' })
  await env.mountRelay()

  const staleInst = preset.inst
  await preset.handle.dispose()
  assert.notEqual(staleInst.ctx.fiber.state, 2, 'provider fiber is torn down (state !== 2)')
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
