import { describe, it, expect } from 'vitest'
import { sortDeviationRows, sortRbtdRows, type CaseSort } from './case-sort'
import type { DeviationCaseRow, RbtdCaseRow } from './types'

const TODAY = '2026-06-10'

function dev(overrides: Partial<DeviationCaseRow> = {}): DeviationCaseRow {
  return {
    kind: 'ias', id: 'i1', iasId: 'i1', blotterCaseNo: 'IAS-2026-0001',
    guardId: 'g1', guardName: 'Garcia, Juan', guardCode: 'EW-001', guardContactNumber: null,
    detachmentId: 'd1', detachmentName: 'Store 149', deviation: 'No time-in',
    source: 'biometric', filedAt: '2026-06-01T00:00:00Z',
    actionTaken: null, voidedAt: null, voidReason: null,
    incidentWho: null, incidentWhat: null, incidentWhere: null, incidentWhen: null, incidentWhy: null,
    timeObserved: null, offense: null, demeritsOffense: null, demeritsTotal6mo: null,
    commanderSignedAt: null, disciplineOfficerSignedAt: null, guardSignedAt: null,
    sourceType: null, sourceId: null, deviationCategory: null, deviationReason: null, flaggedByName: null,
    filedById: 'u1', filedByName: 'Sgt. Cruz', guardExplanationUrl: null,
    ...overrides,
  }
}

function rbtd(overrides: Partial<RbtdCaseRow> = {}): RbtdCaseRow {
  return {
    id: 'm1', effectiveDate: '2026-06-01', guardId: 'g2', guardName: 'Reyes, Ana', guardCode: 'EW-002', guardContactNumber: null,
    detachmentId: 'd2', detachmentName: 'Robinsons Galleria', violationCount: 2, reviewStatus: 'deployed',
    iasRecordId: 'ri1', iasBlotter: 'IAS-2026-0009', iasActionTaken: null, iasVoidedAt: null,
    submittedById: 'u2', submittedByName: 'Lt. Santos', guardExplanationUrl: null,
    ...overrides,
  }
}

// Four deviation rows with distinct stall-age + detachment names:
//   A: unactioned IAS, filed 06-01 -> 9 days stalled, "Store 149"
//   B: unactioned IAS, filed 06-08 -> 2 days stalled, "Ayala"
//   C: actioned IAS,   filed 06-02 -> not stalled (rank -1), "Robinson"
//   D: flagged (no IAS), filed 06-05 -> not stalled (rank -1), "Trinoma"
const A = dev({ id: 'A', detachmentName: 'Store 149', filedAt: '2026-06-01T00:00:00Z' })
const B = dev({ id: 'B', detachmentName: 'Ayala', filedAt: '2026-06-08T00:00:00Z' })
const C = dev({ id: 'C', detachmentName: 'Robinson', filedAt: '2026-06-02T00:00:00Z', actionTaken: 'warning' })
const D = dev({ id: 'D', kind: 'flagged', iasId: null, detachmentName: 'Trinoma', filedAt: '2026-06-05T00:00:00Z' })
const INPUT = [A, B, C, D]

const ids = (rows: { id: string }[]) => rows.map((r) => r.id)

describe('sortDeviationRows', () => {
  it('returns rows untouched when sort is null', () => {
    expect(ids(sortDeviationRows(INPUT, null, TODAY))).toEqual(['A', 'B', 'C', 'D'])
  })

  it('does not mutate the input array', () => {
    const sort: CaseSort = { key: 'detachment', dir: 'asc' }
    sortDeviationRows(INPUT, sort, TODAY)
    expect(ids(INPUT)).toEqual(['A', 'B', 'C', 'D'])
  })

  it('sorts by days-stalled descending (most stalled first; resolved sink to bottom)', () => {
    expect(ids(sortDeviationRows(INPUT, { key: 'stalled', dir: 'desc' }, TODAY))).toEqual(['A', 'B', 'C', 'D'])
  })

  it('sorts by days-stalled ascending (resolved first in input order, then least→most stalled)', () => {
    expect(ids(sortDeviationRows(INPUT, { key: 'stalled', dir: 'asc' }, TODAY))).toEqual(['C', 'D', 'B', 'A'])
  })

  it('sorts by detachment name A→Z', () => {
    expect(ids(sortDeviationRows(INPUT, { key: 'detachment', dir: 'asc' }, TODAY))).toEqual(['B', 'C', 'A', 'D'])
  })

  it('sorts by detachment name Z→A', () => {
    expect(ids(sortDeviationRows(INPUT, { key: 'detachment', dir: 'desc' }, TODAY))).toEqual(['D', 'A', 'C', 'B'])
  })

  it('is stable — equal detachment names keep their input (newest-first) order', () => {
    const x = dev({ id: 'x', detachmentName: 'Store 149' })
    const y = dev({ id: 'y', detachmentName: 'Store 149' })
    expect(ids(sortDeviationRows([x, y], { key: 'detachment', dir: 'asc' }, TODAY))).toEqual(['x', 'y'])
  })
})

describe('sortRbtdRows', () => {
  // P: unresolved, effective 06-01 -> 9 days; Q: unresolved, effective 06-08 -> 2 days;
  // R: resolved (iasActionTaken) -> rank -1.
  const P = rbtd({ id: 'P', effectiveDate: '2026-06-01', detachmentName: 'Zara' })
  const Q = rbtd({ id: 'Q', effectiveDate: '2026-06-08', detachmentName: 'Aldo' })
  const R = rbtd({ id: 'R', effectiveDate: '2026-06-03', detachmentName: 'Mango', iasActionTaken: 'warning' })
  const RBTD_IN = [P, Q, R]

  it('returns rows untouched when sort is null', () => {
    expect(ids(sortRbtdRows(RBTD_IN, null, TODAY))).toEqual(['P', 'Q', 'R'])
  })

  it('sorts by days-stalled descending (oldest unresolved first)', () => {
    expect(ids(sortRbtdRows(RBTD_IN, { key: 'stalled', dir: 'desc' }, TODAY))).toEqual(['P', 'Q', 'R'])
  })

  it('sorts by detachment name A→Z', () => {
    expect(ids(sortRbtdRows(RBTD_IN, { key: 'detachment', dir: 'asc' }, TODAY))).toEqual(['Q', 'R', 'P'])
  })
})
