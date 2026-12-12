import { describe, it, expect } from 'vitest'
import { applyRevision } from '../revise'
import { storeKey, type NormalizedStoreRow, type ParseWarning } from '../types'

function row(over: Partial<NormalizedStoreRow>): NormalizedStoreRow {
  return {
    store_code: '', store_name: '', region: null, pc: null,
    om_name: null, om_phone: null, om_email: null,
    oc_name: null, oc_phone: null, oc_email: null,
    rgm_name: null, rgm_contact: null, rgm_email: null,
    ...over,
  }
}

describe('applyRevision', () => {
  const A = row({ store_code: '001', store_name: 'Alpha', region: 'NCR' })
  const B = row({ store_code: '002', store_name: 'Beta' })

  it('edits a field on a matching row', () => {
    const res = applyRevision([A, B], [], { type: 'edit', key: storeKey('001', 'Alpha'), patch: { region: 'R3' } })
    if ('error' in res) throw new Error(res.error)
    expect(res.rows.find((r) => r.store_code === '001')?.region).toBe('R3')
    expect(res.revisedKeys).toEqual([storeKey('001', 'Alpha')])
  })

  it('coalesces blank patch values to null', () => {
    const res = applyRevision([A], [], { type: 'edit', key: storeKey('001', 'Alpha'), patch: { region: '   ' } })
    if ('error' in res) throw new Error(res.error)
    expect(res.rows[0].region).toBeNull()
  })

  it('reshapes the key when identity changes', () => {
    const res = applyRevision([A, B], [], { type: 'edit', key: storeKey('002', 'Beta'), patch: { store_name: 'Beta Prime' } })
    if ('error' in res) throw new Error(res.error)
    expect(res.revisedKeys).toEqual([storeKey('002', 'Beta Prime')])
  })

  it('removes a row by key', () => {
    const res = applyRevision([A, B], [], { type: 'remove', key: storeKey('002', 'Beta') })
    if ('error' in res) throw new Error(res.error)
    expect(res.rows.map((r) => r.store_code)).toEqual(['001'])
    expect(res.revisedKeys).toEqual([])
  })

  it('rescues a warning into a new row and drops the warning', () => {
    const warnings: ParseWarning[] = [
      { sheet: null, rowRef: 'row 5', reason: 'Missing store code or name — skipped.', raw: 'junk' },
    ]
    const res = applyRevision([A], warnings, { type: 'rescue', warningIndex: 0, row: { store_code: '003', store_name: 'Gamma' } })
    if ('error' in res) throw new Error(res.error)
    expect(res.rows.map((r) => r.store_code).sort()).toEqual(['001', '003'])
    expect(res.warnings).toHaveLength(0)
    expect(res.revisedKeys).toEqual([storeKey('003', 'Gamma')])
  })

  it('collapses an edit that collides with an existing key (dedupe)', () => {
    const res = applyRevision([A, B], [], { type: 'edit', key: storeKey('002', 'Beta'), patch: { store_code: '001', store_name: 'Alpha' } })
    if ('error' in res) throw new Error(res.error)
    // both now key to 001|alpha → dedupe keeps the first occurrence
    expect(res.rows).toHaveLength(1)
    expect(res.rows[0].store_code).toBe('001')
    expect(res.rows[0].store_name).toBe('Alpha')
    expect(res.revisedKeys).toEqual([storeKey('001', 'Alpha')])
  })

  it('rejects empty store_code', () => {
    const res = applyRevision([A], [], { type: 'edit', key: storeKey('001', 'Alpha'), patch: { store_code: '' } })
    expect('error' in res).toBe(true)
  })

  it('rejects empty store_name', () => {
    const res = applyRevision([A], [], { type: 'edit', key: storeKey('001', 'Alpha'), patch: { store_name: '   ' } })
    expect('error' in res).toBe(true)
  })

  it('rejects an out-of-range rescue warningIndex', () => {
    const res = applyRevision([A], [], { type: 'rescue', warningIndex: 9, row: { store_code: '003', store_name: 'Gamma' } })
    expect('error' in res).toBe(true)
  })

  it('rejects a NaN rescue warningIndex', () => {
    const warnings: ParseWarning[] = [
      { sheet: null, rowRef: 'row 2', reason: 'Missing store code or name — skipped.', raw: 'junk' },
    ]
    const res = applyRevision([A], warnings, { type: 'rescue', warningIndex: NaN, row: { store_code: '003', store_name: 'Gamma' } })
    expect('error' in res).toBe(true)
  })

  it('rejects edit on a missing key', () => {
    const res = applyRevision([A], [], { type: 'edit', key: storeKey('999', 'Nope'), patch: { region: 'X' } })
    expect('error' in res).toBe(true)
  })

  it('remove on a non-existent key returns { error }', () => {
    const res = applyRevision([A, B], [], { type: 'remove', key: storeKey('999', 'Nope') })
    expect('error' in res).toBe(true)
  })

  it('rescue whose new row collides with an existing key collapses via dedupe', () => {
    const warnings: ParseWarning[] = [
      { sheet: null, rowRef: 'row 2', reason: 'Missing store code or name — skipped.', raw: 'junk' },
    ]
    // Rescuing a row that matches A's key → dedupe keeps A (first), warning removed
    const res = applyRevision([A], warnings, { type: 'rescue', warningIndex: 0, row: { store_code: '001', store_name: 'Alpha' } })
    if ('error' in res) throw new Error(res.error)
    expect(res.rows).toHaveLength(1)
    expect(res.rows[0].store_code).toBe('001')
    expect(res.rows[0].store_name).toBe('Alpha')
    // the rescued row is dropped, and the warning list says so by store code
    expect(res.warnings).toHaveLength(1)
    expect(res.warnings[0].rowRef).toMatch(/^001 /)
    expect(res.warnings[0].reason).toMatch(/kept the first occurrence/)
  })

  it('an edit that collides names the dropped row in a warning', () => {
    const res = applyRevision([A, B], [], { type: 'edit', key: storeKey('002', 'Beta'), patch: { store_code: '001', store_name: 'Alpha' } })
    if ('error' in res) throw new Error(res.error)
    expect(res.warnings.map((w) => w.rowRef)).toEqual(['001 Alpha'])
  })
})

describe('applyRevision asNew (#1884)', () => {
  const A = row({ store_code: '001', store_name: 'Alpha' })
  const B = row({ store_code: '002', store_name: 'Beta' })
  const kA = storeKey('001', 'Alpha')

  it('adds a forced-new key and leaves rows untouched', () => {
    const res = applyRevision([A, B], [], { type: 'asNew', key: kA, on: true }, [])
    if ('error' in res) throw new Error(res.error)
    expect(res.forceNewKeys).toEqual([kA])
    expect(res.rows).toEqual([A, B])
    expect(res.revisedKeys).toEqual([kA])
  })
  it('turning it off removes the key', () => {
    const res = applyRevision([A, B], [], { type: 'asNew', key: kA, on: false }, [kA])
    if ('error' in res) throw new Error(res.error)
    expect(res.forceNewKeys).toEqual([])
  })
  it('is idempotent when turned on twice', () => {
    const res = applyRevision([A], [], { type: 'asNew', key: kA, on: true }, [kA])
    if ('error' in res) throw new Error(res.error)
    expect(res.forceNewKeys).toEqual([kA])
  })
  it('errors when the key names no file row', () => {
    const res = applyRevision([A], [], { type: 'asNew', key: '9|nope', on: true }, [])
    expect(res).toEqual({ error: 'That row is no longer in the import.' })
  })
  it('drops forced keys whose row is removed or re-keyed by a later revision', () => {
    const removed = applyRevision([A, B], [], { type: 'remove', key: kA }, [kA])
    if ('error' in removed) throw new Error(removed.error)
    expect(removed.forceNewKeys).toEqual([])
    const edited = applyRevision([A, B], [], { type: 'edit', key: kA, patch: { store_name: 'Alpha 2' } }, [kA])
    if ('error' in edited) throw new Error(edited.error)
    expect(edited.forceNewKeys).toEqual([])
    const kept = applyRevision([A, B], [], { type: 'edit', key: storeKey('002', 'Beta'), patch: { region: 'R3' } }, [kA])
    if ('error' in kept) throw new Error(kept.error)
    expect(kept.forceNewKeys).toEqual([kA])
  })
})
