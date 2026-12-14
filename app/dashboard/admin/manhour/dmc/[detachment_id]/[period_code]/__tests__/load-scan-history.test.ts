import { describe, it, expect } from 'vitest'
import { loadScanHistory } from '../load-scan-history'

/** Table-keyed fake: every chain method returns the same thenable; `.range(a, b)` returns only that window and a read with no range gets at
 *  most 1000 rows, like PostgREST's response cap; `errors[table]` resolves `{ error }`. */
function fakeSupabase(tables: Record<string, unknown[]>, errors: Record<string, string> = {}, calls: Record<string, [string, unknown[]][]> = {}) {
  return {
    from: (table: string) => {
      const b: Record<string, unknown> = {}
      let window: [number, number] = [0, 999]
      for (const m of ['select', 'eq', 'not', 'order', 'in']) b[m] = (...a: unknown[]) => { (calls[table] ??= []).push([m, a]); return b }
      b.range = (...a: unknown[]) => { (calls[table] ??= []).push(['range', a]); window = [a[0] as number, a[1] as number]; return b }
      b.then = (resolve: (v: unknown) => void) =>
        resolve(errors[table]
          ? { data: null, error: { message: errors[table] } }
          : { data: (tables[table] ?? []).slice(window[0], Math.min(window[1], window[0] + 999) + 1), error: null })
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

  // Failure caught: past PostgREST's 1000-row cap the voided sheets are cut short, and the copies of the cut sheets never reach the scans query.
  it('reads every redone sheet of a store with more than 1000 redos', async () => {
    const voided = Array.from({ length: 1001 }, (_, i) => ({ id: `doc-${String(i).padStart(4, '0')}`, period_type: 'payroll', voided_at: '2027-01-10T02:00:00Z' }))
    const calls: Record<string, [string, unknown[]][]> = {}
    const out = await loadScanHistory(fakeSupabase({ dmc_documents: voided }, {}, calls), ARGS)
    expect(out.voidedSheets).toHaveLength(1001)
    const asked = calls.dmc_signed_scans.filter(([m]) => m === 'in').flatMap(([, a]) => a[1] as string[])
    expect(asked).toContain('doc-1000')
  })
})
