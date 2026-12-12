import { describe, it, expect } from 'vitest'
import { resolveSeedCase } from './seed-case'
import type { DeviationCaseRow, RbtdCaseRow } from './types'

// Minimal fixture factories — only set the fields the resolver reads.
function devRow(fields: Pick<DeviationCaseRow, 'id' | 'iasId'>): DeviationCaseRow {
  return {
    kind: 'ias',
    id: fields.id,
    iasId: fields.iasId,
    blotterCaseNo: null,
    guardId: null,
    guardName: '—',
    guardCode: null,
    guardContactNumber: null,
    detachmentId: null,
    detachmentName: '—',
    deviation: '—',
    source: 'manual',
    filedAt: null,
    actionTaken: null,
    voidedAt: null,
    voidReason: null,
    incidentWho: null,
    incidentWhat: null,
    incidentWhere: null,
    incidentWhen: null,
    incidentWhy: null,
    timeObserved: null,
    offense: null,
    demeritsOffense: null,
    demeritsTotal6mo: null,
    commanderSignedAt: null,
    disciplineOfficerSignedAt: null,
    guardSignedAt: null,
    sourceType: null,
    sourceId: null,
    deviationCategory: null,
    deviationReason: null,
    flaggedByName: null,
    filedById: null,
    filedByName: null,
    guardExplanationUrl: null,
  }
}

function rbtdRow(fields: Pick<RbtdCaseRow, 'id' | 'iasRecordId'>): RbtdCaseRow {
  return {
    id: fields.id,
    iasRecordId: fields.iasRecordId,
    effectiveDate: '2026-01-01',
    guardId: null,
    guardName: '—',
    guardCode: null,
    guardContactNumber: null,
    detachmentId: null,
    detachmentName: '—',
    violationCount: null,
    reviewStatus: 'pending',
    iasBlotter: null,
    iasActionTaken: null,
    iasVoidedAt: null,
    submittedById: null,
    submittedByName: null,
    guardExplanationUrl: null,
  }
}

const DEV_ID = 'dev-id-001'
const IAS_ID = 'ias-id-002'
const RBTD_ID = 'rbtd-id-003'
const IAS_RECORD_ID = 'ias-record-id-004'

const deviationRows: DeviationCaseRow[] = [
  devRow({ id: DEV_ID, iasId: IAS_ID }),
]
const rbtdRows: RbtdCaseRow[] = [
  rbtdRow({ id: RBTD_ID, iasRecordId: IAS_RECORD_ID }),
]

describe('resolveSeedCase', () => {
  it('returns null when caseId is null', () => {
    expect(resolveSeedCase(deviationRows, rbtdRows, null)).toBeNull()
  })

  it('returns null when caseId is empty string', () => {
    expect(resolveSeedCase(deviationRows, rbtdRows, '')).toBeNull()
  })

  it('matches a deviation row by id', () => {
    const result = resolveSeedCase(deviationRows, rbtdRows, DEV_ID)
    expect(result).toEqual({ tab: 'deviation', row: deviationRows[0] })
  })

  it('matches a deviation row by iasId', () => {
    const result = resolveSeedCase(deviationRows, rbtdRows, IAS_ID)
    expect(result).toEqual({ tab: 'deviation', row: deviationRows[0] })
  })

  it('matches a flagged deviation row by id (iasId null)', () => {
    const flagged: DeviationCaseRow[] = [{ ...devRow({ id: 'flagged-1', iasId: null }), kind: 'flagged' }]
    const result = resolveSeedCase(flagged, rbtdRows, 'flagged-1')
    expect(result).toEqual({ tab: 'deviation', row: flagged[0] })
  })

  it('matches an rbtd row by iasRecordId', () => {
    const result = resolveSeedCase(deviationRows, rbtdRows, IAS_RECORD_ID)
    expect(result).toEqual({ tab: 'rbtd', row: rbtdRows[0] })
  })

  it('matches an rbtd row by id', () => {
    const result = resolveSeedCase(deviationRows, rbtdRows, RBTD_ID)
    expect(result).toEqual({ tab: 'rbtd', row: rbtdRows[0] })
  })

  it('returns null when caseId is not in any row', () => {
    expect(resolveSeedCase(deviationRows, rbtdRows, 'unknown-id')).toBeNull()
  })

  it('returns null when both arrays are empty', () => {
    expect(resolveSeedCase([], [], DEV_ID)).toBeNull()
  })

  it('prefers deviation over rbtd when id matches both', () => {
    // Edge case: same id in both arrays → deviation wins (checked first)
    const shared = 'shared-id'
    const devWithShared = [devRow({ id: shared, iasId: null })]
    const rbtdWithShared = [rbtdRow({ id: shared, iasRecordId: null })]
    const result = resolveSeedCase(devWithShared, rbtdWithShared, shared)
    expect(result?.tab).toBe('deviation')
  })
})
