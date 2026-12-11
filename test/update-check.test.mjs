/**
 * The read-only update check: semver precedence, GitHub response parsing, the
 * short-lived cache, classified failures, and the guarded GET route that maps
 * them to a 502. The panel itself is covered by test/client.test.mjs.
 */

import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test } from 'node:test'

import { PREFIX, createRouter } from '../src/http.js'
import { UpdateCheckError, compareVersions, createUpdateChecker, parseVersion } from '../src/update-check.js'
import { demoConfig, fakeWebServer, makeCtx, mountPlugin, tempHome } from './helpers.mjs'

const ORIGIN = 'http://127.0.0.1:54216'
const REPO = 'joypatmos/dsh-session-relay'
const NOW = Date.UTC(2026, 11, 11, 8, 0, 0)

function response(body, { status = 200, headers = {} } = {}) {
  return { status, headers: new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])), json: async () => body }
}

function release(overrides = {}) {
  return {
    tag_name: 'v0.3.1',
    name: 'dsh-session-relay 0.3.1',
    html_url: `https://github.com/${REPO}/releases/tag/v0.3.1`,
    published_at: '2026-12-11T06:00:00Z',
    ...overrides,
  }
}

function recorder(reply) {
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push({ url, options })
    return typeof reply === 'function' ? reply(url, options) : reply
  }
  return { calls, fetchImpl }
}

async function call(handler, method, path, { body, headers = {} } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(body)])
  req.url = path
  req.method = method
  req.headers = { host: '127.0.0.1:54216', ...headers }
  req.socket = { encrypted: false }
  const res = {
    headersSent: false,
    status: 0,
    headers: {},
    text: '',
    writeHead(status, heads) { this.status = status; this.headers = heads },
    end(text) { this.text = String(text ?? ''); this.headersSent = true },
  }
  await handler(req, res)
  return { status: res.status, headers: res.headers, text: res.text, json: () => JSON.parse(res.text) }
}

test('parseVersion accepts a tag or a release, and nothing else', () => {
  assert.deepEqual(parseVersion('v0.3.1'), { major: 0, minor: 3, patch: 1, prerelease: null })
  assert.deepEqual(parseVersion('1.2.3-rc.1'), { major: 1, minor: 2, patch: 3, prerelease: 'rc.1' })
  assert.equal(parseVersion('0.3'), null)
  assert.equal(parseVersion('v0.3.1.4'), null)
  assert.equal(parseVersion('latest'), null)
  assert.equal(parseVersion(''), null)
})

test('compareVersions follows semver precedence, including prereleases', () => {
  assert.equal(compareVersions('0.3.0', '0.3.1'), -1)
  assert.equal(compareVersions('v0.3.1', '0.3.1'), 0)
  assert.equal(compareVersions('0.4.0', '0.3.9'), 1)
  assert.equal(compareVersions('1.0.0-rc.1', '1.0.0'), -1)
  assert.equal(compareVersions('1.0.0-alpha', '1.0.0-beta'), -1)
  assert.equal(compareVersions('1.0.0-rc.2', '1.0.0-rc.10'), -1)
  assert.equal(compareVersions('1.0.0-2', '1.0.0-alpha'), -1)
  assert.equal(compareVersions('nope', '1.0.0'), null)
})

test('a newer release is reported with its canonical URL and one polite request', async () => {
  const { calls, fetchImpl } = recorder(response(release()))
  const check = createUpdateChecker({ repo: REPO, currentVersion: '0.3.0', fetchImpl, now: () => NOW })
  const result = await check()
  assert.deepEqual(result, {
    ok: true,
    current: '0.3.0',
    latest: '0.3.1',
    updateAvailable: true,
    tag: 'v0.3.1',
    name: 'dsh-session-relay 0.3.1',
    url: `https://github.com/${REPO}/releases/tag/v0.3.1`,
    publishedAt: '2026-12-11T06:00:00.000Z',
    checkedAt: NOW,
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `https://api.github.com/repos/${REPO}/releases/latest`)
  assert.equal(calls[0].options.method, 'GET')
  assert.equal(calls[0].options.redirect, 'error')
  assert.equal(calls[0].options.headers['user-agent'], 'dsh-session-relay/0.3.0')
  assert.equal(calls[0].options.headers.accept, 'application/vnd.github+json')
  assert.ok(calls[0].options.signal instanceof AbortSignal)
})

test('the same release, or a newer installed version, is not an update', async () => {
  const same = createUpdateChecker({ repo: REPO, currentVersion: '0.3.1', fetchImpl: recorder(response(release())).fetchImpl })
  assert.equal((await same()).updateAvailable, false)
  const ahead = createUpdateChecker({ repo: REPO, currentVersion: '0.4.0', fetchImpl: recorder(response(release())).fetchImpl })
  assert.equal((await ahead()).updateAvailable, false)
})

test('a successful answer is cached until the window expires, and force bypasses it', async () => {
  let clock = 1_000
  const { calls, fetchImpl } = recorder(response(release()))
  const check = createUpdateChecker({ repo: REPO, currentVersion: '0.3.0', fetchImpl, now: () => clock, cacheMs: 10_000 })
  assert.equal((await check()).cached, undefined)
  clock += 5_000
  const cached = await check()
  assert.equal(cached.cached, true)
  assert.equal(calls.length, 1)
  await check({ force: true })
  assert.equal(calls.length, 2)
  clock += 10_000
  await check()
  assert.equal(calls.length, 3)
})

test('a failed answer is cached briefly so a retry does not hammer the API', async () => {
  let clock = 1_000
  const { calls, fetchImpl } = recorder(response({}, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }))
  const check = createUpdateChecker({ repo: REPO, currentVersion: '0.3.0', fetchImpl, now: () => clock, failureCacheMs: 5_000 })
  await assert.rejects(check(), (error) => error instanceof UpdateCheckError && error.code === 'update_check_rate_limited')
  clock += 1_000
  await assert.rejects(check(), (error) => error.code === 'update_check_rate_limited')
  assert.equal(calls.length, 1)
  clock += 5_000
  await assert.rejects(check(), (error) => error.code === 'update_check_rate_limited')
  assert.equal(calls.length, 2)
})

test('GitHub failures map to classified codes', async () => {
  const cases = [
    [response({}, { status: 404 }), 'update_check_no_release'],
    [response({}, { status: 429 }), 'update_check_rate_limited'],
    [response({}, { status: 403 }), 'update_check_refused'],
    [response({}, { status: 500 }), 'update_check_failed'],
    [{ status: 200, headers: new Map(), json: async () => { throw new SyntaxError('bad') } }, 'update_check_bad_response'],
    [response(release({ tag_name: 'latest' })), 'update_check_bad_response'],
  ]
  for (const [reply, code] of cases) {
    const check = createUpdateChecker({ repo: REPO, currentVersion: '0.3.0', fetchImpl: recorder(reply).fetchImpl })
    await assert.rejects(check(), (error) => error instanceof UpdateCheckError && error.code === code, code)
  }
})

test('network failures and timeouts are classified, and never leak the URL in the message', async () => {
  const offline = createUpdateChecker({ repo: REPO, currentVersion: '0.3.0', fetchImpl: async () => { throw new TypeError('fetch failed') } })
  await assert.rejects(offline(), (error) => error.code === 'update_check_network')
  const slow = createUpdateChecker({
    repo: REPO,
    currentVersion: '0.3.0',
    timeoutMs: 10,
    fetchImpl: (url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        const error = new Error('aborted')
        error.name = 'AbortError'
        reject(error)
      })
    }),
  })
  await assert.rejects(slow(), (error) => error.code === 'update_check_timeout' && !error.message.includes('api.github.com'))
})

test('a release URL outside this repository is replaced by the canonical one', async () => {
  const check = createUpdateChecker({
    repo: REPO,
    currentVersion: '0.3.0',
    fetchImpl: recorder(response(release({ html_url: 'https://evil.example/releases/tag/v0.3.1' }))).fetchImpl,
  })
  assert.equal((await check()).url, `https://github.com/${REPO}/releases/tag/v0.3.1`)
  const otherRepo = createUpdateChecker({
    repo: REPO,
    currentVersion: '0.3.0',
    fetchImpl: recorder(response(release({ html_url: 'https://github.com/someone/else/releases/tag/v0.3.1' }))).fetchImpl,
  })
  assert.equal((await otherRepo()).url, `https://github.com/${REPO}/releases/tag/v0.3.1`)
})

test('the configuration validates its repository and installed version', () => {
  assert.throws(() => createUpdateChecker({ repo: 'not-a-repo', currentVersion: '0.3.0' }), TypeError)
  assert.throws(() => createUpdateChecker({ repo: REPO, currentVersion: 'nightly' }), TypeError)
})

test('GET /update-check reaches the checker, forwards force and refuses other verbs', async () => {
  const options = []
  const router = createRouter({
    sensitive: () => [],
    getOrigin: () => null,
    updateCheck: async (value) => {
      options.push(value)
      return { ok: true, current: '0.3.1', latest: '0.3.1', updateAvailable: false }
    },
  })
  const plain = await call(router, 'GET', `${PREFIX}/update-check`)
  assert.equal(plain.status, 200)
  assert.deepEqual(plain.json(), { ok: true, current: '0.3.1', latest: '0.3.1', updateAvailable: false })
  assert.deepEqual(options[0], { force: false })
  const forced = await call(router, 'GET', `${PREFIX}/update-check?force=1`)
  assert.equal(forced.status, 200)
  assert.deepEqual(options[1], { force: true })
  const post = await call(router, 'POST', `${PREFIX}/update-check`, { body: '{}', headers: { origin: ORIGIN, 'content-type': 'application/json' } })
  assert.equal(post.status, 405)
  assert.equal(post.headers.allow, 'GET')
})

test('the mounted route answers 200 on success and 502 with a classed code on failure', async () => {
  const original = globalThis.fetch
  const workspace = tempHome('update-ws')
  try {
    globalThis.fetch = async () => response(release({ tag_name: 'v9.9.9', html_url: `https://github.com/${REPO}/releases/tag/v9.9.9` }))
    const made = makeCtx({ webServer: fakeWebServer({ origin: ORIGIN }) })
    const plugin = mountPlugin(made.ctx, demoConfig(workspace), { home: tempHome('update'), now: () => NOW })
    const ok = await call(plugin.router, 'GET', `${PREFIX}/update-check`)
    assert.equal(ok.status, 200)
    assert.deepEqual([ok.json().ok, ok.json().latest, ok.json().updateAvailable], [true, '9.9.9', true])
    plugin.dispose()

    globalThis.fetch = async () => response({}, { status: 403, headers: { 'x-ratelimit-remaining': '0' } })
    const made2 = makeCtx({ webServer: fakeWebServer({ origin: ORIGIN }) })
    const plugin2 = mountPlugin(made2.ctx, demoConfig(workspace), { home: tempHome('update-2'), now: () => NOW })
    const refused = await call(plugin2.router, 'GET', `${PREFIX}/update-check`)
    assert.equal(refused.status, 502)
    assert.equal(refused.json().error.code, 'update_check_rate_limited')
    assert.equal(refused.text.includes('api.github.com'), false)
    plugin2.dispose()
  } finally {
    globalThis.fetch = original
  }
})
