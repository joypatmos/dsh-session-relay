/**
 * Host wiring (docs/PLAN.md §16): the plugin as cordis and the DSH Loader see
 * it. `index.js` is mounted through its public `apply` on a minimal fake
 * context — the route under the web-server prefix, its removal when the
 * effect is disposed, the five tools, the three listeners — with the two
 * persistence paths: the config editor (native) and the file fallback when
 * the optional `@deepseek-ai/schemastery` peer is absent.
 *
 * The cordis contract encoded here is the documented one of DSH 0.2.2-rc.5
 * (cordis 4.1.0 / cordis-plugin-loader 1.1.0):
 *
 * - The Loader unwraps a module with `exports.default ?? exports`, so a
 *   default export hides the sibling `Config` / `inject` / `name` exports.
 * - A plugin body may return a disposer or nothing; anything else fails the
 *   fiber with `TypeError: Invalid effect`.
 * - A plugin with `Config` receives the schema's output (volatile references
 *   on `.volatile()` fields); a volatile-only change updates those references
 *   in place and emits `loader/volatile-update` to the owning fiber.
 *
 * When the real cordis is resolvable (next to this package, or from
 * `$DSH_INSTALL_DIR`) the same plugin is mounted on it as well.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import Module, { createRequire } from 'node:module'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

import * as entry from '../index.js'
import { START_DELAY_MS } from '../index.js'
import { defaultConfig, isVolatileRef, validateConfig } from '../src/config.js'
import { PREFIX } from '../src/http.js'
import {
  demoConfig, fakeWebServer, makeAgent, makeCtx, mountPlugin, preStep, tempHome, volatileRefs, withEnv,
} from './helpers.mjs'

const ORIGIN = 'http://127.0.0.1:54216'
const JSON_HEADERS = { origin: ORIGIN, 'content-type': 'application/json' }
const SCHEMA = '@deepseek-ai/schemastery'
const TOOL_NAMES = ['relay_status', 'relay_route', 'relay_lead', 'relay_worker', 'relay_stats', 'relay_reviewers', 'relay_handoff_check']
const EVENTS = ['internal/service', 'agent/pre-step', 'agent/turn-stopping', 'agent/request-error', 'agent/created', 'loader/volatile-update']
const relayNotices = decision => decision.messages.filter(item => item.source?.kind === 'session-relay')
/** The write side of a cosmokit volatile reference (what `updateVolatile` calls). */
const WRITE = Symbol.for('cosmokit.volatile.write')

/** Resolve an optional DSH package: from this package, or from the running installation. */
function resolveDsh(id) {
  const anchors = [import.meta.url]
  if (process.env.DSH_INSTALL_DIR) anchors.push(pathToFileURL(join(process.env.DSH_INSTALL_DIR, 'package.json')).href)
  for (const anchor of anchors) {
    try {
      return createRequire(anchor).resolve(id)
    } catch { /* try the next anchor */ }
  }
  return null
}

/** What cordis accepts from a plugin body: nothing, or a disposer. */
function acceptedByCordis(effect) {
  return effect === undefined || effect === null || typeof effect === 'function'
}

/** The prefix route the plugin registered on a fake web server. */
function routeOf(server) {
  const route = server.routes.find(item => item.kind === 'prefix' && item.path === PREFIX)
  assert.ok(route, `the plugin registers one prefix route ${PREFIX}`)
  return route
}

/** One request through the registered route, the way the web server dispatches it. */
async function dispatch(server, method, path, body, headers = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(body)])
  req.url = path
  req.method = method
  req.headers = { host: '127.0.0.1:54216', ...(method === 'GET' ? {} : JSON_HEADERS), ...headers }
  const res = { headersSent: false, status: 0, text: '', writeHead(status) { this.status = status }, end(text) { this.text = String(text ?? ''); this.headersSent = true } }
  const matched = await server.dispatch(req, res)
  return { matched, status: res.status, text: res.text, json: () => JSON.parse(res.text) }
}

/** A mounted plugin on a temp home, its workspace in a second temp directory. */
function world(label) {
  const home = tempHome(`${label}-home`)
  const workspace = tempHome(`${label}-ws`)
  mkdirSync(workspace, { recursive: true })
  return { home, workspace }
}

test('the module is the plugin the Loader mounts: named exports, no default export', () => {
  // `Loader.unwrapExports(moduleNamespace)`: `exports.default ?? exports`.
  const loaded = entry.default ?? entry
  assert.equal(loaded, entry, 'a default export would hide Config / inject / name from the Loader')
  assert.equal('default' in entry, false)
  assert.equal(typeof entry.apply, 'function')
  assert.equal(entry.apply.length >= 1, true, 'apply(ctx, config)')
  assert.equal(entry.name, 'session-relay')
  assert.deepEqual([...entry.inject], ['tools', 'tokenMeter', 'llm'], 'the services the plugin is gated on')
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(entry.version, pkg.version)
  assert.equal(START_DELAY_MS, 30_000, 'the first automatic backfill starts 30 s after mount')
  // The schema is exported exactly when the optional peer resolved.
  const status = entry.schemaStatus()
  assert.equal(status.available, entry.Config !== undefined)
  assert.equal(status.available, status.reason === null)
  if (entry.Config !== undefined) {
    assert.equal(entry.Config['~standard'].vendor, 'schemastery', 'a Standard Schema: what cordis validates the row config with')
    assert.deepEqual(Object.keys(entry.Config.dict), Object.keys(defaultConfig()), 'one schema field per configuration field')
    assert.equal(typeof pkg.peerDependencies[SCHEMA], 'string', 'the schema package is declared')
    assert.equal(pkg.peerDependenciesMeta[SCHEMA].optional, true, '…as an optional peer')
  }
})

test('apply hands cordis a mountable plugin: route, tools and listeners on a minimal context', async () => {
  const server = fakeWebServer({ origin: ORIGIN })
  const made = makeCtx({ pressure: 460_000, webServer: server })
  const { home, workspace } = world('wiring')
  const result = withEnv('DSH_HOME', home, () => entry.apply(made.ctx, demoConfig(workspace)))
  assert.equal(acceptedByCordis(result), true, `apply returned a ${typeof result}; cordis fails a fiber on anything but a disposer`)
  assert.equal(result, undefined, 'the mounted API is reached through mount(), not through the plugin body')

  // One injection, of exactly the web server, owning the prefix route.
  assert.deepEqual(made.injects.map(record => record.names), [['webServer'], ['compaction']])
  const route = routeOf(server)
  assert.equal(typeof route.handler, 'function')
  assert.equal(server.routes.length, 1)
  const health = await dispatch(server, 'GET', `${PREFIX}/health`)
  assert.equal(health.matched, true)
  assert.equal(health.status, 200)
  assert.deepEqual([health.json().ok, health.json().version, health.json().active], [true, entry.version, true])
  assert.equal(Number.isInteger(health.json().uptimeMs) && health.json().uptimeMs >= 0, true)
  assert.equal((await dispatch(server, 'GET', `${PREFIX}/nope`)).status, 404, 'the handler answers unknown paths under its prefix itself')
  const state = (await dispatch(server, 'GET', `${PREFIX}/state`)).json()
  const untilFirstBackfill = state.backfill.nextAutoAt - state.generatedAt
  assert.ok(untilFirstBackfill > START_DELAY_MS - 1_000 && untilFirstBackfill <= START_DELAY_MS, `the first automatic backfill is armed for +30 s (${untilFirstBackfill} ms)`)
  assert.equal(state.persistence.mode, 'file', 'a plain config has no volatile references: the fallback is used and reported')
  assert.equal(state.persistence.reason, entry.Config === undefined ? 'schemastery-not-resolvable' : 'no-volatile-refs')

  // Five tools with a closed parameter schema and a render hook.
  assert.deepEqual([...made.tools.keys()], TOOL_NAMES)
  for (const tool of made.tools.values()) {
    assert.equal(tool.parameters.type, 'object', tool.name)
    assert.equal(tool.parameters.additionalProperties, false, tool.name)
    assert.equal(typeof tool.output.render, 'function', tool.name)
    assert.equal(typeof tool.execute, 'function', tool.name)
    assert.equal(typeof tool.description, 'string')
    assert.deepEqual(tool.output.render({}, { ok: true }), [{ type: 'text', text: '{\n  "ok": true\n}' }])
  }
  assert.deepEqual(Object.keys(made.tools.get('relay_route').parameters.properties), ['provider', 'model', 'reasoningEffort'])
  assert.deepEqual(made.tools.get('relay_route').parameters.required, ['provider', 'model'])

  // The compaction-service listener, the (prepended heal-only + main) pre-step guard, the turn-stopping nudge,
  // the (prepended heal-only + main) failover request-error hooks, the resume sweep and the volatile update.
  // `listeners` maps each event type to its array of listeners (prepend-aware, like cordis).
  assert.deepEqual([...made.listeners.keys()], EVENTS)
  for (const type of EVENTS) assert.ok(Array.isArray(made.listeners.get(type)), `${type} stores an array of listeners`)
  assert.equal(made.listeners.get('agent/pre-step').length, 2, 'prepended heal-only hook plus main pre-step listener')
  assert.equal(made.listeners.get('agent/request-error').length, 2, 'prepended heal-only hook plus main request-error listener')
  assert.equal(made.listeners.get('agent/created').length, 1)
  assert.equal(made.listeners.get('agent/turn-stopping').length, 1)
  assert.equal(relayNotices(await preStep(made, { agent: makeAgent({ cwd: workspace }) })).length, 1, 'the guard is live')
  assert.equal((await made.tools.get('relay_status').execute({}, { agent: makeAgent({ cwd: workspace }) })).inProject, true)

  // Disposal runs the effects newest first: the plugin flushes, the route goes away.
  await made.runEffects()
  assert.equal(server.routes.length, 0, 'the prefix route is unregistered with its effect')
  assert.equal((await dispatch(server, 'GET', `${PREFIX}/health`)).matched, false)
  const sessions = join(home, 'session-relay', 'sessions.json')
  assert.equal(existsSync(sessions), true, 'the plugin effect flushed the session index')
  assert.equal(readFileSync(sessions, 'utf8').includes('"session-fixture-1"'), true)
  const after = await new Promise((resolve) => {
    const req = Readable.from([])
    req.url = `${PREFIX}/state`
    req.method = 'GET'
    req.headers = {}
    route.handler(req, { headersSent: false, writeHead(status) { this.status = status }, end(text) { resolve(JSON.parse(text)) } })
  })
  assert.equal(after.backfill.nextAutoAt, null, 'disposal cleared the backfill timers')
  assert.equal(after.backfill.auto, true)
})

test('a web server that appears later gets the route; the plugin is usable meanwhile', async () => {
  const made = makeCtx({ pressure: 460_000 })
  const { home, workspace } = world('wiring-late')
  withEnv('DSH_HOME', home, () => entry.apply(made.ctx, demoConfig(workspace)))
  assert.deepEqual(made.injects.map(record => [record.names, record.scope === null]), [[['webServer'], true], [['compaction'], true]], 'the injection waits for the service')
  assert.equal(made.effects.length, 1, 'only the plugin own effect exists so far')
  assert.deepEqual([...made.tools.keys()], TOOL_NAMES, 'tools do not depend on the web server')
  assert.equal(relayNotices(await preStep(made, { agent: makeAgent({ cwd: workspace }) })).length, 1)

  const server = fakeWebServer({ origin: ORIGIN })
  made.ctx.services.webServer = server
  made.flushInjects()
  assert.equal(made.injects[0].scope === null, false)
  routeOf(server)
  assert.equal((await dispatch(server, 'GET', `${PREFIX}/version`)).status, 200)
  await made.runEffects()
  assert.equal(server.routes.length, 0)
})

/**
 * The plugin on a Loader-like volatile configuration. With the real schema
 * the references are what cordis would hand `apply`; otherwise look-alikes.
 * The returned editor behaves like DSH's: the candidate is derived from the
 * entry's raw config, validated by the schema, and committed into the
 * references — the test then plays the Loader's `loader/volatile-update`.
 */
function nativeWorld(t, { reject } = {}) {
  const { home, workspace } = world('wiring-native')
  // The Loader's entry: its raw config is what the schema made the references from.
  const raw = () => demoConfig(workspace)
  const entryObject = { options: { id: 'session-relay', name: '@joypatmos/dsh-session-relay', config: raw() } }
  const real = entry.Config !== undefined
  if (!real) t.diagnostic('real schemastery is not resolvable here: the native path runs on look-alike volatile references')
  const edits = []
  let config // the volatile references cordis hands apply()
  let fake // the look-alike store behind them when the real schema is absent
  const editor = {
    edits,
    async edit(target, change) {
      if (reject !== undefined) throw typeof reject === 'function' ? reject(home) : reject
      const next = change(structuredClone(target.options.config ?? {}), {})
      if (real) entry.Config(next) // fiber.resolveConfig(): the Loader validates the candidate
      edits.push({ target, next })
      target.options.config = structuredClone(next)
      // A volatile-only change keeps the reference objects and updates their values.
      if (real) {
        const resolved = entry.Config(next)
        for (const key of Object.keys(defaultConfig())) config[key][WRITE](resolved[key].get())
      } else {
        fake.commit(next)
      }
    },
  }
  const made = makeCtx({ webServer: fakeWebServer({ origin: ORIGIN }), pressure: 460_000, entry: entryObject, editor })
  if (real) {
    config = entry.Config(raw())
    withEnv('DSH_HOME', home, () => entry.apply(made.ctx, config))
  } else {
    fake = volatileRefs(raw())
    config = fake.refs
    mountPlugin(made.ctx, config, { home, schemaAvailable: true })
  }
  const server = made.ctx.services.webServer
  const get = async path => (await dispatch(server, 'GET', `${PREFIX}${path}`)).json()
  const post = (path, body = '{}') => dispatch(server, 'POST', `${PREFIX}${path}`, body)
  /** The Loader's volatile commit: the values are already in, the fiber is told. */
  const volatileUpdate = () => made.listeners.get('loader/volatile-update')[0]([['thresholdTokens'], ['softThresholdTokens'], ['emergencyThresholdTokens']])
  return { made, server, home, workspace, entryObject, editor, real, config, get, post, volatileUpdate }
}

test('native wiring: the config editor saves a complete validated config that stays live', async (t) => {
  const { made, config, home, workspace, entryObject, editor, real, get, post, volatileUpdate } = nativeWorld(t)
  assert.deepEqual((await get('/state')).persistence, { mode: 'native', reason: 'schema+config-editor', schemaAvailable: true })
  assert.equal((await get('/config')).config.thresholdTokens, 450_000)
  const agent = id => makeAgent({ cwd: workspace, id })
  assert.equal(relayNotices(await preStep(made, { agent: agent('session-fixture-before') })).length, 1)

  const saved = await post('/config', JSON.stringify({ thresholdTokens: 200_000, softThresholdTokens: 180_000, emergencyThresholdTokens: 240_000, later: 'dropped' }))
  assert.equal(saved.status, 200, saved.text)
  assert.deepEqual([saved.json().ok, saved.json().persistence.mode, saved.json().config.thresholdTokens], [true, 'native', 200_000])
  assert.deepEqual(saved.json().warnings.map(issue => [issue.field, issue.code]), [['later', 'unknown_field']], 'the validator report reaches the GUI (§5.3)')
  assert.equal(editor.edits.length, 1)
  assert.equal(editor.edits[0].target, entryObject, 'the entry of the plugin own fiber is edited')
  const expected = validateConfig({ ...demoConfig(workspace), thresholdTokens: 200_000, softThresholdTokens: 180_000, emergencyThresholdTokens: 240_000 }).config
  assert.deepEqual(editor.edits[0].next, JSON.parse(JSON.stringify(expected)), 'the editor receives the complete validated raw config')
  assert.equal(entryObject.options.config.thresholdTokens, 200_000)
  assert.equal(existsSync(join(home, 'session-relay', 'config.json')), false, 'native mode never writes the fallback file')
  if (real) {
    // The references cordis handed apply() are the stable ones: updated in place, still recognised.
    assert.equal(config.thresholdTokens.get(), 200_000)
    assert.equal(Object.isFrozen(config.thresholdTokens), true)
    // cosmokit 1.9.0 freezes the reference object only (`Object.freeze` is
    // shallow): its `get` closure is an ordinary, unfrozen function. What the
    // plugin relies on is its own predicate, which must keep answering yes.
    assert.equal(isVolatileRef(config.thresholdTokens), true, 'still recognised by the plugin after the Loader wrote it')
  }

  // The Loader notifies the fiber; the plugin re-reads the references — no remount.
  volatileUpdate()
  assert.equal((await get('/config')).config.softThresholdTokens, 180_000)
  assert.equal(made.listeners.size, EVENTS.length, 'no remount: the same listeners serve')
  const status = await made.tools.get('relay_status').execute({}, { agent: agent('session-fixture-status') })
  assert.deepEqual([status.thresholds.soft, status.thresholds.hard, status.thresholds.emergency, status.persistence], [180_000, 200_000, 240_000, 'native'])
  assert.equal(relayNotices(await preStep(made, { agent: agent('session-fixture-after') })).length, 1, '460k is far above the new hard line')
  assert.equal(made.tools.get('relay_status'), made.tools.get('relay_status'), 'the same tool objects serve the whole time')

  // A rejected candidate is a 400 before the editor is touched.
  const refused = await post('/config', JSON.stringify({ softThresholdTokens: 500_000 }))
  assert.equal(refused.status, 400)
  assert.equal(refused.json().error.code, 'invalid_config')
  assert.equal(editor.edits.length, 1)
  assert.equal((await get('/config')).config.thresholdTokens, 200_000)

  // Reset goes through the editor as well, and restores the defaults — the
  // default workspace rule included, so this workspace stops being relayed.
  const reset = await post('/config/reset', '{"confirm":true}')
  assert.equal(reset.status, 200)
  assert.deepEqual(editor.edits[1].next, JSON.parse(JSON.stringify(defaultConfig())))
  assert.equal(reset.json().persistence.mode, 'native')
  volatileUpdate()
  assert.equal((await get('/config')).config.thresholdTokens, 450_000)
  assert.equal((await made.tools.get('relay_status').execute({}, { agent: agent('session-fixture-reset') })).inProject, false)
  assert.equal((await preStep(made, { agent: agent('session-fixture-reset') })).messages.length, 0)
})

test('a refused edit is reported to the GUI in the editor own words, sanitized', async (t) => {
  // The test context feeds `nativeWorld`'s diagnostic: without the real
  // schemastery the helper says so and this test runs on the look-alike
  // references — the very path CI takes, where no peer is installed.
  const first = nativeWorld(t, { reject: Object.assign(new Error('Configuration for "session-relay" is overridden by a home patch or command-line overlay'), { code: 'override' }) })
  const response = await first.post('/config', JSON.stringify({ thresholdTokens: 300_000, softThresholdTokens: 290_000 }))
  assert.equal(response.status, 409)
  assert.deepEqual(response.json(), { error: { code: 'config_edit_failed', message: 'Configuration for "session-relay" is overridden by a home patch or command-line overlay', details: {} } })
  assert.equal(first.editor.edits.length, 0)
  assert.equal((await first.get('/config')).config.thresholdTokens, 450_000, 'the live configuration is unchanged')
  const reset = await first.post('/config/reset', '{"confirm":true}')
  assert.equal(reset.status, 409)
  assert.equal(reset.json().error.code, 'config_edit_failed')

  // An editor error that names a profile file loses the path on the way out.
  const second = nativeWorld(t, { reject: home => new Error(`EACCES: permission denied, open '${join(home, 'profiles', 'desktop', 'cordis.patch.yml')}'`) })
  const sanitized = await second.post('/config', '{}')
  assert.equal(sanitized.status, 409)
  assert.equal(sanitized.json().error.code, 'config_edit_failed')
  assert.equal(sanitized.json().error.message, "EACCES: permission denied, open '<dsh-home>/profiles/desktop/cordis.patch.yml'")
  assert.equal(sanitized.text.includes(second.home), false)

  // A plain storage failure of the file fallback is not an editor refusal: it stays a generic 500.
  const { home, workspace } = world('wiring-storage')
  const made = makeCtx({ webServer: fakeWebServer({ origin: ORIGIN }) })
  const plugin = mountPlugin(made.ctx, demoConfig(workspace), { home })
  plugin.stats.reset = () => { throw new Error(`EACCES: permission denied, unlink '${join(home, 'session-relay', 'events.jsonl')}'`) }
  const failed = await dispatch(made.ctx.services.webServer, 'POST', `${PREFIX}/stats/reset`, '{"confirm":true}')
  assert.equal(failed.status, 500)
  assert.equal(failed.json().error.code, 'internal_error')
  assert.equal(failed.text.includes(home), false)
  assert.ok(made.calls.warnings.some(line => line.includes('request failed') && line.includes('events.jsonl')))
  plugin.dispose()
})

/**
 * A second instance of index.js, evaluated while the optional peer cannot be
 * resolved: the situation of a profile without schemastery. When the peer is
 * absent anyway, the primary instance already is that instance.
 */
async function schemalessModule() {
  if (entry.schemaStatus().available === false) return { module: entry, how: 'primary instance (the peer is not resolvable on this machine)' }
  // `Module._load` is the entry of every CommonJS require(): patching it
  // also covers Node's relative-resolve cache, which would otherwise answer
  // from the primary instance's earlier load of the same package.
  const originals = { load: Module._load, resolve: Module._resolveFilename }
  const absent = () => Object.assign(new Error(`Cannot find module '${SCHEMA}'`), { code: 'MODULE_NOT_FOUND' })
  Module._load = function (request, ...rest) {
    if (request === SCHEMA) throw absent()
    return originals.load.call(this, request, ...rest)
  }
  Module._resolveFilename = function (request, ...rest) {
    if (request === SCHEMA) throw absent()
    return originals.resolve.call(this, request, ...rest)
  }
  try {
    // The query string makes it another module instance with its own loadSchema().
    return { module: await import(`${new URL('../index.js', import.meta.url).href}?schemaless`), how: 'second instance' }
  } finally {
    Module._load = originals.load
    Module._resolveFilename = originals.resolve
  }
}

test('without the optional peer the plugin assembles in file mode and says why', async (t) => {
  const { module: bare, how } = await schemalessModule()
  t.diagnostic(`file-mode wiring through the ${how}`)
  assert.equal('default' in bare, false)
  assert.equal(bare.Config, undefined)
  const status = bare.schemaStatus()
  assert.deepEqual([status.available, typeof status.reason], [false, 'string'])
  assert.equal(status.reason.length > 0, true)

  const { home, workspace } = world('wiring-file')
  const made = makeCtx({ pressure: 460_000, webServer: fakeWebServer({ origin: ORIGIN }) })
  // Without a schema the Loader hands apply() the raw row config: plain values.
  const result = withEnv('DSH_HOME', home, () => bare.apply(made.ctx, demoConfig(workspace, { thresholdTokens: 300_000, softThresholdTokens: 290_000 })))
  assert.equal(result, undefined)
  const server = made.ctx.services.webServer
  routeOf(server)
  const state = (await dispatch(server, 'GET', `${PREFIX}/state`)).json()
  assert.deepEqual(state.persistence, { mode: 'file', reason: status.reason, schemaAvailable: false })
  assert.deepEqual([state.config.thresholdTokens, state.config.softThresholdTokens], [300_000, 290_000])
  assert.equal(state.schema.available, false)
  const announced = made.calls.warnings.filter(line => line.includes(`native config unavailable (${status.reason}); using the file fallback`))
  assert.equal(announced.length, 1, 'the fallback is announced once, with its reason')

  const saved = await dispatch(server, 'POST', `${PREFIX}/config`, JSON.stringify({ thresholdTokens: 250_000, softThresholdTokens: 240_000, emergencyThresholdTokens: 300_000 }))
  assert.equal(saved.status, 200)
  assert.deepEqual([saved.json().persistence.mode, saved.json().persistence.reason], ['file', status.reason])
  assert.equal(saved.json().config.thresholdTokens, 250_000)
  const file = join(home, 'session-relay', 'config.json')
  assert.equal(existsSync(file), true)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).config.thresholdTokens, 250_000)
  assert.equal(made.calls.warnings.filter(line => line.includes('using the file fallback')).length, 1, '…and only once, not on every save')
  assert.equal(relayNotices(await preStep(made, { agent: makeAgent({ cwd: workspace }) })).length, 1)

  // A new plugin instance in the same home starts from the file.
  const next = makeCtx({ webServer: fakeWebServer({ origin: ORIGIN }) })
  withEnv('DSH_HOME', home, () => bare.apply(next.ctx, {}))
  const reloaded = (await dispatch(next.ctx.services.webServer, 'GET', `${PREFIX}/config`)).json()
  assert.deepEqual([reloaded.persistence.mode, reloaded.config.thresholdTokens, reloaded.config.softThresholdTokens, reloaded.config.emergencyThresholdTokens], ['file', 250_000, 240_000, 300_000])
  await made.runEffects()
  await next.runEffects()
})

const cordisPath = resolveDsh('@deepseek-ai/cordis')

test('on the real cordis the plugin waits for its services, mounts, takes its route and unloads cleanly', cordisPath === null
  ? { skip: 'real @deepseek-ai/cordis is not resolvable (it needs a DSH installation next to this package or in $DSH_INSTALL_DIR)' }
  : {}, async (t) => {
  const version = JSON.parse(readFileSync(new URL('../package.json', pathToFileURL(cordisPath)), 'utf8')).version
  t.diagnostic(`mounted on the real cordis ${version}`)
  const { Context } = await import(pathToFileURL(cordisPath).href)
  const { home, workspace } = world('wiring-cordis')
  // The plugin reads $DSH_HOME when it mounts, which happens once its services exist.
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    // What the Loader does: unwrapExports(namespace) -> registry.plugin(plugin, rawConfig).
    const plugin = entry.default ?? entry
    assert.equal(plugin, entry)
    const raw = demoConfig(workspace, { thresholdTokens: 300_000, softThresholdTokens: 290_000 })
    const ctx = new Context()
    const fiber = ctx.plugin(plugin, raw)
    assert.equal(fiber.state, 0, 'PENDING: the declared services are missing')
    assert.equal(ctx.registry.get(plugin).Config, entry.Config, 'the schema of the module is the schema of the runtime')
    assert.deepEqual(Object.keys(fiber.inject).sort(), [...entry.inject].sort())

    const tools = new Map()
    const routes = []
    ctx.provide('tools', { register: tool => tools.set(tool.name, tool) })
    ctx.provide('tokenMeter', { contextPressure: () => ({ pressureTokens: 460_000, contextWindow: 1_048_576 }) })
    ctx.provide('llm', { listModels: async () => [] })
    await fiber.await()
    assert.equal(fiber.state, 2, 'ACTIVE: apply() returned nothing cordis has to collect')
    assert.deepEqual([...tools.keys()], TOOL_NAMES)

    // The Loader entry and the web server, then the route.
    Object.getPrototypeOf(fiber).entry = { options: { id: 'session-relay', name: '@joypatmos/dsh-session-relay', config: raw } }
    ctx.provide('webServer', {
      getOrigin: () => ORIGIN,
      register: (route) => { const registered = { ...route, disposed: false }; routes.push(registered); return () => { registered.disposed = true } },
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(routes.map(route => [route.kind, route.path]), [['prefix', PREFIX]])
    const server = { dispatch: async (req, res) => { await routes[0].handler(req, res); return true } }
    const state = (await dispatch(server, 'GET', `${PREFIX}/state`)).json()
    assert.equal(state.ok, true)
    assert.deepEqual([state.persistence.schemaAvailable, state.config.thresholdTokens], [entry.Config !== undefined, 300_000])
    assert.equal(state.persistence.mode, 'file', 'no config editor is provided here')
    assert.equal(fiber.state, 2)

    await fiber.dispose()
    assert.equal(fiber.state, 4, 'DISPOSED')
    assert.deepEqual(routes.map(route => route.disposed), [true], 'the route went away with the plugin')
    assert.equal(ctx.logger.buffer.some(message => [message.args].flat().some(arg => arg instanceof Error && /Invalid effect/.test(arg.message))), false)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})
