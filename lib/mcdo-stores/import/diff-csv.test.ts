import { describe, it, expect } from 'vitest'
import { buildDiffCsv } from './diff-csv'
import { computeImportPlan } from './diff'
import type { ImportPlan, NormalizedStoreRow, ExistingStore } from './types'

function row(code: string, name: string, extra: Partial<NormalizedStoreRow> = {}): NormalizedStoreRow {
  return {
    store_code: code, store_name: name, region: null, pc: null,
    om_name: null, om_phone: null, om_email: null,
    oc_name: null, oc_phone: null, oc_email: null,
    rgm_name: null, rgm_contact: null, rgm_email: null, ...extra,
  }
}

const plan: ImportPlan = {
  quarter: 'May 2026',
  newRows: [{ key: 'k1', row: row('999', 'Mcdo Newtown') }],
  changedClean: [{
    key: 'k2', id: 'id2', row: row('836', 'Apalit, Paligui'), reopen: false,
    changes: [
      { field: 'rgm_name', from: 'Juan', to: 'Pedro' },
      { field: 'rgm_contact', from: '0917', to: '0918' },
    ],
  }],
  changedConflict: [{
    key: 'k3', id: 'id3', row: row('288', 'Edsa'), reopen: false,
    changes: [{ field: 'rgm_email', from: 'a@x', to: 'b@y' }],
  }],
  reopened: [{
    key: 'k4', id: 'id4', row: row('500', 'Mcdo Reborn'),
    changes: [{ field: 'region', from: 'NORTH', to: 'SOUTH' }],
  }],
  closed: [{ key: 'k5', id: 'id5', store_code: '400', store_name: 'Mcdo Gone' }],
  unchangedCount: 7,
  warnings: [],
  completeness: { parsedPresent: 5, currentActive: 12, closuresPaused: false, closeConfirmRequired: false },
  columnBlanking: [],
  blanksApplied: [],
  layoutSuspectSheets: [],
}

describe('buildDiffCsv', () => {
  const csv = buildDiffCsv(plan)
  const lines = csv.trim().split('\n')

  it('emits a header + one row per affected store, excluding unchanged', () => {
    expect(lines[0]).toBe('store_code,store_name,bucket,changed_fields,details')
    expect(lines).toHaveLength(1 + 5)
  })
  it('tags each bucket and renders from → to details with field labels', () => {
    expect(lines).toContain('999,Mcdo Newtown,new,,')
    expect(csv).toContain('RGM name: Juan → Pedro; RGM contact: 0917 → 0918')
    expect(csv).toContain('288,Edsa,conflict,RGM email,RGM email: a@x → b@y')
    expect(csv).toContain('400,Mcdo Gone,closed,,')
  })
  it('quotes values containing commas', () => {
    expect(csv).toContain('"Apalit, Paligui"')
  })
})

// Column-blanking rows are built from a real plan, so the CSV cannot drift from
// what the diff actually decided. Named frow/ex to avoid clashing with the
// literal-plan `row` helper above.
describe('buildDiffCsv column blanking', () => {
  const frow = (o: Partial<NormalizedStoreRow>): NormalizedStoreRow => ({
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

  it('reports a blanked column as its own row rather than dropping it', () => {
    const plan = computeImportPlan(
      [frow({ oc_email: null })],
      [ex({ oc_email: 'x+synthetic@ph.mcd.com' })],
      { quarter: 'Aug 2026', absentFields: ['oc_email'], presenceBasis: 'header' },
    )
    const csv = buildDiffCsv(plan)
    expect(csv).toContain('column-missing')
    expect(csv).toContain('OC email')
    expect(csv).toMatch(/1 of 1 stores kept/)
  })

  it('reports a withheld tab as its own row', () => {
    const plan = computeImportPlan([frow({})], [ex({})], {
      quarter: 'Aug 2026',
      layoutSuspectSheets: [{ sheet: 'RRO NORTH - PC AYA', storeCount: 6, checked: 6, malformed: 6 }],
    })
    const csv = buildDiffCsv(plan)
    expect(csv).toContain('tab-skipped')
    expect(csv).toContain('RRO NORTH - PC AYA')
    expect(csv).toMatch(/6 stores skipped/)
  })

  it('marks an opted-in partial blank as applied', () => {
    const plan = computeImportPlan(
      [frow({ oc_email: null })],
      [ex({ oc_email: 'x+synthetic@ph.mcd.com' })],
      { quarter: 'Aug 2026', applyBlanks: ['oc_email'] },
    )
    expect(buildDiffCsv(plan)).toContain('applied (cleared)')
  })
})

describe('recoded stores', () => {
  it('lists the code change in the changed row', () => {
    const p = computeImportPlan(
      [row('1064', 'Store 078')],
      [{
        id: 'a', store_code: '1036', store_name: 'Store 078', region: null, pc: null,
        om_name: null, om_phone: null, om_email: null, oc_name: null, oc_phone: null, oc_email: null,
        rgm_name: null, rgm_contact: null, rgm_email: null, manually_edited: false, closed_at: null,
      } as ExistingStore],
      { quarter: 'Sep 2026' },
    )
    const csv = buildDiffCsv(p)
    expect(csv).toContain('1064,Store 078,changed,Store code,Store code: 1036 → 1064')
  })
})
