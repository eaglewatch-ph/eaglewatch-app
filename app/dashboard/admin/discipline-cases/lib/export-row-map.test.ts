import { describe, it, expect } from 'vitest'
import { mapDeviationRows, mapRbtdRows } from './export-row-map'
import type { DeviationCaseRow, RbtdCaseRow } from './types'

const dev = (over: Partial<DeviationCaseRow>): DeviationCaseRow =>
  ({ kind: 'ias', id: 'i', iasId: 'i', guardName: 'Cruz, Juan', detachmentName: 'Eton', deviation: 'No time-in', source: 'biometric', ...over } as DeviationCaseRow)

const rbtd = (over: Partial<RbtdCaseRow>): RbtdCaseRow =>
  ({ id: 'm', guardName: 'Reyes, Ana', detachmentName: 'Store 149', effectiveDate: '2026-06-01', reviewStatus: 'needs_review', ...over } as RbtdCaseRow)

describe('mapDeviationRows', () => {
  it('maps a deviation IAS row and slices filed_date to YYYY-MM-DD', () => {
    const [row] = mapDeviationRows([dev({ blotterCaseNo: 'IAS-2026-0005', filedAt: '2026-06-10T08:00:00Z', filedByName: 'Ian', guardCode: 'G1', guardContactNumber: '0917' })])
    expect(row.type).toBe('Manpower Deviation')
    expect(row.blotter).toBe('IAS-2026-0005')
    expect(row.filed_date).toBe('2026-06-10')
    expect(row.guard_code).toBe('G1')
    expect(row.contact).toBe('0917')
    expect(row.filed_by).toBe('Ian')
  })
  it('falls back to empty strings for null optionals', () => {
    const [row] = mapDeviationRows([dev({ blotterCaseNo: null, filedAt: null, filedByName: null, guardCode: null, guardContactNumber: null, guardExplanationUrl: null })])
    expect(row.blotter).toBe('')
    expect(row.filed_date).toBe('')
    expect(row.filed_by).toBe('')
    expect(row.guard_code).toBe('')
    expect(row.contact).toBe('')
    expect(row.guard_explanation).toBe('')
  })
})

describe('mapRbtdRows', () => {
  it('maps an RBTD row with violations as N/4 and review status', () => {
    const [row] = mapRbtdRows([rbtd({ violationCount: 3, iasBlotter: 'IAS-2026-0009', submittedByName: 'Sup A' })])
    expect(row.type).toBe('RBTD')
    expect(row.deviation_or_violations).toBe('3/4')
    expect(row.source_or_status).toBe('needs_review')
    expect(row.blotter).toBe('IAS-2026-0009')
    expect(row.filed_date).toBe('2026-06-01')
    expect(row.filed_by).toBe('Sup A')
  })
  it('treats a null violationCount as 0/4', () => {
    const [row] = mapRbtdRows([rbtd({ violationCount: null })])
    expect(row.deviation_or_violations).toBe('0/4')
  })
})

describe('experience_yrs', () => {
  it('renders years to 1dp when the guard has a usable start date', () => {
    const [row] = mapDeviationRows(
      [dev({ guardId: 'g1' })],
      undefined,
      { g1: { years: 2.345, hasStart: true } },
    )
    expect(row.experience_yrs).toBe('2.3')
  })
  it('renders "unknown" for a start-unknown guard instead of "0.0" (ew_days=0)', () => {
    const [devRow] = mapDeviationRows(
      [dev({ guardId: 'g2' })],
      undefined,
      { g2: { years: 0, hasStart: false } },
    )
    expect(devRow.experience_yrs).toBe('unknown')
    const [rbtdRow] = mapRbtdRows(
      [rbtd({ guardId: 'g2' })],
      { g2: { years: 0, hasStart: false } },
    )
    expect(rbtdRow.experience_yrs).toBe('unknown')
  })
  it('renders empty string when the guard is absent from the map', () => {
    const [row] = mapDeviationRows([dev({ guardId: 'g3' })], undefined, {})
    expect(row.experience_yrs).toBe('')
  })
})
