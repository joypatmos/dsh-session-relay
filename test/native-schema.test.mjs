/**
 * The native schema (docs/PLAN.md §5) against the real `@deepseek-ai/schemastery`
 * — the validator the Loader and the config editor run. config.test.mjs can
 * only prove the declaration shape against a stub; this file proves the
 * declared schema does what it declares on the genuine implementation
 * (schemastery 3.19.0 / cosmokit 1.9.0 on DSH 0.2.2-rc.5).
 *
 * The optional peer is looked up from this package, from the global locations
 * Node searches for every `require`, and from the running installation
 * (`$DSH_INSTALL_DIR`, an Electron asar archive that plain node cannot read).
 * When it cannot be loaded the file skips and prints why: the schema is then
 * covered by config.test.mjs alone, and nothing here fails.
 *
 * `RELAY_REQUIRE_NATIVE_SCHEMA=1` reverses that for a run that installs the
 * peer on purpose — the `native-schema` job of `.github/workflows/ci.yml`
 * (`npm install --no-save @deepseek-ai/schemastery@3.19.0`): there a peer
 * that cannot be loaded is a failure, never a skip, so a broken install or a
 * moved package cannot pass as "not applicable". The main CI job keeps the
 * skip: it installs nothing.
 *
 * Three layers are pinned here, in the order a native save meets them:
 *
 * 1. `Config` — the plugin's own export when it has one (the schema the
 *    Loader validates the row config with), else the one `buildConfigSchema`
 *    builds from the loaded peer: defaults, volatile metadata, bounds.
 * 2. `validateAndMerge` — the `configEditor.edit` callback (§5.1): the
 *    semantic authority (§5.3), including `soft < hard < emergency`.
 * 3. Their agreement, which is what makes a native save stay live: what the
 *    callback returns is accepted by the schema (the Loader validates it again
 *    in `_commitVolatile`), and its values update the running references in
 *    place — no remount.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, dirname, join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

import * as entry from '../index.js'
import {
  LIMITS, buildConfigSchema, defaultConfig, isVolatileRef, sanitizeConfig, unwrapVolatile, validateAndMerge, validateConfig,
} from '../src/config.js'

const SCHEMA = '@deepseek-ai/schemastery'
const KEYS = Object.freeze(Object.keys(defaultConfig()))
const THRESHOLDS = Object.freeze(['softThresholdTokens', 'thresholdTokens', 'emergencyThresholdTokens'])
/** The write side of a cosmokit volatile reference (what the Loader's `updateVolatile` calls). */
const WRITE = Symbol.for('cosmokit.volatile.write')
/** A complete row config with one `path` rule; nothing on disk is read for it. */
const DEMO = Object.freeze({ ...defaultConfig(), workspaces: [{ id: 'demo', match: 'path', path: '/tmp/demo-workspace', label: 'Demo' }] })

/** schemastery's own error type, the same across ESM/CJS copies: the brand is a registered symbol. */
const isValidationError = error => error?.[Symbol.for('ValidationError')] === true

/** The only value of `RELAY_REQUIRE_NATIVE_SCHEMA` that makes the genuine implementation a requirement of this run. */
const requiredByEnv = value => value === '1'
const REQUIRED = requiredByEnv(process.env.RELAY_REQUIRE_NATIVE_SCHEMA)
/** How the `native-schema` job of the workflow installs the peer. */
const INSTALL = `npm install --no-save ${SCHEMA}@3.19.0`

/** The config as the plugin reads it: every field unwrapped from its reference. */
function plain(config) {
  return JSON.parse(JSON.stringify(Object.fromEntries(KEYS.map(key => [key, unwrapVolatile(config[key])]))))
}

const rules = count => Array.from({ length: count }, (_, index) => ({ id: `ws-${index}`, match: 'project-id', projectId: `project-${index}` }))
const candidates = count => Array.from({ length: count }, (_, index) => ({ provider: 'kimi', model: `k3-${index}` }))

/** Where a `require` may start from, nearest first. */
function anchors() {
  const list = [['this package', import.meta.url]]
  for (const dir of (process.env.NODE_PATH ?? '').split(delimiter).filter(Boolean)) {
    list.push([`NODE_PATH ${dir}`, pathToFileURL(join(dir, 'package.json')).href])
  }
  if (process.env.DSH_INSTALL_DIR) {
    // Node appends its global folders (`~/.node_modules`, `$NODE_PATH`,
    // `<prefix>/lib/node`) to every non-relative lookup, so each anchor
    // searches the global locations as well.
    const root = process.env.DSH_INSTALL_DIR
    list.push(['$DSH_INSTALL_DIR', pathToFileURL(join(root, 'package.json')).href])
    list.push(['$DSH_INSTALL_DIR/node_modules/@deepseek-ai/schemastery', pathToFileURL(join(root, 'node_modules', '@deepseek-ai', 'schemastery', 'package.json')).href])
  }
  return list
}

/**
 * Load the real schema peer the way index.js accepts it.
 * @returns {{ Schema: Function, file: string }|{ attempts: string[] }}
 */
function loadRealSchema() {
  const attempts = []
  for (const [label, anchor] of anchors()) {
    try {
      const require = createRequire(anchor)
      const file = require.resolve(SCHEMA)
      const loaded = require(SCHEMA)
      const Schema = typeof loaded === 'function' ? loaded : loaded?.default
      if (typeof Schema !== 'function' || typeof Schema.object !== 'function') {
        attempts.push(`${label}: ${file} does not export a schemastery constructor (schema-shape-unexpected)`)
        continue
      }
      return { Schema, file }
    } catch (error) {
      attempts.push(`${label}: ${error?.code ?? error?.message}`)
    }
  }
  return { attempts }
}

/**
 * What a run does when the real peer cannot be loaded: skip, with the reason
 * — or, when the run requires the genuine implementation, fail with it.
 * @param {string[]} attempts what was tried, as `loadRealSchema` reports it
 * @param {{ required?: boolean }} [options] defaults to the switch of this run
 * @returns {string} the reason to skip with
 */
function refuseUnavailable(attempts, { required = REQUIRED } = {}) {
  const count = attempts.length
  const reason = `real ${SCHEMA} is not loadable here (tried ${count} start location${count === 1 ? '' : 's'}: ${attempts.join('; ')})`
  if (required) {
    assert.fail(`${reason}. RELAY_REQUIRE_NATIVE_SCHEMA=1 makes the genuine implementation a requirement of this run, so this is a failure and not a skip: install it (${INSTALL})`)
  }
  return `${reason}. Without it the schema is covered by config.test.mjs alone, and nothing here fails`
}

test('the native schema on the real @deepseek-ai/schemastery', async (t) => {
  const real = loadRealSchema()
  if (real.Schema === undefined) {
    const archived = (process.env.DSH_INSTALL_DIR ?? '').includes('.asar')
    for (const attempt of real.attempts) t.diagnostic(`@deepseek-ai/schemastery not loadable from ${attempt}`)
    if (archived) t.diagnostic('$DSH_INSTALL_DIR is inside an Electron asar archive: the DSH runtime reads it, plain node cannot')
    return t.skip(refuseUnavailable(real.attempts))
  }

  const { Schema, file } = real
  let version = 'unknown version'
  try {
    version = `${JSON.parse(readFileSync(join(dirname(file), '..', 'package.json'), 'utf8')).version} at ${file}`
  } catch { /* the version is a courtesy, not an assertion */ }
  if (REQUIRED) t.diagnostic('RELAY_REQUIRE_NATIVE_SCHEMA=1: the genuine implementation is a requirement of this run, and it loaded')
  if (entry.Config !== undefined) t.diagnostic(`real ${SCHEMA} ${version}; Config is the plugin's own export`)
  else t.diagnostic(`real ${SCHEMA} ${version}; index.js exports no Config here (${entry.schemaStatus().reason}): the schema is built by buildConfigSchema()`)
  /** The schema under test: what cordis validates the row config with. */
  const Config = entry.Config ?? buildConfigSchema(Schema)

  await t.test('Config resolves an absent, an empty and a partial row config to the documented defaults', () => {
    const documented = JSON.parse(JSON.stringify(defaultConfig()))
    // `config:` with no value is `null` once the profile patch is parsed.
    for (const raw of [undefined, null, {}]) {
      const resolved = Config(raw)
      assert.deepEqual(Object.keys(resolved), [...KEYS], `${String(raw)}: one reference per configuration field`)
      assert.deepEqual(plain(resolved), documented, `${String(raw)}: the schema's defaults are the documented ones (§5.2)`)
    }
    const partial = plain(Config({ thresholdTokens: 200_000 }))
    assert.deepEqual([partial.thresholdTokens, partial.softThresholdTokens, partial.reviewers.candidates.length], [200_000, 430_000, 3], 'a sparse patch keeps every other default')
  })

  await t.test('every GUI-editable field is volatile, nothing nested is, and the values are cosmokit references', () => {
    assert.equal(Config.meta.volatile, undefined, 'the root itself is not a volatile field')
    assert.deepEqual(Object.keys(Config.dict), [...KEYS])
    for (const key of KEYS) assert.equal(Config.dict[key].meta.volatile, true, `${key}: the Loader commits it in place (§5.2)`)

    // A volatile field needs a fixed object path with no enclosing volatile
    // field (schemastery's own rule): below the top level nothing is marked.
    const marked = []
    const walk = (schema, path) => {
      for (const [name, child] of Object.entries(schema.dict ?? {})) {
        if (path.length > 0 && child.meta.volatile) marked.push([...path, name])
        walk(child, [...path, name])
      }
      if (schema.inner) {
        if (schema.inner.meta.volatile) marked.push([...path, '*'])
        walk(schema.inner, [...path, '*'])
      }
    }
    walk(Config, [])
    assert.deepEqual(marked, [], 'volatile lives on the top-level fields only')

    const resolved = Config({})
    for (const key of KEYS) {
      assert.equal(isVolatileRef(resolved[key]), true, `${key}: recognised by the plugin's own predicate`)
      assert.equal(WRITE in resolved[key], true, `${key}: cosmokit's reference protocol, which the Loader writes through`)
    }
    assert.equal(Object.isFrozen(resolved.workspaces.get()), true, 'an object snapshot is immutable')
    assert.equal(Object.isFrozen(resolved.reviewers.get().candidates[0]), true, '…all the way down')
    assert.equal(Config['~standard'].vendor, 'schemastery', 'a Standard Schema')

    // The serialised form (`{ uid, refs }`) carries the marks as well.
    const wire = JSON.parse(JSON.stringify(Config.toJSON()))
    const rebuilt = Schema(wire)
    for (const key of KEYS) assert.equal(rebuilt.dict[key].meta.volatile, true, `${key}: still volatile after toJSON()`)
  })

  await t.test('min / max / step / pattern / enum: the real schema refuses what §5.3 refuses, at the same field', () => {
    /** [path in the schema, the candidate, the semantic validator's field]. */
    const refused = [
      [['thresholdTokens'], { thresholdTokens: LIMITS.minTokens - LIMITS.stepTokens }, 'thresholdTokens'],
      [['thresholdTokens'], { thresholdTokens: LIMITS.maxTokens + LIMITS.stepTokens }, 'thresholdTokens'],
      [['thresholdTokens'], { thresholdTokens: 450_500 }, 'thresholdTokens'],
      [['emergencyThresholdTokens'], { emergencyThresholdTokens: LIMITS.maxEmergencyTokens + 1 }, 'emergencyThresholdTokens'],
      [['softThresholdTokens'], { softThresholdTokens: LIMITS.minTokens - LIMITS.stepTokens }, 'softThresholdTokens'],
      [['maxFailovers'], { maxFailovers: -1 }, 'maxFailovers'],
      [['maxFailovers'], { maxFailovers: LIMITS.maxFailovers + 1 }, 'maxFailovers'],
      [['maxFailovers'], { maxFailovers: 1.5 }, 'maxFailovers'],
      [['stats', 'retentionDays'], { stats: { retentionDays: LIMITS.minRetentionDays - 1 } }, 'stats.retentionDays'],
      [['stats', 'retentionDays'], { stats: { retentionDays: LIMITS.maxRetentionDays + 1 } }, 'stats.retentionDays'],
      [['stats', 'maxSessions'], { stats: { maxSessions: LIMITS.minMaxSessions - 1 } }, 'stats.maxSessions'],
      [['stats', 'maxSessions'], { stats: { maxSessions: LIMITS.maxMaxSessions + 1 } }, 'stats.maxSessions'],
      [['stats', 'rescanMinutes'], { stats: { rescanMinutes: LIMITS.maxRescanMinutes + 1 } }, 'stats.rescanMinutes'],
      [['ui', 'refreshMs'], { ui: { refreshMs: LIMITS.minRefreshMs - 1 } }, 'ui.refreshMs'],
      [['ui', 'refreshMs'], { ui: { refreshMs: LIMITS.maxRefreshMs + 1 } }, 'ui.refreshMs'],
      [['workspaces'], { workspaces: rules(LIMITS.maxWorkspaces + 1) }, 'workspaces'],
      [['reviewers', 'candidates'], { reviewers: { candidates: candidates(LIMITS.maxCandidates + 1) } }, 'reviewers.candidates'],
      [['reviewers', 'strategy'], { reviewers: { strategy: 'round-robin' } }, 'reviewers.strategy'],
      [['reviewers', 'effort'], { reviewers: { effort: 'ultra' } }, 'reviewers.effort'],
      [['enabled'], { enabled: 'yes' }, 'enabled'],
      [['workspaces', 0, 'match'], { workspaces: [{ match: 'glob', path: '/tmp/demo-workspace' }] }, 'workspaces[0].match'],
      [['workspaces', 0, 'id'], { workspaces: [{ id: 'bad id!', path: '/tmp/demo-workspace' }] }, 'workspaces[0].id'],
      [['policy', 'approvalSuffix'], { policy: { approvalSuffix: 'x'.repeat(33) } }, 'policy.approvalSuffix'],
      [['decision', 'enabled'], { decision: { enabled: 'yes' } }, 'decision.enabled'],
      [['decision', 'enforce'], { decision: { enforce: 1 } }, 'decision.enforce'],
      [['compaction', 'block'], { compaction: { block: 'yes' } }, 'compaction.block'],
    ]
    for (const [path, candidate, field] of refused) {
      assert.throws(() => Config(structuredClone(candidate)), (error) => {
        assert.equal(isValidationError(error), true, `${field}: a schemastery ValidationError`)
        assert.deepEqual(error.options.path, path, `${field}: the error names the field`)
        return true
      }, `${field}: the Loader-side schema refuses it`)
      assert.equal(validateConfig(structuredClone(candidate)).errors.some(issue => issue.field === field), true, `${field}: …and the semantic validator refuses it first, so the GUI gets a 400`)
    }
  })

  await t.test('soft < hard < emergency is enforced in the editor callback, before the editor is touched', () => {
    /** [the candidate, the field the refusal names]. The defaults are 430k / 450k / 480k. */
    const refused = [
      [{ softThresholdTokens: 450_000 }, 'softThresholdTokens'],
      [{ softThresholdTokens: 500_000 }, 'softThresholdTokens'],
      [{ thresholdTokens: 480_000 }, 'thresholdTokens'],
      [{ thresholdTokens: 490_000 }, 'thresholdTokens'],
    ]
    for (const [candidate, field] of refused) {
      assert.throws(() => validateAndMerge(DEMO, candidate), (error) => {
        assert.equal(error?.name, 'ConfigError')
        assert.equal(error.code, 'invalid_config', 'what POST /config answers with 400')
        assert.equal(field in error.details, true, `${JSON.stringify(candidate)} names ${field}`)
        return true
      }, `${JSON.stringify(candidate)}: refused by validateAndMerge`)
    }

    // Each of those values is in bounds on its own, so the Loader-side schema
    // has no word here; what reaches the plugin is repaired at startup.
    for (const [candidate] of refused) {
      const repaired = sanitizeConfig({ ...defaultConfig(), ...candidate })
      assert.equal(repaired.ok, true, `${JSON.stringify(candidate)}: the plugin still starts`)
      const [soft, hard, emergency] = THRESHOLDS.map(key => repaired.config[key])
      assert.equal(soft < hard && hard < emergency, true, `${JSON.stringify(candidate)}: …with the order restored`)
    }
  })

  await t.test('what the editor callback returns is accepted by the schema and updates the live references in place', () => {
    /** [the candidate, what it proves]. */
    const accepted = [
      [{ softThresholdTokens: 200_000, thresholdTokens: 250_000, emergencyThresholdTokens: 300_000 }, 'the three lines move together'],
      [{ maxFailovers: 0 }, 'a lower bound'], [{ maxFailovers: LIMITS.maxFailovers }, 'an upper bound'],
      [{ workspaces: [] }, 'no rule at all'],
      [{ reviewers: { effort: 'HIGH' } }, 'an effort in the wrong case'],
      [{ reviewers: { strategy: 'priority' } }, 'the other strategy'],
      [{ workspaces: [{ match: 'path', path: '/tmp/other' }] }, 'a rule without id or label'],
      [{ workspaces: [{ match: 'project-id', projectId: 'proj-1' }] }, 'a project rule'],
      [{ stats: { retentionDays: LIMITS.minRetentionDays, maxSessions: LIMITS.maxMaxSessions, rescanMinutes: 0, autoBackfill: false } }, 'the stats at their bounds'],
      [{ ui: { refreshMs: LIMITS.minRefreshMs } }, 'the shortest refresh'],
      [{ enabled: false }, 'the plugin switched off'],
      [{ policy: { approvalSuffix: '.review.json' } }, 'a policy field'],
      [{ decision: { enabled: false, enforce: false } }, 'the decision gate toggled off'],
      [{ compaction: { block: false } }, 'the no-compaction guard switched off'],
    ]
    for (const [candidate, proves] of accepted) {
      // The configEditor.edit callback of §5.1, on the entry's current raw config.
      const saved = validateAndMerge(DEMO, candidate)
      assert.equal(saved.ok, true, proves)
      const stored = JSON.parse(JSON.stringify(saved.config))
      assert.deepEqual(plain(Config(stored)), stored, `${proves}: the Loader re-validates exactly what the callback decided`)
    }
    assert.equal(validateAndMerge(DEMO, { reviewers: { effort: 'HIGH' } }).config.reviewers.effort, 'high', '…normalised on the way out')

    // A native save end to end on the genuine references: cordis hands
    // apply() the resolved row config, the editor commits the candidate.
    const live = Config(DEMO)
    const saved = validateAndMerge(plain(live), { softThresholdTokens: 200_000, thresholdTokens: 250_000, emergencyThresholdTokens: 300_000 })
    const candidate = Config(JSON.parse(JSON.stringify(saved.config))) // Loader: fiber.resolveConfig(raw)
    for (const key of KEYS) live[key][WRITE](candidate[key].get()) // Loader: updateVolatile(ref, source)
    assert.deepEqual(THRESHOLDS.map(key => live[key].get()), [200_000, 250_000, 300_000], 'the running references read the new values')
    assert.equal(isVolatileRef(live.thresholdTokens), true, 'the same reference objects, still recognised: no remount')
  })

  // Reported, not asserted: schemastery 3.19.0 skips an array's `min` when
  // the element schema has a default, so the Loader alone admits an empty
  // reviewer list — and, as shown above, any out-of-order thresholds. The
  // semantic validator is the authority for both; their safety nets hold
  // whichever way the Loader-side schema evolves.
  const loaderAdmits = (candidate) => {
    try {
      Config(candidate)
      return true
    } catch {
      return false
    }
  }
  const emptyList = { reviewers: { candidates: [] } }
  t.diagnostic(`Loader-side schema ${loaderAdmits({ softThresholdTokens: 500_000 }) ? 'admits' : 'refuses'} soft >= hard, ${loaderAdmits(emptyList) ? 'admits' : 'refuses'} an empty reviewer list`)

  await t.test('an empty reviewer list is refused before the editor, and restored for a hand-written row', () => {
    assert.throws(() => validateAndMerge(DEMO, emptyList), (error) => error?.name === 'ConfigError' && error.code === 'invalid_config', 'validateAndMerge refuses it: POST /config answers 400')
    const repaired = sanitizeConfig({ ...defaultConfig(), ...emptyList })
    assert.equal(repaired.ok, true)
    assert.deepEqual(repaired.config.reviewers.candidates, JSON.parse(JSON.stringify(defaultConfig().reviewers.candidates)), 'the default candidates are back at startup')
  })

  await t.test('an unknown fullAccess is kept by the real schema but sanitized before any guard reads it', () => {
    const raw = {
      ...defaultConfig(),
      fullAccess: true,
      workspaces: [{ id: 'demo', match: 'path', path: '/tmp/demo-workspace', label: 'Demo', fullAccess: true }],
    }
    // Layer 1: the real schemastery does not strip unknown keys, so a profile
    // patch can carry the field into the resolved config. The security claim
    // must not rest on the schema dropping it.
    const resolved = Config(raw)
    assert.equal(resolved.fullAccess, true, 'schemastery keeps the unknown top-level key')
    assert.equal(resolved.workspaces.get()[0].fullAccess, true, '…and the unknown key on a rule')
    // Layer 2: the mounted plugin sanitizes before any guard reads the config.
    const clean = sanitizeConfig(raw)
    assert.equal(clean.ok, true)
    assert.equal('fullAccess' in clean.config, false, 'the mounted config has no top-level flag')
    assert.equal('fullAccess' in clean.config.workspaces[0], false, 'the mounted config has no per-rule flag')
    assert.deepEqual(
      clean.warnings.filter(issue => issue.field.endsWith('fullAccess')).map(issue => issue.code).sort(),
      ['unknown_field', 'unknown_field'],
      'both leftovers are reported as unknown fields',
    )
    // The HTTP path drops it in the semantic validator, before the editor.
    const merged = validateAndMerge(DEMO, { fullAccess: true, workspaces: [{ ...DEMO.workspaces[0], fullAccess: true }] })
    assert.equal('fullAccess' in merged.config, false)
    assert.equal('fullAccess' in merged.config.workspaces[0], false)
  })
})

test('RELAY_REQUIRE_NATIVE_SCHEMA=1: a peer that cannot be loaded fails the run instead of skipping it', () => {
  const attempts = ['this package: MODULE_NOT_FOUND', '$DSH_INSTALL_DIR: ENOTDIR']
  // The default of every run: a skip that says what was tried.
  assert.match(refuseUnavailable(attempts, { required: false }), /^real @deepseek-ai\/schemastery is not loadable here \(tried 2 start locations: this package: MODULE_NOT_FOUND; \$DSH_INSTALL_DIR: ENOTDIR\)\. Without it the schema is covered by config\.test\.mjs alone, and nothing here fails$/)
  // The CI job that installs the peer: the same findings, as a failure.
  assert.throws(() => refuseUnavailable(attempts, { required: true }), (error) => {
    assert.equal(error?.name, 'AssertionError')
    for (const needle of ['is not loadable here', 'MODULE_NOT_FOUND', 'ENOTDIR', 'RELAY_REQUIRE_NATIVE_SCHEMA=1', 'npm install --no-save @deepseek-ai/schemastery@3.19.0', 'a failure and not a skip']) {
      assert.equal(error.message.includes(needle), true, `the failure names: ${needle}`)
    }
    return true
  })
  // A single start location reads as one.
  assert.match(refuseUnavailable(['this package: MODULE_NOT_FOUND'], { required: false }), /tried 1 start location: this package: MODULE_NOT_FOUND\)/)
  // The switch is exactly "1": nothing else turns the requirement on.
  assert.deepEqual(['1', '0', 'true', 'yes', '', undefined].map(requiredByEnv), [true, false, false, false, false, false])
  assert.equal(REQUIRED, requiredByEnv(process.env.RELAY_REQUIRE_NATIVE_SCHEMA), 'read once, from the environment of this run')
})
