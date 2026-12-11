/**
 * The pure parts of the bootstrap approval gate: the machine-readable review
 * verdict block and the field-level approval checks. File binding, path safety
 * and the end-to-end decision are covered by bootstrap.test.mjs.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { APPROVAL_SCHEMAS, checkBinding, isSha256, parseReceiptVerdict, readBounded } from '../src/handoff-gate.js'
import { bootstrapInfo } from '../src/protocol.js'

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
