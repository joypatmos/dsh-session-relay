/**
 * HTTP surface of the plugin: same-origin guard, route table and the common
 * JSON/error handling.
 *
 * DSH does not validate plugin routes, so every request passes this guard:
 *
 * - `sec-fetch-site: cross-site` → 403.
 * - A request that carries `Origin` must match the server origin exactly
 *   (scheme + host + port, from `webServer.getOrigin()`, or derived from the
 *   loopback `Host` header when that is unavailable) → otherwise 403.
 * - Writes (POST) need either `Origin`, or a `Host` that names this server's own
 *   loopback authority. The Desktop shell is the reason for the second form: it
 *   serves the panel from `dsh-app://app` and reverse-proxies every other
 *   request to this server after deleting `Origin` and `Sec-Fetch-Site`
 *   (`forwardWebRequest` in the DeepSeek Harness desktop main process). DSH's
 *   own `/api` fence trusts that shape because the `Host` fence already bound
 *   the request; a browser write always carries `Origin`, and a cross-site JSON
 *   write needs a preflight this server never grants. A write without either is
 *   refused; a loopback curl usually passes through its `Host`, and any other
 *   client sends `-H "Origin: <server-origin>"`.
 * - When the web server is bound to a non-loopback address every write is
 *   refused: this version has no authentication of its own.
 * - POST bodies must be `application/json` (415), at most 64 KB (413) and
 *   valid JSON (400).
 *
 * Errors are reported as `{ error: { code, message, details } }`. Messages
 * never echo host paths: sensitive prefixes are replaced by placeholders and
 * unexpected errors are reduced to a generic sentence — the raw error goes to
 * the host log only.
 */

export const PREFIX = '/api/dsh-session-relay'
export const BODY_LIMIT = 64 * 1024
export const DRAIN_TIMEOUT_MS = 2_000

export class HttpError extends Error {
  constructor(status, code, message, details = {}) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
    this.details = details
  }
}

/** Loopback check for a URL hostname (127/8, ::1, localhost, mapped forms). */
export function isLoopbackHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  // `::` is the unspecified address, not loopback: a listener bound to it is
  // reachable from every interface, so it must not unlock writes.
  if (host === '::1') return true
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (v4 !== null) return v4.slice(1).every(octet => Number(octet) <= 255) && Number(v4[1]) === 127
  const mapped = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (mapped !== null) return mapped.slice(1).every(octet => Number(octet) <= 255) && Number(mapped[1]) === 127
  return false
}

/**
 * Origin derived from the request's own `Host` header, and only for a loopback
 * authority: an arbitrary Host must never become the trusted origin.
 *
 * The header is parsed as a WHATWG `http(s)` URL rather than sliced by hand, so
 * a malformed authority (`[::1]evil.example`, `127.999.999.999`, userinfo, a
 * path, a query) yields null instead of a loopback hostname. IPv6 keeps its
 * brackets in {@link isLoopbackHost}'s input and the normalized `origin` is what
 * the caller compares with the server's own origin.
 */
export function originOfHost(req) {
  const raw = String(req?.headers?.host ?? '').trim()
  if (raw === '') return null
  // `new URL()` happily normalizes a path, a trailing dot segment or an empty
  // port onto the same origin, so reject the raw shapes first: a bare authority
  // carries no `/ \ ? #` and no dangling colon, and normalization must not be
  // the only thing standing between a malformed Host and a trusted origin.
  const hostPart = raw.startsWith('[') ? raw.slice(0, raw.indexOf(']') + 1) : raw.split(':')[0]
  if (/[/\\?#]/.test(raw) || raw.endsWith(':') || hostPart.endsWith('.')) return null
  const protocol = req?.socket?.encrypted ? 'https:' : 'http:'
  let url
  try {
    url = new URL(`${protocol}//${raw}`)
  } catch {
    return null
  }
  if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') return null
  if (!isLoopbackHost(url.hostname)) return null
  return url.origin
}

/**
 * The origin a same-origin request must carry. `getOrigin()` (the web
 * server's own answer) wins; otherwise it is derived from the request, and
 * only for a loopback `Host` header — an arbitrary Host must not become the
 * trusted origin.
 */
export function resolveOrigin(getOrigin, req) {
  if (typeof getOrigin === 'function') {
    try {
      const value = getOrigin()
      if (typeof value === 'string' && value !== '') return value
    } catch {
      /* not bound yet */
    }
  }
  return originOfHost(req)
}

/** Hostname of a `Host` header (`127.0.0.1:54216`, `[::1]:3000`, `localhost`). */
export function hostnameOfHostHeader(host) {
  const value = String(host ?? '')
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    return end === -1 ? '' : value.slice(1, end)
  }
  const colon = value.indexOf(':')
  return colon === -1 ? value : value.slice(0, colon)
}

/**
 * @returns {{ ok: true }|{ ok: false, status: number, code: string, message: string }}
 */
export function checkRequestGuard(req, { origin = null } = {}) {
  const headers = req?.headers ?? {}
  const method = String(req?.method ?? 'GET').toUpperCase()
  if (String(headers['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') {
    return { ok: false, status: 403, code: 'cross_site', message: 'Cross-site requests are not allowed' }
  }
  const raw = headers.origin
  if (raw === undefined || raw === null || raw === '') {
    if (method === 'GET' || method === 'HEAD') return { ok: true }
    // No Origin is acceptable only when the request reached this server through
    // its own loopback Host: that is the Desktop shell's reverse proxy (it
    // strips Origin and Sec-Fetch-Site before forwarding) and a local client,
    // while a cross-site browser write carries Origin and a JSON cross-site
    // write would need a preflight this server never answers. DSH's own /api
    // fence applies the same rule for a missing Origin (it then still checks its
    // signed cookie; this plugin has no authentication of its own).
    const own = originOfHost(req)
    if (own !== null && (origin === null || sameOrigin(own, origin))) return { ok: true }
    return { ok: false, status: 403, code: 'origin_required', message: 'Write requests must carry an Origin header or arrive on the server\'s own loopback address' }
  }
  if (origin === null) {
    return { ok: false, status: 403, code: 'origin_unavailable', message: 'The server origin could not be determined' }
  }
  if (!sameOrigin(String(raw), origin)) {
    return { ok: false, status: 403, code: 'origin_mismatch', message: 'Request origin does not match this server' }
  }
  return { ok: true }
}

/** Exact scheme + host + port comparison (the serializations may differ in case). */
export function sameOrigin(left, right) {
  if (left === right) return true
  try {
    return new URL(left).origin === new URL(right).origin
  } catch {
    return false
  }
}

async function drain(stream) {
  if (stream === undefined || stream === null || stream.readable === false || stream.destroyed) return
  stream.resume()
  await new Promise(resolve => {
    let timer
    const done = () => {
      clearTimeout(timer)
      resolve()
    }
    timer = setTimeout(done, DRAIN_TIMEOUT_MS)
    stream.once('end', done)
    stream.once('close', done)
    stream.once('error', done)
  })
}

/** Read a JSON request body (content-type, size and syntax enforced). */
export async function readJsonBody(req, limit = BODY_LIMIT) {
  const type = String(req.headers?.['content-type'] ?? '').split(';')[0].trim().toLowerCase()
  if (type !== 'application/json') {
    await drain(req)
    throw new HttpError(415, 'unsupported_media_type', 'Content-Type must be application/json')
  }
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) {
      await drain(req)
      throw new HttpError(413, 'payload_too_large', `Request body exceeds ${limit} bytes`)
    }
    chunks.push(chunk)
  }
  if (total === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body is not valid JSON')
  }
}

export function sendJson(res, status, value, headers = {}) {
  if (res.headersSent) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  })
  res.end(JSON.stringify(value))
}

/** Absolute-path shapes that must never reach a client. */
const PATH_PATTERNS = [
  /\/(?:Users|home|private\/var|var\/folders|var\/tmp|tmp|Applications|Volumes|mnt|media)\/[^\s"'`<>)\]]+/g,
  /\b[A-Za-z]:\\(?:Users|Documents and Settings|Windows|Program Files)(?:\\[^\s"'`<>|)\]]*)?/g,
]

function literalOf(secret) {
  return typeof secret === 'string' ? secret : (secret?.value ?? '')
}

/** Replace sensitive literals and host path shapes in a message. */
export function sanitizeMessage(message, secrets = []) {
  let text = typeof message === 'string' ? message : String(message ?? '')
  // Longest literal first: the data directory is replaced before the home it sits in.
  const ordered = [...(Array.isArray(secrets) ? secrets : [])].sort((a, b) => literalOf(b).length - literalOf(a).length)
  for (const secret of ordered) {
    const value = typeof secret === 'string' ? secret : secret?.value
    const label = typeof secret === 'string' ? '<redacted>' : (secret?.label ?? '<redacted>')
    if (typeof value !== 'string' || value.length < 4) continue
    text = text.split(value).join(label)
  }
  for (const pattern of PATH_PATTERNS) text = text.replace(pattern, '<path>')
  return text.slice(0, 2_000)
}

function sanitizeDetails(details, secrets) {
  if (details === null || typeof details !== 'object' || Array.isArray(details)) return {}
  const out = {}
  for (const [key, value] of Object.entries(details).slice(0, 50)) {
    out[String(key).slice(0, 80)] = typeof value === 'string' ? sanitizeMessage(value, secrets) : value
  }
  return out
}

/**
 * Reduce any thrown value to the client-facing error. Our own errors
 * (HttpError, ConfigError) keep their message; everything else becomes a
 * generic 500 — the raw text may contain a host path.
 */
export function sanitizeError(error, secrets = []) {
  if (error instanceof HttpError) {
    return { status: error.status, code: error.code, message: sanitizeMessage(error.message, secrets), details: sanitizeDetails(error.details, secrets) }
  }
  if (error !== null && typeof error === 'object' && error.name === 'ConfigError' && typeof error.code === 'string') {
    return { status: 400, code: error.code, message: sanitizeMessage(error.message, secrets), details: sanitizeDetails(error.details, secrets) }
  }
  return { status: 500, code: 'internal_error', message: 'Internal error; the host log holds the details', details: {} }
}

function errorBody(error) {
  return { error: { code: error.code, message: error.message, details: error.details ?? {} } }
}

function queryOf(url) {
  return {
    get raw() {
      return url.search
    },
    get: name => url.searchParams.get(name),
    number: (name, fallback) => {
      const raw = url.searchParams.get(name)
      if (raw === null || raw === '') return fallback
      const value = Number(raw)
      return Number.isFinite(value) ? value : fallback
    },
  }
}

/** `{confirm:true}` is required by every destructive POST. */
export function requireConfirm(body) {
  if (body === null || typeof body !== 'object' || body.confirm !== true) {
    throw new HttpError(400, 'confirmation_required', 'This request must carry {"confirm":true}')
  }
}

const ROUTES = {
  '/health': { get: (deps) => deps.health() },
  '/version': { get: (deps) => deps.version() },
  '/state': { get: (deps) => deps.state() },
  '/stats': { get: (deps, ctx) => deps.stats(ctx.query) },
  '/ledger': { get: async (deps, ctx) => ({ ok: true, events: await deps.ledger(ctx.query) }) },
  '/config': { get: (deps) => deps.config(), post: (deps, ctx) => deps.saveConfig(ctx.body) },
  '/config/reset': { post: (deps, ctx) => { requireConfirm(ctx.body); return deps.resetConfig() } },
  '/probe': { post: (deps, ctx) => deps.probe(ctx.body) },
  '/probe-routes': { post: (deps, ctx) => deps.probeRoutes(ctx.body) },
  '/backfill': { post: (deps, ctx) => deps.backfill(ctx.body) },
  '/stats/reset': { post: (deps, ctx) => { requireConfirm(ctx.body); return deps.resetStats() } },
  '/handoffs': { get: (deps, ctx) => deps.handoffs(ctx.query) },
  '/update-check': { get: (deps, ctx) => deps.updateCheck({ force: ctx.query.get('force') === '1' }) },
}

/**
 * Build the `(req, res)` handler registered under PREFIX.
 *
 * Every dependency is a function supplied by index.js, which keeps this
 * module free of filesystem and DSH access and makes the route table testable
 * with plain stubs.
 */
export function createRouter(deps) {
  const sensitive = typeof deps.sensitive === 'function' ? deps.sensitive : () => []
  return async function handle(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://dsh.invalid')
      const route = url.pathname.startsWith(`${PREFIX}/`) ? url.pathname.slice(PREFIX.length) : null
      const method = String(req.method ?? 'GET').toUpperCase()
      if (route === null || !Object.hasOwn(ROUTES, route)) {
        sendJson(res, 404, errorBody({ code: 'not_found', message: 'Unknown route' }))
        return
      }
      const origin = resolveOrigin(deps.getOrigin, req)
      const guard = checkRequestGuard(req, { origin })
      if (!guard.ok) {
        sendJson(res, guard.status, errorBody(guard))
        return
      }
      const entry = ROUTES[route]
      const allowed = Object.keys(entry).map(name => name.toUpperCase())
      const verb = method.toLowerCase()
      if (!Object.hasOwn(entry, verb)) {
        sendJson(res, 405, errorBody({ code: 'method_not_allowed', message: `Method ${method} is not allowed here` }), { allow: allowed.join(', ') })
        return
      }
      if (method !== 'GET' && origin !== null && !isLoopbackHost(hostnameOf(origin))) {
        sendJson(res, 403, errorBody({ code: 'non_loop_back', message: 'Write requests are refused while the web server is bound to a non-loopback address' }))
        return
      }
      const ctx = { query: queryOf(url), body: method === 'GET' ? undefined : await readJsonBody(req, deps.bodyLimit) }
      const value = await entry[verb](deps, ctx)
      sendJson(res, 200, value)
    } catch (error) {
      const safe = sanitizeError(error, safeSensitive(sensitive))
      if (safe.status >= 500) deps.onError?.(error)
      sendJson(res, safe.status, errorBody(safe))
    }
  }
}

function safeSensitive(sensitive) {
  try {
    return sensitive()
  } catch {
    return []
  }
}

function hostnameOf(origin) {
  try {
    return new URL(origin).hostname
  } catch {
    return ''
  }
}

export default createRouter
