import { describe, it, expect, vi } from 'vitest'
import { summarizeGuardHours, getGuardHoursThisPeriod } from '../hours'
import { deriveAttendanceBadge } from '../attendance'

vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-12-07' }))

type Row = Record<string, unknown>
type Period = { batch_id: string; start_date: string; end_date: string; payroll_release_date: string }
/** Fake of the supabase chain used by getGuardHoursThisPeriod: honours eq / lte / gte / order / limit on payroll_periods; maybeSingle errors on >1 row like PostgREST. */
function fakeSb(opts: { emp?: Row | null; det?: Row | null; periods?: Period[]; releaseError?: boolean; dtr?: Row[] }) {
  return {
    from(table: string) {
      const q: Record<string, unknown> = {}
      let selected = ''
      const filters: Array<(r: Period) => boolean> = []
      let order: { col: keyof Period; asc: boolean } | null = null
      let max = Infinity
      q.select = (s: string) => { selected = s; return q }
      q.eq = (col: keyof Period, val: string) => { filters.push((r) => r[col] === val); return q }
      q.lte = (col: keyof Period, val: string) => { filters.push((r) => r[col] <= val); return q }
      q.gte = (col: keyof Period, val: string) => { filters.push((r) => r[col] >= val); return q }
      q.order = (col: keyof Period, o: { ascending: boolean }) => { order = { col, asc: o.ascending }; return q }
      q.limit = (n: number) => { max = n; return table === 'dtr_entries' ? Promise.resolve({ data: opts.dtr ?? [] }) : q }
      q.maybeSingle = () => {
        if (table === 'employees') return Promise.resolve({ data: opts.emp ?? null })
        if (table === 'detachments') return Promise.resolve({ data: opts.det ?? null })
        let rows = (opts.periods ?? []).filter((r) => filters.every((fn) => fn(r)))
        if (order) { const { col, asc } = order; rows = [...rows].sort((x, y) => (x[col] < y[col] ? -1 : 1) * (asc ? 1 : -1)) }
        rows = rows.slice(0, max)
        // PostgREST maybeSingle(): more than one row is an error, not the first row.
        if (rows.length > 1) return Promise.resolve({ data: null, error: { code: 'PGRST116' } })
        if (selected.includes('payroll_release_date')) {
          if (opts.releaseError) return Promise.resolve({ data: null, error: { code: 'XX000' } })
          return Promise.resolve({ data: rows[0] ? { payroll_release_date: rows[0].payroll_release_date } : null, error: null })
        }
        return Promise.resolve({ data: rows[0] ?? null, error: null })
      }
      return q
    },
  }
}

describe('getGuardHoursThisPeriod nextPayday', () => {
  const base = { emp: { detachment_id: 'd1' }, det: { batch_id: 'b1' } }
  const p = (batch_id: string, release: string, start = '2026-01-01', end = '2026-01-02'): Period =>
    ({ batch_id, start_date: start, end_date: end, payroll_release_date: release })
  it('returns the soonest own-batch release date >= today (today inclusive), ignoring past, later and other-batch rows', async () => {
    const r = await getGuardHoursThisPeriod(fakeSb({
      ...base,
      periods: [
        p('b1', '2026-12-05'), p('b1', '2026-12-20'), p('b1', '2026-12-07'), p('b1', '2026-12-30'),
        p('b2', '2026-12-08'),
        p('b1', '2026-12-22', '2026-12-01', '2026-12-15'),
      ],
      dtr: [{ work_date: '2026-12-02', status: 'present', hours_rendered: 12 }],
    }), 'e1')
    expect(r.nextPayday).toBe('2026-12-07')
    expect(r.totalHours).toBe(12)
    expect(r.periodStart).toBe('2026-12-01')
  })
  it('picks the earlier of two future dates, not the last one', async () => {
    const r = await getGuardHoursThisPeriod(fakeSb({ ...base, periods: [p('b1', '2026-12-30'), p('b1', '2026-12-20'), p('b2', '2026-12-10')] }), 'e1')
    expect(r.nextPayday).toBe('2026-12-20')
  })
  it('still returns the payday when there is no current period (between cut-offs)', async () => {
    const r = await getGuardHoursThisPeriod(fakeSb({ ...base, periods: [p('b1', '2026-12-10')] }), 'e1')
    expect(r).toEqual({ totalHours: 0, daysWorked: 0, daysOff: 0, periodStart: null, periodEnd: null, absentDays: 0, nextPayday: '2026-12-10' })
  })
  it('is null when the guard has no detachment or batch', async () => {
    expect((await getGuardHoursThisPeriod(fakeSb({ emp: { detachment_id: null } }), 'e1')).nextPayday).toBeNull()
    expect((await getGuardHoursThisPeriod(fakeSb({ emp: { detachment_id: 'd1' }, det: { batch_id: null } }), 'e1')).nextPayday).toBeNull()
  })
  it('a failed payday read logs a constant message and keeps the hours, with no payday', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await getGuardHoursThisPeriod(fakeSb({
      ...base, periods: [p('b1', '2026-12-20', '2026-12-01', '2026-12-15')], releaseError: true,
      dtr: [{ work_date: '2026-12-02', status: 'present', hours_rendered: 12 }],
    }), 'e1')
    expect(r.nextPayday).toBeNull()
    expect(r.totalHours).toBe(12)
    expect(spy).toHaveBeenCalledWith('[guard-hours] next payday read failed')
    spy.mockRestore()
  })
})

describe('summarizeGuardHours', () => {
  it('sums hours_rendered and counts worked vs day-off', () => {
    const r = summarizeGuardHours([
      { work_date: '2026-06-01', status: 'present', hours_rendered: 12 },
      { work_date: '2026-06-02', status: 'present', hours_rendered: 8 },
      { work_date: '2026-06-03', status: 'day_off', hours_rendered: null },
    ])
    expect(r).toEqual({ totalHours: 20, daysWorked: 2, daysOff: 1 })
  })
  it('treats null/absent hours as zero', () => {
    expect(summarizeGuardHours([{ work_date: 'x', status: 'absent', hours_rendered: null }]))
      .toEqual({ totalHours: 0, daysWorked: 0, daysOff: 0 })
  })
})

describe('deriveAttendanceBadge', () => {
  it('perfect when worked with no absences and a streak', () => {
    expect(deriveAttendanceBadge({ totalHours: 96, daysWorked: 8, daysOff: 2 }, 8, 0)).toBe(true)
  })
  it('not perfect when there are absent days this period', () => {
    expect(deriveAttendanceBadge({ totalHours: 96, daysWorked: 8, daysOff: 2 }, 8, 1)).toBe(false)
  })
  it('not perfect with zero days worked', () => {
    expect(deriveAttendanceBadge({ totalHours: 0, daysWorked: 0, daysOff: 0 }, 0, 0)).toBe(false)
  })
})
