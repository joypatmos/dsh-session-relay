/**
 * Bootstrap escalation and the approval gate of `agent/pre-step`: full access
 * is granted only to a *scheduled* bootstrap whose handoff, approval record and
 * reviewer receipt bind by sha256. A gate denial records a `handoff_seen` row,
 * folds an explanatory notice into the step, and never arms the failover.
 * A path rule authorized in the host file is the second, independent way to
 * full access; how the two meet is pinned here too.
 */

import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { verifyBootstrap } from '../index.js'
import { evaluateBootstrap } from '../src/handoff-gate.js'
import {
  boundApproval, bootstrapText, demoConfig, makeAgent, makeCtx, message, modelInfo, mountPlugin, pathRule, preStep, prepareProject,
  projectIdRule, requestError, scheduleMessage, sha256, tempHome, writeApproval, writeFullAccess, writeReviewFile,
} from './helpers.mjs'

const HANDOFF = 'docs/relay/HANDOFF.md'
const REVIEW = 'docs/relay/HANDOFF_K3_REVIEW.md'

/**
 * A fictional relay project and a plugin whose `path` workspace is its root.
 * `authorize` lists the root in the host full-access file (the independent
 * rule lift) unless `config.workspaces` replaces the rule list.
 */
function setup({ approve = true, bound = true, record, ctxOptions = {}, config, authorize = false } = {}) {
  const home = tempHome('bootstrap')
  const root = join(home, 'project')
  mkdirSync(root, { recursive: true })
  const digest = prepareProject(root, { approve, bound })
  if (record !== undefined) writeApproval(root, HANDOFF, record)
  const made = makeCtx(ctxOptions)
  const plugin = mountPlugin(made.ctx, demoConfig(root, { ...(config ?? {}), workspaces: config?.workspaces ?? [pathRule(root)] }), { home })
  if (authorize) writeFullAccess(home, [root])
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
const gateEvents = plugin => plugin.stats.recent({ limit: 100, kind: 'handoff_seen' })
const noticeOf = decision => decision.messages.find(item => item.source?.kind === 'session-relay-gate')

/** Assert an auto-grant denial with the expected ledger code. */
async function assertDenied(run, prompt, code) {
  const own = run.agent({ id: `session-fixture-denied-${code}` })
  const decision = await preStep(run.made, { agent: own, messages: [run.delivery(prompt)] })
  assert.equal(run.made.calls.fullAccess, 0, `${code}: no auto-grant`)
  assert.deepEqual(grants(run.plugin), [], `${code}: no bootstrap_grant`)
  const notice = noticeOf(decision)
  assert.ok(notice, `${code}: a gate notice is folded in`)
  assert.equal(notice.source.kind, 'session-relay-gate')
  assert.equal(notice.role, 'user')
  const events = gateEvents(run.plugin)
  assert.equal(events.length, 1, `${code}: one handoff_seen row`)
  assert.equal(events[0].meta.gate, 'deny')
  assert.equal(events[0].meta.code, code, `${code}: the ledger names the reason`)
  return { decision, notice, event: events[0], agent: own }
}

test('a bound scheduled bootstrap at turn 1 / step 1 grants full access and records bootstrap_grant', async () => {
  const run = setup()
  const own = run.agent({ id: 'session-fixture-bootstrap' })
  const scheduled = run.delivery()
  const decision = await preStep(run.made, { agent: own, messages: [scheduled] })
  assert.equal(decision.messages[0], scheduled)
  assert.deepEqual(decision.messages.map(item => item.source?.kind), ['schedule', 'session-relay-decision'], 'the scheduled delivery is preserved and no gate/relay notice is folded in')
  assert.equal(run.made.calls.fullAccess, 1, 'the preset was switched exactly once')
  assert.deepEqual(run.made.calls.selects, ['danger-full-access'])
  assert.equal(run.made.calls.preset, 'danger-full-access')

  const events = grants(run.plugin)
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
      cwd: run.root,
      workspaceId: 'demo',
      handoff: HANDOFF,
      sha256: run.digest,
      reviewer: 'kimi-a/k3.1-pro',
      verdict: 'READY',
      relayId: 'relay-fixture-0001',
    },
  )
  assert.equal(run.plugin.stats.session('session-fixture-bootstrap').bootstrap, 'granted')
  const [row] = run.plugin.stats.aggregate({ range: 'all' }).sessions
  assert.equal(row.bootstrap, true)
  assert.equal(row.bootstrapKind, 'granted')
  const status = await run.made.tools.get('relay_status').execute({}, { agent: own })
  assert.equal(status.bootstrapSession, true)
  assert.equal(status.permissionPreset, 'danger-full-access')
})

test('the final review round wins: early NEEDS_FIX then a final READY still grants', async () => {
  const run = setup()
  writeApproval(run.root, HANDOFF, boundApproval(run.root, HANDOFF, {
    handoffSha: run.digest,
    rounds: [{ verdict: 'NEEDS_FIX', p0: 1 }, { verdict: 'READY', p0: 0 }],
  }))
  await preStep(run.made, { agent: run.agent(), messages: [run.delivery()] })
  assert.equal(run.made.calls.fullAccess, 1)
  assert.equal(grants(run.plugin).length, 1)
})

test('a tampered handoff, a forged prompt sha or a mismatched approval never escalates', async () => {
  // The document changed after it was approved.
  const tampered = setup()
  writeFileSync(join(tampered.root, HANDOFF), '# handoff (fixture)\n\nrelay_status: COMPLETE\n')
  await assertDenied(tampered, undefined, 'handoff-sha-mismatch')

  // The prompt names a sha that is not the document's.
  const wrong = setup()
  await assertDenied(wrong, bootstrapText('0'.repeat(64)), 'handoff-sha-mismatch')

  // The approval record names another sha than the document.
  const other = setup()
  writeApproval(other.root, HANDOFF, boundApproval(other.root, HANDOFF, { handoffSha: '1'.repeat(64) }))
  await assertDenied(other, undefined, 'approval-handoff-sha-mismatch')

  // The handoff named in the prompt does not exist.
  const missing = setup()
  await assertDenied(missing, bootstrapText(missing.digest, 'docs/relay/HANDOFF_MISSING.md'), 'handoff-missing')
})

test('a missing, broken or oversized approval/handoff never escalates', async () => {
  const absent = setup({ approve: false })
  await assertDenied(absent, undefined, 'approval-missing')

  const broken = setup()
  writeFileSync(join(broken.root, `${HANDOFF}.approval.json`), '{ not json')
  await assertDenied(broken, undefined, 'approval-unreadable')

  const array = setup()
  writeFileSync(join(array.root, `${HANDOFF}.approval.json`), '[]')
  await assertDenied(array, undefined, 'approval-unreadable')

  // A handoff too large to hash is rejected before its bytes are read.
  const huge = setup()
  const bytes = Buffer.alloc(5 * 1024 * 1024 + 1, 0x23)
  writeFileSync(join(huge.root, HANDOFF), bytes)
  writeApproval(huge.root, HANDOFF, boundApproval(huge.root, HANDOFF, { handoffSha: sha256(bytes) }))
  await assertDenied(huge, bootstrapText(sha256(bytes)), 'handoff-too-large')
})

test('the approval gate checks the receipt it binds, not only the approval self-report', async () => {
  const verdict = setup()
  writeApproval(verdict.root, HANDOFF, boundApproval(verdict.root, HANDOFF, { handoffSha: verdict.digest, verdict: 'NEEDS_FIX', reviewVerdict: 'NEEDS_FIX', p0: 1 }))
  await assertDenied(verdict, undefined, 'approval-verdict-not-ready')

  const receiptNotReady = setup()
  writeApproval(receiptNotReady.root, HANDOFF, boundApproval(receiptNotReady.root, HANDOFF, { handoffSha: receiptNotReady.digest, reviewVerdict: 'NEEDS_FIX', p0: 1 }))
  await assertDenied(receiptNotReady, undefined, 'review-verdict-not-ready')

  const p0 = setup()
  writeApproval(p0.root, HANDOFF, boundApproval(p0.root, HANDOFF, { handoffSha: p0.digest, p0: 1 }))
  await assertDenied(p0, undefined, 'review-p0-not-zero')

  const noBlock = setup()
  const noBlockText = `# review (fixture)\n\n- 被审 handoff sha256：\`${noBlock.digest}\`\n\nREADY, no machine block.\n`
  writeFileSync(join(noBlock.root, REVIEW), noBlockText)
  writeApproval(noBlock.root, HANDOFF, boundApproval(noBlock.root, HANDOFF, {
    handoffSha: noBlock.digest, reviewFile: REVIEW, reviewSha256: sha256(noBlockText),
  }))
  await assertDenied(noBlock, undefined, 'review-verdict-block-missing')

  const noHandoffSha = setup()
  const reviewText = `# review (fixture)\n\n\`\`\`yaml\nverdict: READY\np0: 0\n\`\`\`\n`
  writeFileSync(join(noHandoffSha.root, REVIEW), reviewText)
  writeApproval(noHandoffSha.root, HANDOFF, boundApproval(noHandoffSha.root, HANDOFF, {
    handoffSha: noHandoffSha.digest, reviewFile: REVIEW, reviewSha256: sha256(reviewText),
  }))
  await assertDenied(noHandoffSha, undefined, 'review-handoff-sha-missing')

  const shaMismatch = setup()
  writeApproval(shaMismatch.root, HANDOFF, boundApproval(shaMismatch.root, HANDOFF, {
    handoffSha: shaMismatch.digest, reviewFile: REVIEW, reviewSha256: '2'.repeat(64),
  }))
  await assertDenied(shaMismatch, undefined, 'review-sha-mismatch')

  const abbreviated = setup()
  writeApproval(abbreviated.root, HANDOFF, boundApproval(abbreviated.root, HANDOFF, {
    handoffSha: abbreviated.digest, reviewFile: REVIEW, reviewSha256: '2'.repeat(32),
  }))
  await assertDenied(abbreviated, undefined, 'approval-review-sha-invalid')

  const unsupported = setup()
  writeApproval(unsupported.root, HANDOFF, boundApproval(unsupported.root, HANDOFF, { handoffSha: unsupported.digest, schema: 'session-relay-approval/v9' }))
  await assertDenied(unsupported, undefined, 'approval-schema-unsupported')
})

test('a legacy unbound approval (0.2.x format) is refused with a recovery hint', async () => {
  const run = setup({ bound: false })
  const { notice } = await assertDenied(run, undefined, 'approval-review-unbound')
  assert.match(notice.content[0].text, /重新复核/)
  assert.match(notice.content[0].text, /review_sha256/)
})

test('the gate refuses a reviewer outside the enabled chain — the 2026-12-23 K3.2 Flash relay under a DeepSeek-only chain', async () => {
  // The chain of the live profile on 2026-12-24: K3.2 Flash is the executor
  // and off the reviewer chain; DeepSeek is the only enabled reviewer.
  const chain = {
    strategy: 'first-available',
    effort: 'high',
    enforce: true,
    candidates: [
      { provider: 'kimi-a', model: 'k3.2-flash', enabled: false },
      { provider: 'ollama', model: 'deepseek-v4.1-flash:1214', enabled: true },
    ],
  }
  // The sealing session dispatched k3.2-flash and the project tool approved it.
  const k32 = setup({ config: { reviewers: chain } })
  writeApproval(k32.root, HANDOFF, boundApproval(k32.root, HANDOFF, { handoffSha: k32.digest, reviewer: 'k3.2-flash' }))
  const { notice } = await assertDenied(k32, undefined, 'approval-reviewer-disabled')
  assert.match(notice.content[0].text, /reviewer 必须是 relay_reviewers 列出的已启用候选/)
  assert.notEqual(k32.plugin.stats.session('session-fixture-denied-approval-reviewer-disabled')?.bootstrap, 'granted', 'no bootstrap session without the grant')
  // `relay_handoff_check` hands the lead the fix before anything is scheduled.
  const check = await k32.made.tools.get('relay_handoff_check').execute({ handoff: HANDOFF }, { agent: k32.agent() })
  assert.equal(check.ok, false)
  assert.equal(check.reasons[0].code, 'approval-reviewer-disabled')
  assert.match(check.next, /已启用候选：ollama\/deepseek-v4\.1-flash:1214/)
  assert.match(check.next, /候选已禁用/)
  assert.doesNotMatch(check.next, /不在当前复核方链/)

  // The same handoff re-reviewed on the chain grants, and the ledger names
  // the reviewer the record wrote (bare model, as the project tool spells it).
  const onChain = setup({ config: { reviewers: chain } })
  writeApproval(onChain.root, HANDOFF, boundApproval(onChain.root, HANDOFF, { handoffSha: onChain.digest, reviewer: 'deepseek-v4.1-flash:1214' }))
  await preStep(onChain.made, { agent: onChain.agent({ id: 'session-fixture-on-chain' }), messages: [onChain.delivery()] })
  assert.equal(onChain.made.calls.fullAccess, 1, 'the on-chain review is granted')
  assert.deepEqual(grants(onChain.plugin).map(event => [event.reviewer, event.verdict]), [['deepseek-v4.1-flash:1214', 'READY']])
  assert.equal((await onChain.made.tools.get('relay_handoff_check').execute({ handoff: HANDOFF }, { agent: onChain.agent() })).ok, true)
  // `provider/model` spelling also grants through verifyBootstrap; same model under another provider is refused.
  assert.equal(verifyBootstrap({
    root: onChain.root, cwd: onChain.root, prompt: onChain.prompt, reviewers: chain,
  }) !== null, true)
  writeApproval(onChain.root, HANDOFF, boundApproval(onChain.root, HANDOFF, { handoffSha: onChain.digest, reviewer: 'ollama/deepseek-v4.1-flash:1214' }))
  assert.equal(verifyBootstrap({ root: onChain.root, cwd: onChain.root, prompt: onChain.prompt, reviewers: chain })?.reviewer, 'ollama/deepseek-v4.1-flash:1214')
  writeApproval(onChain.root, HANDOFF, boundApproval(onChain.root, HANDOFF, { handoffSha: onChain.digest, reviewer: 'ollama-b/deepseek-v4.1-flash:1214' }))
  assert.equal(verifyBootstrap({ root: onChain.root, cwd: onChain.root, prompt: onChain.prompt, reviewers: chain }), null, 'same model on another provider is off-chain')
  assert.match(notice.content[0].text, /已启用候选：ollama\/deepseek-v4\.1-flash:1214/)

  // `enforce: false` is the documented opt-out: the K3.2 record grants again.
  const unenforced = setup({ config: { reviewers: { ...chain, enforce: false } } })
  writeApproval(unenforced.root, HANDOFF, boundApproval(unenforced.root, HANDOFF, { handoffSha: unenforced.digest, reviewer: 'k3.2-flash' }))
  await preStep(unenforced.made, { agent: unenforced.agent({ id: 'session-fixture-unenforced' }), messages: [unenforced.delivery()] })
  assert.equal(unenforced.made.calls.fullAccess, 1)
  assert.deepEqual(grants(unenforced.plugin).map(event => event.reviewer), ['k3.2-flash'])
  assert.match(notice.content[0].text, /已启用候选：ollama\/deepseek-v4\.1-flash:1214/)
})

test('P1-2: gate notices list enabled candidates for chain refusals and omit the chain rule when enforce is false', async () => {
  const chain = {
    strategy: 'first-available',
    effort: 'high',
    enforce: true,
    candidates: [
      { provider: 'kimi-a', model: 'k3.2-flash', enabled: false },
      { provider: 'ollama', model: 'deepseek-v4.1-flash:1214', enabled: true },
    ],
  }
  // Chain refusal with enforce on: notice lists the enabled candidates and the chain rule.
  const offChain = setup({ config: { reviewers: chain } })
  writeApproval(offChain.root, HANDOFF, boundApproval(offChain.root, HANDOFF, { handoffSha: offChain.digest, reviewer: 'k3.2-flash' }))
  const chainDenial = await assertDenied(offChain, undefined, 'approval-reviewer-disabled')
  assert.match(chainDenial.notice.content[0].text, /已启用候选：ollama\/deepseek-v4\.1-flash:1214/)
  assert.match(chainDenial.notice.content[0].text, /reviewer 必须是 relay_reviewers 列出的已启用候选/)

  // With `enforce: false` a denial for a NON-chain reason omits the chain rule.
  const unenforcedOther = setup({ bound: false, config: { reviewers: { ...chain, enforce: false } } })
  const otherDenial = await assertDenied(unenforcedOther, undefined, 'approval-review-unbound')
  assert.doesNotMatch(otherDenial.notice.content[0].text, /reviewer 必须是 relay_reviewers 列出的已启用候选/)
  assert.match(otherDenial.notice.content[0].text, /verdict: READY、p0: 0。/)
})

test('P1-3: a reviewer disabled after grant and remount does not strip bootstrap recognition or failover, while new grants check the chain', async () => {
  const chain = {
    strategy: 'first-available',
    effort: 'high',
    enforce: true,
    candidates: [
      { id: 'kimi-a/k3.1-pro', provider: 'kimi-a', model: 'k3.1-pro', enabled: true },
      { id: 'ollama/deepseek-v4.1-flash:1214', provider: 'ollama', model: 'deepseek-v4.1-flash:1214', enabled: true },
    ],
  }
  const models = {
    ollama: [modelInfo('deepseek-v4.1-flash:1017')],
    'ollama-b': [modelInfo('deepseek-v4.1-flash:1017')],
    'deepseek-account': [modelInfo('deepseek-flash')],
  }
  const run = setup({ config: { reviewers: chain }, ctxOptions: { models } })
  const delivery = run.delivery()
  const own = run.agent({
    id: 'session-fixture-grant-then-disable',
    surface: [{ type: 'user/message', seq: 1, time: 1, data: delivery }],
  })
  // Granted while kimi-a/k3.1-pro is enabled (default fixture approval names kimi-a/k3.1-pro).
  await preStep(run.made, { agent: own, messages: [delivery] })
  assert.equal(run.made.calls.fullAccess, 1)
  assert.equal(grants(run.plugin).length, 1)

  // Now disable that reviewer in the chain and remount (fresh in-memory grant set).
  const disabledChain = {
    ...chain,
    candidates: chain.candidates.map(candidate => candidate.id === 'kimi-a/k3.1-pro' ? { ...candidate, enabled: false } : candidate),
  }
  run.plugin.dispose()
  await run.made.runEffects()
  const remounted = mountPlugin(run.made.ctx, demoConfig(run.root, { reviewers: disabledChain }), { home: run.home })

  // Recognition does not re-check the chain: relay_status.bootstrapSession stays true...
  const status = await run.made.tools.get('relay_status').execute({}, { agent: own })
  assert.equal(status.bootstrapSession, true, 'an already-delivered byte-bound bootstrap stays recognised after remount')
  // ...and a route failure still fails over to the next lead route.
  await requestError(run.made, { agent: own, provider: 'ollama' })
  assert.deepEqual(own.selections.map(selection => `${selection.provider}/${selection.model}`), ['ollama-b/deepseek-v4.1-flash:1017'])
  assert.equal(remounted.stats.recent({ limit: 100, kind: 'failover' }).length, 1)

  // But a NEW turn 1 / step 1 delivery naming the now-disabled reviewer is denied the grant.
  const fresh = run.agent({ id: 'session-fixture-new-delivery-after-disable' })
  const denied = await preStep(run.made, { agent: fresh, messages: [run.delivery()] })
  assert.ok(noticeOf(denied), 'the new turn-1 delivery gets a gate denial notice')
  assert.equal(run.made.calls.fullAccess, 1, 'no further full-access grant happened')
  assert.equal(gateEvents(remounted).filter(event => event.sessionId === fresh.session.id)[0]?.meta.code, 'approval-reviewer-disabled')
  remounted.dispose()
})

test('P2-2 face 1: a new delivery refused by the chain is not lifted but stays recognized for status and failover', async () => {
  const chain = {
    strategy: 'first-available',
    effort: 'high',
    enforce: true,
    candidates: [
      { id: 'kimi-a/k3.2-flash', provider: 'kimi-a', model: 'k3.2-flash', enabled: false },
      { id: 'ollama/deepseek-v4.1-flash:1214', provider: 'ollama', model: 'deepseek-v4.1-flash:1214', enabled: true },
    ],
  }
  const models = {
    ollama: [modelInfo('deepseek-v4.1-flash:1017')],
    'ollama-b': [modelInfo('deepseek-v4.1-flash:1017')],
    'deepseek-account': [modelInfo('deepseek-flash')],
  }
  const run = setup({ config: { reviewers: chain }, ctxOptions: { models } })
  writeApproval(run.root, HANDOFF, boundApproval(run.root, HANDOFF, { handoffSha: run.digest, reviewer: 'k3.2-flash' }))
  const delivery = run.delivery()
  const own = run.agent({
    id: 'session-fixture-chain-denied-recognized',
    surface: [{ type: 'user/message', seq: 1, time: 1, data: delivery }],
  })
  const decision = await preStep(run.made, { agent: own, messages: [delivery], turn: 1, step: 1 })
  assert.ok(noticeOf(decision), 'the chain refusal folds a gate notice')
  assert.equal(run.made.calls.fullAccess, 0, 'a chain-denied delivery never lifts full access')
  assert.deepEqual(grants(run.plugin), [], 'no bootstrap_grant row')
  const deniedRows = gateEvents(run.plugin).filter(event => event.sessionId === own.session.id)
  assert.equal(deniedRows.length, 1)
  assert.deepEqual([deniedRows[0].meta.gate, deniedRows[0].meta.code], ['deny', 'approval-reviewer-disabled'])

  const before = await run.made.tools.get('relay_status').execute({}, { agent: own })
  assert.equal(before.bootstrapSession, true, 'byte-bound delivery on the surface is still recognized without a grant')
  assert.equal(before.permissionPreset, 'workspace-write', 'permission preset stays the default')

  await requestError(run.made, { agent: own, provider: 'ollama' })
  assert.deepEqual(own.selections.map(selection => `${selection.provider}/${selection.model}`), ['ollama-b/deepseek-v4.1-flash:1017'])
  assert.equal(run.plugin.stats.recent({ limit: 100, kind: 'failover' }).length, 1)
  const after = await run.made.tools.get('relay_status').execute({}, { agent: own })
  assert.equal(after.bootstrapSession, true)
  assert.equal(after.permissionPreset, 'workspace-write')
  assert.equal(run.made.calls.fullAccess, 0, 'failover switches routes without granting full access')
  run.plugin.dispose()
})

test('P2-2 face 2: an off-chain grant made under enforce:false stays recognized with failover after remount', async () => {
  const chain = {
    strategy: 'first-available',
    effort: 'high',
    enforce: false,
    candidates: [
      { id: 'kimi-a/k3.2-flash', provider: 'kimi-a', model: 'k3.2-flash', enabled: false },
      { id: 'ollama/deepseek-v4.1-flash:1214', provider: 'ollama', model: 'deepseek-v4.1-flash:1214', enabled: true },
    ],
  }
  const models = {
    ollama: [modelInfo('deepseek-v4.1-flash:1017')],
    'ollama-b': [modelInfo('deepseek-v4.1-flash:1017')],
    'deepseek-account': [modelInfo('deepseek-flash')],
  }
  const run = setup({ config: { reviewers: chain }, ctxOptions: { models } })
  writeApproval(run.root, HANDOFF, boundApproval(run.root, HANDOFF, { handoffSha: run.digest, reviewer: 'k3.2-flash' }))
  const delivery = run.delivery()
  const own = run.agent({
    id: 'session-fixture-unenforced-off-chain-grant',
    surface: [{ type: 'user/message', seq: 1, time: 1, data: delivery }],
  })
  await preStep(run.made, { agent: own, messages: [delivery], turn: 1, step: 1 })
  assert.equal(run.made.calls.fullAccess, 1, 'enforce:false grants the off-chain reviewer')
  assert.equal(grants(run.plugin).length, 1)

  run.plugin.dispose()
  await run.made.runEffects()
  const remounted = mountPlugin(run.made.ctx, demoConfig(run.root, { reviewers: chain }), { home: run.home })

  const status = await run.made.tools.get('relay_status').execute({}, { agent: own })
  assert.equal(status.bootstrapSession, true)
  assert.equal(status.permissionPreset, 'danger-full-access', 'an already-granted lift is never rolled back')
  await requestError(run.made, { agent: own, provider: 'ollama' })
  assert.deepEqual(own.selections.map(selection => `${selection.provider}/${selection.model}`), ['ollama-b/deepseek-v4.1-flash:1017'])
  assert.equal(remounted.stats.recent({ limit: 100, kind: 'failover' }).length, 1)
  remounted.dispose()
})

test('path safety: absolute escapes, `..`, and symbolic links never grant', async () => {
  const outside = setup()
  const away = join(outside.home, 'outside')
  mkdirSync(join(away, 'docs'), { recursive: true })
  const document = '# handoff outside the workspace (fixture)\n'
  writeFileSync(join(away, 'docs', 'HANDOFF.md'), document)
  const absolute = join(away, 'docs', 'HANDOFF.md')
  await assertDenied(outside, bootstrapText(sha256(document), absolute), 'handoff-outside-root')
  assert.equal(noticeOf((await preStep(outside.made, { agent: outside.agent({ id: 'session-fixture-absolute-2' }), messages: [outside.delivery(bootstrapText(sha256(document), absolute))] })) ).content[0].text.includes(away), false, 'the notice never echoes the absolute path')

  const climb = setup()
  await assertDenied(climb, bootstrapText(climb.digest, join('..', 'outside', 'docs', 'HANDOFF.md')), 'handoff-outside-root')

  // A symlinked handoff that points out of the workspace.
  const linkedHandoff = setup()
  const secret = join(linkedHandoff.home, 'secret.md')
  writeFileSync(secret, '# secret (fixture)\n')
  unlinkSync(join(linkedHandoff.root, HANDOFF))
  symlinkSync(secret, join(linkedHandoff.root, HANDOFF))
  await assertDenied(linkedHandoff, bootstrapText(sha256('# secret (fixture)\n')), 'handoff-outside-root')

  // A symlinked receipt.
  const linkedReview = setup()
  const reviewTarget = join(linkedReview.home, 'review.md')
  writeFileSync(reviewTarget, '# review (fixture)\n')
  symlinkSync(reviewTarget, join(linkedReview.root, 'docs/relay/LINKED_REVIEW.md'))
  writeApproval(linkedReview.root, HANDOFF, boundApproval(linkedReview.root, HANDOFF, {
    handoffSha: linkedReview.digest, reviewFile: 'docs/relay/LINKED_REVIEW.md', reviewSha256: sha256('# review (fixture)\n'),
  }))
  await assertDenied(linkedReview, undefined, 'review-outside-root')

  // A receipt path that climbs out of the workspace.
  const climbReview = setup()
  writeApproval(climbReview.root, HANDOFF, boundApproval(climbReview.root, HANDOFF, {
    handoffSha: climbReview.digest, reviewFile: join('..', 'outside', 'review.md'), reviewSha256: '3'.repeat(64),
  }))
  await assertDenied(climbReview, undefined, 'review-outside-root')

  // A symlinked approval record.
  const linkedApproval = setup()
  const approvalTarget = join(linkedApproval.home, 'approval.json')
  writeFileSync(approvalTarget, JSON.stringify(boundApproval(linkedApproval.root, HANDOFF, { handoffSha: linkedApproval.digest })))
  unlinkSync(join(linkedApproval.root, `${HANDOFF}.approval.json`))
  symlinkSync(approvalTarget, join(linkedApproval.root, `${HANDOFF}.approval.json`))
  await assertDenied(linkedApproval, undefined, 'approval-outside-root')
})

test('the approval and the receipt have their own size caps', async () => {
  const bigApproval = setup()
  writeFileSync(join(bigApproval.root, `${HANDOFF}.approval.json`), `{"pad":"${'x'.repeat(256 * 1024)}"}`)
  await assertDenied(bigApproval, undefined, 'approval-too-large')

  const bigReview = setup()
  const reviewText = `# review (fixture)\n\n- 被审 handoff sha256：\`${bigReview.digest}\`\n\n\`\`\`yaml\nverdict: READY\np0: 0\n\`\`\`\n\n${'x'.repeat(512 * 1024)}`
  writeFileSync(join(bigReview.root, REVIEW), reviewText)
  writeApproval(bigReview.root, HANDOFF, boundApproval(bigReview.root, HANDOFF, {
    handoffSha: bigReview.digest, reviewFile: REVIEW, reviewSha256: sha256(reviewText),
  }))
  await assertDenied(bigReview, undefined, 'review-too-large')
})

test('a symbolic link is refused even when it points inside the workspace', async () => {
  const linked = setup()
  const target = 'docs/relay/HANDOFF_REAL.md'
  writeFileSync(join(linked.root, target), readFileSync(join(linked.root, HANDOFF)))
  unlinkSync(join(linked.root, HANDOFF))
  symlinkSync(join(linked.root, target), join(linked.root, HANDOFF))
  await assertDenied(linked, bootstrapText(linked.digest), 'handoff-symlink')

  const linkedReview = setup()
  const reviewText = `# review (fixture)\n\n- 被审 handoff sha256：\`${linkedReview.digest}\`\n\n\`\`\`yaml\nverdict: READY\np0: 0\n\`\`\`\n`
  const reviewTarget = 'docs/relay/REAL_REVIEW.md'
  writeFileSync(join(linkedReview.root, reviewTarget), reviewText)
  unlinkSync(join(linkedReview.root, REVIEW))
  symlinkSync(join(linkedReview.root, reviewTarget), join(linkedReview.root, REVIEW))
  writeApproval(linkedReview.root, HANDOFF, boundApproval(linkedReview.root, HANDOFF, {
    handoffSha: linkedReview.digest, reviewFile: REVIEW, reviewSha256: sha256(reviewText),
  }))
  await assertDenied(linkedReview, undefined, 'review-symlink')
})

test('the receipt may sit beside a moved handoff (archive fallback)', async () => {
  const run = setup()
  const archived = 'docs/relay/archive/HANDOFF.md'
  const archivedReview = 'docs/relay/archive/HANDOFF_REVIEW.md'
  const text = '# archived handoff (fixture)\n'
  const digest = sha256(text)
  mkdirSync(join(run.root, 'docs/relay/archive'), { recursive: true })
  writeFileSync(join(run.root, archived), text)
  const review = writeReviewFile(run.root, archived, { handoffSha: digest, name: archivedReview })
  writeApproval(run.root, archived, boundApproval(run.root, archived, {
    handoffSha: digest, reviewFile: 'docs/relay/HANDOFF_REVIEW.md', reviewSha256: review.sha256,
  }))
  await preStep(run.made, { agent: run.agent({ id: 'session-fixture-archive' }), messages: [run.delivery(bootstrapText(digest, archived))] })
  assert.equal(run.made.calls.fullAccess, 1, 'the receipt is found beside the moved handoff')
})

test('abbreviated handoff hashes are refused: only the full sha256 binds', async () => {
  const run = setup()
  writeApproval(run.root, HANDOFF, boundApproval(run.root, HANDOFF, { handoffSha: run.digest.slice(0, 16) }))
  await assertDenied(run, undefined, 'approval-handoff-sha-invalid')
})

test('a manually pasted marker, another source kind or a marker-less schedule never escalates', async () => {
  const pasted = setup()
  const decision = await preStep(pasted.made, { agent: pasted.agent(), messages: [message(pasted.prompt, 'user')] })
  assert.equal(pasted.made.calls.fullAccess, 0, 'the marker text is not proof, whoever sends it')
  assert.equal(noticeOf(decision), undefined, 'a non-scheduled marker is not even evaluated')
  assert.deepEqual(gateEvents(pasted.plugin), [])

  const injected = setup()
  await preStep(injected.made, { agent: injected.agent(), messages: [message(injected.prompt, 'session-relay')] })
  assert.equal(injected.made.calls.fullAccess, 0)

  const reminder = setup()
  const plain = await preStep(reminder.made, { agent: reminder.agent(), messages: [scheduleMessage('standup in five minutes')] })
  assert.equal(reminder.made.calls.fullAccess, 0)
  assert.equal(noticeOf(plain), undefined)
  assert.deepEqual(grants(reminder.plugin), [])
})

test('only the first step of the first turn is checked, and only with autoFullAccess', async () => {
  for (const [turn, step] of [[1, 2], [2, 1], [3, 4]]) {
    const { made, plugin, delivery, agent } = setup()
    await preStep(made, { agent: agent(), messages: [delivery()], turn, step })
    assert.equal(made.calls.fullAccess, 0, `turn ${turn} / step ${step}`)
    assert.deepEqual(grants(plugin), [])
    assert.deepEqual(gateEvents(plugin), [])
  }
  const off = setup({ config: { autoFullAccess: false } })
  await preStep(off.made, { agent: off.agent(), messages: [off.delivery()] })
  assert.equal(off.made.calls.fullAccess, 0)
  assert.deepEqual(gateEvents(off.plugin), [])
})

test('a failed grant writes nothing and does not arm the failover', async () => {
  const refused = setup({ ctxOptions: { grantFails: true } })
  const own = refused.agent()
  const decision = await preStep(refused.made, { agent: own, messages: [refused.delivery()] })
  assert.deepEqual(decision.messages.map(item => item.source?.kind), ['schedule', 'session-relay-decision'], 'the step itself is not affected')
  assert.equal(refused.made.calls.fullAccess, 0)
  assert.deepEqual(refused.made.calls.selects, [])
  assert.deepEqual(grants(refused.plugin), [], 'no grant happened, so nothing is recorded')
  assert.deepEqual(gateEvents(refused.plugin), [], 'the gate passed; the permission service failed')
  assert.equal(refused.plugin.stats.session(own.session.id).bootstrap, null)
  // Without the permission-presets service the outcome is the same.
  const noService = setup()
  noService.made.ctx.get = () => undefined
  await preStep(noService.made, { agent: noService.agent(), messages: [noService.delivery()] })
  assert.deepEqual(grants(noService.plugin), [])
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

// --- meeting an authorized workspace path ------------------------------------

const ruleGrants = plugin => plugin.stats.recent({ limit: 100, kind: 'workspace_grant' })

test('a verified bootstrap under an authorized path is lifted once and recorded as bootstrap_grant only', async () => {
  const run = setup({ authorize: true })
  const own = run.agent({ id: 'session-fixture-bootstrap-rule' })
  const decision = await preStep(run.made, { agent: own, messages: [run.delivery()] })
  assert.deepEqual(decision.messages.map(item => item.source?.kind), ['schedule', 'session-relay-decision'], 'the delivery is preserved and no gate/relay notice is folded in')
  assert.equal(run.made.calls.fullAccess, 1, 'one switch for the whole step')
  assert.deepEqual(run.made.calls.selects, ['danger-full-access'])
  assert.deepEqual(grants(run.plugin).map(event => event.key), ['bootstrap_grant#session-fixture-bootstrap-rule'], 'the bootstrap grant is the row that is recorded')
  assert.deepEqual(ruleGrants(run.plugin), [], 'the session is already at full access when the rule is applied: marked, not recorded again')
  assert.equal(run.plugin.stats.session(own.session.id).bootstrap, 'granted')
})

test('a gate denial does not cancel an authorized path: the file lifts the session and each row names its own source', async () => {
  const run = setup({ bound: false, authorize: true })
  const own = run.agent({ id: 'session-fixture-denied-rule' })
  const decision = await preStep(run.made, { agent: own, messages: [run.delivery()] })
  assert.ok(noticeOf(decision), 'the gate still explains its denial')
  assert.equal(run.made.calls.fullAccess, 1, 'lifted by the rule — the user\'s own authorisation — not by the denied bootstrap')
  assert.deepEqual(grants(run.plugin), [], 'no bootstrap grant happened')
  const [denial] = gateEvents(run.plugin)
  assert.equal(denial.meta.code, 'approval-review-unbound')
  const [lift] = ruleGrants(run.plugin)
  assert.equal(lift.sessionId, 'session-fixture-denied-rule')
  assert.equal(lift.meta.ruleId, 'demo')
  assert.equal(run.plugin.stats.session(own.session.id).bootstrap, null, 'a denied bootstrap is no grant, and the lift by rule does not turn it into one')
})

test('a session lifted by the file alone is not a bootstrap session: a route failure does not fail over', async () => {
  const run = setup({ authorize: true })
  const own = run.agent({ id: 'session-fixture-rule-only' })
  await preStep(run.made, { agent: own, messages: [message('continue')] })
  assert.equal(run.made.calls.fullAccess, 1)
  await requestError(run.made, { agent: own })
  assert.deepEqual(own.selections, [], 'the rule lifts the preset; it does not arm the failover')
  const status = await run.made.tools.get('relay_status').execute({}, { agent: own })
  assert.equal(status.bootstrapSession, false)
  assert.equal(status.permissionPreset, 'danger-full-access')
  assert.deepEqual(gateEvents(run.plugin), [], 'nothing was denied: there was no bootstrap to evaluate')
})

test('the default project marker rule works the same way', async () => {
  const home = tempHome('bootstrap-marker')
  const clone = join(home, 'clone', 'project')
  mkdirSync(clone, { recursive: true })
  const digest = prepareProject(clone)
  const made = makeCtx()
  const plugin = mountPlugin(made.ctx, { ...demoConfig(clone), workspaces: [projectIdRule()] })
  const agent = makeAgent({ cwd: join(clone, 'work'), id: 'session-fixture-marker' })
  await preStep(made, { agent, messages: [scheduleMessage(bootstrapText(digest))] })
  assert.equal(made.calls.fullAccess, 1)
  const [event] = grants(plugin)
  assert.equal(event.workspaceId, 'legacy-project')
  assert.equal(plugin.stats.session('session-fixture-marker').root, clone)
})

test('a verified bootstrap is recognised without a live grant; an unverified one is not', async () => {
  const run = setup()
  // The session started before the plugin was mounted: only the surface tells.
  const resumed = run.agent({ surface: [{ type: 'user/message', seq: 1, time: 1, data: run.delivery() }] })
  const status = await run.made.tools.get('relay_status').execute({}, { agent: resumed })
  assert.equal(status.bootstrapSession, true)
  assert.equal(status.permissionPreset, 'workspace-write', 'nothing is granted outside turn 1 / step 1')
  const forged = run.agent({ surface: [{ type: 'user/message', seq: 1, time: 1, data: scheduleMessage(bootstrapText('f'.repeat(64))) }] })
  assert.equal((await run.made.tools.get('relay_status').execute({}, { agent: forged })).bootstrapSession, false)
  // The document disappearing invalidates an earlier verification.
  unlinkSync(join(run.agent().session.header.cwd, HANDOFF))
  assert.equal((await run.made.tools.get('relay_status').execute({}, { agent: resumed })).bootstrapSession, false)
  assert.equal(run.digest.length, 64)
  assert.equal(grants(run.plugin).length, 0)
})

test('a delivery the compaction shadowed off the surface is recognised from the log alone — and grants nothing', async () => {
  const run = setup()
  // 0.7.5 online (session c1ed473b…): the delivery sat at seq 12, DSH's compaction
  // took it off the surface, the append-only log kept it. Only the log tells now.
  const shadowed = run.agent({ id: 'session-fixture-shadowed', events: [{ type: 'user/message', seq: 1, time: 1, data: run.delivery() }] })
  assert.deepEqual(shadowed.session.surface.nodes, [], 'nothing on the surface')
  const status = await run.made.tools.get('relay_status').execute({}, { agent: shadowed })
  assert.equal(status.bootstrapSession, true, 'recognised from the head of the log')
  assert.equal(status.permissionPreset, 'workspace-write', 'recognising it grants nothing: only turn 1 / step 1 does')
  assert.equal(run.made.calls.fullAccess, 0)
  assert.equal(grants(run.plugin).length, 0)
  // The proof is still the gate's: a forged sha in the log is no bootstrap.
  const forged = run.agent({ events: [{ type: 'user/message', seq: 1, time: 1, data: scheduleMessage(bootstrapText('f'.repeat(64))) }] })
  assert.equal((await run.made.tools.get('relay_status').execute({}, { agent: forged })).bootstrapSession, false)
})

test('a gate denial does not suppress relay_due and does not arm the failover', async () => {
  const run = setup({ bound: false, ctxOptions: { pressure: 460_000 } })
  const own = run.agent({ id: 'session-fixture-denied-relay' })
  const decision = await preStep(run.made, { agent: own, messages: [run.delivery()] })
  const kinds = decision.messages.map(item => item.source?.kind)
  assert.ok(kinds.includes('session-relay-gate'), 'the gate notice is folded in')
  assert.ok(kinds.includes('session-relay'), 'the relay_due notice is still injected in the same step')
  assert.equal(run.made.calls.fullAccess, 0)
  assert.equal(run.plugin.stats.recent({ limit: 100, kind: 'relay_due' }).length, 1)
  // A notice already on the surface of the gate kind does not suppress the next relay_due.
  const notice = noticeOf(decision)
  const persisted = { type: 'user/message', seq: 2, time: 1, data: notice }
  const next = await preStep(run.made, { agent: run.agent({ id: 'session-fixture-denied-relay', surface: [persisted] }), messages: [run.delivery()] })
  assert.ok(next.messages.some(item => item.source?.kind === 'session-relay'), 'the gate notice is not treated as an injected relay notice')
  // The denied session is not a bootstrap session, so a route failure does not fail over.
  await requestError(run.made, { agent: own })
  assert.deepEqual(own.selections, [])
})

test('verifyBootstrap reports the bound proof, or null for every denial', () => {
  const home = tempHome('bootstrap-unit')
  const root = join(home, 'project')
  mkdirSync(root, { recursive: true })
  const digest = prepareProject(root, { reviewer: 'kimi-c/k3.1-pro' })
  const found = verifyBootstrap({ root, cwd: root, prompt: bootstrapText(digest) })
  // The public shape stays the five documented fields; the receipt binding is
  // internal to the gate.
  assert.deepEqual(found, {
    handoff: HANDOFF,
    sha: digest,
    reviewer: 'kimi-c/k3.1-pro',
    verdict: 'READY',
    relayId: 'relay-fixture-0001',
  })
  // The gate's internal proof carries the receipt digest, and that digest must
  // equal an independently computed sha256 of the file on disk.
  const evaluated = evaluateBootstrap({ root, cwd: root, prompt: bootstrapText(digest) })
  assert.equal(evaluated.status, 'grant')
  assert.equal(evaluated.proof.review.file, REVIEW)
  assert.equal(evaluated.proof.review.sha256, sha256(readFileSync(join(root, REVIEW), 'utf8')))
  assert.equal(evaluated.proof.review.sha256.length, 64)
  assert.equal(verifyBootstrap({ root, cwd: root, prompt: 'no marker here' }), null)
  assert.equal(verifyBootstrap({ root, cwd: undefined, prompt: bootstrapText(digest) }).sha, digest)
  assert.equal(verifyBootstrap({ root, cwd: root, prompt: bootstrapText(digest), approvalSuffix: '.other.json' }), null, 'the approval suffix is configurable')
  rmSync(join(root, `${HANDOFF}.approval.json`))
  assert.equal(verifyBootstrap({ root, cwd: root, prompt: bootstrapText(digest) }), null)
})
