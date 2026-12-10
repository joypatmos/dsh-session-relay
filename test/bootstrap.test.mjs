/**
 * Bootstrap escalation of the `agent/pre-step` guard: full access is granted
 * only to a *scheduled* bootstrap whose handoff and approval record verify by
 * sha256, only at turn 1 / step 1, and a failed grant leaves no trace in the
 * ledger.
 */

import assert from 'node:assert/strict'
import { mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { verifyBootstrap } from '../index.js'
import {
  bootstrapText, demoConfig, makeAgent, makeCtx, message, mountPlugin, preStep, prepareProject,
  requestError, scheduleMessage, sha256, tempHome, writeApproval,
} from './helpers.mjs'

const HANDOFF = 'docs/relay/HANDOFF.md'

/** A fictional relay project and a plugin whose `path` workspace is its root. */
function setup({ approve = true, record, ctxOptions = {}, config } = {}) {
  const home = tempHome('bootstrap')
  const root = join(home, 'project')
  mkdirSync(root, { recursive: true })
  const digest = prepareProject(root, { approve })
  if (record !== undefined) writeApproval(root, HANDOFF, record)
  const made = makeCtx(ctxOptions)
  const plugin = mountPlugin(made.ctx, demoConfig(root, config), { home })
  return {
    home,
    root,
    digest,
    made,
    plugin,
    prompt: bootstrapText(digest),
    /** The scheduled bootstrap delivery as the loop hands it to the step. */
    delivery: (text = bootstrapText(digest), options) => scheduleMessage(text, options),
    agent: (extra = {}) => makeAgent({ cwd: root, ...extra }),
  }
}

const grants = plugin => plugin.stats.recent({ limit: 100, kind: 'bootstrap_grant' })

test('a verified scheduled bootstrap at turn 1 / step 1 grants full access and records bootstrap_grant', async () => {
  const record = { handoff_sha256: '', reviewer: 'kimi-b/k3.1-pro', verdict: 'READY', relay_id: 'relay-fixture-0001', approved_at: '2026-12-10 08:10:03' }
  const { root, digest, made, plugin, delivery, agent } = setup({ record })
  writeApproval(root, HANDOFF, { ...record, handoff_sha256: digest })
  const own = agent({ id: 'session-fixture-bootstrap' })
  const scheduled = delivery()
  const decision = await preStep(made, { agent: own, messages: [scheduled] })
  assert.equal(decision.messages.length, 1, 'the scheduled delivery is preserved and nothing else is folded in')
  assert.equal(decision.messages[0], scheduled)
  assert.equal(made.calls.fullAccess, 1, 'the preset was switched exactly once')
  assert.deepEqual(made.calls.selects, ['danger-full-access'])
  assert.equal(made.calls.preset, 'danger-full-access')

  const events = grants(plugin)
  assert.equal(events.length, 1)
  assert.deepEqual(
    events[0],
    {
      v: 1,
      id: events[0].id,
      at: events[0].at,
      kind: 'bootstrap_grant',
      key: 'bootstrap_grant#session-fixture-bootstrap',
      origin: 'live',
      sessionId: 'session-fixture-bootstrap',
      cwd: root,
      workspaceId: 'demo',
      handoff: HANDOFF,
      sha256: digest,
      reviewer: 'kimi-b/k3.1-pro',
      verdict: 'READY',
      relayId: 'relay-fixture-0001',
    },
  )
  assert.equal(plugin.stats.session('session-fixture-bootstrap').bootstrap, 'granted')
  const [row] = plugin.stats.aggregate({ range: 'all' }).sessions
  assert.equal(row.bootstrap, true)
  assert.equal(row.bootstrapKind, 'granted')
  const status = await made.tools.get('relay_status').execute({}, { agent: own })
  assert.equal(status.bootstrapSession, true)
  assert.equal(status.permissionPreset, 'danger-full-access')
})

test('a tampered handoff never escalates', async () => {
  // The document changed after it was approved.
  const tampered = setup()
  writeFileSync(join(tampered.root, HANDOFF), '# handoff (fixture)\n\nrelay_status: COMPLETE\n')
  await preStep(tampered.made, { agent: tampered.agent(), messages: [tampered.delivery()] })
  assert.equal(tampered.made.calls.fullAccess, 0)
  assert.deepEqual(grants(tampered.plugin), [])

  // The prompt names a sha that is not the document's.
  const wrong = setup()
  const forged = wrong.delivery(bootstrapText('0'.repeat(64)))
  await preStep(wrong.made, { agent: wrong.agent(), messages: [forged] })
  assert.equal(wrong.made.calls.fullAccess, 0)
  assert.deepEqual(grants(wrong.plugin), [])
  // The approval record names another sha than the prompt.
  const other = setup()
  writeApproval(other.root, HANDOFF, { handoff_sha256: '1'.repeat(64), reviewer: 'kimi-a/k3.1-pro', verdict: 'READY' })
  await preStep(other.made, { agent: other.agent(), messages: [other.delivery()] })
  assert.equal(other.made.calls.fullAccess, 0)
  // The handoff named in the prompt does not exist.
  const missing = setup()
  await preStep(missing.made, { agent: missing.agent(), messages: [missing.delivery(bootstrapText(missing.digest, 'docs/relay/HANDOFF_MISSING.md'))] })
  assert.equal(missing.made.calls.fullAccess, 0)
  assert.deepEqual(grants(missing.plugin), [])
})

test('a missing or unusable approval record never escalates', async () => {
  const absent = setup({ approve: false })
  await preStep(absent.made, { agent: absent.agent(), messages: [absent.delivery()] })
  assert.equal(absent.made.calls.fullAccess, 0, 'no approval file: no grant')
  assert.deepEqual(grants(absent.plugin), [])

  const broken = setup()
  writeFileSync(join(broken.root, `${HANDOFF}.approval.json`), '{ not json')
  await preStep(broken.made, { agent: broken.agent(), messages: [broken.delivery()] })
  assert.equal(broken.made.calls.fullAccess, 0)
  const array = setup()
  writeFileSync(join(array.root, `${HANDOFF}.approval.json`), '[]')
  await preStep(array.made, { agent: array.agent(), messages: [array.delivery()] })
  assert.equal(array.made.calls.fullAccess, 0)

  // A handoff too large to hash is not trusted either.
  const huge = setup()
  const bytes = Buffer.alloc(5 * 1024 * 1024 + 1, 0x23)
  writeFileSync(join(huge.root, HANDOFF), bytes)
  writeApproval(huge.root, HANDOFF, { handoff_sha256: sha256(bytes), reviewer: 'kimi-a/k3.1-pro', verdict: 'READY' })
  await preStep(huge.made, { agent: huge.agent(), messages: [huge.delivery(bootstrapText(sha256(bytes)))] })
  assert.equal(huge.made.calls.fullAccess, 0)
  assert.deepEqual(grants(huge.plugin), [])
})

test('a manually pasted marker never escalates', async () => {
  const pasted = setup()
  await preStep(pasted.made, { agent: pasted.agent(), messages: [message(pasted.prompt, 'user')] })
  assert.equal(pasted.made.calls.fullAccess, 0, 'the marker text is not proof, whoever sends it')
  // Any other source kind is refused as well.
  const injected = setup()
  await preStep(injected.made, { agent: injected.agent(), messages: [message(injected.prompt, 'session-relay')] })
  assert.equal(injected.made.calls.fullAccess, 0)
  // A scheduled delivery without the marker is an ordinary reminder.
  const reminder = setup()
  await preStep(reminder.made, { agent: reminder.agent(), messages: [scheduleMessage('standup in five minutes')] })
  assert.equal(reminder.made.calls.fullAccess, 0)
  assert.deepEqual(grants(reminder.plugin), [])
})

test('only the first step of the first turn is checked, and only with autoFullAccess', async () => {
  for (const [turn, step] of [[1, 2], [2, 1], [3, 4]]) {
    const { made, plugin, delivery, agent } = setup()
    await preStep(made, { agent: agent(), messages: [delivery()], turn, step })
    assert.equal(made.calls.fullAccess, 0, `turn ${turn} / step ${step}`)
    assert.deepEqual(grants(plugin), [])
  }
  const off = setup({ config: { autoFullAccess: false } })
  await preStep(off.made, { agent: off.agent(), messages: [off.delivery()] })
  assert.equal(off.made.calls.fullAccess, 0)
  assert.deepEqual(grants(off.plugin), [])
})

test('a failed grant writes no bootstrap_grant and does not arm the failover', async () => {
  const refused = setup({ ctxOptions: { grantFails: true } })
  const own = refused.agent()
  const decision = await preStep(refused.made, { agent: own, messages: [refused.delivery()] })
  assert.equal(decision.messages.length, 1, 'the step itself is not affected')
  assert.equal(refused.made.calls.fullAccess, 0)
  assert.deepEqual(refused.made.calls.selects, [])
  assert.deepEqual(grants(refused.plugin), [], 'no grant happened, so nothing is recorded')
  assert.equal(refused.plugin.stats.session(own.session.id).bootstrap, null)
  // Without the permission-presets service the outcome is the same.
  const noService = setup()
  noService.made.ctx.get = () => undefined
  await preStep(noService.made, { agent: noService.agent(), messages: [noService.delivery()] })
  assert.deepEqual(grants(noService.plugin), [])
})

test('the handoff must live inside the workspace', async () => {
  const { home, root, made, plugin, delivery, agent } = setup()
  const outside = join(home, 'outside')
  mkdirSync(join(outside, 'docs'), { recursive: true })
  const document = '# handoff outside the workspace (fixture)\n'
  writeFileSync(join(outside, 'docs', 'HANDOFF.md'), document)
  writeFileSync(join(outside, 'docs', 'HANDOFF.md.approval.json'), JSON.stringify({ handoff_sha256: sha256(document), reviewer: 'kimi-a/k3.1-pro', verdict: 'READY' }))
  // An absolute path that leaves the root, with a perfectly valid approval.
  await preStep(made, { agent: agent(), messages: [delivery(bootstrapText(sha256(document), join(outside, 'docs', 'HANDOFF.md')))] })
  assert.equal(made.calls.fullAccess, 0, 'an absolute path outside the root is refused')
  // A relative path that climbs out of the root.
  await preStep(made, { agent: agent({ id: 'session-fixture-escape' }), messages: [delivery(bootstrapText(sha256(document), join('..', 'outside', 'docs', 'HANDOFF.md')))] })
  assert.equal(made.calls.fullAccess, 0, '`..` out of the root is refused')
  assert.deepEqual(grants(plugin), [])
  assert.ok(root.startsWith(home))
})

test('the handoff path is resolved against the project root from any cwd below it', async () => {
  const { root, made, plugin, delivery } = setup()
  const deep = makeAgent({ cwd: join(root, 'nested', 'dir'), id: 'session-fixture-deep' })
  await preStep(made, { agent: deep, messages: [delivery()] })
  assert.equal(made.calls.fullAccess, 1)
  assert.equal(grants(plugin)[0].cwd, join(root, 'nested', 'dir'))
  assert.equal(grants(plugin)[0].handoff, HANDOFF)
})

test('batch reminder framing decodes the same prompt', async () => {
  const batch = setup()
  await preStep(batch.made, { agent: batch.agent(), messages: [batch.delivery(undefined, { batch: true })] })
  assert.equal(batch.made.calls.fullAccess, 1, 'the single-item batch form')

  // A line after the JSON array, and the bootstrap as the second reminder.
  const second = setup()
  const framed = message(
    `[SCHEDULE REMINDER BATCH]\nThis is a scheduled message from the user\nreminders_json: ${JSON.stringify([
      { schedule_id: 'schedule-fixture-other', occurrence_at: '2026-12-01T09:00:00+08:00', reminder_prompt: 'other reminder' },
      { schedule_id: 'schedule-fixture', occurrence_at: '2026-12-01T09:00:00+08:00', reminder_prompt: second.prompt },
    ])}\n[TAIL] trailing note`,
    'schedule',
  )
  await preStep(second.made, { agent: second.agent(), messages: [framed] })
  assert.equal(second.made.calls.fullAccess, 1)
  assert.equal(grants(second.plugin).length, 1)
})

test('a session already at full access records the verified grant without switching again', async () => {
  const { made, plugin, delivery, agent } = setup({ ctxOptions: { preset: 'danger-full-access' } })
  await preStep(made, { agent: agent(), messages: [delivery()] })
  assert.equal(made.calls.fullAccess, 0, 'nothing to switch')
  assert.equal(grants(plugin).length, 1, 'the verification itself is worth a ledger row')
})

test('the grant is recorded once per session', async () => {
  const { made, plugin, delivery, agent } = setup()
  const own = agent()
  await preStep(made, { agent: own, messages: [delivery()] })
  await preStep(made, { agent: own, messages: [delivery()] })
  assert.equal(made.calls.fullAccess, 1)
  assert.equal(grants(plugin).length, 1)
})

test('the default project marker rule works the same way', async () => {
  const home = tempHome('bootstrap-marker')
  const clone = join(home, 'clone', 'project')
  mkdirSync(clone, { recursive: true })
  const digest = prepareProject(clone)
  const made = makeCtx()
  const plugin = mountPlugin(made.ctx) // defaults: one project-id rule
  const agent = makeAgent({ cwd: join(clone, 'work'), id: 'session-fixture-marker' })
  await preStep(made, { agent, messages: [scheduleMessage(bootstrapText(digest))] })
  assert.equal(made.calls.fullAccess, 1)
  const [event] = grants(plugin)
  assert.equal(event.workspaceId, 'legacy-project')
  assert.equal(plugin.stats.session('session-fixture-marker').root, clone)
})

test('a verified bootstrap is recognised without a live grant; an unverified one is not', async () => {
  const { made, digest, delivery, agent, plugin } = setup()
  // The session started before the plugin was mounted: only the surface tells.
  const resumed = agent({ surface: [{ type: 'user/message', seq: 1, time: 1, data: delivery() }] })
  const status = await made.tools.get('relay_status').execute({}, { agent: resumed })
  assert.equal(status.bootstrapSession, true)
  assert.equal(status.permissionPreset, 'workspace-write', 'nothing is granted outside turn 1 / step 1')
  const forged = agent({ surface: [{ type: 'user/message', seq: 1, time: 1, data: scheduleMessage(bootstrapText('f'.repeat(64))) }] })
  assert.equal((await made.tools.get('relay_status').execute({}, { agent: forged })).bootstrapSession, false)
  // The document disappearing invalidates an earlier verification.
  unlinkSync(join(agent().session.header.cwd, HANDOFF))
  assert.equal((await made.tools.get('relay_status').execute({}, { agent: resumed })).bootstrapSession, false)
  assert.equal(digest.length, 64)
  assert.equal(grants(plugin).length, 0)
})

test('verifyBootstrap reports what it verified', () => {
  const home = tempHome('bootstrap-unit')
  const root = join(home, 'project')
  mkdirSync(root, { recursive: true })
  const digest = prepareProject(root, { reviewer: 'kimi-c/k3.1-pro' })
  const found = verifyBootstrap({ root, cwd: root, prompt: bootstrapText(digest) })
  assert.deepEqual(found, { handoff: HANDOFF, sha: digest, reviewer: 'kimi-c/k3.1-pro', verdict: 'READY', relayId: null })
  assert.equal(verifyBootstrap({ root, cwd: root, prompt: 'no marker here' }), null)
  assert.equal(verifyBootstrap({ root, cwd: undefined, prompt: bootstrapText(digest) }).sha, digest)
  assert.equal(verifyBootstrap({ root, cwd: root, prompt: bootstrapText(digest), approvalSuffix: '.other.json' }), null, 'the approval suffix is configurable')
  rmSync(join(root, `${HANDOFF}.approval.json`))
  assert.equal(verifyBootstrap({ root, cwd: root, prompt: bootstrapText(digest) }), null)
})
