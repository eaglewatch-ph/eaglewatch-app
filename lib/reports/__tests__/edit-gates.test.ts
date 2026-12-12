// lib/reports/__tests__/edit-gates.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const requireSectionEdit = vi.hoisted(() => vi.fn())
let user: { id: string } | null = { id: 'u-sa' }
let ciRow: Record<string, unknown> | null = null
let uirRow: Record<string, unknown> | null = null
let roles: string[] = ['sa']
let status = 'active'

vi.mock('@/lib/auth', async (orig) => {
  const real = await orig<typeof import('@/lib/auth')>()
  return { requireSaOrAdmin, assertSaUirAccess: real.assertSaUirAccess }
})
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user } }) },
    from: (table: string) => ({
      select: () => {
        const chain = {
          eq: () => chain,
          is: () => chain,
          single: async () => (table === 'profiles' ? { data: { roles, status } } : { data: ciRow }),
          maybeSingle: async () => ({ data: uirRow }),
        }
        return chain
      },
    }),
  }),
}))

import { assertCanEditCi, assertCanEditUir } from '../edit-gates'

beforeEach(() => {
  vi.clearAllMocks()
  user = { id: 'u-sa' }
  roles = ['sa']
  status = 'active'
  ciRow = { submitted_by: 'u-other', assigned_to: null, photo_urls: [], video_urls: null, cctv_form_url: null, status: 'resolved', narrative_rev: 2 }
  uirRow = { store_id: null, detachment_id: 'd1', review_status: 'pending', narrative_rev: 5 }
  requireSectionEdit.mockResolvedValue({ ok: true, access: {} })
  requireSaOrAdmin.mockResolvedValue({ userId: 'u-sa', isAdmin: false, isSa: true, roles: ['sa'], storeIds: [], detachmentIds: ['d1'], stores: [], employeeId: 'e1' })
})

describe('assertCanEditCi', () => {
  it('denies a stranger', async () => {
    expect(await assertCanEditCi('c1')).toEqual({ ok: false, error: 'You do not have permission to edit this incident.' })
  })
  it('allows the submitter, the assignee and an admin', async () => {
    ciRow!.submitted_by = 'u-sa'
    expect((await assertCanEditCi('c1')).ok).toBe(true)
    ciRow!.submitted_by = 'u-other'; ciRow!.assigned_to = 'u-sa'
    expect((await assertCanEditCi('c1')).ok).toBe(true)
    ciRow!.assigned_to = null; roles = ['admin']
    expect((await assertCanEditCi('c1')).ok).toBe(true)
  })
  // A deactivated / pending / rejected profile keeps its stored roles: an admin who is no longer active is a stranger.
  it('denies an inactive admin who is not the submitter or the assignee, like a role-less user', async () => {
    roles = ['admin']; status = 'inactive'
    expect(await assertCanEditCi('c1')).toEqual({ ok: false, error: 'You do not have permission to edit this incident.' })
    expect(requireSectionEdit).not.toHaveBeenCalled()
  })
  it('denies a read-only-classified admin', async () => {
    roles = ['admin']
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    expect(await assertCanEditCi('c1')).toEqual({ ok: false, error: 'Read-only access for your classification' })
  })
  it('returns the row including narrative_rev', async () => {
    ciRow!.submitted_by = 'u-sa'
    const g = await assertCanEditCi('c1')
    expect(g.ok && g.row.narrative_rev).toBe(2)
  })
  it('missing incident', async () => {
    ciRow = null
    expect(await assertCanEditCi('c1')).toEqual({ ok: false, error: 'Incident not found.' })
  })
})

describe('assertCanEditUir', () => {
  it('allows an SA whose detachment matches', async () => {
    const g = await assertCanEditUir('u1')
    expect(g.ok && g.row.narrative_rev).toBe(5)
  })
  it('denies an SA outside scope', async () => {
    uirRow!.detachment_id = 'd-elsewhere'
    expect(await assertCanEditUir('u1')).toEqual({ ok: false, error: 'Access denied for this UIR.' })
  })
  it('denies a read-only-classified admin', async () => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    expect((await assertCanEditUir('u1')).ok).toBe(false)
  })
})
