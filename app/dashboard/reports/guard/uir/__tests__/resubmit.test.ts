// app/dashboard/reports/guard/uir/__tests__/resubmit.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

type Call = { patch: Record<string, unknown>; eqs: [string, unknown][]; isNulls: string[] }
let calls: Call[] = []
let updateRows: Record<string, unknown>[] = []
let reads: (Record<string, unknown> | null)[] = []
let deletedRow = false

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/auth-link', () => ({ aliasMatchOr: vi.fn() }))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'g1' }), requireUser: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      update: (patch: Record<string, unknown>) => {
        const call: Call = { patch, eqs: [], isNulls: [] }
        calls.push(call)
        const chain = {
          eq: (c: string, v: unknown) => { call.eqs.push([c, v]); return chain },
          is: (c: string, v: unknown) => { if (v === null) call.isNulls.push(c); return chain },
          // A soft-deleted row matches only a write that did NOT filter on deleted_at (PostgREST would not return it otherwise).
          select: async () => ({ data: call.isNulls.includes('deleted_at') && deletedRow ? [] : updateRows, error: null }),
        }
        return chain
      },
      select: () => {
        const chain = {
          eq: () => chain,
          is: () => chain,
          maybeSingle: async () => ({ data: reads.shift() ?? null, error: null }),
        }
        return chain
      },
    }),
  }),
}))

import { resubmitGuardUIR } from '../actions'

function fd(e: Record<string, string>) { const f = new FormData(); for (const [k, v] of Object.entries(e)) f.set(k, v); return f }
const FORM = { risk_category: 'green', incident_type: 'Other' }

const EXISTING = { id: 'u1', review_status: 'for_revision', submitted_by: 'g1', revision_count: 0 }
beforeEach(() => {
  calls = []
  deletedRow = false
  // 1st read = the action's ownership check; 2nd = explainZeroRowUpdate's rev read.
  reads = [EXISTING, { narrative_rev: 3, deleted_at: null }]
  updateRows = [{ id: 'u1', narrative_rev: 3, who_text: null, what_text: 'revised', where_text: null, why_text: null, how_text: null, actions_taken: null }]
})

describe('resubmitGuardUIR', () => {
  it('keeps the status transition and filters on the rev when narrative changed', async () => {
    const r = await resubmitGuardUIR('u1', {}, fd({ ...FORM, __narrative_rev: '2', what_text: 'revised', __base_what_text: 'first' }))
    expect(r).toMatchObject({ success: true, narrativeRev: 3, narrative: { what_text: 'revised' } })
    expect(calls[0].patch.review_status).toBe('pending')
    expect(calls[0].eqs).toContainEqual(['narrative_rev', 2])
  })
  it('supervisor edited meanwhile ⇒ guard sees the reload message', async () => {
    updateRows = []
    reads = [EXISTING, { narrative_rev: 7, deleted_at: null }]   // the supervisor moved it to rev 7
    const r = await resubmitGuardUIR('u1', {}, fd({ ...FORM, __narrative_rev: '2', what_text: 'revised', __base_what_text: 'first' }))
    expect(r.error).toMatch(/supervisor updated this report/)
  })
  // MUTATION (3d-2, #1635): drop .is('deleted_at', null) from the resubmit UPDATE -> the resubmission lands on the deleted report and returns success, red.
  it('report soft-deleted after the ownership check ⇒ the UPDATE filters deleted_at and the guard is told it no longer exists, never success', async () => {
    deletedRow = true
    reads = [EXISTING, { narrative_rev: 2, deleted_at: '2026-11-03T00:00:00Z' }]
    const r = await resubmitGuardUIR('u1', {}, fd({ ...FORM, __narrative_rev: '2', what_text: 'revised', __base_what_text: 'first' }))
    expect(calls[0].isNulls).toContain('deleted_at')
    expect(r).toEqual({ error: 'This report no longer exists.' })
  })
})
