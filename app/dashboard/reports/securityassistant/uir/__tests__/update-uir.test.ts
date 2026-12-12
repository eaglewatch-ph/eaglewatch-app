// app/dashboard/reports/securityassistant/uir/__tests__/update-uir.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

const assertCanEditUir = vi.hoisted(() => vi.fn())
type Call = { patch: Record<string, unknown>; eqs: [string, unknown][]; isNulls: string[] }
let calls: Call[] = []
let updateRows: Record<string, unknown>[] = []
let readRow: Record<string, unknown> | null = null

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/reports/edit-gates', () => ({ assertCanEditUir }))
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
          select: async () => ({ data: call.isNulls.includes('deleted_at') && readRow?.deleted_at ? [] : updateRows, error: null }),
        }
        return chain
      },
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: readRow, error: null }) }) }),
    }),
  }),
}))

import { updateUir } from '../actions'

function fd(e: Record<string, string>) { const f = new FormData(); for (const [k, v] of Object.entries(e)) f.set(k, v); return f }

beforeEach(() => {
  vi.clearAllMocks()
  calls = []
  updateRows = [{ id: 'u1', narrative_rev: 4, who_text: 'Juan', what_text: 'new', where_text: null, why_text: null, how_text: 'kept', actions_taken: null }]
  readRow = { narrative_rev: 4, deleted_at: null }
  assertCanEditUir.mockResolvedValue({ ok: true, access: { isAdmin: false }, row: { store_id: null, detachment_id: 'd', review_status: 'pending', narrative_rev: 3 } })
})

describe('updateUir', () => {
  it('narrative change: writes only changed fields, filters on the rev, returns the new rev', async () => {
    const r = await updateUir('u1', {}, fd({ __narrative_rev: '3', what_text: 'new', __base_what_text: 'old', who_text: 'Juan', __base_who_text: 'Juan', reviewer_notes: 'n' }))
    expect(r).toMatchObject({ success: true, narrativeRev: 4 })
    expect(calls[0].patch.what_text).toBe('new')
    expect('who_text' in calls[0].patch).toBe(false)
    expect(calls[0].eqs).toContainEqual(['narrative_rev', 3])
  })
  it('notes-only save from a stale tab: no narrative columns, no rev filter', async () => {
    await updateUir('u1', {}, fd({ __narrative_rev: '0', what_text: 'old', __base_what_text: 'old', reviewer_notes: 'only notes' }))
    expect('what_text' in calls[0].patch).toBe(false)
    expect(calls[0].eqs.some(([c]) => c === 'narrative_rev')).toBe(false)
    expect(calls[0].patch.reviewer_notes).toBe('only notes')
  })
  it('stacked editor (no HOW / email controls) never writes how_text or email_recipients', async () => {
    await updateUir('u1', {}, fd({ __narrative_rev: '3', who_text: 'x', __base_who_text: 'y', when_text: '2026-01-01T10:00' }))
    expect('how_text' in calls[0].patch).toBe(false)
    expect('email_recipients' in calls[0].patch).toBe(false)
  })
  it('zero rows because the rev moved ⇒ conflict message, not success', async () => {
    updateRows = []
    readRow = { narrative_rev: 9, deleted_at: null }
    const r = await updateUir('u1', {}, fd({ __narrative_rev: '3', what_text: 'b', __base_what_text: 'a' }))
    expect(r.error).toMatch(/changed since you opened/)
  })
  // MUTATION (3d-2, #1635): drop .is('deleted_at', null) from the narrative-save UPDATE -> the save lands on the deleted row and returns success, red.
  it('soft-deleted report ⇒ the UPDATE filters deleted_at and the save says it no longer exists, never success', async () => {
    readRow = { narrative_rev: 3, deleted_at: '2026-11-03T00:00:00Z' }
    const r = await updateUir('u1', {}, fd({ __narrative_rev: '3', what_text: 'new', __base_what_text: 'old' }))
    expect(calls[0].isNulls).toContain('deleted_at')
    expect(r).toEqual({ error: 'This report no longer exists.' })
  })
  it('missing base ⇒ out-of-date error and no UPDATE', async () => {
    const r = await updateUir('u1', {}, fd({ __narrative_rev: '3', what_text: 'b' }))
    expect(r.error).toMatch(/out of date/)
    expect(calls).toHaveLength(0)
  })
  it('gate denial short-circuits', async () => {
    assertCanEditUir.mockResolvedValue({ ok: false, error: 'Access denied for this UIR.' })
    expect(await updateUir('u1', {}, fd({}))).toEqual({ error: 'Access denied for this UIR.' })
    expect(calls).toHaveLength(0)
  })
})
