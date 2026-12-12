import { describe, expect, it } from 'vitest'
import {
  backlogAllowance,
  backlogDayNumber,
  estimateFinish,
  newLaneAllowance,
  perRunQuota,
  stalledLanes,
  windowMsBetween,
  type PaceSettings,
} from '../pace'

const S: PaceSettings = {
  backlogEnabled: true,
  backlogPaused: false,
  aiPaused: false,
  sendPaused: false,
  continueAt: '2026-11-13T00:00:00Z',
  ramp: { day1: 50, days2to4: 200, after: 600 },
  windowStart: '07:00',
  windowEnd: '21:00',
}

// PHT = UTC+8. 10:00 PHT on 2026-11-20 = 02:00Z.
const NOON_PHT = '2026-11-20T04:00:00Z'
const days = (n: number) => Array.from({ length: n }, (_, i) => `2026-11-${String(10 + i).padStart(2, '0')}`)

describe('backlogDayNumber', () => {
  it('is 1 with no earlier send days', () => {
    expect(backlogDayNumber([], '2026-11-20')).toBe(1)
  })
  it('counts distinct earlier days + 1, ignoring duplicates, today and later days', () => {
    expect(backlogDayNumber(['2026-11-18', '2026-11-18', '2026-11-19'], '2026-11-20')).toBe(3)
    expect(backlogDayNumber(['2026-11-19', '2026-11-20', '2026-11-21'], '2026-11-20')).toBe(2)
  })
})

describe('backlogAllowance', () => {
  it('day 1 allows 50, day 3 allows 200, day 6 allows 600', () => {
    expect(backlogAllowance({ nowIso: NOON_PHT, s: { ...S, continueAt: null }, sendDaysPht: [], sentTodayBacklog: 0 })).toEqual({
      allowed: 50,
      blockedBy: null,
    })
    expect(backlogAllowance({ nowIso: NOON_PHT, s: S, sendDaysPht: days(2), sentTodayBacklog: 0 }).allowed).toBe(200)
    expect(backlogAllowance({ nowIso: NOON_PHT, s: S, sendDaysPht: days(5), sentTodayBacklog: 0 }).allowed).toBe(600)
  })
  it('day 2 is 200 and day 4 is still 200, day 5 is 600', () => {
    expect(backlogAllowance({ nowIso: NOON_PHT, s: S, sendDaysPht: days(1), sentTodayBacklog: 0 }).allowed).toBe(200)
    expect(backlogAllowance({ nowIso: NOON_PHT, s: S, sendDaysPht: days(3), sentTodayBacklog: 0 }).allowed).toBe(200)
    expect(backlogAllowance({ nowIso: NOON_PHT, s: S, sendDaysPht: days(4), sentTodayBacklog: 0 }).allowed).toBe(600)
  })
  it('subtracts what was already sent today', () => {
    expect(backlogAllowance({ nowIso: NOON_PHT, s: S, sendDaysPht: [], sentTodayBacklog: 20 }).allowed).toBe(30)
  })
  it('day 2 without continue is awaiting_continue; day 1 needs none', () => {
    expect(
      backlogAllowance({ nowIso: NOON_PHT, s: { ...S, continueAt: null }, sendDaysPht: days(1), sentTodayBacklog: 0 }),
    ).toEqual({ allowed: 0, blockedBy: 'awaiting_continue' })
  })
  it('reports daily_limit_reached when today is used up', () => {
    expect(backlogAllowance({ nowIso: NOON_PHT, s: S, sendDaysPht: [], sentTodayBacklog: 50 })).toEqual({
      allowed: 0,
      blockedBy: 'daily_limit_reached',
    })
    expect(backlogAllowance({ nowIso: NOON_PHT, s: S, sendDaysPht: [], sentTodayBacklog: 70 }).allowed).toBe(0)
  })
  it('window: 06:59 blocked, 07:00 allowed, 20:59 allowed, 21:00 blocked (PHT)', () => {
    // 06:59 PHT = 22:59Z the day before
    const at = (iso: string) => backlogAllowance({ nowIso: iso, s: S, sendDaysPht: [], sentTodayBacklog: 0 })
    expect(at('2026-11-19T22:59:00Z')).toEqual({ allowed: 0, blockedBy: 'outside_window' })
    expect(at('2026-11-19T23:00:00Z')).toEqual({ allowed: 50, blockedBy: null })
    expect(at('2026-11-20T12:59:00Z')).toEqual({ allowed: 50, blockedBy: null })
    expect(at('2026-11-20T13:00:00Z')).toEqual({ allowed: 0, blockedBy: 'outside_window' })
  })
  it('a send at 23:30 PHT counts in that PHT day, and 00:15 PHT starts a new one', () => {
    // 23:30 PHT on 11-19 = 15:30Z on 11-19; today is the 19th for day numbering
    const sendDays = ['2026-11-18']
    const wide = { ...S, windowStart: '00:00', windowEnd: '23:59' }
    const late = backlogAllowance({ nowIso: '2026-11-19T15:30:00Z', s: wide, sendDaysPht: sendDays, sentTodayBacklog: 0 })
    expect(late.allowed).toBe(200) // day 2 (11-18 earlier, 11-19 today)
    const after = backlogAllowance({ nowIso: '2026-11-19T16:15:00Z', s: wide, sendDaysPht: [...sendDays, '2026-11-19'], sentTodayBacklog: 0 })
    expect(after.allowed).toBe(200) // 00:15 PHT on 11-20 = day 3 (still 200)
    expect(backlogDayNumber([...sendDays, '2026-11-19'], '2026-11-20')).toBe(3)
    expect(backlogDayNumber([...sendDays, '2026-11-19'], '2026-11-19')).toBe(2)
  })
  it('blocks, in order: switch_off, paused, ai_paused, send_paused', () => {
    const run = (s: Partial<PaceSettings>) =>
      backlogAllowance({ nowIso: NOON_PHT, s: { ...S, ...s }, sendDaysPht: [], sentTodayBacklog: 0 })
    expect(run({ backlogEnabled: false })).toEqual({ allowed: 0, blockedBy: 'switch_off' })
    expect(run({ backlogPaused: true })).toEqual({ allowed: 0, blockedBy: 'paused' })
    expect(run({ aiPaused: true })).toEqual({ allowed: 0, blockedBy: 'ai_paused' })
    expect(run({ sendPaused: true })).toEqual({ allowed: 0, blockedBy: 'send_paused' })
    expect(run({ backlogEnabled: false, backlogPaused: true, aiPaused: true })).toEqual({ allowed: 0, blockedBy: 'switch_off' })
  })
})

describe('perRunQuota', () => {
  const q = (remainingToday: number, nowIso: string) =>
    perRunQuota({ remainingToday, nowIso, windowEnd: '21:00', cadenceMinutes: 1, maxPerRun: 10 })
  it('600 left at 07:00 PHT spreads to 1 per run', () => {
    expect(q(600, '2026-11-19T23:00:00Z')).toBe(1)
  })
  it('30 left at 20:59 PHT is capped at 10 (last run in the window)', () => {
    expect(q(30, '2026-11-20T12:59:00Z')).toBe(10)
  })
  it('never exceeds what is left, and is 0 when nothing is left or the window is over', () => {
    expect(q(3, '2026-11-20T12:59:00Z')).toBe(3)
    expect(q(0, '2026-11-20T04:00:00Z')).toBe(0)
    expect(q(50, '2026-11-20T13:00:00Z')).toBe(0)
    expect(q(50, '2026-11-20T14:00:00Z')).toBe(0)
  })
  it('respects a slower cadence', () => {
    // 20:00 PHT, 60 min left, cadence 5 => 12 runs; 60 left => 5 per run
    expect(perRunQuota({ remainingToday: 60, nowIso: '2026-11-20T12:00:00Z', windowEnd: '21:00', cadenceMinutes: 5, maxPerRun: 10 })).toBe(5)
  })
})

describe('newLaneAllowance', () => {
  it('allows the whole cap when nothing is sent', () => {
    expect(newLaneAllowance({ sentThisRun: 0, sentTodayNew: 0, capRun: 20, capDay: 400 })).toEqual({ allowed: 20, capHit: null })
  })
  it('caps at 20 per run', () => {
    expect(newLaneAllowance({ sentThisRun: 5, sentTodayNew: 5, capRun: 20, capDay: 400 })).toEqual({ allowed: 15, capHit: null })
    expect(newLaneAllowance({ sentThisRun: 20, sentTodayNew: 20, capRun: 20, capDay: 400 })).toEqual({ allowed: 0, capHit: 'run' })
  })
  it('caps at 400 per PHT day', () => {
    expect(newLaneAllowance({ sentThisRun: 0, sentTodayNew: 395, capRun: 20, capDay: 400 })).toEqual({ allowed: 5, capHit: null })
    expect(newLaneAllowance({ sentThisRun: 0, sentTodayNew: 400, capRun: 20, capDay: 400 })).toEqual({ allowed: 0, capHit: 'day' })
    expect(newLaneAllowance({ sentThisRun: 3, sentTodayNew: 450, capRun: 20, capDay: 400 })).toEqual({ allowed: 0, capHit: 'day' })
  })
})

describe('estimateFinish', () => {
  it('9,000 remaining from day 1 finishes 17 days after day 1', () => {
    expect(estimateFinish({ remaining: 9000, s: S, sendDaysPht: [], sentTodayBacklog: 0, todayPht: '2026-11-20' })).toEqual({
      finishDatePht: '2026-12-07',
      daysLeft: 17,
      blockedBy: null,
    })
  })
  it('counts what was already sent today against today', () => {
    // 650 left = 50 (day 1) + 3 x 200: fresh finishes on day 4; with 50 already sent today, day 5
    const at = (sent: number) =>
      estimateFinish({ remaining: 650, s: S, sendDaysPht: [], sentTodayBacklog: sent, todayPht: '2026-11-20' })
    expect(at(0)).toEqual({ finishDatePht: '2026-11-23', daysLeft: 3, blockedBy: null })
    expect(at(50)).toEqual({ finishDatePht: '2026-11-24', daysLeft: 4, blockedBy: null })
  })
  it('nothing remaining finishes today', () => {
    expect(estimateFinish({ remaining: 0, s: S, sendDaysPht: [], sentTodayBacklog: 0, todayPht: '2026-11-20' })).toEqual({
      finishDatePht: '2026-11-20',
      daysLeft: 0,
      blockedBy: null,
    })
  })
  it('assumes continue is given (continueAt null is not a block)', () => {
    const r = estimateFinish({ remaining: 100, s: { ...S, continueAt: null }, sendDaysPht: days(2), sentTodayBacklog: 0, todayPht: '2026-11-20' })
    expect(r.blockedBy).toBeNull()
    expect(r.daysLeft).toBe(0)
  })
  it('paused / off / ai / send paused give no date and a reason', () => {
    const e = (s: Partial<PaceSettings>) =>
      estimateFinish({ remaining: 9000, s: { ...S, ...s }, sendDaysPht: [], sentTodayBacklog: 0, todayPht: '2026-11-20' })
    expect(e({ backlogPaused: true })).toEqual({ finishDatePht: null, daysLeft: null, blockedBy: 'paused' })
    expect(e({ backlogEnabled: false })).toEqual({ finishDatePht: null, daysLeft: null, blockedBy: 'switch_off' })
    expect(e({ aiPaused: true }).blockedBy).toBe('ai_paused')
    expect(e({ sendPaused: true }).blockedBy).toBe('send_paused')
  })
  it('a zero ramp gives no date instead of looping', () => {
    const r = estimateFinish({ remaining: 10, s: { ...S, ramp: { day1: 0, days2to4: 0, after: 0 } }, sendDaysPht: [], sentTodayBacklog: 0, todayPht: '2026-11-20' })
    expect(r).toEqual({ finishDatePht: null, daysLeft: null, blockedBy: 'no_capacity' })
  })
})

describe('windowMsBetween', () => {
  const H = 3_600_000
  // PHT = UTC+8: 20:30 PHT on 2026-11-19 = 12:30Z.
  const at = (day: string, hhmm: string) => Date.parse(`${day}T${hhmm}:00+08:00`)
  it('counts only the hours inside the window', () => {
    expect(windowMsBetween(at('2026-11-19', '20:30'), at('2026-11-20', '02:00'), '07:00', '21:00')).toBe(0.5 * H)
    expect(windowMsBetween(at('2026-11-20', '06:00'), at('2026-11-20', '09:00'), '07:00', '21:00')).toBe(2 * H)
  })
  it('a whole day is one window length, across several days', () => {
    expect(windowMsBetween(at('2026-11-19', '00:00'), at('2026-11-20', '00:00'), '07:00', '21:00')).toBe(14 * H)
    expect(windowMsBetween(at('2026-11-18', '12:00'), at('2026-11-20', '12:00'), '07:00', '21:00')).toBe(28 * H)
  })
  it('is 0 for a reversed range or a window that ends before it starts', () => {
    expect(windowMsBetween(at('2026-11-20', '12:00'), at('2026-11-19', '12:00'), '07:00', '21:00')).toBe(0)
    expect(windowMsBetween(at('2026-11-19', '00:00'), at('2026-11-20', '00:00'), '21:00', '07:00')).toBe(0)
  })
  it('handles the PHT day edge at 23:30 (a UTC day would split it differently)', () => {
    // 23:30 PHT Nov 19 = 15:30Z Nov 19; 07:30 PHT Nov 20 = 23:30Z Nov 19: still the same UTC day.
    expect(windowMsBetween(at('2026-11-19', '23:30'), at('2026-11-20', '07:30'), '07:00', '21:00')).toBe(0.5 * H)
    expect(windowMsBetween(at('2026-11-19', '23:30'), at('2026-11-19', '23:45'), '00:00', '23:59')).toBe(15 * 60_000)
  })
})

describe('stalledLanes', () => {
  const H = 3_600_000
  const at = (day: string, hhmm: string) => Date.parse(`${day}T${hhmm}:00+08:00`)
  const iso = (ms: number) => new Date(ms).toISOString()
  const base = (nowMs: number, over: Partial<Parameters<typeof stalledLanes>[0]> = {}): Parameters<typeof stalledLanes>[0] => ({
    nowMs,
    s: S,
    newEnabled: true,
    oldestNewReadyAt: null,
    oldestBacklogTouchedAt: null,
    lastBacklogSentAt: null,
    backlogBlockedBy: null,
    ...over,
  })

  it('new lane: 31 minutes of waiting at 03:00 PHT is stalled (the lane sends any hour)', () => {
    const now = at('2026-11-20', '03:00')
    expect(stalledLanes(base(now, { oldestNewReadyAt: iso(now - 31 * 60_000) }))).toEqual(['new'])
    expect(stalledLanes(base(now, { oldestNewReadyAt: iso(now - 29 * 60_000) }))).toEqual([])
  })
  it('new lane off: never stalled', () => {
    const now = at('2026-11-20', '12:00')
    expect(stalledLanes(base(now, { newEnabled: false, oldestNewReadyAt: iso(now - 3 * H) }))).toEqual([])
  })
  it('backlog: overnight is not stalled (02:00, last touched 20:30 the day before)', () => {
    const now = at('2026-11-20', '02:00')
    expect(stalledLanes(base(now, { oldestBacklogTouchedAt: iso(at('2026-11-19', '20:30')), backlogBlockedBy: 'outside_window' }))).toEqual([])
    // even if the caller passes no block, only 30 window minutes have passed
    expect(stalledLanes(base(now, { oldestBacklogTouchedAt: iso(at('2026-11-19', '20:30')) }))).toEqual([])
  })
  it('backlog: 14 window hours without progress is stalled; 13 is not', () => {
    // touched 08:00 on the 19th; at 08:00 on the 20th: 13h (to 21:00) + 1h = 14h
    expect(stalledLanes(base(at('2026-11-20', '08:00'), { oldestBacklogTouchedAt: iso(at('2026-11-19', '08:00')) }))).toEqual(['backlog'])
    expect(stalledLanes(base(at('2026-11-20', '07:59'), { oldestBacklogTouchedAt: iso(at('2026-11-19', '08:00')) }))).toEqual([])
  })
  it('backlog: a recent send or a recent continue resets the clock', () => {
    const now = at('2026-11-20', '12:00')
    const old = iso(at('2026-11-10', '12:00'))
    expect(stalledLanes(base(now, { oldestBacklogTouchedAt: old }))).toEqual(['backlog'])
    expect(stalledLanes(base(now, { oldestBacklogTouchedAt: old, lastBacklogSentAt: iso(now - 2 * H) }))).toEqual([])
    expect(stalledLanes(base(now, { oldestBacklogTouchedAt: old, s: { ...S, continueAt: iso(now - H) } }))).toEqual([])
  })
  it('backlog blocked by awaiting continue, the daily allowance or a pause is never stalled', () => {
    const now = at('2026-11-20', '12:00')
    const old = iso(at('2026-11-10', '12:00'))
    for (const b of ['awaiting_continue', 'daily_limit_reached', 'paused', 'switch_off', 'ai_paused', 'send_paused'] as const) {
      expect(stalledLanes(base(now, { oldestBacklogTouchedAt: old, backlogBlockedBy: b }))).toEqual([])
    }
    expect(stalledLanes(base(now, { oldestBacklogTouchedAt: old, s: { ...S, backlogPaused: true } }))).toEqual([])
    expect(stalledLanes(base(now, { oldestBacklogTouchedAt: old, s: { ...S, backlogEnabled: false } }))).toEqual([])
  })
  it('no sendable backlog row: not stalled', () => {
    expect(stalledLanes(base(at('2026-11-20', '12:00')))).toEqual([])
  })
  it('an AI or send pause stops both lanes from being called stalled', () => {
    const now = at('2026-11-20', '12:00')
    const over = { oldestNewReadyAt: iso(now - 3 * H), oldestBacklogTouchedAt: iso(now - 40 * H) }
    expect(stalledLanes(base(now, { ...over, s: { ...S, sendPaused: true } }))).toEqual([])
    expect(stalledLanes(base(now, { ...over, s: { ...S, aiPaused: true } }))).toEqual([])
    expect(stalledLanes(base(now, over))).toEqual(['new', 'backlog'])
  })
})
