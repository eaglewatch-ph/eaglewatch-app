import { describe, it, expect } from 'vitest'
import { parseOpenDutyFilter, openDutyFilterParams, scopeForWindow, filterBacklogRows } from '@/lib/sa-payroll/open-duty-filter'
import { TODAY, saWindows } from './helpers/sa-windows'

const periods = saWindows(30)

describe('parseOpenDutyFilter', () => {
  it('defaults: window 12, no filters; junk values are ignored, not trusted', () => {
    expect(parseOpenDutyFilter({})).toEqual({ saId: null, periodId: null, kind: null, window: 12 })
    expect(parseOpenDutyFilter({ window: '7', kind: 'x' })).toEqual({ saId: null, periodId: null, kind: null, window: 12 })
    expect(parseOpenDutyFilter({ sa: 'sa-1', period: 'p-1', kind: 'orphan_end', window: '24' })).toEqual({ saId: 'sa-1', periodId: 'p-1', kind: 'orphan_end', window: 24 })
  })
  it('round-trips and drops defaults', () => {
    expect(openDutyFilterParams({ saId: null, periodId: null, kind: null, window: 12 })).toEqual({})
    expect(openDutyFilterParams({ saId: 'sa-1', periodId: null, kind: null, window: 24 })).toEqual({ sa: 'sa-1', window: '24' })
  })
})

describe('scopeForWindow (the requested period is already canonical here; the id lookup is tested in open-duty-period.test.ts)', () => {
  const at = (k: number, chosen: 6 | 12 | 24) => scopeForWindow(periods[k], periods, TODAY, chosen)
  it('the 12th finished period fits the default window; the 13th WIDENS it to 24', () => {
    expect(at(12, 12)).toMatchObject({ kind: 'window', windowSize: 12 })
    expect(at(13, 12)).toMatchObject({ kind: 'window', windowSize: 24, window: { start: periods[13].start_date, end: periods[13].end_date } })
  })
  it('chosen 6: the 6th stays at 6, the 7th goes to 12, the 13th to 24', () => {
    expect([at(6, 6), at(7, 6), at(13, 6)].map((s) => s.kind === 'window' && s.windowSize)).toEqual([6, 12, 24])
  })
  it('the current period needs no widening', () => { expect(at(0, 6)).toMatchObject({ kind: 'window', windowSize: 6 }) })
  it('the 24th finished period is the last that fits; the 25th is too old', () => {
    expect(at(24, 24)).toMatchObject({ kind: 'window', windowSize: 24 })
    expect(at(25, 24)).toEqual({ kind: 'too_old' })
  })
  it('a period that has not started is not scannable', () => {
    expect(scopeForWindow({ id: 'p-f', period_code: 'f', start_date: '2026-09-01', end_date: '2026-09-15' }, periods, TODAY, 12)).toEqual({ kind: 'not_started' })
  })
})

describe('filterBacklogRows', () => {
  const row = (id: string, sa: string, kind: 'unpaired_start' | 'orphan_end', start: string, end: string) =>
    ({ soundoffId: id, saId: sa, kind, at: '', workDate: '', periods: [{ periodId: 'x', periodCode: 'c', periodStart: start, periodEnd: end, status: 'draft', dmcId: null }] }) as never
  it('filters by SA, kind and period window (a row matches if ANY of its periods matches)', () => {
    const rows = [row('a', 'sa-1', 'unpaired_start', '2026-02-01', '2026-02-15'), row('b', 'sa-2', 'orphan_end', '2026-02-01', '2026-02-15'), row('c', 'sa-1', 'orphan_end', '2026-03-01', '2026-03-15')]
    expect(filterBacklogRows(rows, { saId: 'sa-1', kind: null, periodWindow: null }).map((r: { soundoffId: string }) => r.soundoffId)).toEqual(['a', 'c'])
    expect(filterBacklogRows(rows, { saId: null, kind: 'orphan_end', periodWindow: { start: '2026-02-01', end: '2026-02-15' } }).map((r: { soundoffId: string }) => r.soundoffId)).toEqual(['b'])
  })
})
