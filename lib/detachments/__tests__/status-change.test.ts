import { describe, it, expect, vi } from 'vitest'
import { setDetachmentStatus, saveDetachmentLifecycle, undoDetachmentStatusBatch, summarizeUndo, undoSkipKinds, type UndoRow } from '../status-change'
import { TERMINATION_COPY as C } from '../termination'

const B = '1b4e28ba-2fa1-11d2-883f-0016d3cca427'
const db = (data: unknown, error: { code?: string; message?: string } | null = null) => ({ rpc: vi.fn(async () => ({ data, error })) })

describe('setDetachmentStatus', () => {
  it('sends named args incl. reopen and returns counts', async () => {
    const s = db([{ batch_id: B, changed: 2, unchanged: 1, stale: 0 }])
    const r = await setDetachmentStatus(s, { ids: ['a', 'b', 'c'], status: 'operational', reopen: { kind: 'reopened', on: '2026-10-01' } })
    expect(s.rpc).toHaveBeenCalledWith('set_detachment_status', {
      p_ids: ['a', 'b', 'c'], p_status: 'operational', p_end_date: null,
      p_reopen: 'reopened', p_reopened_on: '2026-10-01', p_expected_status: null,
    })
    expect(r).toEqual({ ok: true, batchId: B, changed: 2, unchanged: 1, stale: 0 })
  })
  it('maps DB errors to copy', async () => {
    const r = await setDetachmentStatus(db(null, { code: '23514', message: C.needDate }), { ids: ['a'], status: 'terminated' })
    expect(r).toEqual({ ok: false, error: C.needDate })
  })
})

describe('saveDetachmentLifecycle', () => {
  it('passes the expected triple and returns the outcome', async () => {
    const s = db([{ batch_id: null, outcome: 'stale' }])
    const r = await saveDetachmentLifecycle(s, { id: 'a', status: 'terminated', startDate: null, endDate: '2026-09-01',
      expected: { status: 'operational', startDate: null, endDate: null } })
    expect(s.rpc).toHaveBeenCalledWith('save_detachment_lifecycle', {
      p_id: 'a', p_status: 'terminated', p_start_date: null, p_end_date: '2026-09-01', p_reopen: null, p_reopened_on: null,
      p_expected_status: 'operational', p_expected_start_date: null, p_expected_end_date: null,
    })
    expect(r).toEqual({ ok: true, batchId: null, outcome: 'stale' })
  })
})

describe('undoDetachmentStatusBatch + summarizeUndo', () => {
  it('reads the one aggregate row (counts are authoritative, details are per store)', async () => {
    const r = await undoDetachmentStatusBatch(db([{ restored: 1500, skipped: 1, details: [{ detachment_id: 'b', restored: false, reason: 'changed since' }] }]), B)
    expect(r).toEqual({ ok: true, restored: 1500, skipped: 1, rows: [{ detachmentId: 'b', restored: false, reason: 'changed since' }] })
  })
  it('summarizes all / partial / none', () => {
    expect(summarizeUndo({ restored: 1, skipped: 0 }).message).toBe('Undone — 1 store restored.')
    expect(summarizeUndo({ restored: 1, skipped: 1 })).toEqual({ restored: 1, skipped: 1, message: '1 store restored, 1 skipped (changed since).' })
    expect(summarizeUndo({ restored: 0, skipped: 1 }).message).toBe('Nothing was undone — the store changed since.')
  })

  const skip = (reason: string) => ({ detachmentId: 'x', restored: false, reason })
  const ok = { detachmentId: 'y', restored: true, reason: null }
  it('keeps "(changed since)" when every skip is a changed-since kind (changed / deleted / start date moved)', () => {
    expect(summarizeUndo({ restored: 2, skipped: 3, rows: [ok, skip('changed since'), skip('store no longer exists'), skip('start date now after that termination date')] }).message)
      .toBe('2 stores restored, 3 skipped (changed since).')
    expect(summarizeUndo({ restored: 0, skipped: 2, rows: [skip('changed since'), skip('changed since')] }).message)
      .toBe('Nothing was undone — the stores changed since.')
  })
  it("words a 'not visible' skip honestly, alone or mixed with changed-since", () => {
    expect(summarizeUndo({ restored: 1, skipped: 1, rows: [ok, skip('not visible')] }).message)
      .toBe('1 store restored, 1 skipped (no longer visible to you).')
    expect(summarizeUndo({ restored: 1, skipped: 2, rows: [ok, skip('not visible'), skip('changed since')] }).message)
      .toBe('1 store restored, 2 skipped (changed since or no longer visible to you).')
  })
  it('restored === 0 with a non-changed-since skip does not claim "changed since"', () => {
    expect(summarizeUndo({ restored: 0, skipped: 1, rows: [skip('not visible')] }).message)
      .toBe('Nothing was undone — 1 skipped (no longer visible to you).')
    expect(summarizeUndo({ restored: 0, skipped: 2, rows: [skip('not visible'), skip('changed since')] }).message)
      .toBe('Nothing was undone — 2 skipped (changed since or no longer visible to you).')
  })
  it("names a first-date skip, and falls back to a neutral phrase for an unknown reason (never claims 'changed since')", () => {
    expect(summarizeUndo({ restored: 1, skipped: 1, rows: [ok, skip("a first termination date can't be undone — correct it instead")] }).message)
      .toBe("1 store restored, 1 skipped (a first termination date can't be undone).")
    expect(summarizeUndo({ restored: 1, skipped: 1, rows: [ok, skip('something new')] }).message)
      .toBe("1 store restored, 1 skipped (couldn't be restored).")
    expect(summarizeUndo({ restored: 1, skipped: 3, rows: [ok, skip('changed since'), skip('not visible'), skip("a first termination date can't be undone — correct it instead")] }).message)
      .toBe("1 store restored, 3 skipped (changed since, no longer visible to you or a first termination date can't be undone).")
  })
  it('rows omitted, or naming no skipped store, keep the old "(changed since)" wording', () => {
    expect(summarizeUndo({ restored: 1, skipped: 1, rows: [] }).message).toBe('1 store restored, 1 skipped (changed since).')
    expect(summarizeUndo({ restored: 1, skipped: 1, rows: [ok] }).message).toBe('1 store restored, 1 skipped (changed since).')
  })
})

describe("undoSkipKinds (codes for callers to branch on, never the display phrase)", () => {
  const skipped = (reason: string | null): UndoRow => ({ detachmentId: "a", restored: false, reason })
  it("maps each reason the undo RPC emits to a code", () => {
    expect(undoSkipKinds([skipped("not visible")])).toEqual(new Set(["hidden"]))
    expect(undoSkipKinds([skipped("store no longer exists")])).toEqual(new Set(["changed"]))
    expect(undoSkipKinds([skipped("changed since")])).toEqual(new Set(["changed"]))
    expect(undoSkipKinds([skipped("start date now after that termination date")])).toEqual(new Set(["changed"]))
    expect(undoSkipKinds([skipped("a first termination date can't be undone — correct it instead")])).toEqual(new Set(["first-date"]))
  })
  it("sends an unknown or missing reason to other", () => {
    expect(undoSkipKinds([skipped("something new")])).toEqual(new Set(["other"]))
    expect(undoSkipKinds([skipped(null)])).toEqual(new Set(["other"]))
  })
  it("ignores restored rows and returns an empty set for none", () => {
    expect(undoSkipKinds([{ detachmentId: "a", restored: true, reason: null }, skipped("not visible")])).toEqual(new Set(["hidden"]))
    expect(undoSkipKinds([])).toEqual(new Set())
    expect(undoSkipKinds(undefined)).toEqual(new Set())
  })
})
