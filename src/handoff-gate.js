/**
 * Bootstrap approval gate: the byte binding between the handoff document, its
 * approval record and the reviewer receipt.
 *
 * A bootstrap session is auto-elevated only when all of these agree:
 *
 * 1. the prompt names a handoff inside the workspace and its sha256;
 * 2. the handoff bytes hash to that sha256;
 * 3. the approval record sits next to the handoff and names the same sha256;
 * 4. `approval.verdict` is READY;
 * 5. `review_file` / `review_sha256` bind a receipt inside the workspace;
 * 6. the receipt contains the handoff sha256;
 * 7. the receipt's last machine-readable block is `verdict: READY`, `p0: 0`.
 * 8. unless `reviewers.enforce` is off, the reviewer the approval record
 *    names is an **enabled** candidate of the configured reviewer chain,
 *    the reviewer named in the receipt's terminal block (`reviewer:` line,
 *    when present) is also an enabled chain candidate, and the two name
 *    the same reviewer.
 *
 * What this proves is process compliance, not review quality: the sealing
 * session writes both the approval record and the receipt, so the gate raises
 * the cost of a missing or inconsistent review but cannot prove a review
 * happened. See the security section of README.md.
 * Rule 8 binds the reviewer to the chain the user configured: a relay sealed
 * with a model the chain does not carry (or carries disabled) is refused the
 * auto-grant until it is re-reviewed on the chain.
 *
 * Everything is read-only, synchronous and bounded so the plugin keeps its
 * promise of never writing the workspace:
 *
 * - path resolution checks lexical containment, realpath containment and
 *   refuses a symbolic link as the final component;
 * - every file is opened, fstat'ed and read through that descriptor, so the
 *   bytes that were hashed are the bytes that were checked;
 * - handoff / approval / receipt each have an independent size cap.
 *
 * A gate failure is a denial of *auto-grant*, never of execution.
 */

import { createHash } from 'node:crypto'
import {
  constants as fsConstants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

import { bootstrapInfo } from './protocol.js'
import { checkReviewerChain, enabledChainLabel, normalizeCandidates, parseReviewerName } from './reviewers.js'
import { pathWithin } from './workspaces.js'

export const HANDOFF_MAX_BYTES = 5 * 1024 * 1024
export const APPROVAL_MAX_BYTES = 256 * 1024
export const REVIEW_MAX_BYTES = 512 * 1024
/** The approval record schemas this version understands. */
export const APPROVAL_SCHEMAS = Object.freeze(['session-relay-approval/v1', 'session-relay-approval/v2'])
export const READY_VERDICT = 'READY'
export const REASON_LIMIT = 8
const SHA256_HEX = /^[0-9a-f]{64}$/i
const PATH_MAX = 4096
/**
 * `O_NOFOLLOW` refuses a symbolic link swapped in after the path checks and
 * `O_NONBLOCK` keeps `open` from blocking on a FIFO or device node; both are
 * absent on some platforms, where the `fstat` checks still apply.
 */
const OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)
/** A fence line: up to 3 spaces, at least 3 backticks or tildes, then the rest. */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

const PATH_LABEL = Object.freeze({ handoff: 'handoff', approval: '审批记录', review: '复核回执' })
const PATH_MESSAGE = Object.freeze({
  missing: '不存在或不可达',
  'too-large': '超过大小上限',
  symlink: '是符号链接，提权校验不跟随符号链接',
  'outside-root': '不在工作区内',
  'not-file': '不是普通文件',
  'invalid-path': '路径非法（为空、越界或含控制字符）',
  unreadable: '无法完整读取',
  changed: '在读取过程中发生变化',
  'root-missing': '工作区根目录不可达',
})

/** A single reason, carried as a stable code plus a Chinese sentence. */
function reason(code, message) {
  return { code, message }
}

function pathReason(prefix, code) {
  const label = PATH_LABEL[prefix] ?? prefix
  return reason(`${prefix}-${code}`, `${label}${PATH_MESSAGE[code] ?? PATH_MESSAGE.unreadable}`)
}

export function isSha256(value) {
  return typeof value === 'string' && SHA256_HEX.test(value.trim())
}

/**
 * Resolve `input` against `base` and prove the result stays inside `root`.
 * `root` and `base` are the same directory for every caller here, but keeping
 * them separate documents that containment and resolution are distinct.
 *
 * The returned `stat` is the validated identity of the file: `readBounded`
 * opens the canonical `real` path and refuses a descriptor whose `dev`/`ino`
 * differ, so a path swapped between this check and the read is rejected.
 *
 * @returns {{ ok: true, abs: string, real: string, stat: import('node:fs').Stats } | { ok: false, code: string }}
 */
function resolveFile({ root, base, path: input }) {
  const value = typeof input === 'string' ? input.trim() : ''
  if (value === '' || value.length > PATH_MAX || /[\0\r\n]/.test(value)) return { ok: false, code: 'invalid-path' }
  let realRoot
  try {
    realRoot = realpathSync(root)
  } catch {
    return { ok: false, code: 'root-missing' }
  }
  let abs
  try {
    abs = resolve(base, value)
  } catch {
    return { ok: false, code: 'invalid-path' }
  }
  // Lexical containment first: `..` must not climb out of the workspace.
  if (!pathWithin(root, abs)) return { ok: false, code: 'outside-root' }
  let real
  try {
    real = realpathSync(abs)
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, code: 'missing' }
    return { ok: false, code: 'unreadable' }
  }
  // Realpath containment: a symlinked parent may not lead outside either.
  if (!pathWithin(realRoot, real)) return { ok: false, code: 'outside-root' }
  let stat
  try {
    stat = lstatSync(abs)
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, code: 'missing' }
    return { ok: false, code: 'unreadable' }
  }
  if (stat.isSymbolicLink()) return { ok: false, code: 'symlink' }
  if (!stat.isFile()) return { ok: false, code: 'not-file' }
  return { ok: true, abs, real, stat }
}

/**
 * Read one file through a single descriptor. The size is checked before the
 * read, so an oversized file is rejected without allocating its bytes; the
 * descriptor must match the identity that was validated and is re-stat'ed
 * afterwards, so a swapped or concurrently rewritten file is detected.
 *
 * @param {{ abs: string, real: string, stat: import('node:fs').Stats }} resolved
 * @returns {{ ok: true, buffer: Buffer, size: number } | { ok: false, code: string }}
 */
export function readBounded(resolved, limit) {
  let fd
  try {
    fd = openSync(resolved.real, OPEN_FLAGS)
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, code: 'missing' }
    if (error?.code === 'ELOOP' || error?.code === 'EMLINK') return { ok: false, code: 'symlink' }
    return { ok: false, code: 'unreadable' }
  }
  try {
    const before = fstatSync(fd)
    if (!before.isFile()) return { ok: false, code: 'not-file' }
    // The descriptor must be the exact file that was validated: a path that was
    // replaced after the checks resolves to a different inode and is refused.
    if (before.dev !== resolved.stat.dev || before.ino !== resolved.stat.ino) return { ok: false, code: 'changed' }
    if (before.size > limit) return { ok: false, code: 'too-large' }
    const buffer = Buffer.alloc(before.size)
    let offset = 0
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, offset)
      if (read <= 0) break
      offset += read
    }
    if (offset !== buffer.length) return { ok: false, code: 'unreadable' }
    const after = fstatSync(fd)
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) return { ok: false, code: 'changed' }
    return { ok: true, buffer, size: before.size }
  } catch {
    return { ok: false, code: 'unreadable' }
  } finally {
    try {
      closeSync(fd)
    } catch {
      /* the read result already stands */
    }
  }
}

/**
 * The last fenced code block that carries a `verdict:` line. Earlier blocks
 * (one per review round) are ignored, so an early NEEDS_FIX followed by a
 * final READY passes; a later NEEDS_FIX block wins.
 *
 * Fences are recognized line by line the way Markdown does: an opening fence
 * starts a line (≤ 3 spaces, ≥ 3 backticks or tildes) and its info string may
 * not contain a backtick; a closing fence must be a line of the same character,
 * at least as long, with nothing but whitespace after it. That keeps an inline
 * ` ``` ` span, a stray unpaired fence or a nested longer fence from being
 * mistaken for the block delimiter — a malformed fence can no longer hide a
 * later NEEDS_FIX and leave an earlier READY as "the last block".
 *
 * @returns {{ verdict: string, p0: number|null, reviewer?: string } | null}
 */
export function parseReceiptVerdict(text) {
  if (typeof text !== 'string') return null
  const lines = text.split(/\r?\n/)
  let found = null
  for (let index = 0; index < lines.length; index += 1) {
    const opening = FENCE_OPEN.exec(lines[index])
    if (opening === null) continue
    const char = opening[1][0]
    // A backtick fence info string may not contain a backtick: such a line is
    // inline code in prose, not the start of a block.
    if (char === '`' && opening[2].includes('`')) continue
    const length = opening[1].length
    let end = index + 1
    for (; end < lines.length; end += 1) {
      const closing = FENCE_CLOSE.exec(lines[end])
      if (closing !== null && closing[1][0] === char && closing[1].length >= length) break
    }
    // An unclosed fence runs to the end of the document (as in Markdown), so a
    // receipt truncated mid-block is still read rather than silently ignored.
    const block = lines.slice(index + 1, end)
    let verdict = null
    let p0 = null
    let reviewer = null
    for (const line of block) {
      const parsedVerdict = /^\s*verdict\s*:\s*([A-Za-z_]+)\s*$/.exec(line)
      if (parsedVerdict !== null) verdict = parsedVerdict[1].toUpperCase()
      const parsedP0 = /^\s*p0\s*:\s*(\d+)\s*$/.exec(line)
      if (parsedP0 !== null) p0 = Number(parsedP0[1])
      const parsedReviewer = /^\s*reviewer\s*:\s*(.+?)\s*$/.exec(line)
      if (parsedReviewer !== null) reviewer = parsedReviewer[1].replace(/^["'`]|["'`]$/g, '')
    }
    if (verdict !== null) {
      found = { verdict, p0 }
      // The key is omitted when the block names no reviewer, so callers that
      // compare the whole object keep the `{ verdict, p0 }` shape.
      if (reviewer !== null) found.reviewer = reviewer
    }
    if (end >= lines.length) break
    index = end
  }
  return found
}

/** Cap a reviewer string echoed into a reason message (P2-4: 120 chars + …). */
function clipReviewer(value) {
  const text = String(value ?? '')
  return text.length > 120 ? `${text.slice(0, 120)}…` : text
}

/**
 * Whether two free-form reviewer strings name the same reviewer. Both sides
 * are first resolved through `parseReviewerName` against the chain: when both
 * resolve to candidates, they are the same reviewer iff they share a candidate
 * `id`. Otherwise the fallback compares `{provider, model}` case-insensitively:
 * a bare model name matches any `provider/model` of that model (the project
 * tool writes `k3.2-flash`, a receipt may name the account); two explicit
 * providers must agree.
 */
function sameReviewer(left, right, candidates) {
  const list = Array.isArray(candidates) ? candidates : normalizeCandidates(candidates ?? {})
  const leftMatches = parseReviewerName(left, list)
  const rightMatches = parseReviewerName(right, list)
  if (leftMatches.length > 0 && rightMatches.length > 0) {
    const rightIds = new Set(rightMatches.map(candidate => candidate.id))
    return leftMatches.some(candidate => rightIds.has(candidate.id))
  }
  const key = value => {
    const text = typeof value === 'string' ? value.trim() : ''
    const slash = text.indexOf('/')
    return slash > 0 && slash < text.length - 1
      ? { provider: text.slice(0, slash).toLowerCase(), model: text.slice(slash + 1).toLowerCase() }
      : { provider: null, model: text.toLowerCase() }
  }
  const a = key(left)
  const b = key(right)
  if (a.model !== b.model) return false
  return a.provider === null || b.provider === null || a.provider === b.provider
}

/** Resolve the receipt: first root-relative, then beside the handoff (archive). */
function resolveReview({ base, handoffAbs, reviewFile }) {
  const direct = resolveFile({ root: base, base, path: reviewFile })
  if (direct.ok) return direct
  const sibling = resolveFile({ root: base, base, path: join(dirname(handoffAbs), basename(reviewFile)) })
  return sibling.ok ? sibling : direct
}

/**
 * Check the approval record and the receipt it binds.
 *
 * The reviewer chain is checked only when a `reviewers` config block is passed
 * in and its `enforce` is not `false`; callers that omit it keep the byte
 * binding alone.
 *
 * @param {{ base: string, handoffAbs: string, actualSha: string, approval: object, reviewers?: object }} options
 * @returns {{ reasons: Array<{code: string, message: string}>, review: {file: string, sha256: string}|null }}
 */
export function checkBinding({ base, handoffAbs, actualSha, approval, reviewers }) {
  const reasons = []
  const add = (code, message) => {
    if (!reasons.some(item => item.code === code)) reasons.push(reason(code, message))
  }

  const schema = approval?.schema
  if (schema !== undefined && schema !== null && !APPROVAL_SCHEMAS.includes(schema)) {
    add('approval-schema-unsupported', `审批记录 schema 不受支持：${String(schema).slice(0, 60)}`)
  }

  const recordSha = typeof approval?.handoff_sha256 === 'string' ? approval.handoff_sha256.trim().toLowerCase() : ''
  if (!isSha256(recordSha)) {
    add('approval-handoff-sha-invalid', '审批记录的 handoff_sha256 必须是完整的 64 位十六进制（不接受缩写哈希）')
  } else if (recordSha !== actualSha) {
    add('approval-handoff-sha-mismatch', '审批记录的 handoff_sha256 与实际 handoff 不一致')
  }

  const verdict = typeof approval?.verdict === 'string' ? approval.verdict.trim().toUpperCase() : ''
  if (verdict !== READY_VERDICT) {
    add('approval-verdict-not-ready', `审批记录的 verdict 必须是 READY（当前：${verdict || '缺失'}）`)
  }

  const reviewer = typeof approval?.reviewer === 'string' ? approval.reviewer.trim() : ''
  if (reviewer === '') add('approval-reviewer-missing', '审批记录缺少 reviewer')
  const chainEnforced = reviewers !== undefined && reviewers !== null && reviewers.enforce !== false
  const enabledLabel = chainEnforced ? enabledChainLabel(reviewers) : ''
  if (chainEnforced && reviewer !== '') {
    const chain = checkReviewerChain(reviewer, reviewers)
    if (chain.enforced && !chain.ok) {
      add(
        chain.reason === 'reviewer-disabled' ? 'approval-reviewer-disabled' : 'approval-reviewer-not-in-chain',
        chain.reason === 'reviewer-disabled'
          ? `审批记录的 reviewer「${clipReviewer(reviewer)}」该写法命中的候选在复核方链中已全部禁用；用 relay_reviewers(action=pick) 选定的已启用候选重新复核；已启用候选：${enabledLabel}`
          : `审批记录的 reviewer「${clipReviewer(reviewer)}」不在当前复核方链中；用 relay_reviewers(action=pick) 选定的已启用候选重新复核；已启用候选：${enabledLabel}`,
      )
    }
  }

  const reviewFile = typeof approval?.review_file === 'string' ? approval.review_file.trim() : ''
  const reviewSha = typeof approval?.review_sha256 === 'string' ? approval.review_sha256.trim().toLowerCase() : ''
  if (reviewFile === '' || reviewSha === '') {
    add(
      'approval-review-unbound',
      '审批记录没有绑定复核回执（需要 review_file 与完整的 review_sha256）；这是旧格式，请重新复核并生成新审批',
    )
    return { reasons: reasons.slice(0, REASON_LIMIT), review: null }
  }
  if (!isSha256(reviewSha)) {
    add('approval-review-sha-invalid', '审批记录的 review_sha256 必须是完整的 64 位十六进制（不接受缩写哈希）')
    return { reasons: reasons.slice(0, REASON_LIMIT), review: null }
  }

  const resolved = resolveReview({ base, handoffAbs, reviewFile })
  if (!resolved.ok) {
    reasons.push(pathReason('review', resolved.code))
    return { reasons: reasons.slice(0, REASON_LIMIT), review: null }
  }
  const read = readBounded(resolved, REVIEW_MAX_BYTES)
  if (!read.ok) {
    reasons.push(pathReason('review', read.code))
    return { reasons: reasons.slice(0, REASON_LIMIT), review: null }
  }
  const actualReviewSha = createHash('sha256').update(read.buffer).digest('hex')
  const text = read.buffer.toString('utf8')
  const relFile = relative(base, resolved.abs).split(sep).join('/') || basename(resolved.abs)
  const review = { file: relFile, sha256: actualReviewSha }
  if (actualReviewSha !== reviewSha) {
    add('review-sha-mismatch', '复核回执的 sha256 与审批记录里的 review_sha256 不一致')
  }
  if (!text.toLowerCase().includes(actualSha)) {
    add('review-handoff-sha-missing', '复核回执没有包含被审 handoff 的完整 sha256，无法证明它审的是这份文件')
  }
  const final = parseReceiptVerdict(text)
  if (final === null) {
    add('review-verdict-block-missing', '复核回执缺少机器可读的终审块（```yaml 代码块中的 verdict / p0）')
  } else {
    if (final.verdict !== READY_VERDICT) add('review-verdict-not-ready', `复核回执的终审 verdict 必须是 READY（当前：${final.verdict}）`)
    if (final.p0 === null) add('review-p0-missing', '复核回执的终审块缺少 p0')
    else if (final.p0 !== 0) add('review-p0-not-zero', `复核回执的终审 p0 必须为 0（当前：${final.p0}）`)
    if (final.verdict !== verdict) add('review-verdict-mismatch', '复核回执的终审 verdict 与审批记录的 verdict 不一致')
    if (chainEnforced && typeof final.reviewer === 'string' && final.reviewer.trim() !== '') {
      if (reviewer !== '' && !sameReviewer(final.reviewer, reviewer, normalizeCandidates(reviewers))) {
        add('review-reviewer-mismatch', `复核回执终审块的 reviewer「${clipReviewer(final.reviewer)}」与审批记录的 reviewer「${clipReviewer(reviewer)}」不一致`)
      }
      const receiptChain = checkReviewerChain(final.reviewer, reviewers)
      if (receiptChain.enforced && !receiptChain.ok) {
        add(
          'review-reviewer-not-in-chain',
          receiptChain.reason === 'reviewer-disabled'
            ? `复核回执终审块指名的复核方「${clipReviewer(final.reviewer)}」在复核方链中已被禁用；用 relay_reviewers(action=pick) 选定的已启用候选重新复核；已启用候选：${enabledLabel}`
            : `复核回执终审块指名的复核方「${clipReviewer(final.reviewer)}」不在当前复核方链中；用 relay_reviewers(action=pick) 选定的已启用候选重新复核；已启用候选：${enabledLabel}`,
        )
      }
    }
  }
  return { reasons: reasons.slice(0, REASON_LIMIT), review }
}

function deny(info, reasons) {
  return { status: 'deny', handoff: info.handoff, sha: info.sha, reasons: reasons.slice(0, REASON_LIMIT) }
}

/** Verify one base directory (workspace root, or the session cwd as fallback). */
function evaluateAt(base, info, approvalSuffix, reviewers) {
  const handoff = resolveFile({ root: base, base, path: info.handoff })
  if (!handoff.ok) return deny(info, [pathReason('handoff', handoff.code)])

  const approvalCandidate = resolveFile({ root: base, base, path: `${handoff.abs}${approvalSuffix}` })
  if (!approvalCandidate.ok) return deny(info, [pathReason('approval', approvalCandidate.code)])
  const approvalRead = readBounded(approvalCandidate, APPROVAL_MAX_BYTES)
  if (!approvalRead.ok) return deny(info, [pathReason('approval', approvalRead.code)])
  let approval
  try {
    approval = JSON.parse(approvalRead.buffer.toString('utf8'))
  } catch {
    return deny(info, [reason('approval-unreadable', '审批记录不是合法 JSON')])
  }
  if (approval === null || typeof approval !== 'object' || Array.isArray(approval)) {
    return deny(info, [reason('approval-unreadable', '审批记录必须是 JSON 对象')])
  }

  const handoffRead = readBounded(handoff, HANDOFF_MAX_BYTES)
  if (!handoffRead.ok) return deny(info, [pathReason('handoff', handoffRead.code)])
  const actualSha = createHash('sha256').update(handoffRead.buffer).digest('hex')
  if (actualSha !== info.sha) {
    return deny(info, [reason('handoff-sha-mismatch', 'handoff 的实际 sha256 与提示词里的 sha256 不一致')])
  }

  const binding = checkBinding({ base, handoffAbs: handoff.abs, actualSha, approval, reviewers })
  if (binding.reasons.length > 0) return deny({ ...info, sha: actualSha }, binding.reasons)
  return {
    status: 'grant',
    proof: {
      handoff: info.handoff,
      sha: actualSha,
      reviewer: approval.reviewer.trim(),
      verdict: READY_VERDICT,
      relayId: typeof approval.relay_id === 'string' ? approval.relay_id : null,
      review: binding.review,
    },
  }
}

/**
 * Read-only pre-flight check of the handoff, its approval record and the
 * bound reviewer receipt against a workspace root. Uses the exact same path,
 * bounded-read and binding rules as `evaluateBootstrap`, without writing any
 * file or ledger entry.
 *
 * @param {{ root?: string, handoff?: string, sha256?: string, approvalSuffix?: string, reviewers?: object }} options
 *   `reviewers` is the configured chain; when passed with `enforce` not false,
 *   an approval whose reviewer is outside the enabled chain is refused.
 * @returns {{ ok: false, status: 'deny', handoff: string, sha: string|null, reasons: Array<{code: string, message: string}> }
 *   | { ok: true, status: 'grant', handoff: string, sha: string, proof: object }}
 */
export function checkApproval({ root, handoff, sha256, approvalSuffix = '.approval.json', reviewers } = {}) {
  const handoffRel = typeof handoff === 'string' ? handoff.trim() : ''
  const fail = (sha, reasons, rel = handoffRel) => ({
    ok: false,
    status: 'deny',
    handoff: rel,
    sha,
    reasons: reasons.slice(0, REASON_LIMIT),
  })

  const resolvedHandoff = resolveFile({ root, base: root, path: handoff })
  if (!resolvedHandoff.ok) return fail(null, [pathReason('handoff', resolvedHandoff.code)])

  const relHandoff = relative(root, resolvedHandoff.abs).split(sep).join('/') || handoffRel
  const handoffRead = readBounded(resolvedHandoff, HANDOFF_MAX_BYTES)
  if (!handoffRead.ok) return fail(null, [pathReason('handoff', handoffRead.code)], relHandoff)
  const actualSha = createHash('sha256').update(handoffRead.buffer).digest('hex')

  if (sha256 !== undefined && sha256 !== null) {
    if (!isSha256(sha256)) {
      return fail(actualSha, [reason('expected-sha-invalid', '调用方给的 sha256 不是 64 位十六进制')], relHandoff)
    }
    if (sha256.trim().toLowerCase() !== actualSha) {
      return fail(actualSha, [reason('handoff-sha-mismatch', '调用方给的 sha256 与实际 handoff 不一致')], relHandoff)
    }
  }

  const approvalCandidate = resolveFile({ root, base: root, path: `${resolvedHandoff.abs}${approvalSuffix}` })
  if (!approvalCandidate.ok) {
    if (approvalCandidate.code === 'missing') {
      return fail(actualSha, [reason('approval-missing', `审批记录不存在（${approvalSuffix}）；先运行 approve 生成审批记录`)], relHandoff)
    }
    return fail(actualSha, [pathReason('approval', approvalCandidate.code)], relHandoff)
  }
  const approvalRead = readBounded(approvalCandidate, APPROVAL_MAX_BYTES)
  if (!approvalRead.ok) return fail(actualSha, [pathReason('approval', approvalRead.code)], relHandoff)

  let approval
  try {
    approval = JSON.parse(approvalRead.buffer.toString('utf8'))
  } catch {
    return fail(actualSha, [reason('approval-unreadable', '审批记录不是合法 JSON')], relHandoff)
  }
  if (approval === null || typeof approval !== 'object' || Array.isArray(approval)) {
    return fail(actualSha, [reason('approval-unreadable', '审批记录必须是 JSON 对象')], relHandoff)
  }

  const binding = checkBinding({ base: root, handoffAbs: resolvedHandoff.abs, actualSha, approval, reviewers })
  if (binding.reasons.length > 0) return fail(actualSha, binding.reasons, relHandoff)

  return {
    ok: true,
    status: 'grant',
    handoff: relHandoff,
    sha: actualSha,
    proof: {
      handoff: relHandoff,
      sha: actualSha,
      reviewer: approval.reviewer.trim(),
      verdict: READY_VERDICT,
      relayId: typeof approval.relay_id === 'string' ? approval.relay_id : null,
      review: binding.review,
    },
  }
}

/**
 * Evaluate a bootstrap prompt.
 *
 * @param {{ root?: string, cwd?: string, prompt?: string, approvalSuffix?: string, reviewers?: object }} options
 *   `reviewers` is the configured chain; when passed with `enforce` not false,
 *   an approval whose reviewer is outside the enabled chain is refused.
 * @returns {{ status: 'none' }
 *   | { status: 'deny', handoff: string, sha: string, reasons: Array<{code: string, message: string}> }
 *   | { status: 'grant', proof: object }}
 */
export function evaluateBootstrap({ root, cwd, prompt, approvalSuffix = '.approval.json', reviewers } = {}) {
  const info = bootstrapInfo(prompt)
  if (info === null) return { status: 'none' }
  const bases = []
  for (const base of [root, cwd]) {
    if (typeof base === 'string' && base !== '' && !bases.includes(base)) bases.push(base)
  }
  const denials = []
  for (const base of bases) {
    const result = evaluateAt(base, info, approvalSuffix, reviewers)
    if (result.status === 'grant') return result
    if (result.status === 'deny') denials.push(result)
  }
  return denials.length > 0 ? denials[0] : { status: 'none' }
}
