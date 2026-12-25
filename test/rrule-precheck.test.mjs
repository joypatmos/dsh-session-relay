/**
 * Pure-function tests for src/rrule-precheck.js: DSH-aligned DTSTART/RRULE grammar,
 * year comparison & near-New-Year grace, past/COUNT/UNTIL exhaustion, lead_seconds,
 * DST spring gap / autumn fold (incl. Lord Howe), cross-date offsets and suggestRRule.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { precheckRRule, parseDTstart, suggestLeadMs, suggestRRule, wallToInstantMs } from '../src/rrule-precheck.js'

// 2026-12-25 08:12:23 +08 (Asia/Shanghai)
const NOW_MS = Date.UTC(2026, 11, 25, 0, 12, 23)
const TZID = 'Asia/Shanghai'

test('parseDTstart requires 6-digit time and DSH time zones (UTC or Area/Location)', () => {
  const tzid = parseDTstart('DTSTART;TZID=Asia/Shanghai:20251225T081500\nRRULE:FREQ=DAILY;COUNT=1')
  assert.equal(tzid.form, 'tzid')
  assert.equal(tzid.tzid, 'Asia/Shanghai')
  assert.deepEqual(tzid.wall, { year: 2025, month: 12, day: 25, hour: 8, minute: 15, second: 0 })
  assert.equal(tzid.source, 'DTSTART;TZID=Asia/Shanghai:20251225T081500')

  const crlf = parseDTstart('DTSTART;TZID=America/New_York:20260308T083045\r\nRRULE:FREQ=DAILY;COUNT=1\r\n')
  assert.deepEqual(crlf.wall, { year: 2026, month: 3, day: 8, hour: 8, minute: 30, second: 45 })

  const utc = parseDTstart('DTSTART:20261225T002500Z\nRRULE:FREQ=DAILY;COUNT=1')
  assert.equal(utc.form, 'utc')
  assert.deepEqual(utc.wall, { year: 2026, month: 12, day: 25, hour: 0, minute: 25, second: 0 })

  // DSH accepts TZID=UTC explicitly.
  const utcTzid = parseDTstart('DTSTART;TZID=UTC:20261225T002500\nRRULE:FREQ=DAILY;COUNT=1')
  assert.equal(utcTzid.form, 'tzid')
  assert.equal(utcTzid.tzid, 'UTC')

  for (const bad of [
    'DTSTART;TZID=Asia/Shanghai:20251225T0815\nRRULE:FREQ=DAILY;COUNT=1',
    'DTSTART:20261225T0025Z\nRRULE:FREQ=DAILY;COUNT=1',
    'DTSTART:20261225T081500\nRRULE:FREQ=DAILY;COUNT=1',
    'DTSTART;VALUE=DATE:20261225\nRRULE:FREQ=DAILY;COUNT=1',
    'DTSTART;TZID=EST:20261225T081500\nRRULE:FREQ=DAILY;COUNT=1',
    'DTSTART;TZID=GMT:20261225T081500\nRRULE:FREQ=DAILY;COUNT=1',
    'DTSTART;TZID=EST5EDT:20261225T081500\nRRULE:FREQ=DAILY;COUNT=1',
    'DTSTART;TZID=Not/AZone:20261225T081500\nRRULE:FREQ=DAILY;COUNT=1',
    'DTSTART;TZID=Asia/Shanghai:20261325T081500\nRRULE:FREQ=DAILY;COUNT=1',
    'DTSTART;TZID=Asia/Shanghai:20260230T081500\nRRULE:FREQ=DAILY;COUNT=1',
    'DTSTART;TZID=Asia/Shanghai:20261225T081560\nRRULE:FREQ=DAILY;COUNT=1',
    'DTSTART;TZID=Asia/Shanghai:00501225T081500\nRRULE:FREQ=DAILY;COUNT=1',
    'DTSTART:20261225T002500Z\nDTSTART;TZID=Asia/Shanghai:20261225T081500\nRRULE:FREQ=DAILY;COUNT=1',
  ]) {
    const parsed = parseDTstart(bad)
    assert.equal(parsed.form, 'unknown', bad)
    assert.ok(typeof parsed.reason === 'string' && parsed.reason.length > 0)
    const checked = precheckRRule(bad, { nowMs: NOW_MS, localTz: TZID })
    assert.equal(checked.ok, false, bad)
    assert.deepEqual(checked.codes, ['rrule-malformed'], bad)
  }
  assert.match(parseDTstart('DTSTART;TZID=EST:20261225T081500\nRRULE:FREQ=DAILY;COUNT=1').reason, /DSH 只接受 UTC 或 IANA Area\/Location 时区/)
  assert.equal(parseDTstart('RRULE:FREQ=DAILY;COUNT=1').form, 'none')
  assert.equal(parseDTstart('').form, 'none')
})

test('wallToInstantMs handles NY/Lord Howe DST, Los Angeles cross-date and 1900–1999 years', () => {
  assert.equal(wallToInstantMs({ year: 2026, month: 12, day: 25, hour: 8, minute: 15, second: 0 }, 'Asia/Shanghai', NOW_MS), Date.UTC(2026, 11, 25, 0, 15, 0))
  assert.equal(wallToInstantMs({ year: 2026, month: 12, day: 25, hour: 0, minute: 25, second: 0 }, undefined, NOW_MS), Date.UTC(2026, 11, 25, 0, 25, 0))

  // NY spring gap 02:30 -> post-jump 07:30Z; autumn fold 01:30 -> earlier EDT 05:30Z.
  assert.equal(wallToInstantMs({ year: 2026, month: 3, day: 8, hour: 2, minute: 30, second: 0 }, 'America/New_York', NOW_MS), Date.UTC(2026, 2, 8, 7, 30, 0))
  assert.equal(wallToInstantMs({ year: 2026, month: 11, day: 1, hour: 1, minute: 30, second: 0 }, 'America/New_York', NOW_MS), Date.UTC(2026, 10, 1, 5, 30, 0))

  // Australia/Lord_Howe 30-minute DST: 02:00 -> 02:30 spring gap; 01:30–02:00 autumn fold.
  assert.equal(wallToInstantMs({ year: 2026, month: 10, day: 4, hour: 2, minute: 15, second: 0 }, 'Australia/Lord_Howe', NOW_MS), Date.UTC(2026, 9, 3, 15, 45, 0))
  assert.equal(wallToInstantMs({ year: 2026, month: 4, day: 5, hour: 1, minute: 45, second: 0 }, 'Australia/Lord_Howe', NOW_MS), Date.UTC(2026, 3, 4, 14, 45, 0))

  // America/Los_Angeles (PST, UTC-8 in December): cross-midnight offsets.
  assert.equal(wallToInstantMs({ year: 2026, month: 12, day: 25, hour: 8, minute: 15, second: 0 }, 'America/Los_Angeles', NOW_MS), Date.UTC(2026, 11, 25, 16, 15, 0))
  assert.equal(wallToInstantMs({ year: 2026, month: 12, day: 25, hour: 20, minute: 0, second: 0 }, 'America/Los_Angeles', NOW_MS), Date.UTC(2026, 11, 26, 4, 0, 0))

  // 1950 must stay 1950 (no JS Date.UTC 1900+ quirk); year 50 works in pure conversion.
  assert.equal(wallToInstantMs({ year: 1950, month: 12, day: 25, hour: 0, minute: 15, second: 0 }, 'UTC', NOW_MS), Date.UTC(1950, 11, 25, 0, 15, 0))
  assert.equal(parseDTstart('DTSTART:19501225T001500Z\nRRULE:FREQ=DAILY;COUNT=1').wall.year, 1950)
})

test('precheckRRule flags the incident 2025 year mismatch with not_future explanation', () => {
  const res = precheckRRule('DTSTART;TZID=Asia/Shanghai:20251225T081500\nRRULE:FREQ=DAILY;COUNT=1', { nowMs: NOW_MS, localTz: TZID })
  assert.equal(res.ok, false)
  assert.equal(res.form, 'tzid')
  assert.equal(res.tzid, 'Asia/Shanghai')
  assert.equal(res.count, 1)
  assert.equal(res.year_mismatch, true)
  assert.equal(res.parsed_dtstart_utc, '2025-12-25T00:15:00.000Z')
  assert.ok(res.codes.includes('dtstart-year-mismatch'))
  assert.ok(res.codes.includes('dtstart-in-past-count1'))
  const messages = res.reasons.map(item => item.message).join('\n')
  assert.ok(messages.includes('rrule 年份 2025 与当前年份 2026 不一致，疑似年份笔误'))
  assert.ok(messages.includes('COUNT=1 时 DTSTART 必须严格在未来，schedule_create 会拒 not_future；与 TZID 形式无关'))
})

test('year boundary grace: UTC compares UTC year, near-future New Year rollover within 24h passes', () => {
  // Local is already 2027-01-01 07:50 +08, UTC is still 2026-12-31 23:50Z.
  const yearEndNow = Date.UTC(2026, 11, 31, 23, 50)
  const utcRes = precheckRRule('DTSTART:20261231T235900Z\nRRULE:FREQ=DAILY;COUNT=1', { nowMs: yearEndNow, localTz: 'Asia/Shanghai' })
  assert.equal(utcRes.ok, true)
  assert.equal(utcRes.year_mismatch, false)
  assert.deepEqual(utcRes.codes, [])
  assert.equal(utcRes.lead_seconds, 540)
  assert.equal(utcRes.parsed_dtstart_local, '2027-01-01T07:59:00+08:00', 'display local time still uses localTz')

  // suggestRRule crossing local midnight (2026 -> 2027) must pass its own precheck.
  const localYearEnd = Date.UTC(2026, 11, 31, 15, 59)
  const suggested = suggestRRule({ nowMs: localYearEnd, tz: 'Asia/Shanghai' })
  assert.equal(suggested, 'DTSTART;TZID=Asia/Shanghai:20270101T000100\nRRULE:FREQ=DAILY;COUNT=1')
  assert.equal(precheckRRule(suggested, { nowMs: localYearEnd, localTz: 'Asia/Shanghai' }).ok, true)

  // Far-future wrong year is still caught even when positive lead.
  const farFuture = precheckRRule('DTSTART:20361226T001500Z\nRRULE:FREQ=DAILY;COUNT=1', { nowMs: NOW_MS, localTz: TZID })
  assert.equal(farFuture.ok, false)
  assert.ok(farFuture.codes.includes('dtstart-year-mismatch'))
})

test('DST spring gap local time is rejected by precheck (DSH invalid_rule)', () => {
  for (const r of [
    'DTSTART;TZID=America/New_York:20260308T023000\nRRULE:FREQ=DAILY;COUNT=1',
    'DTSTART;TZID=Australia/Lord_Howe:20261004T021500\nRRULE:FREQ=DAILY;COUNT=1',
  ]) {
    const res = precheckRRule(r, { nowMs: Date.UTC(2026, 0, 1), localTz: TZID })
    assert.equal(res.ok, false, r)
    assert.deepEqual(res.codes, ['rrule-malformed'])
    assert.ok(res.reasons[0].message.includes('该本地时刻因夏令时跳时不存在，DSH 会拒 invalid_rule'))
  }
})

test('COUNT/UNTIL exhaustion yields rrule-no-future-occurrence; surviving or infinite rules give dtstart-in-past', () => {
  // 12-23 08:00 with COUNT=2 ends 12-24 -> exhausted before 12-25 08:12.
  const countExhausted = precheckRRule('DTSTART;TZID=Asia/Shanghai:20261223T080000\nRRULE:FREQ=DAILY;COUNT=2', { nowMs: NOW_MS, localTz: TZID })
  assert.equal(countExhausted.ok, false)
  assert.deepEqual(countExhausted.codes, ['rrule-no-future-occurrence'])
  assert.ok(countExhausted.reasons[0].message.includes('not_future'))

  // COUNT=5 ends 12-27 08:00 -> still has future occurrence.
  const countSurvives = precheckRRule('DTSTART;TZID=Asia/Shanghai:20261223T080000\nRRULE:FREQ=DAILY;COUNT=5', { nowMs: NOW_MS, localTz: TZID })
  assert.equal(countSurvives.ok, true)
  assert.deepEqual(countSurvives.codes, ['dtstart-in-past'])
  assert.ok(countSurvives.reasons[0].message.includes('将从下一个未来出现开始投递'))

  const untilPast = precheckRRule('DTSTART;TZID=Asia/Shanghai:20260101T081500\nRRULE:FREQ=DAILY;UNTIL=20260101T001500Z', { nowMs: NOW_MS, localTz: TZID })
  assert.equal(untilPast.ok, false)
  assert.deepEqual(untilPast.codes, ['rrule-no-future-occurrence'])

  // Future DTSTART but UNTIL already in the past also has no future occurrence.
  const futureDtstartPastUntil = precheckRRule('DTSTART:20261226T001500Z\nRRULE:FREQ=DAILY;UNTIL=20261224T001500Z', { nowMs: NOW_MS, localTz: TZID })
  assert.equal(futureDtstartPastUntil.ok, false)
  assert.ok(futureDtstartPastUntil.codes.includes('rrule-no-future-occurrence'))

  // Past DTSTART with no COUNT and no UNTIL -> infinite rule delivers from next future occurrence.
  const infinitePast = precheckRRule('DTSTART;TZID=Asia/Shanghai:20261224T080000\nRRULE:FREQ=DAILY', { nowMs: NOW_MS, localTz: TZID })
  assert.equal(infinitePast.ok, true)
  assert.deepEqual(infinitePast.codes, ['dtstart-in-past'])
  assert.equal(infinitePast.count, undefined)
  assert.ok(infinitePast.reasons[0].message.includes('将从下一个未来出现开始投递'))

  // MONTHLY past DTSTART with COUNT=2: both 11-15 and 12-15 past -> exhausted; COUNT=3 includes 2027-01-15.
  const monthlyDone = precheckRRule('DTSTART:20261115T001500Z\nRRULE:FREQ=MONTHLY;COUNT=2', { nowMs: NOW_MS, localTz: TZID })
  assert.deepEqual(monthlyDone.codes, ['rrule-no-future-occurrence'])
  const monthlyAlive = precheckRRule('DTSTART:20261115T001500Z\nRRULE:FREQ=MONTHLY;COUNT=3', { nowMs: NOW_MS, localTz: TZID })
  assert.equal(monthlyAlive.ok, true)
})

test('RRULE strictness matches DSH (line count/order/case, keys, SECONDLY, COUNT max, combinations)', () => {
  for (const bad of [
    'DTSTART:20261225T002500Z\nrrule:FREQ=DAILY;COUNT=1',
    'RRULE:FREQ=DAILY;COUNT=1\nDTSTART:20261225T002500Z',
    'DTSTART:20261225T002500Z\nRRULE:FREQ=DAILY;COUNT=1\nX-FOO:bar',
    'DTSTART:20261225T002500Z\nRRULE:FREQ=DAILY;FREQ=WEEKLY',
    'DTSTART:20261225T002500Z\nRRULE:FREQ=SECONDLY;COUNT=1',
    'DTSTART:20261225T002500Z\nRRULE:FREQ=DAILY;COUNT=1001',
    'DTSTART:20261225T002500Z\nRRULE:freq=DAILY;COUNT=1',
    'DTSTART:20261225T002500Z\nRRULE:FREQ=daily;COUNT=1',
    'DTSTART:20261225T002500Z\nRRULE:FREQ=DAILY;BYFOO=1',
    'DTSTART:20261225T002500Z\nRRULE:FREQ=DAILY;COUNT=2;UNTIL=20261230T001500Z',
    'DTSTART:20261225T002500Z\nRRULE:FREQ=DAILY;UNTIL=20261230T0015Z',
    'DTSTART:20261225T002500Z\nRRULE:FREQ=DAILY;BYSECOND=10,20',
    'DTSTART:20261225T002500Z\nRRULE:FREQ=HOURLY;BYHOUR=1',
    'DTSTART:20261225T002500Z\nRRULE:FREQ=DAILY;',
  ]) {
    const res = precheckRRule(bad, { nowMs: NOW_MS, localTz: TZID })
    assert.equal(res.ok, false, bad)
    assert.deepEqual(res.codes, ['rrule-malformed'], bad)
  }

  // Valid supported combinations parse and pass when DTSTART is in the future.
  const okBy = precheckRRule('DTSTART;TZID=Asia/Shanghai:20261228T083000\nRRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10', { nowMs: NOW_MS, localTz: TZID })
  assert.equal(okBy.ok, true)
  assert.deepEqual(okBy.codes, [])
})

test('precheckRRule distinguishes COUNT=1 past, too-close and valid future lead_seconds', () => {
  const pastSameYear = precheckRRule('DTSTART;TZID=Asia/Shanghai:20261225T080000\nRRULE:FREQ=DAILY;COUNT=1', { nowMs: NOW_MS, localTz: TZID })
  assert.deepEqual(pastSameYear.codes, ['dtstart-in-past-count1'])

  const close = precheckRRule('DTSTART:20261225T001240Z\nRRULE:FREQ=DAILY;COUNT=1', { nowMs: NOW_MS, localTz: TZID })
  assert.equal(close.ok, true)
  assert.deepEqual(close.codes, ['dtstart-too-close'])
  assert.equal(close.lead_seconds, 17)
  assert.deepEqual(precheckRRule('DTSTART:20261225T001253Z\nRRULE:FREQ=DAILY;COUNT=1', { nowMs: NOW_MS, localTz: TZID }).codes, [])

  const res = precheckRRule('DTSTART;TZID=Asia/Shanghai:20261225T081500\nRRULE:FREQ=DAILY;COUNT=1', { nowMs: NOW_MS, localTz: TZID })
  assert.equal(res.ok, true)
  assert.equal(res.parsed_dtstart_local, '2026-12-25T08:15:00+08:00')
  assert.equal(res.lead_seconds, 157)

  assert.deepEqual(precheckRRule(undefined, { nowMs: NOW_MS }), { ok: true, skipped: true })
  assert.deepEqual(precheckRRule('', { nowMs: NOW_MS }), { ok: true, skipped: true })
  assert.deepEqual(precheckRRule('   \n ', { nowMs: NOW_MS }), { ok: true, skipped: true })
})

test('suggestRRule self-checks folds and abbreviations and falls back to UTC Z', () => {
  assert.equal(suggestLeadMs, 120_000)
  assert.equal(suggestRRule({ nowMs: NOW_MS, tz: 'Asia/Shanghai' }), 'DTSTART;TZID=Asia/Shanghai:20261225T081423\nRRULE:FREQ=DAILY;COUNT=1')
  assert.equal(suggestRRule({ nowMs: NOW_MS, leadMs: 60_000, tz: 'Asia/Shanghai' }), 'DTSTART;TZID=Asia/Shanghai:20261225T081323\nRRULE:FREQ=DAILY;COUNT=1')
  assert.equal(precheckRRule(suggestRRule({ nowMs: NOW_MS, tz: 'Asia/Shanghai' }), { nowMs: NOW_MS }).ok, true)

  // Invalid zone or non-IANA abbreviation: fall back to UTC Z form.
  assert.equal(suggestRRule({ nowMs: NOW_MS, tz: 'Invalid/Zone' }), 'DTSTART:20261225T001423Z\nRRULE:FREQ=DAILY;COUNT=1')
  assert.equal(suggestRRule({ nowMs: NOW_MS, tz: 'EST' }), 'DTSTART:20261225T001423Z\nRRULE:FREQ=DAILY;COUNT=1')
  assert.equal(suggestRRule({ nowMs: NOW_MS, tz: 'GMT' }), 'DTSTART:20261225T001423Z\nRRULE:FREQ=DAILY;COUNT=1')

  // NY autumn fold second round: 06:20Z (01:20 EST); now+2min=06:22Z would be 01:22 EDT (05:22Z) if written as TZID.
  const foldNow = Date.UTC(2026, 10, 1, 6, 20)
  const foldSuggested = suggestRRule({ nowMs: foldNow, tz: 'America/New_York' })
  assert.equal(foldSuggested, 'DTSTART:20261101T062200Z\nRRULE:FREQ=DAILY;COUNT=1')
  const foldCheck = precheckRRule(foldSuggested, { nowMs: foldNow, localTz: 'America/New_York' })
  assert.equal(foldCheck.ok, true)
  assert.equal(foldCheck.lead_seconds, 120)

  // First round of the fold also self-checks cleanly (TZID earlier round resolves to itself).
  const foldFirstNow = Date.UTC(2026, 10, 1, 5, 20)
  const firstSuggested = suggestRRule({ nowMs: foldFirstNow, tz: 'America/New_York' })
  assert.equal(precheckRRule(firstSuggested, { nowMs: foldFirstNow, localTz: 'America/New_York' }).ok, true)

  // Non-integral millisecond nowMs: suggested still passes precheck with lead >= leadMs - 1000ms.
  const msNow = NOW_MS + 678
  const msSuggested = suggestRRule({ nowMs: msNow, tz: 'Asia/Shanghai' })
  const msCheck = precheckRRule(msSuggested, { nowMs: msNow, localTz: 'Asia/Shanghai' })
  assert.equal(msCheck.ok, true)
  assert.ok(Date.parse(msCheck.parsed_dtstart_utc) - msNow >= 120_000 - 1000)

  const original = Intl.DateTimeFormat
  Intl.DateTimeFormat = function (...args) {
    if (args.length === 0) return { resolvedOptions: () => ({ timeZone: undefined }) }
    return new original(...args)
  }
  try {
    assert.equal(suggestRRule({ nowMs: NOW_MS }), 'DTSTART:20261225T001423Z\nRRULE:FREQ=DAILY;COUNT=1')
  } finally {
    Intl.DateTimeFormat = original
  }
})

test('BY* COUNT rules never emit local exhaustion or count1-past codes (A1/A2/A4/A6/E1 and lead cases)', () => {
  const cases = [
    ['A1', 'DTSTART;TZID=Asia/Shanghai:20261218T090000\nRRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR;COUNT=5', Date.UTC(2026, 11, 24, 0, 0, 0)],
    ['A2', 'DTSTART;TZID=Asia/Shanghai:20260101T090000\nRRULE:FREQ=MONTHLY;BYMONTHDAY=30;COUNT=2', Date.UTC(2026, 2, 10, 0, 0, 0)],
    ['A4', 'DTSTART;TZID=Asia/Shanghai:20260101T090000\nRRULE:FREQ=MONTHLY;BYDAY=5MO;COUNT=3', Date.UTC(2026, 4, 1, 0, 0, 0)],
    ['A6', 'DTSTART;TZID=Asia/Shanghai:20260101T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO;BYMONTH=12;COUNT=2', Date.UTC(2026, 5, 1, 0, 0, 0)],
    ['E1', 'DTSTART;TZID=Asia/Shanghai:20261222T090000\nRRULE:FREQ=DAILY;BYDAY=MO;COUNT=1', Date.UTC(2026, 11, 25, 0, 12, 23)],
    ['lead-BY-3', 'DTSTART;TZID=Asia/Shanghai:20260101T090000\nRRULE:FREQ=MONTHLY;COUNT=1;BYDAY=MO', Date.UTC(2026, 0, 5)],
    // Additional BY* flavours (BYHOUR / BYMONTHDAY single / BYSETPOS) with COUNT=1 in the past:
    ['BY-HOUR-count1', 'DTSTART;TZID=Asia/Shanghai:20260101T090000\nRRULE:FREQ=DAILY;BYHOUR=9;COUNT=1', Date.UTC(2026, 1, 1)],
    ['BY-SETPOS-count1', 'DTSTART;TZID=Asia/Shanghai:20260101T090000\nRRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=1', Date.UTC(2026, 1, 15)],
  ]
  for (const [label, r, nowMs] of cases) {
    const res = precheckRRule(r, { nowMs, localTz: TZID })
    assert.equal(res.ok, true, label)
    assert.ok(!res.codes.includes('rrule-no-future-occurrence'), label)
    assert.ok(!res.codes.includes('dtstart-in-past-count1'), label)
    assert.ok(res.codes.includes('dtstart-in-past'), label)
    const msg = res.reasons.find(item => item.code === 'dtstart-in-past').message
    assert.ok(msg.includes('含 BY* 部件的规则，未来出现由 DSH 计算，预检不判定耗尽；若 schedule_create 拒 not_future 请改用 suggested_rrule'), label)
  }
})

test('COUNT rules crossing DST transitions conservatively avoid exhaustion blocks (F1/F2), non-DST COUNT still exact', () => {
  for (const [label, r, nowMs] of [
    ['F1', 'DTSTART;TZID=America/New_York:20261101T000000\nRRULE:FREQ=HOURLY;COUNT=3', Date.UTC(2026, 10, 1, 6, 30)],
    ['F2', 'DTSTART;TZID=America/New_York:20260307T023000\nRRULE:FREQ=DAILY;COUNT=2', Date.UTC(2026, 2, 8, 13, 0)],
  ]) {
    const res = precheckRRule(r, { nowMs, localTz: TZID })
    assert.equal(res.ok, true, label)
    assert.deepEqual(res.codes, ['dtstart-in-past'], label)
    assert.ok(!res.reasons[0].message.includes('将从下一个未来出现开始投递'))
  }

  // Fixed-offset zone without DST still gets exact non-BY* COUNT exhaustion.
  const shanghaiExhausted = precheckRRule('DTSTART;TZID=Asia/Shanghai:20261223T080000\nRRULE:FREQ=DAILY;COUNT=2', { nowMs: NOW_MS, localTz: TZID })
  assert.equal(shanghaiExhausted.ok, false)
  assert.deepEqual(shanghaiExhausted.codes, ['rrule-no-future-occurrence'])
})

test('startDefaults applied before checkCost/BYSETPOS (B1 accepted, C1–C4 rejected) and impossible BYMONTHDAY advisory (D1/D2)', () => {
  const now = NOW_MS
  const H = [...Array(24).keys()].join(',')
  const M = [...Array(60).keys()].join(',')
  for (const r of [
    `DTSTART;TZID=Asia/Shanghai:20261228T090000\nRRULE:FREQ=MONTHLY;BYHOUR=${H};BYMINUTE=${M}`,
    'DTSTART;TZID=Asia/Shanghai:20261228T090000\nRRULE:FREQ=MONTHLY;BYHOUR=0;BYMINUTE=0;BYSECOND=0;COUNT=2',
  ]) {
    const res = precheckRRule(r, { nowMs: now, localTz: TZID })
    assert.equal(res.ok, true, r)
    assert.deepEqual(res.codes, [])
  }

  for (const [label, r] of [
    ['C1', 'DTSTART;TZID=Asia/Shanghai:20261228T090000\nRRULE:FREQ=WEEKLY;BYSETPOS=1;BYHOUR=0'],
    ['C2', 'DTSTART;TZID=Asia/Shanghai:20261228T090000\nRRULE:FREQ=WEEKLY;BYSETPOS=3;BYHOUR=9,17'],
    ['C3', 'DTSTART;TZID=Asia/Shanghai:20261228T090000\nRRULE:FREQ=MONTHLY;BYSETPOS=3;BYHOUR=9,17'],
    ['C4', 'DTSTART;TZID=Asia/Shanghai:20261228T090000\nRRULE:FREQ=YEARLY;BYSETPOS=3;BYHOUR=9,17'],
  ]) {
    const res = precheckRRule(r, { nowMs: now, localTz: TZID })
    assert.equal(res.ok, false, label)
    assert.deepEqual(res.codes, ['rrule-malformed'], label)
  }

  for (const r of [
    'DTSTART:20261228T001500Z\nRRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30',
    'DTSTART:20261228T001500Z\nRRULE:FREQ=YEARLY;BYMONTH=4;BYMONTHDAY=31',
  ]) {
    const res = precheckRRule(r, { nowMs: now, localTz: TZID })
    assert.equal(res.ok, true, r, 'impossible BYMONTHDAY stays advisory (non-blocking)')
    assert.ok(res.codes.includes('by-impossible-date'))
    assert.ok(res.reasons.some(item => item.message.includes('该组合可能没有合法出现，DSH 会拒 not_future')))
  }
  // Possible month/day (e.g. Feb 29 leap day) is not flagged as impossible.
  const leapDay = precheckRRule('DTSTART:20261228T001500Z\nRRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29', { nowMs: now, localTz: TZID })
  assert.ok(!leapDay.codes.includes('by-impossible-date'))
  // Negative BYMONTHDAY counts from the month end: February -29 is a real date
  // in a leap year (Feb 1), so its bound is the leap-year length, not 28.
  const leapNeg = precheckRRule('DTSTART:20261228T001500Z\nRRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-29', { nowMs: now, localTz: TZID })
  assert.ok(!leapNeg.codes.includes('by-impossible-date'), 'Feb -29 is reachable in a leap year')
  const impossibleNeg = precheckRRule('DTSTART:20261228T001500Z\nRRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-30', { nowMs: now, localTz: TZID })
  assert.ok(impossibleNeg.codes.includes('by-impossible-date'), 'Feb -30 never exists')
})

test('a DTSTART past UNTIL has no occurrence even while UNTIL is still in the future (R3 P2-2)', () => {
  const now = Date.UTC(2026, 11, 25, 0, 12, 23)
  // UNTIL (02:00Z) is after now, but DTSTART (next day) is after UNTIL: DSH's
  // scan window min(now, UNTIL) contains no occurrence -> not_future.
  const res = precheckRRule('DTSTART:20261226T001500Z\nRRULE:FREQ=DAILY;UNTIL=20261225T020000Z', { nowMs: now, localTz: TZID })
  assert.equal(res.ok, false)
  assert.deepEqual(res.codes, ['rrule-no-future-occurrence'])
  assert.ok(res.reasons.some(item => item.message.includes('DTSTART 晚于 UNTIL')), 'the reason names the real cause, not an expired COUNT')
  // Control: DTSTART inside the window is fine.
  const ctl = precheckRRule('DTSTART:20261225T003000Z\nRRULE:FREQ=DAILY;UNTIL=20261225T020000Z', { nowMs: now, localTz: TZID })
  assert.equal(ctl.ok, true)
  assert.deepEqual(ctl.codes, [])
})

test('symmetric New-Year grace covers past-side crossing without year mismatch while past-count1 still reports (O-1)', () => {
  // now = 2027-01-01T00:10Z; UTC DTSTART 2026-12-31T23:00Z is 70 minutes ago (past, infinite DAILY) -> no year mismatch.
  const pastCross = precheckRRule('DTSTART:20261231T230000Z\nRRULE:FREQ=DAILY', { nowMs: Date.UTC(2027, 0, 1, 0, 10), localTz: 'UTC' })
  assert.equal(pastCross.year_mismatch, false)
  assert.deepEqual(pastCross.codes, ['dtstart-in-past'])
  assert.equal(pastCross.ok, true)

  // Past COUNT=1 in the grace window: year_mismatch waived, dtstart-in-past-count1 still reported.
  const pastCount1 = precheckRRule('DTSTART:20261231T235500Z\nRRULE:FREQ=DAILY;COUNT=1', { nowMs: Date.UTC(2027, 0, 1, 0, 10), localTz: 'UTC' })
  assert.equal(pastCount1.year_mismatch, false)
  assert.ok(pastCount1.codes.includes('dtstart-in-past-count1'))
  assert.equal(pastCount1.ok, false)
})

test('suggestRRule self-checks zero/tiny leadMs and Lord Howe fold fallback (O-2, O-5)', () => {
  const tiny = suggestRRule({ nowMs: NOW_MS + 678, leadMs: 0 })
  assert.equal(precheckRRule(tiny, { nowMs: NOW_MS + 678 }).ok, true)
  const tinyZ = suggestRRule({ nowMs: NOW_MS + 678, leadMs: 0, tz: 'EST' })
  assert.match(tinyZ, /^DTSTART:\d{8}T\d{6}Z\nRRULE:FREQ=DAILY;COUNT=1$/)
  assert.equal(precheckRRule(tinyZ, { nowMs: NOW_MS + 678 }).ok, true)

  const lhFoldSecond = suggestRRule({ nowMs: Date.UTC(2026, 3, 4, 15, 15), tz: 'Australia/Lord_Howe' })
  assert.equal(lhFoldSecond, 'DTSTART:20260404T151700Z\nRRULE:FREQ=DAILY;COUNT=1')
  assert.equal(precheckRRule(lhFoldSecond, { nowMs: Date.UTC(2026, 3, 4, 15, 15), localTz: 'Australia/Lord_Howe' }).ok, true)
  const lhFoldFirstNow = Date.UTC(2026, 3, 4, 14, 45)
  const lhFoldFirst = suggestRRule({ nowMs: lhFoldFirstNow, tz: 'Australia/Lord_Howe' })
  assert.equal(precheckRRule(lhFoldFirst, { nowMs: lhFoldFirstNow, localTz: 'Australia/Lord_Howe' }).ok, true)
})
