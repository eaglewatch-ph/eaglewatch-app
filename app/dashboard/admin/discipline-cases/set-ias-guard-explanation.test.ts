import { describe, it, expect, vi, beforeEach } from 'vitest'

const rpc = vi.fn()
const updates: Array<Record<string, unknown>> = []
let existing: string | null = null
vi.mock('@/lib/admin-rbac/access', () => ({ requireDisciplineEditor: async () => ({ ok: true, access: { userId: 'u-me' } }) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}), AUDIT_ACTIONS: { ias: { attachExplanation: 'x' } } }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc,
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: 'i1', voided_at: null, guard_explanation_url: existing } }) }) }),
      update: (u: Record<string, unknown>) => { updates.push(u); return { eq: async () => ({ error: null }) } },
    }),
  }),
}))
import { setIasGuardExplanation } from './actions'

beforeEach(() => { rpc.mockReset(); updates.length = 0; existing = null })

describe('setIasGuardExplanation (admin client: applies the ownership rule itself)', () => {
  it('a foreign / unowned reference is refused and nothing is written', async () => {
    rpc.mockResolvedValue({ data: false, error: null })
    const r = await setIasGuardExplanation({ iasId: 'i1', url: 'movement-documents/ias/someone-else/x.pdf' })
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/not uploaded by you/i) })
    expect(updates).toEqual([])
    expect(rpc).toHaveBeenCalledWith('movement_document_ref_owned_by', { p_ref: 'movement-documents/ias/someone-else/x.pdf', p_uid: 'u-me', p_scope: 'ias' })
  })

  it('an rpc error fails closed', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'boom' } })
    expect((await setIasGuardExplanation({ iasId: 'i1', url: 'movement-documents/ias/u-me/x.pdf' })).ok).toBe(false)
    expect(updates).toEqual([])
  })

  it('the caller\'s own upload is saved', async () => {
    rpc.mockResolvedValue({ data: true, error: null })
    expect(await setIasGuardExplanation({ iasId: 'i1', url: 'movement-documents/ias/u-me/x.pdf' })).toEqual({ ok: true })
    expect(updates[0]).toMatchObject({ guard_explanation_url: 'movement-documents/ias/u-me/x.pdf', updated_by: 'u-me' })
  })

  it('an unchanged value and a clear need no check', async () => {
    existing = 'movement-documents/ias/other/old.pdf'
    expect((await setIasGuardExplanation({ iasId: 'i1', url: existing })).ok).toBe(true)
    expect((await setIasGuardExplanation({ iasId: 'i1', url: null })).ok).toBe(true)
    expect(rpc).not.toHaveBeenCalled()
    expect(updates).toHaveLength(2)
  })
})
