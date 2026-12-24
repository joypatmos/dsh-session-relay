/**
 * Configuration model: defaults, every semantic rule, merge/repair, the file
 * fallback store and the native config-editor write path.
 */

import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { mount } from '../index.js'
import {
  CONFIG_VERSION, ConfigError, FileConfigStore, LIMITS, buildConfigSchema, defaultConfig, mergeConfig, sanitizeConfig,
  validateAndMerge, validateConfig,
} from '../src/config.js'
import { fakeEditor, makeCtx, tempHome, volatileRefs } from './helpers.mjs'

const codes = result => result.errors.map(issue => `${issue.field}:${issue.code}`)

test('defaults match the documented v0.2.0 values', () => {
  const config = defaultConfig()
  assert.equal(config.enabled, true)
  assert.deepEqual(config.workspaces, [], 'no workspace is monitored until the user adds a rule')
  assert.equal(config.thresholdTokens, 450_000)
  assert.equal(config.softThresholdTokens, 430_000)
  assert.equal(config.emergencyThresholdTokens, 480_000)
  assert.equal(config.injectOnThreshold, true)
  assert.equal(config.autoFullAccess, true)
  assert.equal(config.autoFailover, true)
  assert.equal(config.maxFailovers, 2)
  assert.equal(config.excludeSubagents, true)
  assert.deepEqual(config.reviewers, {
    strategy: 'first-available',
    effort: 'high',
    enforce: true,
    candidates: [
      { id: 'kimi-a/k3.1-pro', provider: 'kimi-a', model: 'k3.1-pro', label: 'Kimi A · K3.1 Pro', enabled: true },
      { id: 'kimi-b/k3.1-pro', provider: 'kimi-b', model: 'k3.1-pro', label: 'Kimi B · K3.1 Pro', enabled: true },
      { id: 'kimi-c/k3.1-pro', provider: 'kimi-c', model: 'k3.1-pro', label: 'Kimi C · K3.1 Pro', enabled: true },
    ],
  })
  assert.equal(config.lead.strategy, 'inherit')
  assert.deepEqual(config.lead.candidates.map(candidate => `${candidate.provider}/${candidate.model}@${candidate.effort}`), [
    'ollama/deepseek-v4.1-flash:1017@high', 'ollama-b/deepseek-v4.1-flash:1017@high', 'deepseek-account/deepseek-flash@max',
  ])
  assert.equal(config.worker.enabled, true)
  assert.deepEqual(config.worker.candidates.map(candidate => `${candidate.provider}/${candidate.model}`), [
    '智谱-glm-a/glm-5.4', '智谱-glm-b/glm-5.4',
  ])
  assert.deepEqual(config.decision, { enabled: true, enforce: true })
  assert.deepEqual(config.stats, { retentionDays: 180, maxSessions: 2_000, rescanMinutes: 5, autoBackfill: true })
  assert.deepEqual(config.ui, { refreshMs: 15_000 })
  // Every call returns a fresh object: callers may never share defaults.
  assert.notEqual(config, defaultConfig())
  assert.notEqual(config.reviewers.candidates, defaultConfig().reviewers.candidates)
})

test('an empty input validates to the complete defaults', () => {
  const result = validateConfig({})
  assert.equal(result.ok, true)
  assert.deepEqual(result.config, defaultConfig())
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.warnings, [])
})

test('thresholds: integer, range, step and ordering rules', () => {
  assert.deepEqual(codes(validateConfig({ thresholdTokens: 450_000.5, softThresholdTokens: '430000', emergencyThresholdTokens: 1_048_577 })), [
'softThresholdTokens:not_integer', 'thresholdTokens:not_integer', 'emergencyThresholdTokens:out_of_range',
  ])
  assert.deepEqual(codes(validateConfig({ thresholdTokens: 9_000 })), ['thresholdTokens:out_of_range'])
  assert.deepEqual(codes(validateConfig({ thresholdTokens: 1_001_000 })), ['thresholdTokens:out_of_range'])
  assert.deepEqual(codes(validateConfig({ thresholdTokens: 450_500 })), ['thresholdTokens:step'])
  // soft >= hard and hard >= emergency are cross-field errors.
  assert.deepEqual(codes(validateConfig({ softThresholdTokens: 460_000 })), ['softThresholdTokens:soft_not_below_hard'])
  assert.deepEqual(codes(validateConfig({ thresholdTokens: 490_000 })), ['thresholdTokens:hard_not_below_emergency'])
  assert.deepEqual(codes(validateConfig({ softThresholdTokens: 190_000, thresholdTokens: 200_000, emergencyThresholdTokens: 240_000 })), [])
  const triple = validateConfig({ softThresholdTokens: 180_000, thresholdTokens: 200_000, emergencyThresholdTokens: 240_000 })
  assert.equal(triple.ok, true)
  assert.equal(triple.config.thresholdTokens, 200_000)
})

test('booleans, maxFailovers, stats and ui bounds', () => {
  assert.deepEqual(codes(validateConfig({ enabled: 'yes', injectOnThreshold: 1 })), ['enabled:not_boolean', 'injectOnThreshold:not_boolean'])
  assert.deepEqual(codes(validateConfig({ maxFailovers: 6 })), ['maxFailovers:out_of_range'])
  assert.deepEqual(codes(validateConfig({ maxFailovers: -1 })), ['maxFailovers:out_of_range'])
  assert.equal(validateConfig({ maxFailovers: 0 }).config.maxFailovers, 0)
  assert.deepEqual(codes(validateConfig({ stats: { retentionDays: 6, maxSessions: 99, rescanMinutes: 1_441, autoBackfill: 'no' } })), [
    'stats.retentionDays:out_of_range', 'stats.maxSessions:out_of_range', 'stats.rescanMinutes:out_of_range', 'stats.autoBackfill:not_boolean',
  ])
  assert.deepEqual(codes(validateConfig({ stats: 'daily' })), ['stats:invalid_type'])
  assert.deepEqual(codes(validateConfig({ ui: { refreshMs: 4_999 } })), ['ui.refreshMs:out_of_range'])
  assert.deepEqual(codes(validateConfig({ ui: { refreshMs: 300_001 } })), ['ui.refreshMs:out_of_range'])
  assert.equal(validateConfig({ ui: { refreshMs: 60_000 } }).config.ui.refreshMs, 60_000)
})

test('workspace rules: kind, absolute unique paths, project ids, labels, generated ids', () => {
  assert.deepEqual(codes(validateConfig({ workspaces: 'x' })), ['workspaces:not_array'])
  assert.deepEqual(codes(validateConfig({ workspaces: Array.from({ length: LIMITS.maxWorkspaces + 1 }, (_, index) => ({ path: `/srv/p${index}` })) })), ['workspaces:too_many'])
  assert.deepEqual(codes(validateConfig({ workspaces: [{ match: 'glob', path: '/srv/a' }] })), ['workspaces[0].match:enum'])
  assert.deepEqual(codes(validateConfig({ workspaces: [{ path: 'relative/dir' }] })), ['workspaces[0].path:not_absolute'])
  assert.deepEqual(codes(validateConfig({ workspaces: [{ path: '/srv/a' }, { path: '/srv/a/../a/' }] })), ['workspaces[1].path:duplicate'])
  assert.deepEqual(codes(validateConfig({ workspaces: [{ match: 'project-id', projectId: 'bad id!' }] })), ['workspaces[0].projectId:pattern'])
  assert.deepEqual(codes(validateConfig({ workspaces: [{ match: 'project-id', projectId: 'demo' }, { match: 'project-id', projectId: 'demo' }] })), ['workspaces[1].projectId:duplicate'])
  assert.deepEqual(codes(validateConfig({ workspaces: [{ path: '/srv/a', label: 'x'.repeat(81) }] })), ['workspaces[0].label:too_long'])
  const result = validateConfig({ workspaces: [{ path: '/srv/a/' }, { match: 'project-id', projectId: 'demo' }] })
  assert.equal(result.ok, true)
  const [first, second] = result.config.workspaces
  assert.equal(first.path, '/srv/a', 'path is normalized')
  assert.equal(first.label, 'a', 'path rules default their label to the basename')
  assert.match(first.id, /^ws-[0-9a-f]{12}$/, 'missing ids are generated')
  assert.equal(second.label, 'demo')
  assert.equal(second.path, undefined)
  assert.notEqual(first.id, validateConfig({ workspaces: [{ path: '/srv/a' }, { path: '/srv/b' }] }).config.workspaces[1].id, 'generated ids are unique inside one validation')
  // A kept id must stay unique.
  assert.deepEqual(codes(validateConfig({ workspaces: [{ path: '/srv/a', id: 'same' }, { path: '/srv/b', id: 'same' }] })), ['workspaces[1].id:duplicate'])
  // An empty list is valid: nothing is monitored.
  assert.deepEqual(validateConfig({ workspaces: [] }).config.workspaces, [])
})

test('reviewer candidates: count, provider/model pattern, unique ids, at least one enabled', () => {
  const many = Array.from({ length: LIMITS.maxCandidates + 1 }, (_, index) => ({ provider: 'p', model: `m${index}` }))
  assert.deepEqual(codes(validateConfig({ reviewers: { candidates: many } })), ['reviewers.candidates:count'])
  assert.deepEqual(codes(validateConfig({ reviewers: { candidates: [] } })), ['reviewers.candidates:count'])
  assert.deepEqual(codes(validateConfig({ reviewers: { candidates: [{ provider: 'kimi a', model: 'k3.1-pro' }] } })), ['reviewers.candidates[0].provider:pattern'])
  assert.deepEqual(codes(validateConfig({ reviewers: { candidates: [{ provider: 'kimi-a', model: 'bad model' }] } })), ['reviewers.candidates[0].model:pattern'])
  assert.deepEqual(codes(validateConfig({ reviewers: { candidates: [{ provider: 'a', model: 'm', id: 'x' }, { provider: 'b', model: 'm', id: 'x' }] } })), ['reviewers.candidates[1].id:duplicate'])
  assert.deepEqual(codes(validateConfig({ reviewers: { candidates: [{ provider: 'kimi-a', model: 'k3.1-pro', enabled: false }] } })), ['reviewers.candidates:none_enabled'])
  const result = validateConfig({ reviewers: { candidates: [{ provider: 'kimi-b', model: 'k3.1-pro' }, { provider: 'kimi-c', model: 'k3.1-pro', enabled: false }] } })
  assert.equal(result.ok, true)
  assert.deepEqual(result.config.reviewers.candidates, [
    { id: 'kimi-b/k3.1-pro', provider: 'kimi-b', model: 'k3.1-pro', label: 'kimi-b / k3.1-pro', enabled: true },
    { id: 'kimi-c/k3.1-pro', provider: 'kimi-c', model: 'k3.1-pro', label: 'kimi-c / k3.1-pro', enabled: false },
  ])
})

test('reviewer strategy and effort are enums; effort is case-normalized', () => {
  assert.deepEqual(codes(validateConfig({ reviewers: { strategy: 'round-robin' } })), ['reviewers.strategy:enum'])
  assert.deepEqual(codes(validateConfig({ reviewers: { effort: 'ultra' } })), ['reviewers.effort:enum'])
  assert.deepEqual(codes(validateConfig({ reviewers: { strategy: 'lottery', effort: 5 } })), ['reviewers.strategy:enum', 'reviewers.effort:enum'])
  assert.equal(validateConfig({ reviewers: { effort: ' MAX ' } }).config.reviewers.effort, 'max')
  assert.equal(validateConfig({ reviewers: { strategy: 'priority' } }).config.reviewers.strategy, 'priority')
})

test('reviewer enforce: on by default, a strict boolean, kept with and without a candidate list', () => {
  assert.equal(validateConfig({}).config.reviewers.enforce, true)
  assert.equal(validateConfig({ reviewers: { enforce: false } }).config.reviewers.enforce, false, 'strategy/effort-only patch keeps the default candidates and the flag')
  const withCandidates = validateConfig({ reviewers: { enforce: false, candidates: [{ provider: 'ollama', model: 'deepseek-v4.1-flash:1214' }] } })
  assert.equal(withCandidates.ok, true)
  assert.equal(withCandidates.config.reviewers.enforce, false)
  assert.deepEqual(codes(validateConfig({ reviewers: { enforce: 'yes' } })), ['reviewers.enforce:not_boolean'])
  assert.deepEqual(codes(validateConfig({ reviewers: { enforce: 1 } })), ['reviewers.enforce:not_boolean'])
})

test('lead: strategy enum, per-route effort, CJK provider ids, at least one enabled', () => {
  assert.deepEqual(codes(validateConfig({ lead: { strategy: 'lottery' } })), ['lead.strategy:enum'])
  assert.deepEqual(codes(validateConfig({ lead: { candidates: [] } })), ['lead.candidates:count'])
  assert.deepEqual(codes(validateConfig({ lead: { candidates: [{ provider: 'p', model: 'm', effort: 'ultra' }] } })), ['lead.candidates[0].effort:enum'])
  assert.deepEqual(codes(validateConfig({ lead: { candidates: [{ provider: 'bad provider', model: 'm' }] } })), ['lead.candidates[0].provider:pattern'])
  assert.deepEqual(codes(validateConfig({ lead: { candidates: [{ provider: 'p', model: 'm', enabled: false }] } })), ['lead.candidates:none_enabled'])
  const cjk = validateConfig({ lead: { strategy: 'lock', candidates: [{ provider: '智谱-glm-a', model: 'glm-5.4' }] } })
  assert.equal(cjk.ok, true)
  assert.equal(cjk.config.lead.candidates[0].effort, 'high', 'a missing effort defaults to high')
  assert.equal(cjk.config.lead.candidates[0].label, '智谱-glm-a / glm-5.4')
  assert.equal(validateConfig({ lead: { candidates: [{ provider: 'p', model: 'm', effort: ' MAX ' }] } }).config.lead.candidates[0].effort, 'max')
})

test('worker: one effort for the list, candidates validated like reviewers', () => {
  assert.deepEqual(codes(validateConfig({ worker: { enabled: 'yes' } })), ['worker.enabled:not_boolean'])
  assert.deepEqual(codes(validateConfig({ worker: { effort: 'ultra' } })), ['worker.effort:enum'])
  assert.deepEqual(
    validateConfig({ worker: { candidates: [{ provider: 'p', model: 'm', effort: 'max' }] } }).warnings.map(issue => `${issue.field}:${issue.code}`),
    ['worker.candidates[0].effort:unknown_field'],
  )
  assert.deepEqual(codes(validateConfig({ worker: { candidates: [] } })), ['worker.candidates:count'])
  const disabled = validateConfig({ worker: { enabled: false, effort: 'max', candidates: [{ provider: 'p', model: 'm' }] } })
  assert.equal(disabled.ok, true)
  assert.equal(disabled.config.worker.enabled, false)
  assert.equal(disabled.config.worker.candidates[0].provider, 'p')
})

test('policy strings and the approval suffix', () => {
  assert.deepEqual(codes(validateConfig({ policy: { policyPath: '', bootstrapMarker: '', approvalSuffix: 'json' } })), [
    'policy.policyPath:too_short', 'policy.bootstrapMarker:too_short', 'policy.approvalSuffix:pattern',
  ])
  assert.equal(validateConfig({ policy: { approvalSuffix: '.ok.json' } }).config.policy.approvalSuffix, '.ok.json')
})

test('unknown fields are dropped with a warning at every depth', () => {
  const result = validateConfig({
    bogus: 1,
    reviewers: { nonsense: true, candidates: [{ provider: 'kimi-a', model: 'k3.1-pro', extra: 'x' }] },
    policy: { typo: 1 },
    decision: { typo: 1 },
    stats: { later: 1 },
    ui: { colour: 'red' },
    workspaces: [{ path: '/srv/a', colour: 'red' }],
  })
  assert.equal(result.ok, true)
  assert.equal('bogus' in result.config, false)
  assert.equal('nonsense' in result.config.reviewers, false)
  assert.equal('extra' in result.config.reviewers.candidates[0], false)
  const fields = result.warnings.map(issue => issue.field)
  for (const field of ['bogus', 'reviewers.nonsense', 'reviewers.candidates[0].extra', 'policy.typo', 'decision.typo', 'stats.later', 'ui.colour', 'workspaces[0].colour']) {
    assert.ok(fields.includes(field), `warning for ${field}`)
  }
  assert.ok(result.warnings.every(issue => issue.code === 'unknown_field'))
})

test('fullAccess is not a config field: the HTTP write path drops it and cannot arm a lift', () => {
  const rule = { id: 'demo', match: 'path', path: '/srv/a', label: 'Demo' }
  for (const fullAccess of [true, false, 'true', 1, 0, null, {}, []]) {
    const result = validateConfig({ workspaces: [{ ...rule, fullAccess }] })
    assert.equal(result.ok, true, `${JSON.stringify(fullAccess)}: an unknown field is a warning, not a way to fail closed`)
    assert.deepEqual(result.config.workspaces, [rule], 'the stored rule never carries a fullAccess flag')
    assert.ok(
      result.warnings.some(issue => issue.field === 'workspaces[0].fullAccess' && issue.code === 'unknown_field'),
      `${JSON.stringify(fullAccess)}: the dropped field is reported`,
    )
  }
  const merged = validateAndMerge({}, { workspaces: [{ ...rule, fullAccess: true }] })
  assert.deepEqual(merged.config.workspaces, [rule], 'a POST /config body cannot persist the flag')
  assert.ok(merged.warnings.some(issue => issue.field === 'workspaces[0].fullAccess' && issue.code === 'unknown_field'))

  // The native schema does not declare it either. A real schemastery keeps
  // unknown keys, so a profile patch can carry `fullAccess` into the resolved
  // config; the mounted plugin drops it in `sanitizeConfig` before any guard
  // reads the config, so it still grants nothing (pinned against the genuine
  // implementation in test/native-schema.test.mjs).
  const seen = new Map()
  const node = (name) => {
    const api = {}
    for (const method of ['default', 'volatile', 'description', 'pattern', 'min', 'max', 'step']) {
      api[method] = () => api
    }
    return api
  }
  const Schema = {
    string: () => node('string'),
    number: () => node('number'),
    boolean: () => node('boolean'),
    union: () => node('union'),
    array: () => node('array'),
    object: (dict) => {
      for (const key of Object.keys(dict)) seen.set(key, true)
      return node('object')
    },
  }
  buildConfigSchema(Schema)
  assert.equal(seen.has('fullAccess'), false, 'no schema property can carry the flag')
})

test('a non-object configuration is rejected', () => {
  for (const value of [null, undefined, 42, 'x', []]) {
    const result = validateConfig(value)
    assert.equal(result.ok, false)
    assert.equal(result.errors[0].code, 'invalid_type')
    assert.deepEqual(result.config, defaultConfig(), 'the defaults are always returned')
  }
})

test('validateAndMerge overlays a candidate onto the persisted raw config', () => {
  const current = { ...defaultConfig(), thresholdTokens: 300_000, softThresholdTokens: 290_000, maxFailovers: 1 }
  const result = validateAndMerge(current, { ui: { refreshMs: 30_000 } })
  assert.equal(result.config.maxFailovers, 1, 'untouched fields keep their value')
  assert.equal(result.config.ui.refreshMs, 30_000)
  const partial = validateAndMerge({}, { reviewers: { effort: 'low' } })
  assert.equal(partial.config.reviewers.effort, 'low')
  assert.equal(partial.config.reviewers.candidates.length, 3, 'a partial nested block keeps the other defaults')
  assert.throws(() => validateAndMerge({}, { maxFailovers: 9 }), (error) => error instanceof ConfigError && error.code === 'invalid_config')
  assert.throws(() => validateAndMerge({}, null), (error) => error.code === 'invalid_config' && error.status === undefined)
})

test('mergeConfig is one level deep and reports unknown keys', () => {
  const warnings = []
  const merged = mergeConfig(defaultConfig(), { reviewers: { effort: 'max' }, workspaces: [], nope: 1 }, { warn: (field, code) => warnings.push(`${field}:${code}`) })
  assert.equal(merged.reviewers.effort, 'max')
  assert.equal(merged.reviewers.strategy, 'first-available')
  assert.deepEqual(merged.workspaces, [])
  assert.deepEqual(warnings, ['nope:unknown_field'])
})

test('sanitizeConfig repairs hand-written values and keeps valid ones', () => {
  const repaired = sanitizeConfig({ thresholdTokens: 300_000, enabled: 'maybe', bogus: true, reviewers: { effort: 'LOW' } })
  assert.equal(repaired.config.enabled, true, 'an invalid boolean falls back to the default')
  assert.equal(repaired.config.thresholdTokens, 300_000, 'a valid hard line is kept')
  assert.equal(repaired.config.softThresholdTokens, 299_000, 'the soft line moves one step below the hard line')
  assert.equal(repaired.config.emergencyThresholdTokens, 480_000)
  assert.equal(repaired.config.reviewers.effort, 'low')
  assert.deepEqual(repaired.config.workspaces, defaultConfig().workspaces)
  assert.ok(repaired.warnings.some(issue => issue.field === 'bogus' && issue.code === 'unknown_field'))
  assert.deepEqual(sanitizeConfig(null).config, defaultConfig())
  assert.deepEqual(sanitizeConfig('garbage').config, defaultConfig())
  const clamped = sanitizeConfig({ thresholdTokens: 480_000 })
  assert.equal(clamped.config.emergencyThresholdTokens, 481_000, 'the emergency line moves one step above the hard line')
  const broken = sanitizeConfig({ thresholdTokens: 12_345, workspaces: [{ path: 'relative' }], reviewers: 'x' })
  assert.deepEqual(broken.config, defaultConfig(), 'unusable groups fall back to their defaults')
})

test('file mode: atomic save, reload by a new instance, reset keeps the version', () => {
  const home = tempHome('config-file')
  const store = new FileConfigStore(join(home, 'session-relay'))
  assert.equal(store.exists(), false)
  assert.equal(store.load(), null)
  const config = validateConfig({ ...defaultConfig(), thresholdTokens: 200_000, softThresholdTokens: 180_000, emergencyThresholdTokens: 240_000 }).config
  store.save(config, CONFIG_VERSION)
  const stat = statSync(store.path)
  assert.equal(stat.mode & 0o777, 0o600, 'config.json is owner-only')
  assert.equal(statSync(join(home, 'session-relay')).mode & 0o777, 0o700, 'the data directory is owner-only')
  assert.deepEqual(readdirSync(join(home, 'session-relay')), ['config.json'], 'no temp file is left behind')
  // A brand-new instance reads the same values back.
  const reloaded = new FileConfigStore(join(home, 'session-relay')).load()
  assert.equal(reloaded.version, CONFIG_VERSION)
  assert.deepEqual(reloaded.config, config)
  assert.equal(reloaded.config.thresholdTokens, 200_000)
  // Reset restores the defaults and preserves the version.
  const first = defaultConfig()
  first.stats.retentionDays = 30
  store.reset(first)
  const afterReset = new FileConfigStore(join(home, 'session-relay')).load()
  assert.equal(afterReset.version, CONFIG_VERSION)
  assert.equal(afterReset.config.stats.retentionDays, 30)
  assert.deepEqual(readdirSync(join(home, 'session-relay')), ['config.json'])
})

test('an explicit workspace rule survives the 0.3.1 empty default across save and reload', () => {
  const rule = { id: 'legacy-project', match: 'project-id', projectId: 'demo-project', label: 'demo-project' }
  const saved = validateAndMerge(defaultConfig(), { workspaces: [rule] })
  assert.equal(saved.ok, true)
  assert.deepEqual(saved.config.workspaces, [rule])
  const home = tempHome('config-migration')
  const store = new FileConfigStore(join(home, 'session-relay'))
  store.save(saved.config, CONFIG_VERSION)
  const reloaded = new FileConfigStore(join(home, 'session-relay')).load()
  assert.deepEqual(reloaded.config.workspaces, [rule], 'the new empty default never replaces an explicit rule')
  assert.deepEqual(validateAndMerge(defaultConfig(), reloaded.config).config.workspaces, [rule])
})

test('file mode: an unreadable config.json is moved aside, not trusted', () => {
  const home = tempHome('config-broken')
  const store = new FileConfigStore(join(home, 'session-relay'))
  store.save(defaultConfig())
  writeFileSync(store.path, '{ not json')
  const loaded = store.load()
  assert.equal(loaded.config, null)
  assert.equal(loaded.warnings[0].code, 'config_unreadable')
  assert.equal(store.exists(), false)
  const aside = readdirSync(join(home, 'session-relay')).find(name => name.includes('broken-'))
  assert.ok(aside, 'the damaged file is kept for forensics')
})

test('file mode through the plugin: an invalid POST leaves config.json unchanged', async () => {
  const home = tempHome('config-plugin-file')
  const first = mount(makeCtx().ctx, {}, { home, schemaAvailable: false })
  assert.equal(first.persistence().mode, 'file')
  const saved = await first.saveConfig({ thresholdTokens: 200_000, softThresholdTokens: 180_000, emergencyThresholdTokens: 240_000 })
  assert.equal(saved.ok, true)
  assert.equal(saved.persistence.mode, 'file')
  assert.equal(saved.config.thresholdTokens, 200_000)
  assert.equal(first.get().thresholdTokens, 200_000, 'the new value is live immediately')
  const path = join(home, 'session-relay', 'config.json')
  const before = readFileSync(path, 'utf8')
  await assert.rejects(
    first.saveConfig({ softThresholdTokens: 210_000 }),
    (error) => error.code === 'invalid_config' && Object.keys(error.details).includes('softThresholdTokens'),
  )
  assert.equal(readFileSync(path, 'utf8'), before, 'a rejected write never touches the file')
  assert.equal(first.get().thresholdTokens, 200_000, 'the live configuration is unchanged')
  first.dispose()
  // A new plugin instance in the same home starts from the saved file.
  const second = mount(makeCtx().ctx, {}, { home, schemaAvailable: false })
  assert.equal(second.get().thresholdTokens, 200_000)
  assert.equal(second.get().softThresholdTokens, 180_000)
  assert.equal(second.get().emergencyThresholdTokens, 240_000)
  const reset = await second.resetConfig()
  assert.equal(reset.ok, true)
  assert.equal(second.get().thresholdTokens, 450_000)
  second.dispose()
})

test('file mode: a cordis row config seeds the file fallback until the first save', () => {
  const home = tempHome('config-row')
  const plugin = mount(makeCtx().ctx, { thresholdTokens: 300_000, softThresholdTokens: 290_000 }, { home, schemaAvailable: false })
  assert.equal(plugin.get().thresholdTokens, 300_000)
  assert.equal(new FileConfigStore(join(home, 'session-relay')).exists(), false, 'nothing is written at startup')
  plugin.dispose()
})

test('native mode: the config editor receives a validated full config and commits volatile values', async () => {
  const home = tempHome('config-native')
  const refs = volatileRefs(defaultConfig())
  const entry = { options: { id: 'session-relay', name: '@joypatmos/dsh-session-relay', config: {} } }
  const editor = fakeEditor({ volatile: refs })
  const made = makeCtx({ entry, editor })
  const plugin = mount(made.ctx, refs.refs, { home, schemaAvailable: true })
  assert.deepEqual(plugin.persistence(), { mode: 'native', reason: 'schema+config-editor', schemaAvailable: true })
  assert.equal(plugin.get().thresholdTokens, 450_000)
  const saved = await plugin.saveConfig({ thresholdTokens: 200_000, softThresholdTokens: 180_000, emergencyThresholdTokens: 240_000 })
  assert.equal(saved.ok, true)
  assert.equal(saved.persistence.mode, 'native')
  assert.equal(editor.edits.length, 1)
  assert.equal(editor.edits[0].next.thresholdTokens, 200_000)
  assert.equal(plugin.get().thresholdTokens, 200_000, 'the volatile reference was committed without a remount')
  assert.equal(new FileConfigStore(join(home, 'session-relay')).exists(), false, 'native mode never writes the fallback file')
  // A rejected candidate never reaches the editor.
  await assert.rejects(plugin.saveConfig({ softThresholdTokens: 500_000 }), (error) => error.code === 'invalid_config')
  assert.equal(editor.edits.length, 1)
  assert.equal(plugin.get().thresholdTokens, 200_000)
  plugin.dispose()
})

test('native mode: an editor refusal is reported and the live configuration is unchanged', async () => {
  const home = tempHome('config-native-reject')
  const refs = volatileRefs(defaultConfig())
  const entry = { options: { id: 'session-relay', config: {} } }
  const refusal = Object.assign(new Error('Configuration for "session-relay" is overridden by a home patch or command-line overlay'), { code: 'override' })
  const editor = fakeEditor({ reject: refusal })
  const plugin = mount(makeCtx({ entry, editor }).ctx, refs.refs, { home, schemaAvailable: true })
  await assert.rejects(plugin.saveConfig({ thresholdTokens: 300_000, softThresholdTokens: 290_000 }), (error) => error === refusal, 'the editor error is passed through')
  assert.equal(plugin.get().thresholdTokens, 450_000)
  plugin.dispose()
})

test('native mode falls back to file when the editor or the loader entry is missing', async () => {
  const home = tempHome('config-native-missing')
  const refs = volatileRefs(defaultConfig())
  const noEditor = mount(makeCtx().ctx, refs.refs, { home, schemaAvailable: true })
  assert.equal(noEditor.persistence().mode, 'file')
  assert.equal(noEditor.persistence().reason, 'config-editor-unavailable')
  noEditor.dispose()
  const editor = fakeEditor()
  const noEntry = mount(makeCtx({ editor }).ctx, refs.refs, { home, schemaAvailable: true })
  assert.equal(noEntry.persistence().reason, 'no-loader-entry')
  await noEntry.saveConfig({ thresholdTokens: 300_000, softThresholdTokens: 290_000 })
  assert.equal(editor.edits.length, 0, 'the file fallback is used instead')
  assert.equal(new FileConfigStore(join(home, 'session-relay')).load().config.thresholdTokens, 300_000)
  noEntry.dispose()
})

test('buildConfigSchema mirrors the semantic bounds (verified against the real schemastery in native-schema.test)', () => {
  // A tiny schema stub is enough to prove the declaration shape.
  const calls = []
  const node = () => {
    const api = {}
    for (const method of ['default', 'volatile', 'description', 'pattern', 'min', 'max', 'step']) {
      api[method] = (...args) => {
        calls.push(`${method}(${args.map(arg => (arg instanceof RegExp ? arg.source : JSON.stringify(arg))).join(',')})`)
        return api
      }
    }
    return api
  }
  const Schema = Object.assign(node(), {
    string: node, number: node, boolean: node, union: node, array: node, object: (dict) => {
      calls.push(`object(${Object.keys(dict).length})`)
      return node()
    },
  })
  const schema = buildConfigSchema(Schema)
  assert.equal(typeof schema, 'object')
  assert.equal(calls.filter(call => call === 'volatile()').length, 18, 'every top-level field is volatile')
  assert.ok(calls.includes('step(1000)') && calls.includes('min(10000)') && calls.includes('max(1048576)'))
  assert.ok(calls.includes('pattern(^[A-Za-z0-9._-]{1,64}$)'))
})
