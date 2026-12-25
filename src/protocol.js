/**
 * Relay protocol shared by the live guard (index.js) and the log backfill
 * (backfill.js).
 *
 * Keeping the message markers, the schedule-framing decoder and the message
 * builders in one module is what lets live and backfilled events agree on
 * identity: the guard stamps every injected message with a plugin-generated id
 * and a machine-readable `relay-meta` trailer, and the backfill reads exactly
 * those two things back out of the session log.
 */

import { randomUUID } from 'node:crypto'

/** `source.kind` of every message this plugin folds into a step. */
export const RELAY_SOURCE = 'session-relay'
/** Distinct source kind of the bootstrap gate notice: it must not suppress `relay_due`. */
export const GATE_SOURCE = 'session-relay-gate'
/** Distinct source kind of the decision-gate rule and nudge: must not suppress `relay_due`. */
export const DECISION_SOURCE = 'session-relay-decision'
export const RELAY_DUE_MARKER = '[SESSION-RELAY]'
export const FAILOVER_MARKER = '[DSH-RELAY-FAILOVER]'
export const HANDOFF_GATE_MARKER = '[DSH-RELAY-GATE]'
export const DECISION_MARKER = '[DSH-RELAY-DECISION]'
export const DEFAULT_BOOTSTRAP_MARKER = '[DSH-RELAY-BOOTSTRAP]'
/**
 * The bracket-less spelling a lead may write when it composes the bootstrap
 * by hand instead of printing it with the project's relay tool:
 * `【DSH RELAY BOOTSTRAP · relay-20261217094715-0bc4e706】你是…`. It is the
 * same word as `DEFAULT_BOOTSTRAP_MARKER` with the punctuation a model drops
 * when it turns the marker into prose, so a prompt opening with it is a
 * bootstrap of the default policy too (0.7.3 online: session 283997e5 was
 * relayed with this spelling, matched no gate, and sat through six
 * rate-limited turns without one automatic switch).
 */
export const BOOTSTRAP_MARKER_ALT = '【DSH RELAY BOOTSTRAP'
/**
 * What must follow `BOOTSTRAP_MARKER_ALT` for it to be the marker and not a
 * longer word: the end of the prompt, the closing bracket, the `· relay-id`
 * the leads write, or plain whitespace. `BOOTSTRAP-FORGED` and
 * `BOOTSTRAPPING` open no bootstrap.
 */
const BOOTSTRAP_ALT_TAIL = /(?:^$|\s|】|·)/u
export const META_PREFIX = '[relay-meta '

const ROUTE_FAILURE_CODES = new Set([
  'QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT', 'AUTH', 'SERVER',
  'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID', 'NO_CREDENTIAL_STORE',
  'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', 'NO_ADAPTER', 'TIMEOUT', 'TRANSPORT',
])

/** Concatenate the text blocks of a message (non-text blocks are ignored). */
export function textOf(message) {
  const blocks = message && Array.isArray(message.content) ? message.content : []
  if (typeof message?.content === 'string') return message.content
  return blocks
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/**
 * Whether `prompt` (already decoded from the schedule framing) opens with
 * `marker`. Only the configured marker counts — unless it is the default
 * one, in which case the bracket-less `【DSH RELAY BOOTSTRAP` spelling of
 * the same marker is accepted as well, so a hand-composed bootstrap is not
 * silently ignored by every gate that keys on the marker.
 */
export function isBootstrapPrompt(prompt, marker = DEFAULT_BOOTSTRAP_MARKER) {
  const head = typeof prompt === 'string' ? prompt.trimStart() : ''
  if (head === '') return false
  if (typeof marker === 'string' && marker !== '' && head.startsWith(marker)) return true
  if (marker !== DEFAULT_BOOTSTRAP_MARKER || !head.startsWith(BOOTSTRAP_MARKER_ALT)) return false
  return BOOTSTRAP_ALT_TAIL.test(head.slice(BOOTSTRAP_MARKER_ALT.length, BOOTSTRAP_MARKER_ALT.length + 1))
}

/**
 * Decode the prompt from DSH's schedule reminder framing (single or batch).
 * A batch carries several reminders; the bootstrap among them — the one
 * opening with `marker` — is the prompt, so it is found with the configured
 * marker, never with the default one (K3 R1 P1-2: a custom marker in the
 * second slot of a batch was joined into the plain text and matched no gate).
 */
export function scheduledPrompt(text, marker = DEFAULT_BOOTSTRAP_MARKER) {
  const single = /reminder_prompt_json:\s*("(?:\\.|[^"\\])*")/.exec(text)
  if (single) {
    try { return JSON.parse(single[1]) } catch { /* fall through */ }
  }
  const batch = /reminders_json:\s*(\[[^\n]*\])/.exec(text)
  if (batch) {
    try {
      const list = JSON.parse(batch[1])
      if (Array.isArray(list)) {
        const prompts = list
          .map(item => typeof item?.reminder_prompt === 'string' ? item.reminder_prompt : '')
          .filter(Boolean)
        const bootstrap = prompts.find(prompt => isBootstrapPrompt(prompt, marker))
        if (bootstrap !== undefined) return bootstrap
        return prompts.join('\n\n')
      }
    } catch { /* fall through */ }
  }
  return text
}

/** Which kind of plugin-injected notice a message text carries, if any. */
export function classifyRelayText(text) {
  const value = typeof text === 'string' ? text : ''
  if (value.includes(FAILOVER_MARKER)) return 'failover'
  if (value.includes(RELAY_DUE_MARKER)) return 'relay_due'
  return null
}

/**
 * One `relay-meta` token: letters and digits of any script (provider ids such
 * as `智谱-glm-a` must survive), plus the route punctuation. Whitespace,
 * brackets and everything else is dropped; 80 characters at most.
 */
function metaToken(value) {
  return String(value).replace(/[^\p{L}\p{N}_./:@+-]/gu, '').slice(0, 80)
}

/** Machine-readable trailer of an injected message (read back by the backfill). */
export function formatMeta(meta) {
  const pairs = Object.entries(meta)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${metaToken(key)}=${metaToken(value)}`)
  return `${META_PREFIX}${pairs.join(' ')}]`
}

/** Parse the `relay-meta` trailer; null when the text carries none. */
export function parseMeta(text) {
  const match = /\[relay-meta ([^\]\n]*)\]/.exec(typeof text === 'string' ? text : '')
  if (!match) return null
  const meta = {}
  for (const pair of match[1].split(/\s+/)) {
    const index = pair.indexOf('=')
    if (index <= 0) continue
    const key = pair.slice(0, index)
    const raw = pair.slice(index + 1)
    meta[key] = /^\d+$/.test(raw) ? Number(raw) : raw
  }
  return meta
}

/**
 * Extract `handoff sha256` and the handoff path from a bootstrap prompt.
 *
 * The labelled form the relay tool prints comes first: `交接文件：<path>` and
 * `handoff sha256：<64 hex>`; one label without the other is still invalid.
 * A lead that composes the delivery by hand binds the same two facts in prose
 * instead — `` `docs/relay/HANDOFF_x.md`（sha256 `0bc4…`，16,120 B；…） `` —
 * which is read only when neither label is present: a backticked `.md` path
 * under `docs/relay/` immediately followed by a backticked 64-hex digest.
 * The digest is held to the strictness of the labelled form — exactly 64 hex
 * digits, not one more — and the file is still verified against the approval
 * record and the receipt, so this widens the spelling, never the proof.
 * (0.7.3 online: session 283997e5 bound its handoff this way; the gate read
 * the prompt as no bootstrap at all, so neither the auto-grant nor the
 * failover ever saw one.)
 */
export function bootstrapInfo(text) {
  const source = typeof text === 'string' ? text : ''
  // Which branch applies is decided by the *presence* of a label, not by
  // whether it parsed: a malformed `handoff sha256：xyz` is a label the lead
  // wrote, and must not be silently replaced by a prose binding elsewhere in
  // the prompt (K3 R1 P1-1).
  const hasShaLabel = /handoff sha256[：:]/i.test(source)
  const hasRelLabel = /交接文件[：:]/.test(source)
  if (hasShaLabel || hasRelLabel) {
    // The digest must be exactly 64 hex digits: a 65th hex digit makes the
    // prompt invalid instead of silently binding the first 64.
    const sha = /handoff sha256[：:]\s*([0-9a-f]{64})(?![0-9a-f])/i.exec(source)
    const rel = /交接文件[：:]\s*(.+)/.exec(source)
    if (!sha || !rel) return null
    return { sha: sha[1].toLowerCase(), handoff: rel[1].trim() }
  }
  // Exactly one prose binding: a prompt that binds two files is ambiguous,
  // and the first match may be a decoy (K3 R1 P2-1).
  const prose = /`((?:[\w.-]+\/)*[\w.-]+\.md)`\s*[（(][^（）()`]*?\bsha256\s*`([0-9a-f]{64})(?![0-9a-f])`/gi
  const bindings = [...source.matchAll(prose)]
  if (bindings.length !== 1) return null
  return { sha: bindings[0][2].toLowerCase(), handoff: bindings[0][1].trim() }
}

/** True when a request failure is a route failure (quota, auth, transport, 5xx). */
export function isRouteFailure(failure) {
  const code = String(failure?.code ?? '').toUpperCase()
  const message = String(failure?.message ?? '')
  if (ROUTE_FAILURE_CODES.has(code)) return true
  if (code.startsWith('HTTP_')) {
    const status = Number(code.slice(5))
    if ([401, 402, 403, 429].includes(status) || (status >= 500 && status <= 599)) return true
  }
  return /quota|rate limit|unauthor|forbidden|credit|balance/i.test(message)
}

const QUOTA_FAILURE_CODES = new Set(['QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT', 'HTTP_429', 'HTTP_402'])

/**
 * True when a route failure means the account's quota / rate window is used
 * up — as opposed to auth, server or transport trouble. Only these have a
 * moment at which they heal by themselves, so only these are waited for.
 */
export function isQuotaFailure(failure) {
  const code = String(failure?.code ?? '').toUpperCase()
  if (QUOTA_FAILURE_CODES.has(code)) return true
  return /quota|rate limit|使用上限|限额|余额|balance|credit|insufficient_quota/i.test(String(failure?.message ?? ''))
}

/** A stated reset further away than this is treated as unknown: a weekly limit is left to the user. */
export const RESET_AT_PARSE_HORIZON_MS = 24 * 3600_000

function withinResetHorizon(at, now) {
  // A minute of clock skew is tolerated; anything older is a stale message,
  // anything beyond the horizon is not waited for.
  return Number.isFinite(at) && at > now - 60_000 && at <= now + RESET_AT_PARSE_HORIZON_MS ? at : null
}

/**
 * When the failed account's window reopens, as epoch ms — or `null` when the
 * failure does not say. Sources, most exact first: a structured `retryAfter`
 * (seconds or an HTTP date), a wall clock in the message (`2026-12-17 12:07:48`,
 * read in the host's local zone — that is how the 智谱 API words it), or a
 * relative hint (`try again in 20s`, `try again in 1m`, `in 1m20s`).
 */
export function parseResetAt(failure, now = Date.now()) {
  const retryAfter = failure?.retryAfter
  if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter >= 0) return withinResetHorizon(now + retryAfter * 1000, now)
  if (typeof retryAfter === 'string' && retryAfter.trim() !== '') {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds) && seconds >= 0) return withinResetHorizon(now + seconds * 1000, now)
    const date = Date.parse(retryAfter)
    if (Number.isFinite(date)) return withinResetHorizon(date, now)
  }
  const message = String(failure?.message ?? '')
  const wall = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(message)
  if (wall !== null) {
    const [, year, month, day, hour, minute, second] = wall
    const date = new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second ?? 0)).getTime()
    if (Number.isFinite(date)) return withinResetHorizon(date, now)
  }
  const tryAgain = /try again in\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?\b/i.exec(message)
  if (tryAgain !== null) {
    const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[tryAgain[2] ?? 's']
    return withinResetHorizon(now + Number(tryAgain[1]) * unit, now)
  }
  const minutesSeconds = /\bin\s*(\d+)m\s*(\d+)s\b/i.exec(message)
  if (minutesSeconds !== null) return withinResetHorizon(now + (Number(minutesSeconds[1]) * 60 + Number(minutesSeconds[2])) * 1000, now)
  return null
}

/**
 * Every `user/message` on the session surface (newest last) plus whether the
 * whole read completed. An incomplete read (`complete: false`) may be a subset
 * with holes, not proof that a message is absent: decision-gate queries must
 * treat it as unknown instead of "not found", or a remount could inject a
 * duplicate.
 */
function readSurface(agent) {
  const messages = []
  let complete = true
  try {
    const nodes = agent?.session?.surface?.nodes
    if (!nodes || typeof nodes[Symbol.iterator] !== 'function') return { messages, complete: false }
    for (const seq of nodes) {
      const event = agent.session.eventAt(seq)
      if (!event) {
        // Keep reading so relay/bootstrap callers still see the readable suffix;
        // only the decision tri-state treats the gap as unknown.
        complete = false
        continue
      }
      if (event.type === 'user/message') messages.push(event.data)
    }
  } catch {
    return { messages, complete: false }
  }
  return { messages, complete }
}

/** Every `user/message` currently on the session surface (newest last). */
export function surfaceMessages(agent) {
  return readSurface(agent).messages
}

/**
 * How many events at the *start* of the session log the bootstrap scan
 * reads. With the delivery path the relay tooling uses today — the
 * scheduled delivery is the entering batch of turn 1 / step 1, behind only
 * a few preamble events; the online sample sat at seq 12 — 256 is a
 * conservative upper bound. It is not a guarantee of the host protocol: a
 * delivery logged beyond it is not found on the log path (the live grant
 * and the surface path recognise it as before).
 */
export const BOOTSTRAP_LOG_SCAN_EVENTS = 256

/**
 * The `data` of every `user/message` in the first `min(session.seq, limit)`
 * events of the session log, in seq order — whether or not the message is
 * still on the model-visible surface.
 *
 * DSH's surface deliberately shadows the ranges a compaction replaces, so a
 * bootstrap delivery that was compacted away is gone from
 * `surfaceMessages()` while it stays in the append-only log (0.7.5 online:
 * session c1ed473b was compacted at 08:20 with `shadowedRange 12–868`, the
 * seq-12 delivery left the surface, and the two 429s that followed found no
 * bootstrap session). This reads the head of the log instead, so a bootstrap
 * session stays recognisable after a compaction or a remount. The surface
 * readers (`readSurface`, `surfaceMessages`, `alreadyInjected`,
 * `hasDecisionMessage`) keep reading the surface on purpose: they ask what
 * the model sees now.
 *
 * The scan starts at seq 0, so it includes the leading events a forked
 * session inherits from its parent — the inheritance the surface path has
 * too: a child forked from a bootstrap session is recognised by the parent's
 * delivery, and that grants nothing. When the inherited prefix alone is
 * longer than `limit`, a delivery of the child's own beyond it is not seen
 * on the log path.
 *
 * Fail closed on the numeric edges: `session.seq` and `limit` must both be
 * non-negative safe integers, and an empty range (`min` of them `<= 0`)
 * reads nothing — in each case `[]` without the host being read at all (an
 * `Infinity` bound must never reach an `eventAt` walk).
 *
 * Reads through `session.readEvents(0, end)` when the host has it (the
 * recommended API), else the deprecated `snapshotEvents(0, end)`, else
 * `eventAt(seq)` from 0 to `end` (a missing seq is skipped); a step that
 * throws or answers no array falls through to the next. No session answers
 * `[]` as well.
 */
export async function logUserMessages(agent, limit = BOOTSTRAP_LOG_SCAN_EVENTS) {
  const session = agent?.session
  if (!session || !Number.isSafeInteger(session.seq) || session.seq < 0) return []
  if (!Number.isSafeInteger(limit) || limit < 0) return []
  const end = Math.min(session.seq, limit)
  if (end <= 0) return []
  let events
  if (typeof session.readEvents === 'function') {
    try {
      events = await session.readEvents(0, end)
    } catch { /* fall through */ }
  }
  if (!Array.isArray(events) && typeof session.snapshotEvents === 'function') {
    try {
      events = session.snapshotEvents(0, end)
    } catch { /* fall through */ }
  }
  if (!Array.isArray(events)) {
    if (typeof session.eventAt !== 'function') return []
    events = []
    for (let seq = 0; seq < end; seq += 1) {
      let event
      try {
        event = session.eventAt(seq)
      } catch {
        continue
      }
      if (event) events.push(event)
    }
  }
  return events
    .filter(event => event?.type === 'user/message' && event.data !== undefined && event.data !== null)
    .sort((a, b) => (Number(a?.seq) || 0) - (Number(b?.seq) || 0))
    .map(event => event.data)
}

/**
 * 接力到期通知（`relay_due`）是否已经落在会话表面上。
 *
 * 与 `backfill.js` 同源，同时校验 `source.kind === RELAY_SOURCE` 与
 * `classifyRelayText(textOf(message)) === 'relay_due'`（按 marker 分类）：
 * - 路由故障转移（failover）为了保持历史日志回填兼容仍共用 `RELAY_SOURCE`，
 *   门禁（gate）与决策规则（decision）则使用各自的 `source.kind`；
 *   无论共用还是另用 kind，这些非接力通知都不得抑制后续的 `relay_due` 注入。
 * - 保留 `source.kind === RELAY_SOURCE` 守卫，避免用户或其他来源正文中出现
 *   `[SESSION-RELAY]` 文本时被误判为已注入。
 */
export function alreadyInjected(agent) {
  return surfaceMessages(agent).some(
    message => message?.source?.kind === RELAY_SOURCE && classifyRelayText(textOf(message)) === 'relay_due',
  )
}

/**
 * Whether the session surface already carries a decision-gate message of
 * `kind` for `turn`. Tri-state: `true` / `false` when the surface was read
 * completely, `null` when a partial read makes absence unknowable. Callers
 * must skip injection/nudging on `null` (warn instead of assuming "not found").
 */
export function hasDecisionMessage(agent, kind, turn) {
  const { messages, complete } = readSurface(agent)
  if (!complete) return null
  return messages.some(message => {
    if (message?.source?.kind !== DECISION_SOURCE) return false
    const meta = parseMeta(textOf(message))
    return meta?.kind === kind && meta?.turn === turn
  })
}

/** The scheduled bootstrap delivery among `messages`, when present. */
export function bootstrapMessageOf(messages, marker = DEFAULT_BOOTSTRAP_MARKER) {
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || message.source?.kind !== 'schedule') continue
    const prompt = scheduledPrompt(textOf(message), marker)
    if (isBootstrapPrompt(prompt, marker)) return { message, prompt }
  }
  return undefined
}

function notice(id, text, summary) {
  return {
    id: id ?? randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: RELAY_SOURCE, form: 'notice', summary },
  }
}

function number(value) {
  return Number(value ?? 0).toLocaleString('en-US')
}

/**
 * The threshold notice folded into the entering step.
 *
 * `reviewerLines` is the effective reviewer chain rendered by the host; it
 * states catalog visibility only — never quota or credential validity.
 * `worker` is the optional command-chain worker (the model the lead hands the
 * main implementation to). `budget` is set when the hard line was capped by
 * the routed model's message budget (no-compaction mode): `{ budget, line }`.
 * `reviewerEnforce` (default on) adds the sentence that the approval gate
 * refuses a reviewer outside the enabled chain.
 */
export function buildRelayDueMessage({ pressure, thresholds, policyPath, reviewerLines, worker = null, emergency = false, relayTool = false, budget = null, id, reviewerEnforce = true }) {
  const soft = number(thresholds?.soft)
  const hard = number(thresholds?.hard)
  const urgent = number(thresholds?.emergency)
  const budgetLine = budget === null || budget === undefined
    ? ''
    : `（本模型的消息预算为 ${number(budget.budget)} tokens：窗口减去输出预留；硬线 ${hard} 超出预算，已按预算留出 ${number(budget.reserve)} tokens 余量后、以 ${number(budget.line)} 提前触发——余量是给本步输入与这条通知本身留的。`
      + '上下文压缩已被禁止、溢出恢复不可用，继续工作会在预算处得到溢出错误——本步只做交接。）\n'
  const head = emergency
    ? `${RELAY_DUE_MARKER}[紧急] 上下文已达 ${number(pressure)} tokens，已越过紧急线 ${urgent}（硬线 ${hard} / 软线 ${soft}）。立即停止一切新步骤，本步只做交接，按 ${policyPath} 执行接力：\n`
    : `${RELAY_DUE_MARKER} 上下文已达 ${number(pressure)} tokens（阈值 ${hard}；软线 ${soft} / 紧急线 ${urgent}）。立即停止扩大工作，按 ${policyPath} 执行接力：\n`
  const draft = relayTool
    ? '2) 用 python3 tools/session_relay.py draft 起草 handoff 并填全章节；\n'
    : '2) 按项目约定起草 handoff 并填全章节；\n'
  const validate = relayTool
    ? '3) validate 通过后交复核方（只读；READY/P0=0 才可封包）；\n'
    : '3) 自检通过后交复核方（只读；READY/P0=0 才可封包）；\n'
  const reviewers = (Array.isArray(reviewerLines) ? reviewerLines : []).map(line => `  ${line}`).join('\n')
  const text = head
    + budgetLine
    + '1) 停止新增写入/付费调用/新批次，把当前步骤收到安全点；\n'
    + draft
    + validate
    + '4) approve 后先调 relay_handoff_check 预检（必须 ok=true；可传 rrule 让其预检 DTSTART），再用 schedule_create(target=new_once) 自动开启下一会话（+1min 政策，默认实现为 suggested_rrule 的 now+2min）——DTSTART 优先原样复制 suggested_rrule；仅当无法调用预检工具时用 `date \'+%Y%m%dT%H%M%S\'` 程序生成并核对年份=当前年份；被拒 not_future 只代表规则没有未来出现（先查年份/日期），严禁归因 TZID 形式（TZID 合法、历史 TZID 任务全部正常投递）；排程失败只按政策重试一次（重新预检取新的 suggested_rrule），不要自行放大余量（不得要求用户手动新建/开启会话）；\n'
    + '5) 交接完成后，若还需要用户决定下一步（例如先审阅 handoff / 暂停 / 调整范围），必须调用 ask_user_question 给出 2–4 个选项；选项里不得出现「手动新建/开启会话」；已经自动排程后不得重复排程，排程失败时选项只写「重试自动开新会话」或「暂停」；只有用户已明确停止时才直接转只读并报告 RELAY-APPROVED（旧会话只读，不再续写）。\n'
    + '复核回执末尾必须有 ```yaml 代码块（verdict: READY / p0: 0），审批记录必须带 review_file 与完整 review_sha256；'
    + '否则下一会话不会自动提权（bootstrap 审批门禁会拒绝并说明原因）。\n'
    + '复核方（当前生效链，按策略排序；「目录可见」仅表示模型目录已登记，未验证额度/凭据）：\n'
    + (reviewers || '  （无已启用的复核方候选）')
    + '\n先调用 relay_reviewers(action=pick) 选定本次复核方，再用该 provider/model 创建只读复核子代理；在 handoff/台账登记实际复核方。'
    + (reviewerEnforce
      ? '审批门禁只接受当前链中已启用的候选：审批记录与回执终审块的 reviewer 若是链外或已禁用的模型（例如拿干活模型来复核），下一会话不会自动提权，必须用链内候选重新复核。'
      : '')
    + (worker === null || worker === undefined
      ? ''
      : `\n分工（Lead 指挥链）：主力实现交给干活子代理 ${worker.label}（${worker.provider}/${worker.model}，effort=${worker.effort}）；`
        + '先调 relay_worker(action=pick) 选定本次账号，再用该 provider/model 创建实施子代理；'
        + 'lead 只做拆解、指挥、验收、收口，不包办主力实现。')
    + '\n不要继续原任务，不要用压缩上下文代替接力。'
    + `\n${formatMeta({ kind: 'relay_due', pressure, hard: thresholds?.hard, soft: thresholds?.soft, emergency: thresholds?.emergency, urgent: emergency ? 1 : undefined, ...(budget === null || budget === undefined ? {} : { budget: budget.budget, line: budget.line }) })}`
  return notice(id, text, emergency ? 'Context emergency line reached — relay now' : 'Context threshold reached — relay due')
}

/**
 * The failover notice still waiting in an agent's `next-turn` inbox, when
 * there is one: a `session-relay` notice carrying the failover marker. The
 * driver only wakes on new input, so a notice left there by a failed turn
 * stays pending until something re-queues it (see the host's resume sweep).
 * Undefined when the inbox carries none or cannot be read.
 */
export function pendingFailover(agent) {
  try {
    const queue = agent?.inbox?.nextTurn
    if (!queue || typeof queue[Symbol.iterator] !== 'function') return undefined
    for (const message of queue) {
      if (message?.source?.kind !== RELAY_SOURCE) continue
      if (classifyRelayText(textOf(message)) === 'failover') return message
    }
  } catch {
    /* an unreadable inbox is no proof of a pending failover */
  }
  return undefined
}

/** The follow-up turn queued after a route failover. */
export function buildFailoverMessage({ from, to, code, id }) {
  const text = `${FAILOVER_MARKER} 路由 ${from} 失败（${String(code || 'UNKNOWN').slice(0, 40)}）。下一步已切到 `
    + `${to.provider}/${to.model}（${to.effort}）。继续 handoff 第一件未完成项；`
    + '不要重做已完成项；在回复中登记实际路由与切换原因。'
    + `\n${formatMeta({ kind: 'failover', from, to: `${to.provider}/${to.model}`, code })}`
  return notice(id, text, 'Route failover')
}

/**
 * The follow-up turn queued when a waited-for quota window has reopened:
 * same marker and source as a plain failover, so the mount sweep treats it
 * as its own; `resumeTrigger=timer` in the trailer lets the backfill tell it
 * from a switch (it resumes, it does not switch). The text names the route
 * the session was on when every candidate turned out to be out of quota,
 * how long it waited, and the route whose window reopened and was selected —
 * the restored route is the target, never the one named as the origin.
 */
export function buildQuotaResumeMessage({ from, to, code, resetAt, waitedMs, id }) {
  const minutes = typeof waitedMs === 'number' && Number.isFinite(waitedMs) && waitedMs >= 0 ? Math.max(1, Math.round(waitedMs / 60_000)) : null
  const waited = minutes === null ? '' : `，已等待约 ${minutes} 分钟`
  // `from` is the provider id, as in every other failover notice: the ledger's
  // `from` column and the backfill's `meta.from` are a provider, not a route.
  const fromProvider = typeof from === 'string' ? from.split('/')[0] : String(from ?? '')
  const text = `${FAILOVER_MARKER} 等待结束：${fromProvider} 限额打满后等待了额度恢复（${String(code || 'QUOTA').slice(0, 40)}${waited}），`
    + `${to.provider}/${to.model} 声明的限额窗口已恢复。下一步已切到 `
    + `${to.provider}/${to.model}（${to.effort}）。继续 handoff 第一件未完成项；`
    + '不要重做已完成项；在回复中登记实际路由与切换原因。'
    + `\n${formatMeta({ kind: 'failover', from: fromProvider, to: `${to.provider}/${to.model}`, code, resumeTrigger: 'timer', resetAt: typeof resetAt === 'number' ? new Date(resetAt).toISOString() : undefined })}`
  return notice(id, text, 'Route failover')
}

/** Show only the last path segment: a gate notice must not echo a host path. */
function labelOf(path) {
  const value = typeof path === 'string' ? path.trim() : ''
  if (value === '') return '(未命名)'
  const parts = value.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? value
}

/**
 * The notice folded into a bootstrap step whose approval gate denied the
 * automatic grant. It is a distinct source kind on purpose: `alreadyInjected`
 * only counts `RELAY_SOURCE`, so this notice never suppresses a later
 * `relay_due`. "Denied auto-grant" is not "denied execution": the session keeps
 * its default preset and the notice says so.
 *
 * @param {{ handoff?: string, sha?: string, reasons?: Array<{code: string, message: string}>, reviewerEnforce?: boolean }} options
 *   `reviewerEnforce` (default true) includes the reviewer-chain sentence in
 *   the hard requirements; pass `cfg.reviewers.enforce !== false` so a gate
 *   denied for another reason with `enforce: false` does not state a chain rule.
 */
export function buildHandoffGateMessage({ handoff, sha, reasons, reviewerEnforce = true }) {
  const chainCodes = ['approval-reviewer-not-in-chain', 'approval-reviewer-disabled', 'review-reviewer-not-in-chain', 'review-reviewer-mismatch']
  const allReasons = Array.isArray(reasons) ? reasons : []
  const rank = item => {
    const index = chainCodes.indexOf(item?.code)
    return index === -1 ? chainCodes.length : index
  }
  const ordered = [...allReasons].sort((left, right) => rank(left) - rank(right))
  const list = ordered.slice(0, 3).map(item => `  - ${item.message}`)
  const more = allReasons.length > 3 ? `\n  （另有 ${allReasons.length - 3} 项）` : ''
  const text = `${HANDOFF_GATE_MARKER} bootstrap 审批门禁未通过：自动提权已拒绝（deny auto-grant；这不代表禁止执行，本会话仍按默认权限运行）。\n`
    + `交接文件：${labelOf(handoff)}（sha256 ${String(sha ?? '').slice(0, 12)}…）\n`
    + `原因：\n${list.join('\n')}${more}\n`
    + '下一步：不要继续原任务；修复 handoff / 复核回执 / 审批记录后，先在当前会话运行 relay_handoff_check 预检，通过再重新排程，或请用户手工授权。\n'
    + '硬性要求：审批记录含 review_file 与完整 review_sha256；复核回执含被审 handoff 的完整 sha256，'
    + '且最后一个 ```yaml 代码块为 verdict: READY、p0: 0'
    + (reviewerEnforce ? '；reviewer 必须是 relay_reviewers 列出的已启用候选，审批记录与回执终审块写同一个。' : '。')
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: GATE_SOURCE, form: 'gate', summary: 'Bootstrap auto-grant denied by the handoff gate' },
  }
}

/**
 * The per-turn decision interaction rule folded into the first step of a turn
 * for matched workspaces. Uses `DECISION_SOURCE` so `alreadyInjected()` never
 * mistakes it for `RELAY_SOURCE` and never suppresses `relay_due`. Rule 5 —
 * the no-compaction rule — is stated only while the guard is on
 * (`compaction.block`), so the rule never claims a block the host is not
 * enforcing (0.7.5: the user's "never compact, hand off only" directive must
 * be in front of the lead every turn, not only in the policy document and
 * the relay notice that arrives at the line).
 */
export function buildDecisionRuleMessage({ turn, id, compaction = null, compactionEnforced = false } = {}) {
  const block = compaction?.block === true
  const text = `${DECISION_MARKER} 工作区决策约束（命中本工作区的所有会话强制生效）：\n`
    + '1) 凡需要用户拍板的事项（方案取舍、范围/预算/权限、发布/删除/覆盖等不可逆动作、是否继续），必须调用 ask_user_question 给出 2–4 个明确、互斥、可执行的选项，标明推荐项与后果；不得把选项写在正文里然后结束回合。\n'
    + '2) 除用户已明确下达停止/结束指令外，不得停在「只输出文本」的状态：要么用 ask_user_question 把下一步交给用户，要么在回合末明确声明「已完成，无需决策」。\n'
    + '3) 一次只问一个决策点；自己能判断的不要问。\n'
    + '4) 接力/续作一律自动开新会话：用 schedule_create(target=new_once) 投递 bootstrap 自动开启（DTSTART 优先复制 relay_handoff_check 的 suggested_rrule；仅当无法调用预检工具时用 `date \'+%Y%m%dT%H%M%S\'` 生成（含秒）并核对年份；被拒 not_future 先查年份不归因 TZID）；不得要求用户手动新建/开启会话，也不得把「手动开新会话」列为 ask_user_question 选项；自动开启失败先重试一次，仍失败才报告并给出可执行的重试参数。'
    + (block ? '\n' : '')
    + (block
      ? `5) 禁止上下文压缩：本工作区的会话不允许压缩（${compactionEnforced ? 'DSH 的自动压缩已被插件拦截' : '插件设置已开启拦截，拦截器正在自动重接，模型不得自行触发任何压缩'}），只允许到接力线后写 handoff 交给新会话；不得用摘要、子代理代记、删减历史等方式变相压缩上下文来延长本会话。`
      : '')
    + `\n${formatMeta({ kind: 'decision_rule', turn })}`
  return {
    id: id ?? randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: DECISION_SOURCE, form: 'notice', summary: 'Workspace decision rule' },
  }
}

/**
 * The turn-stopping nudge steered once per turn when a monitored session is
 * about to stop with a terminal text that is not the documented completion
 * line. It deliberately makes no claim about earlier prompts in the turn.
 */
export function buildDecisionNudgeMessage({ turn, id } = {}) {
  const text = `${DECISION_MARKER} 本回合即将结束，但最新 assistant 的终态不是精确完成句「已完成，无需决策」。按工作区规则：\n`
    + '- 若还有需要用户拍板的事项：立即调用 ask_user_question，给出 2–4 个选项（含推荐项与后果），不要只写在正文里；\n'
    + '- 若用户已明确要求停止，或本轮确已完成：只回复一行「已完成，无需决策」，然后结束。'
    + `\n${formatMeta({ kind: 'decision_nudge', turn })}`
  return {
    id: id ?? randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: DECISION_SOURCE, form: 'notice', summary: 'Decision gate nudge' },
  }
}
