// lib/mcdo-stores/import/contact-changes.test.ts
import { describe, it, expect } from 'vitest'
import { collectContactChanges } from '@/lib/mcdo-stores/import/contact-changes'
import type { ImportPlan, ChangedRow, ReopenedRow, NormalizedStoreRow, FieldChange } from '@/lib/mcdo-stores/import/types'

function row(code: string, name: string): NormalizedStoreRow {
  return { store_code: code, store_name: name, region: null, pc: null, om_name: null, om_phone: null, om_email: null, oc_name: null, oc_phone: null, oc_email: null, rgm_name: null, rgm_contact: null, rgm_email: null }
}
function changed(id: string, code: string, name: string, changes: FieldChange[], key = `${code}|${name.toLowerCase()}`): ChangedRow {
  return { key, id, row: row(code, name), changes, reopen: false }
}
function emptyPlan(over: Partial<ImportPlan>): ImportPlan {
  return {
    quarter: 'Q', newRows: [], changedClean: [], changedConflict: [], reopened: [], closed: [],
    unchangedCount: 0, warnings: [], completeness: { parsedPresent: 0, currentActive: 0, closuresPaused: false, closeConfirmRequired: false },
    columnBlanking: [], blanksApplied: [], layoutSuspectSheets: [],
    ...over,
  }
}

describe('collectContactChanges', () => {
  it('keeps only contact-field changes and groups by detachment', () => {
    const plan = emptyPlan({
      changedClean: [
        changed('s1', 'A1', 'Store One', [{ field: 'rgm_name', from: 'Old', to: 'New' }, { field: 'region', from: 'R1', to: 'R2' }]),
        changed('s2', 'A2', 'Store Two', [{ field: 'region', from: 'R1', to: 'R2' }]),
      ],
    })
    const map = new Map<string, string | null>([['s1', 'det1'], ['s2', 'det1']])
    const out = collectContactChanges(plan, [], map)
    expect(out).toHaveLength(1)
    expect(out[0].detachmentId).toBe('det1')
    expect(out[0].stores).toHaveLength(1)
    expect(out[0].stores[0].changes.map((c) => c.field)).toEqual(['rgm_name'])
  })
  it('drops unlinked stores (no detachment → no SA)', () => {
    const plan = emptyPlan({ changedClean: [changed('s1', 'A1', 'Store One', [{ field: 'om_phone', from: '1', to: '2' }])] })
    expect(collectContactChanges(plan, [], new Map([['s1', null]]))).toHaveLength(0)
  })
  it('includes conflicts only when take-file applied', () => {
    const c = changed('s1', 'A1', 'Store One', [{ field: 'rgm_email', from: 'a@x', to: 'b@x' }], 'A1|store one')
    const plan = emptyPlan({ changedConflict: [c] })
    const map = new Map<string, string | null>([['s1', 'det1']])
    expect(collectContactChanges(plan, [{ key: 'A1|store one', take: 'mine' }], map)).toHaveLength(0)
    expect(collectContactChanges(plan, [{ key: 'A1|store one', take: 'file' }], map)).toHaveLength(1)
  })
  it('includes reopened rows with contact changes', () => {
    const r: ReopenedRow = { key: 'A1|s', id: 's1', row: row('A1', 'S'), changes: [{ field: 'oc_name', from: 'X', to: 'Y' }] }
    const plan = emptyPlan({ reopened: [r] })
    expect(collectContactChanges(plan, [], new Map([['s1', 'det1']]))).toHaveLength(1)
  })
})
