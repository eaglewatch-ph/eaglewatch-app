import { describe, it, expect } from 'vitest'
import { deviationExplanationHref, rbtdExplanationHref } from './explanation-href'
import { mapDeviationRows, mapRbtdRows } from './export-row-map'
import type { DeviationCaseRow, RbtdCaseRow } from './types'

const IAS = '5f0c1d2e-0000-4000-8000-0000000000a1'
const MOV = '8b1a3f5e-0000-4000-8000-000000000001'
const dev = (over: Partial<DeviationCaseRow>) =>
  ({ kind: 'ias', id: IAS, iasId: IAS, guardName: 'Cruz, Juan', detachmentName: 'Eton', deviation: 'No time-in', source: 'biometric', guardExplanationUrl: 'movement-documents/ias/u-1/1-a.pdf', ...over } as DeviationCaseRow)
const rbtd = (over: Partial<RbtdCaseRow>) =>
  ({ id: MOV, guardName: 'Reyes, Ana', detachmentName: 'Store 149', effectiveDate: '2026-06-01', reviewStatus: 'needs_review', guardExplanationUrl: 'https://old.example/storage/v1/object/public/photos/guard-movements/u-1/1-a.pdf', ...over } as RbtdCaseRow)

describe('guard-explanation links go through the viewing route', () => {
  it('IAS row: the ias route, whatever the stored form (private reference or legacy URL)', () => {
    expect(deviationExplanationHref(dev({}))).toBe(`/api/movements/attachment?ias=${IAS}`)
    expect(deviationExplanationHref(dev({ guardExplanationUrl: 'https://old.example/storage/v1/object/public/photos/discipline/ias_guard_explanation/u/1.pdf' }))).toBe(`/api/movements/attachment?ias=${IAS}`)
  })
  it('no link without a stored file, or for a flagged deviation (no IAS record yet)', () => {
    expect(deviationExplanationHref(dev({ guardExplanationUrl: null }))).toBeNull()
    expect(deviationExplanationHref(dev({ kind: 'flagged', iasId: null }))).toBeNull()
    expect(rbtdExplanationHref(rbtd({ guardExplanationUrl: null }))).toBeNull()
  })
  it('RBTD row: the movement route on rbtd_guard_explanation_url', () => {
    expect(rbtdExplanationHref(rbtd({}))).toBe(`/api/movements/attachment?m=${MOV}&col=rbtd_guard_explanation_url`)
  })
  it('an origin makes the link absolute (exports)', () => {
    expect(deviationExplanationHref(dev({}), 'https://app.example')).toBe(`https://app.example/api/movements/attachment?ias=${IAS}`)
  })
})

describe('export rows carry an ABSOLUTE route URL, never the stored value', () => {
  it('deviation + RBTD rows, with the origin threaded from the caller', () => {
    const [d] = mapDeviationRows([dev({})], undefined, undefined, 'https://app.example')
    const [r] = mapRbtdRows([rbtd({})], undefined, 'https://app.example')
    expect(d.guard_explanation).toBe(`https://app.example/api/movements/attachment?ias=${IAS}`)
    expect(r.guard_explanation).toBe(`https://app.example/api/movements/attachment?m=${MOV}&col=rbtd_guard_explanation_url`)
    expect(d.guard_explanation).not.toContain('movement-documents/')
    expect(r.guard_explanation).not.toContain('/photos/')
  })
  it('empty cell when nothing is on file', () => {
    expect(mapDeviationRows([dev({ guardExplanationUrl: null })], undefined, undefined, 'https://app.example')[0].guard_explanation).toBe('')
    expect(mapRbtdRows([rbtd({ guardExplanationUrl: null })], undefined, 'https://app.example')[0].guard_explanation).toBe('')
  })
})
