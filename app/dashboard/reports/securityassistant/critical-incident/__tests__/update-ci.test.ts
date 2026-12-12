// app/dashboard/reports/securityassistant/critical-incident/__tests__/update-ci.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

const assertCanEditCi = vi.hoisted(() => vi.fn())
type Call = { patch: Record<string, unknown>; eqs: [string, unknown][]; isNulls: string[] }
let calls: Call[] = []
let updateRows: Record<string, unknown>[] = []
let readRow: Record<string, unknown> | null = null

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/reports/edit-gates', () => ({ assertCanEditCi }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    storage: { from: () => ({ upload: async () => ({ error: null }) }) },
    from: () => ({
      update: (patch: Record<string, unknown>) => {
        const call: Call = { patch, eqs: [], isNulls: [] }
        calls.push(call)
        const chain = {
          eq: (c: string, v: unknown) => { call.eqs.push([c, v]); return chain },
          is: (c: string, v: unknown) => { if (v === null) call.isNulls.push(c); return chain },
          // A soft-deleted row matches only a write that did NOT filter on deleted_at (PostgREST would not return it otherwise).
          select: async () => ({ data: call.isNulls.includes('deleted_at') && readRow?.deleted_at ? [] : updateRows, error: null }),
        }
        return chain
      },
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: readRow, error: null }) }) }),
    }),
  }),
}))

import { updateSACriticalIncident } from '../actions'

function fd(e: Record<string, string>) { const f = new FormData(); for (const [k, v] of Object.entries(e)) f.set(k, v); return f }
const BASE_FORM = { incident_date: '2026-09-01T10:00', risk_category: 'red' }

beforeEach(() => {
  vi.clearAllMocks()
  calls = []
  updateRows = [{ id: 'c1', narrative_rev: 6, what_text: 'fixed' }]
  readRow = { narrative_rev: 6, deleted_at: null }
  assertCanEditCi.mockResolvedValue({ ok: true, userId: 'u', isAdmin: true, row: { submitted_by: 'u', assigned_to: null, photo_urls: [], video_urls: null, cctv_form_url: null, status: 'resolved', narrative_rev: 5 } })
})

describe('updateSACriticalIncident', () => {
  it('narrative change: rev filter + only changed narrative column', async () => {
    const r = await updateSACriticalIncident('c1', {}, fd({ ...BASE_FORM, __narrative_rev: '5', what_text: 'fixed', __base_what_text: 'broken', who_text: 'a', __base_who_text: 'a' }))
    expect(r).toMatchObject({ success: true, narrativeRev: 6 })
    expect(calls[0].eqs).toContainEqual(['narrative_rev', 5])
    expect(calls[0].patch.what_text).toBe('fixed')
    expect('who_text' in calls[0].patch).toBe(false)
  })
  it('CCTV / rating-only edit: no rev filter, no narrative columns', async () => {
    await updateSACriticalIncident('c1', {}, fd({ ...BASE_FORM, __narrative_rev: '0', what_text: 'same', __base_what_text: 'same', criticality_rating: '7', cctv_requested: 'on' }))
    expect(calls[0].eqs.some(([c]) => c === 'narrative_rev')).toBe(false)
    expect(calls[0].patch.criticality_rating).toBe(7)
    expect('what_text' in calls[0].patch).toBe(false)
  })
  it('stale rev ⇒ whole save refused with the conflict message', async () => {
    updateRows = []
    readRow = { narrative_rev: 8, deleted_at: null }
    const r = await updateSACriticalIncident('c1', {}, fd({ ...BASE_FORM, __narrative_rev: '5', what_text: 'b', __base_what_text: 'a', criticality_rating: '9' }))
    expect(r.error).toMatch(/changed since you opened/)
  })
  // MUTATION (3d-2, #1635): drop .is('deleted_at', null) from the narrative-save UPDATE -> the save lands on the deleted incident and returns success, red.
  it('soft-deleted incident ⇒ the UPDATE filters deleted_at and the save says it no longer exists, never success', async () => {
    readRow = { narrative_rev: 5, deleted_at: '2026-11-03T00:00:00Z' }
    const r = await updateSACriticalIncident('c1', {}, fd({ ...BASE_FORM, __narrative_rev: '5', what_text: 'b', __base_what_text: 'a' }))
    expect(calls[0].isNulls).toContain('deleted_at')
    expect(r).toEqual({ error: 'This report no longer exists.' })
  })
  it('gate denial short-circuits', async () => {
    assertCanEditCi.mockResolvedValue({ ok: false, error: 'You do not have permission to edit this incident.' })
    expect(await updateSACriticalIncident('c1', {}, fd(BASE_FORM))).toEqual({ error: 'You do not have permission to edit this incident.' })
  })
})
