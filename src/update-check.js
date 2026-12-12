/**
 * Read-only "check for updates" against the public GitHub Releases API.
 *
 * The check is strictly on demand: nothing here runs at mount, on a timer or
 * in the background. One press of the panel button makes one HTTPS request to
 * `api.github.com` — no credentials, cookies or session data are sent — and the
 * answer is cached for a few minutes so a second press does not spend another
 * unit of GitHub's anonymous rate limit (60 requests per hour per address).
 *
 * The parser trusts nothing in the response: the tag must be a semver, the
 * release URL must stay on this repository's `/releases/` path (otherwise the
 * canonical URL is rebuilt from the tag), and every failure is reduced to an
 * {@link UpdateCheckError} with a short, path-free message. The caller maps it
 * to an HTTP error; the module itself has no HTTP or DSH dependency.
 */

export const DEFAULT_TIMEOUT_MS = 5_000
export const DEFAULT_CACHE_MS = 10 * 60 * 1000
export const DEFAULT_FAILURE_CACHE_MS = 60 * 1000
export const MAX_BODY_BYTES = 1024 * 1024
export const API_VERSION = '2022-11-28'

/** A failed check, classified for the client (`timeout`, `network`, `rate_limited`, …). */
export class UpdateCheckError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'UpdateCheckError'
    this.code = code
  }
}

/**
 * Parse a tag or version into its semver parts, or `null`.
 * @param {unknown} value
 * @returns {{ major: number, minor: number, patch: number, prerelease: string | null } | null}
 */
export function parseVersion(value) {
  const match = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z.-]{1,64}))?(?:\+([0-9A-Za-z.-]{1,64}))?$/.exec(String(value ?? '').trim())
  if (match === null) return null
  // SemVer forbids leading zeros in the numeric core and in numeric
  // prerelease identifiers, and build metadata may not hold empty identifiers.
  if ([match[1], match[2], match[3]].some(part => part.length > 1 && part[0] === '0')) return null
  if (match[4] !== undefined && !validIdentifiers(match[4], true)) return null
  if (match[5] !== undefined && !validIdentifiers(match[5], false)) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  }
}

function validIdentifiers(value, prerelease) {
  return value.split('.').every((part) => {
    if (part === '') return false
    if (prerelease && /^\d+$/.test(part) && part.length > 1 && part[0] === '0') return false
    return true
  })
}

/** Numeric identifiers compare by value; length then lexicographic avoids `Number` precision loss. */
function compareNumericIdentifier(left, right) {
  if (left.length !== right.length) return left.length < right.length ? -1 : 1
  if (left === right) return 0
  return left < right ? -1 : 1
}

/**
 * Semver precedence (`-1`, `0`, `1`), ignoring build metadata, or `null` when
 * either side is not a version. A release outranks its prereleases.
 * @param {unknown} left
 * @param {unknown} right
 * @returns {-1 | 0 | 1 | null}
 */
export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === null || b === null) return null
  for (const part of ['major', 'minor', 'patch']) {
    if (a[part] !== b[part]) return a[part] < b[part] ? -1 : 1
  }
  if (a.prerelease === b.prerelease) return 0
  if (a.prerelease === null) return 1
  if (b.prerelease === null) return -1
  const as = a.prerelease.split('.')
  const bs = b.prerelease.split('.')
  for (let index = 0; index < Math.max(as.length, bs.length); index += 1) {
    if (as[index] === undefined) return -1
    if (bs[index] === undefined) return 1
    const an = /^\d+$/.test(as[index])
    const bn = /^\d+$/.test(bs[index])
    if (an && bn) {
      const difference = compareNumericIdentifier(as[index], bs[index])
      if (difference !== 0) return difference
    } else if (an !== bn) {
      return an ? -1 : 1
    } else if (as[index] !== bs[index]) {
      return as[index] < bs[index] ? -1 : 1
    }
  }
  return 0
}

function headerOf(response, name) {
  const headers = response?.headers
  if (headers !== null && typeof headers === 'object' && typeof headers.get === 'function') return headers.get(name)
  if (headers !== null && typeof headers === 'object') {
    const key = Object.keys(headers).find(candidate => candidate.toLowerCase() === name)
    return key === undefined ? null : headers[key]
  }
  return null
}

function safeReleaseUrl(repo, tag, candidate) {
  const canonical = `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`
  if (typeof candidate !== 'string' || candidate.length > 300) return canonical
  try {
    const url = new URL(candidate)
    if (url.protocol !== 'https:' || url.hostname !== 'github.com') return canonical
    if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return canonical
    if (!url.pathname.startsWith(`/${repo}/releases/`)) return canonical
    return url.toString()
  } catch {
    return canonical
  }
}

/**
 * Build a checker bound to one repository and one installed version.
 *
 * @param {{
 *   repo: string,
 *   currentVersion: string,
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 *   timeoutMs?: number,
 *   cacheMs?: number,
 *   failureCacheMs?: number,
 *   userAgent?: string,
 * }} options
 */
export function createUpdateChecker({
  repo,
  currentVersion,
  fetchImpl = typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined,
  now = Date.now,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  cacheMs = DEFAULT_CACHE_MS,
  failureCacheMs = DEFAULT_FAILURE_CACHE_MS,
  userAgent = `dsh-session-relay/${currentVersion}`,
} = {}) {
  if (typeof repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new TypeError('repo must look like "owner/name"')
  }
  if (parseVersion(currentVersion) === null) throw new TypeError('currentVersion must be a semantic version')
  if (fetchImpl !== undefined && typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function')
  const endpoint = `https://api.github.com/repos/${repo}/releases/latest`
  let cached = null
  let failure = null
  let inflight = null

  function timeoutError() {
    return new UpdateCheckError('update_check_timeout', `GitHub did not answer within ${Math.round(timeoutMs / 1_000)} s`)
  }

  function oversizedError() {
    return new UpdateCheckError('update_check_bad_response', 'GitHub returned an oversized response')
  }

  /**
   * Close a body we are not going to finish reading.
   *
   * The cancellation is never awaited: a stream that ignores `cancel()` must
   * not hold the check (and its in-flight slot) open. Rejections are dropped
   * on purpose — the body is already unusable.
   *
   * @param {{ cancel?: () => Promise<void> }|null|undefined} target a body or a reader
   */
  function cancelQuietly(target) {
    if (target === null || target === undefined || typeof target.cancel !== 'function') return
    try {
      const pending = target.cancel()
      if (pending !== null && pending !== undefined && typeof pending.catch === 'function') pending.catch(() => {})
    } catch {
      // The stream is already closed or locked; nothing to release.
    }
  }

  /**
   * Read the release body without buffering more than MAX_BODY_BYTES.
   *
   * A stream body is cancelled as soon as one chunk pushes the UTF-8 total
   * over the limit, instead of waiting for `text()` to finish and checking
   * afterwards (the 0.3.1 P1). Every early exit closes the body: the declared
   * size is checked before reading, and a read that loses the deadline race
   * cancels its reader too. The per-request deadline bounds a read that
   * stalls after the headers.
   *
   * A response without a stream body (a custom fetch implementation) has no
   * chunk boundary to stop at, so it falls back to `text()` with the same
   * byte cap. That path cannot be bounded below the implementation's own
   * buffering; it is a compatibility fallback, not the normal path.
   *
   * @param {object} response the fetch Response
   * @param {Promise<never>} deadline rejects with the timeout error
   * @returns {Promise<string>} the decoded body
   */
  async function readBoundedBody(response, deadline) {
    const body = response?.body
    const streamable = body !== null && body !== undefined && typeof body.getReader === 'function'
    const declared = Number(headerOf(response, 'content-length'))
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      cancelQuietly(body)
      throw oversizedError()
    }
    if (!streamable) {
      const text = await Promise.race([response.text(), deadline])
      if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) throw oversizedError()
      return text
    }
    const reader = body.getReader()
    const chunks = []
    let total = 0
    try {
      for (;;) {
        const step = await Promise.race([reader.read(), deadline])
        if (step.done === true) break
        const chunk = step.value instanceof Uint8Array ? step.value : new Uint8Array(step.value)
        total += chunk.byteLength
        if (total > MAX_BODY_BYTES) {
          cancelQuietly(reader)
          throw oversizedError()
        }
        chunks.push(chunk)
      }
    } catch (error) {
      cancelQuietly(reader)
      if (error instanceof UpdateCheckError) throw error
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw timeoutError()
      throw error
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return new TextDecoder().decode(bytes)
  }

  async function requestLatest() {
    if (typeof fetchImpl !== 'function') {
      throw new UpdateCheckError('update_check_unavailable', 'This runtime provides no fetch')
    }
    const controller = new AbortController()
    // A deadline race bounds the whole exchange even when a custom fetch
    // implementation ignores the abort signal; the signal still cancels a
    // native body read that stalls after the headers.
    let timer = null
    const deadline = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(timeoutError())
      }, timeoutMs)
    })
    try {
      let response
      try {
        response = await Promise.race([
          fetchImpl(endpoint, {
            method: 'GET',
            redirect: 'error',
            headers: {
              accept: 'application/vnd.github+json',
              'user-agent': userAgent,
              'x-github-api-version': API_VERSION,
            },
            signal: controller.signal,
          }),
          deadline,
        ])
      } catch (error) {
        if (error instanceof UpdateCheckError) throw error
        if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw timeoutError()
        throw new UpdateCheckError('update_check_network', 'Could not reach GitHub; check the network and retry')
      }
      const status = Number(response?.status)
      if (status === 404) {
        throw new UpdateCheckError('update_check_no_release', 'This repository has no published release yet')
      }
      if (status === 403 || status === 429) {
        if (status === 429 || headerOf(response, 'x-ratelimit-remaining') === '0') {
          throw new UpdateCheckError('update_check_rate_limited', 'GitHub\'s anonymous rate limit is exhausted (60 requests per hour); try again later')
        }
        throw new UpdateCheckError('update_check_refused', `GitHub refused the request (HTTP ${status})`)
      }
      if (status !== 200) {
        throw new UpdateCheckError('update_check_failed', `GitHub answered HTTP ${status}`)
      }
      let release
      try {
        const text = await readBoundedBody(response, deadline)
        release = JSON.parse(text)
      } catch (error) {
        if (error instanceof UpdateCheckError) throw error
        if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw timeoutError()
        throw new UpdateCheckError('update_check_bad_response', 'GitHub returned a body that is not JSON')
      }
      const tag = typeof release?.tag_name === 'string' ? release.tag_name.trim() : ''
      if (parseVersion(tag) === null) {
        throw new UpdateCheckError('update_check_bad_response', 'GitHub returned a release tag that is not a version')
      }
      const latest = tag.replace(/^v/, '')
      const publishedAt = typeof release?.published_at === 'string' && Number.isFinite(Date.parse(release.published_at))
        ? new Date(release.published_at).toISOString()
        : null
      return {
        ok: true,
        current: currentVersion,
        latest,
        updateAvailable: compareVersions(currentVersion, latest) === -1,
        tag,
        name: typeof release?.name === 'string' && release.name !== '' ? release.name.slice(0, 200) : null,
        url: safeReleaseUrl(repo, tag, release?.html_url),
        publishedAt,
        checkedAt: now(),
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * One check, served from the short-lived cache unless `force` is set.
   * @param {{ force?: boolean }} [options]
   */
  async function check({ force = false } = {}) {
    const startedAt = now()
    if (!force && cached !== null && startedAt - cached.at < cacheMs) {
      return { ...cached.value, cached: true }
    }
    // Join an in-flight check before reading the failure cache: a forced retry
    // must not let a concurrent caller observe the stale failure it replaces.
    if (inflight !== null) return inflight
    if (!force && failure !== null && startedAt - failure.at < failureCacheMs) throw failure.error
    inflight = requestLatest()
      .then((value) => {
        cached = { at: startedAt, value }
        failure = null
        return value
      }, (error) => {
        const classified = error instanceof UpdateCheckError
          ? error
          : new UpdateCheckError('update_check_failed', 'The update check failed')
        failure = { at: startedAt, error: classified }
        throw classified
      })
      .finally(() => {
        inflight = null
      })
    return inflight
  }

  return check
}

export default createUpdateChecker
