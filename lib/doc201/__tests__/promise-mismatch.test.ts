import { describe, it, expect, vi } from 'vitest'
vi.mock('server-only', () => ({}))
import { loadMismatchContext } from '../promise-mismatch'
import { mismatchPromptText } from '../promise-lanes'

function client(tables: Record<string, any[]>) {
  return { from: (t: string) => {
    let rows = tables[t] ?? []
    const q: any = { select: () => q, in: (c: string, v: unknown[]) => { rows = rows.filter((r) => v.includes(r[c])); return q }, then: (res: any) => res({ data: rows, error: null }) }
    return q
  } }
}

describe('mismatch prompt', () => {
  it('reads like the plan: promise from the renewal submitted 6 Nov (expiry 1 May 2027); record now says 1 Jun 2027', () => {
    expect(mismatchPromptText({ submittedAt: '2026-11-06T02:00:00Z', promisedExpiry: '2027-05-01', recordExpiry: '2027-06-01' }))
      .toBe('Due date from the renewal submitted Nov 6, 2026 (expiry May 1, 2027); record now says Jun 1, 2027')
  })
  it('loads the submission via the carried source row (HR-corrected expiry wins), or via the promise id', async () => {
    const c = client({
      doc201_hard_copy_receipts: [
        { id: 20, promise_id: 'p1', carried_from_id: 10 }, { id: 21, promise_id: 'p2', carried_from_id: null },
        { id: 10, for_submission_id: 's1' },
      ],
      doc201_renewal_submissions: [
        { id: 's1', submitted_at: '2026-11-06T02:00:00Z', proposed_expiry: '2027-05-01', approved_expiry: '2027-05-15', hard_copy_promise_id: null },
        { id: 's2', submitted_at: '2026-11-07T02:00:00Z', proposed_expiry: '2027-08-01', approved_expiry: null, hard_copy_promise_id: 'p2' },
      ],
    })
    const m = await loadMismatchContext(c, [20, 21])
    expect(m.get(20)).toEqual({ ledgerId: 20, submittedAt: '2026-11-06T02:00:00Z', promisedExpiry: '2027-05-15' })
    expect(m.get(21)).toEqual({ ledgerId: 21, submittedAt: '2026-11-07T02:00:00Z', promisedExpiry: '2027-08-01' })
    expect((await loadMismatchContext(c, [])).size).toBe(0)
  })
})
