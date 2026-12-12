import { describe, it, expect } from 'vitest'
import golden from '../../../fixtures/sa-corrections/golden.json'
import { affectedWindows } from '@/lib/sa-payroll/corrections/windows'
import { saFetchBounds } from '@/lib/sa-payroll/fetch-window'

describe('affectedWindows', () => {
  for (const c of golden.windows) {
    it(`golden: ${c.name}`, () => {
      expect(affectedWindows(golden.periods, c.timestamps)).toEqual(c.expected)
    })
  }

  it('golden vectors agree with saFetchBounds at both edges of every window (the window is not re-derived)', () => {
    for (const p of golden.periods) {
      const b = saFetchBounds(p.start_date, p.end_date)
      const w = { startDate: p.start_date, endDate: p.end_date }
      expect(affectedWindows([p], [new Date(b.startMs).toISOString()])).toEqual([w])
      expect(affectedWindows([p], [new Date(b.startMs - 1).toISOString()])).toEqual([])
      expect(affectedWindows([p], [new Date(b.endMs - 1).toISOString()])).toEqual([w])
      expect(affectedWindows([p], [new Date(b.endMs).toISOString()])).toEqual([])
    }
  })

  it('ignores non bi-monthly periods and dedupes twins', () => {
    const ps = [
      { start_date: '2026-05-01', end_date: '2026-05-15' }, { start_date: '2026-05-01', end_date: '2026-05-15' },
      { start_date: '2026-05-05', end_date: '2026-05-20' },
    ]
    expect(affectedWindows(ps, ['2026-05-10T00:00:00Z'])).toEqual([{ startDate: '2026-05-01', endDate: '2026-05-15' }])
  })

  it('returns windows sorted by start date whatever order the periods arrive in', () => {
    const shuffled = [golden.periods[2], golden.periods[0], golden.periods[1]]
    const all = affectedWindows(shuffled, ['2026-05-10T00:00:00Z', '2026-05-20T00:00:00Z', '2026-06-05T00:00:00Z'])
    expect(all.map((w) => w.startDate)).toEqual(['2026-05-01', '2026-05-16', '2026-06-01'])
  })

  it('ignores unparseable instants instead of matching everything or throwing', () => {
    expect(affectedWindows(golden.periods, ['not-a-date', ''])).toEqual([])
    expect(affectedWindows(golden.periods, ['not-a-date', '2026-05-08T02:00:00Z'])).toEqual([{ startDate: '2026-05-01', endDate: '2026-05-15' }])
  })
})
