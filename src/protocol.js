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
export const RELAY_DUE_MARKER = '[SESSION-RELAY]'
export const FAILOVER_MARKER = '[DSH-RELAY-FAILOVER]'
export const HANDOFF_GATE_MARKER = '[DSH-RELAY-GATE]'
export const DEFAULT_BOOTSTRAP_MARKER = '[DSH-RELAY-BOOTSTRAP]'
export const META_PREFIX = '[relay-meta '

/**
 * Lead route chain (docs/SESSION_RELAY_POLICY §7.3). Order is the failover
 * order; `relay_route` accepts only these three entries.
 */
export const ROUTES = Object.freeze([
  Object.freeze({ priority: 'A', provider: 'ollama', model: 'deepseek-v4.1-flash:1017', effort: 'high' }),
  Object.freeze({ priority: 'B', provider: 'ollama-b', model: 'deepseek-v4.1-flash:1017', effort: 'high', pending: true }),
  Object.freeze({ priority: 'C', provider: 'deepseek-account', model: 'deepseek-flash', effort: 'max' }),
])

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

/** Decode the prompt from DSH's schedule reminder framing (single or batch). */
export function scheduledPrompt(text) {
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
        const bootstrap = prompts.find(prompt => prompt.trimStart().startsWith(DEFAULT_BOOTSTRAP_MARKER))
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

function metaToken(value) {
  return String(value).replace(/[^\w./:@+-]/g, '').slice(0, 80)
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

/** Extract `handoff sha256` and the handoff path from a bootstrap prompt. */
export function bootstrapInfo(text) {
  // The digest must be exactly 64 hex digits: a 65th hex digit makes the prompt
  // invalid instead of silently binding the first 64.
  const sha = /handoff sha256[：:]\s*([0-9a-f]{64})(?![0-9a-f])/i.exec(text)
  const rel = /交接文件[：:]\s*(.+)/.exec(text)
  if (!sha || !rel) return null
  return { sha: sha[1].toLowerCase(), handoff: rel[1].trim() }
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

/** Every `user/message` currently on the session surface (newest last). */
export function surfaceMessages(agent) {
  const out = []
  try {
    const nodes = agent?.session?.surface?.nodes
    if (!nodes || typeof nodes[Symbol.iterator] !== 'function') return out
    for (const seq of nodes) {
      const event = agent.session.eventAt(seq)
      if (event && event.type === 'user/message') out.push(event.data)
    }
  } catch { /* keep what we have */ }
  return out
}

/** The session surface already carries a plugin-injected notice. */
export function alreadyInjected(agent) {
  return surfaceMessages(agent).some(message => message?.source?.kind === RELAY_SOURCE)
}

/** The scheduled bootstrap delivery among `messages`, when present. */
export function bootstrapMessageOf(messages, marker = DEFAULT_BOOTSTRAP_MARKER) {
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || message.source?.kind !== 'schedule') continue
    const prompt = scheduledPrompt(textOf(message))
    if (prompt.trimStart().startsWith(marker)) return { message, prompt }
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
 */
export function buildRelayDueMessage({ pressure, thresholds, policyPath, reviewerLines, emergency = false, relayTool = false, id }) {
  const soft = number(thresholds?.soft)
  const hard = number(thresholds?.hard)
  const urgent = number(thresholds?.emergency)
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
    + '1) 停止新增写入/付费调用/新批次，把当前步骤收到安全点；\n'
    + draft
    + validate
    + '4) approve + bootstrap，用 schedule_create(target=new_once, +1min) 开启下一会话；\n'
    + '5) 交接完成后本会话转只读并报告 RELAY-APPROVED（旧会话只读，不再续写）。\n'
    + '复核回执末尾必须有 ```yaml 代码块（verdict: READY / p0: 0），审批记录必须带 review_file 与完整 review_sha256；'
    + '否则下一会话不会自动提权（bootstrap 审批门禁会拒绝并说明原因）。\n'
    + '复核方（当前生效链，按策略排序；「目录可见」仅表示模型目录已登记，未验证额度/凭据）：\n'
    + (reviewers || '  （无已启用的复核方候选）')
    + '\n先调用 relay_reviewers(action=pick) 选定本次复核方，再用该 provider/model 创建只读复核子代理；在 handoff/台账登记实际复核方。'
    + '\n不要继续原任务，不要用压缩上下文代替接力。'
    + `\n${formatMeta({ kind: 'relay_due', pressure, hard: thresholds?.hard, soft: thresholds?.soft, emergency: thresholds?.emergency, urgent: emergency ? 1 : undefined })}`
  return notice(id, text, emergency ? 'Context emergency line reached — relay now' : 'Context threshold reached — relay due')
}

/** The follow-up turn queued after a route failover. */
export function buildFailoverMessage({ from, to, code, id }) {
  const text = `${FAILOVER_MARKER} 路由 ${from} 失败（${String(code || 'UNKNOWN').slice(0, 40)}）。下一步已切到 `
    + `${to.provider}/${to.model}（${to.effort}）。继续 handoff 第一件未完成项；`
    + '不要重做已完成项；在回复中登记实际路由与切换原因。'
    + `\n${formatMeta({ kind: 'failover', from, to: `${to.provider}/${to.model}`, code })}`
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
 * @param {{ handoff?: string, sha?: string, reasons?: Array<{code: string, message: string}> }} options
 */
export function buildHandoffGateMessage({ handoff, sha, reasons }) {
  const list = (Array.isArray(reasons) ? reasons : []).slice(0, 3).map(item => `  - ${item.message}`)
  const more = Array.isArray(reasons) && reasons.length > 3 ? `\n  （另有 ${reasons.length - 3} 项）` : ''
  const text = `${HANDOFF_GATE_MARKER} bootstrap 审批门禁未通过：自动提权已拒绝（deny auto-grant；这不代表禁止执行，本会话仍按默认权限运行）。\n`
    + `交接文件：${labelOf(handoff)}（sha256 ${String(sha ?? '').slice(0, 12)}…）\n`
    + `原因：\n${list.join('\n')}${more}\n`
    + '下一步：不要继续原任务；修复 handoff / 复核回执 / 审批记录后重新排程，或请用户手工授权。\n'
    + '硬性要求：审批记录含 review_file 与完整 review_sha256；复核回执含被审 handoff 的完整 sha256，'
    + '且最后一个 ```yaml 代码块为 verdict: READY、p0: 0。'
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: GATE_SOURCE, form: 'gate', summary: 'Bootstrap auto-grant denied by the handoff gate' },
  }
}
