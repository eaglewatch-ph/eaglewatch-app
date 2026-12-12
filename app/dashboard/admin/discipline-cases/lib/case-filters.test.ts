import { describe, it, expect } from 'vitest'
import { filterDeviationRows, filterRbtdRows, matchesQuery, type WorkbenchFilterState } from './case-filters'
import type { DeviationCaseRow, RbtdCaseRow } from './types'

const NONE: WorkbenchFilterState = { q: '', status: '', source: '', det: '', sup: '' }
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
    id: 'm1', effectiveDate: '2026-06-02', guardId: 'g2', guardName: 'Reyes, Ana', guardCode: 'EW-002', guardContactNumber: null,
    detachmentId: 'd2', detachmentName: 'Robinsons Galleria', violationCount: 2, reviewStatus: 'deployed',
    iasRecordId: 'ri1', iasBlotter: 'IAS-2026-0009', iasActionTaken: null, iasVoidedAt: null,
    submittedById: 'u2', submittedByName: 'Lt. Santos', guardExplanationUrl: null,
    ...overrides,
  }
}

describe('matchesQuery', () => {
  it('matches everything when the query is empty / whitespace', () => {
    expect(matchesQuery('', ['Garcia'])).toBe(true)
    expect(matchesQuery('   ', ['Garcia'])).toBe(true)
  })
  it('is case-insensitive and substring-based, skipping null fields', () => {
    expect(matchesQuery('garc', ['Garcia, Juan', null])).toBe(true)
    expect(matchesQuery('xyz', ['Garcia, Juan', null])).toBe(false)
  })
})

describe('filterDeviationRows', () => {
  it('returns all rows when no filters are active', () => {
    const rows = [dev(), dev({ id: 'i2', detachmentId: 'd9' })]
    expect(filterDeviationRows(rows, NONE, TODAY)).toHaveLength(2)
  })

  it('filters by detachment, source, and filer', () => {
    const rows = [dev(), dev({ id: 'i2', detachmentId: 'd2', source: 'manual', filedById: 'u2' })]
    expect(filterDeviationRows(rows, { ...NONE, det: 'd1' }, TODAY).map((r) => r.id)).toEqual(['i1'])
    expect(filterDeviationRows(rows, { ...NONE, source: 'manual' }, TODAY).map((r) => r.id)).toEqual(['i2'])
    expect(filterDeviationRows(rows, { ...NONE, sup: 'u2' }, TODAY).map((r) => r.id)).toEqual(['i2'])
  })

  it('matches the free-text query across guard, code, blotter, and detachment', () => {
    const rows = [dev()]
    expect(filterDeviationRows(rows, { ...NONE, q: 'garcia' }, TODAY)).toHaveLength(1)
    expect(filterDeviationRows(rows, { ...NONE, q: 'ew-001' }, TODAY)).toHaveLength(1)
    expect(filterDeviationRows(rows, { ...NONE, q: '0001' }, TODAY)).toHaveLength(1)
    expect(filterDeviationRows(rows, { ...NONE, q: 'store 149' }, TODAY)).toHaveLength(1)
    expect(filterDeviationRows(rows, { ...NONE, q: 'nomatch' }, TODAY)).toHaveLength(0)
  })

  it('derives status and honours the "open" pseudo-bucket (needs_action OR for_ias_filing)', () => {
    const needsAction = dev({ id: 'na', kind: 'ias', actionTaken: null, voidedAt: null }) // -> needs_action
    const flagged = dev({ id: 'fl', kind: 'flagged', iasId: null }) // -> for_ias_filing
    const actioned = dev({ id: 'ac', kind: 'ias', actionTaken: 'warning' }) // -> actioned
    const voided = dev({ id: 'vo', kind: 'ias', voidedAt: '2026-06-05T00:00:00Z' }) // -> voided
    const rows = [needsAction, flagged, actioned, voided]

    expect(filterDeviationRows(rows, { ...NONE, status: 'open' }, TODAY).map((r) => r.id).sort()).toEqual(['fl', 'na'])
    expect(filterDeviationRows(rows, { ...NONE, status: 'needs_action' }, TODAY).map((r) => r.id)).toEqual(['na'])
    expect(filterDeviationRows(rows, { ...NONE, status: 'for_ias_filing' }, TODAY).map((r) => r.id)).toEqual(['fl'])
    expect(filterDeviationRows(rows, { ...NONE, status: 'actioned' }, TODAY).map((r) => r.id)).toEqual(['ac'])
    expect(filterDeviationRows(rows, { ...NONE, status: 'voided' }, TODAY).map((r) => r.id)).toEqual(['vo'])
  })

  it('filters to "stalled" — only non-voided, unactioned IAS filed > 2 days ago', () => {
    const stalled = dev({ id: 'old', kind: 'ias', actionTaken: null, voidedAt: null, filedAt: '2026-06-01T00:00:00Z' }) // 9 days
    const recent = dev({ id: 'new', kind: 'ias', actionTaken: null, voidedAt: null, filedAt: '2026-06-09T00:00:00Z' }) // 1 day — not stalled
    const actioned = dev({ id: 'ac', kind: 'ias', actionTaken: 'warning', filedAt: '2026-06-01T00:00:00Z' })
    const voided = dev({ id: 'vo', kind: 'ias', voidedAt: '2026-06-05T00:00:00Z', filedAt: '2026-06-01T00:00:00Z' })
    const flagged = dev({ id: 'fl', kind: 'flagged', iasId: null, filedAt: '2026-06-01T00:00:00Z' })
    const rows = [stalled, recent, actioned, voided, flagged]
    expect(filterDeviationRows(rows, { ...NONE, status: 'stalled' }, TODAY).map((r) => r.id)).toEqual(['old'])
  })

  it('combines the stalled filter with other field filters (AND semantics)', () => {
    const rows = [
      dev({ id: 'keep', detachmentId: 'd1', actionTaken: null, filedAt: '2026-06-01T00:00:00Z' }),
      dev({ id: 'drop', detachmentId: 'd9', actionTaken: null, filedAt: '2026-06-01T00:00:00Z' }),
    ]
    expect(filterDeviationRows(rows, { ...NONE, status: 'stalled', det: 'd1' }, TODAY).map((r) => r.id)).toEqual(['keep'])
  })

  it('combines multiple filters (AND semantics)', () => {
    const rows = [
      dev({ id: 'keep', detachmentId: 'd1', source: 'biometric', guardName: 'Garcia, Juan' }),
      dev({ id: 'drop', detachmentId: 'd1', source: 'manual', guardName: 'Garcia, Juan' }),
    ]
    expect(filterDeviationRows(rows, { ...NONE, det: 'd1', source: 'biometric', q: 'garcia' }, TODAY).map((r) => r.id)).toEqual(['keep'])
  })
})

describe('filterRbtdRows', () => {
  it('filters by detachment and filer, and ignores status/source filters', () => {
    const rows = [rbtd(), rbtd({ id: 'm2', detachmentId: 'd9', submittedById: 'u9' })]
    expect(filterRbtdRows(rows, { ...NONE, det: 'd2' }).map((r) => r.id)).toEqual(['m1'])
    expect(filterRbtdRows(rows, { ...NONE, sup: 'u9' }).map((r) => r.id)).toEqual(['m2'])
    // status / source are deviation-only — they must not exclude RBTD rows.
    expect(filterRbtdRows(rows, { ...NONE, status: 'actioned', source: 'manual' })).toHaveLength(2)
  })

  it('matches the query across guard, code, IAS blotter, and detachment', () => {
    const rows = [rbtd()]
    expect(filterRbtdRows(rows, { ...NONE, q: 'reyes' })).toHaveLength(1)
    expect(filterRbtdRows(rows, { ...NONE, q: 'ias-2026-0009' })).toHaveLength(1)
    expect(filterRbtdRows(rows, { ...NONE, q: 'galleria' })).toHaveLength(1)
    expect(filterRbtdRows(rows, { ...NONE, q: 'nope' })).toHaveLength(0)
  })
})
