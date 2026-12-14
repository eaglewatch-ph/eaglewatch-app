import { describe, it, expect } from 'vitest'
import { loadScanHistory } from '../load-scan-history'

/** Table-keyed fake: every chain method returns the same thenable (a short page ends fetchAllRows); `errors[table]` resolves `{ error }`. */
function fakeSupabase(tables: Record<string, unknown[]>, errors: Record<string, string> = {}, calls: Record<string, [string, unknown[]][]> = {}) {
  return {
    from: (table: string) => {
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'not', 'order', 'in', 'range']) b[m] = (...a: unknown[]) => { (calls[table] ??= []).push([m, a]); return b }
      b.then = (resolve: (v: unknown) => void) =>
        resolve(errors[table] ? { data: null, error: { message: errors[table] } } : { data: tables[table] ?? [], error: null })
      return b
    },
  }
}

const ARGS = { detachmentId: 'd1', periodCode: '2027-01-A', liveSheetIds: ['doc-live'] }

describe('loadScanHistory', () => {
  // Failure caught: dropping the redone sheets' ids from the scans query hides their signed copies again.
  it('asks for the signed copies of a redone sheet as well as the live one', async () => {
    const calls: Record<string, [string, unknown[]][]> = {}
    const sb = fakeSupabase({
      dmc_documents: [{ id: 'doc-old', period_type: 'payroll', voided_at: '2027-01-10T02:00:00Z' }],
      dmc_signed_scans: [{ id: 's1', document_id: 'doc-old', path: 'a/old.pdf' }],
    }, {}, calls)
    const out = await loadScanHistory(sb, ARGS)
    const inCall = calls.dmc_signed_scans.find(([m]) => m === 'in')!
    expect(inCall[1]).toEqual(['document_id', ['doc-live', 'doc-old']])
    expect(out).toMatchObject({ failed: false, voidedSheets: [{ id: 'doc-old' }], scans: [{ id: 's1' }] })
  })

  // Failure caught: an error reading the redone sheets leaves a silently shorter history instead of the "couldn't load" state.
  it('reports a read error on the redone sheets', async () => {
    const out = await loadScanHistory(fakeSupabase({}, { dmc_documents: 'boom' }), ARGS)
    expect(out.failed).toBe(true)
  })
})
