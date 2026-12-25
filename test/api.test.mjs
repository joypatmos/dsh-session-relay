/**
 * HTTP surface of the plugin (docs/PLAN.md §10), driven with fake `req`/`res`
 * objects through the registered prefix handler (src/http.js): every route,
 * the same-origin guard (cross-site, foreign and missing Origin), the body
 * rules (media type, size, JSON), the method and route fall-backs, the
 * refusal of writes on a non-loopback server, and the rule that no response
 * ever carries a host path.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'

import { ConfigError } from '../src/config.js'
import {
  BODY_LIMIT, HttpError, PREFIX, checkRequestGuard, createRouter, hostnameOfHostHeader, isLoopbackHost, originOfHost, resolveOrigin,
  sameOrigin, sanitizeError, sanitizeMessage,
} from '../src/http.js'
import { precheckRRule } from '../src/rrule-precheck.js'
import { demoConfig, fakeWebServer, makeAgent, makeCtx, mountPlugin, preStep, sha256, tempHome, writeFullAccess } from './helpers.mjs'

/** A fixed local "now": 2026-12-10 12:00:00 local time. */
const NOW = new Date(2026, 11, 10, 12, 0, 0).getTime()
const ORIGIN = 'http://127.0.0.1:54216'
const JSON_HEADERS = { origin: ORIGIN, 'content-type': 'application/json' }

/** Drive `handler` (a `(req, res)` function) with a fake request and response. */
async function call(handler, method, path, { body, headers = {} } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.isBuffer(body) ? body : Buffer.from(body)])
  req.url = path
  req.method = method
  req.headers = { host: '127.0.0.1:54216', ...headers }
  req.socket = { encrypted: false }
  const res = {
    headersSent: false,
    status: 0,
    headers: {},
    text: '',
    writeHead(status, heads) {
      this.status = status
      this.headers = heads
    },
    end(text) {
      this.text = String(text ?? '')
      this.headersSent = true
    },
  }
  await handler(req, res)
  return { status: res.status, headers: res.headers, text: res.text, json: () => JSON.parse(res.text) }
}

/** A plugin in file mode, wired to a fake web server, plus a workspace outside its home. */
function setup({ config, origin = ORIGIN, ...ctxOptions } = {}) {
  const home = tempHome('api')
  const workspace = tempHome('api-ws')
  const made = makeCtx({ webServer: fakeWebServer({ origin }), ...ctxOptions })
  const plugin = mountPlugin(made.ctx, demoConfig(workspace, config), { home, now: () => NOW })
  return {
    home,
    workspace,
    made,
    plugin,
    server: made.ctx.services.webServer,
    get: (path, headers) => call(plugin.router, 'GET', `${PREFIX}${path}`, { headers }),
    post: (path, body = '{}', headers = JSON_HEADERS) => call(plugin.router, 'POST', `${PREFIX}${path}`, { body, headers }),
  }
}

/** Every literal a client must never see in a response. */
function hostPathsOf({ home, workspace }) {
  const paths = [join(home, 'session-relay'), join(home, 'sessions'), home, process.cwd()]
  // The OS home directory is a secret too, unless this test itself placed its
  // temporary directories below it (the configured workspace is echoed by design).
  if (![home, workspace, process.cwd()].some(dir => dir.startsWith(homedir()))) paths.push(homedir())
  return paths
}

function seedLedger(plugin, workspace) {
  plugin.stats.append({ kind: 'relay_due', key: 'relay_due#msg-fixture-a', at: NOW - 60_000, sessionId: 'session-fixture-1', workspaceId: 'demo', cwd: workspace, pressureTokens: 455_000 })
  plugin.stats.append({ kind: 'reviewer_pick', at: NOW - 30_000, sessionId: 'session-fixture-2', provider: 'kimi-b', model: 'k3.1-pro', strategy: 'first-available' })
  plugin.stats.append({ kind: 'failover', key: 'failover#msg-fixture-b', at: NOW - 15_000, sessionId: 'session-fixture-2', workspaceId: 'demo', from: 'ollama', to: { provider: 'ollama-b', model: 'm', priority: 'B' } })
}

test('every route answers 200 with a JSON body that is never cached and never names a host path', async () => {
  const env = setup()
  const { plugin, workspace, server, home } = env
  seedLedger(plugin, workspace)
  const secrets = hostPathsOf(env)
  const read = [
    ['/health', (body) => assert.deepEqual(Object.keys(body).sort(), ['active', 'ok', 'uptimeMs', 'version'])],
    ['/version', (body) => assert.deepEqual(Object.keys(body).sort(), ['name', 'repositoryUrl', 'version'])],    ['/state', (body) => ['config', 'persistence', 'thresholds', 'kpi', 'recentSessions', 'recentEvents', 'reviewers', 'workspace', 'backfill', 'handoffs'].forEach(key => assert.ok(key in body, key))],
    ['/stats', (body) => ['range', 'generatedAt', 'totals', 'byDay', 'byWorkspace', 'byReviewer', 'sessions'].forEach(key => assert.ok(key in body, key))],
    ['/ledger', (body) => assert.ok(Array.isArray(body.events))],
    ['/config', (body) => ['config', 'warnings', 'persistence'].forEach(key => assert.ok(key in body, key))],
    ['/handoffs', (body) => ['rows', 'scanned', 'scannedAt', 'truncated', 'warnings', 'generatedAt'].forEach(key => assert.ok(key in body, key))],
  ]
  for (const [path, check] of read) {
    const response = await env.get(path)
    assert.equal(response.status, 200, path)
    assert.equal(response.headers['content-type'], 'application/json; charset=utf-8', path)
    assert.equal(response.headers['cache-control'], 'no-store', path)
    assert.equal(response.headers['x-content-type-options'], 'nosniff', path)
    assert.equal(response.json().ok, path === '/version' ? undefined : true, path)
    check(response.json())
  }
  const writes = [
    ['/config', '{}'],
    ['/config/reset', '{"confirm":true}'],
    ['/probe', '{"force":true}'],
    ['/probe-routes', '{"force":true}'],
    ['/backfill', '{"force":true}'],
    ['/stats/reset', '{"confirm":true}'],
  ]
  const seen = []
  for (const [path, body] of writes) {
    const response = await env.post(path, body)
    assert.equal(response.status, 200, path)
    assert.equal(response.headers['content-type'], 'application/json; charset=utf-8', path)
    assert.equal(response.json().ok, true, path)
    seen.push(response)
  }
  assert.deepEqual(seen[2].json().candidates.map(candidate => candidate.provider), ['kimi-a', 'kimi-b', 'kimi-c'])
  assert.deepEqual([seen[3].json().source, seen[3].json().probed, Object.keys(seen[3].json().lead), Object.keys(seen[3].json().worker)], ['saved', false, ['strategy', 'candidates'], ['enabled', 'effort', 'candidates']])
  assert.deepEqual([seen[4].json().started, seen[4].json().summary.forced, seen[5].json()], [true, true, { ok: true }])

  // The very same handler answers through the prefix route the web server holds.
  const res = { headersSent: false, status: 0, writeHead(status) { this.status = status }, end(text) { this.text = text } }
  assert.equal(await server.dispatch({ url: `${PREFIX}/health`, method: 'GET', headers: {} }, res), true, 'the route is registered under the prefix')
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.text).ok, true)

  for (const response of [...(await Promise.all(read.map(([path]) => env.get(path)))), ...seen, { text: res.text }]) {
    for (const secret of secrets) assert.equal(response.text.includes(secret), false, `a response names a host path: ${response.text.slice(0, 120)}`)
  }
  plugin.dispose()
})

test('the read routes return what the panel is built on', async () => {
  const env = setup({ pressure: 460_000 })
  const { plugin, workspace } = env
  seedLedger(plugin, workspace)
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const health = (await env.get('/health')).json()
  assert.deepEqual(health, { ok: true, version: pkg.version, active: true, uptimeMs: 0 })
  assert.deepEqual((await env.get('/version')).json(), { name: 'dsh-session-relay', version: pkg.version, repositoryUrl: pkg.repository.url.replace(/^git\+/, '').replace(/\.git$/, '') })

  // /stats: the default range, the named ranges, and the session cap.
  assert.equal((await env.get('/stats')).json().range, '7d')
  for (const range of ['24h', '7d', '30d', 'all']) {
    const body = (await env.get(`/stats?range=${range}`)).json()
    assert.equal(body.range, range)
    assert.equal(body.totals.relayDue, 1)
    assert.equal(body.totals.failovers, 1)
    assert.equal(body.totals.reviewerPicks, 1)
    assert.deepEqual(body.sessions.map(session => session.id), ['session-fixture-2', 'session-fixture-1'], 'events rebuild their session rows, newest first')
    assert.deepEqual(body.totals, { monitoredSessions: 2, activeSessions: 2, relayDue: 1, handoffs: 0, failovers: 1, routeSwitches: 0, compactionBlocked: 0, compactionGuardLost: 0, compactionGuardFailed: 0, reviewerPicks: 1, avgActiveMs: 0, totalActiveMs: 0, peakPressure: 455_000 })
  }
  const refused = await env.get('/stats?range=fortnight')
  assert.equal(refused.status, 400)
  assert.equal(refused.json().error.code, 'invalid_range')
  assert.equal((await env.get('/stats?range=all&limitSessions=1')).status, 200)
  assert.equal((await env.get('/stats?range=all&limitSessions=abc')).json().range, 'all', 'an unusable limit falls back to the default')

  // /ledger: newest first, with limit and kind / sessionId filters.
  const ledger = (await env.get('/ledger')).json()
  assert.deepEqual(ledger.events.map(event => event.kind), ['failover', 'reviewer_pick', 'relay_due'])
  assert.deepEqual((await env.get('/ledger?limit=1')).json().events.map(event => event.kind), ['failover'])
  assert.deepEqual((await env.get('/ledger?limit=0')).json().events, [])
  assert.deepEqual((await env.get('/ledger?kind=reviewer_pick')).json().events.map(event => event.kind), ['reviewer_pick'])
  assert.deepEqual((await env.get('/ledger?kind=relay_due,failover')).json().events.map(event => event.kind), ['failover', 'relay_due'])
  assert.deepEqual((await env.get('/ledger?kind=nonsense')).json().events, [])
  assert.deepEqual((await env.get('/ledger?sessionId=session-fixture-1')).json().events.map(event => event.kind), ['relay_due'])
  for (const event of ledger.events) assert.ok(['at', 'id', 'kind', 'v'].every(key => key in event))

  // /config mirrors the live configuration and names the persistence mode.
  const config = (await env.get('/config')).json()
  assert.deepEqual(config.config, JSON.parse(JSON.stringify(plugin.get())))
  assert.deepEqual(config.warnings, [])
  assert.deepEqual([config.persistence.mode, config.persistence.schemaAvailable], ['file', false])

  // /handoffs: the empty ledger of a workspace without handoffs.
  const handoffs = (await env.get('/handoffs')).json()
  assert.deepEqual([handoffs.rows, handoffs.truncated, handoffs.warnings, handoffs.scanned], [[], false, 0, { roots: 1, dirs: 0, entries: 0 }])

  // /health follows the enabled switch; /state carries the KPI summary and the config.
  await env.post('/config', '{"enabled":false}')
  assert.equal((await env.get('/health')).json().active, false)
  const state = (await env.get('/state')).json()
  assert.equal(state.enabled, false)
  assert.equal(state.kpi.relayDue, 1)
  assert.deepEqual(state.thresholds, { soft: 430_000, hard: 450_000, emergency: 480_000 })
  assert.equal(state.reviewers.enforce, true, '/state reports the chain rule the gate applies')
  assert.deepEqual([state.reviewers.strategy, state.reviewers.effort], ['first-available', 'high'])
  assert.equal(state.recentEvents.length, 3)
  assert.deepEqual(state.workspace, { rules: 1, seen: [{ cwd: workspace, workspaceId: 'demo', label: 'Demo', matched: true, lastSeen: NOW - 60_000, sessions: 1 }] })
  assert.equal(state.backfill.auto, true)
  plugin.dispose()
})

test('an invalid body is a 400 that names the field and changes nothing', async () => {
  const env = setup()
  const { plugin } = env
  const before = (await env.get('/config')).text

  const broken = await env.post('/config', '{ not json')
  assert.equal(broken.status, 400)
  assert.equal(broken.json().error.code, 'invalid_json')
  for (const body of ['[]', '42', '"x"', 'null', 'true']) {
    const response = await env.post('/config', body)
    assert.equal(response.status, 400, body)
    assert.equal(response.json().error.code, 'invalid_config', body)
  }
  const cross = await env.post('/config', JSON.stringify({ softThresholdTokens: 460_000 }))
  assert.equal(cross.status, 400)
  assert.equal(cross.json().error.code, 'invalid_config')
  assert.match(cross.json().error.message, /softThresholdTokens must be lower than thresholdTokens/)
  assert.ok('softThresholdTokens' in cross.json().error.details)
  const typed = await env.post('/config', JSON.stringify({ enabled: 'yes', maxFailovers: 9 }))
  assert.deepEqual(Object.keys(typed.json().error.details).sort(), ['enabled', 'maxFailovers'])
  for (const [path, code] of [['/config/reset', 'confirmation_required'], ['/stats/reset', 'confirmation_required']]) {
    for (const body of ['{}', '{"confirm":false}', '{"confirm":"true"}']) {
      const response = await env.post(path, body)
      assert.equal(response.status, 400, `${path} ${body}`)
      assert.equal(response.json().error.code, code)
    }
  }
  // Every error has the documented shape.
  assert.deepEqual(Object.keys(cross.json()), ['error'])
  assert.deepEqual(Object.keys(cross.json().error).sort(), ['code', 'details', 'message'])
  assert.equal((await env.get('/config')).text, before, 'a refused write leaves the configuration as it was')
  assert.equal(existsSync(join(env.home, 'session-relay', 'config.json')), false, 'and nothing was written')
  plugin.dispose()
})

test('cross-site and foreign origins are refused with 403, before any handler runs', async () => {
  const env = setup()
  const { plugin } = env
  const cases = [
    [{ 'sec-fetch-site': 'cross-site' }, 'cross_site'],
    [{ 'sec-fetch-site': 'CROSS-SITE' }, 'cross_site'],
    [{ origin: 'http://127.0.0.1:9999' }, 'origin_mismatch'],
    [{ origin: 'http://localhost:54216' }, 'origin_mismatch'],
    [{ origin: 'https://127.0.0.1:54216' }, 'origin_mismatch'],
    [{ origin: 'null' }, 'origin_mismatch'],
    [{ origin: 'http://127.0.0.1:54216.evil.example' }, 'origin_mismatch'],
  ]
  for (const [headers, code] of cases) {
    const response = await env.post('/config', JSON.stringify({ enabled: false }), headers)
    assert.equal(response.status, 403, JSON.stringify(headers))
    assert.equal(response.json().error.code, code, JSON.stringify(headers))
  }
  // A cross-site request is refused even for a read, and even with a matching Origin.
  const read = await env.get('/state', { 'sec-fetch-site': 'cross-site', origin: ORIGIN })
  assert.equal(read.status, 403)
  assert.equal(read.json().error.code, 'cross_site')
  assert.equal(plugin.get().enabled, true, 'nothing was changed by a refused request')
  // The comparison is exact on scheme + host + port; serialisation differences do not matter.
  for (const origin of [ORIGIN, 'HTTP://127.0.0.1:54216', `${ORIGIN}/`]) {
    assert.equal((await env.post('/probe', '{}', { ...JSON_HEADERS, origin })).status, 200, origin)
  }
  plugin.dispose()
})

test('a write without an Origin is accepted only through the server\'s own loopback address', async () => {
  const env = setup()
  const { plugin } = env

  // The Desktop shell serves the panel from dsh-app://app and forwards every
  // other request to this server after deleting Origin and Sec-Fetch-Site. That
  // shape must write on every write route: without it the panel's Save button
  // (and reset / probe / backfill) fails in the Desktop app.
  const shell = { 'content-type': 'application/json' }
  assert.equal((await env.post('/probe', '{}', shell)).status, 200)
  assert.equal((await env.post('/probe-routes', '{}', shell)).status, 200)
  assert.equal((await env.post('/config', JSON.stringify({ thresholdTokens: 460_000, softThresholdTokens: 440_000, emergencyThresholdTokens: 490_000 }), shell)).status, 200)
  assert.equal(plugin.get().thresholdTokens, 460_000, 'the save went through')

  // A destructive route reached through a foreign Host is refused before it runs.
  const refused = await env.post('/config/reset', '{"confirm":true}', { ...shell, host: 'evil.example' })
  assert.equal(refused.status, 403)
  assert.equal(refused.json().error.code, 'origin_required')
  assert.equal(plugin.get().thresholdTokens, 460_000, 'the refused reset changed nothing')

  assert.equal((await env.post('/backfill', '{}', shell)).status, 200)
  assert.equal((await env.post('/config/reset', '{"confirm":true}', shell)).status, 200)
  assert.equal(plugin.get().thresholdTokens, 450_000, 'the reset went through')
  assert.equal((await env.post('/stats/reset', '{"confirm":true}', shell)).status, 200)

  // A write whose Host is not our own loopback authority still needs an Origin.
  const anonymous = [
    { 'content-type': 'application/json', host: '' },
    { 'content-type': 'application/json', host: 'evil.example' },
    { 'content-type': 'application/json', host: '192.168.1.10:3000' },
    { 'content-type': 'application/json', host: '127.999.999.999' },
    { 'content-type': 'application/json', host: '[::1]evil.example' },
  ]
  for (const headers of anonymous) {
    const response = await env.post('/probe', '{}', headers)
    assert.equal(response.status, 403, JSON.stringify(headers))
    assert.equal(response.json().error.code, 'origin_required', JSON.stringify(headers))
  }

  // Reads never need an Origin.
  for (const path of ['/health', '/version', '/state', '/stats', '/ledger', '/config', '/handoffs']) {
    assert.equal((await env.get(path)).status, 200, path)
  }

  // Without the web server's own answer the origin is derived from a loopback Host header only.
  const derived = setup({ origin: null })
  assert.equal((await derived.post('/probe', '{}', JSON_HEADERS)).status, 200, 'a loopback Host header is trusted')
  const foreign = await derived.post('/probe', '{}', { origin: 'http://192.168.1.10:3000', host: '192.168.1.10:3000', 'content-type': 'application/json' })
  assert.equal(foreign.status, 403)
  assert.equal(foreign.json().error.code, 'origin_unavailable', 'an arbitrary Host never becomes the trusted origin')
  assert.equal((await derived.get('/health')).status, 200)
  derived.plugin.dispose()
  plugin.dispose()
})

test('a real HTTP request without an Origin passes only with the listener\'s own Host', async () => {
  const env = setup({ origin: null })
  const server = createServer(env.plugin.router)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  /** A raw request: Node fills Host from the connection target unless one is given. */
  const send = (method, path, headers, body) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, res => {
      let text = ''
      res.on('data', chunk => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
  try {
    // The shell shape: no Origin, no Sec-Fetch-Site, the Host Node derives from
    // the target (127.0.0.1:<port>) — the write must land.
    const shell = await send('POST', `${PREFIX}/probe`, { 'content-type': 'application/json' }, '{}')
    assert.equal(shell.status, 200)
    // The Host header itself is the fence: a forged authority is refused.
    const forged = await send('POST', `${PREFIX}/probe`, { host: 'evil.example', 'content-type': 'application/json' }, '{}')
    assert.equal(forged.status, 403)
    assert.equal(JSON.parse(forged.text).error.code, 'origin_required')
    const read = await send('GET', `${PREFIX}/health`)
    assert.equal(read.status, 200)
  } finally {
    await new Promise(resolve => server.close(resolve))
    env.plugin.dispose()
  }
})

test('POST bodies must be JSON of at most 64 KB (415, 413) — checked in that order', async () => {
  const env = setup()
  assert.equal(BODY_LIMIT, 64 * 1024)
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'text/json', '']) {
    const headers = { origin: ORIGIN, ...(type === '' ? {} : { 'content-type': type }) }
    const response = await env.post('/config', '{"enabled":false}', headers)
    assert.equal(response.status, 415, type || 'without a content type')
    assert.equal(response.json().error.code, 'unsupported_media_type')
  }
  assert.equal(env.plugin.get().enabled, true)
  for (const type of ['application/json', 'application/json; charset=utf-8', 'Application/JSON', 'application/JSON ; charset=UTF-8']) {
    assert.equal((await env.post('/probe', '{}', { ...JSON_HEADERS, 'content-type': type })).status, 200, type)
  }
  assert.equal((await env.post('/probe', '', JSON_HEADERS)).status, 200, 'an empty body is an empty object')
  assert.equal(env.plugin.get().enabled, true)

  // A padded, otherwise valid config: 64 KB pass, one byte more is refused.
  const pad = (size) => JSON.stringify({ enabled: false, pad: 'x'.repeat(size) })
  const fits = pad(BODY_LIMIT - 64)
  assert.equal(fits.length <= BODY_LIMIT, true)
  const accepted = await env.post('/config', fits)
  assert.equal(accepted.status, 200, `${fits.length} bytes are accepted`)
  assert.equal(accepted.json().config.enabled, false)
  assert.ok(accepted.json().warnings.some(issue => issue.field === 'pad' && issue.code === 'unknown_field'))
  const tooBig = await env.post('/config', pad(BODY_LIMIT))
  assert.equal(tooBig.status, 413)
  assert.equal(tooBig.json().error.code, 'payload_too_large')
  assert.match(tooBig.json().error.message, /exceeds 65536 bytes/)
  assert.equal(env.plugin.get().enabled, false, 'an oversized body was never applied')
  // The media type is settled before the size.
  const both = await env.post('/config', pad(BODY_LIMIT), { origin: ORIGIN, 'content-type': 'text/plain' })
  assert.equal(both.status, 415)
  env.plugin.dispose()
})

test('unknown routes are 404 and unsupported methods 405 with an Allow header', async () => {
  const env = setup()
  for (const path of ['/nope', '/health/extra', '/health/', '/config/reset/extra', '/']) {
    const response = await env.get(path)
    assert.equal(response.status, 404, path)
    assert.equal(response.json().error.code, 'not_found', path)
  }
  assert.equal((await call(env.plugin.router, 'GET', '/api/other/health')).status, 404, 'outside the prefix nothing is answered')
  assert.equal((await call(env.plugin.router, 'GET', '/api/dsh-session-relay')).status, 404, 'the bare prefix is not a route')
  assert.equal((await env.get('/nope?x=1')).status, 404)

  const methods = [
    ['POST', '/health', 'GET'],
    ['POST', '/state', 'GET'],
    ['GET', '/config/reset', 'POST'],
    ['GET', '/probe', 'POST'],
    ['GET', '/probe-routes', 'POST'],
    ['DELETE', '/state', 'GET'],
    ['PUT', '/config', 'GET, POST'],
    ['PATCH', '/backfill', 'POST'],
    ['HEAD', '/health', 'GET'],
  ]
  for (const [method, path, allow] of methods) {
    const response = await call(env.plugin.router, method, `${PREFIX}${path}`, { headers: method === 'GET' || method === 'HEAD' ? {} : JSON_HEADERS })
    assert.equal(response.status, 405, `${method} ${path}`)
    assert.equal(response.json().error.code, 'method_not_allowed', `${method} ${path}`)
    assert.equal(response.headers.allow, allow, `${method} ${path}`)
  }
  // The origin guard comes first: a write-shaped method without an Origin and without our own Host is refused as such.
  const anonymous = await call(env.plugin.router, 'POST', `${PREFIX}/health`, { headers: { 'content-type': 'application/json', host: 'evil.example' } })
  assert.equal(anonymous.status, 403)
  assert.equal(anonymous.json().error.code, 'origin_required')
  env.plugin.dispose()
})

test('a web server bound to a non-loopback address serves reads but refuses every write', async () => {
  const lan = 'http://192.168.1.10:3000'
  const env = setup({ origin: lan })
  const refused = await env.post('/config', '{"enabled":false}', { origin: lan, 'content-type': 'application/json' })
  assert.equal(refused.status, 403)
  assert.equal(refused.json().error.code, 'non_loop_back')
  assert.equal((await env.post('/stats/reset', '{"confirm":true}', { origin: lan, 'content-type': 'application/json' })).status, 403)
  assert.equal((await env.get('/state', { origin: lan })).status, 200, 'reads stay open to the same origin')
  assert.equal(env.plugin.get().enabled, true)
  env.plugin.dispose()

  // IPv6 loopback is loopback.
  const v6 = setup({ origin: 'http://[::1]:3000' })
  assert.equal((await v6.post('/probe', '{}', { origin: 'http://[::1]:3000', 'content-type': 'application/json' })).status, 200)
  v6.plugin.dispose()

  assert.equal(isLoopbackHost('127.0.0.1'), true)
  assert.equal(isLoopbackHost('127.5.6.7'), true)
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('app.localhost'), true)
  assert.equal(isLoopbackHost('[::1]'), true)
  assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true)
  for (const host of ['0.0.0.0', '192.168.1.1', '127.0.0.1.evil.example', 'example.com', '', '::', '[::]', '127.999.999.999', '127.0.0.1.']) assert.equal(isLoopbackHost(host), false, host)
  // The Host header is parsed as a WHATWG authority, not sliced by hand.
  const hostOrigin = (host, encrypted = false) => originOfHost({ headers: { host }, socket: { encrypted } })
  assert.equal(hostOrigin('127.0.0.1:54216'), ORIGIN)
  assert.equal(hostOrigin('127.0.0.1'), 'http://127.0.0.1')
  assert.equal(hostOrigin('[::1]:3000', true), 'https://[::1]:3000')
  for (const host of ['127.999.999.999', '[::1]evil.example', '[::]', 'evil.example', 'evil.example:80@127.0.0.1', '127.0.0.1:54216/path', '127.0.0.1:54216?x=1', '127.0.0.1:99999', '']) assert.equal(hostOrigin(host), null, host)
  // Raw shapes URL normalization would fold onto the same origin are rejected too.
  for (const host of ['127.0.0.1:54216/', '127.0.0.1:54216/.', '127.0.0.1:54216/..', '127.0.0.1:54216?', '127.0.0.1:54216#', '127.0.0.1:54216\\x', '127.0.0.1:', '[::1]:', '127.0.0.1.:54216']) assert.equal(hostOrigin(host), null, host)
  assert.equal(hostnameOfHostHeader('127.0.0.1:54216'), '127.0.0.1')
  assert.equal(hostnameOfHostHeader('[::1]:3000'), '::1')
  assert.equal(hostnameOfHostHeader('localhost'), 'localhost')
  assert.equal(sameOrigin('HTTP://127.0.0.1:54216', ORIGIN), true)
  assert.equal(sameOrigin('http://127.0.0.1:54216/', ORIGIN), true)
  assert.equal(sameOrigin('http://127.0.0.1:54217', ORIGIN), false)
  assert.equal(sameOrigin('null', ORIGIN), false)
  assert.equal(sameOrigin('not a url', ORIGIN), false)
  const req = { headers: { host: '127.0.0.1:54216' }, socket: { encrypted: false } }
  assert.equal(resolveOrigin(() => 'http://from-server', req), 'http://from-server', 'the server answer wins')
  assert.equal(resolveOrigin(() => { throw new Error('not bound') }, req), ORIGIN)
  assert.equal(resolveOrigin(undefined, { headers: { host: 'example.com' } }), null)
  assert.equal(resolveOrigin(undefined, { headers: { host: '[::1]:3000' }, socket: { encrypted: true } }), 'https://[::1]:3000')
  assert.deepEqual(checkRequestGuard({ method: 'GET', headers: {} }), { ok: true })
  assert.deepEqual(checkRequestGuard({ method: 'POST', headers: {} }), { ok: false, status: 403, code: 'origin_required', message: 'Write requests must carry an Origin header or arrive on the server\'s own loopback address' })
  // The Desktop shell shape: no Origin, no Sec-Fetch-Site, our own loopback Host.
  assert.deepEqual(checkRequestGuard({ method: 'POST', headers: { host: '127.0.0.1:54216' } }, { origin: ORIGIN }), { ok: true })
  assert.deepEqual(checkRequestGuard({ method: 'POST', headers: { host: '127.0.0.1:54217' } }, { origin: ORIGIN }), { ok: false, status: 403, code: 'origin_required', message: 'Write requests must carry an Origin header or arrive on the server\'s own loopback address' })
  assert.deepEqual(checkRequestGuard({ method: 'POST', headers: { host: 'evil.example' } }, { origin: ORIGIN }), { ok: false, status: 403, code: 'origin_required', message: 'Write requests must carry an Origin header or arrive on the server\'s own loopback address' })
  assert.deepEqual(checkRequestGuard({ method: 'POST', headers: { origin: ORIGIN } }, { origin: null }), { ok: false, status: 403, code: 'origin_unavailable', message: 'The server origin could not be determined' })
})

test('errors are sanitised: a generic sentence to the client, the raw text only in the host log', async () => {
  const env = setup()
  const { plugin, made } = env
  const secrets = hostPathsOf(env)
  const raw = Object.assign(new Error(`EACCES: permission denied, open '${join(plugin.dataDir, 'sessions.json')}' (home ${env.home})`), { code: 'EACCES' })
  plugin.stats.allSessions = () => { throw raw }
  const response = await env.get('/state')
  assert.equal(response.status, 500)
  assert.deepEqual(response.json(), { error: { code: 'internal_error', message: 'Internal error; the host log holds the details', details: {} } })
  for (const secret of secrets) assert.equal(response.text.includes(secret), false, 'the response carries no host path')
  const logged = made.calls.warnings.filter(line => line.includes('request failed'))
  assert.equal(logged.length, 1)
  assert.ok(logged[0].includes('EACCES') && logged[0].includes(plugin.dataDir), 'the host log keeps the raw error')
  // A client error is not an internal one: it is not logged as a failure.
  await env.post('/config', '{ nope')
  assert.equal(made.calls.warnings.filter(line => line.includes('request failed')).length, 1)
  plugin.dispose()

  // The unit behind it: literals, path shapes and lengths.
  const list = [{ value: '/data/session-relay', label: '<data-dir>' }, { value: '/data', label: '<dsh-home>' }]
  assert.equal(sanitizeMessage('cannot write /data/session-relay/events.jsonl (below /data)', list), 'cannot write <data-dir>/events.jsonl (below <dsh-home>)', 'the longest literal is replaced first')
  assert.equal(sanitizeMessage('ab', [{ value: 'ab', label: '<x>' }]), 'ab', 'very short literals are not replaced')
  assert.equal(sanitizeMessage('open /Users/someone/Library/dsh/x.json failed', []), 'open <path> failed')
  const windows = sanitizeMessage('EACCES C:\\Users\\someone\\profile\\cordis.patch.yml', [])
  assert.ok(windows.includes('<path>') && windows.includes('someone') === false, windows)
  assert.equal(sanitizeMessage('/home/someone/.dsh and /private/var/folders/xy/T/1 and /tmp/x', []), '<path> and <path> and <path>')
  assert.equal(sanitizeMessage('x'.repeat(5_000), []).length, 2_000)
  assert.equal(sanitizeMessage(undefined, []), '')
  assert.equal(sanitizeMessage(42, []), '42')

  assert.deepEqual(sanitizeError(null), { status: 500, code: 'internal_error', message: 'Internal error; the host log holds the details', details: {} })
  assert.deepEqual(sanitizeError('/Users/someone/secret'), sanitizeError(null), 'a thrown string may carry a path and is never echoed')
  assert.deepEqual(sanitizeError(new Error(`boom at /data/session-relay`), list), sanitizeError(null), 'an unknown error keeps none of its text')
  const own = new HttpError(418, 'teapot', `cannot brew in /data/session-relay`, { where: '/data/session-relay/cup', count: 3, link: '/Users/someone/cup' })
  assert.deepEqual(sanitizeError(own, list), { status: 418, code: 'teapot', message: 'cannot brew in <data-dir>', details: { where: '<data-dir>/cup', count: 3, link: '<path>' } })
  assert.deepEqual(sanitizeError(own, []), { status: 418, code: 'teapot', message: 'cannot brew in /data/session-relay', details: { where: '/data/session-relay/cup', count: 3, link: '<path>' } }, 'path shapes are replaced even without the literals; other roots need the literals')
  const configError = new ConfigError('invalid_config', `reject /data/session-relay`, { field: 'value under /data' })
  assert.deepEqual(sanitizeError(configError, list), { status: 400, code: 'invalid_config', message: 'reject <data-dir>', details: { field: 'value under <dsh-home>' } })
})

test('a saved configuration is persisted, hot and read back; reset returns to the defaults', async () => {
  const env = setup({ pressure: 460_000 })
  const { plugin, made } = env
  const file = join(env.home, 'session-relay', 'config.json')
  const agent = (id) => makeAgent({ cwd: env.workspace, id })
  const relayNotices = decision => decision.messages.filter(item => item.source?.kind === 'session-relay')
  assert.equal(relayNotices(await preStep(made, { agent: agent('session-fixture-before') })).length, 1, '460k is above the default hard line')

  const saved = await env.post('/config', JSON.stringify({ thresholdTokens: 470_000, softThresholdTokens: 460_000, emergencyThresholdTokens: 490_000, later: 'ignored' }))
  assert.equal(saved.status, 200)
  assert.deepEqual([saved.json().ok, saved.json().persistence.mode, saved.json().config.thresholdTokens, saved.json().config.softThresholdTokens, saved.json().config.emergencyThresholdTokens], [true, 'file', 470_000, 460_000, 490_000])
  assert.ok(saved.json().warnings.some(issue => issue.field === 'later' && issue.code === 'unknown_field'), 'unknown fields are dropped with a warning')
  assert.equal('later' in saved.json().config, false)
  assert.equal(existsSync(file), true, 'file mode writes the fallback file')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(stored.v, 1)
  assert.equal(stored.config.thresholdTokens, 470_000)
  assert.equal((await env.get('/config')).json().config.thresholdTokens, 470_000, 'read back')
  assert.equal(relayNotices(await preStep(made, { agent: agent('session-fixture-after') })).length, 0, 'the new hard line is live without a remount')
  assert.equal((await made.tools.get('relay_status').execute({}, { agent: agent('session-fixture-status') })).state, 'SOFT')

  const reset = await env.post('/config/reset', '{"confirm":true}')
  assert.equal(reset.status, 200)
  assert.deepEqual(reset.json().config, JSON.parse(JSON.stringify(plugin.get())))
  assert.equal(reset.json().config.thresholdTokens, 450_000)
  assert.equal(reset.json().persistence.mode, 'file')
  // Reset means the defaults, the default workspace rule included: the path
  // rule of this test is gone, so its sessions are no longer relay workspaces.
  assert.deepEqual(reset.json().config.workspaces, [])
  const status = await made.tools.get('relay_status').execute({}, { agent: agent('session-fixture-reset') })
  assert.deepEqual([status.inProject, status.state, status.thresholds.hard], [false, 'RELAY_DUE', 450_000], 'the default thresholds are live again')
  assert.equal((await preStep(made, { agent: agent('session-fixture-reset') })).messages.length, 0)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).config.thresholdTokens, 450_000)
  plugin.dispose()
})

test('fullAccess is read-only over HTTP: POST /config drops it, /state points at the host file, and only an authorized path rule lifts', async () => {
  const env = setup()
  const { plugin, made, workspace, home } = env
  const own = makeAgent({ cwd: workspace })
  await preStep(made, { agent: own })
  assert.equal(made.calls.fullAccess, 0, 'no authorization file: no lift')

  const response = await env.post(
    '/config',
    JSON.stringify({ workspaces: [{ id: 'demo', match: 'path', path: workspace, label: 'Demo', fullAccess: true }] }),
    { 'content-type': 'application/json' },
  )
  assert.equal(response.status, 200, 'the rest of the configuration is still writable')
  assert.equal('fullAccess' in response.json().config.workspaces[0], false, 'the flag is not a config field')
  assert.ok(response.json().warnings.some(issue => issue.field === 'workspaces[0].fullAccess' && issue.code === 'unknown_field'), 'the drop is reported')
  await preStep(made, { agent: own, step: 2 })
  assert.equal(made.calls.fullAccess, 0, 'the very session that sent the write is not lifted')
  assert.deepEqual(plugin.stats.recent({ limit: 100 }).filter(event => event.kind !== 'compaction_guard'), [])

  const absent = (await env.get('/state')).json().fullAccess
  assert.deepEqual(absent, { file: 'session-relay/full-access.json', status: 'absent', error: null, pathCount: 0, paths: [], hiddenCount: 0 })

  // The host-side file is the only source of the lift; no route writes it.
  writeFullAccess(home, [workspace])
  const ok = (await env.get('/state')).json().fullAccess
  assert.equal(ok.status, 'ok')
  assert.deepEqual([ok.pathCount, ok.paths, ok.hiddenCount], [1, [workspace], 0])
  await preStep(made, { agent: own, step: 3 })
  assert.equal(made.calls.fullAccess, 1, 'the authorized path lifts at the next step')
  assert.deepEqual(plugin.stats.recent({ limit: 100 }).filter(event => event.kind !== 'compaction_guard').map(event => [event.kind, event.meta]), [['workspace_grant', { ruleId: 'demo' }]])

  // The unauthenticated read API reports only paths a configured rule can
  // use, plus counts; a dormant/private path in the file is never echoed.
  const privatePath = '/Users/someone/private/never-configured'
  writeFullAccess(home, [workspace, privatePath])
  const stateResponse = await env.get('/state')
  const limited = stateResponse.json().fullAccess
  assert.deepEqual([limited.pathCount, limited.paths, limited.hiddenCount], [2, [workspace], 1])
  assert.equal(stateResponse.text.includes(privatePath), false, '/state never echoes an unconfigured path')
  const configResponse = await env.get('/config')
  assert.deepEqual(configResponse.json().fullAccess.paths, [workspace])
  assert.equal(configResponse.text.includes(privatePath), false, '/config never echoes an unconfigured path')

  // An invalid file fails closed and says why; it is never repaired over HTTP.
  writeFullAccess(home, [workspace], { mode: 0o644 })
  const invalid = (await env.get('/state')).json().fullAccess
  assert.equal(invalid.status, 'invalid')
  assert.equal(invalid.error.code, 'insecure_mode')
  assert.deepEqual(invalid.paths, [])
  assert.equal((await env.post('/config', JSON.stringify({ workspaces: [] }))).status, 200, 'config writes are still answered')
  assert.equal(statSync(join(home, 'session-relay', 'full-access.json')).mode & 0o777, 0o644, 'the plugin did not touch the file')
  plugin.dispose()
})

test('the router alone: a missing dependency is a 500, the guard runs before the route', async () => {
  const logged = []
  const router = createRouter({ health: () => ({ ok: true }), state: () => { throw new Error('/Users/someone/private') }, onError: (error) => logged.push(error.message) })
  const failed = await call(router, 'GET', `${PREFIX}/state`)
  assert.equal(failed.status, 500, 'a route without its dependency is an internal error, not a crash')
  assert.equal(failed.json().error.code, 'internal_error')
  assert.deepEqual(logged, ['/Users/someone/private'], 'only the host log sees the raw message')
  assert.equal((await call(router, 'GET', `${PREFIX}/health`)).json().ok, true)
  assert.equal((await call(router, 'GET', `${PREFIX}/nope`)).status, 404)
  assert.equal((await call(router, 'POST', `${PREFIX}/state`, { body: '{}', headers: { host: 'evil.example' } })).status, 403, 'no Origin and a foreign Host: refused before the dependency is touched')
  assert.equal((await call(router, 'POST', `${PREFIX}/health`, { body: '{}', headers: JSON_HEADERS })).status, 405)
})

test('relay_handoff_check is a read-only pre-flight: registered, scoped to a matched workspace, grant or deny with a next step', async () => {
  const env = setup()
  const { made, workspace, plugin } = env
  const tool = made.tools.get('relay_handoff_check')
  assert.ok(tool, 'the tool is registered')
  assert.deepEqual([tool.parameters.type, tool.parameters.additionalProperties, tool.parameters.required], ['object', false, ['handoff']])
  assert.deepEqual(Object.keys(tool.parameters.properties), ['handoff', 'sha256', 'approval_suffix', 'rrule'])
  assert.match(tool.description, /read-only dry-run/i)
  assert.match(tool.description, /after approve and before schedule_create/)
  assert.deepEqual(tool.output.render({}, { ok: true }), [{ type: 'text', text: '{\n  "ok": true\n}' }])

  // Outside every workspace rule the tool refuses to check anything.
  const elsewhere = makeAgent({ cwd: tempHome('api-elsewhere') })
  const unmatched = await tool.execute({ handoff: 'docs/relay/HANDOFF.md' }, { agent: elsewhere })
  assert.deepEqual([unmatched.ok, unmatched.status], [false, undefined])
  assert.match(unmatched.reason, /no workspace rule matched this cwd/)
  assert.deepEqual(plugin.stats.recent({ limit: 100 }).filter(event => event.kind !== 'compaction_guard'), [], 'a pre-flight writes no ledger row')

  // A handoff with a bound approval and a fenced READY receipt: grant.
  const file = 'docs/relay/HANDOFF.md'
  const review = 'docs/relay/HANDOFF_K3_REVIEW.md'
  const handoff = '# handoff (fixture)\n\nrelay_status: COMPLETE\n'
  const receipt = `# K3 review (fixture)\n\n- 被审 handoff sha256：\`${sha256(handoff)}\`\n\n\`\`\`yaml\nverdict: READY\np0: 0\n\`\`\`\n`
  mkdirSync(join(workspace, 'docs/relay'), { recursive: true })
  writeFileSync(join(workspace, file), handoff)
  writeFileSync(join(workspace, review), receipt)
  writeFileSync(join(workspace, `${file}.approval.json`), JSON.stringify({
    schema: 'session-relay-approval/v2', relay_id: 'relay-fixture-check-0001', handoff: file, handoff_sha256: sha256(handoff),
    reviewer: 'kimi-a/k3.1-pro', verdict: 'READY', review_file: review, review_sha256: sha256(receipt),
  }))
  const inside = makeAgent({ cwd: join(workspace, 'docs'), id: 'session-fixture-check' })
  // Pin Date.now() for tool.execute so suggested_rrule / rrule prechecks are deterministic
  // across New Year rollovers and DST fold windows (relay_handoff_check reads Date.now()).
  const FIXED_NOW = Date.UTC(2026, 11, 25, 0, 12, 23)
  const atFixedNow = async run => {
    const realNow = Date.now
    Date.now = () => FIXED_NOW
    try {
      return await run()
    } finally {
      Date.now = realNow
    }
  }
  const granted = await atFixedNow(() => tool.execute({ handoff: file, sha256: sha256(handoff) }, { agent: inside }))
  assert.deepEqual([granted.ok, granted.status, granted.handoff, granted.sha], [true, 'grant', file, sha256(handoff)])
  assert.deepEqual([granted.proof.reviewer, granted.proof.verdict, granted.proof.relayId, granted.proof.review.file], ['kimi-a/k3.1-pro', 'READY', 'relay-fixture-check-0001', review])
  assert.match(granted.next, /预检通过.*suggested_rrule.*not_future.*TZID 合法/)
  assert.match(granted.next, /%Y%m%dT%H%M%S/)
  assert.equal(granted.gate_ok, true)
  assert.equal(granted.rrule_check.ok, true)
  assert.equal(granted.rrule_check.skipped, true)
  assert.match(granted.suggested_rrule, /^(DTSTART;TZID=[^\s:]+:\d{8}T\d{6}|DTSTART:\d{8}T\d{6}Z)\nRRULE:FREQ=DAILY;COUNT=1$/)
  assert.equal(precheckRRule(granted.suggested_rrule, { nowMs: FIXED_NOW, localTz: 'Asia/Shanghai' }).ok, true, 'suggested_rrule passes its own precheck')

  // rrule precheck combines with the approval gate: ok = gate_ok && rrule_check.ok.
  const badYearRrule = 'DTSTART;TZID=Asia/Shanghai:20251225T081500\nRRULE:FREQ=DAILY;COUNT=1'
  const rruleFailed = await atFixedNow(() => tool.execute({ handoff: file, rrule: badYearRrule }, { agent: inside }))
  assert.deepEqual([rruleFailed.ok, rruleFailed.gate_ok, rruleFailed.rrule_check.ok, rruleFailed.status], [false, true, false, 'grant'])
  assert.ok(rruleFailed.rrule_check.codes.includes('dtstart-year-mismatch'))
  assert.match(rruleFailed.next, /审批门禁通过，但 rrule 预检未过：.*疑似年份笔误.*suggested_rrule/)

  const futureRrule = 'DTSTART:20261225T001500Z\nRRULE:FREQ=DAILY;COUNT=1'
  const bothPass = await atFixedNow(() => tool.execute({ handoff: file, rrule: futureRrule }, { agent: inside }))
  assert.deepEqual([bothPass.ok, bothPass.gate_ok, bothPass.rrule_check.ok], [true, true, true])
  assert.equal(made.calls.fullAccess, 0, 'a pre-flight never grants full access')
  assert.deepEqual(plugin.stats.recent({ limit: 100 }).filter(event => event.kind !== 'compaction_guard'), [], 'a grant writes no ledger row either')

  // The incident shape: the verdict lines sit outside the yaml fence.
  const bare = `# K3 review (fixture)\n\n- 被审 handoff sha256：\`${sha256(handoff)}\`\n\nverdict: READY\np0: 0\n`
  writeFileSync(join(workspace, review), bare)
  writeFileSync(join(workspace, `${file}.approval.json`), JSON.stringify({
    schema: 'session-relay-approval/v2', handoff: file, handoff_sha256: sha256(handoff), reviewer: 'kimi-a/k3.1-pro', verdict: 'READY',
    review_file: review, review_sha256: sha256(bare),
  }))
  const denied = await tool.execute({ handoff: file }, { agent: inside })
  assert.deepEqual([denied.ok, denied.status, denied.handoff, denied.sha], [false, 'deny', file, sha256(handoff)])
  assert.deepEqual(denied.reasons.map(item => item.code), ['review-verdict-block-missing'])
  assert.match(denied.next, /```yaml 代码块（verdict: READY \/ p0: 0）后重新 approve/)
  assert.equal(denied.gate_ok, false)
  const gateFailBadRrule = await atFixedNow(() => tool.execute({ handoff: file, rrule: badYearRrule }, { agent: inside }))
  assert.deepEqual([gateFailBadRrule.ok, gateFailBadRrule.gate_ok, gateFailBadRrule.rrule_check.ok], [false, false, false])
  assert.equal(gateFailBadRrule.next, denied.next, 'gate failure keeps its original next text even when rrule also fails')
  const gateFailGoodRrule = await atFixedNow(() => tool.execute({ handoff: file, rrule: futureRrule }, { agent: inside }))
  assert.deepEqual([gateFailGoodRrule.ok, gateFailGoodRrule.gate_ok, gateFailGoodRrule.rrule_check.ok], [false, false, true])
  assert.equal(made.calls.fullAccess, 0)

  // The other next-step hints follow the first reason code.
  const hint = async (code, args) => (await tool.execute(args, { agent: inside })).next
  unlinkSync(join(workspace, `${file}.approval.json`))
  assert.equal(await hint('approval-missing', { handoff: file }), '先运行 approve 生成审批记录。')
  assert.match(await hint('handoff-sha-mismatch', { handoff: file, sha256: '0'.repeat(64) }), /不要用排程前的旧 sha/)
  assert.match(await hint('expected-sha-invalid', { handoff: file, sha256: 'abc' }), /按 reasons 修复后重新 approve/)
  assert.match(await hint('other', { handoff: 'docs/relay/NOPE.md' }), /按 reasons 修复后重新 approve/)

  // The reviewer chain: with K3.2 Flash off the chain (the 2026-12-24
  // profile) an approval that names it is refused and the hint names the
  // enabled candidates; the same record on the chain passes.
  const chain = {
    strategy: 'first-available', effort: 'high', enforce: true,
    candidates: [
      { provider: 'kimi-a', model: 'k3.2-flash', enabled: false },
      { provider: 'ollama', model: 'deepseek-v4.1-flash:1214', enabled: true },
    ],
  }
  await plugin.saveConfig({ reviewers: chain })
  writeFileSync(join(workspace, review), receipt)
  const sealWith = reviewer => writeFileSync(join(workspace, `${file}.approval.json`), JSON.stringify({
    schema: 'session-relay-approval/v2', handoff: file, handoff_sha256: sha256(handoff), reviewer, verdict: 'READY',
    review_file: review, review_sha256: sha256(receipt),
  }))
  sealWith('k3.2-flash')
  const offChain = await tool.execute({ handoff: file }, { agent: inside })
  assert.deepEqual(offChain.reasons.map(item => item.code), ['approval-reviewer-disabled'])
  assert.match(offChain.next, /已启用候选：ollama\/deepseek-v4\.1-flash:1214/)
  assert.match(offChain.next, /重新创建只读复核子代理/)
  assert.match(offChain.next, /候选已禁用/)
  assert.doesNotMatch(offChain.next, /不在当前复核方链/, 'a disabled candidate is not reported as absent from the chain (P2-3)')
  sealWith('kimi-a/k3.1-pro')
  assert.match(await hint('approval-reviewer-not-in-chain', { handoff: file }), /不在当前复核方链/)
  assert.equal(offChain.proof, undefined, 'a denial carries no proof')

  // Receipt terminal block naming an off-chain account under a bare on-chain approval (P0-1).
  const receiptOffChain = `# K3 review (fixture)\n\n- 被审 handoff sha256：\`${sha256(handoff)}\`\n\n\`\`\`yaml\nreviewer: kimi-b/deepseek-v4.1-flash:1214\nverdict: READY\np0: 0\n\`\`\`\n`
  writeFileSync(join(workspace, review), receiptOffChain)
  writeFileSync(join(workspace, `${file}.approval.json`), JSON.stringify({
    schema: 'session-relay-approval/v2', handoff: file, handoff_sha256: sha256(handoff), reviewer: 'deepseek-v4.1-flash:1214', verdict: 'READY',
    review_file: review, review_sha256: sha256(receiptOffChain),
  }))
  const receiptDenied = await tool.execute({ handoff: file }, { agent: inside })
  assert.deepEqual(receiptDenied.reasons.map(item => item.code), ['review-reviewer-not-in-chain'])
  assert.match(receiptDenied.next, /复核回执终审块写的复核方不在已启用链内（已启用候选：ollama\/deepseek-v4\.1-flash:1214）：用链内候选重新复核，回执与审批记录写同一个，再 approve。/)

  // Multiple reasons at once: a non-chain code in first place does not hide
  // the chain refusal — `next` still gives the chain fix (R2 P2-1).
  writeFileSync(join(workspace, review), receipt)
  writeFileSync(join(workspace, `${file}.approval.json`), JSON.stringify({
    schema: 'session-relay-approval/v2', handoff: file, handoff_sha256: '1'.repeat(64), reviewer: 'k3.2-flash', verdict: 'READY',
    review_file: review, review_sha256: sha256(receipt),
  }))
  const multiReason = await tool.execute({ handoff: file }, { agent: inside })
  assert.equal(multiReason.ok, false)
  assert.equal(multiReason.reasons[0].code, 'approval-handoff-sha-mismatch')
  assert.ok(multiReason.reasons.some(item => item.code === 'approval-reviewer-disabled'))
  assert.match(multiReason.next, /已启用候选：ollama\/deepseek-v4\.1-flash:1214/)
  assert.match(multiReason.next, /候选已禁用/)

  writeFileSync(join(workspace, review), receipt)
  sealWith('deepseek-v4.1-flash:1214')
  const onChain = await tool.execute({ handoff: file }, { agent: inside })
  assert.deepEqual([onChain.ok, onChain.proof.reviewer], [true, 'deepseek-v4.1-flash:1214'])
  assert.equal((await env.get('/state')).json().reviewers.enforce, true)
  // The flag round-trips over HTTP config and the gate honours the opt-out.
  await env.post('/config', JSON.stringify({ reviewers: { ...chain, enforce: false } }))
  assert.equal((await env.get('/state')).json().reviewers.enforce, false)
  sealWith('k3.2-flash')
  assert.equal((await tool.execute({ handoff: file }, { agent: inside })).ok, true, 'enforce off: the byte binding alone decides')
  assert.deepEqual(plugin.stats.recent({ limit: 100 }).filter(event => event.kind !== 'compaction_guard'), [], 'chain checks write no ledger row either')
  plugin.dispose()
})
