/**
 * The parts of the bootstrap approval gate that need no plugin mount: the
 * machine-readable review verdict block, the field-level approval checks,
 * and the read-only `checkApproval` pre-flight (the same binding rules as the
 * gate, driven directly against a temporary workspace root). File binding,
 * path safety and the end-to-end decision are covered by bootstrap.test.mjs.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { APPROVAL_SCHEMAS, checkApproval, checkBinding, evaluateBootstrap, isSha256, parseReceiptVerdict, readBounded } from '../src/handoff-gate.js'
import { bootstrapInfo } from '../src/protocol.js'
import { sha256, writeApproval } from './helpers.mjs'

const SHA = 'a'.repeat(64)

test('parseReceiptVerdict reads the last fenced verdict block', () => {
  assert.deepEqual(parseReceiptVerdict('```yaml\nverdict: READY\np0: 0\n```\n'), { verdict: 'READY', p0: 0 })
  // An early NEEDS_FIX round followed by the final READY passes.
  assert.deepEqual(
    parseReceiptVerdict('```yaml\nverdict: NEEDS_FIX\np0: 2\n```\n\n...\n\n```yaml\nverdict: READY\np0: 0\n```\n'),
    { verdict: 'READY', p0: 0 },
  )
  // A later NEEDS_FIX block is the terminal one and wins.
  assert.deepEqual(
    parseReceiptVerdict('```yaml\nverdict: READY\np0: 0\n```\n\n...\n\n```yaml\nverdict: NEEDS_FIX\np0: 1\n```\n'),
    { verdict: 'NEEDS_FIX', p0: 1 },
  )
  // Lowercase values normalize; a missing p0 stays null.
  assert.deepEqual(parseReceiptVerdict('```\nverdict: ready\n```\n'), { verdict: 'READY', p0: null })
  // Lines outside a fenced block are prose, not the machine block.
  assert.equal(parseReceiptVerdict('verdict: READY\np0: 0\n'), null)
  assert.equal(parseReceiptVerdict('```\nno verdict here\n```\n'), null)
  assert.equal(parseReceiptVerdict(undefined), null)
  // CRLF receipts and tilde fences are valid.
  assert.deepEqual(parseReceiptVerdict('```yaml\r\nverdict: ready\r\np0: 0\r\n```\r\n'), { verdict: 'READY', p0: 0 })
  assert.deepEqual(parseReceiptVerdict('~~~yaml\nverdict: READY\np0: 0\n~~~\n'), { verdict: 'READY', p0: 0 })
  // `p0` must be a number: a word leaves it null, which the binding refuses.
  assert.deepEqual(parseReceiptVerdict('```yaml\nverdict: READY\np0: zero\n```\n'), { verdict: 'READY', p0: null })
})

test('a malformed or inline fence cannot hide a later NEEDS_FIX block', () => {
  // Regression: a stray opener used to swallow the next real block, leaving an
  // earlier READY as the "last" verdict.
  assert.deepEqual(
    parseReceiptVerdict('```yaml\nverdict: READY\np0: 0\n```\ntext ``` inline\n```yaml\nverdict: NEEDS_FIX\np0: 1\n```\n'),
    { verdict: 'NEEDS_FIX', p0: 1 },
  )
  // An inline triple-backtick span in prose is not a fence.
  assert.deepEqual(
    parseReceiptVerdict('```yaml\nverdict: NEEDS_FIX\np0: 1\n```\nThe word ```code``` is inline.\n'),
    { verdict: 'NEEDS_FIX', p0: 1 },
  )
  // A backtick fence whose info string contains a backtick is not an opener.
  assert.deepEqual(
    parseReceiptVerdict('``` foo ```\n```yaml\nverdict: READY\np0: 0\n```\n'),
    { verdict: 'READY', p0: 0 },
  )
  // A longer fence wraps the block; the inner yaml still carries the verdict.
  assert.deepEqual(
    parseReceiptVerdict('````markdown\n```yaml\nverdict: READY\np0: 0\n```\n````\n'),
    { verdict: 'READY', p0: 0 },
  )
  // An unclosed opener at the end is ignored rather than trusted.
  assert.deepEqual(
    parseReceiptVerdict('```yaml\nverdict: READY\np0: 0\n```\n```yaml\nverdict: NEEDS_FIX\np0: 1\n'),
    { verdict: 'NEEDS_FIX', p0: 1 },
  )
})

test('the prompt digest must be exactly 64 hex digits', () => {
  const digest = 'a'.repeat(64)
  const prompt = value => `[DSH-RELAY-BOOTSTRAP]\n交接文件：docs/relay/HANDOFF.md\nhandoff sha256：${value}\n`
  assert.equal(bootstrapInfo(prompt(digest)).sha, digest)
  assert.equal(bootstrapInfo(prompt(digest.slice(0, 63))), null)
  assert.equal(bootstrapInfo(prompt(`${digest}b`)), null, 'a 65th hex digit invalidates the prompt')
  assert.equal(bootstrapInfo(prompt(`${digest}z`)).sha, digest, 'a non-hex suffix does not')
})

test('isSha256 accepts only the complete 64-hex digest', () => {
  assert.equal(isSha256(SHA), true)
  assert.equal(isSha256(SHA.toUpperCase()), true)
  assert.equal(isSha256(SHA.slice(0, 16)), false)
  assert.equal(isSha256(`${SHA} `), true, 'trailing whitespace is trimmed')
  assert.equal(isSha256('g'.repeat(64)), false)
  assert.equal(isSha256(undefined), false)
})

test('bootstrapInfo also reads the prose binding a hand-composed bootstrap uses (0.7.3 online, session 283997e5)', () => {
  const digest = '0bc4e706b66d6e231fa181a8ccfa4bd3dc9488104a402ea47a726bf8458876ff'
  const file = 'docs/relay/HANDOFF_20261217_0930_a4b98b47.md'
  const prose = `【DSH RELAY BOOTSTRAP · relay-20261217094715-0bc4e706】你是接力会话的新 lead。\n\n**唯一入口**：先完整读取 \`${file}\`（sha256 \`${digest}\`，16,120 B；K3.1 Pro 复核 READY/P0=0；审批记录 \`${file}.approval.json\`）。`
  assert.deepEqual(bootstrapInfo(prose), { sha: digest, handoff: file })
  // The labelled form still wins when present, and keeps its exactness rules.
  assert.deepEqual(bootstrapInfo(`[DSH-RELAY-BOOTSTRAP]\n交接文件：${file}\nhandoff sha256：${digest}\n`), { sha: digest, handoff: file })
  assert.equal(bootstrapInfo(`交接文件：${file}\n（sha256 \`${digest}\`）`), null, 'a lone label is not completed by the prose form')
  assert.equal(bootstrapInfo(`handoff sha256：${digest}\n\`${file}\``), null)
  // The prose digest is held to the same strictness.
  assert.equal(bootstrapInfo(prose.replace(digest, digest.slice(0, 63))), null, '63 hex digits bind nothing')
  assert.equal(bootstrapInfo(prose.replace(digest, `${digest}b`)), null, 'a 65th hex digit invalidates the prose binding too')
  const capitalised = bootstrapInfo(prose.replace(digest, digest.toUpperCase()))
  assert.equal(capitalised?.sha, digest, 'a capitalised digest is the same digest')
  assert.equal(capitalised?.handoff, file)
  // The path must be a backticked Markdown file the digest follows directly.
  assert.equal(bootstrapInfo(prose.replace(`\`${file}\``, file)), null, 'an unquoted path binds nothing')
  assert.equal(bootstrapInfo(prose.replace('.md`', '.txt`')), null, 'a non-Markdown file is no handoff')
  const sized = bootstrapInfo(prose.replace('（sha256', '（16,120 B；sha256'))
  assert.equal(sized?.sha, digest, 'size may precede the digest inside the bracket')
  assert.equal(sized?.handoff, file)
  assert.equal(bootstrapInfo(prose.replace('（sha256', '（复核 READY；审批记录 `x`；sha256')), null, 'no backtick may sit between the path and the digest')
  assert.equal(bootstrapInfo(`先读 \`${file}\`（sha256 \`${digest.slice(0, 8)}…\`）`), null, 'an abbreviated digest binds nothing')
  assert.equal(bootstrapInfo(undefined), null)
})

test('K3 R1 P1-1: a label the lead wrote decides the branch even when it does not parse — a prose binding never stands in for it', () => {
  const digest = '0bc4e706b66d6e231fa181a8ccfa4bd3dc9488104a402ea47a726bf8458876ff'
  const other = '1'.repeat(64)
  const file = 'docs/relay/HANDOFF.md'
  const prose = `先读 \`${file}\`（sha256 \`${other}\`）`
  // A malformed digest label next to a well-formed prose binding: the label
  // is present, so the labelled branch applies, and it fails.
  assert.equal(bootstrapInfo(`handoff sha256：${digest}b\n${prose}`), null, '65 hex digits in the label')
  assert.equal(bootstrapInfo(`handoff sha256：${digest.slice(0, 63)}\n${prose}`), null, '63 hex digits in the label')
  assert.equal(bootstrapInfo(`handoff sha256：xyz\n${prose}`), null, 'a non-hex label')
  assert.equal(bootstrapInfo(`handoff sha256：\n${prose}`), null, 'an empty label')
  // A path label alone is not completed by the prose digest either.
  assert.equal(bootstrapInfo(`交接文件：${file}\n${prose}`), null, 'a lone path label')
  assert.equal(bootstrapInfo(`交接文件：${file}\nhandoff sha256：xyz`), null)
})

test('K3 R1 P2-1: exactly one prose binding — a decoy before the real one, or two bindings, bind nothing', () => {
  const digest = '0bc4e706b66d6e231fa181a8ccfa4bd3dc9488104a402ea47a726bf8458876ff'
  const other = '2'.repeat(64)
  const real = 'docs/relay/HANDOFF_20261217_0930_a4b98b47.md'
  const bind = (file, sha) => `先完整读取 \`${file}\`（sha256 \`${sha}\`，16,120 B）`
  assert.equal(bootstrapInfo(`${bind('docs/relay/DECOY.md', other)}\n\n${bind(real, digest)}`), null, 'a decoy before the real binding is ambiguous, and must not win')
  assert.equal(bootstrapInfo(`${bind(real, digest)}\n\n${bind(real, digest)}`), null, 'the same binding twice is still two')
  assert.equal(bootstrapInfo(bind(real, digest))?.handoff, real, 'one binding alone is read')
})

test('an approval without a receipt binding is refused as unbound', () => {
  const result = checkBinding({
    base: process.cwd(),
    handoffAbs: `${process.cwd()}/docs/relay/HANDOFF.md`,
    actualSha: SHA,
    approval: { schema: APPROVAL_SCHEMAS[1], handoff_sha256: SHA, verdict: 'READY', reviewer: 'kimi-a/k3.1-pro' },
  })
  assert.deepEqual(result.reasons.map(item => item.code), ['approval-review-unbound'])
  assert.equal(result.review, null)
  assert.match(result.reasons[0].message, /review_file/)
})

test('field-level checks name every independent mismatch', () => {
  const result = checkBinding({
    base: process.cwd(),
    handoffAbs: `${process.cwd()}/docs/relay/HANDOFF.md`,
    actualSha: SHA,
    approval: {
      schema: 'session-relay-approval/v9',
      handoff_sha256: SHA.slice(0, 32),
      verdict: 'NEEDS_FIX',
      reviewer: '',
      review_file: 'docs/relay/HANDOFF_REVIEW.md',
      review_sha256: 'b'.repeat(32),
    },
  })
  assert.deepEqual(result.reasons.map(item => item.code), [
    'approval-schema-unsupported',
    'approval-handoff-sha-invalid',
    'approval-verdict-not-ready',
    'approval-reviewer-missing',
    'approval-review-sha-invalid',
  ])
})

test('a descriptor that is not the validated file is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-gate-identity-'))
  try {
    const first = join(dir, 'first.txt')
    const second = join(dir, 'second.txt')
    writeFileSync(first, 'validated bytes')
    writeFileSync(second, 'different bytes')
    // The validated identity belongs to `first`; the path now resolves to
    // `second`, which is exactly a swap between validation and open.
    const validated = statSync(first)
    assert.deepEqual(
      readBounded({ abs: second, real: second, stat: validated }, 4096),
      { ok: false, code: 'changed' },
    )
    // The same file still reads, proving the identity check is not blanket.
    const same = statSync(second)
    const read = readBounded({ abs: second, real: second, stat: same }, 4096)
    assert.equal(read.ok, true)
    assert.equal(read.buffer.toString('utf8'), 'different bytes')
    // O_NOFOLLOW refuses a symbolic link even when it points at a valid file.
    const link = join(dir, 'link.txt')
    symlinkSync(second, link)
    assert.deepEqual(readBounded({ abs: link, real: link, stat: same }, 4096), { ok: false, code: 'symlink' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** A temp workspace root holding a handoff and a bound approval record. */
function approvalWorld(t, { receipt } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-gate-check-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = 'docs/relay/HANDOFF.md'
  const handoff = '# handoff (fixture)\n\nrelay_status: COMPLETE\n'
  mkdirSync(join(root, 'docs/relay'), { recursive: true })
  writeFileSync(join(root, file), handoff)
  const digest = sha256(handoff)
  const receiptText = receipt ?? `# K3 review (fixture)\n\n- 被审 handoff sha256：\`${digest}\`\n\n## 结论\n\n\`\`\`yaml\nverdict: READY\np0: 0\n\`\`\`\n`
  const reviewFile = 'docs/relay/HANDOFF_K3_REVIEW.md'
  writeFileSync(join(root, reviewFile), receiptText)
  writeApproval(root, file, {
    schema: 'session-relay-approval/v2',
    relay_id: 'relay-fixture-check-0001',
    handoff: file,
    handoff_sha256: digest,
    relay_status: 'COMPLETE',
    reviewer: 'kimi-a/k3.1-pro',
    verdict: 'READY',
    review_file: reviewFile,
    review_sha256: sha256(receiptText),
  })
  return { root, file, digest, reviewFile, receiptText }
}

test('checkApproval grants a handoff whose bound approval and fenced READY receipt agree', (t) => {
  const { root, file, digest, reviewFile, receiptText } = approvalWorld(t)
  const result = checkApproval({ root, handoff: file, sha256: digest })
  assert.equal(result.ok, true)
  assert.equal(result.status, 'grant')
  assert.equal(result.handoff, file)
  assert.equal(result.sha, digest)
  assert.deepEqual(result.proof, {
    handoff: file,
    sha: digest,
    reviewer: 'kimi-a/k3.1-pro',
    verdict: 'READY',
    relayId: 'relay-fixture-check-0001',
    review: { file: reviewFile, sha256: sha256(receiptText) },
  })
  // Without an expected sha the check still reads the document and binds it.
  const bare = checkApproval({ root, handoff: file })
  assert.equal(bare.ok, true)
  assert.equal(bare.sha, digest)
  // The shape is the one evaluateAt produces for the bootstrap gate.
  const evaluated = evaluateBootstrap({ root, cwd: root, prompt: `x\n交接文件：${file}\nhandoff sha256：${digest}\n` })
  assert.equal(evaluated.status, 'grant')
  assert.deepEqual(Object.keys(evaluated.proof), Object.keys(result.proof))
  assert.equal(evaluated.proof.review.sha256, result.proof.review.sha256)
})

test('checkApproval denies a receipt whose verdict lines sit outside a fence (the incident shape)', (t) => {
  const { root, file, digest } = approvalWorld(t)
  // The receipt is rebound to the bare-line text so only the fence rule fails.
  const bare = `# K3 review (fixture)\n\n- 被审 handoff sha256：\`${digest}\`\n\n## 结论\n\nverdict: READY\np0: 0\n`
  writeFileSync(join(root, 'docs/relay/HANDOFF_K3_REVIEW.md'), bare)
  writeApproval(root, file, {
    schema: 'session-relay-approval/v2',
    handoff: file,
    handoff_sha256: digest,
    reviewer: 'kimi-a/k3.1-pro',
    verdict: 'READY',
    review_file: 'docs/relay/HANDOFF_K3_REVIEW.md',
    review_sha256: sha256(bare),
  })
  const result = checkApproval({ root, handoff: file })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'deny')
  assert.ok(result.reasons.some(item => item.code === 'review-verdict-block-missing'), result.reasons.map(item => item.code).join(', '))
  // `parseReceiptVerdict` itself is unchanged: a bare line is still prose.
  assert.equal(parseReceiptVerdict(bare), null)
})

test('checkApproval names a missing approval record and refuses nothing else', (t) => {
  const { root, file, digest } = approvalWorld(t)
  unlinkSync(join(root, `${file}.approval.json`))
  const result = checkApproval({ root, handoff: file, sha256: digest })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'deny')
  assert.equal(result.sha, digest, 'the actual sha is reported so the caller can compare')
  assert.deepEqual(result.reasons.map(item => item.code), ['approval-missing'])
  assert.match(result.reasons[0].message, /approve/)
  // A custom suffix finds a record written under that name: it is read, and
  // then the binding is checked on its fields (here a legacy unbound record).
  const legacy = { handoff_sha256: digest, reviewer: 'kimi-a/k3.1-pro', verdict: 'READY' }
  writeFileSync(join(root, `${file}.other.json`), JSON.stringify(legacy))
  const suffixed = checkApproval({ root, handoff: file, approvalSuffix: '.other.json' })
  assert.equal(suffixed.ok, false)
  assert.deepEqual(suffixed.reasons.map(item => item.code), ['approval-review-unbound'], suffixed.reasons.map(item => item.code).join(', '))
  // Without that suffix the record is reported missing again.
  assert.deepEqual(checkApproval({ root, handoff: file }).reasons.map(item => item.code), ['approval-missing'])
  // A record that is not a JSON object is unreadable.
  writeFileSync(join(root, `${file}.approval.json`), '{ not json')
  assert.deepEqual(checkApproval({ root, handoff: file }).reasons.map(item => item.code), ['approval-unreadable'])
  writeFileSync(join(root, `${file}.approval.json`), '[1, 2]')
  assert.deepEqual(checkApproval({ root, handoff: file }).reasons.map(item => item.code), ['approval-unreadable'])
})

test('checkApproval refuses a wrong or malformed expected sha256 before the approval record', (t) => {
  const { root, file, digest } = approvalWorld(t)
  const wrong = checkApproval({ root, handoff: file, sha256: 'b'.repeat(64) })
  assert.equal(wrong.ok, false)
  assert.deepEqual(wrong.reasons.map(item => item.code), ['handoff-sha-mismatch'])
  assert.equal(wrong.sha, digest)
  // A malformed digest is refused as such, not reported as a mismatch.
  const short = checkApproval({ root, handoff: file, sha256: digest.slice(0, 12) })
  assert.deepEqual(short.reasons.map(item => item.code), ['expected-sha-invalid'])
  assert.equal(short.sha, digest)
  // Uppercase and surrounding whitespace are the same digest.
  assert.equal(checkApproval({ root, handoff: file, sha256: ` ${digest.toUpperCase()} ` }).ok, true)
})

test('checkApproval refuses an escaping handoff path without throwing', (t) => {
  const { root, file } = approvalWorld(t)
  for (const handoff of ['../x', '/etc/passwd', '', 'docs/relay/HANDOFF_MISSING.md']) {
    const result = checkApproval({ root, handoff })
    assert.equal(result.ok, false, JSON.stringify(handoff))
    assert.equal(result.status, 'deny')
    assert.equal(result.sha, null)
    assert.ok(result.reasons.length >= 1, JSON.stringify(handoff))
  }
  const outside = checkApproval({ root, handoff: '../x' })
  assert.equal(outside.reasons[0].code, 'handoff-outside-root')
  assert.equal(checkApproval({ root, handoff: file }).ok, true, 'the valid path still passes')
})

/** The live chain of 2026-12-24: the executor model is off the reviewer chain, DeepSeek is the only enabled reviewer. */
const DEEPSEEK_CHAIN = Object.freeze({
  strategy: 'first-available',
  effort: 'high',
  enforce: true,
  candidates: [
    { id: 'kimi-a/k3.2-flash', provider: 'kimi-a', model: 'k3.2-flash', enabled: false },
    { id: 'kimi-b/k3.2-flash', provider: 'kimi-b', model: 'k3.2-flash', enabled: false },
    { id: 'kimi-c/k3.2-flash', provider: 'kimi-c', model: 'k3.2-flash', enabled: false },
    { id: 'ollama/deepseek-v4.1-flash:1214', provider: 'ollama', model: 'deepseek-v4.1-flash:1214', enabled: true },
  ],
})

test('parseReceiptVerdict reads the reviewer line of the terminal block and keeps the { verdict, p0 } shape without one', () => {
  assert.deepEqual(parseReceiptVerdict('```yaml\nreviewer: deepseek-v4.1-flash:1214\nhandoff_sha256: abc\nverdict: READY\np0: 0\n```\n'), { verdict: 'READY', p0: 0, reviewer: 'deepseek-v4.1-flash:1214' })
  assert.deepEqual(parseReceiptVerdict('```yaml\nreviewer: "k3.2-flash"\nverdict: READY\np0: 0\n```\n'), { verdict: 'READY', p0: 0, reviewer: 'k3.2-flash' }, 'quotes are stripped')
  // Only the terminal block counts: an earlier round naming another reviewer is history.
  assert.deepEqual(
    parseReceiptVerdict('```yaml\nreviewer: k3.2-flash\nverdict: NEEDS_FIX\np0: 1\n```\n\n```yaml\nreviewer: deepseek-v4.1-flash:1214\nverdict: READY\np0: 0\n```\n'),
    { verdict: 'READY', p0: 0, reviewer: 'deepseek-v4.1-flash:1214' },
  )
  assert.deepEqual(parseReceiptVerdict('```yaml\nverdict: READY\np0: 0\n```\n'), { verdict: 'READY', p0: 0 }, 'no reviewer line: no key, so deepEqual callers are unaffected')
})

test('the gate binds the approval reviewer to the enabled chain: the 2026-12-23 K3.2 Flash relay is refused, DeepSeek is granted', (t) => {
  const { root, file, digest, reviewFile, receiptText } = approvalWorld(t)
  const record = reviewer => ({
    schema: 'session-relay-approval/v2',
    relay_id: 'relay-fixture-check-0001',
    handoff: file,
    handoff_sha256: digest,
    relay_status: 'COMPLETE',
    reviewer,
    verdict: 'READY',
    review_file: reviewFile,
    review_sha256: sha256(receiptText),
  })
  const codes = result => result.reasons.map(item => item.code)

  // Without a chain the gate keeps its byte-binding behaviour (the public
  // shape of 0.7.7 and earlier; also what a chain without an enabled
  // candidate degrades to).
  assert.equal(checkApproval({ root, handoff: file, sha256: digest }).ok, true)
  assert.equal(checkApproval({ root, handoff: file, reviewers: { candidates: [{ provider: 'kimi-a', model: 'k3.1-pro', enabled: false }] } }).ok, true, 'nothing enabled: not enforced')
  assert.equal(checkApproval({ root, handoff: file, reviewers: { ...DEEPSEEK_CHAIN, enforce: false } }).ok, true, 'enforce off: not enforced')

  // The fixture's kimi-a/k3.1-pro approval is not on the DeepSeek chain at all.
  const offChain = checkApproval({ root, handoff: file, sha256: digest, reviewers: DEEPSEEK_CHAIN })
  assert.equal(offChain.ok, false)
  assert.deepEqual(codes(offChain), ['approval-reviewer-not-in-chain'])
  assert.match(offChain.reasons[0].message, /kimi-a\/k3\.1-pro.*relay_reviewers\(action=pick\)/)
  assert.match(offChain.reasons[0].message, /已启用候选：ollama\/deepseek-v4\.1-flash:1214/)
  assert.equal(offChain.sha, digest)

  // The exact shape of the 2026-12-23 relay: the project tool wrote the bare
  // executor model, every kimi account of which is disabled on the chain.
  writeApproval(root, file, record('k3.2-flash'))
  const disabled = checkApproval({ root, handoff: file, reviewers: DEEPSEEK_CHAIN })
  assert.deepEqual(codes(disabled), ['approval-reviewer-disabled'])
  assert.match(disabled.reasons[0].message, /已全部禁用.*已启用候选：ollama\/deepseek-v4\.1-flash:1214/)
  writeApproval(root, file, record('kimi-a/k3.2-flash'))
  assert.deepEqual(codes(checkApproval({ root, handoff: file, reviewers: DEEPSEEK_CHAIN })), ['approval-reviewer-disabled'], 'naming the disabled account is refused too')

  // The enabled DeepSeek route passes in both spellings; the proof keeps the
  // record's own string.
  writeApproval(root, file, record('deepseek-v4.1-flash:1214'))
  const granted = checkApproval({ root, handoff: file, sha256: digest, reviewers: DEEPSEEK_CHAIN })
  assert.equal(granted.ok, true)
  assert.equal(granted.proof.reviewer, 'deepseek-v4.1-flash:1214')
  writeApproval(root, file, record('ollama/deepseek-v4.1-flash:1214'))
  assert.equal(checkApproval({ root, handoff: file, reviewers: DEEPSEEK_CHAIN }).ok, true)
  // The same model under a provider the chain does not carry is still off-chain.
  writeApproval(root, file, record('ollama-b/deepseek-v4.1-flash:1214'))
  assert.deepEqual(codes(checkApproval({ root, handoff: file, reviewers: DEEPSEEK_CHAIN })), ['approval-reviewer-not-in-chain'])

  // The bootstrap gate itself takes the same chain and names the reason first.
  writeApproval(root, file, record('k3.2-flash'))
  const evaluated = evaluateBootstrap({ root, cwd: root, prompt: `x\n交接文件：${file}\nhandoff sha256：${digest}\n`, reviewers: DEEPSEEK_CHAIN })
  assert.equal(evaluated.status, 'deny')
  assert.equal(evaluated.reasons[0].code, 'approval-reviewer-disabled')
  assert.equal(evaluateBootstrap({ root, cwd: root, prompt: `x\n交接文件：${file}\nhandoff sha256：${digest}\n`, reviewers: { ...DEEPSEEK_CHAIN, enforce: false } }).status, 'grant')
})

test('the receipt may not name a different reviewer than the approval record', (t) => {
  const { root, file, digest } = approvalWorld(t)
  const receiptWith = reviewerLine => `# review (fixture)\n\n- 被审 handoff sha256：\`${digest}\`\n\n## 结论\n\n\`\`\`yaml\n${reviewerLine}verdict: READY\np0: 0\n\`\`\`\n`
  const seal = (reviewer, receiptLine) => {
    const text = receiptWith(receiptLine)
    writeFileSync(join(root, 'docs/relay/HANDOFF_K3_REVIEW.md'), text)
    writeApproval(root, file, {
      schema: 'session-relay-approval/v2',
      handoff: file,
      handoff_sha256: digest,
      reviewer,
      verdict: 'READY',
      review_file: 'docs/relay/HANDOFF_K3_REVIEW.md',
      review_sha256: sha256(text),
    })
    return checkApproval({ root, handoff: file, reviewers: DEEPSEEK_CHAIN })
  }
  // Approval says DeepSeek, the receipt's terminal block says the executor
  // model: the review was not done by the reviewer the record claims.
  const split = seal('deepseek-v4.1-flash:1214', 'reviewer: k3.2-flash\n')
  assert.equal(split.ok, false)
  assert.deepEqual(split.reasons.map(item => item.code), ['review-reviewer-mismatch', 'review-reviewer-not-in-chain'])
  assert.match(split.reasons[0].message, /k3\.2\-flash.*deepseek-v4\.1-flash:1214/)
  // The same reviewer in two spellings is the same reviewer.
  assert.equal(seal('deepseek-v4.1-flash:1214', 'reviewer: ollama/deepseek-v4.1-flash:1214\n').ok, true)
  assert.equal(seal('ollama/deepseek-v4.1-flash:1214', 'reviewer: deepseek-v4.1-flash:1214\n').ok, true)
  // An account-qualified receipt matches the bare model of the record while
  // that account is enabled; both the record and the receipt must name an
  // enabled chain candidate and the same reviewer.
  const kimiOn = { ...DEEPSEEK_CHAIN, candidates: DEEPSEEK_CHAIN.candidates.map(candidate => ({ ...candidate, enabled: candidate.id !== 'kimi-c/k3.2-flash' })) }
  writeApproval(root, file, {
    schema: 'session-relay-approval/v2',
    handoff: file,
    handoff_sha256: digest,
    reviewer: 'k3.2-flash',
    verdict: 'READY',
    review_file: 'docs/relay/HANDOFF_K3_REVIEW.md',
    review_sha256: sha256(receiptWith('reviewer: kimi-a/k3.2-flash\n')),
  })
  writeFileSync(join(root, 'docs/relay/HANDOFF_K3_REVIEW.md'), receiptWith('reviewer: kimi-a/k3.2-flash\n'))
  assert.equal(checkApproval({ root, handoff: file, reviewers: kimiOn }).ok, true)
  // Another provider of the same model in the receipt is a different reviewer.
  // (P2-2 fix: both sides name `k3.2-flash`, both carry a provider, and both
  // accounts are enabled on the chain so only `sameReviewer` refuses it.)
  const twoEnabled = {
    ...DEEPSEEK_CHAIN,
    candidates: [
      { id: 'kimi-a/k3.2-flash', provider: 'kimi-a', model: 'k3.2-flash', enabled: true },
      { id: 'ollama/k3.2-flash', provider: 'ollama', model: 'k3.2-flash', enabled: true },
    ],
  }
  writeFileSync(join(root, 'docs/relay/HANDOFF_K3_REVIEW.md'), receiptWith('reviewer: ollama/k3.2-flash\n'))
  writeApproval(root, file, {
    schema: 'session-relay-approval/v2',
    handoff: file,
    handoff_sha256: digest,
    reviewer: 'kimi-a/k3.2-flash',
    verdict: 'READY',
    review_file: 'docs/relay/HANDOFF_K3_REVIEW.md',
    review_sha256: sha256(receiptWith('reviewer: ollama/k3.2-flash\n')),
  })
  assert.deepEqual(checkApproval({ root, handoff: file, reviewers: twoEnabled }).reasons.map(item => item.code), ['review-reviewer-mismatch'])
  // Without a chain the receipt's reviewer line is not compared (0.7.7 behaviour).
  writeFileSync(join(root, 'docs/relay/HANDOFF_K3_REVIEW.md'), receiptWith('reviewer: ollama/kimi-k3.2-flash\n'))
  writeApproval(root, file, {
    schema: 'session-relay-approval/v2',
    handoff: file,
    handoff_sha256: digest,
    reviewer: 'kimi-a/k3.2-flash',
    verdict: 'READY',
    review_file: 'docs/relay/HANDOFF_K3_REVIEW.md',
    review_sha256: sha256(receiptWith('reviewer: ollama/kimi-k3.2-flash\n')),
  })
  assert.equal(checkApproval({ root, handoff: file }).ok, true)
})

test('P0-1: a bare approval reviewer never lets an off-chain or disabled reviewer named in the receipt pass the gate', (t) => {
  const { root, file, digest } = approvalWorld(t)
  const receiptWith = reviewerLine => `# review (fixture)\n\n- 被审 handoff sha256：\`${digest}\`\n\n\`\`\`yaml\n${reviewerLine}verdict: READY\np0: 0\n\`\`\`\n`
  const seal = (recordReviewer, receiptReviewer, chain) => {
    const text = receiptWith(receiptReviewer === undefined ? '' : `reviewer: ${receiptReviewer}\n`)
    writeFileSync(join(root, 'docs/relay/HANDOFF_K3_REVIEW.md'), text)
    writeApproval(root, file, {
      schema: 'session-relay-approval/v2',
      handoff: file,
      handoff_sha256: digest,
      reviewer: recordReviewer,
      verdict: 'READY',
      review_file: 'docs/relay/HANDOFF_K3_REVIEW.md',
      review_sha256: sha256(text),
    })
    return checkApproval({ root, handoff: file, reviewers: chain })
  }

  // Repro 1 of the DS review: approval bare model, receipt names a provider the chain does not carry.
  const repro1 = seal('deepseek-v4.1-flash:1214', 'deepseek-account/deepseek-v4.1-flash:1214', DEEPSEEK_CHAIN)
  assert.equal(repro1.ok, false)
  assert.deepEqual(repro1.reasons.map(item => item.code), ['review-reviewer-not-in-chain'])
  assert.match(repro1.reasons[0].message, /不在当前复核方链中.*已启用候选：ollama\/deepseek-v4\.1-flash:1214/)

  // Repro 2 of the DS review: approval bare k3.2-flash (kimi-a enabled), receipt names disabled kimi-b.
  const kimiChain = {
    candidates: [
      { id: 'kimi-a/k3.2-flash', provider: 'kimi-a', model: 'k3.2-flash', enabled: true },
      { id: 'kimi-b/k3.2-flash', provider: 'kimi-b', model: 'k3.2-flash', enabled: false },
    ],
  }
  const repro2 = seal('k3.2-flash', 'kimi-b/k3.2-flash', kimiChain)
  assert.equal(repro2.ok, false)
  assert.deepEqual(repro2.reasons.map(item => item.code), ['review-reviewer-not-in-chain'])
  assert.match(repro2.reasons[0].message, /在复核方链中已被禁用.*已启用候选：kimi-a\/k3\.2-flash/)

  // Positive control: bare approval + enabled account in the receipt still grants.
  assert.equal(seal('k3.2-flash', 'kimi-a/k3.2-flash', kimiChain).ok, true)
  assert.equal(seal('deepseek-v4.1-flash:1214', 'ollama/deepseek-v4.1-flash:1214', DEEPSEEK_CHAIN).ok, true)

  // Both sides carry a provider of the same model under different enabled accounts -> mismatch.
  const bothEnabled = {
    candidates: [
      { id: 'kimi-a/k3.2-flash', provider: 'kimi-a', model: 'k3.2-flash', enabled: true },
      { id: 'kimi-b/k3.2-flash', provider: 'kimi-b', model: 'k3.2-flash', enabled: true },
    ],
  }
  const mismatch = seal('kimi-a/k3.2-flash', 'kimi-b/k3.2-flash', bothEnabled)
  assert.equal(mismatch.ok, false)
  assert.deepEqual(mismatch.reasons.map(item => item.code), ['review-reviewer-mismatch'])

  // `enforce: false` turns both the record and receipt chain checks off.
  assert.equal(seal('deepseek-v4.1-flash:1214', 'deepseek-account/deepseek-v4.1-flash:1214', { ...DEEPSEEK_CHAIN, enforce: false }).ok, true)
})

test('P1-1: custom candidate ids, slash-bearing bare model names and case-insensitive spelling agree between record and receipt', (t) => {
  const { root, file, digest } = approvalWorld(t)
  const seal = (recordReviewer, receiptReviewer, chain) => {
    const text = `# review (fixture)\n\n- sha256：\`${digest}\`\n\n\`\`\`yaml\nreviewer: ${receiptReviewer}\nverdict: READY\np0: 0\n\`\`\`\n`
    writeFileSync(join(root, 'docs/relay/HANDOFF_K3_REVIEW.md'), text)
    writeApproval(root, file, {
      schema: 'session-relay-approval/v2',
      handoff: file,
      handoff_sha256: digest,
      reviewer: recordReviewer,
      verdict: 'READY',
      review_file: 'docs/relay/HANDOFF_K3_REVIEW.md',
      review_sha256: sha256(text),
    })
    return checkApproval({ root, handoff: file, reviewers: chain })
  }

  const customId = {
    candidates: [{ id: 'primary', provider: 'ollama', model: 'deepseek-v4.1-flash:1214', enabled: true }],
  }
  assert.equal(seal('primary', 'ollama/deepseek-v4.1-flash:1214', customId).ok, true, 'custom id in record, provider/model in receipt')
  assert.equal(seal('ollama/deepseek-v4.1-flash:1214', 'primary', customId).ok, true, 'provider/model in record, custom id in receipt')
  assert.equal(seal('primary', 'deepseek-v4.1-flash:1214', customId).ok, true, 'custom id and bare model of the same candidate')

  const slashModel = {
    candidates: [
      { id: 'openrouter/meta-llama/llama-3.3-70b', provider: 'openrouter', model: 'meta-llama/llama-3.3-70b', enabled: true },
      { id: 'k3-primary', provider: 'openrouter', model: 'meta-llama/llama-3.3-70b', enabled: true },
    ],
  }
  // Bare model name containing `/` resolves via whole-string model match (step 3).
  const openRouterOnly = { candidates: slashModel.candidates.slice(0, 1) }
  assert.equal(seal('meta-llama/llama-3.3-70b', 'openrouter/meta-llama/llama-3.3-70b', openRouterOnly).ok, true)
  assert.equal(seal('openrouter/meta-llama/llama-3.3-70b', 'meta-llama/llama-3.3-70b', openRouterOnly).ok, true)
  assert.equal(seal('meta-llama/llama-3.3-70b', 'meta-llama/llama-3.3-70b', openRouterOnly).ok, true)

  // Case-insensitive provider and model.
  assert.equal(seal('Ollama/DeepSeek-V4.1-Flash:1214', 'ollama/deepseek-v4.1-flash:1214', DEEPSEEK_CHAIN).ok, true)
  assert.equal(seal('ollama/deepseek-v4.1-flash:1214', 'OLLAMA/DEEPSEEK-V4.1-FLASH:1214', DEEPSEEK_CHAIN).ok, true)
  assert.equal(seal('DEEPSEEK-V4.1-FLASH:1214', 'Ollama/DeepSeek-V4.1-Flash:1214', DEEPSEEK_CHAIN).ok, true)
})

test('P2-4: reviewer strings echoed in gate messages are capped at 120 characters plus ellipsis', (t) => {
  const { root, file, digest } = approvalWorld(t)
  const longRecord = 'off-chain-model-'.repeat(20)
  const recordResult = checkBinding({ base: root, handoffAbs: join(root, file), actualSha: digest, approval: { handoff_sha256: digest, reviewer: longRecord, verdict: 'READY' }, reviewers: DEEPSEEK_CHAIN })
  const recordMessage = recordResult.reasons.find(item => item.code === 'approval-reviewer-not-in-chain')?.message ?? ''
  assert.ok(recordMessage.includes(`${longRecord.slice(0, 120)}…`), 'the first 120 chars and an ellipsis are shown')
  assert.ok(!recordMessage.includes(longRecord), 'the full 400-char reviewer string is not echoed')
  assert.ok(recordMessage.length < 400)

  const longReceipt = 'deepseek-account/other-'.repeat(20)
  const text = `# review\n\n- sha256：\`${digest}\`\n\n\`\`\`yaml\nreviewer: ${longReceipt}\nverdict: READY\np0: 0\n\`\`\`\n`
  writeFileSync(join(root, 'docs/relay/HANDOFF_K3_REVIEW.md'), text)
  const receiptResult = checkBinding({
    base: root,
    handoffAbs: join(root, file),
    actualSha: digest,
    approval: { handoff_sha256: digest, reviewer: 'deepseek-v4.1-flash:1214', verdict: 'READY', review_file: 'docs/relay/HANDOFF_K3_REVIEW.md', review_sha256: sha256(text) },
    reviewers: DEEPSEEK_CHAIN,
  })
  const receiptMessages = receiptResult.reasons.filter(item => item.code.startsWith('review-reviewer-')).map(item => item.message)
  assert.ok(receiptMessages.length > 0)
  for (const message of receiptMessages) {
    assert.ok(message.includes(`${longReceipt.slice(0, 120)}…`))
    assert.ok(!message.includes(longReceipt))
  }
  // Boundary: exactly 120 characters are echoed verbatim, 121 gets the ellipsis.
  const exact120 = `x${'a'.repeat(119)}`
  const exact121 = `x${'a'.repeat(120)}`
  const m120 = checkBinding({ base: root, handoffAbs: join(root, file), actualSha: digest, approval: { handoff_sha256: digest, reviewer: exact120, verdict: 'READY' }, reviewers: DEEPSEEK_CHAIN }).reasons[0].message
  const m121 = checkBinding({ base: root, handoffAbs: join(root, file), actualSha: digest, approval: { handoff_sha256: digest, reviewer: exact121, verdict: 'READY' }, reviewers: DEEPSEEK_CHAIN }).reasons[0].message
  assert.ok(m120.includes(`「${exact120}」`))
  assert.ok(m121.includes(`「${exact120}…」`))
})

test('a receipt without a `reviewer:` line is still checked for byte binding while only the record goes through the chain', (t) => {
  const { root, file, digest, receiptText, reviewFile } = approvalWorld(t)
  assert.equal(parseReceiptVerdict(receiptText).reviewer, undefined)
  writeApproval(root, file, {
    schema: 'session-relay-approval/v2',
    handoff: file,
    handoff_sha256: digest,
    reviewer: 'ollama/deepseek-v4.1-flash:1214',
    verdict: 'READY',
    review_file: reviewFile,
    review_sha256: sha256(receiptText),
  })
  assert.equal(checkApproval({ root, handoff: file, reviewers: DEEPSEEK_CHAIN }).ok, true)
})
