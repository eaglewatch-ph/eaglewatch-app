// lib/experience/employment-history.test.ts
import { describe, it, expect } from 'vitest'
import { buildEmploymentHistory, formatDaysYrMo, priorEmploymentNote, spanMonthsLabel } from './employment-history'
import { fmtDate } from './format'
import type { EmploymentEpisodeInput } from './employment-history'

const TODAY = '2026-09-02'

const open = (over: Partial<EmploymentEpisodeInput> = {}): EmploymentEpisodeInput => ({
  guardCode: '16115', startDate: '2024-01-12', endDate: null, exitReason: null, source: 'xls_import', ...over,
})
const marker = (over: Partial<EmploymentEpisodeInput> = {}): EmploymentEpisodeInput => ({
  guardCode: '10304', startDate: null, endDate: null, exitReason: 'unknown_legacy', source: 'legacy_array', ...over,
})
const closed = (over: Partial<EmploymentEpisodeInput> = {}): EmploymentEpisodeInput => ({
  guardCode: '10304', startDate: '2018-06-27', endDate: '2023-12-28', exitReason: 'dismissed', source: 'backfill_201', ...over,
})

describe('formatDaysYrMo', () => {
  it('renders whole years + months from a day count', () => {
    expect(formatDaysYrMo(2975)).toBe('8 yr 1 mo')   // [name removed] once dated
    expect(formatDaysYrMo(963)).toBe('2 yr 7 mo')
    expect(formatDaysYrMo(20)).toBe('less than 1 mo')
    expect(formatDaysYrMo(70)).toBe('2 mo')
    expect(formatDaysYrMo(366)).toBe('1 yr')
  })
})

describe('spanMonthsLabel', () => {
  it('calendar-month span for a closed employment', () => {
    expect(spanMonthsLabel('2018-06-27', '2023-12-28')).toBe('5 yr 6 mo')
  })
  it('open employment clocks to today', () => {
    expect(spanMonthsLabel('2024-01-12', TODAY)).toBe('2 yr 7 mo')
  })
})

describe('buildEmploymentHistory', () => {
  it('single open employment → hasPrior false, no total exposed', () => {
    const h = buildEmploymentHistory([open()], TODAY)
    expect(h.hasPrior).toBe(false)
    expect(h.employments).toHaveLength(1)
    expect(h.employments[0].isCurrent).toBe(true)
    expect(h.allDated).toBe(true)
  })

  it('undated marker → listed, allDated false, total null', () => {
    const h = buildEmploymentHistory([open(), marker()], TODAY)
    expect(h.hasPrior).toBe(true)
    expect(h.allDated).toBe(false)
    expect(h.totalDays).toBeNull()
    const m = h.employments[1]
    expect(m.guardCode).toBe('10304')
    expect(m.startDate).toBeNull()
  })

  it('closed employment with a start but no end date is not dated (allDated false, total null)', () => {
    const h = buildEmploymentHistory([open(), closed({ endDate: null })], TODAY)
    expect(h.allDated).toBe(false)
    expect(h.totalDays).toBeNull()
  })

  it('dated prior → total = merged days, current first then priors by start desc', () => {
    const h = buildEmploymentHistory([closed(), open()], TODAY)
    expect(h.allDated).toBe(true)
    expect(h.employments[0].isCurrent).toBe(true)
    // open 2024-01-12→2026-09-02 = 964d, closed 2018-06-27→2023-12-28 = 2010d (exclusive daysBetween)
    expect(h.totalDays).toBe(964 + 2010)
  })

  it('back-out employments are excluded entirely (owner ruling 2026-08-13)', () => {
    const h = buildEmploymentHistory(
      [open(), closed({ guardCode: '11111', exitReason: 'backout', startDate: '2020-01-01', endDate: '2020-01-09' })],
      TODAY,
    )
    expect(h.hasPrior).toBe(false)
    expect(h.employments).toHaveLength(1)
  })

  it('overlapping employments merge, never double-count', () => {
    const h = buildEmploymentHistory(
      [open(), closed({ startDate: '2024-01-01', endDate: '2024-06-30', exitReason: 'resigned' })],
      TODAY,
    )
    // overlap folds into the open interval 2024-01-01→today = 975d
    expect(h.totalDays).toBe(975)
  })

  it('priors sort by start desc; undated markers last', () => {
    const h = buildEmploymentHistory(
      [marker({ guardCode: '09000' }), closed({ guardCode: '12000', startDate: '2015-01-01', endDate: '2016-01-01', exitReason: 'resigned' }), closed(), open()],
      TODAY,
    )
    expect(h.employments.map(e => e.guardCode)).toEqual(['16115', '10304', '12000', '09000'])
  })
})

describe('priorEmploymentNote', () => {
  it('names a repeated earlier code once', () => {
    const h = buildEmploymentHistory([open(), marker(), marker()], TODAY)
    expect(priorEmploymentNote(h.employments)).toBe('+ earlier employment under 10304 — dates not yet on file')
  })

  it('one undated period does not hide the dated ones, and no partial total is shown', () => {
    const h = buildEmploymentHistory([open(), closed(), marker(), marker({ guardCode: '09000' })], TODAY)
    expect(priorEmploymentNote(h.employments)).toBe(
      `+ earlier employment under 10304 (${fmtDate('2018-06-27')} – ${fmtDate('2023-12-28')}; other dates not yet on file), 09000 (dates not yet on file)`,
    )
  })
})
