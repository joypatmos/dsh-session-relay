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
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    status,
    headers: new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])),
    text: async () => text,
    json: async () => JSON.parse(text),
  }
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

/** A fetch Response stand-in whose body is consumed chunk by chunk. */
function streamResponse(chunks, { status = 200, headers = {}, onCancel } = {}) {
  const queue = [...chunks]
  let cancelled = false
  return {
    status,
    headers: new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])),
    body: {
      getReader() {
        return {
          async read() {
            return queue.length === 0 ? { done: true, value: undefined } : { done: false, value: queue.shift() }
          },
          async cancel() {
            cancelled = true
            if (onCancel !== undefined) onCancel()
          },
        }
      },
    },
    get cancelled() { return cancelled },
    text: async () => { throw new Error('a stream body must be read through its reader') },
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
  assert.deepEqual(parseVersion('1.0.0+build.1'), { major: 1, minor: 0, patch: 0, prerelease: null }, 'build metadata is ignored')
  assert.equal(parseVersion('0.3'), null)
  assert.equal(parseVersion('v0.3.1.4'), null)
  assert.equal(parseVersion('01.2.3'), null, 'no leading zeros in the core')
  assert.equal(parseVersion('1.0.0-01'), null, 'no leading zeros in numeric prerelease identifiers')
  assert.equal(parseVersion('1.0.0-alpha..1'), null, 'no empty prerelease identifiers')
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
  assert.equal(compareVersions('1.0.0+build.1', '1.0.0'), 0, 'build metadata has no precedence')
  assert.equal(compareVersions('1.0.0-9007199254740992', '1.0.0-9007199254740993'), -1, 'numeric identifiers compare exactly')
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
    [{ status: 200, headers: new Map(), text: async () => 'not json' }, 'update_check_bad_response'],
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

test('a body that ignores the abort signal still times out, and oversized bodies are refused', async () => {
  const stalled = createUpdateChecker({
    repo: REPO,
    currentVersion: '0.3.0',
    timeoutMs: 10,
    fetchImpl: async () => ({ status: 200, headers: new Map(), text: () => new Promise(() => {}) }),
  })
  await assert.rejects(stalled(), (error) => error instanceof UpdateCheckError && error.code === 'update_check_timeout')

  const declared = createUpdateChecker({
    repo: REPO,
    currentVersion: '0.3.0',
    fetchImpl: recorder(response(release(), { headers: { 'content-length': String(2 * 1024 * 1024) } })).fetchImpl,
  })
  await assert.rejects(declared(), (error) => error.code === 'update_check_bad_response', 'declared size')

  const chunked = createUpdateChecker({
    repo: REPO,
    currentVersion: '0.3.0',
    fetchImpl: async () => ({ status: 200, headers: new Map(), text: async () => 'x'.repeat(1024 * 1024 + 1) }),
  })
  await assert.rejects(chunked(), (error) => error.code === 'update_check_bad_response', 'actual size')
})

test('a stream body is read incrementally, decoded across chunk boundaries, and cancelled when oversized', async () => {
  // The multibyte character is split between two chunks: concatenating the
  // bytes before decoding is what keeps it intact.
  const payload = Buffer.from(JSON.stringify(release({ name: '版本 0.3.1' })), 'utf8')
  const cut = payload.indexOf(Buffer.from('版', 'utf8')) + 1
  const chunks = [new Uint8Array(payload.subarray(0, cut)), new Uint8Array(payload.subarray(cut))]
  assert.equal(Buffer.concat(chunks).toString('utf8').includes('版本 0.3.1'), true, 'the fixture splits a character')

  const streamed = createUpdateChecker({
    repo: REPO,
    currentVersion: '0.3.0',
    fetchImpl: async () => streamResponse(chunks),
  })
  const result = await streamed()
  assert.deepEqual([result.ok, result.latest, result.name], [true, '0.3.1', '版本 0.3.1'], 'the streamed body is decoded byte-exactly')

  // Two 600 KiB chunks cross the 1 MiB line on the second read: the body is
  // never fully buffered, and the stream is cancelled instead of drained.
  let cancelledAt = null
  const big = streamResponse([new Uint8Array(600 * 1024), new Uint8Array(600 * 1024)], { onCancel: () => { cancelledAt = 2 } })
  const oversized = createUpdateChecker({ repo: REPO, currentVersion: '0.3.0', fetchImpl: async () => big })
  await assert.rejects(oversized(), (error) => error.code === 'update_check_bad_response' && error.message.includes('oversized'), 'streamed size')
  assert.equal(big.cancelled, true, 'the body stream is cancelled')
  assert.equal(cancelledAt, 2, 'cancelled right after the chunk that crossed the limit')
})

test('the byte cap counts UTF-8 bytes, not JavaScript characters', async () => {
  // 600k two-byte characters are 1.2 MiB on the wire but only 600k string
  // units: the old `text.length` check let this through.
  const multibyte = 'é'.repeat(600 * 1024)
  assert.equal(Buffer.byteLength(multibyte, 'utf8') > 1024 * 1024, true)
  assert.equal(multibyte.length < 1024 * 1024, true, 'a character count alone would pass')
  const check = createUpdateChecker({
    repo: REPO,
    currentVersion: '0.3.0',
    fetchImpl: async () => ({ status: 200, headers: new Map(), text: async () => multibyte }),
  })
  await assert.rejects(check(), (error) => error.code === 'update_check_bad_response', 'byte size')
})

test('a missing fetch is unavailable rather than a network failure', async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = undefined
    const check = createUpdateChecker({ repo: REPO, currentVersion: '0.3.0' })
    await assert.rejects(check(), (error) => error instanceof UpdateCheckError && error.code === 'update_check_unavailable')
    const workspace = tempHome('update-unavailable')
    const made = makeCtx({ webServer: fakeWebServer({ origin: ORIGIN }) })
    const plugin = mountPlugin(made.ctx, demoConfig(workspace), { home: tempHome('update-unavailable-home'), now: () => NOW })
    const answer = await call(plugin.router, 'GET', `${PREFIX}/update-check`)
    assert.equal(answer.status, 502)
    assert.equal(answer.json().error.code, 'update_check_unavailable')
    plugin.dispose()
  } finally {
    globalThis.fetch = original
  }
})

test('force bypasses a cached failure, and a concurrent call joins that retry', async () => {
  let clock = 1_000
  const calls = []
  let slow = false
  let releaseSlow
  const fetchImpl = async () => {
    calls.push(1)
    if (calls.length === 1) return response({}, { status: 403, headers: { 'x-ratelimit-remaining': '0' } })
    if (slow) await new Promise((resolve) => { releaseSlow = resolve })
    return response(release())
  }
  const check = createUpdateChecker({ repo: REPO, currentVersion: '0.3.0', fetchImpl, now: () => clock, failureCacheMs: 60_000 })
  await assert.rejects(check(), (error) => error.code === 'update_check_rate_limited')
  slow = true
  const forced = check({ force: true })
  const joined = check()
  releaseSlow()
  assert.equal((await forced).latest, '0.3.1')
  assert.equal((await joined).latest, '0.3.1', 'the concurrent call joins the forced retry, not the stale failure')
  assert.equal(calls.length, 2)
  assert.equal((await check()).cached, true)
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
