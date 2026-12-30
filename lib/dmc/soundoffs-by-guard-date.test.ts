import { describe, expect, it } from 'vitest'
import { countUnfinishedDuties, groupSoundoffsByGuardDate, soundoffFetchWindow, type DmcSoundoffLike } from './soundoffs-by-guard-date'

// Synthetic guards/ids. Mirrors SQL soundoff_work_date (see lib/soundoff/edit-lock.ts anchorAt): a Start / day_off
// lands on its own PHT date; an End lands on the PHT date of the latest open Start before it, else its own date.
type Row = DmcSoundoffLike & { id: string }
const G = 'guard-1'
const D = 'det-1'
const row = (id: string, type: Row['type'], submitted_at: string, guard_id = G): Row =>
  ({ id, guard_id, detachment_id: D, type, submitted_at })

describe('groupSoundoffsByGuardDate', () => {
  it('puts a night End submitted the next morning on the shift work date, not the next day', () => {
    const start = row('s', 'start', '2026-09-10T18:00:00+08:00')
    const end = row('e', 'end', '2026-09-11T06:05:00+08:00')
    const m = groupSoundoffsByGuardDate([start, end])
    expect(m.get(`${G}|2026-09-10`)).toEqual({ start, end, day_off: null })
    expect(m.has(`${G}|2026-09-11`)).toBe(false)
  })

  it('keeps a day shift Start and End on the same day', () => {
    const start = row('s', 'start', '2026-09-10T06:00:00+08:00')
    const end = row('e', 'end', '2026-09-10T18:00:00+08:00')
    const m = groupSoundoffsByGuardDate([end, start])
    expect(m.get(`${G}|2026-09-10`)).toEqual({ start, end, day_off: null })
    expect(m.size).toBe(1)
  })

  it('keys a Start just after midnight on its own PHT date (SQL: a Start is always its own date)', () => {
    const start = row('s', 'start', '2026-09-11T00:20:00+08:00')
    const end = row('e', 'end', '2026-09-11T08:30:00+08:00')
    const m = groupSoundoffsByGuardDate([start, end])
    expect(m.get(`${G}|2026-09-11`)).toEqual({ start, end, day_off: null })
  })

  it('an End that an earlier End already closed is an orphan on its own PHT date', () => {
    const s = row('s', 'start', '2026-09-10T18:00:00+08:00')
    const e1 = row('e1', 'end', '2026-09-11T06:00:00+08:00')
    const e2 = row('e2', 'end', '2026-09-11T09:00:00+08:00')
    const m = groupSoundoffsByGuardDate([s, e1, e2])
    expect(m.get(`${G}|2026-09-10`)?.end).toBe(e1)
    expect(m.get(`${G}|2026-09-11`)?.end).toBe(e2)
  })

  it('anchors each guard on its own Start only', () => {
    const sa = row('sa', 'start', '2026-09-10T18:00:00+08:00', 'guard-a')
    const eb = row('eb', 'end', '2026-09-11T06:05:00+08:00', 'guard-b')
    const m = groupSoundoffsByGuardDate([sa, eb])
    expect(m.get('guard-b|2026-09-11')?.end).toBe(eb)
    expect(m.get('guard-a|2026-09-10')?.end).toBeNull()
  })

  it('keys day_off on its own PHT date', () => {
    const off = row('o', 'day_off', '2026-09-12T07:00:00+08:00')
    expect(groupSoundoffsByGuardDate([off]).get(`${G}|2026-09-12`)?.day_off).toBe(off)
  })
})

describe('soundoffFetchWindow', () => {
  it('reaches a day before and two days past the period, so an End filed up to 48 h after a last-day Start is loaded', () => {
    expect(soundoffFetchWindow('2026-09-01', '2026-09-15')).toEqual({
      fromTs: '2026-08-31T00:00:00+08:00',
      toTs: '2026-09-17T23:59:59+08:00',
    })
  })
})

describe('groupSoundoffsByGuardDate with anchor context from other detachments', () => {
  const at = (id: string, det: string, type: Row['type'], submitted_at: string): Row =>
    ({ id, guard_id: G, detachment_id: det, type, submitted_at })

  // Start@A 09-10, End@B 09-11 closes that Start, then an orphan End@A 09-12. A view scoped to A loads only the
  // A rows; without the B End it would pair the 09-12 End with the 09-10 Start.
  const startA = at('sA', 'det-A', 'start', '2026-09-10T18:00:00+08:00')
  const endB = at('eB', 'det-B', 'end', '2026-09-11T06:00:00+08:00')
  const orphanEndA = at('eA', 'det-A', 'end', '2026-09-12T09:00:00+08:00')

  it('files an orphan End on its own date when an End at another detachment already closed the Start', () => {
    const m = groupSoundoffsByGuardDate([startA, orphanEndA], [startA, endB, orphanEndA])
    expect(m.get(`${G}|2026-09-12`)).toEqual({ start: null, end: orphanEndA, day_off: null })
    expect(m.get(`${G}|2026-09-10`)).toEqual({ start: startA, end: null, day_off: null })
  })

  it('without the context the same rows are mis-filed under the Start date (the scoped-view bug)', () => {
    const m = groupSoundoffsByGuardDate([startA, orphanEndA])
    expect(m.get(`${G}|2026-09-10`)?.end).toBe(orphanEndA)
  })

  it('only returns the displayed rows: context rows are never put in a cell', () => {
    const m = groupSoundoffsByGuardDate([startA, orphanEndA], [startA, endB, orphanEndA])
    const placed = [...m.values()].flatMap((s) => [s.start, s.end, s.day_off])
    expect(placed).not.toContain(endB)
  })

  it('still anchors a displayed End to a Start that only exists at another detachment', () => {
    const startB = at('sB', 'det-B', 'start', '2026-09-10T18:00:00+08:00')
    const endA = at('eA2', 'det-A', 'end', '2026-09-11T06:00:00+08:00')
    const m = groupSoundoffsByGuardDate([endA], [startB, endA])
    expect(m.get(`${G}|2026-09-10`)).toEqual({ start: null, end: endA, day_off: null })
    expect(m.has(`${G}|2026-09-11`)).toBe(false)
  })
})

describe('groupSoundoffsByGuardDate with a Start from before the fetch window', () => {
  const at = (id: string, det: string, type: Row['type'], submitted_at: string): Row =>
    ({ id, guard_id: G, detachment_id: det, type, submitted_at })

  // Start 08-30 20:00, nothing on 08-31, End 09-01 06:00. The Sep 1-15 page's window starts 08-31, so the Start is
  // outside it: it is only found through the lookback rows.
  const lookStart = at('sOld', 'det-B', 'start', '2026-08-30T20:00:00+08:00')
  const end = at('eNew', 'det-A', 'end', '2026-09-01T06:00:00+08:00')

  it('keys the End on the pre-window Start date when the lookback rows are supplied', () => {
    const m = groupSoundoffsByGuardDate([end], [lookStart, end])
    expect(m.get(`${G}|2026-08-30`)).toEqual({ start: null, end, day_off: null })
    expect(m.has(`${G}|2026-09-01`)).toBe(false)
  })

  it('an End inside the lookback that closed the earlier Start leaves a later End an orphan on its own date', () => {
    const closing = at('eMid', 'det-B', 'end', '2026-08-30T23:00:00+08:00')
    const m = groupSoundoffsByGuardDate([end], [lookStart, closing, end])
    expect(m.get(`${G}|2026-09-01`)).toEqual({ start: null, end, day_off: null })
    expect(m.has(`${G}|2026-08-30`)).toBe(false)
  })
})

describe('countUnfinishedDuties (period 2026-09-01..15)', () => {
  const lastNight = row('s1', 'start', '2026-09-15T19:00:00+08:00')
  const nextMorning = row('e1', 'end', '2026-09-16T07:00:00+08:00')
  const nextDayStart = row('s2', 'start', '2026-09-16T19:00:00+08:00')
  const nextDayEnd = row('e2', 'end', '2026-09-17T07:00:00+08:00')
  const earlierForgotten = row('s0', 'start', '2026-09-10T06:00:00+08:00')
  const laterStart = row('s3', 'start', '2026-09-12T06:00:00+08:00')
  const laterEnd = row('e3', 'end', '2026-09-12T18:00:00+08:00')
  // A staff backfill of a whole day stamped the Start and the End at the same PHT noon.
  const noonStart = row('s4', 'start', '2026-09-15T12:00:00+08:00')
  const noonEnd = row('e4', 'end', '2026-09-15T12:00:00+08:00')

  // [case, this store's rows, rows at other stores, guards counted]
  it.each<[string, Row[], Row[], number]>([
    ['a last-day night shift ended the next morning', [lastNight, nextMorning], [], 0],
    ['a Start in the period with no End', [lastNight], [], 1],
    ['a last-day Start with no End, then a whole duty the next day', [lastNight, nextDayStart, nextDayEnd], [], 1],
    ['a Start after the period with no End', [nextDayStart], [], 0],
    ['an End filed at another store', [lastNight], [nextMorning], 0],
    ['an earlier forgotten Start, then a completed duty in the period', [earlierForgotten, laterStart, laterEnd], [], 0],
    ['a Start and an End at the same instant, the End read from the all-sites rows', [noonStart], [noonEnd], 0],
    ['a tied End that closes an earlier date\'s Start instead', [earlierForgotten, noonStart, noonEnd], [], 1],
    ['an End microseconds after the next Start, within one millisecond', [
      lastNight,
      row('s5', 'start', '2026-09-16T07:00:00.123100+08:00'),
      row('e5', 'end', '2026-09-16T07:00:00.123900+08:00'),
    ], [], 1],
  ])('%s', (_case, rows, elsewhere, expected) => {
    expect(countUnfinishedDuties(rows, [...rows, ...elsewhere], '2026-09-01', '2026-09-15')).toBe(expected)
  })
})
