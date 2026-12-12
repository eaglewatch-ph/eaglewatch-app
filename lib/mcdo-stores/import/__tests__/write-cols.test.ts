import { describe, it, expect } from 'vitest'
import { insertCols, updateCols, recodeCols } from '../write-cols'
import { computeImportPlan } from '../diff'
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

describe('insertCols', () => {
  it('writes the full field set plus store_code', () => {
    const out = insertCols(row({ oc_email: null }))
    expect(out.store_code).toBe('1')
    expect(out.store_name).toBe('Alpha')
    expect(out).toHaveProperty('oc_email', null) // new row — no prior value to lose
    expect(Object.keys(out)).toHaveLength(13)    // 12 IMPORT_FIELDS + store_code
  })
})

describe('updateCols', () => {
  it('writes ONLY the changed fields', () => {
    const out = updateCols(row({ rgm_name: 'Bob' }), [{ field: 'rgm_name', from: 'Ann', to: 'Bob' }])
    expect(out).toEqual({ rgm_name: 'Bob' })
  })

  it('writes nothing when there are no changes', () => {
    expect(updateCols(row({}), [])).toEqual({})
  })

  it('never rewrites store_code when there is no recode', () => {
    const out = updateCols(row({ rgm_name: 'Bob' }), [{ field: 'rgm_name', from: 'Ann', to: 'Bob' }])
    expect(out).not.toHaveProperty('store_code')
  })
})

// The production defect, end to end. Fails under EITHER half-fix alone:
// without the diff guard oc_email is a change; without update scoping the write
// payload carries every field including the null.
describe('regression: a dropped column cannot blank a row touched for another reason', () => {
  it('keeps oc_email when the file omits the column but the RGM genuinely changed', () => {
    const parsed = [row({ rgm_name: 'Bob', oc_email: null })]
    const existing = [ex({ rgm_name: 'Ann', oc_email: 'keep+synthetic@ph.mcd.com' })]
    const plan = computeImportPlan(parsed, existing, {
      quarter: 'Aug 2026', absentFields: ['oc_email'], presenceBasis: 'header',
    })

    expect(plan.changedClean).toHaveLength(1)
    const payload = updateCols(plan.changedClean[0].row, plan.changedClean[0].changes)

    expect(payload).toEqual({ rgm_name: 'Bob' })
    expect(payload).not.toHaveProperty('oc_email')
  })
})

describe('updateCols with a recode', () => {
  const recode = { from: '1036', to: '1064' }
  it('also writes the new store_code', () => {
    const out = updateCols(row({ store_code: '1064', rgm_name: 'Bob' }), [{ field: 'rgm_name', from: 'Ann', to: 'Bob' }], recode)
    expect(out).toEqual({ rgm_name: 'Bob', store_code: '1064' })
  })
  it('writes the code even when no field changed', () => {
    expect(updateCols(row({ store_code: '1064' }), [], recode)).toEqual({ store_code: '1064' })
  })
  it('recodeCols is the code alone (used for conflicts the operator keeps as mine)', () => {
    expect(recodeCols(recode)).toEqual({ store_code: '1064' })
    expect(recodeCols(undefined)).toEqual({})
  })
  it('end to end: a planned recode produces a store_code write, an unrecoded row does not', () => {
    const plan = computeImportPlan(
      [row({ store_code: '1064', store_name: 'Monumento' }), row({ store_code: '2', store_name: 'Beta', rgm_name: 'Bob' })],
      [ex({ id: 'a', store_code: '1036', store_name: 'Monumento' }), ex({ id: 'b', store_code: '2', store_name: 'Beta' })],
      { quarter: 'Sep 2026' },
    )
    const payloads = new Map(plan.changedClean.map((c) => [c.id, updateCols(c.row, c.changes, c.recode)]))
    expect(payloads.get('a')).toEqual({ store_code: '1064' })
    expect(payloads.get('b')).toEqual({ rgm_name: 'Bob' })
  })
  it('does not rewrite a leading-zero-only code difference', () => {
    const plan = computeImportPlan(
      [row({ store_code: '38', store_name: 'Lacson', rgm_name: 'Bob' })],
      [ex({ store_code: '038', store_name: 'Lacson' })],
      { quarter: 'Sep 2026' },
    )
    const c = plan.changedClean[0]
    expect(updateCols(c.row, c.changes, c.recode)).toEqual({ rgm_name: 'Bob' })
  })
})
