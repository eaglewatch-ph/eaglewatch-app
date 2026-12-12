import { describe, it, expect } from 'vitest'
import { computeImportPlan, presentUnchangedIds, buildIndexOccupancy, targetOccupiedByOther } from '../diff'
import { storeKey, type NormalizedStoreRow, type ExistingStore } from '../types'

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

describe('computeImportPlan', () => {
  it('classifies a brand-new store', () => {
    const plan = computeImportPlan([row({ store_code: '9', store_name: 'New' })], [], { quarter: 'Aug 2026' })
    expect(plan.newRows).toHaveLength(1)
    expect(plan.closed).toHaveLength(0)
  })
  it('classifies an unchanged store', () => {
    const plan = computeImportPlan([row({})], [ex({})], { quarter: 'Aug 2026' })
    expect(plan.unchangedCount).toBe(1)
    expect(plan.changedClean).toHaveLength(0)
  })
  it('classifies a clean change with field-level diff', () => {
    const plan = computeImportPlan([row({ rgm_name: 'Bob' })], [ex({ rgm_name: 'Ann' })], { quarter: 'Aug 2026' })
    expect(plan.changedClean).toHaveLength(1)
    expect(plan.changedClean[0].changes).toEqual([{ field: 'rgm_name', from: 'Ann', to: 'Bob' }])
  })
  it('routes a change on a manually-edited row to conflicts', () => {
    const plan = computeImportPlan([row({ rgm_name: 'Bob' })], [ex({ rgm_name: 'Ann', manually_edited: true })], { quarter: 'Aug 2026' })
    expect(plan.changedConflict).toHaveLength(1)
    expect(plan.changedClean).toHaveLength(0)
  })
  it('does NOT conflict a manually-edited row with no field change', () => {
    const plan = computeImportPlan([row({})], [ex({ manually_edited: true })], { quarter: 'Aug 2026' })
    expect(plan.unchangedCount).toBe(1)
    expect(plan.changedConflict).toHaveLength(0)
  })
  it('flags an absent active store as closed', () => {
    const plan = computeImportPlan([], [ex({})], { quarter: 'Aug 2026' })
    expect(plan.closed).toHaveLength(1)
    expect(plan.closed[0].id).toBe('id-1')
  })
  it('reopens a previously-closed store that reappears', () => {
    const plan = computeImportPlan([row({})], [ex({ closed_at: '2026-01-01T00:00:00Z' })], { quarter: 'Aug 2026' })
    expect(plan.reopened).toHaveLength(1)
    expect(plan.closed).toHaveLength(0)
    expect(plan.unchangedCount).toBe(0)
  })
  it('keys on (code, lower(name)) so collisions are distinct stores', () => {
    const parsed = [row({ store_code: '928', store_name: 'San Ignacio' }), row({ store_code: '928', store_name: 'Store 367' })]
    const existing = [ex({ id: 'a', store_code: '928', store_name: 'San Ignacio' })]
    const plan = computeImportPlan(parsed, existing, { quarter: 'Aug 2026' })
    expect(plan.newRows).toHaveLength(1)        // Store 367 is new
    expect(plan.unchangedCount).toBe(1)         // San Ignacio unchanged
  })
  it('pauses closures when the file looks partial', () => {
    const existing = Array.from({ length: 100 }, (_, i) => ex({ id: `id-${i}`, store_code: String(i), store_name: `S${i}` }))
    const parsed = [row({ store_code: '0', store_name: 'S0' })]   // only 1 of 100
    const plan = computeImportPlan(parsed, existing, { quarter: 'Aug 2026' })
    expect(plan.completeness.closuresPaused).toBe(true)
    expect(plan.closed).toHaveLength(0)         // forced empty
  })
  it('routes a manually-edited closed store with changes to a reopen conflict', () => {
    const plan = computeImportPlan(
      [row({ rgm_name: 'Bob' })],
      [ex({ rgm_name: 'Ann', manually_edited: true, closed_at: '2026-01-01T00:00:00Z' })],
      { quarter: 'Aug 2026' },
    )
    expect(plan.changedConflict).toHaveLength(1)
    expect(plan.changedConflict[0].reopen).toBe(true)
    expect(plan.reopened).toHaveLength(0)
  })
  it('a reopened store carries its field changes', () => {
    const plan = computeImportPlan(
      [row({ rgm_name: 'Bob' })],
      [ex({ rgm_name: 'Ann', closed_at: '2026-01-01T00:00:00Z' })],
      { quarter: 'Aug 2026' },
    )
    expect(plan.reopened).toHaveLength(1)
    expect(plan.reopened[0].changes).toEqual([{ field: 'rgm_name', from: 'Ann', to: 'Bob' }])
  })
  it('presentUnchangedIds returns ids of present rows with no change', () => {
    const existing = [ex({ id: 'a' }), ex({ id: 'b', store_code: '2', store_name: 'Beta', rgm_name: 'Q' })]
    const plan = computeImportPlan([row({}), row({ store_code: '2', store_name: 'Beta', rgm_name: 'Q' })], existing, { quarter: 'Q' })
    expect(presentUnchangedIds(plan, existing).sort()).toEqual(['a', 'b'])
  })
})

describe('blank guard', () => {
  it('never turns a value into a blank as a change', () => {
    const plan = computeImportPlan([row({ rgm_name: null })], [ex({ rgm_name: 'Ann' })], { quarter: 'Aug 2026' })
    expect(plan.changedClean).toHaveLength(0)
    expect(plan.unchangedCount).toBe(1)
  })

  it('still records a real change on a row that also has a blank', () => {
    const plan = computeImportPlan(
      [row({ rgm_name: 'Bob', oc_email: null })],
      [ex({ rgm_name: 'Ann', oc_email: 'x+synthetic@ph.mcd.com' })],
      { quarter: 'Aug 2026' },
    )
    expect(plan.changedClean).toHaveLength(1)
    expect(plan.changedClean[0].changes).toEqual([{ field: 'rgm_name', from: 'Ann', to: 'Bob' }])
  })

  it('does not push a manually-edited row into conflicts for a blank alone', () => {
    const plan = computeImportPlan(
      [row({ oc_email: null })],
      [ex({ oc_email: 'x+synthetic@ph.mcd.com', manually_edited: true })],
      { quarter: 'Aug 2026' },
    )
    expect(plan.changedConflict).toHaveLength(0)
    expect(plan.unchangedCount).toBe(1)
  })

  it('reports the blanked column on the plan', () => {
    const plan = computeImportPlan([row({ oc_email: null })], [ex({ oc_email: 'x+synthetic@ph.mcd.com' })], { quarter: 'Aug 2026' })
    expect(plan.columnBlanking).toHaveLength(1)
    expect(plan.columnBlanking[0]).toMatchObject({ field: 'oc_email', status: 'partial', hadValue: 1, blanked: 1 })
  })

  it('applies blanks for a partial field the operator opted into', () => {
    const plan = computeImportPlan(
      [row({ oc_email: null })],
      [ex({ oc_email: 'x+synthetic@ph.mcd.com' })],
      { quarter: 'Aug 2026', applyBlanks: ['oc_email'] },
    )
    expect(plan.blanksApplied).toEqual(['oc_email'])
    expect(plan.changedClean).toHaveLength(1)
    expect(plan.changedClean[0].changes).toEqual([{ field: 'oc_email', from: 'x+synthetic@ph.mcd.com', to: null }])
  })

  it('REFUSES to apply blanks for an absent column even when asked', () => {
    const parsed = Array.from({ length: 6 }, (_, i) => row({ store_code: String(i), store_name: `S${i}`, oc_email: null }))
    const existing = Array.from({ length: 6 }, (_, i) => ex({ id: `id-${i}`, store_code: String(i), store_name: `S${i}`, oc_email: 'x+synthetic@ph.mcd.com' }))
    const plan = computeImportPlan(parsed, existing, { quarter: 'Aug 2026', applyBlanks: ['oc_email'] })
    expect(plan.columnBlanking[0].status).toBe('absent')
    expect(plan.blanksApplied).toEqual([])
    expect(plan.changedClean).toHaveLength(0)
    expect(plan.unchangedCount).toBe(6)
  })

  it('honours signal A even when the blanking rate alone would say partial', () => {
    const plan = computeImportPlan(
      [row({ oc_email: null })],
      [ex({ oc_email: 'x+synthetic@ph.mcd.com' })],
      { quarter: 'Aug 2026', absentFields: ['oc_email'], presenceBasis: 'header', applyBlanks: ['oc_email'] },
    )
    expect(plan.columnBlanking[0]).toMatchObject({ status: 'absent', basis: 'header' })
    expect(plan.blanksApplied).toEqual([])
  })
})

describe('held-out stores (withheld tab)', () => {
  // 5 active stores, 4 of them parsed. The size matters: with only 2 stores the
  // completeness ratio (1 of 2 < 0.6) pauses closures wholesale, so closure
  // behaviour is not exercised at all and both branches look identical.
  const NAMES = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon']
  const allExisting = () => NAMES.map((n, i) => ex({ id: `id-${i}`, store_code: String(i + 1), store_name: n }))
  /** Everything except Alpha — so Alpha is the absent/withheld one. */
  const parsedWithoutAlpha = () => NAMES.slice(1).map((n, i) => row({ store_code: String(i + 2), store_name: n }))

  it('does not close a store that was withheld rather than absent', () => {
    const plan = computeImportPlan(parsedWithoutAlpha(), allExisting(), {
      quarter: 'Aug 2026', heldOutKeys: ['1|alpha'],
    })
    expect(plan.completeness.closuresPaused).toBe(false) // closures ARE live
    expect(plan.closed).toHaveLength(0)
  })

  it('still closes a genuinely absent store', () => {
    const plan = computeImportPlan(parsedWithoutAlpha(), allExisting(), {
      quarter: 'Aug 2026', heldOutKeys: [],
    })
    expect(plan.closed).toHaveLength(1)
    expect(plan.closed[0].store_code).toBe('1')
  })

  it('does not put a held-out store in any change bucket or the unchanged count', () => {
    const plan = computeImportPlan(parsedWithoutAlpha(), allExisting(), {
      quarter: 'Aug 2026', heldOutKeys: ['1|alpha'],
    })
    const touched = [...plan.changedClean, ...plan.changedConflict, ...plan.reopened].map((c) => c.key)
    expect(touched).not.toContain('1|alpha')
    // Only the 4 genuinely-read stores count.
    expect(plan.unchangedCount).toBe(4)
  })

  it('carries the suspect sheets onto the plan', () => {
    const plan = computeImportPlan([row({})], [ex({})], {
      quarter: 'Aug 2026',
      layoutSuspectSheets: [{ sheet: 'RRO NORTH - PC AYA', storeCount: 6, checked: 6, malformed: 6 }],
    })
    expect(plan.layoutSuspectSheets).toHaveLength(1)
    expect(plan.layoutSuspectSheets[0].sheet).toBe('RRO NORTH - PC AYA')
  })

  it('defaults to no suspect sheets and no held-out keys', () => {
    const plan = computeImportPlan([row({})], [ex({})], { quarter: 'Aug 2026' })
    expect(plan.layoutSuspectSheets).toEqual([])
  })
})

describe('zero-store tab pauses closures', () => {
  const NAMES = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon']
  const allExisting = () => NAMES.map((n, i) => ex({ id: `id-${i}`, store_code: String(i + 1), store_name: n }))
  const parsedWithoutAlpha = () => NAMES.slice(1).map((n, i) => row({ store_code: String(i + 2), store_name: n }))

  it('pauses closures when a tab produced no stores at all', () => {
    // Alpha's tab failed to parse, so we cannot know Alpha was on it — there is
    // no key to exempt. Pausing closures file-wide is the only safe answer.
    const plan = computeImportPlan(parsedWithoutAlpha(), allExisting(), {
      quarter: 'Aug 2026', zeroStoreSheets: ['RRO NORTH - PC AYA'],
    })
    expect(plan.completeness.closuresPaused).toBe(true)
    expect(plan.closed).toHaveLength(0)
  })

  it('closes normally when every tab parsed', () => {
    const plan = computeImportPlan(parsedWithoutAlpha(), allExisting(), {
      quarter: 'Aug 2026', zeroStoreSheets: [],
    })
    expect(plan.completeness.closuresPaused).toBe(false)
    expect(plan.closed).toHaveLength(1)
  })
})

describe('storeKey', () => {
  it('ignores leading zeros in the code', () => {
    expect(storeKey('038', 'Lacson')).toBe(storeKey('38', 'Lacson'))
    expect(storeKey(' 0038 ', 'LACSON')).toBe(storeKey('38', 'lacson'))
  })
  it('keeps distinct codes distinct and a bare zero intact', () => {
    expect(storeKey('38', 'Lacson')).not.toBe(storeKey('380', 'Lacson'))
    expect(storeKey('0', 'Zero')).toBe('0|zero')
    expect(storeKey('000', 'Zero')).toBe('0|zero')
  })
  it('only strips leading zeros, not zeros inside or after a letter', () => {
    expect(storeKey('A01', 'X')).toBe('A01|x')
    expect(storeKey('1005', 'X')).toBe('1005|x')
  })
})

describe('leading-zero code differences', () => {
  it('is an exact match with zero changes, and the stored code is not rewritten', () => {
    const plan = computeImportPlan(
      [row({ store_code: '38', store_name: 'Lacson' })],
      [ex({ store_code: '038', store_name: 'Lacson' })],
      { quarter: 'Sep 2026' },
    )
    expect(plan.unchangedCount).toBe(1)
    expect(plan.newRows).toHaveLength(0)
    expect(plan.closed).toHaveLength(0)
    expect(plan.changedClean).toHaveLength(0)
    expect(plan.reopened).toHaveLength(0)
  })
  it('still stamps the matched row as seen this quarter', () => {
    const existing = [ex({ id: 'lac', store_code: '038', store_name: 'Lacson' })]
    const plan = computeImportPlan([row({ store_code: '38', store_name: 'Lacson' })], existing, { quarter: 'Sep 2026' })
    expect(presentUnchangedIds(plan, existing)).toEqual(['lac'])
  })
  it('carries a real field change without a recode', () => {
    const plan = computeImportPlan(
      [row({ store_code: '38', store_name: 'Lacson', rgm_name: 'Bob' })],
      [ex({ store_code: '038', store_name: 'Lacson' })],
      { quarter: 'Sep 2026' },
    )
    expect(plan.changedClean).toHaveLength(1)
    expect(plan.changedClean[0].recode).toBeUndefined()
    expect(plan.changedClean[0].changes).toEqual([{ field: 'rgm_name', from: 'Ann', to: 'Bob' }])
  })
})

describe('recode pairing (same name, new code)', () => {
  const OLD = '2026-01-01T00:00:00Z'
  it('treats a unique same-name code change as the existing row changed, not close + new', () => {
    const existing = [ex({ id: 'mon', store_code: '1036', store_name: 'Store 078' })]
    const plan = computeImportPlan([row({ store_code: '1064', store_name: 'Store 078' })], existing, { quarter: 'Sep 2026' })
    expect(plan.newRows).toHaveLength(0)
    expect(plan.closed).toHaveLength(0)
    expect(plan.changedClean).toHaveLength(1)
    expect(plan.changedClean[0]).toMatchObject({
      id: 'mon', key: '1036|store 078', changes: [], recode: { from: '1036', to: '1064' },
    })
    expect(plan.unchangedCount).toBe(0)
  })
  it('is whitespace- and case-insensitive on the name', () => {
    const existing = [ex({ id: 'a', store_code: '928', store_name: 'Store  387 ' })]
    const plan = computeImportPlan([row({ store_code: '976', store_name: ' Store   387' })], existing, { quarter: 'Sep 2026' })
    expect(plan.changedClean[0].recode).toEqual({ from: '928', to: '976' })
  })
  it('carries other field changes alongside the recode', () => {
    const existing = [ex({ id: 'a', store_code: '1100', store_name: 'Store 077', rgm_name: 'Ann' })]
    const plan = computeImportPlan([row({ store_code: '1080', store_name: 'Store 077', rgm_name: 'Bob' })], existing, { quarter: 'Sep 2026' })
    expect(plan.changedClean[0].recode).toEqual({ from: '1100', to: '1080' })
    expect(plan.changedClean[0].changes).toEqual([{ field: 'rgm_name', from: 'Ann', to: 'Bob' }])
  })
  it('counts the paired row as present: not closed, stamped via the plan, key = existing key', () => {
    const existing = [
      ex({ id: 'a', store_code: '1036', store_name: 'Monumento' }),
      ex({ id: 'b', store_code: '2', store_name: 'Beta' }),
    ]
    const plan = computeImportPlan(
      [row({ store_code: '1064', store_name: 'Monumento' }), row({ store_code: '2', store_name: 'Beta' })],
      existing, { quarter: 'Sep 2026' },
    )
    expect(plan.closed).toHaveLength(0)
    expect(plan._presentKeys?.has('1036|monumento')).toBe(true)
    // The recoded row is in a change bucket, so it is not ALSO a present-unchanged stamp.
    expect(presentUnchangedIds(plan, existing)).toEqual(['b'])
  })
  it('sends a manually-edited paired row with field changes to conflicts, key = existing key', () => {
    const existing = [ex({ id: 'a', store_code: '1036', store_name: 'Monumento', manually_edited: true, rgm_name: 'Ann' })]
    const plan = computeImportPlan([row({ store_code: '1064', store_name: 'Monumento', rgm_name: 'Bob' })], existing, { quarter: 'Sep 2026' })
    expect(plan.changedConflict).toHaveLength(1)
    expect(plan.changedConflict[0]).toMatchObject({ key: '1036|monumento', recode: { from: '1036', to: '1064' } })
    expect(plan.newRows).toHaveLength(0)
  })
  it('a recode alone never makes a manually-edited row a conflict', () => {
    const existing = [ex({ id: 'a', store_code: '1036', store_name: 'Monumento', manually_edited: true })]
    const plan = computeImportPlan([row({ store_code: '1064', store_name: 'Monumento' })], existing, { quarter: 'Sep 2026' })
    expect(plan.changedConflict).toHaveLength(0)
    expect(plan.changedClean).toHaveLength(1)
    expect(plan.changedClean[0].recode).toEqual({ from: '1036', to: '1064' })
  })
  it('reopens a closed paired row with the recode attached', () => {
    const existing = [ex({ id: 'a', store_code: '1036', store_name: 'Monumento', closed_at: OLD })]
    const plan = computeImportPlan([row({ store_code: '1064', store_name: 'Monumento' })], existing, { quarter: 'Sep 2026' })
    expect(plan.reopened).toHaveLength(1)
    expect(plan.reopened[0]).toMatchObject({ id: 'a', key: '1036|monumento', recode: { from: '1036', to: '1064' } })
    expect(plan.newRows).toHaveLength(0)
  })
  it('prefers the open row when a closed one shares the name', () => {
    const existing = [
      ex({ id: 'old', store_code: '500', store_name: 'Monumento', closed_at: OLD }),
      ex({ id: 'live', store_code: '1036', store_name: 'Monumento' }),
    ]
    const plan = computeImportPlan([row({ store_code: '1064', store_name: 'Monumento' })], existing, { quarter: 'Sep 2026' })
    expect(plan.changedClean.map((c) => c.id)).toEqual(['live'])
    expect(plan.reopened).toHaveLength(0)
  })
  it('does NOT pair when two leftover file rows share the name (stays new)', () => {
    const existing = [ex({ id: 'a', store_code: '1036', store_name: 'Monumento' })]
    const plan = computeImportPlan(
      [row({ store_code: '1064', store_name: 'Monumento' }), row({ store_code: '1065', store_name: 'Monumento' })],
      existing, { quarter: 'Sep 2026' },
    )
    expect(plan.newRows).toHaveLength(2)
    expect(plan.changedClean).toHaveLength(0)
  })
  it('does NOT pair when two leftover existing rows share the name', () => {
    const existing = [
      ex({ id: 'a', store_code: '1036', store_name: 'Monumento' }),
      ex({ id: 'b', store_code: '1037', store_name: 'Monumento' }),
    ]
    const plan = computeImportPlan([row({ store_code: '1064', store_name: 'Monumento' })], existing, { quarter: 'Sep 2026' })
    expect(plan.newRows).toHaveLength(1)
    expect(plan.changedClean).toHaveLength(0)
  })
  it('never pairs onto an existing row that already matched exactly', () => {
    // Two different stores share a name; one matches exactly, the other is genuinely new.
    const existing = [ex({ id: 'a', store_code: '1036', store_name: 'Monumento' })]
    const plan = computeImportPlan(
      [row({ store_code: '1036', store_name: 'Monumento' }), row({ store_code: '1064', store_name: 'Monumento' })],
      existing, { quarter: 'Sep 2026' },
    )
    expect(plan.unchangedCount).toBe(1)
    expect(plan.newRows).toHaveLength(1)
    expect(plan.changedClean).toHaveLength(0)
  })
  it('never pairs onto an existing row that a held-out store protects', () => {
    const existing = [ex({ id: 'a', store_code: '1036', store_name: 'Monumento' })]
    const plan = computeImportPlan([row({ store_code: '1064', store_name: 'Monumento' })], existing, {
      quarter: 'Sep 2026', heldOutKeys: ['1036|monumento'],
    })
    expect(plan.newRows).toHaveLength(1)
    expect(plan.changedClean).toHaveLength(0)
  })
})

describe('rename pairing (same code, new name)', () => {
  const OLD = '2026-01-01T00:00:00Z'
  it('treats a unique same-code rename as a store_name change on the existing row', () => {
    const existing = [
      ex({ id: 'asc', store_code: '1100', store_name: 'Ascenda' }),
      ex({ id: 'oth', store_code: '1100', store_name: 'Other 1100' }),
    ]
    const plan = computeImportPlan(
      [row({ store_code: '1100', store_name: 'NSO Ayala Ascenda' }), row({ store_code: '1100', store_name: 'Other 1100' })],
      existing, { quarter: 'Sep 2026' },
    )
    expect(plan.newRows).toHaveLength(0)
    expect(plan.unchangedCount).toBe(1)            // Other 1100 untouched
    expect(plan.changedClean).toHaveLength(1)
    expect(plan.changedClean[0]).toMatchObject({
      id: 'asc', key: '1100|ascenda',
      changes: [{ field: 'store_name', from: 'Ascenda', to: 'NSO Ayala Ascenda' }],
    })
    expect(plan.changedClean[0].recode).toBeUndefined()
  })
  // store_code is not a unique identity (codes are reused): a code-only match must never resurrect or rename a
  // record that was closed earlier. Only the same-NAME recode pass may reopen a closed row.
  it('R1-F5: a closed row on the same code with a different name is never renamed or reopened; the file row is a new store', () => {
    const existing = [ex({ id: 'old', store_code: '1100', store_name: 'Old Branch', closed_at: OLD })]
    const plan = computeImportPlan([row({ store_code: '1100', store_name: 'Brand New Branch' })], existing, { quarter: 'Sep 2026' })
    expect(plan.newRows.map((n) => n.row.store_name)).toEqual(['Brand New Branch'])
    expect(plan.reopened).toHaveLength(0)
    expect(plan.changedClean).toHaveLength(0)
    expect(plan.changedConflict).toHaveLength(0)
    expect(plan.closed).toHaveLength(0)
    expect(presentUnchangedIds(plan, existing)).toEqual([])
  })
  it('R1-F5: with an open and a closed row on the code, the open one is still the one renamed', () => {
    const existing = [
      ex({ id: 'old', store_code: '1100', store_name: 'Old Branch', closed_at: OLD }),
      ex({ id: 'live', store_code: '1100', store_name: 'Ascenda' }),
    ]
    const plan = computeImportPlan([row({ store_code: '1100', store_name: 'NSO Ayala Ascenda' })], existing, { quarter: 'Sep 2026' })
    expect(plan.newRows).toHaveLength(0)
    expect(plan.changedClean).toHaveLength(1)
    expect(plan.changedClean[0]).toMatchObject({ id: 'live', changes: [{ field: 'store_name', from: 'Ascenda', to: 'NSO Ayala Ascenda' }] })
    expect(plan.reopened).toHaveLength(0)
  })
  it('R1-F5: the same-name recode onto a closed row still reopens it', () => {
    const existing = [ex({ id: 'old', store_code: '1036', store_name: 'Monumento', closed_at: OLD })]
    const plan = computeImportPlan([row({ store_code: '1064', store_name: 'Monumento' })], existing, { quarter: 'Sep 2026' })
    expect(plan.reopened).toHaveLength(1)
    expect(plan.reopened[0]).toMatchObject({ id: 'old', recode: { from: '1036', to: '1064' } })
    expect(plan.newRows).toHaveLength(0)
  })
  it('is leading-zero-insensitive on the code', () => {
    const existing = [ex({ id: 'a', store_code: '038', store_name: 'Lacson' })]
    const plan = computeImportPlan([row({ store_code: '38', store_name: 'Lacson Annex' })], existing, { quarter: 'Sep 2026' })
    expect(plan.newRows).toHaveLength(0)
    expect(plan.changedClean[0].changes).toEqual([{ field: 'store_name', from: 'Lacson', to: 'Lacson Annex' }])
    expect(plan.changedClean[0].recode).toBeUndefined()
  })
  it('routes a manually-edited rename to conflicts', () => {
    const existing = [ex({ id: 'a', store_code: '1100', store_name: 'Ascenda', manually_edited: true })]
    const plan = computeImportPlan([row({ store_code: '1100', store_name: 'NSO Ayala Ascenda' })], existing, { quarter: 'Sep 2026' })
    expect(plan.changedConflict).toHaveLength(1)
    expect(plan.changedConflict[0].key).toBe('1100|ascenda')
  })
  it('does NOT pair when the code is shared by two leftover file rows', () => {
    const existing = [ex({ id: 'a', store_code: '1100', store_name: 'Ascenda' })]
    const plan = computeImportPlan(
      [row({ store_code: '1100', store_name: 'NSO A' }), row({ store_code: '1100', store_name: 'NSO B' })],
      existing, { quarter: 'Sep 2026' },
    )
    expect(plan.newRows).toHaveLength(2)
    expect(plan.changedClean).toHaveLength(0)
  })
  it('does NOT pair when the code is shared by two leftover existing rows', () => {
    const existing = [
      ex({ id: 'a', store_code: '1100', store_name: 'Ascenda' }),
      ex({ id: 'b', store_code: '1100', store_name: 'Other' }),
    ]
    const plan = computeImportPlan([row({ store_code: '1100', store_name: 'NSO Ayala Ascenda' })], existing, { quarter: 'Sep 2026' })
    expect(plan.newRows).toHaveLength(1)
    expect(plan.changedClean).toHaveLength(0)
  })
  it('recode pairing wins first, so a renamed row is not also stolen by a code match', () => {
    // 'Foo' moved 10 -> 20 (same name). A different store on code 20 is 'Bar' (exact match).
    const existing = [ex({ id: 'foo', store_code: '10', store_name: 'Foo' }), ex({ id: 'bar', store_code: '20', store_name: 'Bar' })]
    const plan = computeImportPlan(
      [row({ store_code: '20', store_name: 'Foo' }), row({ store_code: '20', store_name: 'Bar' })],
      existing, { quarter: 'Sep 2026' },
    )
    expect(plan.changedClean).toHaveLength(1)
    expect(plan.changedClean[0]).toMatchObject({ id: 'foo', recode: { from: '10', to: '20' } })
    expect(plan.unchangedCount).toBe(1)
  })
})

describe('known code collisions stay distinct', () => {
  it('two different stores on one code still match exactly and are untouched', () => {
    const existing = [
      ex({ id: 'a', store_code: '1100', store_name: 'Store A' }),
      ex({ id: 'b', store_code: '1100', store_name: 'Store B' }),
      ex({ id: 'c', store_code: '1034', store_name: 'Store C' }),
      ex({ id: 'd', store_code: '1034', store_name: 'Store D' }),
    ]
    const parsed = existing.map((e) => row({ store_code: e.store_code, store_name: e.store_name }))
    const plan = computeImportPlan(parsed, existing, { quarter: 'Sep 2026' })
    expect(plan.unchangedCount).toBe(4)
    expect(plan.changedClean).toHaveLength(0)
    expect(plan.newRows).toHaveLength(0)
    expect(plan.closed).toHaveLength(0)
  })
  it('a pairing never produces a key that collides with another existing row', () => {
    // 'Foo' (10) renamed to code 20; 'Bar' already lives on 20. The new key 20|foo is free.
    const existing = [ex({ id: 'foo', store_code: '10', store_name: 'Foo' }), ex({ id: 'bar', store_code: '20', store_name: 'Bar' })]
    const plan = computeImportPlan([row({ store_code: '20', store_name: 'Foo' }), row({ store_code: '20', store_name: 'Bar' })], existing, { quarter: 'Sep 2026' })
    const keys = new Set(existing.map((e) => storeKey(e.store_code, e.store_name)))
    for (const c of plan.changedClean) {
      const target = storeKey(c.recode?.to ?? c.row.store_code, c.row.store_name)
      expect(keys.has(target) && target !== c.key).toBe(false)
    }
  })
})

describe('Sept 2026 chart, synthetic mirror', () => {
  it('pairs every real-world case and closes/creates nothing spurious', () => {
    const existing = [
      ex({ id: 'lac', store_code: '038', store_name: 'Lacson' }),
      ex({ id: 'mon', store_code: '1036', store_name: 'Store 078' }),
      ex({ id: 'san', store_code: '1100', store_name: 'Store 077' }),
      ex({ id: 'sig', store_code: '928', store_name: 'Store 387' }),
      ex({ id: 'asc', store_code: '1100', store_name: 'Ascenda' }),
      ex({ id: 'pad', store_code: '928', store_name: 'Store 367' }),
    ]
    const parsed = [
      row({ store_code: '38', store_name: 'Lacson' }),
      row({ store_code: '1064', store_name: 'Store 078' }),
      row({ store_code: '1080', store_name: 'Store 077' }),
      row({ store_code: '976', store_name: 'Store 387' }),
      row({ store_code: '1100', store_name: 'NSO Ayala Ascenda' }),
      row({ store_code: '928', store_name: 'Store 367' }),
    ]
    const plan = computeImportPlan(parsed, existing, { quarter: 'Sep 2026' })
    expect(plan.newRows).toHaveLength(0)
    expect(plan.closed).toHaveLength(0)
    expect(plan.unchangedCount).toBe(2)             // Lacson, Store 367
    const byId = new Map(plan.changedClean.map((c) => [c.id, c]))
    expect(byId.get('mon')?.recode).toEqual({ from: '1036', to: '1064' })
    expect(byId.get('san')?.recode).toEqual({ from: '1100', to: '1080' })
    expect(byId.get('sig')?.recode).toEqual({ from: '928', to: '976' })
    expect(byId.get('asc')?.changes).toEqual([{ field: 'store_name', from: 'Ascenda', to: 'NSO Ayala Ascenda' }])
  })
})

describe('collapsed whitespace in store names (Sept 2026 chart)', () => {
  it('storeKey treats runs of whitespace like the name comparison does', () => {
    expect(storeKey('914', 'Kvethox  Plaza')).toBe(storeKey('914', 'Kvethox Plaza'))
    expect(storeKey('914', ' Zhex  Molino (JV) ')).toBe('914|zhex molino (jv)')
  })

  it('a double-spaced DB name is an exact match whose only change is store_name, never a recode', () => {
    const plan = computeImportPlan(
      [row({ store_code: '914', store_name: 'Kvethox Plaza' })],
      [ex({ id: 'air', store_code: '914', store_name: 'Kvethox  Plaza' })],
      { quarter: '2026-Q3' },
    )
    expect(plan.newRows).toHaveLength(0)
    expect(plan.closed).toHaveLength(0)
    expect(plan.changedClean).toHaveLength(1)
    expect(plan.changedClean[0].recode).toBeUndefined()
    expect(plan.changedClean[0].fileKey).toBeUndefined()
    expect(plan.changedClean[0].changes).toEqual([{ field: 'store_name', from: 'Kvethox  Plaza', to: 'Kvethox Plaza' }])
  })

  it('never reports a recode whose from and to normalize to the same code', () => {
    // Leading zero AND double space: still the same store, so an exact match, not a "38->038" recode.
    const plan = computeImportPlan(
      [row({ store_code: '038', store_name: 'Lacson  Ave' })],
      [ex({ id: 'l', store_code: '38', store_name: 'Lacson Ave' })],
      { quarter: '2026-Q3' },
    )
    const all = [...plan.changedClean, ...plan.reopened, ...plan.changedConflict]
    expect(all.filter((c) => c.recode)).toEqual([])
    expect(plan.newRows).toHaveLength(0)
    expect(plan.closed).toHaveLength(0)
  })
})

describe('occupied (store_code, lower(store_name)) targets', () => {
  const occupiedWarnings = (plan: ReturnType<typeof computeImportPlan>) =>
    plan.warnings.filter((w) => w.rescuable === false && /already held/.test(w.reason))

  it('open "Kvethox  Plaza" + closed "Kvethox Plaza": the colliding store_name write is withheld and flagged', () => {
    const plan = computeImportPlan(
      [row({ store_code: '914', store_name: 'Kvethox Plaza', rgm_name: 'Bob' })],
      [
        ex({ id: 'open', store_code: '914', store_name: 'Kvethox  Plaza', rgm_name: 'Ann' }),
        ex({ id: 'closed', store_code: '914', store_name: 'Kvethox Plaza', closed_at: '2026-01-01T00:00:00Z' }),
      ],
      { quarter: '2026-Q3' },
    )
    // Other fields still flow to the open row; only the name write is dropped.
    expect(plan.changedClean).toHaveLength(1)
    expect(plan.changedClean[0].id).toBe('open')
    expect(plan.changedClean[0].changes).toEqual([{ field: 'rgm_name', from: 'Ann', to: 'Bob' }])
    expect(occupiedWarnings(plan)).toHaveLength(1)
    expect(plan.newRows).toHaveLength(0)
    expect(plan.closed).toHaveLength(0)
  })

  it('a withheld-name row with nothing else to change counts as unchanged (still flagged)', () => {
    const plan = computeImportPlan(
      [row({ store_code: '914', store_name: 'Kvethox Plaza' })],
      [
        ex({ id: 'open', store_code: '914', store_name: 'Kvethox  Plaza' }),
        ex({ id: 'closed', store_code: '914', store_name: 'Kvethox Plaza', closed_at: '2026-01-01T00:00:00Z' }),
      ],
      { quarter: '2026-Q3' },
    )
    expect(plan.changedClean).toHaveLength(0)
    expect(plan.unchangedCount).toBe(1)
    expect(occupiedWarnings(plan)).toHaveLength(1)
  })

  it('an unoccupied double-space name still renames (no false flag)', () => {
    const plan = computeImportPlan(
      [row({ store_code: '914', store_name: 'Kvethox Plaza' })],
      [ex({ id: 'open', store_code: '914', store_name: 'Kvethox  Plaza' })],
      { quarter: '2026-Q3' },
    )
    expect(plan.changedClean[0].changes).toEqual([{ field: 'store_name', from: 'Kvethox  Plaza', to: 'Kvethox Plaza' }])
    expect(occupiedWarnings(plan)).toEqual([])
  })

  it('targetOccupiedByOther: a recode onto a (code, name) another row holds is occupied; own entry and free targets are not', () => {
    const occ = buildIndexOccupancy([
      ex({ id: 'mon', store_code: '1036', store_name: 'Monumento' }),
      ex({ id: 'old', store_code: '1064', store_name: 'MONUMENTO', closed_at: '2026-01-01T00:00:00Z' }),
    ])
    expect(targetOccupiedByOther(occ, 'mon', '1064', 'Monumento')).toBe(true)   // closed rows count
    expect(targetOccupiedByOther(occ, 'old', '1064', 'monumento')).toBe(false)  // its own entry
    expect(targetOccupiedByOther(occ, 'mon', '1080', 'Monumento')).toBe(false)  // free
    expect(targetOccupiedByOther(occ, 'mon', '064', 'Monumento')).toBe(false)   // index has no zero-folding
  })

  it('presentUnchangedIds picks the same row as the plan when two rows fold to one key', () => {
    const existing = [
      ex({ id: 'closed', store_code: '914', store_name: 'Kvethox Plaza', closed_at: '2026-01-01T00:00:00Z' }),
      ex({ id: 'open', store_code: '914', store_name: 'Kvethox  Plaza' }),
    ]
    const file = [row({ store_code: '914', store_name: 'Kvethox  Plaza' })]
    for (const order of [existing, [...existing].reverse()]) {
      const plan = computeImportPlan(file, order, { quarter: '2026-Q3' })
      expect(plan.unchangedCount).toBe(1)
      expect(presentUnchangedIds(plan, order)).toEqual(['open'])
    }
  })
})

// #1883: heldOutKeys are FILE keys of a withheld tab. A recoded/renamed store there has a
// file key the DB does not hold, so exact-key protection alone misses it.
describe('held-out stores that were recoded / renamed (#1883)', () => {
  const NAMES = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta']
  const base = () => NAMES.map((n, i) => ex({ id: `id-${i}`, store_code: String(i + 1), store_name: n }))
  const parsedAll = () => NAMES.map((n, i) => row({ store_code: String(i + 1), store_name: n }))

  it('does not close, or pair, a store recoded on the withheld tab (same name, new code)', () => {
    const existing = [...base(), ex({ id: 'mon', store_code: '1036', store_name: 'Monumento' })]
    // Another tab's leftover with the same name would otherwise grab the protected row.
    const parsed = [...parsedAll(), row({ store_code: '2000', store_name: 'Monumento' })]
    const plan = computeImportPlan(parsed, existing, { quarter: 'Sep 2026', heldOutKeys: ['1064|monumento'] })
    expect(plan.completeness.closuresPaused).toBe(false)
    expect(plan.closed).toHaveLength(0)
    expect(plan.changedClean).toHaveLength(0)
    expect(plan.newRows.map((n) => n.row.store_code)).toEqual(['2000'])
  })

  it('does not close, or pair, a store renamed on the withheld tab (same code, new name)', () => {
    const existing = [...base(), ex({ id: 'mon', store_code: '1036', store_name: 'Monumento' })]
    const parsed = [...parsedAll(), row({ store_code: '1036', store_name: 'Something Else' })]
    const plan = computeImportPlan(parsed, existing, { quarter: 'Sep 2026', heldOutKeys: ['1036|monumento renamed'] })
    expect(plan.closed).toHaveLength(0)
    expect(plan.changedClean).toHaveLength(0)
    expect(plan.newRows.map((n) => n.row.store_name)).toEqual(['Something Else'])
  })

  it('does not protect on an ambiguous name (two DB rows carry it)', () => {
    const existing = [
      ...base(),
      ex({ id: 'm1', store_code: '1036', store_name: 'Monumento' }),
      ex({ id: 'm2', store_code: '1037', store_name: 'Monumento' }),
    ]
    const plan = computeImportPlan(parsedAll(), existing, { quarter: 'Sep 2026', heldOutKeys: ['1064|monumento'] })
    expect(plan.closed.map((c) => c.id).sort()).toEqual(['m1', 'm2'])
  })

  it('does not protect on an ambiguous code (two DB rows carry it)', () => {
    const existing = [
      ...base(),
      ex({ id: 'c1', store_code: '1036', store_name: 'Mon One' }),
      ex({ id: 'c2', store_code: '1036', store_name: 'Mon Two' }),
    ]
    const plan = computeImportPlan(parsedAll(), existing, { quarter: 'Sep 2026', heldOutKeys: ['1036|mon three'] })
    expect(plan.closed.map((c) => c.id).sort()).toEqual(['c1', 'c2'])
  })

  it('still closes a store nothing in the held-out keys matches', () => {
    const existing = [...base(), ex({ id: 'mon', store_code: '1036', store_name: 'Monumento' })]
    const plan = computeImportPlan(parsedAll(), existing, { quarter: 'Sep 2026', heldOutKeys: ['1064|other place'] })
    expect(plan.closed.map((c) => c.id)).toEqual(['mon'])
  })
})

// #1884: "import as new store" escape hatch + reused-code hint.
describe('forced-new file rows (#1884)', () => {
  const OLD = '2026-01-01T00:00:00Z'
  const NAMES = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon']
  const base = () => NAMES.map((n, i) => ex({ id: `id-${i}`, store_code: String(i + 1), store_name: n }))
  const parsedBase = () => NAMES.map((n, i) => row({ store_code: String(i + 1), store_name: n }))

  it('reports how a fallback pairing was made (recode / rename)', () => {
    const recode = computeImportPlan(
      [row({ store_code: '1064', store_name: 'Monumento' })],
      [ex({ id: 'a', store_code: '1036', store_name: 'Monumento' })], { quarter: 'Sep 2026' },
    )
    expect(recode.changedClean[0]).toMatchObject({ pairedBy: 'recode', fileKey: '1064|monumento' })
    const rename = computeImportPlan(
      [row({ store_code: '1100', store_name: 'NSO Ascenda' })],
      [ex({ id: 'a', store_code: '1100', store_name: 'Ascenda' })], { quarter: 'Sep 2026' },
    )
    expect(rename.changedClean[0]).toMatchObject({ pairedBy: 'rename', fileKey: '1100|nso ascenda' })
    const exact = computeImportPlan([row({ rgm_name: 'Bob' })], [ex({})], { quarter: 'Sep 2026' })
    expect(exact.changedClean[0].pairedBy).toBeUndefined()
  })

  it('a forced recode pair becomes a new row; the old row is closed', () => {
    const plan = computeImportPlan(
      [...parsedBase(), row({ store_code: '1064', store_name: 'Monumento' })],
      [...base(), ex({ id: 'mon', store_code: '1036', store_name: 'Monumento' })],
      { quarter: 'Sep 2026', forceNewKeys: ['1064|monumento'] },
    )
    expect(plan.changedClean).toHaveLength(0)
    expect(plan.newRows).toHaveLength(1)
    expect(plan.newRows[0]).toMatchObject({ key: '1064|monumento', forcedNew: true })
    expect(plan.newRows[0].pairableWith).toMatchObject({ id: 'mon', store_code: '1036', store_name: 'Monumento' })
    expect(plan.closed.map((c) => c.id)).toEqual(['mon'])
  })

  it('a forced rename pair becomes a new row; the old row is closed', () => {
    const plan = computeImportPlan(
      [...parsedBase(), row({ store_code: '1100', store_name: 'NSO Ascenda' })],
      [...base(), ex({ id: 'asc', store_code: '1100', store_name: 'Ascenda' })],
      { quarter: 'Sep 2026', forceNewKeys: ['1100|nso ascenda'] },
    )
    expect(plan.changedClean).toHaveLength(0)
    expect(plan.newRows[0]).toMatchObject({ key: '1100|nso ascenda', forcedNew: true })
    expect(plan.closed.map((c) => c.id)).toEqual(['asc'])
    // The old row's code is reused by the new one, and this plan closes the old one.
    expect(plan.newRows[0].reusesCodeOf).toMatchObject({ id: 'asc', store_name: 'Ascenda', closedAlready: false, detachmentId: null })
  })

  it('a forced row whose old row is already closed leaves that row closed', () => {
    const plan = computeImportPlan(
      [row({ store_code: '1064', store_name: 'Monumento' })],
      [ex({ id: 'mon', store_code: '1036', store_name: 'Monumento', closed_at: OLD })],
      { quarter: 'Sep 2026', forceNewKeys: ['1064|monumento'] },
    )
    expect(plan.reopened).toHaveLength(0)
    expect(plan.newRows).toHaveLength(1)
    expect(plan.closed).toHaveLength(0)
  })

  it('an exact (code, name) match ignores forceNewKeys', () => {
    const plan = computeImportPlan([row({})], [ex({})], { quarter: 'Sep 2026', forceNewKeys: ['1|alpha'] })
    expect(plan.unchangedCount).toBe(1)
    expect(plan.newRows).toHaveLength(0)
  })

  it('ignores a forced key that names no file row', () => {
    const plan = computeImportPlan(
      [row({ store_code: '1064', store_name: 'Monumento' })],
      [ex({ id: 'mon', store_code: '1036', store_name: 'Monumento' })],
      { quarter: 'Sep 2026', forceNewKeys: ['9999|gone'] },
    )
    expect(plan.changedClean).toHaveLength(1)
    expect(plan.newRows).toHaveLength(0)
  })

  it('does not flag forcedNew on a plain new row', () => {
    const plan = computeImportPlan([row({ store_code: '9', store_name: 'New' })], [], { quarter: 'Sep 2026' })
    expect(plan.newRows[0].forcedNew).toBeUndefined()
  })
})

describe('reusesCodeOf (#1884)', () => {
  const OLD = '2026-01-01T00:00:00Z'
  it('points a new row at the closed row that held its code', () => {
    const plan = computeImportPlan(
      [row({ store_code: '1100', store_name: 'Brand New Branch' })],
      [ex({ id: 'old', store_code: '1100', store_name: 'Old Branch', closed_at: OLD, detachment_id: 'det-1' })],
      { quarter: 'Sep 2026' },
    )
    expect(plan.newRows[0].reusesCodeOf).toEqual({
      id: 'old', store_code: '1100', store_name: 'Old Branch', closedAlready: true, detachmentId: 'det-1',
    })
  })
  it('matches codes ignoring leading zeros', () => {
    const plan = computeImportPlan(
      [row({ store_code: '38', store_name: 'Brand New Branch' })],
      [ex({ id: 'old', store_code: '038', store_name: 'Old Branch', closed_at: OLD })],
      { quarter: 'Sep 2026' },
    )
    expect(plan.newRows[0].reusesCodeOf?.id).toBe('old')
  })
  it('points a new row at an open row this same plan closes', () => {
    const names = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon']
    const existing = [
      ...names.map((n, i) => ex({ id: `id-${i}`, store_code: String(i + 1), store_name: n })),
      ex({ id: 'gone', store_code: '700', store_name: 'Gone Branch', detachment_id: 'det-2' }),
    ]
    const parsed = [
      ...names.map((n, i) => row({ store_code: String(i + 1), store_name: n })),
      row({ store_code: '700', store_name: 'Fresh Branch' }),
      row({ store_code: '800', store_name: 'Fresh Two' }),
    ]
    // Forced so the rename pairing does not absorb it; the old row is closed by the plan.
    const plan = computeImportPlan(parsed, existing, { quarter: 'Sep 2026', forceNewKeys: ['700|fresh branch'] })
    const hit = plan.newRows.find((n) => n.row.store_code === '700')
    expect(hit?.reusesCodeOf).toEqual({
      id: 'gone', store_code: '700', store_name: 'Gone Branch', closedAlready: false, detachmentId: 'det-2',
    })
    expect(plan.newRows.find((n) => n.row.store_code === '800')?.reusesCodeOf).toBeUndefined()
  })
  it('is absent when the only holder of the code is still open and kept', () => {
    const plan = computeImportPlan(
      [row({ store_code: '1', store_name: 'Alpha' }), row({ store_code: '1', store_name: 'Other' })],
      [ex({ id: 'a' })], { quarter: 'Sep 2026' },
    )
    expect(plan.newRows).toHaveLength(1)
    expect(plan.newRows[0].reusesCodeOf).toBeUndefined()
  })
})
