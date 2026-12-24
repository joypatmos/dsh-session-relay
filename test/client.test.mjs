/**
 * Client side (docs/PLAN.md §12, §16 `client.test.mjs`).
 *
 * In the browser the shell's module loader runs `client.js` through
 * `window.__ModuleLoader__.load({ id, factory })` and hands the factory its
 * module table (`require('react')`). Here the same source is run in a fresh
 * V8 context with:
 *
 * - a `window` / `document` stub whose `<head>` records style tags, whose
 *   elements record clicks / focus / attachment, and which counts event
 *   listeners;
 * - a small React stand-in: `createElement` plus dependency-aware
 *   `useState` / `useEffect` / `useMemo` / `useCallback` / `useRef`, so the
 *   panel goes through real "load → render → effect → re-render" passes
 *   and its effect cleanups can be counted;
 * - fake timers, so the auto-refresh interval and the toast / copy / download
 *   timeouts can be inspected and fired deterministically;
 * - a `fetch` that forwards every call to the **real** router of
 *   `src/http.js` (same-origin guard, route table, JSON and error handling)
 *   over fake `req` / `res` objects with stubbed host dependencies. A route
 *   the client invents is a real 404 here, and a refused write is the real
 *   `{ error: { code, message, details } }` body.
 *
 * The element tree of every tab is expanded (function components are
 * called, refs are attached) and must not throw; the locale dictionaries
 * must be complete in both languages; the stylesheet may only use the
 * host theme tokens; and every resource the plugin registers through
 * `ctx.effect` must be gone after disposal.
 *
 * Run: node --test test/client.test.mjs
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { HttpError, PREFIX, createRouter } from '../src/http.js'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const CLIENT_SOURCE = readFileSync(join(root, 'client.js'), 'utf8')
const readJson = name => JSON.parse(readFileSync(join(root, 'locale', name), 'utf8'))
/** The npm package name — the id the shell's ModuleLoader addresses this client bundle by. */
const PACKAGE_NAME = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name

/** Loopback origin of the fake web server (the guard refuses writes elsewhere). */
const ORIGIN = 'http://127.0.0.1:54216'
/** The unscoped plugin name: what `/version` reports and the `data-plugin` of the stylesheet. Not the module id. */
const PLUGIN_ID = 'dsh-session-relay'
const NS = 'plugin.sessionRelay'
const PANEL_ID = 'session-relay'
const VERSION = '0.3.1'
/** A fixed "now": 2026-12-10 12:00:00 local time. */
const NOW = new Date(2026, 11, 10, 12, 0, 0).getTime()
const MINUTE = 60_000
const HOUR =  3_600_000
const DAY = 86_400_000

const immediate = () => new Promise(resolvePromise => setImmediate(resolvePromise))
const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
const sameDeps = (left, right) => left === right || (
  Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => Object.is(item, right[index]))
)

// ---------------------------------------------------------------------------
// Fixtures (shapes of index.js `stateView` / `statsView` / `handoffView` and
// src/stats.js events; every path and id is a placeholder)
// ---------------------------------------------------------------------------

function defaultConfig() {
  return {
    enabled: true,
    workspaces: [
      { id: 'legacy-project', match: 'project-id', projectId: 'demo-project', label: 'Demo project' },
      { id: 'ws-demo-path', match: 'path', path: '/workspace/demo', label: 'Demo path' },
    ],
    thresholdTokens: 450_000,
    softThresholdTokens: 430_000,
    emergencyThresholdTokens: 480_000,
    injectOnThreshold: true,
    autoFullAccess: true,
    autoFailover: true,
    maxFailovers: 2,
    excludeSubagents: true,
    reviewers: {
      strategy: 'first-available',
      effort: 'high',
      enforce: true,
      candidates: [
        { id: 'kimi-a/k3.1-pro', provider: 'kimi-a', model: 'k3.1-pro', label: 'Kimi A · K3.1 Pro', enabled: true },
        { id: 'kimi-b/k3.1-pro', provider: 'kimi-b', model: 'k3.1-pro', label: 'Kimi B · K3.1 Pro', enabled: true },
        { id: 'kimi-c/k3.1-pro', provider: 'kimi-c', model: 'k3.1-pro', label: 'Kimi C · K3.1 Pro', enabled: false },
      ],
    },
    policy: { policyPath: 'docs/SESSION_RELAY_POLICY_demo.md', bootstrapMarker: '[DSH-RELAY-BOOTSTRAP]', approvalSuffix: '.approval.json' },
    decision: { enabled: true, enforce: true },
    stats: { retentionDays: 180, maxSessions: 2_000, rescanMinutes: 5, autoBackfill: true },
    ui: { refreshMs: 15_000 },
  }
}

const SESSION_ALPHA = 'sess-00000000-aaaa-4000-8000-000000000001'
const SESSION_GAMMA = 'sess-00000000-cccc-4000-8000-000000000003'

const sessionRows = [
  {
    id: SESSION_ALPHA, cwd: '/workspace/demo/packages/app', workspaceId: 'ws-demo-path',
    firstSeen: NOW - 2 * HOUR, lastSeen: NOW - 5 * MINUTE, activeMs: 95 * MINUTE, wallMs: 115 * MINUTE,
    pressurePeak: 452_300, relayDue: 1, failovers: 1, bootstrap: true, bootstrapKind: 'granted',
  },
  {
    id: 'sess-00000000-bbbb-4000-8000-000000000002', cwd: '/workspace/other', workspaceId: 'legacy-project',
    firstSeen: NOW - 2 * DAY, lastSeen: NOW - DAY, activeMs: 30 * MINUTE, wallMs: DAY,
    pressurePeak: 0, relayDue: 0, failovers: 0, bootstrap: false, bootstrapKind: 'seen',
  },
]

const SHA_A = 'a1b2c3d4e5f6'.repeat(5) + 'a1b2c3d4'
const SHA_C = 'c3d4e5f6a7b8'.repeat(5) + 'c3d4e5f6'

/** Newest first, as `stats.recent()` returns them. */
const events = [
  { v: 1, id: 'evt-6', at: NOW - MINUTE, kind: 'reviewer_pick', sessionId: SESSION_ALPHA, provider: 'kimi-a', model: 'k3.1-pro', strategy: 'first-available' },
  { v: 1, id: 'evt-5', at: NOW - 2 * MINUTE, kind: 'failover', sessionId: SESSION_ALPHA, from: 'A', to: { provider: 'ollama-b' }, code: 'route_error', origin: 'live' },
  {
    v: 1, id: 'evt-4', at: NOW - 3 * MINUTE, kind: 'relay_due', sessionId: SESSION_ALPHA, cwd: '/workspace/demo', workspaceId: 'ws-demo-path',
    pressureTokens: 455_000, thresholdTokens: 450_000, soft: 430_000, emergency: 480_000, model: 'demo-model', provider: 'demo', meta: {}, origin: 'live',
  },
  {
    v: 1, id: 'evt-3', at: NOW - 4 * MINUTE, kind: 'relay_due', sessionId: SESSION_ALPHA, cwd: '/workspace/other', workspaceId: 'legacy-project',
    pressureTokens: 481_000, thresholdTokens: 450_000, soft: 430_000, emergency: 480_000, model: 'demo-model', provider: 'demo', meta: {}, origin: 'backfill',
  },
  { v: 1, id: 'evt-2', at: NOW - 5 * MINUTE, kind: 'bootstrap_grant', sessionId: SESSION_ALPHA, handoff: 'docs/relay/HANDOFF_demo-01.md', reviewer: 'kimi-a/k3.1-pro', verdict: 'READY' },
  { v: 1, id: 'evt-1', at: NOW - 6 * MINUTE, kind: 'bootstrap_seen', sessionId: SESSION_ALPHA },
  { v: 1, id: 'evt-0', at: NOW - 7 * MINUTE, kind: 'handoff_seen', sessionId: SESSION_ALPHA, handoff: 'docs/relay/HANDOFF_demo-02.md' },
]

const handoffRows = [
  {
    id: 'ho-1', workspaceId: 'ws-demo-path', file: 'docs/relay/HANDOFF_demo-01.md', name: 'HANDOFF_demo-01.md', relayStatus: 'CONTINUE',
    oldSession: 'sess-old-0001', sha256: SHA_A, shaPartial: false, size: 2_048, mtimeMs: NOW - DAY, at: NOW - DAY + HOUR, approvedAt: NOW - DAY + HOUR,
    approval: { reviewer: 'kimi-a/k3.1-pro', verdict: 'READY', handoff_sha256: SHA_A, relay_id: 'demo-01', approved_at: new Date(NOW - DAY + HOUR).toISOString(), matchesFile: true },
  },
  {
    id: 'ho-2', workspaceId: 'legacy-project', file: 'docs/evidence/round-2/HANDOFF_demo-02.md', name: 'HANDOFF_demo-02.md', relayStatus: 'BLOCKED',
    oldSession: null, sha256: SHA_C, shaPartial: true, size: 70_000, mtimeMs: NOW - 2 * DAY, at: NOW - 2 * DAY, approvedAt: null, approval: null,
  },
  {
    id: 'ho-3', workspaceId: 'ws-demo-path', file: 'docs/relay/HANDOFF_demo-03.md', name: 'HANDOFF_demo-03.md', relayStatus: null,
    oldSession: null, sha256: SHA_C, shaPartial: false, size: 512, mtimeMs: NOW - 3 * DAY, at: NOW - 3 * DAY, approvedAt: null,
    approval: { reviewer: 'kimi-b/k3.1-pro', verdict: 'NEEDS_WORK', handoff_sha256: SHA_A, relay_id: 'demo-03', approved_at: null, matchesFile: false },
  },
]

/** `/state.reviewers.candidates` after a catalog read (src/reviewers.js `describe`). */
const reviewerCatalog = [
  { id: 'kimi-a/k3.1-pro', provider: 'kimi-a', model: 'k3.1-pro', label: 'Kimi A · K3.1 Pro', enabled: true, catalogAvailable: true, catalogState: 'listed', efforts: ['low', 'high'], effortSupported: true },
  { id: 'kimi-b/k3.1-pro', provider: 'kimi-b', model: 'k3.1-pro', label: 'Kimi B · K3.1 Pro', enabled: true, catalogAvailable: false, catalogState: 'model-missing', efforts: null, effortSupported: null },
  { id: 'kimi-c/k3.1-pro', provider: 'kimi-c', model: 'k3.1-pro', label: 'Kimi C · K3.1 Pro', enabled: false, catalogAvailable: null, catalogState: 'not-probed', efforts: null, effortSupported: null },
]

/** The fictional provider catalogs behind `POST /probe-routes`: the default lead / worker routes are listed with low / high. */
const routeCatalog = {
  ollama: ['deepseek-v4.1-flash:1017'],
  'ollama-b': ['deepseek-v4.1-flash:1017'],
  'deepseek-account': ['deepseek-flash'],
  '智谱-glm-a': ['glm-5.4'],
  '智谱-glm-b': ['glm-5.4'],
}

function statsPayload(range = '7d') {
  return {
    ok: true,
    range,
    generatedAt: NOW,
    totals: {
      monitoredSessions: 3, activeSessions: 1, relayDue: 2, handoffs: 1, failovers: 1, reviewerPicks: 1,
      avgActiveMs: 62.5 * MINUTE, totalActiveMs: 187.5 * MINUTE, peakPressure: 481_000,
    },
    byDay: [
      { date: '2026-12-08', relayDue: 0, handoffs: 0, failovers: 0, activeSessions: 1 },
      { date: '2026-12-09', relayDue: 1, handoffs: 1, failovers: 0, activeSessions: 1 },
      { date: '2026-12-10', relayDue: 1, handoffs: 0, failovers: 1, activeSessions: 1 },
    ],
    byWorkspace: [
      { workspaceId: 'ws-demo-path', label: 'Demo path', sessions: 1, relayDue: 2, handoffs: 1 },
      { workspaceId: 'legacy-project', label: 'Demo project', sessions: 1, relayDue: 0, handoffs: 0 },
      // A label a spreadsheet would run as a formula: the CSV export must quote it.
      { workspaceId: 'ws-formula', label: '=1+1', sessions: 1, relayDue: 0, handoffs: 0 },
    ],
    byReviewer: [{ provider: 'kimi-a', model: 'k3.1-pro', picks: 1, handoffs: 1 }],
    sessions: [
      sessionRows[0],
      sessionRows[1],
      // A cwd with a comma and a quote: the CSV cell must be quoted and the quote doubled.
      { ...sessionRows[0], id: SESSION_GAMMA, cwd: '/workspace/demo, "v2"', workspaceId: 'ws-formula', relayDue: 0, failovers: 0, bootstrap: false, bootstrapKind: null },
    ],
  }
}

// ---------------------------------------------------------------------------
// document / timers / React stubs
// ---------------------------------------------------------------------------

function createDocument() {
  const listeners = new Map()
  const removed = []
  const clicks = []
  const focused = []
  const add = (type, listener) => {
    if (!listeners.has(type)) listeners.set(type, new Set())
    listeners.get(type).add(listener)
  }
  const remove = (type, listener) => listeners.get(type)?.delete(listener)
  const make = (tagName) => {
    const element = {
      tagName: String(tagName).toUpperCase(),
      attributes: {},
      children: [],
      parent: null,
      textContent: '',
      style: {},
      setAttribute(name, value) { this.attributes[name] = String(value) },
      getAttribute(name) { return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null },
      appendChild(child) {
        if (child.parent !== null) child.parent.removeChild(child)
        child.parent = this
        this.children.push(child)
        return child
      },
      removeChild(child) {
        const index = this.children.indexOf(child)
        if (index !== -1) this.children.splice(index, 1)
        child.parent = null
        return child
      },
      remove() {
        if (this.parent !== null) this.parent.removeChild(this)
        removed.push(this)
      },
      click() { clicks.push(this) },
      focus() { document.activeElement = this; focused.push(this) },
      querySelector() { return null },
      querySelectorAll() { return [] },
      contains() { return false },
    }
    return element
  }
  const head = make('head')
  const document = {
    hidden: false,
    activeElement: null,
    head,
    body: make('body'),
    createElement: make,
    /** The one selector the client uses: `style[data-plugin="…"]`. */
    querySelector(selector) {
      const match = /^([a-z]+)\[([\w-]+)="([^"]*)"\]$/.exec(selector)
      if (match === null) return null
      return head.children.find(node => node.tagName === match[1].toUpperCase() && node.attributes[match[2]] === match[3]) ?? null
    },
    addEventListener: add,
    removeEventListener: remove,
    listenerCount: type => listeners.get(type)?.size ?? 0,
    removed,
    clicks,
    focused,
  }
  return document
}

/** Timers that never fire on their own: the test fires them and counts clears. */
function createTimers() {
  let seq = 1
  const intervals = new Map()
  const timeouts = new Map()
  const counts = { setInterval: 0, clearInterval: 0, setTimeout: 0, clearTimeout: 0, liveClearInterval: 0, liveClearTimeout: 0 }
  const handle = id => ({ id, unref() { return this }, ref() { return this } })
  return {
    counts,
    setInterval(fn, ms) {
      const id = seq++
      counts.setInterval += 1
      intervals.set(id, { fn, ms })
      return handle(id)
    },
    clearInterval(timer) {
      counts.clearInterval += 1
      if (intervals.delete(timer?.id)) counts.liveClearInterval += 1
    },
    setTimeout(fn, ms) {
      const id = seq++
      counts.setTimeout += 1
      timeouts.set(id, { fn, ms })
      return handle(id)
    },
    clearTimeout(timer) {
      counts.clearTimeout += 1
      if (timeouts.delete(timer?.id)) counts.liveClearTimeout += 1
    },
    intervals: () => [...intervals.values()],
    timeouts: () => [...timeouts.values()],
    /** Fire every live interval once, as the browser would on its tick. */
    tick() { for (const entry of [...intervals.values()]) entry.fn() },
    /** Run and drop every pending timeout. */
    fireTimeouts() {
      const due = [...timeouts.values()]
      timeouts.clear()
      for (const entry of due) entry.fn()
    },
  }
}

/**
 * React stand-in. One `mount()` is one component instance; hooks are
 * dependency-aware like React's, effects run after the render and their
 * cleanups before a re-run and on unmount.
 */
function createReact() {
  let current = null
  const renderer = () => {
    if (current === null) throw new Error('React stub: hook called outside of a render')
    return current
  }
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, config, ...children) {
      const props = {}
      let ref = null
      if (config !== null && config !== undefined) {
        for (const name of Object.keys(config)) {
          if (name === 'key' || name === '__source' || name === '__self') continue
          if (name === 'ref') { ref = config[name]; continue }
          props[name] = config[name]
        }
      }
      if (children.length > 0) props.children = children.length === 1 ? children[0] : children
      return { $$typeof: Symbol.for('react.element'), type, props, ref }
    },
    useState: init => renderer().useState(init),
    useEffect: (effect, deps) => renderer().useEffect(effect, deps),
    useMemo: (factory, deps) => renderer().useMemo(factory, deps),
    useCallback: (fn, deps) => renderer().useCallback(fn, deps),
    useRef: init => renderer().useRef(init),
  }
  const NEVER = Symbol('never')

  function mount(Component, props) {
    const slots = []
    const pending = []
    const self = {
      Component,
      props,
      tree: null,
      dirty: true,
      renders: 0,
      cursor: 0,
      slot(index) {
        while (slots.length <= index) slots.push({})
        return slots[index]
      },
      useState(init) {
        const slot = self.slot(self.cursor++)
        if (!('state' in slot)) slot.state = typeof init === 'function' ? init() : init
        return [slot.state, (next) => {
          const value = typeof next === 'function' ? next(slot.state) : next
          if (Object.is(value, slot.state)) return
          slot.state = value
          self.dirty = true
        }]
      },
      useRef(init) {
        const slot = self.slot(self.cursor++)
        if (!('ref' in slot)) slot.ref = { current: init }
        return slot.ref
      },
      useMemo(factory, deps) {
        const slot = self.slot(self.cursor++)
        if (!('value' in slot) || !sameDeps(slot.deps, deps)) { slot.value = factory(); slot.deps = deps }
        return slot.value
      },
      useCallback(fn, deps) {
        const slot = self.slot(self.cursor++)
        if (!('value' in slot) || !sameDeps(slot.deps, deps)) { slot.value = fn; slot.deps = deps }
        return slot.value
      },
      useEffect(effect, deps) {
        const slot = self.slot(self.cursor++)
        if (!('deps' in slot)) slot.deps = NEVER
        if (deps === undefined || !sameDeps(slot.deps, deps)) {
          slot.deps = deps
          slot.run = effect
          pending.push(slot)
        }
      },
      render(nextProps) {
        if (nextProps !== undefined) self.props = nextProps
        let passes = 0
        do {
          self.dirty = false
          self.cursor = 0
          current = self
          try {
            self.tree = self.Component(self.props)
          } finally {
            current = null
          }
          self.renders += 1
          self.flushEffects()
          passes += 1
          if (passes > 50) throw new Error('React stub: the render did not settle after 50 passes')
        } while (self.dirty)
        return self.tree
      },
      flushEffects() {
        const due = pending.splice(0)
        for (const slot of due) {
          if (typeof slot.cleanup === 'function') { slot.cleanup(); slot.cleanup = null }
        }
        for (const slot of due) {
          const cleanup = slot.run()
          slot.cleanup = typeof cleanup === 'function' ? cleanup : null
        }
      },
      unmount() {
        for (const slot of slots) {
          if (typeof slot.cleanup === 'function') { slot.cleanup(); slot.cleanup = null }
        }
      },
    }
    return self
  }

  return { React, mount }
}

// ---------------------------------------------------------------------------
// Element tree helpers
// ---------------------------------------------------------------------------

/**
 * Call every function component of the tree, attach refs to element stubs
 * and flatten the children, so the result only holds host elements and text.
 * A component that throws is recorded (and its subtree dropped), never
 * swallowed silently.
 */
function expand(node, world, out = { errors: [] }) {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (Array.isArray(node)) {
    const list = []
    for (const child of node) {
      // `createElement(..., children)` nests a mapped list one level deep.
      const expanded = expand(child, world, out)
      if (expanded === null) continue
      if (Array.isArray(expanded)) list.push(...expanded)
      else list.push(expanded)
    }
    return list
  }
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') {
    let rendered
    try {
      rendered = node.type(node.props)
    } catch (error) {
      out.errors.push(`${node.type.name || 'anonymous'}: ${error?.stack ?? error}`)
      return null
    }
    return expand(rendered, world, out)
  }
  const element = world.document.createElement(node.type)
  try {
    if (typeof node.ref === 'function') node.ref(element)
    else if (node.ref !== null && node.ref !== undefined && typeof node.ref === 'object') node.ref.current = element
  } catch (error) {
    out.errors.push(`ref(${node.type}): ${error?.stack ?? error}`)
  }
  const children = expand(node.props.children, world, out)
  return { ...node, element, children: children === null ? [] : (Array.isArray(children) ? children : [children]) }
}

function findAll(node, predicate, found = []) {
  if (node === null || node === undefined) return found
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, found)
    return found
  }
  if (typeof node !== 'object') return found
  if (predicate(node)) found.push(node)
  findAll(node.children, predicate, found)
  return found
}

const findOne = (node, predicate) => findAll(node, predicate)[0] ?? null
const hasClass = (node, name) => typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(name)
const byId = (node, id) => findOne(node, item => item.props?.id === id)
const byClass = (node, name) => findAll(node, item => hasClass(item, name))
const byType = (node, type) => findAll(node, item => item.type === type)
const byProp = (node, name, value) => findAll(node, item => item.props?.[name] === value)
function texts(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) {
    for (const child of node) texts(child, out)
    return out
  }
  if (typeof node !== 'object') {
    out.push(String(node))
    return out
  }
  texts(node.children, out)
  return out
}
/** Text content without separators (what a user reads on a button). */
const text = node => texts(node).join('')
/** Every text, separated (what `includes` checks look at). */
const flatText = node => texts(node).join(' ')
const button = (node, label) => findOne(node, item => item.type === 'button' && text(item) === label)
const buttons = (node, label) => findAll(node, item => item.type === 'button' && text(item) === label)

/** DOM-like events for the handlers of the tree. */
const event = () => ({ preventDefault() {}, stopPropagation() {} })
const click = (node) => { node?.props?.onClick?.(event()) }
const change = (node, value) => { node?.props?.onChange?.({ target: { value, checked: value === true } }) }
const key = (node, name, extra = {}) => { node?.props?.onKeyDown?.({ key: name, preventDefault() {}, stopPropagation() {}, ...extra }) }

// ---------------------------------------------------------------------------
// The host: fake `fetch` over the real router, fake plugin context
// ---------------------------------------------------------------------------

const NATIVE = { mode: 'native', reason: 'schema+config-editor', schemaAvailable: true }

/** Every fetch of every world of this file, for the route audit at the end. */
const ALL = { calls: [], consoleErrors: [], hostLog: [] }

function createBackend({ transport = 'browser' } = {}) {
  const state = {
    config: defaultConfig(),
    calls: [],
    pending: 0,
    offline: false,
    empty: false,
    saveMode: 'ok',
    backfillMode: 'ok',
    updateMode: 'ok',
    probeMode: 'ok',
    probeRoutesMode: 'ok',
    updateForces: [],
    updateReply: null,
    releaseUpdate: null,
    releaseProbe: null,
    releaseProbeRoutes: null,
    log: [],
    // `browser` is the panel loaded from the web GUI; `desktop` is the
    // Electron shell, whose `forwardWebRequest` strips Origin and
    // Sec-Fetch-Site before fetching this server.
    transport,
    // The read-only host authorization file, as `/state` reports it.
    fullAccess: { file: 'session-relay/full-access.json', status: 'absent', error: null, paths: [] },
  }
  /** index.js `stateView()`; `empty` is a host that has not seen anything yet. */
  function stateView() {
    const cfg = state.config
    if (state.empty) {
      return {
        ok: true, version: VERSION, uptimeMs: HOUR, generatedAt: NOW, enabled: cfg.enabled, persistence: NATIVE, config: clone(cfg),
        thresholds: { soft: cfg.softThresholdTokens, hard: cfg.thresholdTokens, emergency: cfg.emergencyThresholdTokens },
        warnings: [], fullAccess: clone(state.fullAccess), workspace: { rules: cfg.workspaces.length, seen: [] },
        ...(state.compaction === undefined ? {} : { compaction: clone(state.compaction) }),
        reviewers: { strategy: cfg.reviewers.strategy, effort: cfg.reviewers.effort, candidates: [] },
        kpi: { monitoredSessions: 0, activeSessions: 0, relayDue: 0, handoffs: 0, failovers: 0, reviewerPicks: 0, avgActiveMs: 0, totalActiveMs: 0, peakPressure: 0 },
        recentSessions: [], recentEvents: [],
        backfill: { running: false, lastRunAt: null, lastDurationMs: null, lastSummary: null, auto: false, rescanMinutes: 0, nextAutoAt: null },
        handoffs: { total: 0, truncated: false, scannedAt: 0 }, schema: { available: true },
      }
    }
    return {
      ok: true,
      version: VERSION,
      uptimeMs: HOUR,
      generatedAt: NOW,
      enabled: cfg.enabled,
      persistence: NATIVE,
      config: clone(cfg),
      thresholds: { soft: cfg.softThresholdTokens, hard: cfg.thresholdTokens, emergency: cfg.emergencyThresholdTokens },
      warnings: [],
      fullAccess: clone(state.fullAccess),
      workspace: {
        rules: cfg.workspaces.length,
        seen: [
          { cwd: '/workspace/demo/packages/app', workspaceId: 'ws-demo-path', label: 'Demo path', matched: true, lastSeen: NOW - 5 * MINUTE, sessions: 1 },
          { cwd: '/workspace/unmatched', workspaceId: null, label: null, matched: false, lastSeen: NOW - DAY, sessions: 1 },
        ],
      },
      ...(state.compaction === undefined ? {} : { compaction: clone(state.compaction) }),
      reviewers: { strategy: cfg.reviewers.strategy, effort: cfg.reviewers.effort, candidates: clone(reviewerCatalog) },
      kpi: { monitoredSessions: 2, activeSessions: 1, relayDue: 2, handoffs: 1, failovers: 1, reviewerPicks: 1, avgActiveMs: 62.5 * MINUTE, totalActiveMs: 125 * MINUTE, peakPressure: 481_000 },
      recentSessions: clone(sessionRows),
      recentEvents: clone(events),
      backfill: {
        running: false, lastRunAt: NOW - HOUR, lastDurationMs: 1_200,
        lastSummary: { filesSeen: 3, filesScanned: 3, eventsImported: 12 },
        auto: cfg.stats.autoBackfill, rescanMinutes: cfg.stats.rescanMinutes, nextAutoAt: NOW + 4 * MINUTE,
      },
      handoffs: { total: handoffRows.length, truncated: false, scannedAt: NOW - MINUTE },
      schema: { available: true },
    }
  }

  const deps = {
    getOrigin: () => ORIGIN,
    sensitive: () => [],
    onError: (error) => { state.log.push(error); ALL.hostLog.push(error) },
    health: () => ({ ok: true, version: VERSION, active: state.config.enabled, uptimeMs: 1 }),
    version: () => ({ name: PLUGIN_ID, version: VERSION, repositoryUrl: `https://example.invalid/${PLUGIN_ID}` }),
    state: stateView,
    stats: query => statsPayload(query.get('range') ?? '7d'),
    ledger: async (query) => {
      const kind = query.get('kind')
      const kinds = typeof kind === 'string' && kind !== '' ? new Set(kind.split(',').map(item => item.trim())) : null
      return events.filter(entry => kinds === null || kinds.has(entry.kind))
    },
    config: () => ({ ok: true, config: clone(state.config), warnings: [], persistence: NATIVE }),
    saveConfig: (body) => {
      if (state.saveMode === 'invalid') {
        throw new HttpError(400, 'invalid_config', 'thresholdTokens must stay below emergencyThresholdTokens', { thresholdTokens: 'the hard line must stay below the emergency line' })
      }
      if (state.saveMode === 'refused') throw new HttpError(409, 'config_edit_failed', 'A higher-priority profile layer owns this field', {})
      // The host merges the candidate onto the stored configuration.
      state.config = {
        ...state.config,
        ...clone(body),
        reviewers: { ...state.config.reviewers, ...(body.reviewers ?? {}) },
        decision: { ...state.config.decision, ...(body.decision ?? {}) },
        stats: { ...state.config.stats, ...(body.stats ?? {}) },
        ui: { ...state.config.ui, ...(body.ui ?? {}) },
      }
      return { ok: true, config: clone(state.config), warnings: [], persistence: NATIVE }
    },
    resetConfig: () => {
      state.config = defaultConfig()
      return { ok: true, config: clone(state.config), warnings: [], persistence: NATIVE }
    },
    probe: async (body) => {
      const view = {
        ok: true, probed: false, probedAt: NOW,
        source: body?.reviewers === undefined || body?.reviewers === null ? 'saved' : 'draft',
        strategy: state.config.reviewers.strategy, effort: state.config.reviewers.effort,
        candidates: clone(reviewerCatalog),
      }
      // `slow`: the answer is held back until the test releases it, and it then
      // differs from an immediate one (nothing listed) so a late answer that
      // wrongly lands is visible.
      if (state.probeMode === 'slow') {
        return new Promise((resolve) => {
          state.releaseProbe = () => resolve({ ...view, candidates: view.candidates.map(candidate => ({ ...candidate, catalogAvailable: false, catalogState: 'model-missing', efforts: null, effortSupported: null })) })
        })
      }
      return view
    },
    // index.js `probeRoutesView` over a fictional catalog: a listed model
    // declares low / high, an unknown provider is an error, any other model is
    // missing. `slow` holds the answer back like `probe` above.
    probeRoutes: async (body) => {
      if (state.probeRoutesMode === 'refused') throw new HttpError(400, 'invalid_routes', 'lead.candidates must contain 1 to 8 entries', {})
      const describe = (block, listed = true) => (block?.candidates ?? []).map((candidate) => {
        const known = Object.hasOwn(routeCatalog, candidate.provider)
        const found = known && routeCatalog[candidate.provider].includes(candidate.model)
        const facts = known
          ? (found && listed ? { catalogAvailable: true, catalogState: 'listed', efforts: ['low', 'high'], effortSupported: (candidate.effort ?? block?.effort) !== 'max' }
            : { catalogAvailable: false, catalogState: 'model-missing', efforts: null, effortSupported: null })
          : { catalogAvailable: false, catalogState: 'provider-error', efforts: null, effortSupported: null }
        return { ...candidate, ...facts }
      })
      const has = key => body?.[key] !== undefined && body?.[key] !== null
      const lead = has('lead') ? body.lead : state.config.lead
      const worker = has('worker') ? body.worker : state.config.worker
      const view = (listed) => {
        const out = {
          ok: true, probed: false, probedAt: NOW,
          semantics: 'catalog-only: listModels registration; quota, credentials and reasoning tier are NOT probed',
          source: has('lead') || has('worker') ? 'draft' : 'saved',
        }
        if (has('lead') || !has('worker')) out.lead = { strategy: lead?.strategy ?? 'inherit', candidates: describe(lead, listed) }
        if (has('worker') || !has('lead')) out.worker = { enabled: worker?.enabled !== false, effort: worker?.effort ?? 'high', candidates: describe(worker, listed) }
        return out
      }
      if (state.probeRoutesMode === 'slow') {
        return new Promise((resolve) => { state.releaseProbeRoutes = () => resolve(view(false)) })
      }
      return view(true)
    },
    backfill: async () => {
      if (state.backfillMode === 'busy') return { ok: false, started: false, reason: 'already-running', summary: null, backfill: { running: true } }
      return { ok: true, started: true, reason: null, summary: { filesSeen: 4, filesScanned: 4, eventsImported: 12 }, backfill: { running: false } }
    },
    resetStats: () => ({ ok: true }),
    handoffs: () => ({
      ok: true, generatedAt: NOW, scannedAt: NOW - MINUTE, truncated: false, warnings: 0,
      scanned: { roots: 1, dirs: 2, entries: 3 }, rows: clone(handoffRows),
    }),
    updateCheck: async options => {
      state.updateForces.push(options?.force === true)
      const reply = overrides => ({
        ok: true, current: VERSION, latest: '9.9.9', updateAvailable: true, tag: 'v9.9.9',
        name: 'Demo release', url: 'https://github.com/joypatmos/dsh-session-relay/releases/tag/v9.9.9',
        publishedAt: new Date(NOW).toISOString(), checkedAt: NOW, ...overrides,
      })
      if (state.updateMode === 'slow') {
        return new Promise((resolve) => { state.releaseUpdate = () => resolve(reply(state.updateReply ?? {})) })
      }
      if (state.updateMode === 'rate-limited') {
        throw new HttpError(502, 'update_check_rate_limited', "GitHub's anonymous rate limit is exhausted (60 requests per hour); try again later")
      }
      if (state.updateMode === 'malicious') {
        return reply({ url: 'javascript:alert(1)', latest: '<img src=x onerror=alert(1)>', name: '<b>owned</b>' })
      }
      if (state.updateMode === 'unknown-code') throw new HttpError(502, 'update_check_weird', 'classified: update_check_weird')
      if (state.updateMode.startsWith('update_check_')) {
        throw new HttpError(502, state.updateMode, `classified: ${state.updateMode}`)
      }
      return reply(state.updateReply ?? {})
    },
  }
  const handle = createRouter(deps)

  /** A browser `fetch`: resolves relative URLs, rejects when offline, JSON in and out. */
  async function fetch(url, init = {}) {
    const target = new URL(String(url), ORIGIN)
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    const call = { method: init.method ?? 'GET', path: target.pathname, search: target.search, body, headers: init.headers ?? {}, init, status: 0 }
    state.calls.push(call)
    ALL.calls.push(call)
    if (state.offline) throw new TypeError('fetch failed')
    state.pending += 1
    try {
      // A browser adds the Origin header to a same-origin write (and to no read).
      const headers = { host: target.host, 'sec-fetch-site': 'same-origin', ...(init.headers ?? {}), ...(body === undefined ? {} : { origin: ORIGIN }) }
      // The Desktop shell proxy deletes Origin and Sec-Fetch-Site; only the
      // loopback Host it re-adds from the target URL survives the hop.
      if (state.transport === 'desktop') {
        delete headers.origin
        delete headers['sec-fetch-site']
      }
      call.transportHeaders = headers
      const chunks = body === undefined ? [] : [Buffer.from(init.body)]
      const req = {
        method: call.method,
        url: `${target.pathname}${target.search}`,
        headers,
        socket: { encrypted: false },
        readable: true,
        destroyed: false,
        resume() {},
        async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
      }
      const res = {
        headersSent: false,
        status: 200,
        headers: {},
        body: '',
        writeHead(status, list) { this.status = status; this.headers = list; this.headersSent = true },
        end(text) { this.body = text ?? '' },
      }
      await handle(req, res)
      call.status = res.status
      return { ok: res.status < 400, status: res.status, headers: res.headers, async json() { return JSON.parse(res.body) } }
    } finally {
      state.pending -= 1
    }
  }

  return { state, fetch, calls: () => state.calls }
}

function interpolate(template, params) {
  if (params === null || params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, name) => (Object.hasOwn(params, name) ? String(params[name]) : match))
}

/**
 * The plugin context as the client shell hands it over: `effect`, `slots`
 * (`inject` + `register`), `locale` (`register` / `bind` / `getSnapshot` /
 * `subscribe`) and `get`. The bound `t` reads the active language on every
 * call and records every key it could not resolve.
 */
function createHost({ language = 'zh', locale = true } = {}) {
  const host = {
    effects: [],
    registrations: [],
    localeRegistrations: [],
    subscribers: new Set(),
    missingKeys: [],
    requestedKeys: new Set(),
    language,
    revision: 0,
    ctx: null,
  }
  const translate = (ns, key, params) => {
    host.requestedKeys.add(key)
    for (const entry of host.localeRegistrations) {
      if (entry.ns !== ns) continue
      const table = entry.dicts[host.language] ?? entry.dicts.zh ?? entry.dicts.en
      if (table !== null && table !== undefined && Object.hasOwn(table, key)) return interpolate(table[key], params)
    }
    host.missingKeys.push(key)
    return key
  }
  let owner = null
  host.ctx = {
    effect(setup, label) {
      const entry = { label, dispose: null, calls: 0 }
      const dispose = setup()
      entry.dispose = typeof dispose === 'function' ? dispose : null
      host.effects.push(entry)
      return () => host.disposeEffect(entry)
    },
    get: () => undefined,
    slots: {
      inject(slot, callback) {
        const previous = owner
        owner = slot
        let dispose
        try {
          dispose = callback()
        } finally {
          owner = previous
        }
        return typeof dispose === 'function' ? dispose : () => {}
      },
      register(options, component) {
        const entry = { slot: owner, options, component, removed: false }
        host.registrations.push(entry)
        return () => { entry.removed = true }
      },
    },
  }
  if (locale) {
    host.ctx.locale = {
      register(ns, dicts) {
        host.localeRegistrations.push({ ns, dicts })
        host.revision += 1
        return () => {}
      },
      bind: ns => (key, params) => translate(ns, key, params),
      // The real snapshot's active language is `active` (not `locale` / `id`).
      getSnapshot: () => ({ active: host.language, locales: [{ id: 'zh' }, { id: 'en' }], revision: host.revision }),
      subscribe(listener) {
        host.subscribers.add(listener)
        return () => host.subscribers.delete(listener)
      },
    }
  }
  host.setLanguage = (id) => {
    host.language = id
    host.revision += 1
    for (const listener of [...host.subscribers]) listener()
  }
  host.registration = slot => host.registrations.find(entry => entry.slot === slot)
  host.disposeEffect = (entry) => {
    entry.calls += 1
    if (entry.calls === 1 && entry.dispose !== null) entry.dispose()
  }
  host.disposeAll = () => { for (const entry of [...host.effects]) host.disposeEffect(entry) }
  return host
}

// ---------------------------------------------------------------------------
// The world: client.js in a fresh context, applied to a host
// ---------------------------------------------------------------------------

function createWorld(hostOptions) {
  const document = createDocument()
  const timers = createTimers()
  const backend = createBackend({ transport: hostOptions?.transport ?? 'browser' })
  const { React, mount } = createReact()
  const consoleErrors = []
  const clipboard = []
  const objectUrls = new Map()
  const revoked = []
  let urlSeq = 0
  class FakeURL extends URL {
    static createObjectURL(blob) {
      const url = `blob:nodedata:${++urlSeq}`
      objectUrls.set(url, blob)
      return url
    }
    static revokeObjectURL(url) {
      revoked.push(url)
      objectUrls.delete(url)
    }
  }
  const quietConsole = {
    error: (...args) => {
      const line = args.map(item => String(item?.stack ?? item)).join(' ')
      consoleErrors.push(line)
      ALL.consoleErrors.push(line)
    },
    warn: () => {},
    info: () => {},
    log: () => {},
  }
  let loaded
  const window = {
    navigator: { language: 'zh-CN', clipboard: { writeText: async (value) => { clipboard.push(value) } } },
    __ModuleLoader__: { load(definition) { loaded = definition } },
  }
  vm.runInNewContext(CLIENT_SOURCE, {
    window,
    document,
    navigator: window.navigator,
    fetch: backend.fetch,
    console: quietConsole,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    URL: FakeURL,
    Blob,
  }, { filename: 'client.js' })

  const world = {
    document,
    timers,
    backend,
    React,
    consoleErrors,
    clipboard,
    objectUrls,
    revoked,
    window,
    loaded,
    host: null,
    renderer: null,
    require(name) {
      if (name === 'react') return React
      throw new Error(`unexpected module: ${name}`)
    },
    /** Run `apply` on a fresh host (a second call is a hot reload). */
    start(options) {
      const host = createHost(options)
      world.exports.apply(host.ctx)
      world.host = host
      return host
    },
    /** Mount the `main` panel with the props the slot injects. */
    panel() {
      const main = world.host.registration('main')
      world.renderer = mount(main.component, main.options.inject())
      return world.renderer
    },
    /** Render, let the pending requests and state updates land, render again. */
    async settle(rounds = 8) {
      for (let round = 0; round < rounds; round += 1) {
        world.renderer.render()
        await immediate()
        if (backend.state.pending === 0 && !world.renderer.dirty) break
      }
      return world.view()
    },
    /** The expanded element tree of the current render; a throwing component fails loudly. */
    view() {
      const out = { errors: [] }
      const tree = expand(world.renderer.render(), world, out)
      assert.deepEqual(out.errors, [], 'no component threw while rendering')
      return tree
    },
  }
  world.exports = loaded.factory(world.require)
  world.start(hostOptions)
  world.panel()
  return world
}

/** Open a tab and wait for the data it loads. */
async function openTab(world, id) {
  click(byId(world.view(), `sr-tab-${id}`))
  return world.settle()
}

/** The host is reachable again and accepts writes (a previous test may have left it offline). */
function resetBackend(world) {
  world.backend.state.offline = false
  world.backend.state.saveMode = 'ok'
}

/** Open the settings tab on a pristine form (a previous test may have left a dirty draft). */
async function openSettings(world) {
  resetBackend(world)
  let tree = await openTab(world, 'settings')
  if (button(tree, '放弃更改')?.props.disabled === false) {
    click(button(tree, '放弃更改'))
    tree = await world.settle()
  }
  return tree
}

const posts = (world, path) => world.backend.calls().filter(call => call.method === 'POST' && call.path === `${PREFIX}${path}`)
const gets = (world, path) => world.backend.calls().filter(call => call.method === 'GET' && call.path === `${PREFIX}${path}`)
const saveButton = tree => button(tree, '保存')
const statusText = tree => flatText(byClass(tree, 'sr-savebar-status')[0])
const checkboxStates = tree => byType(tree, 'input').filter(node => node.props.type === 'checkbox').map(node => node.props.checked)
const rangeInput = (tree, name) => byType(tree, 'input').find(node => node.props.type === 'range' && node.props.name === name)
const tabpanelId = tree => byType(tree, 'div').find(node => node.props.role === 'tabpanel').props.id

// ---------------------------------------------------------------------------
// Registration and module contract
// ---------------------------------------------------------------------------

describe('client.js: module and slot registration', () => {
  const world = createWorld()

  it('loads through window.__ModuleLoader__ and only needs react from the module table', () => {
    assert.equal(world.loaded.id, PACKAGE_NAME)
    assert.equal(typeof world.exports.apply, 'function')
    assert.equal(typeof world.exports.name, 'string')
    assert.deepEqual([...world.exports.inject], ['slots', 'locale'])
    assert.doesNotMatch(CLIENT_SOURCE, /@deepseek-ai\/dsh-client/)
  })

  it('registers under exactly the package.json name — any other id is "loaded without registering" and the UI never appears', () => {
    // Regression for 0.4.2: the npm name gained a scope but the bundle still
    // registered the bare name. The shell (dsh-client-modules) keys factories
    // by the id passed to load() and looks them up by the manifest package
    // name, so the two must be the very same string.
    assert.equal(PACKAGE_NAME, '@joypatmos/dsh-session-relay', 'the package name is the scoped one')
    assert.equal(world.loaded.id, PACKAGE_NAME, 'the ModuleLoader id equals package.json name')
    assert.notEqual(world.loaded.id, PLUGIN_ID, 'the bare plugin name is not the module id any more')
    // The id the browser executes is the literal in the source: it must be the package name too, whatever its quotes.
    const literal = /window\.__ModuleLoader__\.load\(\{\s*id:\s*(['"])([^'"]+)\1/.exec(CLIENT_SOURCE)
    assert.ok(literal, 'client.js hands window.__ModuleLoader__.load a string-literal id')
    assert.equal(literal[2], PACKAGE_NAME, 'the id literal in client.js equals package.json name')
    assert.equal(typeof world.loaded.factory, 'function')
  })

  it('registers main (key session-relay) and sidebar.panellist (id session-relay)', () => {
    const main = world.host.registration('main')
    const sidebar = world.host.registration('sidebar.panellist')
    assert.ok(main, 'main slot registered')
    assert.ok(sidebar, 'sidebar.panellist slot registered')
    assert.equal(main.options.name, 'main')
    assert.equal(main.options.key, PANEL_ID)
    assert.equal(typeof main.component, 'function')
    assert.equal(sidebar.options.name, 'sidebar.panellist')
    assert.equal(sidebar.options.id, PANEL_ID)
    assert.equal(sidebar.options.id, main.options.key, 'the sidebar id addresses the main panel key')
    assert.equal(typeof sidebar.options.order, 'number')
    assert.equal(typeof sidebar.component, 'function')
    assert.equal(world.host.registrations.length, 2)
  })

  it('injects a bound t and the active language into the main panel', () => {
    const injected = world.host.registration('main').options.inject()
    assert.equal(typeof injected.t, 'function')
    assert.equal(injected.locale, 'zh')
    assert.equal(injected.t('panel.title'), '会话接力')
    assert.equal(injected.t('sessions.count', { n: 3 }), '3 个')
    assert.equal(injected.t('nope.nope'), 'nope.nope', 'an unknown key is shown as itself')
    assert.deepEqual(world.host.missingKeys, ['nope.nope'])
  })

  it('the sidebar label follows the host language', () => {
    const label = world.host.registration('sidebar.panellist').options.label
    assert.equal(typeof label, 'function')
    assert.equal(label(), '会话接力')
    world.host.setLanguage('en')
    assert.equal(label(), 'Session Relay')
    world.host.setLanguage('zh')
    assert.equal(label(), '会话接力')
  })

  it('the sidebar icon is an 18px svg drawn in currentColor', () => {
    const icon = world.host.registration('sidebar.panellist').component({ size: 18, active: false })
    assert.equal(icon.type, 'svg')
    assert.equal(icon.props.width, 18)
    assert.equal(icon.props.height, 18)
    assert.equal(icon.props.stroke, 'currentColor')
    assert.equal(icon.props['aria-hidden'], true)
    const tree = expand(icon, world)
    assert.ok(byType(tree, 'path').length > 0)
    for (const node of findAll(tree, () => true)) {
      for (const name of ['fill', 'stroke', 'color']) {
        if (node.props?.[name] !== undefined) assert.doesNotMatch(String(node.props[name]), /#|rgb|hsl/)
      }
    }
  })

  it('reads the active language from the locale snapshot field `active`', () => {
    for (const language of ['en', 'zh']) {
      assert.equal(world.start({ language }).registration('main').options.inject().locale, language)
    }
    world.start()
  })

  it('applies without logging an error and inserts exactly one stylesheet', () => {
    assert.deepEqual(world.consoleErrors, [])
    assert.equal(world.document.head.children.length, 1)
  })
})

// ---------------------------------------------------------------------------
// Locale
// ---------------------------------------------------------------------------

describe('client.js: locale dictionaries', () => {
  const world = createWorld()
  const [entry] = world.host.localeRegistrations
  const zh = entry?.dicts.zh
  const en = entry?.dicts.en

  it('registers plugin.sessionRelay with complete zh and en dictionaries', () => {
    assert.equal(world.host.localeRegistrations.length, 1)
    assert.equal(entry.ns, NS)
    assert.ok(zh && en)
    assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
    assert.ok(Object.keys(zh).length > 250)
    for (const table of [zh, en]) {
      for (const [key, value] of Object.entries(table)) {
        assert.equal(typeof value, 'string', key)
        assert.notEqual(value.trim(), '', key)
        assert.doesNotMatch(value, /[\u200B\uFEFF]/, key)
      }
    }
  })

  it('zh and en name the same placeholders', () => {
    const names = value => [...value.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort().join(',')
    for (const key of Object.keys(zh)) assert.equal(names(zh[key]), names(en[key]), key)
  })

  it('every key the panel can ask for exists in both languages', () => {
    const code = CLIENT_SOURCE.slice(0, CLIENT_SOURCE.indexOf('const zh = {')) + CLIENT_SOURCE.slice(CLIENT_SOURCE.indexOf('const STYLE_TEXT'))
    const literal = [...code.matchAll(/\bt\('([^']+)'/g)].map(match => match[1])
    const groups = {
      'range.': ['24h', '7d', '30d', 'all'],
      'kind.': ['relay_due', 'bootstrap_grant', 'workspace_grant', 'bootstrap_seen', 'failover', 'failover_scheduled', 'failover_resume', 'reviewer_pick', 'handoff_seen', 'decision_nudge', 'route_switch', 'compaction_blocked', 'compaction_guard'],
      'resumeTrigger.': ['idle', 'created', 'mount', 'timer'],
      'compactionTrigger.': ['pressure', 'context-overflow', 'model-switch', 'region'],
      'compactionMethod.': ['compactIfNeeded', 'compactPressure', 'compactRegion'],
      'routeSource.': ['auto', 'tool'],
      'routeRefused.': ['locked', 'not-in-chain', 'effort', 'unregistered'],
      'routeTrigger.': ['first-step', 'route-off-chain', 'route-closed', 'route-unknown'],
      'v.': ['required', 'integer', 'range', 'step', 'softBelowHard', 'hardBelowEmergency', 'tooMany', 'absolutePath', 'duplicate', 'pattern', 'tooLong', 'enum', 'atLeastOne', 'noneEnabled'],
      'threshold.preset.': ['default', 'early', 'late'],
      'refresh.': ['off', '5000', '15000', '30000', '60000', 'custom'],
      'effort.': ['off', 'low', 'medium', 'high', 'max'],
      'tab.': ['overview', 'stats', 'settings', 'ledger'],
      'threshold.': ['soft', 'hard', 'emergency'],
      'settings.': ['matchPath', 'matchProjectId', 'decisionTitle', 'decisionHint', 'decisionEnforceTitle', 'decisionEnforceHint'],
      'reviewers.': ['strategyFirstAvailable', 'strategyPriority'],
    }
    const dynamic = Object.entries(groups).flatMap(([prefix, names]) => names.map(name => prefix + name))
    const keys = [...new Set([...literal, ...dynamic])]
    for (const key of keys) {
      assert.ok(Object.hasOwn(zh, key), `zh is missing ${key}`)
      assert.ok(Object.hasOwn(en, key), `en is missing ${key}`)
    }
    assert.ok(keys.length > 250)
  })

  it('renders every tab in zh and en without asking for a missing key', async () => {
    for (const language of ['zh', 'en']) {
      world.host.setLanguage(language)
      for (const id of ['overview', 'stats', 'settings', 'ledger']) await openTab(world, id)
    }
    assert.deepEqual([...new Set(world.host.missingKeys)], [])
    assert.ok(world.host.requestedKeys.size > 150, `asked for ${world.host.requestedKeys.size} distinct keys`)
  })

  it('the panel follows a host language switch without remounting', async () => {
    await openTab(world, 'settings')
    world.host.setLanguage('en')
    let tree = await world.settle()
    assert.ok(button(tree, 'Save'), 'English save button')
    assert.equal(button(tree, '保存'), null)
    assert.match(flatText(tree), /Unsaved changes|Identical to the saved configuration|All changes saved/)
    world.host.setLanguage('zh')
    tree = await world.settle()
    assert.ok(button(tree, '保存'))
    assert.equal(button(tree, 'Save'), null)
  })

  it('locale/*.json meta is complete in both files', () => {
    const zhMeta = readJson('zh.json').meta
    const enMeta = readJson('en.json').meta
    for (const [name, meta] of [['zh.json', zhMeta], ['en.json', enMeta]]) {
      assert.equal(typeof meta.title, 'string')
      assert.ok(meta.title.trim().length > 0, name)
      assert.equal(typeof meta.description, 'string')
      assert.ok(meta.description.length > 40, name)
      assert.equal(meta.detail, 'docs/DETAIL.md', name)
      assert.doesNotMatch(`${meta.title}${meta.description}`, /[\u200B\uFEFF]/, name)
      assert.doesNotMatch(`${meta.title}${meta.description}`, /C:\\Users|\/Users\/|\/home\//, `${name} carries no host path`)
    }
    assert.notEqual(zhMeta.title, enMeta.title)
  })
})

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

const COLOR_LITERAL = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/
const NAMED_COLORS = /\b(aqua|black|blue|fuchsia|gray|green|grey|lime|maroon|navy|olive|orange|purple|red|silver|teal|white|yellow)\b/

/**
 * Every variable the stylesheet may use, by name and not by prefix: the names
 * DSH 0.2.2-rc.5 really defines, read off the theme package of the installed
 * shell (`@deepseek-ai/dsh-client-ui-theme`: `src/styles/design-platform.css`
 * for the aliases, `gradient-shadow-text.css` for the shadows, `base.css`
 * for the fonts).
 *
 * A prefix check is not enough, and that is not a theory: `--dsw-alias-font-mono`
 * and `--dsw-alias-shadow-l2` carry the right prefix and never existed, so
 * the browser dropped both declarations and the panel quietly rendered
 * without its monospace font and its shadows. An alias that is not in this
 * list does not exist.
 *
 * This is exactly the set the stylesheet uses, no more: a variable that is
 * added needs its name here, and one that is removed leaves the list.
 */
const HOST_TOKENS = Object.freeze([
  '--dsw-alias-bg-base',
  '--dsw-alias-bg-layer-1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-bg-overlay',
  '--dsw-alias-border-l1',
  '--dsw-alias-border-l2',
  '--dsw-alias-brand-primary',
  '--dsw-alias-interactive-bg-hover',
  '--dsw-alias-label-primary',
  '--dsw-alias-label-primary-foreground',
  '--dsw-alias-label-secondary',
  '--dsw-alias-label-tertiary',
  '--dsw-alias-state-error-primary',
  '--dsw-alias-state-success-primary',
  '--dsw-alias-state-warn-primary',
  // `--dsw-*`, but not aliases of the colour theme: two of the shell's shadow levels.
  '--dsw-shadow-lv2',
  '--dsw-shadow-lv3',
])

/**
 * The variables that are not `--dsw-*`. The first two are the code font of
 * the shell: the list the user chose and then the built-in stack
 * (`--ds-font-family-code`; the `--ds-` spelling is the host's own, and the
 * host's components use it for monospace text), and that built-in stack on
 * its own (`--dsh-font-family-code-default`). Both are defined in base.css.
 * The other two are the documented frame insets of the window chrome, which
 * the shell publishes at run time.
 */
const HOST_VARIABLES = Object.freeze(['--ds-font-family-code', '--dsh-font-family-code-default', '--dsh-frame-top-clearance', '--dsh-frame-leading-clearance'])
const ALLOWED_VARIABLES = new Set([...HOST_TOKENS, ...HOST_VARIABLES])
/** Every `--name` a text mentions, comments excluded. */
const variablesOf = text => [...new Set(withoutComments(text).match(/--(?:dsw|ds|dsh)-[a-zA-Z0-9-]+/g) ?? [])].sort()
/** The variables of a stylesheet the host does not define — empty when the stylesheet is sound. */
const unknownVariables = css => variablesOf(css).filter(name => !ALLOWED_VARIABLES.has(name))
/** The variables a stylesheet uses through `var()` without a fallback. */
const variablesWithoutFallback = css => [...new Set([...withoutComments(css).matchAll(/var\((--[\w-]+)\s*\)/g)].map(match => match[1]))]
function withoutComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '')
}
/** The font stack of every monospace rule: the shell's code font, then its built-in stack, then a plain one. */
const MONO_STACK = 'var(--ds-font-family-code, var(--dsh-font-family-code-default, ui-monospace, SFMono-Regular, Menlo, monospace))'

function styleAssertions(css) {
  assert.ok(css.length > 5_000, 'the stylesheet is inserted')
  assert.doesNotMatch(css, COLOR_LITERAL, 'no hex / rgb() / hsl() literal')
  assert.doesNotMatch(css.replace(/white-space/g, ''), NAMED_COLORS, 'no named colour')
  const used = [...css.matchAll(/var\((--[\w-]+)/g)].map(match => match[1])
  assert.ok(used.length > 100)
  assert.deepEqual(unknownVariables(css), [], 'only variables the host defines, by name (not by prefix)')
  const whitelisted = new Set(variablesOf(css).filter(name => HOST_TOKENS.includes(name)))
  assert.deepEqual(whitelisted, new Set(HOST_TOKENS), 'the whitelist is exactly the set of --dsw-* variables the stylesheet uses')
  // A variable that is not a colour alias is never used bare: where the host
  // lacks it, the declaration keeps a value of its own.
  assert.deepEqual(variablesWithoutFallback(css).filter(name => !name.startsWith('--dsw-alias-')), [], 'every non-alias variable has a fallback')
  assert.doesNotMatch(css, /\[data-theme/, 'no theme override of its own')
  assert.doesNotMatch(css, /!important/)
  assert.match(css, /\.sr-root\b/)
}

/** Inline styles and SVG paint of a rendered tree carry no colour either. */
function inlineColorAssertions(tree) {
  const paint = /^(none|transparent|currentColor|var\(--dsw-alias-[\w-]+\))$/
  for (const node of findAll(tree, () => true)) {
    for (const name of ['fill', 'stroke', 'color', 'backgroundColor']) {
      const value = node.props?.[name]
      if (value !== undefined) assert.match(String(value), paint, `<${node.type} ${name}>`)
    }
    const style = node.props?.style
    if (style !== null && style !== undefined) {
      for (const [name, value] of Object.entries(style)) {
        if (/color|background|border|fill|stroke|shadow/i.test(name)) assert.match(String(value), paint, `style.${name}`)
      }
    }
    assert.doesNotMatch(flatText(node).slice(0, 2000), COLOR_LITERAL)
  }
}

describe('client.js: styles', () => {
  const world = createWorld()

  it('inserts exactly one <style data-plugin> into document.head, token-only', () => {
    const [tag] = world.document.head.children
    assert.equal(world.document.head.children.length, 1)
    assert.equal(tag.tagName, 'STYLE')
    assert.equal(tag.attributes['data-plugin'], PLUGIN_ID)
    styleAssertions(tag.textContent)
  })

  it('no rendered tab carries a hard-coded colour inline', async () => {
    for (const id of ['overview', 'stats', 'settings', 'ledger']) inlineColorAssertions(await openTab(world, id))
  })

  it('a hot reload replaces the leftover stylesheet instead of stacking a second one', () => {
    world.start()
    assert.equal(world.document.head.children.length, 1)
    assert.equal(world.document.removed.length, 1, 'the previous tag is removed')
    styleAssertions(world.document.head.children[0].textContent)
  })

  it('every variable of the stylesheet is one the host defines: the right prefix vouches for nothing', () => {
    const css = world.document.head.children[0].textContent
    assert.deepEqual(unknownVariables(css), [])
    // The names of the K3 review carry the prefix of the colour theme and were
    // never defined by the shell: the declarations fell back silently.
    for (const name of ['--dsw-alias-font-mono', '--dsw-alias-shadow-l2', '--dsw-alias-shadow-lv2', '--dsw-alias-made-up-now', '--dsw-font-family-code-default', '--dsw-font-mono']) {
      assert.equal(ALLOWED_VARIABLES.has(name), false, `${name} is not a variable of the host`)
      assert.deepEqual(unknownVariables(`.x { font-family: var(${name}, monospace); box-shadow: var(${name}); }`), [name], `${name}: refused although it starts like a theme token`)
    }
    // A name may be spelled any way inside a comment, and a listed name is accepted.
    assert.deepEqual(unknownVariables(`/* was var(--dsw-alias-shadow-l2) */ .x { color: var(--dsw-alias-bg-base); }`), [])
    assert.deepEqual(unknownVariables('.x { font-family: var(--ds-font-family-code, var(--dsh-font-family-code-default, monospace)); }'), [])
    // The prefixes of the host are three, and each name here sits under the right one:
    // --dsw- design tokens, --dsh- shell variables, --ds- the composite code font.
    assert.deepEqual(
      {
        dsw: variablesOf(css).filter(name => name.startsWith('--dsw-')).every(name => HOST_TOKENS.includes(name)),
        dsh: variablesOf(css).filter(name => name.startsWith('--dsh-')).every(name => HOST_VARIABLES.includes(name)),
        ds: variablesOf(css).filter(name => name.startsWith('--ds-')).every(name => HOST_VARIABLES.includes(name)),
      },
      { dsw: true, dsh: true, ds: true },
    )
    // Nothing in the whitelist is unused, so the list cannot outlive the stylesheet.
    assert.deepEqual(
      [...new Set([...css.matchAll(/var\((--[\w-]+)/g)].map(match => match[1]))].filter(name => !ALLOWED_VARIABLES.has(name)),
      [],
    )
  })

  it('monospace text uses the code font of the shell, and the two shadows are levels of the shell', () => {
    const css = withoutComments(world.document.head.children[0].textContent)
    const fontStacks = [...css.matchAll(/font-family:\s*([^;]+);/g)].map(match => match[1].trim())
    assert.ok(fontStacks.length >= 3, 'the code line, the mono cell and the truncated path')
    assert.deepEqual([...new Set(fontStacks)], [MONO_STACK], 'the list the user chose, then the built-in stack, then a plain monospace stack')
    assert.doesNotMatch(css, /--dsw-alias-font/, 'the host defines no font alias')
    assert.match(css, /\.sr-savebar\s*\{[^}]*box-shadow:\s*var\(--dsw-shadow-lv2, none\);/, 'the sticky save bar: the level the host gives its own bars')
    assert.match(css, /\.sr-dialog\s*\{[^}]*box-shadow:\s*var\(--dsw-shadow-lv3, none\);/, 'the dialog: the level the host gives its floating surfaces')
    assert.doesNotMatch(css, /--dsw-alias-shadow/, 'the host defines no shadow alias')
  })
})

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

describe('client.js: tabs', () => {
  const world = createWorld()

  it('first frame is the loading state, then the overview arrives', async () => {
    const first = world.view()
    assert.equal(byClass(first, 'sr-loading').length, 1)
    assert.equal(byClass(first, 'sr-tab').length, 4)
    const tree = await world.settle()
    assert.equal(byClass(tree, 'sr-loading').length, 0)
    assert.equal(text(byClass(tree, 'sr-chip')[0]), `v${VERSION}`)
    assert.equal(text(byClass(tree, 'sr-tag')[0]), '已启用')
    assert.equal(text(byClass(tree, 'sr-tag')[1]), '配置：原生')
  })

  it('overview: 4 KPI cards, the sessions table, the event list and the backfill strip', async () => {
    const tree = await openTab(world, 'overview')
    const kpis = byClass(tree, 'sr-kpi').map(text)
    assert.equal(kpis.length, 4)
    assert.match(kpis[0], /^监控会话2近 24 小时活跃 1 个$/)
    assert.match(kpis[1], /^接力触发（硬线）2历史峰值压力 481,000$/)
    assert.match(kpis[2], /^累计交接1来自 HANDOFF 文件扫描$/)
    assert.match(kpis[3], /^平均活跃时长1 小时 2 分合计 2 小时 5 分$/)
    const table = byClass(tree, 'sr-table')[0]
    assert.equal(byType(table, 'tbody')[0].children.length, 2, 'two recent sessions')
    assert.match(flatText(table), /Demo path/)
    assert.match(flatText(table), /已提权/)
    assert.match(flatText(table), /仅日志/)
    assert.equal(byClass(tree, 'sr-bar-fill')[0].props['data-tone'], 'warn', 'a peak above the hard line is amber')
    assert.equal(byType(byClass(tree, 'sr-events')[0], 'li').length, 7)
    const details = flatText(byClass(tree, 'sr-events')[0])
    assert.match(details, /压力 455,000 ≥ 硬线 450,000/)
    assert.match(details, /压力 481,000 ≥ 紧急线/)
    assert.match(details, /回填/)
    assert.match(flatText(byClass(tree, 'sr-strip')[0]), /上次 .*扫描 3\/3 个文件 · 导入 12 条事件 · 自动：每 5 分钟/)
  })

  it('stats: range chips, the SVG column chart and three tables', async () => {
    let tree = await openTab(world, 'stats')
    const chips = byType(tree, 'button').filter(node => node.props['aria-pressed'] !== undefined)
    assert.equal(chips.length, 4)
    assert.equal(button(tree, '7 天').props['aria-pressed'], 'true')
    const svg = byClass(tree, 'sr-chart-svg')[0]
    assert.equal(svg.props.role, 'img')
    assert.equal(byType(svg, 'rect').filter(node => node.props['data-series'] === 'relayDue').length, 3)
    assert.equal(byType(svg, 'rect').filter(node => node.props['data-series'] === 'handoffs').length, 3)
    assert.equal(byType(svg, 'title').length, 3, 'one tooltip per day')
    assert.equal(byClass(tree, 'sr-table').length, 3, 'workspace / reviewer / sessions')
    assert.match(flatText(tree), /kimi-a\/k3\.1-pro/)
    assert.ok(gets(world, '/stats').some(call => call.search === '?range=7d&limitSessions=200'))

    click(button(tree, '24 小时'))
    tree = await world.settle()
    assert.ok(gets(world, '/stats').some(call => call.search === '?range=24h&limitSessions=200'))
    assert.equal(button(tree, '24 小时').props['aria-pressed'], 'true')
    assert.equal(text(byClass(tree, 'sr-section-sub')[0]).trim(), '24 小时')
    inlineColorAssertions(tree)
  })

  it('ledger: handoff table with RELAY_STATUS, reviewer, verdict and sha; the event table with a kind filter', async () => {
    let tree = await openTab(world, 'ledger')
    const tables = byClass(tree, 'sr-table')
    assert.equal(tables.length, 2)
    const handoffTable = tables[0]
    assert.deepEqual(byType(handoffTable, 'th').map(text), ['交接文件', '工作区', 'RELAY_STATUS', '审批人', '结论', 'sha256', '审批时间', '旧会话'])
    assert.equal(byType(handoffTable, 'tbody')[0].children.length, 3)
    const flat = flatText(handoffTable)
    assert.match(flat, /CONTINUE/)
    assert.match(flat, /BLOCKED/)
    assert.match(flat, /READY/)
    assert.match(flat, /NEEDS_WORK/)
    assert.match(flat, /无审批记录/)
    assert.match(flat, /部分哈希/)
    assert.match(flat, /sha 与审批记录不一致/)
    assert.match(flat, /docs\/evidence\/round-2/)
    assert.match(flatText(tree), /扫描 1 个根目录 · 2 个目录 · 3 个条目/)
    assert.equal(byType(tables[1], 'tbody')[0].children.length, 7, 'all kinds are listed by default')

    change(byProp(tree, 'name', 'ledger.kind')[0], 'failover')
    tree = await world.settle()
    assert.ok(gets(world, '/ledger').some(call => call.search === '?limit=100&kind=failover'))
    const rows = byType(byClass(tree, 'sr-table')[1], 'tbody')[0].children
    assert.equal(rows.length, 1)
    assert.match(text(rows[0]), /故障转移/)

    const copy = byType(tree, 'button').find(node => text(node) === '复制' && node.props.title === '复制 sha256')
    click(copy)
    tree = await world.settle()
    assert.deepEqual(world.clipboard, [SHA_A])
    assert.equal(buttons(tree, '已复制').length, 1, 'the button that copied flashes')
  })

  it('settings: every card, the pristine marker and the host catalog facts', async () => {
    const tree = await openTab(world, 'settings')
    for (const id of ['sr-softThresholdTokens', 'sr-thresholdTokens', 'sr-emergencyThresholdTokens']) {
      assert.equal(byId(tree, id)?.props.type, 'number', id)
    }
    assert.equal(byId(tree, 'sr-thresholdTokens').props.value, '450000')
    assert.equal(byType(tree, 'input').filter(node => node.props.type === 'range').length, 3)
    assert.equal(rangeInput(tree, 'thresholdTokens.range').props.value, 450_000)
    assert.equal(buttons(tree, '默认 430k / 450k / 480k').length + buttons(tree, '提前 380k / 400k / 430k').length + buttons(tree, '延后 560k / 600k / 640k').length, 3)
    assert.equal(byType(tree, 'progressbar').length, 0, 'the settings tab shows ratios, not session bars')
    assert.ok(byProp(tree, 'role', 'img').length >= 1, 'the ratio track')
    const reviewerCard = byProp(tree, 'aria-labelledby', 'sr-reviewers-title')[0]
    assert.equal(byClass(reviewerCard, 'sr-check-wrap').length, 3, 'three reviewer candidates')
    assert.deepEqual(
      byType(reviewerCard, 'input').filter(node => node.props.type === 'checkbox').map(node => node.props.checked),
      [true, true, false],
    )
    // Reviewer strategies (2) + lead strategies (4).
    assert.equal(byType(tree, 'input').filter(node => node.props.type === 'radio').length, 6)
    assert.match(flatText(tree), /目录已登记/)
    assert.match(flatText(tree), /目录未见/)
    assert.match(flatText(tree), /未探测/)
    assert.match(flatText(tree), /「探测」只查询模型目录/)
    assert.equal(byProp(tree, 'name', 'workspaces.0.projectId')[0].props.value, 'demo-project')
    assert.equal(byProp(tree, 'name', 'workspaces.1.path')[0].props.value, '/workspace/demo')
    assert.match(statusText(tree), /与已保存的配置一致/)
    assert.equal(saveButton(tree).props.disabled, false)
    assert.equal(button(tree, '放弃更改').props.disabled, true)
  })

  it('an unreachable host shows the error bar with the localized reason and a working retry', async () => {
    const offline = createWorld()
    offline.backend.state.offline = true
    let tree = await offline.settle()
    const banner = byClass(tree, 'sr-errorbar')[0]
    assert.ok(banner, 'error banner instead of the loading state')
    assert.equal(banner.props.role, 'alert')
    assert.equal(text(byClass(banner, 'sr-errorbar-title')[0]), '读取状态失败')
    assert.equal(text(byClass(banner, 'sr-errorbar-code')[0]), 'network_error')
    assert.match(text(byClass(banner, 'sr-errorbar-detail')[0]), /无法连接到会话接力插件服务/)
    offline.backend.state.offline = false
    click(button(tree, '重试'))
    tree = await offline.settle()
    assert.equal(byClass(tree, 'sr-errorbar').length, 0)
    assert.equal(byClass(tree, 'sr-kpi').length, 4)
    offline.renderer.unmount()
  })

  it('a host without data shows the empty state instead of empty tables', async () => {
    const empty = createWorld()
    empty.backend.state.empty = true
    const tree = await empty.settle()
    assert.equal(byClass(tree, 'sr-table').length, 0)
    assert.match(flatText(byClass(tree, 'sr-empty')[0]), /还没有任何接力数据/)
    assert.equal(byClass(tree, 'sr-kpi').length, 4)
    assert.match(flatText(byClass(tree, 'sr-strip')[0]), /尚未回填 · 自动回填已关闭/)
    empty.renderer.unmount()
  })
})

// ---------------------------------------------------------------------------
// Settings interactions and writes
// ---------------------------------------------------------------------------

describe('client.js: settings form and writes', () => {
  const world = createWorld()

  it('edits mark the form dirty; a preset fills all three lines; a slider pushes its neighbours', async () => {
    let tree = await openSettings(world)
    assert.match(statusText(tree), /与已保存的配置一致/)
    change(byId(tree, 'sr-softThresholdTokens'), '380000')
    change(byId(tree, 'sr-thresholdTokens'), '400000')
    tree = await world.settle()
    assert.match(statusText(tree), /有未保存的更改/)
    assert.equal(byId(tree, 'sr-softThresholdTokens').props.value, '380000')
    assert.equal(byId(tree, 'sr-thresholdTokens').props.value, '400000')
    assert.equal(posts(world, '/config').length, 0, 'typing writes nothing')

    click(button(tree, '延后 560k / 600k / 640k'))
    tree = await world.settle()
    assert.equal(byId(tree, 'sr-softThresholdTokens').props.value, '560000')
    assert.equal(byId(tree, 'sr-thresholdTokens').props.value, '600000')
    assert.equal(byId(tree, 'sr-emergencyThresholdTokens').props.value, '640000')

    // Drag the soft line up to 605k: the hard line moves to 606k, the emergency line stays.
    change(rangeInput(tree, 'softThresholdTokens.range'), '605000')
    tree = await world.settle()
    assert.equal(byId(tree, 'sr-softThresholdTokens').props.value, '605000')
    assert.equal(byId(tree, 'sr-thresholdTokens').props.value, '606000')
    assert.equal(byId(tree, 'sr-emergencyThresholdTokens').props.value, '640000')
    assert.equal(byType(tree, 'input').filter(node => node.props['aria-invalid'] === 'true').length, 0)
    click(button(tree, '放弃更改'))
    tree = await world.settle()
    assert.equal(byId(tree, 'sr-thresholdTokens').props.value, '450000')
    assert.match(statusText(tree), /与已保存的配置一致/)
  })

  it('an invalid draft is refused on the client: no request, an inline error on the field', async () => {
    let tree = await openSettings(world)
    change(byId(tree, 'sr-softThresholdTokens'), '460000')
    tree = await world.settle()
    assert.equal(posts(world, '/config').length, 0)
    click(saveButton(tree))
    tree = await world.settle()
    assert.equal(posts(world, '/config').length, 0, 'nothing is sent')
    assert.equal(text(byId(tree, 'sr-softThresholdTokens-hint')), '软线必须低于硬线')
    assert.equal(byId(tree, 'sr-softThresholdTokens').props['aria-invalid'], 'true')
    assert.match(flatText(byClass(tree, 'sr-toast')[0]), /有 1 处需要修正，尚未保存/)
    click(button(tree, '放弃更改'))
    await world.settle()
  })

  it('a refused save (400) keeps the draft and shows the host reason inline', async () => {
    let tree = await openSettings(world)
    change(byId(tree, 'sr-softThresholdTokens'), '380000')
    change(byId(tree, 'sr-thresholdTokens'), '400000')
    tree = await world.settle()
    world.backend.state.saveMode = 'invalid'
    click(saveButton(tree))
    tree = await world.settle()

    assert.equal(posts(world, '/config').length, 1)
    assert.equal(world.backend.state.config.thresholdTokens, 450_000, 'the host kept its config')
    // The draft is exactly as typed.
    assert.equal(byId(tree, 'sr-softThresholdTokens').props.value, '380000')
    assert.equal(byId(tree, 'sr-thresholdTokens').props.value, '400000')
    assert.match(statusText(tree), /有未保存的更改/)
    assert.equal(saveButton(tree).props.disabled, false, 'the save button is usable again')
    assert.equal(byId(tree, 'sr-thresholdTokens').props['aria-invalid'], 'true')
    assert.equal(text(byId(tree, 'sr-thresholdTokens-hint')), 'the hard line must stay below the emergency line')
    const toast = byClass(tree, 'sr-toast')[0]
    assert.equal(toast.props['data-level'], 'error')
    assert.equal(text(byClass(toast, 'sr-toast-title')[0]), '保存失败：草稿已保留')
    assert.match(flatText(toast), /\(invalid_config\)/)

    // The next save sends the kept draft and clears the inline issue.
    world.backend.state.saveMode = 'ok'
    click(saveButton(tree))
    tree = await world.settle()
    const sent = posts(world, '/config')[1].body
    assert.equal(sent.softThresholdTokens, 380_000)
    assert.equal(sent.thresholdTokens, 400_000)
    assert.equal(sent.emergencyThresholdTokens, 480_000)
    assert.equal(sent.policy, undefined, 'a field the panel does not edit is never overwritten')
    assert.equal(sent.workspaces.length, 2)
    assert.equal(sent.reviewers.candidates.length, 3)
    assert.equal(sent.reviewers.strategy, 'first-available')
    assert.equal(sent.ui.refreshMs, 15_000)
    assert.equal(sent.stats.retentionDays, 180)
    assert.equal(world.backend.state.config.thresholdTokens, 400_000)
    assert.match(statusText(tree), /所有更改均已保存/)
    assert.equal(byId(tree, 'sr-thresholdTokens').props['aria-invalid'], 'false')
    assert.match(flatText(byClass(tree, 'sr-toast')[0]), /已保存并生效/)
    assert.match(flatText(byClass(tree, 'sr-toast')[0]), /已写入 profile 配置/)
  })

  it('a save that cannot reach the host keeps the draft and names the network error', async () => {
    let tree = await openSettings(world)
    change(byId(tree, 'sr-maxFailovers'), '3')
    tree = await world.settle()
    world.backend.state.offline = true
    click(saveButton(tree))
    tree = await world.settle()
    assert.equal(byId(tree, 'sr-maxFailovers').props.value, '3')
    assert.match(statusText(tree), /有未保存的更改/)
    assert.match(flatText(byClass(tree, 'sr-toast')[0]), /保存失败：草稿已保留.*无法连接到会话接力插件服务.*\(network_error\)/)
    assert.equal(byType(tree, 'input').filter(node => node.props['aria-invalid'] === 'true').length, 0, 'a network failure is not a field error')
    world.backend.state.offline = false
    click(saveButton(tree))
    tree = await world.settle()
    assert.match(statusText(tree), /所有更改均已保存/)
    assert.equal(world.backend.state.config.maxFailovers, 3)
  })

  it('a save forwarded by the Desktop shell (Origin stripped) still lands', async () => {
    const desktop = createWorld({ transport: 'desktop' })
    let tree = await openSettings(desktop)
    change(byId(tree, 'sr-maxFailovers'), '3')
    tree = await desktop.settle()
    click(saveButton(tree))
    tree = await desktop.settle()
    const post = posts(desktop, '/config').at(-1)
    assert.equal(post.status, 200, 'the loopback Host alone satisfied the write gate')
    assert.equal(post.transportHeaders.origin, undefined, 'the shell proxy deletes Origin before forwarding')
    assert.equal(post.transportHeaders['sec-fetch-site'], undefined)
    assert.equal(post.transportHeaders.host, new URL(ORIGIN).host, 'the forwarded Host is the server own authority')
    assert.equal(post.body.maxFailovers, 3)
    assert.equal(desktop.backend.state.config.maxFailovers, 3)
    assert.match(statusText(tree), /所有更改均已保存/)
    assert.deepEqual(desktop.backend.calls().filter(call => call.status === 403), [], 'no write was refused')
    desktop.renderer.unmount()
  })

  it('workspace rules can be added, edited, reordered and removed', async () => {
    let tree = await openSettings(world)
    const writes = posts(world, '/config').length
    assert.equal(byClass(tree, 'sr-row').length, 10, '2 workspace + 3 reviewer + 3 lead + 2 worker rows')
    click(button(tree, '添加路径规则'))
    tree = await world.settle()
    assert.equal(byClass(tree, 'sr-row').length, 11)
    assert.equal(byId(tree, 'sr-ws-2-value').props.value, '')
    click(saveButton(tree))
    tree = await world.settle()
    assert.equal(posts(world, '/config').length, writes, 'an empty path is refused before any request')
    assert.equal(text(byId(tree, 'sr-ws-2-value-hint')), '必填')
    change(byId(tree, 'sr-ws-2-value'), '/workspace/added')
    change(byId(tree, 'sr-ws-2-label'), 'Added, "quoted"')
    tree = await world.settle()
    assert.equal(byId(tree, 'sr-ws-2-value').props['aria-invalid'], 'false', 'the inline error is gone')
    assert.equal(byId(tree, 'sr-ws-2-value').props.title, '目录及其子目录下的会话都会命中')
    assert.equal(byId(tree, 'sr-ws-2-value').props['aria-describedby'], undefined, 'no dangling reference once the error is gone')
    // Move the new rule up, save, then remove it again.
    click(byType(byClass(tree, 'sr-row')[2], 'button').find(node => node.props['aria-label'] === '上移'))
    tree = await world.settle()
    assert.equal(byId(tree, 'sr-ws-1-value').props.value, '/workspace/added')
    click(saveButton(tree))
    tree = await world.settle()
    const saved = posts(world, '/config').at(-1).body
    assert.equal(saved.workspaces[1].path, '/workspace/added')
    assert.equal(saved.workspaces[1].label, 'Added, "quoted"')
    assert.ok(saved.workspaces[1].id, 'the new rule carries the generated id')
    click(byType(byClass(tree, 'sr-row')[1], 'button').find(node => node.props['aria-label'] === '删除'))
    tree = await world.settle()
    assert.equal(byClass(tree, 'sr-row').length, 10)
    click(saveButton(tree))
    tree = await world.settle()
    assert.equal(posts(world, '/config').at(-1).body.workspaces.length, 2)
    assert.match(statusText(tree), /所有更改均已保存/)
  })

  it('reviewer candidates: toggle, a custom provider via Enter, and a probe that only reports the catalog', async () => {
    let tree = await openSettings(world)
    assert.match(flatText(tree), /第 1 顺位/)
    change(byType(tree, 'input').filter(node => node.props.type === 'checkbox')[1], false)
    tree = await world.settle()
    change(byType(tree, 'input').filter(node => node.props.type === 'checkbox')[2], true)
    tree = await world.settle()
    const reviewerChecks = () => byType(byProp(tree, 'aria-labelledby', 'sr-reviewers-title')[0], 'input')
      .filter(node => node.props.type === 'checkbox').map(node => node.props.checked)
    assert.deepEqual(reviewerChecks(), [true, false, true])
    assert.match(flatText(tree), /未保存的修改：探测按这份列表查询目录/)

    change(byId(tree, 'sr-reviewer-provider'), 'bad provider!')
    change(byId(tree, 'sr-reviewer-model'), 'demo-model')
    tree = await world.settle()
    key(byId(tree, 'sr-reviewer-provider'), 'Enter')
    tree = await world.settle()
    assert.match(flatText(byProp(tree, 'role', 'alert')[0]), /格式不正确/)
    change(byId(tree, 'sr-reviewer-provider'), 'demo-provider')
    tree = await world.settle()
    key(byId(tree, 'sr-reviewer-provider'), 'Enter')
    tree = await world.settle()
    assert.equal(reviewerChecks().length, 4)
    assert.equal(byId(tree, 'sr-reviewer-provider').props.value, '', 'the form resets after adding')
    click(button(tree, '添加候选'))
    tree = await world.settle()
    assert.match(flatText(byProp(tree, 'role', 'alert')[0]), /必填/, 'an empty form is refused inline')

    click(saveButton(tree))
    tree = await world.settle()
    const candidates = posts(world, '/config').at(-1).body.reviewers.candidates
    assert.deepEqual(candidates.map(item => [item.provider, item.enabled]), [['kimi-a', true], ['kimi-b', false], ['kimi-c', true], ['demo-provider', true]])

    click(button(tree, '探测'))
    tree = await world.settle()
    const probeBody = posts(world, '/probe').at(-1).body
    assert.equal(probeBody.force, true)
    assert.deepEqual(
      probeBody.reviewers.candidates.map(item => item.provider),
      ['kimi-a', 'kimi-b', 'kimi-c', 'demo-provider'],
      'probe sends the current list the panel shows instead of letting the host read only the saved block',
    )
    assert.match(flatText(tree), /探测于 /)
    assert.equal(button(tree, '探测').props.disabled, false)
    const tags = byClass(tree, 'sr-tag').map(text)
    assert.ok(tags.includes('目录已登记'))
    assert.ok(tags.includes('目录未见'))
    assert.ok(tags.includes('未探测'))
    for (const tag of tags) assert.doesNotMatch(tag, /可用|已验证/, 'the catalog answer never claims a candidate works')
  })

  it('the reviewer card exposes the chain-enforcement switch: on by default, saved with the group, named in zh and en', async () => {
    const fresh = createWorld()
    let tree = await openSettings(fresh)
    const enforceSwitch = () => byProp(tree, 'aria-labelledby', 'sr-reviewers-enforce-label')[0]
    assert.ok(enforceSwitch(), 'the switch sits in the reviewer card')
    assert.ok(byId(byProp(tree, 'aria-labelledby', 'sr-reviewers-title')[0], 'sr-reviewers-enforce-label'), '…inside that card, not elsewhere')
    assert.equal(enforceSwitch().props['aria-checked'], 'true', 'on by default: the gate binds the reviewer to the chain')
    assert.equal(text(byId(tree, 'sr-reviewers-enforce-label')), '链外复核方拒绝提权')
    assert.match(text(byClass(tree, 'sr-switchrow').find(node => byId(node, 'sr-reviewers-enforce-label'))), /审批门禁只接受当前链中已启用的候选/)
    assert.equal(fresh.backend.state.config.reviewers.enforce, true)

    click(enforceSwitch())
    tree = await fresh.settle()
    assert.equal(enforceSwitch().props['aria-checked'], 'false')
    click(saveButton(tree))
    tree = await fresh.settle()
    const body = posts(fresh, '/config').at(-1).body.reviewers
    assert.deepEqual([body.strategy, body.effort, body.enforce, body.candidates.length], ['first-available', 'high', false, 3], 'the whole group is saved with the flag')
    assert.equal(fresh.backend.state.config.reviewers.enforce, false)
    assert.match(statusText(tree), /所有更改均已保存/)

    // The English panel names the same switch, and a stale server config
    // without the field reads as on (the host default).
    const english = createWorld(createHost({ language: 'en' }))
    delete english.backend.state.config.reviewers.enforce
    tree = await openSettings(english)
    assert.equal(text(byId(tree, 'sr-reviewers-enforce-label')), 'Refuse off-chain reviewers')
    assert.equal(byProp(tree, 'aria-labelledby', 'sr-reviewers-enforce-label')[0].props['aria-checked'], 'true')
    assert.equal(posts(english, '/config').length, 0, 'reading a stale config writes nothing')
  })

  it('probing a dirty reviewer list labels the answer as the current, unsaved list', async () => {
    const fresh = createWorld()
    let tree = await openSettings(fresh)
    const toggles = () => byType(byProp(tree, 'aria-labelledby', 'sr-reviewers-title')[0], 'input')
      .filter(node => node.props.type === 'checkbox')
    change(toggles()[1], false)
    tree = await fresh.settle()
    click(button(tree, '探测'))
    tree = await fresh.settle()
    assert.match(flatText(tree), /探测于 .+（当前列表，含未保存修改）/)
    assert.equal(posts(fresh, '/probe').at(-1).body.reviewers.candidates[1].enabled, false, 'the toggled draft is what was probed')
    assert.equal(fresh.backend.state.config.reviewers.candidates[1].enabled, true, 'probing never writes')
    fresh.renderer.unmount()
  })

  it('the lead card probes its own draft block: unsaved route included, tags, time hint with the unsaved mark, never writes', async () => {
    const fresh = createWorld()
    let tree = await openSettings(fresh)
    const leadCard = () => byProp(tree, 'aria-labelledby', 'sr-lead-title')[0]
    const workerCard = () => byProp(tree, 'aria-labelledby', 'sr-worker-title')[0]
    assert.equal(posts(fresh, '/probe-routes').length, 0, 'nothing is probed until asked')
    // An unsaved candidate is part of what the card shows, so it is probed too.
    change(byId(tree, 'sr-lead-provider'), 'demo-lead-p')
    tree = await fresh.settle()
    change(byId(tree, 'sr-lead-model'), 'demo-lead-m')
    tree = await fresh.settle()
    click(button(tree, '添加 lead 候选'))
    tree = await fresh.settle()
    assert.match(flatText(leadCard()), /未保存的修改：探测按这份列表查询目录，但 relay_lead \/ relay_route 仍只读取已保存配置/)
    assert.doesNotMatch(flatText(workerCard()), /未保存的修改/, 'the worker card is clean')

    const configBefore = clone(fresh.backend.state.config)
    const postPaths = () => fresh.backend.calls().filter(call => call.method === 'POST').map(call => call.path)
    const postsBefore = postPaths().length
    click(button(leadCard(), '探测'))
    tree = await fresh.settle()
    const sent = posts(fresh, '/probe-routes').at(-1)
    assert.equal(sent.status, 200)
    assert.equal(sent.body.force, true)
    assert.deepEqual(
      sent.body.lead.candidates.map(item => [item.provider, item.model, item.effort]),
      [['ollama', 'deepseek-v4.1-flash:1017', 'high'], ['ollama-b', 'deepseek-v4.1-flash:1017', 'high'], ['deepseek-account', 'deepseek-flash', 'max'], ['demo-lead-p', 'demo-lead-m', 'high']],
      'the lead draft is sent as the panel shows it, the unsaved candidate included',
    )
    assert.equal(sent.body.worker, undefined, 'only the lead block is sent')
    assert.match(flatText(leadCard()), /探测于 [^—].+（当前列表，含未保存修改）/, 'the time hint names the unsaved list')
    assert.doesNotMatch(flatText(workerCard()), /探测于 /, 'the worker card keeps its own, still empty answer')
    assert.equal(button(leadCard(), '探测').props.disabled, false)
    // Per row: rank, then the catalog fact (the deepseek route asks for max, which the catalog does not declare).
    assert.deepEqual(byClass(leadCard(), 'sr-tag').map(text), ['第 1 顺位', '目录已登记', '第 2 顺位', '目录已登记', '第 3 顺位', '目录不含该 effort', '第 4 顺位', '目录未见'])
    assert.equal(byClass(leadCard(), 'sr-tag')[7].props.title, '无法读取该 provider 的模型目录')
    assert.match(flatText(leadCard()), /目录声明的档位：low, high/)
    for (const tag of byClass(leadCard(), 'sr-tag').map(text)) assert.doesNotMatch(tag, /可用|已验证/, 'the catalog answer never claims a route works')
    // Read-only: the probe is the only write-shaped request, and the host configuration is exactly what it was.
    assert.deepEqual(postPaths().slice(postsBefore), [`${PREFIX}/probe-routes`], 'no other POST was made for the probe')
    assert.deepEqual(fresh.backend.state.config, configBefore, 'the host configuration is untouched')

    // Editing the lead drops its answer — and only its answer.
    click(button(workerCard(), '探测'))
    tree = await fresh.settle()
    assert.match(flatText(workerCard()), /探测于 [^—]/)
    change(byClass(leadCard(), 'sr-check')[0], false)
    tree = await fresh.settle()
    assert.doesNotMatch(flatText(leadCard()), /探测于 /, 'the lead answer described the previous list')
    assert.match(flatText(workerCard()), /探测于 /, 'the worker answer stays')
    fresh.renderer.unmount()
  })

  it('a late probe answer is dropped when its card changed meanwhile, and the next probe is not blocked', async () => {
    const fresh = createWorld()
    let tree = await openSettings(fresh)
    const leadCard = () => byProp(tree, 'aria-labelledby', 'sr-lead-title')[0]
    const writes = posts(fresh, '/config').length
    fresh.backend.state.probeRoutesMode = 'slow'
    click(button(leadCard(), '探测'))
    tree = await fresh.settle()
    assert.equal(posts(fresh, '/probe-routes').length, 1, 'the slow probe went out')
    assert.equal(typeof fresh.backend.state.releaseProbeRoutes, 'function', 'the answer is still pending')

    // Edit the card while the answer is pending: the list it described no longer exists.
    change(byClass(leadCard(), 'sr-check')[0], false)
    tree = await fresh.settle()
    assert.doesNotMatch(flatText(leadCard()), /探测中/, 'the abandoned probe no longer holds the card')
    fresh.backend.state.releaseProbeRoutes()
    for (let round = 0; round < 5; round += 1) await immediate()
    tree = await fresh.settle()
    assert.doesNotMatch(flatText(leadCard()), /探测于 /, 'the stale answer is dropped')
    assert.match(flatText(leadCard()), /查询各 provider 的模型目录/, 'the idle hint is back')

    // The abandoned request must not swallow the next probe: the card's slot
    // was released with the answer.
    fresh.backend.state.probeRoutesMode = 'ok'
    click(button(leadCard(), '探测'))
    tree = await fresh.settle()
    assert.equal(posts(fresh, '/probe-routes').length, 2, 'the next probe is sent instead of being early-returned')
    assert.match(flatText(leadCard()), /探测于 /, 'and its answer lands')
    assert.equal(posts(fresh, '/config').length, writes, 'probing still never writes')
    fresh.renderer.unmount()
  })

  it('the reviewer probe keeps its contract and drops a late answer the same way', async () => {
    const fresh = createWorld()
    let tree = await openSettings(fresh)
    const card = () => byProp(tree, 'aria-labelledby', 'sr-reviewers-title')[0]
    fresh.backend.state.probeMode = 'slow'
    click(button(card(), '探测'))
    tree = await fresh.settle()
    assert.equal(posts(fresh, '/probe').length, 1, 'the slow reviewer probe went out')
    assert.equal(typeof fresh.backend.state.releaseProbe, 'function', 'the answer is still pending')

    change(byType(card(), 'input').find(node => node.props.type === 'checkbox'), false)
    tree = await fresh.settle()
    fresh.backend.state.releaseProbe()
    for (let round = 0; round < 5; round += 1) await immediate()
    tree = await fresh.settle()
    assert.doesNotMatch(flatText(card()), /探测于 /, 'the late reviewer answer is dropped after the edit')

    fresh.backend.state.probeMode = 'ok'
    click(button(card(), '探测'))
    tree = await fresh.settle()
    assert.equal(posts(fresh, '/probe').length, 2, 'the next probe is not blocked by the abandoned request')
    assert.deepEqual(
      posts(fresh, '/probe').at(-1).body.reviewers.candidates.map(item => item.provider),
      ['kimi-a', 'kimi-b', 'kimi-c'],
      'the reviewer /probe contract is unchanged',
    )
    assert.match(flatText(card()), /探测于 /)
    fresh.renderer.unmount()
  })

  it('the worker card probes its own block: a clean list gets the plain time hint; a refused block shows the reason; discarding clears it', async () => {
    const fresh = createWorld()
    let tree = await openSettings(fresh)
    const configBefore = clone(fresh.backend.state.config)
    const workerCard = () => byProp(tree, 'aria-labelledby', 'sr-worker-title')[0]
    const leadCard = () => byProp(tree, 'aria-labelledby', 'sr-lead-title')[0]
    click(button(workerCard(), '探测'))
    tree = await fresh.settle()
    const sent = posts(fresh, '/probe-routes').at(-1)
    assert.deepEqual(sent.body, { force: true, worker: { enabled: true, effort: 'high', candidates: [
      { id: '智谱-glm-a/glm-5.4', provider: '智谱-glm-a', model: 'glm-5.4', label: '智谱 GLM A · GLM-5.4', enabled: true },
      { id: '智谱-glm-b/glm-5.4', provider: '智谱-glm-b', model: 'glm-5.4', label: '智谱 GLM B · GLM-5.4', enabled: true },
    ] } }, 'the worker draft block is sent as is')
    assert.match(flatText(workerCard()), /探测于 [^—]+\s/)
    assert.doesNotMatch(flatText(workerCard()), /含未保存修改/, 'a clean list is the saved one, so no unsaved mark')
    assert.deepEqual(byClass(workerCard(), 'sr-tag').map(text), ['第 1 顺位', '目录已登记', '第 2 顺位', '目录已登记'])
    assert.doesNotMatch(flatText(leadCard()), /探测于 /, 'the lead card is not probed by the worker button')

    // A refused block (400 invalid_routes) keeps the draft and shows the host's reason.
    fresh.backend.state.probeRoutesMode = 'refused'
    change(byId(tree, 'sr-worker-effort'), 'max')
    tree = await fresh.settle()
    assert.doesNotMatch(flatText(workerCard()), /探测于 /, 'the edit dropped the previous answer')
    assert.match(flatText(workerCard()), /未保存的修改：探测按这份列表查询目录，但 relay_worker/)
    click(button(workerCard(), '探测'))
    tree = await fresh.settle()
    assert.equal(posts(fresh, '/probe-routes').at(-1).body.worker.effort, 'max', 'the edited block is what was probed')
    assert.equal(posts(fresh, '/probe-routes').at(-1).status, 400)
    assert.match(flatText(workerCard()), /探测失败：lead\.candidates must contain 1 to 8 entries/)
    assert.equal(byId(tree, 'sr-worker-effort').props.value, 'max', 'the draft is kept')
    assert.deepEqual(fresh.backend.state.config, configBefore, 'a refused probe writes nothing either')

    // Discarding reloads the saved configuration and clears every probe answer.
    click(button(tree, '放弃更改'))
    tree = await fresh.settle()
    assert.equal(byId(tree, 'sr-worker-effort').props.value, 'high')
    assert.doesNotMatch(flatText(tree), /探测于 |探测失败/, 'no stale answer survives a discard')
    assert.match(flatText(workerCard()), /查询各 provider 的模型目录/, 'the idle hint is back')
    fresh.renderer.unmount()
  })

  it('the lead chain: strategy, per-route effort and an added candidate are saved', async () => {
    let tree = await openSettings(world)
    const leadCard = () => byProp(tree, 'aria-labelledby', 'sr-lead-title')[0]
    const leadRadios = () => byType(tree, 'input').filter(node => node.props.type === 'radio' && node.props.name === 'lead.strategy')
    assert.equal(leadRadios().length, 4, 'inherit / lock / availability / round-robin')
    change(leadRadios()[2], 'availability')
    tree = await world.settle()
    assert.equal(leadRadios().find(node => node.props.checked === true).props.value, 'availability')

    const effortSelect = byType(leadCard(), 'select')[0]
    assert.equal(effortSelect.props.value, 'high')
    change(effortSelect, 'max')
    tree = await world.settle()

    change(byId(tree, 'sr-lead-provider'), 'ollama-b')
    tree = await world.settle()
    change(byId(tree, 'sr-lead-model'), 'demo-lead')
    tree = await world.settle()
    click(button(tree, '添加 lead 候选'))
    tree = await world.settle()
    assert.equal(byId(tree, 'sr-lead-provider').props.value, '', 'the form resets after adding')

    click(saveButton(tree))
    tree = await world.settle()
    const body = posts(world, '/config').at(-1).body
    assert.equal(body.lead.strategy, 'availability')
    assert.equal(body.lead.candidates[0].effort, 'max', 'the per-route effort is saved')
    assert.deepEqual(
      [body.lead.candidates.at(-1).provider, body.lead.candidates.at(-1).model, body.lead.candidates.at(-1).effort],
      ['ollama-b', 'demo-lead', 'high'],
    )
    assert.match(statusText(tree), /所有更改均已保存/)
  })

  it('the lead chain: "switch on quota exhaustion" rides on availability / round-robin and shares the Advanced switch', async () => {
    let tree = await openSettings(world)
    const leadCard = () => byProp(tree, 'aria-labelledby', 'sr-lead-title')[0]
    const leadRadios = () => byType(tree, 'input').filter(node => node.props.type === 'radio' && node.props.name === 'lead.strategy')
    const checkbox = () => byId(tree, 'sr-lead-auto-failover')
    // The Advanced card's switch is labelled by its title id; `SwitchRow` puts the id there.
    const advancedFailover = () => byProp(tree, 'aria-labelledby', 'sr-failover-label')[0]
    // Start from a known state: inherit shows no checkbox (the plugin picks no route).
    change(leadRadios()[0], 'inherit')
    tree = await world.settle()
    assert.equal(checkbox(), null, 'inherit: the plugin picks no route, so the checkbox is not shown')
    change(leadRadios()[1], 'lock')
    tree = await world.settle()
    assert.equal(checkbox(), null, 'lock: one pinned candidate, nothing to fail over to')
    change(leadRadios()[2], 'availability')
    tree = await world.settle()
    assert.equal(checkbox().props.checked, true, 'default on: autoFailover defaults to true')
    assert.match(flatText(leadCard()), /额度耗尽自动切换/)
    // The checkbox is the Advanced card's switch: both read the same draft field.
    assert.equal(advancedFailover().props['aria-checked'], 'true')
    change(checkbox(), false)
    tree = await world.settle()
    assert.equal(checkbox().props.checked, false)
    assert.equal(advancedFailover().props['aria-checked'], 'false', 'Advanced follows')
    // ...and the other way round: the Advanced switch drives the checkbox.
    click(advancedFailover())
    tree = await world.settle()
    assert.equal(advancedFailover().props['aria-checked'], 'true')
    assert.equal(checkbox().props.checked, true, 'the checkbox follows the Advanced switch back on')
    click(advancedFailover())
    tree = await world.settle()
    assert.equal(checkbox().props.checked, false, 'and off again: one field, two doors')
    // Switching the strategy away hides the checkbox but keeps the setting.
    change(leadRadios()[3], 'round-robin')
    tree = await world.settle()
    assert.equal(checkbox().props.checked, false, 'round-robin shows the same shared switch')
    change(leadRadios()[0], 'inherit')
    tree = await world.settle()
    assert.equal(checkbox(), null)
    assert.equal(advancedFailover().props['aria-checked'], 'false', 'the setting survives the hidden checkbox')
    change(leadRadios()[1], 'lock')
    tree = await world.settle()
    click(saveButton(tree))
    tree = await world.settle()
    const body = posts(world, '/config').at(-1).body
    assert.equal(body.lead.strategy, 'lock')
    assert.equal(body.autoFailover, false, 'the checkbox saved the global switch')
    assert.match(statusText(tree), /所有更改均已保存/)
  })

  it('the worker role: the switch, its effort and an added account are saved', async () => {
    let tree = await openSettings(world)
    const workerCard = () => byProp(tree, 'aria-labelledby', 'sr-worker-title')[0]
    const workerSwitch = () => byProp(workerCard(), 'role', 'switch')[0]
    assert.equal(workerSwitch().props['aria-checked'], 'true')
    click(workerSwitch())
    tree = await world.settle()
    assert.equal(workerSwitch().props['aria-checked'], 'false')

    change(byId(tree, 'sr-worker-provider'), 'demo-w')
    tree = await world.settle()
    change(byId(tree, 'sr-worker-model'), 'demo-w-model')
    tree = await world.settle()
    click(button(tree, '添加 worker 候选'))
    tree = await world.settle()
    change(byId(tree, 'sr-worker-effort'), 'max')
    tree = await world.settle()

    click(saveButton(tree))
    tree = await world.settle()
    const body = posts(world, '/config').at(-1).body
    assert.equal(body.worker.enabled, false)
    assert.equal(body.worker.effort, 'max')
    assert.deepEqual(body.worker.candidates.at(-1), { provider: 'demo-w', model: 'demo-w-model', enabled: true, id: 'demo-w/demo-w-model' })
    assert.match(statusText(tree), /所有更改均已保存/)
  })

  it('the top-bar switch and the refresh select write at once', async () => {
    resetBackend(world)
    let tree = await openTab(world, 'overview')
    const switchOf = () => byProp(tree, 'role', 'switch')[0]
    assert.equal(switchOf().props['aria-checked'], 'true')
    const configWrites = posts(world, '/config').length
    world.backend.state.saveMode = 'refused'
    click(switchOf())
    tree = await world.settle()
    assert.equal(text(byClass(tree, 'sr-tag')[0]), '已启用', 'the status did not change')
    assert.match(flatText(byClass(tree, 'sr-errorbar')[0]), /写入启用开关失败.*config_edit_failed/)
    assert.equal(text(byClass(byClass(tree, 'sr-errorbar')[0], 'sr-errorbar-code')[0]), 'config_edit_failed')
    world.backend.state.saveMode = 'ok'
    click(switchOf())
    tree = await world.settle()
    assert.deepEqual(posts(world, '/config').at(-1).body, { enabled: false })
    assert.equal(text(byClass(tree, 'sr-tag')[0]), '已停用')
    assert.equal(switchOf().props['aria-checked'], 'false')

    const select = byProp(tree, 'name', 'refreshMs')[0]
    assert.equal(select.props.value, '15000')
    assert.deepEqual(select.children.map(text), ['关闭', '5 秒', '15 秒', '30 秒', '60 秒'])
    assert.deepEqual(world.timers.intervals().map(entry => entry.ms), [15_000])
    change(select, '30000')
    tree = await world.settle()
    assert.deepEqual(posts(world, '/config').at(-1).body, { ui: { refreshMs: 30_000 } })
    // The refused switch, the accepted switch and the interval.
    assert.equal(posts(world, '/config').length, configWrites + 3)
    assert.deepEqual(world.timers.intervals().map(entry => entry.ms), [30_000])
    assert.equal(world.backend.state.config.ui.refreshMs, 30_000)
    change(byProp(tree, 'name', 'refreshMs')[0], '0')
    tree = await world.settle()
    assert.equal(posts(world, '/config').length, configWrites + 3, '"off" is not written')
    assert.equal(world.timers.intervals().length, 0)
  })

  it('the backfill button posts once and reports the summary', async () => {
    resetBackend(world)
    let tree = await openTab(world, 'overview')
    const before = gets(world, '/state').length
    click(button(tree, '回填历史'))
    tree = await world.settle()
    assert.deepEqual(posts(world, '/backfill').map(call => call.body), [{ force: false }])
    assert.match(flatText(byClass(tree, 'sr-toast')[0]), /回填完成：扫描 4 个文件，导入 12 条事件/)
    assert.ok(gets(world, '/state').length > before, 'the page refreshes after the run')
  })

  it('reset asks for confirmation, Escape cancels, confirm posts {confirm:true}', async () => {
    let tree = await openSettings(world)
    change(byId(tree, 'sr-maxFailovers'), '4')
    tree = await world.settle()
    const dialogOf = () => byProp(tree, 'role', 'dialog')[0] ?? null
    click(button(tree, '恢复默认'))
    tree = await world.settle()
    assert.ok(dialogOf(), 'the dialog opens')
    assert.equal(dialogOf().props['aria-modal'], 'true')
    assert.equal(dialogOf().props['aria-labelledby'], 'sr-reset-title')
    assert.equal(posts(world, '/config/reset').length, 0)
    key(byClass(tree, 'sr-dialog-backdrop')[0], 'Escape')
    tree = await world.settle()
    assert.equal(dialogOf(), null)
    assert.equal(byId(tree, 'sr-maxFailovers').props.value, '4', 'the draft survives a cancelled reset')
    click(button(tree, '恢复默认'))
    tree = await world.settle()
    click(buttons(dialogOf(), '恢复默认')[0])
    tree = await world.settle()
    assert.deepEqual(posts(world, '/config/reset').map(call => call.body), [{ confirm: true }])
    assert.equal(byId(tree, 'sr-maxFailovers').props.value, '2')
    assert.match(statusText(tree), /所有更改均已保存/)
    assert.match(flatText(tree), /已恢复默认配置/)
  })

  it('the update card checks only on click and links to the newer release', async () => {
    let tree = await openSettings(world)
    assert.equal(gets(world, '/update-check').length, 0, 'opening the settings tab checks nothing')
    assert.ok(button(tree, '检查更新'), 'the read-only button is rendered')
    click(button(tree, '检查更新'))
    for (let attempt = 0; attempt < 50 && gets(world, '/update-check').length === 0; attempt += 1) await immediate()
    tree = await world.settle()
    assert.equal(gets(world, '/update-check').length, 1)
    assert.match(flatText(tree), /发现新版本 v9\.9\.9/)
    const links = findAll(tree, node => node.type === 'a' && String(node.props.href ?? '').includes('/releases/tag/v9.9.9'))
    assert.equal(links.length, 1)
    assert.equal(links[0].props.target, '_blank')
    assert.equal(links[0].props.rel, 'noreferrer noopener')
  })

  it('a second click while a check is running sends no second request', async () => {
    const double = createWorld()
    const tree = await openSettings(double)
    const check = button(tree, '检查更新')
    click(check)
    click(check)
    for (let attempt = 0; attempt < 50 && gets(double, '/update-check').length === 0; attempt += 1) await immediate()
    await double.settle()
    assert.equal(gets(double, '/update-check').length, 1)
    assert.deepEqual(double.backend.state.updateForces, [false])
    double.renderer.unmount()
    double.host.disposeAll()
  })

  it('a rate-limited answer is a classified error, and checking again recovers', async () => {
    const limited = createWorld()
    limited.backend.state.updateMode = 'rate-limited'
    let tree = await openSettings(limited)
    click(button(tree, '检查更新'))
    for (let attempt = 0; attempt < 50 && gets(limited, '/update-check').length === 0; attempt += 1) await immediate()
    tree = await limited.settle()
    assert.equal(gets(limited, '/update-check').at(-1).status, 502)
    assert.match(flatText(tree), /匿名限额已用尽/)
    limited.backend.state.updateMode = 'ok'
    click(button(tree, '再次检查'))
    for (let attempt = 0; attempt < 50 && gets(limited, '/update-check').length < 2; attempt += 1) await immediate()
    tree = await limited.settle()
    assert.match(flatText(tree), /发现新版本 v9\.9\.9/)
    assert.deepEqual(limited.backend.state.updateForces, [false, true], 'the retry bypasses the host failure cache')
    limited.renderer.unmount()
    limited.host.disposeAll()
  })

  it('every classified update failure has its own message, and an unknown code falls back', async () => {
    const cases = [
      ['update_check_rate_limited', /匿名限额已用尽/],
      ['update_check_no_release', /仓库还没有已发布的版本/],
      ['update_check_network', /无法连接 GitHub/],
      ['update_check_timeout', /响应超时/],
      ['update_check_refused', /拒绝了检查请求/],
      ['update_check_bad_response', /无法识别的响应/],
      ['update_check_unavailable', /不支持联网检查/],
      ['unknown-code', /检查失败：classified: update_check_weird/],
    ]
    for (const [mode, pattern] of cases) {
      const world = createWorld()
      world.backend.state.updateMode = mode
      const tree = await openSettings(world)
      click(button(tree, '检查更新'))
      for (let attempt = 0; attempt < 50 && gets(world, '/update-check').length === 0; attempt += 1) await immediate()
      const settled = await world.settle()
      assert.match(flatText(settled), pattern, mode)
      world.renderer.unmount()
      world.host.disposeAll()
    }
  })

  it('a hostile release URL renders as text with no link, and no markup is injected', async () => {
    const world = createWorld()
    world.backend.state.updateMode = 'malicious'
    let tree = await openSettings(world)
    click(button(tree, '检查更新'))
    for (let attempt = 0; attempt < 50 && gets(world, '/update-check').length === 0; attempt += 1) await immediate()
    tree = await world.settle()
    const card = () => byClass(tree, 'sr-update-result')[0]
    assert.match(flatText(tree), /<img src=x onerror=alert\(1\)>/, 'the payload stays literal text')
    assert.equal(findAll(card(), node => node.type === 'img').length, 0, 'no element is created from the payload')
    assert.equal(findAll(card(), node => node.type === 'a').length, 0, 'a javascript: URL renders no link at all')

    // Only this repository's /releases/tag/<tag> on github.com may be a link.
    // Each hostile shape is checked on the update card itself: no <a> at all.
    world.backend.state.updateMode = 'ok'
    const hostile = [
      'https://evil.example/joypatmos/dsh-session-relay/releases/tag/v9.9.9',
      'https://github.com:444/joypatmos/dsh-session-relay/releases/tag/v9.9.9',
      'https://github.com/someone/else/releases/tag/v9.9.9',
      'https://evil.example@github.com/joypatmos/dsh-session-relay/releases/tag/v9.9.9',
      'https://github.com/joypatmos/dsh-session-relay/issues/1',
    ]
    for (const [index, url] of hostile.entries()) {
      world.backend.state.updateReply = { url }
      click(button(tree, '再次检查'))
      for (let attempt = 0; attempt < 50 && gets(world, '/update-check').length < index + 2; attempt += 1) await immediate()
      tree = await world.settle()
      assert.ok(card(), `${url}: the result card is rendered`)
      assert.equal(findAll(card(), node => node.type === 'a').length, 0, `${url}: no link is rendered`)
    }
    // The canonical URL of this repository still links.
    world.backend.state.updateReply = { url: 'https://github.com/joypatmos/dsh-session-relay/releases/tag/v9.9.9' }
    click(button(tree, '再次检查'))
    for (let attempt = 0; attempt < 50 && gets(world, '/update-check').length < hostile.length + 2; attempt += 1) await immediate()
    tree = await world.settle()
    assert.equal(findAll(card(), node => node.type === 'a').length, 1, 'the canonical release URL is the one link')
    world.renderer.unmount()
    world.host.disposeAll()
  })

  it('a check that lands after unmount does not warn, and reopening the tab starts clean', async () => {
    const world = createWorld()
    world.backend.state.updateMode = 'slow'
    let tree = await openSettings(world)
    click(button(tree, '检查更新'))
    for (let attempt = 0; attempt < 50 && gets(world, '/update-check').length === 0; attempt += 1) await immediate()
    assert.equal(typeof world.backend.state.releaseUpdate, 'function', 'the answer is still pending')
    world.renderer.unmount()
    world.backend.state.releaseUpdate()
    for (let round = 0; round < 5; round += 1) await immediate()
    assert.deepEqual(world.consoleErrors, [], 'a late answer after unmount never touches state')

    // A fresh mount of the panel is idle: no request, no stale result.
    world.panel()
    tree = await openSettings(world)
    assert.ok(button(tree, '检查更新'), 'the idle button is back')
    assert.doesNotMatch(flatText(tree), /发现新版本/)
    assert.equal(gets(world, '/update-check').length, 1, 'reopening the tab fires no new check')
    world.renderer.unmount()
    world.host.disposeAll()
  })
})

// ---------------------------------------------------------------------------
// Full access: the read-only host authorization file
// ---------------------------------------------------------------------------

const fullAccessState = (paths = [], extra = {}) => ({
  file: 'session-relay/full-access.json',
  status: 'ok',
  error: null,
  paths,
  ...extra,
})

describe('client.js: full access (read-only host authorization)', () => {
  it('no rule checkbox: the page explains the host file, shows read-only tags, and never sends the flag', async () => {
    const world = createWorld()
    const tree = await openSettings(world)

    assert.deepEqual(byProp(tree, 'name', 'workspaces.0.fullAccess'), [], 'the flag is not a form control any more')
    assert.deepEqual(byProp(tree, 'name', 'workspaces.1.fullAccess'), [])
    assert.equal(byClass(tree, 'sr-rule-note').length, 2, 'one read-only note per rule')
    const projectTag = byClass(byClass(tree, 'sr-rule-note')[0], 'sr-tag')[0]
    const pathTag = byClass(byClass(tree, 'sr-rule-note')[1], 'sr-tag')[0]
    assert.equal(text(projectTag), '项目标记规则不可授权')
    assert.equal(projectTag.props['data-tone'], 'idle')
    assert.equal(text(pathTag), '未授权')
    assert.equal(pathTag.props['data-tone'], 'idle')

    const card = flatText(tree)
    assert.match(card, /完全权限（宿主授权文件）/)
    assert.match(card, /文件不存在：当前没有任何规则被授权/)
    assert.match(card, /session-relay\/full-access\.json/)
    assert.match(text(byClass(tree, 'sr-fullaccess-example')[0]), /"version": 1/)
    assert.match(text(byClass(tree, 'sr-fullaccess-example')[0]), /"paths"/)

    // Saving the rest of the form never sends a fullAccess field.
    change(byId(tree, 'sr-maxFailovers'), '3')
    const afterEdit = await world.settle()
    click(saveButton(afterEdit))
    const afterSave = await world.settle()
    assert.match(statusText(afterSave), /所有更改均已保存/)
    for (const rule of posts(world, '/config').at(-1).body.workspaces) {
      assert.equal('fullAccess' in rule, false, 'the client cannot arm the lift over HTTP')
    }
    world.renderer.unmount()
  })

  it('an authorized path is shown as such, with the active warning and the listed paths', async () => {
    const world = createWorld()
    world.backend.state.fullAccess = fullAccessState(['/workspace/demo', '/workspace/other'])
    const tree = await openSettings(world)

    const notes = byClass(tree, 'sr-rule-note')
    assert.equal(text(byClass(notes[0], 'sr-tag')[0]), '项目标记规则不可授权')
    assert.equal(text(byClass(notes[1], 'sr-tag')[0]), '已授权')
    assert.equal(byClass(notes[1], 'sr-tag')[0].props['data-tone'], 'ok')

    const card = flatText(tree)
    assert.match(card, /已授权路径（2）/)
    assert.match(card, /\/workspace\/demo/)
    assert.match(card, /有 1 条规则已获完全权限/)
    assert.match(card, /工作目录包含授权文件的会话不会被提权/)
    world.renderer.unmount()
  })

  it('lists only configured authorized paths and reports how many were withheld', async () => {
    const world = createWorld()
    world.backend.state.fullAccess = fullAccessState(['/workspace/demo'], { pathCount: 3, hiddenCount: 2 })
    const tree = await openSettings(world)

    const card = flatText(tree)
    assert.match(card, /已授权路径（3）/, 'the count is the file total')
    assert.match(card, /\/workspace\/demo/)
    assert.match(card, /另有 2 条路径没有匹配任何已配置的路径规则，未在此显示。/)
    assert.equal(text(byClass(byClass(tree, 'sr-rule-note')[1], 'sr-tag')[0]), '已授权')
    world.renderer.unmount()
  })

  it('an invalid file is reported with its code, and grants nothing on the page', async () => {
    const world = createWorld()
    world.backend.state.fullAccess = fullAccessState([], { status: 'invalid', error: { code: 'insecure_mode', message: 'The full-access file must not be accessible by group or others' } })
    const tree = await openSettings(world)
    assert.match(flatText(tree), /文件不可用（insecure_mode）/)
    assert.equal(text(byClass(byClass(tree, 'sr-rule-note')[1], 'sr-tag')[0]), '未授权')
    world.renderer.unmount()
  })

  it('the read-only block speaks English too, and a missing state does not crash the page', async () => {
    const world = createWorld()
    world.backend.state.fullAccess = fullAccessState(['/workspace/demo'])
    await openSettings(world)
    world.host.setLanguage('en')
    let tree = await world.settle()
    assert.match(flatText(tree), /Full access \(host authorization file\)/)
    assert.match(flatText(tree), /Authorized paths \(1\)/)
    assert.equal(text(byClass(byClass(tree, 'sr-rule-note')[1], 'sr-tag')[0]), 'Authorized')
    assert.deepEqual([...new Set(world.host.missingKeys)], [])

    world.renderer.unmount()

    // An old host that does not report the field yet: the page says the
    // state is unknown instead of crashing.
    const unknown = createWorld()
    delete unknown.backend.state.fullAccess
    const oldTree = await openSettings(unknown)
    assert.match(flatText(oldTree), /授权状态尚未加载/)
    unknown.renderer.unmount()
  })

  it('the ledger lists workspace_grant with its tag, the rule it was granted by, and a working filter', async () => {
    const own = createWorld()
    events.push({
      v: 1, id: 'evt-wg', at: NOW - 30_000, kind: 'workspace_grant', sessionId: SESSION_ALPHA, cwd: '/workspace/demo', workspaceId: 'ws-demo-path',
      key: `workspace_grant#${SESSION_ALPHA}`, origin: 'live', meta: { ruleId: 'ws-demo-path' },
    })
    try {
      let tree = await openTab(own, 'ledger')
      const filter = byProp(tree, 'name', 'ledger.kind')[0]
      assert.deepEqual(filter.children.map(text), ['全部类型', '接力触发', '提权', '工作区提权', 'bootstrap（日志）', '故障转移', '等待额度恢复', '切换后续跑', '选定复核方', '交接记录', '决策催办', '路由切换', '拦截压缩', '拦截守卫'])
      const rows = byType(byClass(tree, 'sr-table')[1], 'tbody')[0].children
      assert.equal(rows.length, 8)
      const row = rows.find(node => flatText(node).includes('工作区提权'))
      assert.ok(row, 'the row of the lift')
      assert.equal(byClass(row, 'sr-tag')[0].props['data-tone'], 'ok', 'a grant reads as a grant')
      assert.match(text(row), /按工作区规则「ws-demo-path」自动授予完全访问/)
      assert.match(flatText(row), /Demo path/, 'the workspace column still names the rule label')

      change(filter, 'workspace_grant')
      tree = await own.settle()
      assert.ok(gets(own, '/ledger').some(call => call.search === '?limit=100&kind=workspace_grant'))
      const filtered = byType(byClass(tree, 'sr-table')[1], 'tbody')[0].children
      assert.equal(filtered.length, 1)
      assert.match(text(filtered[0]), /工作区提权.*按工作区规则「ws-demo-path」自动授予完全访问/)

      // In English, on the ledger and with the same detail on the overview event list.
      own.host.setLanguage('en')
      tree = await own.settle()
      assert.match(text(byType(byClass(tree, 'sr-table')[1], 'tbody')[0].children[0]), /Workspace grant.*Full access granted by workspace rule "ws-demo-path"/)
      click(byId(tree, 'sr-tab-overview'))
      tree = await own.settle()
      const item = byType(byClass(tree, 'sr-events')[0], 'li').find(node => flatText(node).includes('Workspace grant'))
      assert.match(text(item), /Full access granted by workspace rule "ws-demo-path"/)
      assert.deepEqual([...new Set(own.host.missingKeys)], [])
    } finally {
      events.pop()
    }
    own.renderer.unmount()
  })

  it('the ledger lists route_switch rows: an applied switch names from → to and its source, a refused call the route and the reason, in zh and en', async () => {
    const own = createWorld()
    const pushed = [
      { v: 1, id: 'evt-rs-auto', at: NOW - 20_000, kind: 'route_switch', sessionId: SESSION_ALPHA, cwd: '/workspace/demo', workspaceId: 'ws-demo-path', origin: 'live',
        from: 'ollama', to: { provider: 'p1', model: 'm1', priority: 'A' }, provider: 'p1', model: 'm1', meta: { source: 'auto', fromModel: 'deepseek-v4.1-flash:1017', fromEffort: 'high', effort: 'high' } },
      { v: 1, id: 'evt-rs-tool', at: NOW - 19_000, kind: 'route_switch', sessionId: SESSION_ALPHA, workspaceId: 'ws-demo-path', origin: 'live',
        from: 'p1', to: { provider: 'p2', model: 'm2', priority: 'B' }, provider: 'p2', model: 'm2', meta: { source: 'tool', fromModel: 'm1', fromEffort: 'high', effort: 'max' } },
      { v: 1, id: 'evt-rs-refused', at: NOW - 18_000, kind: 'route_switch', sessionId: SESSION_ALPHA, workspaceId: 'ws-demo-path', origin: 'live',
        provider: 'p2', model: 'm2', meta: { source: 'tool', refused: 'locked', fromModel: 'm1' } },
    ]
    events.push(...pushed)
    try {
      let tree = await openTab(own, 'ledger')
      const rowOf = (current, needle) => byType(byClass(current, 'sr-table')[1], 'tbody')[0].children.find(node => flatText(node).includes(needle))
      const refused = rowOf(tree, '被拒绝')
      assert.ok(refused, 'the refused call is listed')
      assert.equal(byClass(refused, 'sr-tag')[0].props['data-tone'], 'brand')
      assert.match(text(refused), /路由切换.*请求切到 p2\/m2 被拒绝：lock 只放行锁定的候选/)
      assert.match(text(rowOf(tree, '路由 p1 → p2/m2')), /路由切换.*路由 p1 → p2\/m2（relay_route）/, 'an applied switch names from → to and its source')
      assert.match(text(rowOf(tree, '路由 ollama → p1')), /路由切换.*路由 ollama → p1\/m1（首个 step 自动选择）/, 'the strategy selection names its source')
      change(byProp(tree, 'name', 'ledger.kind')[0], 'route_switch')
      tree = await own.settle()
      assert.ok(gets(own, '/ledger').some(call => call.search === '?limit=100&kind=route_switch'))
      assert.equal(byType(byClass(tree, 'sr-table')[1], 'tbody')[0].children.length, 3, 'the filter keeps only the route_switch rows')

      own.host.setLanguage('en')
      tree = await own.settle()
      assert.match(text(rowOf(tree, 'refused')), /Route switch.*Switch to p2\/m2 refused: lock accepts only the pinned candidate/)
      assert.match(text(rowOf(tree, 'Route p1 → p2/m2')), /Route switch.*Route p1 → p2\/m2 \(relay_route\)/)
      assert.match(text(rowOf(tree, 'Route ollama → p1')), /Route switch.*Route ollama → p1\/m1 \(first-step selection\)/)
      assert.deepEqual([...new Set(own.host.missingKeys)], [])
    } finally {
      events.splice(events.indexOf(pushed[0]), pushed.length)
    }
    own.renderer.unmount()
  })

  it('a strategy row names why a running session was moved (meta.trigger) and the routes it skipped (meta.skipped); rows without a trigger read as first-step', async () => {
    const own = createWorld()
    const pushed = [
      { v: 1, id: 'evt-rs-off-chain', at: NOW - 30_000, kind: 'route_switch', sessionId: SESSION_ALPHA, workspaceId: 'ws-demo-path', origin: 'live',
        from: 'p2', to: { provider: 'p1', model: 'm1', priority: 'A' }, provider: 'p1', model: 'm1', meta: { source: 'auto', trigger: 'route-off-chain', reason: 'availability:first-enabled-candidate-present-in-provider-catalog' } },
      { v: 1, id: 'evt-rs-closed', at: NOW - 29_000, kind: 'route_switch', sessionId: SESSION_ALPHA, workspaceId: 'ws-demo-path', origin: 'live',
        from: 'p2', to: { provider: 'p3', model: 'm3', priority: 'C' }, provider: 'p3', model: 'm3', meta: { source: 'auto', trigger: 'route-closed', skipped: 'p1/m1,p2/m2' } },
      { v: 1, id: 'evt-rs-legacy', at: NOW - 28_000, kind: 'route_switch', sessionId: SESSION_ALPHA, workspaceId: 'ws-demo-path', origin: 'live',
        from: 'ollama', to: { provider: 'p1', model: 'm1', priority: 'A' }, provider: 'p1', model: 'm1', meta: { source: 'auto' } },
    ]
    events.push(...pushed)
    try {
      let tree = await openTab(own, 'ledger')
      const rowOf = (current, needle) => byType(byClass(current, 'sr-table')[1], 'tbody')[0].children.find(node => flatText(node).includes(needle))
      assert.match(text(rowOf(tree, '路由 p2 → p1')), /路由切换.*路由 p2 → p1\/m1（运行中会话的路由已不在链内，自动移到）/, 'off-chain names the reason')
      assert.match(text(rowOf(tree, '路由 p2 → p3')), /路由切换.*路由 p2 → p3\/m3（运行中会话的路由已知限额关闭，自动移到；跳过已知关闭的 p1\/m1, p2\/m2）/, 'closed names the reason and the skipped routes')
      assert.match(text(rowOf(tree, '路由 ollama → p1')), /路由切换.*路由 ollama → p1\/m1（首个 step 自动选择）/, 'a row written before the trigger existed reads as first-step')
      own.host.setLanguage('en')
      tree = await own.settle()
      assert.match(text(rowOf(tree, 'Route p2 → p1')), /Route switch.*Route p2 → p1\/m1 \(running session's route left the chain — moved to\)/)
      assert.match(text(rowOf(tree, 'Route p2 → p3')), /Route switch.*Route p2 → p3\/m3 \(running session's route is known closed — moved to; known-closed p1\/m1, p2\/m2 skipped\)/)
      assert.match(text(rowOf(tree, 'Route ollama → p1')), /Route switch.*Route ollama → p1\/m1 \(first-step selection\)/)
      assert.deepEqual([...new Set(own.host.missingKeys)], [])
    } finally {
      events.splice(events.indexOf(pushed[0]), pushed.length)
    }
    own.renderer.unmount()
  })

  it('a malicious ruleId in a workspace_grant row is rendered as text, never as markup', async () => {
    const own = createWorld()
    const payload = '<img src=x onerror=alert(1)>'
    events.push({ v: 1, id: 'evt-wg-xss', at: NOW - 30_000, kind: 'workspace_grant', sessionId: SESSION_ALPHA, meta: { ruleId: payload } })
    try {
      const tree = await openTab(own, 'ledger')
      const row = byType(byClass(tree, 'sr-table')[1], 'tbody')[0].children.find(node => flatText(node).includes('工作区提权'))
      assert.equal(byType(row, 'img').length, 0, 'no element is created from the rule id')
      assert.match(text(row), /按工作区规则「<img src=x onerror=alert\(1\)>」自动授予完全访问/)
    } finally {
      events.pop()
    }
    own.renderer.unmount()
  })

  it('a workspace_grant row without a rule id still renders', async () => {
    const own = createWorld()
    events.push({ v: 1, id: 'evt-wg-anon', at: NOW - 30_000, kind: 'workspace_grant', sessionId: SESSION_ALPHA })
    try {
      let tree = await openTab(own, 'ledger')
      const row = byType(byClass(tree, 'sr-table')[1], 'tbody')[0].children.find(node => flatText(node).includes('工作区提权'))
      assert.match(text(row), /按工作区规则「未知」自动授予完全访问/)
      click(byId(tree, 'sr-tab-overview'))
      tree = await own.settle()
      assert.equal(byType(byClass(tree, 'sr-events')[0], 'li').length, 8)
    } finally {
      events.pop()
    }
    own.renderer.unmount()
  })

  it('advanced settings expose the two decision-gate switches and ledger renders decision_nudge in zh and en', async () => {
    const own = createWorld()
    let tree = await openSettings(own)
    const enabledSwitch = byProp(tree, 'aria-labelledby', 'sr-decision-enabled-label')[0]
    const enforceSwitch = byProp(tree, 'aria-labelledby', 'sr-decision-enforce-label')[0]
    assert.ok(enabledSwitch && enforceSwitch, 'both decision switches are rendered in AdvancedCard')
    assert.equal(enabledSwitch.props['aria-checked'], 'true')
    assert.equal(enforceSwitch.props['aria-checked'], 'true')
    assert.equal(text(byId(tree, 'sr-decision-enabled-label')), '工作区决策交互约束')
    assert.equal(text(byId(tree, 'sr-decision-enforce-label')), '回合末催办（decision gate）')

    click(enforceSwitch)
    tree = await own.settle()
    assert.equal(byProp(tree, 'aria-labelledby', 'sr-decision-enforce-label')[0].props['aria-checked'], 'false')
    click(saveButton(tree))
    tree = await own.settle()
    const savedBody = posts(own, '/config').at(-1).body
    assert.deepEqual(savedBody.decision, { enabled: true, enforce: false })
    assert.deepEqual(own.backend.state.config.decision, { enabled: true, enforce: false })

    // Ledger renders and filters decision_nudge in both zh and en.
    events.push({
      v: 1, id: 'evt-dn', at: NOW - 20_000, kind: 'decision_nudge', sessionId: SESSION_ALPHA, cwd: '/workspace/demo', workspaceId: 'ws-demo-path',
      key: `decision_nudge#${SESSION_ALPHA}#3`, origin: 'live', meta: { turn: 3 },
    })
    try {
      tree = await openTab(own, 'ledger')
      const filter = byProp(tree, 'name', 'ledger.kind')[0]
      change(filter, 'decision_nudge')
      tree = await own.settle()
      const filtered = byType(byClass(tree, 'sr-table')[1], 'tbody')[0].children
      assert.equal(filtered.length, 1)
      assert.match(text(filtered[0]), /决策催办.*第 3 回合未向用户提出决策，已催办/)

      own.host.setLanguage('en')
      tree = await own.settle()
      assert.match(text(byType(byClass(tree, 'sr-table')[1], 'tbody')[0].children[0]), /Decision nudge.*Turn 3 ended without a user decision; nudge sent/)
      assert.deepEqual([...new Set(own.host.missingKeys)], [])
    } finally {
      events.pop()
    }
    own.renderer.unmount()
  })

  it('ledger renders compaction_blocked in zh and en: the trigger, the entry point, the backend threshold, and the unverified suffix', async () => {
    const own = createWorld()
    const base = { v: 1, at: NOW - 20_000, kind: 'compaction_blocked', sessionId: SESSION_ALPHA, cwd: '/workspace/demo', workspaceId: 'ws-demo-path', origin: 'live' }
    events.push(
      { ...base, id: 'evt-cb-pressure', key: `compaction_blocked#${SESSION_ALPHA}#pressure`, pressureTokens: 390_000, meta: { trigger: 'pressure', method: 'compactIfNeeded', threshold: 380_928, measured: 390_000 } },
      { ...base, id: 'evt-cb-region', key: `compaction_blocked#${SESSION_ALPHA}#region`, pressureTokens: 390_000, meta: { trigger: 'region', method: 'compactRegion', unverified: true } },
    )
    try {
      let tree = await openTab(own, 'ledger')
      const filter = byProp(tree, 'name', 'ledger.kind')[0]
      change(filter, 'compaction_blocked')
      tree = await own.settle()
      const rows = byType(byClass(tree, 'sr-table')[1], 'tbody')[0].children
      assert.equal(rows.length, 2)
      // Order-agnostic: find each row by its trigger label.
      const pick = (list, re) => list.map(text).find(value => re.test(value))
      const pressure = pick(rows, /步间压力/)
      const region = pick(rows, /压缩区间/)
      assert.ok(pressure && region, 'both rows rendered')
      assert.match(pressure, /拦截压缩.*步间压力压缩已拦截（公开入口），后端阈值 380,928，上下文 390,000 tokens 完整保留/)
      assert.doesNotMatch(pressure, /未实测/, 'a measured verdict carries no unverified suffix')
      assert.match(region, /压缩区间压缩已拦截（压缩汇点），后端阈值 —，上下文 390,000 tokens 完整保留.*（未实测，fail-closed）/, 'a sink row: no threshold, and the unverified suffix')

      own.host.setLanguage('en')
      tree = await own.settle()
      const enRows = byType(byClass(tree, 'sr-table')[1], 'tbody')[0].children
      const pressureEn = enRows.map(text).find(value => /Step-boundary pressure/.test(value))
      const regionEn = enRows.map(text).find(value => /Compaction region/.test(value))
      assert.ok(pressureEn && regionEn, 'both rows rendered in en')
      assert.match(pressureEn, /Compaction blocked.*Step-boundary pressure compaction turned away \(public seam\) against the backend line 380,928; the 390,000-token context stays whole/)
      assert.match(regionEn, /Compaction region compaction turned away \(compaction sink\) against the backend line —.*\(not measured; failed closed\)/)
      assert.deepEqual([...new Set(own.host.missingKeys)], [])
    } finally {
      events.splice(events.length - 2, 2)
    }
    own.renderer.unmount()
  })

  it('ledger renders compaction_guard lost / failed / armed rows in zh and en, and overview shows the engine failure reason', async () => {
    const own = createWorld()
    const base = { v: 1, at: NOW - 15_000, kind: 'compaction_guard', sessionId: SESSION_ALPHA, cwd: '/workspace/demo', workspaceId: 'ws-demo-path', origin: 'live' }
    events.push(
      { ...base, id: 'evt-cg-lost', key: 'cg#lost#1', meta: { state: 'lost', reason: 'service-unset', inject: 'called', attempts: 1 } },
      { ...base, id: 'evt-cg-failed', key: 'cg#failed#1', meta: { state: 'failed', reason: 'compactIfNeeded: object is not extensible', inject: 'called', attempts: 2, error: 'compactIfNeeded: object is not extensible' } },
      { ...base, id: 'evt-cg-armed', key: 'cg#armed#1', meta: { state: 'armed', trigger: 'pre-step', inject: 'called', attempts: 3, level: 'instance' } },
    )
    try {
      let tree = await openTab(own, 'ledger')
      change(byProp(tree, 'name', 'ledger.kind')[0], 'compaction_guard')
      tree = await own.settle()
      const rows = byType(byClass(tree, 'sr-table')[1], 'tbody')[0].children.map(text)
      assert.equal(rows.length, 3)
      assert.ok(rows.some(value => /拦截守卫.*禁止压缩拦截器丢失（service-unset）/.test(value)), rows.join(' | '))
      assert.ok(rows.some(value => /禁止压缩拦截器未能就位（compactIfNeeded: object is not extensible）/.test(value)))
      assert.ok(rows.some(value => /禁止压缩拦截器已就位（pre-step）/.test(value)))

      own.host.setLanguage('en')
      tree = await own.settle()
      const enRows = byType(byClass(tree, 'sr-table')[1], 'tbody')[0].children.map(text)
      assert.ok(enRows.some(value => /Compaction guard.*No-compaction interceptor lost \(service-unset\)/.test(value)))
      assert.ok(enRows.some(value => /No-compaction interceptor not armed \(compactIfNeeded: object is not extensible\)/.test(value)))
      assert.ok(enRows.some(value => /No-compaction interceptor armed \(pre-step\)/.test(value)))
      assert.deepEqual([...new Set(own.host.missingKeys)], [])

      const refreshState = async (label) => {
        const treeNow = own.view()
        click(byProp(treeNow, 'aria-label', label)[0])
        return own.settle()
      }
      own.backend.state.compaction = {
        block: true, engine: false, methods: [],
        detail: { inject: 'called', lastError: 'compactIfNeeded: object is not extensible', attempts: 2 },
      }
      own.host.setLanguage('zh')
      tree = await openTab(own, 'overview')
      tree = await refreshState('刷新')
      const zhStrip = byClass(tree, 'sr-strip').map(text).find(value => value.includes('engine:'))
      assert.ok(zhStrip, 'compaction engine strip rendered')
      assert.match(zhStrip, /engine: false — compactIfNeeded: object is not extensible/)

      own.host.setLanguage('en')
      tree = await own.settle()
      tree = await refreshState('Refresh')
      const enStrip = byClass(tree, 'sr-strip').map(text).find(value => value.includes('engine:'))
      assert.match(enStrip, /No-compaction guard.*engine: false — compactIfNeeded: object is not extensible/)

      // After a loss lastError is null and inject stays 'called': show lostReason instead.
      own.backend.state.compaction = {
        block: true, engine: false, methods: [],
        detail: { inject: 'called', lastError: null, lostReason: 'inject-cleanup', lostAt: 1_700_000_000_000 },
      }
      tree = await refreshState('Refresh')
      const lostStrip = byClass(tree, 'sr-strip').map(text).find(value => value.includes('engine:'))
      assert.match(lostStrip, /engine: false — inject-cleanup/)
      assert.doesNotMatch(lostStrip, /engine: false — called/)

      own.backend.state.compaction = { block: true, engine: true, methods: ['compactIfNeeded'], engines: 2, detail: { inject: 'called', lastError: null } }
      tree = await refreshState('Refresh')
      const armedStrip = byClass(tree, 'sr-strip').map(text).find(value => value.includes('engine:'))
      assert.match(armedStrip, /engine: true \(engines: 2\)/)
      assert.doesNotMatch(armedStrip, / — /)
      assert.deepEqual([...new Set(own.host.missingKeys)], [])
    } finally {
      events.splice(events.length - 3, 3)
      delete own.backend.state.compaction
    }
    own.renderer.unmount()
  })

  it('ledger renders failover_scheduled in zh and en with the resume instant, and a timer-triggered failover_resume', async () => {
    const own = createWorld()
    const at = new Date(2026, 11, 10, 13, 30, 30).getTime()
    events.push(
      {
        v: 1, id: 'evt-fs', at: NOW - 10_000, kind: 'failover_scheduled', sessionId: SESSION_ALPHA, cwd: '/workspace/demo', workspaceId: 'ws-demo-path',
        key: 'failover_scheduled#notice-3#1', origin: 'live', provider: '智谱-glm-b', model: 'glm-5.4', code: 'RATE_LIMIT', meta: { at, resetAt: at - 30_000, waitMs: 5_430_000, rearmed: false, seq: 1, exhausted: '智谱-glm-a/glm-5.4,智谱-glm-b/glm-5.4' },
      },
      {
        v: 1, id: 'evt-fr-3', at: NOW - 5_000, kind: 'failover_resume', sessionId: SESSION_ALPHA, cwd: '/workspace/demo', workspaceId: 'ws-demo-path',
        key: 'failover_resume#notice-4', origin: 'live', provider: '智谱-glm-b', model: 'glm-5.4', meta: { trigger: 'timer', code: 'RATE_LIMIT' },
      },
    )
    try {
      let tree = await openTab(own, 'ledger')
      const filter = byProp(tree, 'name', 'ledger.kind')[0]
      assert.ok(byProp(filter, 'value', 'failover_scheduled').length === 1 || flatText(filter).includes('等待额度恢复'), 'the filter lists the new kind')
      change(filter, 'failover_scheduled')
      tree = await own.settle()
      let rows = byType(byClass(tree, 'sr-table')[1], 'tbody')[0].children
      assert.equal(rows.length, 1)
      assert.ok(/等待额度恢复.*全部候选限额打满，已订时 .*13:30.* 切到 智谱-glm-b\/glm-5\.4（RATE_LIMIT）/.test(text(rows[0])), flatText(tree))

      change(byProp(tree, 'name', 'ledger.kind')[0], 'failover_resume')
      tree = await own.settle()
      rows = byType(byClass(tree, 'sr-table')[1], 'tbody')[0].children
      assert.ok(rows.some(row => /切换后已自动继续：智谱-glm-b\/glm-5\.4（额度恢复订时到点）/.test(text(row))), flatText(tree))

      own.host.setLanguage('en')
      tree = await own.settle()
      const english = byType(byClass(tree, 'sr-table')[1], 'tbody')[0].children
      assert.ok(english.some(row => /Resumed after the switch: 智谱-glm-b\/glm-5\.4 \(when the quota window reopened\)/.test(text(row))), flatText(tree))
      change(byProp(tree, 'name', 'ledger.kind')[0], 'failover_scheduled')
      tree = await own.settle()
      const en = byType(byClass(tree, 'sr-table')[1], 'tbody')[0].children
      assert.ok(en.some(row => /Quota wait scheduled.*Every candidate is out of quota; scheduled to switch to 智谱-glm-b\/glm-5\.4 at .*\d{2}:30.* \(RATE_LIMIT\)/.test(text(row))), flatText(tree))
      assert.deepEqual([...new Set(own.host.missingKeys)], [])
    } finally {
      events.splice(-2, 2)
    }
    own.renderer.unmount()
  })

  it('ledger renders failover_resume in zh and en, labelling the trigger and falling back to an unknown one', async () => {
    const own = createWorld()
    events.push(
      {
        v: 1, id: 'evt-fr', at: NOW - 10_000, kind: 'failover_resume', sessionId: SESSION_ALPHA, cwd: '/workspace/demo', workspaceId: 'ws-demo-path',
        key: 'failover_resume#notice-1', origin: 'live', provider: '智谱-glm-b', model: 'glm-5.4', meta: { trigger: 'idle', code: 'RATE_LIMIT' },
      },
      {
        v: 1, id: 'evt-fr-2', at: NOW - 5_000, kind: 'failover_resume', sessionId: SESSION_ALPHA, cwd: '/workspace/demo', workspaceId: 'ws-demo-path',
        key: 'failover_resume#notice-2', origin: 'live', provider: 'ollama-b', model: 'deepseek-v4.1-flash:1017', meta: { trigger: 'future' },
      },
    )
    try {
      let tree = await openTab(own, 'ledger')
      const filter = byProp(tree, 'name', 'ledger.kind')[0]
      change(filter, 'failover_resume')
      tree = await own.settle()
      const rows = byType(byClass(tree, 'sr-table')[1], 'tbody')[0].children
      assert.equal(rows.length, 2)
      assert.ok(rows.some(row => /切换后续跑.*切换后已自动继续：智谱-glm-b\/glm-5\.4（失败回合结束后）/.test(text(row))), flatText(tree))
      assert.ok(rows.some(row => /切换后已自动继续：ollama-b\/deepseek-v4\.1-flash:1017（future）/.test(text(row))), flatText(tree))

      own.host.setLanguage('en')
      tree = await own.settle()
      const english = byType(byClass(tree, 'sr-table')[1], 'tbody')[0].children
      assert.ok(english.some(row => /Failover resume.*Resumed after the switch: 智谱-glm-b\/glm-5\.4 \(once the failed turn closed\)/.test(text(row))), flatText(tree))
      assert.ok(english.some(row => /Resumed after the switch: ollama-b\/deepseek-v4\.1-flash:1017 \(future\)/.test(text(row))), flatText(tree))
      assert.deepEqual([...new Set(own.host.missingKeys)], [])
    } finally {
      events.splice(-2, 2)
    }
    own.renderer.unmount()
  })
})

// ---------------------------------------------------------------------------
// Export (implemented in the client; PLAN §16 "导出转义")
// ---------------------------------------------------------------------------

describe('client.js: CSV / JSON export', () => {
  const world = createWorld()

  it('CSV: BOM, localized header, quoted cells and the formula guard', async () => {
    let tree = await openTab(world, 'stats')
    const panelRoot = byClass(tree, 'sr-root')[0].element
    click(button(tree, '导出 CSV'))
    tree = await world.settle()
    assert.match(flatText(byClass(tree, 'sr-toast')[0]), /已导出 dsh-session-relay-stats-\d{4}-\d{2}-\d{2}\.csv/)
    const [anchor] = world.document.clicks
    assert.equal(anchor.tagName, 'A')
    assert.match(anchor.download, /^dsh-session-relay-stats-\d{4}-\d{2}-\d{2}\.csv$/)
    assert.equal(anchor.rel, 'noopener')
    assert.equal(anchor.parent, panelRoot, 'the anchor is attached inside the panel root, never document.body')
    const bytes = new Uint8Array(await world.objectUrls.get(anchor.href).arrayBuffer())
    assert.deepEqual([...bytes.subarray(0, 3)], [0xEF, 0xBB, 0xBF], 'byte-order mark for desktop spreadsheets')
    const csv = Buffer.from(bytes.subarray(3)).toString('utf8')
    const [header, ...rows] = csv.split('\r\n')
    assert.equal(header, '会话,工作区,工作目录,首见,最近活跃,活跃时长 (ms),墙钟时长 (ms),峰值压力 (token),触发次数,故障转移,Bootstrap')
    assert.equal(rows.length, 3)
    // The formula guard keeps the text and prefixes an apostrophe.
    assert.ok(rows.some(row => row.startsWith(`${SESSION_GAMMA},'=1+1,"/workspace/demo, ""v2"""`)), rows.join('\n'))
    assert.ok(rows.some(row => row.startsWith(`${SESSION_ALPHA},Demo path,/workspace/demo/packages/app,`) && /,true$/.test(row)), rows.join('\n'))
    world.timers.fireTimeouts()
    assert.equal(world.document.clicks[0].parent, null, 'the anchor is removed after the click')
    assert.deepEqual(world.revoked, [anchor.href], 'the object URL is released')
  })

  it('JSON: the stats payload as prettified JSON', async () => {
    const tree = await openTab(world, 'stats')
    click(button(tree, '导出 JSON'))
    await world.settle()
    const anchor = world.document.clicks.at(-1)
    assert.match(anchor.download, /^dsh-session-relay-stats-\d{4}-\d{2}-\d{2}\.json$/)
    const payload = JSON.parse(await world.objectUrls.get(anchor.href).text())
    assert.equal(payload.range, '7d')
    assert.equal(payload.sessions.length, 3)
    assert.equal(payload.totals.relayDue, 2)
  })
})

// ---------------------------------------------------------------------------
// Keyboard and accessibility
// ---------------------------------------------------------------------------

describe('client.js: tab, switch and dialog semantics', () => {
  const world = createWorld()

  it('tabs: roving focus, arrow keys move the selection and the focus', async () => {
    let tree = await world.settle()
    const tabs = byProp(tree, 'role', 'tab')
    assert.deepEqual(tabs.map(text), ['概览', '统计', '设置', '台账'])
    assert.deepEqual(tabs.map(node => node.props.tabIndex), [0, -1, -1, -1])
    for (const tab of tabs) assert.equal(tab.props['aria-controls'], `sr-panel-${tab.props.id.slice('sr-tab-'.length)}`)
    assert.equal(tabpanelId(tree), 'sr-panel-overview')
    assert.equal(byProp(tree, 'role', 'tablist')[0].props['aria-label'], '页面')
    key(byProp(tree, 'role', 'tablist')[0], 'ArrowRight')
    tree = await world.settle()
    assert.deepEqual(byProp(tree, 'role', 'tab').map(node => node.props.tabIndex), [-1, 0, -1, -1])
    assert.equal(tabpanelId(tree), 'sr-panel-stats')
    assert.equal(world.document.focused.at(-1).tagName, 'BUTTON', 'the focus follows the selection')
    key(byProp(tree, 'role', 'tablist')[0], 'End')
    tree = await world.settle()
    assert.equal(tabpanelId(tree), 'sr-panel-ledger')
  })

  it('every aria-describedby / aria-labelledby names an element of the page', async () => {
    for (const id of ['overview', 'stats', 'settings', 'ledger']) {
      const tree = await openTab(world, id)
      const ids = new Set(findAll(tree, node => typeof node.props?.id === 'string').map(node => node.props.id))
      const missing = findAll(tree, node => typeof node.props?.['aria-describedby'] === 'string' || typeof node.props?.['aria-labelledby'] === 'string')
        .flatMap(node => [node.props['aria-describedby'], node.props['aria-labelledby']])
        .filter(value => typeof value === 'string')
        .flatMap(value => value.split(/\s+/))
        .filter(value => !ids.has(value))
      assert.deepEqual([...new Set(missing)], [], `${id} tab`)
    }
  })

  it('the switch is a button with role=switch and aria-checked', async () => {
    const tree = await world.settle()
    const control = byProp(tree, 'role', 'switch')[0]
    assert.equal(control.type, 'button')
    assert.equal(control.props['aria-checked'], 'true')
    assert.equal(control.props['aria-labelledby'], 'sr-enable-label')
    assert.equal(text(byId(tree, 'sr-enable-label')), '启用')
  })
})

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

describe('client.js: resources are owned by ctx.effect and released', () => {
  const world = createWorld()

  it('registers four labelled effects', () => {
    assert.deepEqual(world.host.effects.map(entry => entry.label), [
      'dsh-session-relay: 样式', 'dsh-session-relay: 自动刷新', 'dsh-session-relay: 文案', 'dsh-session-relay: 语言订阅',
    ])
  })

  it('the panel owns one interval, one locale subscription and one visibility listener', async () => {
    await world.settle()
    assert.deepEqual(world.timers.intervals().map(entry => entry.ms), [15_000])
    assert.equal(world.host.subscribers.size, 1)
    assert.equal(world.document.listenerCount('visibilitychange'), 1)
    // An interval tick refreshes quietly (a new /state read).
    const before = gets(world, '/state').length
    world.timers.tick()
    await world.settle()
    assert.equal(gets(world, '/state').length, before + 1)
    // A hidden page skips the tick.
    world.document.hidden = true
    world.timers.tick()
    await world.settle()
    assert.equal(gets(world, '/state').length, before + 1)
    world.document.hidden = false
  })

  it('unmounting the panel releases its subscription, listener and timeouts', async () => {
    let tree = await openTab(world, 'ledger')
    click(byType(tree, 'button').find(node => text(node) === '复制' && node.props.title === '复制相对路径'))
    await world.settle()
    assert.equal(world.timers.timeouts().length, 1, 'the "copied" flash is a timer')
    world.renderer.unmount()
    assert.equal(world.document.listenerCount('visibilitychange'), 0)
    assert.equal(world.host.subscribers.size, 0)
    assert.equal(world.timers.timeouts().length, 0)
    assert.equal(world.timers.counts.liveClearTimeout, 1)
    // The plugin-level interval is still there, but nobody listens to it.
    const before = world.backend.calls().length
    world.timers.tick()
    await immediate()
    assert.equal(world.backend.calls().length, before)
  })

  it('disposing the plugin removes the stylesheet, the interval and every subscription', async () => {
    const mounted = createWorld()
    await mounted.settle()
    assert.equal(mounted.host.subscribers.size, 1)
    assert.equal(mounted.document.head.children.length, 1)
    mounted.host.disposeAll()
    assert.equal(mounted.document.head.children.length, 0)
    assert.equal(mounted.document.removed.length, 1)
    assert.equal(mounted.timers.intervals().length, 0)
    assert.equal(mounted.timers.counts.liveClearInterval, 1)
    assert.equal(mounted.host.subscribers.size, 0, 'subscriptions of a mounted panel are released too')
    assert.ok(mounted.host.effects.every(entry => entry.calls === 1), 'every disposer ran once')
    const before = mounted.backend.calls().length
    mounted.timers.tick()
    await immediate()
    assert.equal(mounted.backend.calls().length, before)
    assert.deepEqual(mounted.consoleErrors, [])
  })

  it('the plugin also starts without a locale service (built-in copy)', () => {
    const bare = createWorld({ locale: false })
    assert.equal(bare.host.effects.length, 3)
    assert.equal(bare.host.localeRegistrations.length, 0)
    assert.equal(typeof bare.host.registration('main').options.inject().t, 'function')
    assert.equal(bare.host.registration('main').options.inject().t('panel.title'), '会话接力')
    assert.equal(bare.host.registration('sidebar.panellist').options.label(), '会话接力')
    bare.renderer.unmount()
    bare.host.disposeAll()
    assert.deepEqual(bare.consoleErrors, [])
  })

  it('every call of the whole suite went to a route of src/http.js with JSON headers, never 404/405', () => {
    const allowed = new Set([
      'GET /state', 'GET /stats', 'GET /ledger', 'GET /config', 'GET /handoffs', 'GET /update-check',
      'POST /config', 'POST /config/reset', 'POST /probe', 'POST /probe-routes', 'POST /backfill',
    ])
    const seen = new Set()
    assert.ok(ALL.calls.length > 20, `${ALL.calls.length} calls were made`)
    for (const call of ALL.calls) {
      assert.equal(call.headers.accept, 'application/json')
      if (call.method === 'POST') assert.equal(call.headers['content-type'], 'application/json')
      assert.equal(call.init.credentials, 'same-origin')
      assert.equal(call.init.cache, 'no-store')
      // Status 0 is the simulated network failure; everything else went through the real router.
      assert.notEqual(call.status, 404, `${call.method} ${call.path}`)
      assert.notEqual(call.status, 405, `${call.method} ${call.path}`)
      const route = `${call.method} ${call.path.slice(PREFIX.length)}`
      assert.ok(call.status < 500 || (route === 'GET /update-check' && call.status === 502), `${call.method} ${call.path} → ${call.status}`)
      assert.ok(allowed.has(route), `${route} is a route of src/http.js`)
      seen.add(route)
    }
    assert.deepEqual([...seen].sort(), [...allowed].sort())
    assert.deepEqual(ALL.hostLog.filter(error => !String(error?.code ?? '').startsWith('update_check_')), [], 'only classified update-check failures may reach the host log')
    assert.deepEqual(ALL.consoleErrors, [], 'the client never logged an error')
  })
})
