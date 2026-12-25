/**
 * Pure, dependency-free pre-flight helpers for `schedule_create` rrule strings.
 *
 * Uses only Node's built-in `Intl`. DTSTART and RRULE grammar are validated
 * against DSH's acceptance set (`@deepseek-ai/dsh-util-time`):
 * - exactly two trimmed non-blank lines: `DTSTART…` then `RRULE:…` (case-sensitive);
 * - DTSTART time is mandatory 6 digits (`YYYYMMDDTHHMMSS`), TZID must be `UTC` or
 *   an IANA `Area/Location` (abbreviations like `EST`/`GMT` are rejected by DSH);
 * - TZID wall time must exist in that zone (DST spring gaps fail `invalid_rule`;
 *   folds resolve to the earlier instant);
 * - RRULE keys belong to DSH `SUPPORTED_PARTS`, uppercase and unique; `FREQ` is
 *   exact-case and not `SECONDLY`; `COUNT` is 1–1000; `COUNT`+`UNTIL` are exclusive;
 *   `checkCost`/BYSETPOS uses DSH `startDefaults` from DTSTART.
 * Occurrence/exhaustion precheck is intentionally narrow: only COUNT=1 and simple
 * COUNT/UNTIL rules without BY* parts and without crossing DST transitions are
 * decided locally. Any rule with BY* parts leaves occurrence counts and exhaustion
 * to DSH. Final admission always stays with `schedule_create`.
 */

export const suggestLeadMs = 120_000

const IANA_TIME_ZONE_RE = /^[A-Za-z][A-Za-z0-9_+.-]*(?:\/[A-Za-z0-9_+.-]+)+$/
const DTSTART_TZID_RE = /^DTSTART;TZID=([^;:]+):(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/
const DTSTART_UTC_RE = /^DTSTART:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/
const BASIC_UTC_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/
const UNSIGNED_INT = /^\d+$/
const SIGNED_INT = /^[+-]?\d+$/
const WEEKDAY_SELECTOR = /^(?:[+-]?(?:[1-9]|[1-4]\d|5[0-3]))?(?:MO|TU|WE|TH|FR|SA|SU)$/
const WEEKDAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']
const FREQ_VALUES = new Set(['MINUTELY', 'HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'])
const SUPPORTED_PARTS = new Set([
  'FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'WKST',
  'BYSECOND', 'BYMINUTE', 'BYHOUR', 'BYDAY', 'BYMONTHDAY', 'BYYEARDAY', 'BYWEEKNO', 'BYMONTH', 'BYSETPOS',
])
const LIST_RANGES = new Map([
  ['BYSECOND', { min: 0, max: 59 }],
  ['BYMINUTE', { min: 0, max: 59 }],
  ['BYHOUR', { min: 0, max: 23 }],
  ['BYMONTHDAY', { min: -31, max: 31 }],
  ['BYYEARDAY', { min: -366, max: 366 }],
  ['BYWEEKNO', { min: -53, max: 53 }],
  ['BYMONTH', { min: 1, max: 12 }],
  ['BYSETPOS', { min: -366, max: 366 }],
])
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
const DAY_MS = 86_400_000
const MIN_DSH_YEAR = 100

const formatters = new Map()

function getFormatter(tzid) {
  let formatter = formatters.get(tzid)
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tzid,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    formatters.set(tzid, formatter)
  }
  return formatter
}

function intlRecognizes(tzid) {
  if (typeof tzid !== 'string' || tzid.trim() === '') return false
  try {
    getFormatter(tzid).format(new Date(0))
    return true
  } catch {
    return false
  }
}

/** DSH canonicalizeTimeZone: only `UTC` or IANA Area/Location (no EST/GMT abbreviations). */
function isDshTimeZone(tzid) {
  if (typeof tzid !== 'string') return false
  if (tzid !== 'UTC' && !IANA_TIME_ZONE_RE.test(tzid)) return false
  if (!intlRecognizes(tzid)) return false
  try {
    const canonical = getFormatter(tzid).resolvedOptions().timeZone
    return canonical === 'UTC' || IANA_TIME_ZONE_RE.test(canonical)
  } catch {
    return false
  }
}

function resolveDefaultTz() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined
  } catch {
    return undefined
  }
}

/** UTC epoch ms of a wall-clock tuple without the 1900–1999 Date.UTC two-digit-year quirk. */
function wallUtcMs(wall) {
  const date = new Date(0)
  date.setUTCFullYear(wall.year, wall.month - 1, wall.day)
  date.setUTCHours(wall.hour, wall.minute, wall.second, 0)
  return date.getTime()
}

/** Wall-clock components of an epoch ms instant expressed in `tzid`. */
function partsInTz(instantMs, tzid) {
  const out = {}
  for (const part of getFormatter(tzid).formatToParts(new Date(instantMs))) {
    if (part.type !== 'literal') out[part.type] = Number(part.value)
  }
  return { year: out.year, month: out.month, day: out.day, hour: out.hour === 24 ? 0 : out.hour, minute: out.minute, second: out.second }
}

/** Offset (local wall ms minus UTC ms) of `tzid` at `instantMs`, truncated to whole seconds. */
function tzOffsetMs(instantMs, tzid) {
  const wholeSec = Math.floor(instantMs / 1000) * 1000
  return wallUtcMs(partsInTz(wholeSec, tzid)) - wholeSec
}

function daysInMonthOf(year, month) {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  return month === 2 && leap ? 29 : DAYS_IN_MONTH[month - 1]
}

function makeWall(year, month, day, hour, minute, second = 0) {
  if (year < 1 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null
  if (day < 1 || day > daysInMonthOf(year, month)) return null
  return { year, month, day, hour, minute, second }
}

function wallFromMatch(match, start = 1) {
  return makeWall(
    Number(match[start]),
    Number(match[start + 1]),
    Number(match[start + 2]),
    Number(match[start + 3]),
    Number(match[start + 4]),
    Number(match[start + 5]),
  )
}

function formatIsoWithOffset(instantMs, tzid) {
  const local = partsInTz(instantMs, tzid)
  const offsetMin = Math.round(tzOffsetMs(instantMs, tzid) / 60_000)
  const sign = offsetMin < 0 ? '-' : '+'
  const abs = Math.abs(offsetMin)
  const hh = String(Math.floor(abs / 60)).padStart(2, '0')
  const mm = String(abs % 60).padStart(2, '0')
  const p = n => String(n).padStart(2, '0')
  return `${String(local.year).padStart(4, '0')}-${p(local.month)}-${p(local.day)}T${p(local.hour)}:${p(local.minute)}:${p(local.second)}${sign}${hh}:${mm}`
}

/** Parse only the DTSTART line; unsupported shapes return `form: 'unknown'` with a `reason`. */
export function parseDTstart(rrule) {
  if (typeof rrule !== 'string' || rrule.trim() === '') {
    return { form: 'none', source: typeof rrule === 'string' ? rrule : '', reason: 'rrule 为空或不是字符串' }
  }
  const lines = rrule.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const dtLines = lines.filter(line => /^dtstart/i.test(line))
  if (dtLines.length === 0) {
    return { form: 'none', source: '', reason: 'rrule 中没有 DTSTART 行' }
  }
  if (dtLines.length > 1) {
    return { form: 'unknown', source: dtLines.join('\n'), reason: 'rrule 含多个 DTSTART 行，无法确定唯一开始时刻' }
  }
  const source = dtLines[0]
  const tzidMatch = DTSTART_TZID_RE.exec(source)
  if (tzidMatch) {
    const wall = wallFromMatch(tzidMatch, 2)
    if (wall === null) return { form: 'unknown', source, reason: 'DTSTART 日期或时间分量超出合法范围（秒须为 00–59）' }
    if (wall.year < MIN_DSH_YEAR) return { form: 'unknown', source, reason: 'DTSTART 年份须在 0100–9999 之间（DSH 限制，防年份库歧义）' }
    const tzid = tzidMatch[1]
    if (!isDshTimeZone(tzid)) {
      return { form: 'unknown', source, reason: `DSH 只接受 UTC 或 IANA Area/Location 时区（当前 TZID="${tzid}" 不被接受，EST/GMT 等缩写会被拒 invalid_time_zone）` }
    }
    return { form: 'tzid', tzid, wall, source }
  }
  const utcMatch = DTSTART_UTC_RE.exec(source)
  if (utcMatch) {
    const wall = wallFromMatch(utcMatch, 1)
    if (wall === null) return { form: 'unknown', source, reason: 'DTSTART 日期或时间分量超出合法范围（秒须为 00–59）' }
    if (wall.year < MIN_DSH_YEAR) return { form: 'unknown', source, reason: 'DTSTART 年份须在 0100–9999 之间（DSH 限制）' }
    return { form: 'utc', wall, source }
  }
  if (source.startsWith('DTSTART;TZID=')) {
    const colon = source.lastIndexOf(':')
    const tzCandidate = colon > 13 ? source.slice(13, colon) : ''
    if (!isDshTimeZone(tzCandidate)) {
      return { form: 'unknown', source, reason: `DSH 只接受 UTC 或 IANA Area/Location 时区（当前 TZID="${tzCandidate}" 不被接受，EST/GMT 等缩写会被拒 invalid_time_zone）` }
    }
    return { form: 'unknown', source, reason: `DTSTART 时间须为 6 位 YYYYMMDDTHHMMSS（DSH 强制秒位，形如 20261225T081500），收到：${source}` }
  }
  return {
    form: 'unknown',
    source,
    reason: '不支持的 DTSTART 形态（DSH 仅接受 DTSTART;TZID=<UTC 或 IANA Area/Location>:YYYYMMDDTHHMMSS 或 DTSTART:YYYYMMDDTHHMMSSZ，时间必须含 6 位秒，不接受浮动时间或额外参数）',
  }
}

function validIntegerList(text, { min, max }) {
  const signed = min < 0
  const values = text.split(',').map(item => {
    if (!(signed ? SIGNED_INT.test(item) : UNSIGNED_INT.test(item))) return NaN
    return Number(item)
  })
  if (values.some(v => !Number.isInteger(v) || v < min || v > max || (signed && v === 0))) return null
  if (new Set(values).size !== values.length) return null
  return values
}

function byDayStats(text) {
  const selectors = text.split(',')
  const seen = new Set()
  let ordinals = 0
  for (const selector of selectors) {
    if (!WEEKDAY_SELECTOR.test(selector)) return null
    const ordinal = selector.slice(0, -2)
    seen.add(`${Number(ordinal)}${selector.slice(-2)}`)
    if (ordinal.length > 0) ordinals += 1
  }
  if (seen.size !== selectors.length) return null
  return { entries: selectors.length, ordinals }
}

function byDayDays(byDay, perWeekday) {
  return byDay === null ? Infinity : byDay.ordinals + perWeekday * (byDay.entries - byDay.ordinals)
}

/** Parse and validate the `RRULE:` line with DSH's accepted key/value grammar (`wall` feeds `startDefaults`). */
function parseRRuleLine(line, wall = null) {
  if (typeof line !== 'string' || !line.startsWith('RRULE:')) {
    return { ok: false, reason: '第二行必须以精确大写 RRULE: 开头（DSH recurrenceLines 区分大小写，小写 rrule: 会被拒）' }
  }
  const parts = new Map()
  for (const component of line.slice(6).split(';')) {
    const separator = component.indexOf('=')
    const key = component.slice(0, separator)
    const text = component.slice(separator + 1)
    if (separator <= 0 || text.length === 0 || parts.has(key)) return { ok: false, reason: `RRULE 部件必须为非空 KEY=VALUE 且键唯一（检查重复键或空段：${component}）` }
    if (!SUPPORTED_PARTS.has(key)) return { ok: false, reason: `RRULE 含 DSH 不支持的部件键 ${key}（仅允许 ${[...SUPPORTED_PARTS].join(', ')}）` }
    parts.set(key, text)
  }

  const freq = parts.get('FREQ')
  if (freq === undefined) return { ok: false, reason: 'RRULE 必须包含 FREQ' }
  if (freq === 'SECONDLY') return { ok: false, reason: 'DSH 不支持 FREQ=SECONDLY（拒 frequency_too_high：出现间隔须至少 60 秒）' }
  if (!FREQ_VALUES.has(freq)) return { ok: false, reason: 'FREQ 必须精确大写为 MINUTELY, HOURLY, DAILY, WEEKLY, MONTHLY, YEARLY' }

  let interval = 1
  if (parts.has('INTERVAL')) {
    const text = parts.get('INTERVAL')
    if (!UNSIGNED_INT.test(text) || Number(text) < 1 || Number(text) > Number.MAX_SAFE_INTEGER) return { ok: false, reason: 'INTERVAL 必须是正整数' }
    interval = Number(text)
  }

  let count
  if (parts.has('COUNT')) {
    const text = parts.get('COUNT')
    if (!UNSIGNED_INT.test(text) || Number(text) < 1 || Number(text) > 1000) return { ok: false, reason: `COUNT 必须是 1–1000 的整数（COUNT>1000 会被 DSH 拒 invalid_rule）：${text}` }
    count = Number(text)
  }

  let untilMs
  if (parts.has('UNTIL')) {
    const text = parts.get('UNTIL')
    const match = BASIC_UTC_RE.exec(text)
    const wall = match ? makeWall(Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6])) : null
    if (wall === null || wall.year < MIN_DSH_YEAR) return { ok: false, reason: `UNTIL 必须是合法的 UTC 时间 YYYYMMDDTHHMMSSZ（年份 0100–9999）：${text}` }
    untilMs = wallUtcMs(wall)
  }
  if (count !== undefined && untilMs !== undefined) return { ok: false, reason: 'RRULE 不能同时包含 COUNT 与 UNTIL（DSH 拒 invalid_rule）' }

  const wkst = parts.get('WKST') ?? 'MO'
  if (!WEEKDAYS.includes(wkst)) return { ok: false, reason: `WKST 必须是 MO..SU：${wkst}` }

  const lists = new Map()
  for (const [key, range] of LIST_RANGES) {
    if (!parts.has(key)) continue
    const values = validIntegerList(parts.get(key), range)
    if (values === null) return { ok: false, reason: `${key} 取值非法或重复（范围 ${range.min}..${range.max}${range.min < 0 ? '，非零' : ''}）：${parts.get(key)}` }
    lists.set(key, values)
  }
  let byDay = null
  if (parts.has('BYDAY')) {
    byDay = byDayStats(parts.get('BYDAY'))
    if (byDay === null) return { ok: false, reason: `BYDAY 含非法或重复的星期选择器：${parts.get('BYDAY')}` }
  }

  const ordinals = byDay?.ordinals ?? 0
  if ((lists.get('BYSECOND')?.length ?? 1) > 1) return { ok: false, reason: 'BYSECOND 只能包含 1 个值（DSH 要求间隔 ≥60 秒）' }
  if ((freq === 'MINUTELY' || freq === 'HOURLY') && (lists.size > 0 || byDay !== null)) {
    return { ok: false, reason: `FREQ=${freq} 不支持 BY 部件（DSH checkCombination 限制）` }
  }
  if ((lists.has('BYWEEKNO') || lists.has('BYYEARDAY')) && freq !== 'YEARLY') return { ok: false, reason: 'BYWEEKNO / BYYEARDAY 仅能与 FREQ=YEARLY 同用' }
  if (lists.has('BYMONTHDAY') && freq !== 'MONTHLY' && freq !== 'YEARLY') return { ok: false, reason: 'BYMONTHDAY 仅能与 FREQ=MONTHLY 或 YEARLY 同用' }
  if (ordinals > 0 && freq !== 'MONTHLY' && freq !== 'YEARLY') return { ok: false, reason: '带序号的 BYDAY（如 2TU）仅能与 MONTHLY / YEARLY 同用' }
  if (ordinals > 0 && lists.has('BYWEEKNO')) return { ok: false, reason: 'BYDAY 序号不能与 BYWEEKNO 同用' }
  if (lists.has('BYSETPOS') && lists.size === 1 && byDay === null) return { ok: false, reason: 'BYSETPOS 需要与另一 BY 部件同用' }

  // DSH prepareRRule computes checkCost on `startDefaults(values, start)` output,
  // which fills missing BYHOUR/BYMINUTE/BYSECOND and (when no date/ weekday filter
  // is present) BYDAY for WEEKLY or BYMONTHDAY/BYMONTH for MONTHLY/YEARLY from DTSTART.
  const costLists = new Map([...lists].map(([key, values]) => [key, [...values]]))
  let costByDay = byDay === null ? null : { ...byDay }
  if (wall !== null && freq !== 'MINUTELY' && freq !== 'HOURLY') {
    if (!costLists.has('BYHOUR')) costLists.set('BYHOUR', [wall.hour])
    if (!costLists.has('BYMINUTE')) costLists.set('BYMINUTE', [wall.minute])
    if (!costLists.has('BYSECOND')) costLists.set('BYSECOND', [wall.second])
    if (costByDay === null && !costLists.has('BYMONTHDAY') && !costLists.has('BYYEARDAY') && !costLists.has('BYWEEKNO')) {
      const weekdayIndex = (new Date(wallUtcMs(wall)).getUTCDay() + 6) % 7
      if (freq === 'WEEKLY') costByDay = { entries: 1, ordinals: 0, weekdayIndex }
      if (freq === 'MONTHLY' || freq === 'YEARLY') costLists.set('BYMONTHDAY', [wall.day])
      if (freq === 'YEARLY' && !costLists.has('BYMONTH')) costLists.set('BYMONTH', [wall.month])
    }
  }

  const size = key => costLists.get(key)?.length ?? Infinity
  const months = costLists.get('BYMONTH')?.length
  let periodDays
  switch (freq) {
    case 'MINUTELY':
    case 'HOURLY':
    case 'DAILY': periodDays = 1; break
    case 'WEEKLY': periodDays = Math.min(7, byDayDays(costByDay, 1)); break
    case 'MONTHLY': periodDays = Math.min(31, size('BYMONTHDAY'), byDayDays(costByDay, 5)); break
    default:
      periodDays = months === undefined
        ? Math.min(366, size('BYYEARDAY'), 12 * size('BYMONTHDAY'), 9 * size('BYWEEKNO'), byDayDays(costByDay, 53))
        : Math.min(31 * months, size('BYYEARDAY'), months * size('BYMONTHDAY'), 9 * size('BYWEEKNO'), months * byDayDays(costByDay, 5))
  }
  const times = ['BYHOUR', 'BYMINUTE', 'BYSECOND'].reduce((product, key) => product * (costLists.get(key)?.length ?? 1), 1)
  const candidates = periodDays * times
  const positions = costLists.get('BYSETPOS') ?? []
  if (candidates > 10_080) return { ok: false, reason: `单 FREQ 周期候选数超过 DSH 上限 10080（${candidates}）` }
  if (positions.length > 31) return { ok: false, reason: 'BYSETPOS 最多 31 个值' }
  // DSH schedule_create parses with rejectIneffectiveSetPositions: true.
  if (candidates === 1 && positions.length > 0) return { ok: false, reason: 'BYSETPOS 在单候选周期内无效，DSH schedule_create 会拒 invalid_rule' }
  if (positions.some(p => Math.abs(p) > candidates)) return { ok: false, reason: 'BYSETPOS 位置超出单周期候选数' }

  // Advisory-only sanity check: BYMONTH x BYMONTHDAY pairs that can never form a date
  // in any Gregorian year (e.g. Feb 30, Apr 31) have no occurrences in DSH (`not_future`).
  // Negative BYMONTHDAY counts from the month end, whose longest reach is the
  // leap-year length: February -29 is a real date (Feb 1 in a leap year), so
  // the bound for negatives is the same `maxD` as for positives.
  let impossibleMonthDay = false
  if (costLists.has('BYMONTH') && costLists.has('BYMONTHDAY')) {
    const effMonths = costLists.get('BYMONTH')
    const effDays = costLists.get('BYMONTHDAY')
    const anyPair = effMonths.some(m => {
      const maxD = m === 2 ? 29 : ([4, 6, 9, 11].includes(m) ? 30 : 31)
      return effDays.some(d => d !== 0 && Math.abs(d) <= maxD)
    })
    impossibleMonthDay = !anyPair
  }

  return { ok: true, freq, interval, count, untilMs, byPartsCount: lists.size + (byDay !== null ? 1 : 0), impossibleMonthDay }
}

/** DSH recurrenceLines shape: exactly two non-blank trimmed lines, DTSTART then `RRULE:`. */
function splitRRuleLines(rrule) {
  const lines = rrule.replaceAll('\r\n', '\n').trim().split('\n').map(line => line.trim()).filter(Boolean)
  if (lines.length !== 2) {
    return { ok: false, reason: `rrule 必须恰好包含一行 DTSTART 和一行 RRULE（非空行数须为 2，当前为 ${lines.length}）` }
  }
  if (!lines[0].startsWith('DTSTART') || !lines[1].startsWith('RRULE:')) {
    return { ok: false, reason: '首行须为 DTSTART、第二行须以精确大写 RRULE: 开头（顺序不能颠倒，前缀不可小写）' }
  }
  return { ok: true, startLine: lines[0], ruleLine: lines[1] }
}

/**
 * Epoch ms for a wall-clock tuple in `tzid` (omit `tzid` for UTC).
 * Two-pass offset method with candidate verification:
 * - repeated wall times (autumn fold) pick the earlier instant (matches DSH `disambiguation: 'earlier'`);
 * - nonexistent wall times (spring gap) map to the post-jump wall time (DSH rejects them for DTSTART;
 *   `precheckRRule` separately rejects such nonexistent wall times).
 * `nowMs` is used as an extra offset sample point.
 */
export function wallToInstantMs(wall, tzid, nowMs) {
  const target = wallUtcMs(wall)
  if (tzid === undefined || tzid === null || tzid === '') return target
  if (!intlRecognizes(tzid)) throw new RangeError(`Unknown time zone: ${String(tzid)}`)
  const offsets = new Set()
  for (const delta of [-172_800_000, -86_400_000, -3_600_000, 0, 3_600_000, 86_400_000, 172_800_000]) {
    offsets.add(tzOffsetMs(target + delta, tzid))
  }
  if (Number.isFinite(nowMs)) offsets.add(tzOffsetMs(nowMs, tzid))
  for (const offset of [...offsets]) offsets.add(tzOffsetMs(target - offset, tzid))

  const exact = []
  const after = []
  for (const offset of offsets) {
    const candidate = target - offset
    const localAsUtc = wallUtcMs(partsInTz(candidate, tzid))
    if (localAsUtc === target) exact.push(candidate)
    else if (localAsUtc > target) after.push(candidate)
  }
  if (exact.length > 0) return Math.min(...exact)
  if (after.length > 0) return Math.min(...after)
  return target - tzOffsetMs(target, tzid)
}

function shiftWallDays(wall, days) {
  const date = new Date(wallUtcMs(wall) + days * DAY_MS)
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour: wall.hour, minute: wall.minute, second: wall.second }
}

/** Whether any UTC offset change occurs in `[min(instantMs, now), max(instantMs, now)]` in `tzid`. */
function hasDstTransitionBetween(instantMs, now, tzid) {
  if (tzid === 'UTC') return false
  const lo = Math.min(instantMs, now)
  const hi = Math.max(instantMs, now)
  if (lo === hi) return false
  const baseOffset = tzOffsetMs(lo, tzid)
  const steps = 16
  for (let i = 1; i <= steps; i += 1) {
    if (tzOffsetMs(lo + ((hi - lo) * i) / steps, tzid) !== baseOffset) return true
  }
  return false
}

/**
 * Whether a future occurrence still exists (`'yes'`), is provably exhausted (`'no'`),
 * or is left to DSH (`'unknown'`).
 *
 * Narrow by design: BY* rules NEVER return `'no'` (DSH `countWindow` counts only
 * filter-matching wall clocks and skips nonexistent spring-gap walls, so nominal
 * `DTSTART + k*period` bounds are unsound). Finite-COUNT rules that cross a DST
 * transition are likewise conservative (`'unknown'`) for the same skip/fold reason.
 */
function futureOccurrenceStatus(info, wall, convertTz, instantMs, now) {
  const { count, untilMs, freq, interval, byPartsCount } = info
  if (byPartsCount > 0) return 'unknown'
  // DSH's scanWindow starts at min(now, UNTIL): a DTSTART past UNTIL yields
  // no occurrence at all, so it is reported exactly like an expired UNTIL.
  if (untilMs !== undefined && untilMs <= now) return 'no'
  if (untilMs !== undefined && instantMs > untilMs) return 'no'

  const convert = w => wallToInstantMs(w, convertTz, now)
  if (count !== undefined && instantMs <= now && hasDstTransitionBetween(instantMs, now, convertTz)) {
    return 'unknown'
  }
  if (count !== undefined) {
    if (freq === 'MINUTELY' || freq === 'HOURLY') {
      const step = interval * (freq === 'MINUTELY' ? 60_000 : 3_600_000)
      return instantMs + (count - 1) * step > now ? 'yes' : 'no'
    }
    if (freq === 'DAILY' || freq === 'WEEKLY') {
      const stepDays = interval * (freq === 'WEEKLY' ? 7 : 1)
      const lastMs = convert(shiftWallDays(wall, (count - 1) * stepDays))
      return lastMs > now ? 'yes' : 'no'
    }
    // MONTHLY / YEARLY without BY* parts: occurrence on DTSTART's month-day (skipping invalid dates).
    const kMax = count - 1
    for (let k = 0; k <= kMax; k += 1) {
      let y = wall.year
      let m = wall.month
      if (freq === 'MONTHLY') {
        const total = y * 12 + (m - 1) + k * interval
        y = Math.floor(total / 12)
        m = (total % 12) + 1
      } else {
        y = y + k * interval
      }
      if (wall.day > daysInMonthOf(y, m)) continue
      const candidateMs = convert({ year: y, month: m, day: wall.day, hour: wall.hour, minute: wall.minute, second: wall.second })
      if (candidateMs > now && (untilMs === undefined || candidateMs <= untilMs)) return 'yes'
    }
    return 'no'
  }

  // No COUNT: infinite rule without BY* and UNTIL has a future occurrence; otherwise leave UNTIL to the caller's advisory.
  if (untilMs === undefined) return 'yes'
  return 'unknown'
}

/**
 * Precheck a two-line rrule against `nowMs`.
 * Returns `{ ok, codes, reasons, form, tzid, dtstart_source, parsed_dtstart_utc,
 * parsed_dtstart_local, now_utc, lead_seconds, count, year_mismatch }`, or
 * `{ ok: true, skipped: true }` when `rrule` is empty / omitted.
 */
export function precheckRRule(rrule, { nowMs, localTz } = {}) {
  if (rrule === undefined || rrule === null || (typeof rrule === 'string' && rrule.trim() === '')) {
    return { ok: true, skipped: true }
  }
  const now = Number.isFinite(nowMs) ? nowMs : Date.now()
  const now_utc = new Date(now).toISOString()
  const defaultTz = resolveDefaultTz() || 'UTC'
  const displayTz = typeof localTz === 'string' && localTz !== '' && intlRecognizes(localTz) ? localTz : defaultTz

  const struct = typeof rrule === 'string' ? splitRRuleLines(rrule) : { ok: false, reason: 'rrule 必须是字符串' }
  const parsed = typeof rrule === 'string' ? parseDTstart(rrule) : { form: 'unknown', source: '', reason: 'rrule 必须是字符串' }
  const ruleInfo = struct.ok ? parseRRuleLine(struct.ruleLine, parsed.wall ?? null) : { ok: false, reason: struct.reason }
  const count = ruleInfo.count
  const form = parsed.form
  const tzid = form === 'tzid' ? parsed.tzid : undefined

  if (!struct.ok || (form !== 'tzid' && form !== 'utc') || !ruleInfo.ok) {
    const messages = []
    if (!struct.ok) messages.push(struct.reason)
    if (form !== 'tzid' && form !== 'utc' && parsed.reason) messages.push(parsed.reason)
    if (!ruleInfo.ok && ruleInfo.reason && !messages.includes(ruleInfo.reason)) messages.push(ruleInfo.reason)
    if (messages.length === 0) messages.push('无法解析 rrule')
    return {
      ok: false,
      codes: ['rrule-malformed'],
      reasons: messages.map(message => ({ code: 'rrule-malformed', message })),
      form,
      tzid,
      dtstart_source: parsed.source ?? '',
      parsed_dtstart_utc: null,
      parsed_dtstart_local: null,
      now_utc,
      lead_seconds: null,
      count,
      year_mismatch: false,
    }
  }

  const convertTz = form === 'tzid' ? tzid : 'UTC'
  const instantMs = wallToInstantMs(parsed.wall, convertTz, now)
  const diffMs = instantMs - now
  const parsed_dtstart_utc = new Date(instantMs).toISOString()
  const parsed_dtstart_local = formatIsoWithOffset(instantMs, displayTz)
  const lead_seconds = Math.round(diffMs / 1000)
  // Year comparison uses the DTSTART's own zone; display uses localTz.
  const nowYear = partsInTz(now, convertTz).year
  // Symmetric grace window: crossing New Year by less than 24h (year diff 1) is legitimate
  // on either side; a past COUNT=1 DTSTART is still flagged by dtstart-in-past-count1 below.
  const year_mismatch = parsed.wall.year !== nowYear && !(Math.abs(parsed.wall.year - nowYear) === 1 && Math.abs(diffMs) < DAY_MS)

  if (form === 'tzid' && wallUtcMs(partsInTz(instantMs, tzid)) !== wallUtcMs(parsed.wall)) {
    return {
      ok: false,
      codes: ['rrule-malformed'],
      reasons: [{ code: 'rrule-malformed', message: `该本地时刻因夏令时跳时不存在，DSH 会拒 invalid_rule（${parsed.source}）` }],
      form,
      tzid,
      dtstart_source: parsed.source,
      parsed_dtstart_utc,
      parsed_dtstart_local,
      now_utc,
      lead_seconds,
      count,
      year_mismatch: false,
    }
  }

  const codes = []
  const reasons = []
  const push = (code, message) => {
    codes.push(code)
    reasons.push({ code, message })
  }

  if (year_mismatch) {
    push('dtstart-year-mismatch', `rrule 年份 ${parsed.wall.year} 与当前年份 ${nowYear} 不一致，疑似年份笔误（DTSTART 时区 ${convertTz}）`)
  }

  const byPartsCount = ruleInfo.byPartsCount
  const futureStatus = futureOccurrenceStatus(ruleInfo, parsed.wall, convertTz, instantMs, now)
  if (count === 1 && byPartsCount === 0 && diffMs <= 0) {
    push('dtstart-in-past-count1', 'COUNT=1 时 DTSTART 必须严格在未来，schedule_create 会拒 not_future；与 TZID 形式无关（DTSTART 解析为 ' + `${parsed_dtstart_local} / ${parsed_dtstart_utc}，now=${now_utc}）`)
  } else if (byPartsCount === 0 && futureStatus === 'no') {
    const why = ruleInfo.untilMs !== undefined && ruleInfo.untilMs <= now
      ? 'UNTIL 已不晚于当前时刻'
      : (ruleInfo.untilMs !== undefined && instantMs > ruleInfo.untilMs
          ? 'DTSTART 晚于 UNTIL，DSH 的扫描窗口 min(now, UNTIL) 内没有任何 occurrence'
          : 'DTSTART 与 COUNT 限定的全部出现均已过去')
    push('rrule-no-future-occurrence', `规则已没有未来 occurrence（${why}），schedule_create 会拒 not_future；与 TZID 形式无关，请改用 suggested_rrule`)
  } else if (diffMs <= 0) {
    if (byPartsCount > 0) {
      push('dtstart-in-past', '含 BY* 部件的规则，未来出现由 DSH 计算，预检不判定耗尽；若 schedule_create 拒 not_future 请改用 suggested_rrule')
    } else if (futureStatus === 'yes') {
      push('dtstart-in-past', `DTSTART 已早于当前时刻（${parsed_dtstart_local}），但已确认限定范围内仍有未来 occurrence，将从下一个未来出现开始投递`)
    } else {
      push('dtstart-in-past', 'DTSTART 已早于当前时刻；该规则未能廉价确认剩余 occurrence（可能含 INTERVAL/UNTIL 部件或跨 DST 转换），建议改用 suggested_rrule 以免 schedule_create 拒 not_future')
    }
  }

  if (ruleInfo.impossibleMonthDay) {
    push('by-impossible-date', 'BYMONTH 与 BYMONTHDAY 组合在任意年份都无对应日期，该组合可能没有合法出现，DSH 会拒 not_future（建议改用 suggested_rrule）')
  }

  if (diffMs > 0 && diffMs < 30_000) {
    push('dtstart-too-close', `DTSTART 距当前时刻仅 ${(diffMs / 1000).toFixed(1)} 秒（不足 30 秒），生成 bootstrap prompt 可能赶不上，建议改用 suggested_rrule`)
  }

  const ok = !codes.includes('dtstart-year-mismatch') && !codes.includes('dtstart-in-past-count1') && !codes.includes('rrule-no-future-occurrence')
  return {
    ok,
    codes,
    reasons,
    form,
    tzid,
    dtstart_source: parsed.source,
    parsed_dtstart_utc,
    parsed_dtstart_local,
    now_utc,
    lead_seconds,
    count,
    year_mismatch,
  }
}

/**
 * Ready-to-copy two-line rrule at `nowMs + leadMs` (default now+2min, the safe
 * implementation of the policy's +1min). Uses `TZID=<tz>` only when `tz` is a DSH-accepted
 * zone and the generated wall time round-trips to the same instant and passes `precheckRRule`
 * (so DST autumn folds, abbreviations like EST and non-hour offsets fall back safely to UTC `Z`).
 */
export function suggestRRule({ nowMs, leadMs = suggestLeadMs, tz } = {}) {
  const base = Number.isFinite(nowMs) ? nowMs : Date.now()
  const lead = Number.isFinite(leadMs) ? leadMs : suggestLeadMs
  const targetMs = base + lead
  // Whole-second truncation for `...SS` format; never let the fallback land at or before base
  // (e.g. leadMs: 0 with fractional base ms) — self-checked below as well.
  const wholeTargetMs = Math.max(Math.floor(targetMs / 1000) * 1000, Math.floor(base / 1000) * 1000 + 1000)
  const target = new Date(wholeTargetMs)
  const compactUtc = `DTSTART:${target.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}\nRRULE:FREQ=DAILY;COUNT=1`
  const checkLead = wholeTargetMs - base

  const tryTz = (tzid, rr) => {
    if (!isDshTimeZone(tzid)) return undefined
    const parts = partsInTz(wholeTargetMs, tzid)
    if (wallToInstantMs(parts, tzid, base) !== wholeTargetMs) return undefined
    const checked = precheckRRule(rr, { nowMs: base, localTz: tzid })
    return checked.ok && checkLead >= lead - 1000 ? rr : undefined
  }

  const tzid = tz || resolveDefaultTz()
  if (isDshTimeZone(tzid)) {
    const parts = partsInTz(wholeTargetMs, tzid)
    const p = n => String(n).padStart(2, '0')
    const stamp = `${String(parts.year).padStart(4, '0')}${p(parts.month)}${p(parts.day)}T${p(parts.hour)}${p(parts.minute)}${p(parts.second)}`
    const candidate = `DTSTART;TZID=${tzid}:${stamp}\nRRULE:FREQ=DAILY;COUNT=1`
    const accepted = tryTz(tzid, candidate)
    if (accepted !== undefined) return accepted
  }
  const fallbackChecked = precheckRRule(compactUtc, { nowMs: base })
  if (!fallbackChecked.ok) {
    throw new Error(`suggestRRule self-check failed for fallback rrule: ${fallbackChecked.codes.join(',')}`)
  }
  return compactUtc
}
