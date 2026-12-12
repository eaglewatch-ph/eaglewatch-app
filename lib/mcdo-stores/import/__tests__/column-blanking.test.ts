import { describe, it, expect } from 'vitest'
import { classifyColumnBlanking, markPreviousDrops, MIN_ABSENT_SAMPLE } from '../column-blanking'
import type { NormalizedStoreRow, ExistingStore } from '../types'

const row = (o: Partial<NormalizedStoreRow>): NormalizedStoreRow => ({
  store_code: '1', store_name: 'Alpha', region: 'North', pc: 'AYA',
  om_name: null, om_phone: null, om_email: null,
  oc_name: null, oc_phone: null, oc_email: null,
  rgm_name: 'Ann', rgm_contact: '1', rgm_email: 'a+synthetic@mcd.com.ph', ...o,
})
const ex = (o: Partial<ExistingStore>): ExistingStore => ({
  id: 'id-1', store_code: '1', store_name: 'Alpha', region: 'North', pc: 'AYA',
  om_name: null, om_phone: null, om_email: null,
  oc_name: null, oc_phone: null, oc_email: null,
  rgm_name: 'Ann', rgm_contact: '1', rgm_email: 'a+synthetic@mcd.com.ph',
  manually_edited: false, closed_at: null, ...o,
})

// n stores that all hold an oc_email in the DB and all blank it in the file.
const allBlanked = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    row: row({ store_code: String(i), store_name: `S${i}`, oc_email: null }),
    existing: ex({ id: `id-${i}`, store_code: String(i), store_name: `S${i}`, oc_email: 'x+synthetic@ph.mcd.com' }),
  }))

describe('classifyColumnBlanking', () => {
  it('reports nothing when no field blanks', () => {
    const out = classifyColumnBlanking({
      pairs: [{ row: row({}), existing: ex({}) }],
      absentFields: [], basis: 'inferred',
    })
    expect(out).toEqual([])
  })

  it('calls a fully-blanked field absent once the sample floor is met', () => {
    const out = classifyColumnBlanking({ pairs: allBlanked(MIN_ABSENT_SAMPLE), absentFields: [], basis: 'inferred' })
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ field: 'oc_email', status: 'absent', hadValue: 5, blanked: 5, basis: 'inferred' })
  })

  it('calls a fully-blanked field partial below the sample floor', () => {
    const out = classifyColumnBlanking({ pairs: allBlanked(MIN_ABSENT_SAMPLE - 1), absentFields: [], basis: 'inferred' })
    expect(out[0]).toMatchObject({ status: 'partial', hadValue: 4, blanked: 4 })
  })

  it('calls a mixed rate partial no matter how large the sample', () => {
    const pairs = allBlanked(20)
    pairs[0].row = row({ store_code: '0', store_name: 'S0', oc_email: 'still+synthetic@ph.mcd.com' })
    const out = classifyColumnBlanking({ pairs, absentFields: [], basis: 'inferred' })
    expect(out[0]).toMatchObject({ status: 'partial', hadValue: 20, blanked: 19 })
  })

  it('lets signal A override the sample floor and stamps basis header', () => {
    const out = classifyColumnBlanking({ pairs: allBlanked(1), absentFields: ['oc_email'], basis: 'header' })
    expect(out[0]).toMatchObject({ status: 'absent', basis: 'header', hadValue: 1, blanked: 1 })
  })

  it('reports a signal-A column even when no store holds a value', () => {
    const out = classifyColumnBlanking({
      pairs: [{ row: row({}), existing: ex({}) }],
      absentFields: ['om_phone'], basis: 'header',
    })
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ field: 'om_phone', status: 'absent', hadValue: 0, blanked: 0 })
  })

  it('ignores a DB row that had no value to lose', () => {
    const out = classifyColumnBlanking({
      pairs: [{ row: row({ oc_email: null }), existing: ex({ oc_email: null }) }],
      absentFields: [], basis: 'inferred',
    })
    expect(out).toEqual([])
  })

  it('caps the listed stores but keeps the true blanked count', () => {
    const out = classifyColumnBlanking({ pairs: allBlanked(40), absentFields: [], basis: 'inferred' })
    expect(out[0].blanked).toBe(40)
    expect(out[0].stores.length).toBeLessThanOrEqual(25)
  })
})

describe('markPreviousDrops', () => {
  it('flags a field the previous import also lacked', () => {
    const cols = classifyColumnBlanking({ pairs: allBlanked(10), absentFields: [], basis: 'inferred' })
    markPreviousDrops(cols, ['oc_email'], 'May 2026')
    expect(cols[0]).toMatchObject({ alsoMissingLastImport: true, previousQuarter: 'May 2026' })
  })

  it('leaves a field the previous import carried alone', () => {
    const cols = classifyColumnBlanking({ pairs: allBlanked(10), absentFields: [], basis: 'inferred' })
    markPreviousDrops(cols, ['om_phone'], 'May 2026')
    expect(cols[0]).toMatchObject({ alsoMissingLastImport: false, previousQuarter: null })
  })
})
