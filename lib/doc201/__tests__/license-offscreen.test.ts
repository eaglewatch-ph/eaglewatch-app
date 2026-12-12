import { describe, expect, it } from 'vitest'
import {
  buildOffScreenDigest, isoWeekKey, lastCompletedWeek, latestOffScreen, oldestOffScreenWeekStart, toOffScreenChange, weeklyOffScreenCounts,
  type OffScreenChange,
} from '../license-offscreen'

const at = (changedAt: string) => ({ changedAt })
const change = (over: Partial<OffScreenChange> = {}): OffScreenChange => ({
  id: '1', employeeId: 'e1', guardName: 'Test Guard', guardCode: 'G-0001', changedAt: '2026-11-10T03:00:00Z',
  oldExpiry: '2026-03-01', newExpiry: '2028-03-01', ...over,
})

describe('weeklyOffScreenCounts', () => {
  // Tuesday 17 Nov 2026 (PHT): this week starts Monday 16 Nov.
  const today = '2026-11-17'

  it('returns 8 weeks, this week first, Monday to Sunday, zeros shown as 0', () => {
    const w = weeklyOffScreenCounts([], today, null)
    expect(w).toHaveLength(8)
    expect(w[0]).toEqual({ weekStart: '2026-11-16', weekEnd: '2026-11-22', isCurrent: true, count: 0, status: 'tracked' })
    expect(w[1].weekStart).toBe('2026-11-09')
    expect(w[7].weekStart).toBe('2026-09-28')
    expect(w.filter((x) => x.isCurrent)).toHaveLength(1)
    expect(w.every((x) => x.count === 0)).toBe(true)
  })

  it('Sunday 23:59:59 PHT (15:59:59Z) is still last week; 16:00:00Z is Monday 00:00 PHT, this week', () => {
    const w = weeklyOffScreenCounts([at('2026-11-15T15:59:59Z'), at('2026-11-15T16:00:00Z'), at('2026-11-15T16:00:00.001Z')], today, null)
    expect(w[0].count).toBe(2)
    expect(w[1].count).toBe(1)
  })

  it('crosses a year boundary (week of Mon 28 Dec 2026 holds 31 Dec and 1 Jan)', () => {
    const w = weeklyOffScreenCounts([at('2026-12-31T10:00:00Z'), at('2027-01-01T01:00:00Z'), at('2026-12-27T10:00:00Z')], '2027-01-02', null)
    expect(w[0]).toMatchObject({ weekStart: '2026-12-28', weekEnd: '2027-01-03', count: 2 })
    expect(w[1]).toMatchObject({ weekStart: '2026-12-21', count: 1 })
  })

  it('a Sunday today belongs to the week that began six days earlier', () => {
    expect(weeklyOffScreenCounts([], '2026-11-22', null)[0].weekStart).toBe('2026-11-16')
  })

  it('ignores rows older than the 8 weeks, in the future, or with an unreadable time', () => {
    const w = weeklyOffScreenCounts([at('2026-09-27T15:59:59Z'), at('2026-11-30T00:00:00Z'), at('nonsense')], today, null)
    expect(w.map((x) => x.count)).toEqual([0, 0, 0, 0, 0, 0, 0, 0])
  })

  it('weeks wholly before the tracking start are "not tracked" (null, never 0); the start week is partial; later weeks tracked', () => {
    // Tracking started Wed 28 Oct 2026 10:00 PHT: week of 26 Oct is partial, 19 Oct and before not tracked.
    const w = weeklyOffScreenCounts([at('2026-10-29T01:00:00Z'), at('2026-11-10T01:00:00Z')], today, '2026-10-28T02:00:00Z')
    expect(w.map((x) => x.status)).toEqual(['tracked', 'tracked', 'tracked', 'partial', 'not_tracked', 'not_tracked', 'not_tracked', 'not_tracked'])
    expect(w[3]).toMatchObject({ weekStart: '2026-10-26', count: 1 })
    expect(w[1].count).toBe(1)
    expect(w[4].count).toBeNull()
    expect(w.slice(4).every((x) => x.count === null)).toBe(true)
  })

  it('a start exactly at Monday 00:00 PHT makes that week fully tracked and the one before not tracked', () => {
    const w = weeklyOffScreenCounts([], today, '2026-11-08T16:00:00Z') // Mon 9 Nov 00:00 PHT
    expect(w[1].status).toBe('tracked')
    expect(w[2].status).toBe('not_tracked')
  })

  it('a start inside the current week makes only the current week partial', () => {
    const w = weeklyOffScreenCounts([at('2026-11-17T00:00:00Z')], today, '2026-11-16T20:00:00Z')
    expect(w[0]).toMatchObject({ status: 'partial', count: 1 })
    expect(w[1]).toMatchObject({ status: 'not_tracked', count: null })
  })

  it('an unreadable start is treated as no start (every week tracked)', () => {
    expect(weeklyOffScreenCounts([], today, 'junk').every((x) => x.status === 'tracked')).toBe(true)
  })
})

describe('window helpers', () => {
  it('the oldest week starts 7 weeks before this Monday', () => {
    expect(oldestOffScreenWeekStart('2026-11-17')).toBe('2026-09-28')
  })
  it('the last completed week is the Monday-to-Monday week before the current one, also when run on a Sunday', () => {
    expect(lastCompletedWeek('2026-11-16')).toEqual({ start: '2026-11-09', endExclusive: '2026-11-16' })
    expect(lastCompletedWeek('2026-11-22')).toEqual({ start: '2026-11-09', endExclusive: '2026-11-16' })
    expect(lastCompletedWeek('2027-01-04')).toEqual({ start: '2026-12-28', endExclusive: '2027-01-04' })
  })
  it('isoWeekKey: the ISO week of a date, zero-padded, year of the Thursday (the claim key shape YYYY-Www)', () => {
    expect(isoWeekKey('2026-11-09')).toBe('2026-W46')
    expect(isoWeekKey('2026-11-15')).toBe('2026-W46') // the Sunday ends the same week
    expect(isoWeekKey('2026-12-28')).toBe('2026-W53') // 2026 has 53 ISO weeks
    expect(isoWeekKey('2027-01-03')).toBe('2026-W53') // a Sunday in January still belongs to the old year's last week
    expect(isoWeekKey('2027-01-04')).toBe('2027-W01')
    expect(isoWeekKey('2024-12-30')).toBe('2025-W01') // Monday in December that belongs to next year
    expect(isoWeekKey('2026-01-05')).toBe('2026-W02')
  })
})

describe('latestOffScreen', () => {
  it('orders newest first, ties by id descending (numerically, big ids too), and limits', () => {
    const rows = [
      change({ id: '9', changedAt: '2026-11-10T00:00:00Z' }),
      change({ id: '10', changedAt: '2026-11-10T00:00:00Z' }),
      change({ id: '2', changedAt: '2026-11-11T00:00:00Z' }),
      change({ id: '1', changedAt: '2026-11-01T00:00:00Z' }),
    ]
    const copy = [...rows]
    expect(latestOffScreen(rows, 3).map((r) => r.id)).toEqual(['2', '10', '9'])
    expect(rows).toEqual(copy)
  })
})

describe('toOffScreenChange', () => {
  it('shapes the embed (object or array) and falls back for a missing employee', () => {
    const base = { id: 5, employee_id: 'e1', changed_at: '2026-11-10T00:00:00Z', old_expiry: null, new_expiry: '2028-01-01' }
    expect(toOffScreenChange({ ...base, employees: { full_name: ' A B ', guard_code: ' G-1 ' } })).toMatchObject({ id: '5', guardName: 'A B', guardCode: 'G-1', oldExpiry: null })
    expect(toOffScreenChange({ ...base, employees: [{ full_name: 'C D', guard_code: null }] })).toMatchObject({ guardName: 'C D', guardCode: null })
    expect(toOffScreenChange({ ...base, employees: null })).toMatchObject({ guardName: 'Guard', guardCode: null })
  })
})

describe('buildOffScreenDigest', () => {
  const week = { start: '2026-11-09', endExclusive: '2026-11-16' }

  it('nothing to say for zero changes', () => {
    expect(buildOffScreenDigest([], week)).toBeNull()
  })

  it('singular title, one line with name, code, old -> new and the Manila date', () => {
    const d = buildOffScreenDigest([change({ changedAt: '2026-11-10T17:00:00Z' })], week)!
    expect(d.title).toBe('1 licence change made without the 201 screens last week')
    expect(d.body.split('\n')).toEqual([
      'Week of November 9, 2026 to November 15, 2026 (Manila time).',
      '- Test Guard (G-0001): March 1, 2026 → March 1, 2028, on November 11, 2026', // 17:00Z = 01:00 PHT next day
    ])
    expect(d.payload).toEqual({ week: '2026-11-09', count: 1 })
  })

  it('words a set and a clearing, and omits the code when there is none', () => {
    const d = buildOffScreenDigest([
      change({ id: '2', oldExpiry: null, newExpiry: '2028-03-01', guardCode: null }),
      change({ id: '1', oldExpiry: '2028-03-01', newExpiry: null }),
    ], week)!
    expect(d.title).toBe('2 licence changes made without the 201 screens last week')
    expect(d.body).toContain('- Test Guard: set to March 1, 2028, on')
    expect(d.body).toContain('- Test Guard (G-0001): cleared, on')
  })

  it('lists at most 10 (newest first) and says "and N more" for the rest; the title keeps the full count', () => {
    const rows = Array.from({ length: 13 }, (_, i) => change({ id: String(i + 1), guardName: `Guard ${i + 1}`, changedAt: `2026-11-${String(10 + (i % 5)).padStart(2, '0')}T01:00:00Z` }))
    const d = buildOffScreenDigest(rows, week)!
    expect(d.title).toBe('13 licence changes made without the 201 screens last week')
    const lines = d.body.split('\n')
    expect(lines).toHaveLength(1 + 10 + 1)
    expect(lines[lines.length - 1]).toBe('and 3 more')
    expect(d.payload).toEqual({ week: '2026-11-09', count: 13 })
  })

  it('exactly 10 has no "and N more"', () => {
    const rows = Array.from({ length: 10 }, (_, i) => change({ id: String(i + 1) }))
    expect(buildOffScreenDigest(rows, week)!.body).not.toContain('more')
  })
})
