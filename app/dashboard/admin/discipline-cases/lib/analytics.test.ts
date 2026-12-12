import { describe, it, expect } from 'vitest'
import { monthKeysInWindow, buildMonthlySeries, aggregateTopList, computeKpis } from './analytics'
import type { DeviationCaseRow, RbtdCaseRow } from './types'

describe('monthKeysInWindow', () => {
  it('returns N ascending YYYY-MM keys ending at the anchor month', () => {
    expect(monthKeysInWindow('2026-06-10', 3)).toEqual(['2026-04', '2026-05', '2026-06'])
  })
  it('crosses the year boundary correctly', () => {
    expect(monthKeysInWindow('2026-01-15', 3)).toEqual(['2025-11', '2025-12', '2026-01'])
  })
})

describe('buildMonthlySeries', () => {
  it('zero-fills every month and buckets by PHT month', () => {
    const rows = buildMonthlySeries({
      today: '2026-06-10',
      months: 3,
      deviationDates: ['2026-06-02T01:00:00Z', '2026-06-09T01:00:00Z', '2026-04-20T01:00:00Z'],
      rbtdDates: ['2026-05-01', '2026-06-01'],
    })
    expect(rows.map(r => r.month)).toEqual(['2026-04', '2026-05', '2026-06'])
    expect(rows.find(r => r.month === '2026-06')).toMatchObject({ deviation: 2, rbtd: 1 })
    expect(rows.find(r => r.month === '2026-05')).toMatchObject({ deviation: 0, rbtd: 1 })
    expect(rows.find(r => r.month === '2026-04')).toMatchObject({ deviation: 1, rbtd: 0 })
  })
})

describe('aggregateTopList', () => {
  it('counts by id, resolves names, sorts desc, slices to limit', () => {
    const out = aggregateTopList(
      [
        { id: 'a', name: 'Alpha' }, { id: 'a', name: 'Alpha' },
        { id: 'b', name: 'Bravo' }, { id: 'c', name: 'Charlie' }, { id: 'c', name: 'Charlie' }, { id: 'c', name: 'Charlie' },
      ],
      2,
    )
    expect(out).toEqual([
      { id: 'c', name: 'Charlie', count: 3 },
      { id: 'a', name: 'Alpha', count: 2 },
    ])
  })
  it('ignores null ids', () => {
    expect(aggregateTopList([{ id: null, name: '—' }, { id: 'a', name: 'A' }], 5))
      .toEqual([{ id: 'a', name: 'A', count: 1 }])
  })
})

describe('computeKpis', () => {
  const today = '2026-06-10'
  const iasRow = (over: Partial<DeviationCaseRow>): DeviationCaseRow => ({
    kind: 'ias', id: 'i', iasId: 'i', blotterCaseNo: 'IAS-2026-0001', guardId: 'g', guardName: 'G', guardCode: null,
    guardContactNumber: null,
    detachmentId: 'd', detachmentName: 'D', deviation: 'x', source: 'biometric',
    filedAt: '2026-06-01T01:00:00Z', actionTaken: null, voidedAt: null, voidReason: null,
    incidentWho: null, incidentWhat: null, incidentWhere: null, incidentWhen: null, incidentWhy: null,
    timeObserved: null, offense: null, demeritsOffense: null, demeritsTotal6mo: null,
    commanderSignedAt: null, disciplineOfficerSignedAt: null, guardSignedAt: null,
    sourceType: 'biometric_violation', sourceId: null,
    deviationCategory: null, deviationReason: null, flaggedByName: null,
    filedById: null, filedByName: null, guardExplanationUrl: null, ...over,
  })

  it('needsAction counts non-voided no-action IAS; stalled is the >2d subset', () => {
    const rows = [
      iasRow({ id: '1', filedAt: '2026-06-01T01:00:00Z' }),          // stalled (9d)
      iasRow({ id: '2', filedAt: '2026-06-09T01:00:00Z' }),          // not stalled (1d)
      iasRow({ id: '3', actionTaken: 'warning' }),                    // actioned -> excluded
      iasRow({ id: '4', voidedAt: '2026-06-05T00:00:00Z' }),         // voided -> excluded
    ]
    const k = computeKpis({ today, months: 12, allIasRows: rows, deviationCases: [], rbtdCases: [], awaitingIas: 0 })
    expect(k.needsAction).toBe(2)
    expect(k.needsActionStalled).toBe(1)
  })

  it('newCasesWindow sums deviation+rbtd filed in window; delta vs previous window', () => {
    const dev = [iasRow({ id: 'a', filedAt: '2026-06-01T01:00:00Z' })] // in window
    const rbtd: RbtdCaseRow[] = [
      { id: 'r1', effectiveDate: '2026-06-02', guardId: 'g', guardName: 'G', guardCode: null, guardContactNumber: null, detachmentId: 'd', detachmentName: 'D', violationCount: 3, reviewStatus: 'pending', iasRecordId: null, iasBlotter: null, iasActionTaken: null, iasVoidedAt: null, submittedById: null, submittedByName: null, guardExplanationUrl: null },
    ]
    const k = computeKpis({ today, months: 1, allIasRows: dev, deviationCases: dev, rbtdCases: rbtd, awaitingIas: 0 })
    expect(k.newCasesDeviation).toBe(1)
    expect(k.newCasesRbtd).toBe(1)
    expect(k.newCasesWindow).toBe(2)
  })

  it('needsAction includes the awaiting-IAS bucket', () => {
    const k = computeKpis({ today: '2026-06-10', months: 12, allIasRows: [], deviationCases: [], rbtdCases: [], awaitingIas: 3 })
    expect(k.needsAction).toBe(3)
    expect(k.needsActionAwaitingIas).toBe(3)
  })
})
