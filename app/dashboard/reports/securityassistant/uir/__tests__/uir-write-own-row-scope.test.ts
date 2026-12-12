// R1-F1: the UIR WRITE gates use the row-scope rule (isUirInOwnRowScope), not assertSaUirAccess. A UIR filed at a COVERED detachment by
// a guard whose home store is one of the viewer's OWN stores passes assertSaUirAccess (store arm), and the service-role actions below
// never UPDATE guard_uirs through the session, so no RLS policy refuses them. Each service-role path must refuse such a row itself,
// and still serve an own row. Real assertSaUirAccess / isUirInOwnRowScope; synthetic ids.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const requireSectionView = vi.hoisted(() => vi.fn())
const requireSectionEdit = vi.hoisted(() => vi.fn())
const logAuditEvent = vi.hoisted(() => vi.fn())
const issueShareToken = vi.hoisted(() => vi.fn())
const readRows = vi.hoisted(() => vi.fn())
const state = vi.hoisted(() => ({ row: null as Record<string, unknown> | null, adminUpdates: 0, adminReads: 0, sessionUpdates: 0 }))

const sa = {
  userId: 'u-sa', roles: ['sa'], isAdmin: false, isSa: true, employeeId: 'e-sa', storeIds: ['store-own'], detachmentIds: ['det-own'],
  stores: [], headClientIds: [], ownStoreIds: ['store-own'], ownDetachmentIds: ['det-own'],
}
// Own home store, covered detachment: readable only through the coverage window.
const covered = { id: 'u1', store_id: 'store-own', detachment_id: 'det-covered', review_status: 'pending', narrative_rev: 2, deleted_at: null }
const own = { ...covered, detachment_id: 'det-own' }

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', async (orig) => ({ ...(await orig<typeof import('@/lib/auth')>()), requireSaOrAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView, requireSectionEdit }))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<typeof import('@/lib/audit-log')>()), logAuditEvent }))
vi.mock('@/lib/sharing/sharing-settings-core', async (orig) => ({ ...(await orig<typeof import('@/lib/sharing/sharing-settings-core')>()), readSharingSettingRows: readRows }))
vi.mock('@/lib/sharing/share-token-ops', () => ({ issueShareToken, extendShareToken: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const c: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'is', 'in']) c[m] = () => c
    c.maybeSingle = async () => ({ data: state.row ? { ...state.row } : null, error: null })
    c.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: state.row ? [{ ...state.row }] : [], error: null }).then(res)
    c.update = () => {
      state.sessionUpdates += 1
      const u: Record<string, unknown> = {}
      for (const m of ['eq', 'is']) u[m] = () => u
      u.select = async () => ({ data: [{ id: 'u1' }], error: null })
      return u
    }
    return { auth: { getUser: async () => ({ data: { user: { id: 'u-sa' } } }) }, from: () => c }
  },
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => {
      state.adminReads += 1
      const u: Record<string, unknown> = {}
      u.maybeSingle = async () => ({ data: null, error: null })
      u.update = () => { state.adminUpdates += 1; return u }
      for (const m of ['eq', 'is', 'select', 'order', 'limit']) u[m] = () => u
      u.then = (res: (v: unknown) => unknown) => Promise.resolve({ error: null, count: 1, data: [] }).then(res)
      return u
    },
  }),
  hasAdminClient: () => true,
}))

import { generateUirShareLink, revokeUirShareLink, getActiveUirShareLink } from '../share-actions'
import { setUirStatus, setUirStatusBulk } from '../actions'
import { assertCanEditUir } from '@/lib/reports/edit-gates'

const OUT = "You can't change this UIR: it's outside your sites."

beforeEach(() => {
  vi.clearAllMocks()
  state.row = { ...covered }
  state.adminUpdates = 0
  state.adminReads = 0
  state.sessionUpdates = 0
  requireSaOrAdmin.mockResolvedValue(sa)
  requireSectionView.mockResolvedValue({ ok: true })
  requireSectionEdit.mockResolvedValue({ ok: true })
  readRows.mockResolvedValue({})
  issueShareToken.mockResolvedValue({ ok: true, data: { token: 't', minted: true, expiresAt: '2030-01-01T00:00:00Z', lastSeenAt: null } })
  logAuditEvent.mockResolvedValue(undefined)
})

describe('service-role write paths refuse a covered-site row reached through the own store arm (R1-F1)', () => {
  it('generateUirShareLink: refused, nothing minted; an own row still issues', async () => {
    expect(await generateUirShareLink('u1')).toEqual({ ok: false, error: OUT })
    expect(issueShareToken).not.toHaveBeenCalled()
    state.row = { ...own }
    expect((await generateUirShareLink('u1')).ok).toBe(true)
    expect(issueShareToken).toHaveBeenCalledTimes(1)
  })

  it('R2-F1 getActiveUirShareLink: refused before the service-role read (no live public link handed over); an own row is served', async () => {
    expect(await getActiveUirShareLink('u1')).toEqual({ ok: false, error: OUT })
    expect(state.adminReads).toBe(0)
    state.row = { ...own }
    expect(await getActiveUirShareLink('u1')).toEqual({ ok: true, data: null })
    expect(state.adminReads).toBe(1)
  })

  it('revokeUirShareLink: refused, the service-role UPDATE never runs; an own row still revokes', async () => {
    expect(await revokeUirShareLink('u1')).toEqual({ ok: false, error: OUT })
    expect(state.adminUpdates).toBe(0)
    state.row = { ...own }
    expect((await revokeUirShareLink('u1')).ok).toBe(true)
    expect(state.adminUpdates).toBe(1)
  })

  it('assertCanEditUir (edit / grammar review gate): refused; an own row passes', async () => {
    expect(await assertCanEditUir('u1')).toEqual({ ok: false, error: OUT })
    state.row = { ...own }
    expect((await assertCanEditUir('u1')).ok).toBe(true)
  })

  it('setUirStatus: refused before any write; an own row is decided', async () => {
    expect(await setUirStatus('u1', 'approved')).toEqual({ error: OUT })
    expect(state.sessionUpdates).toBe(0)
    state.row = { ...own }
    expect((await setUirStatus('u1', 'approved')).success).toBe(true)
    expect(state.sessionUpdates).toBe(1)
  })

  it('setUirStatusBulk: the covered row is skipped, an own row is updated', async () => {
    const r = await setUirStatusBulk(['u1'], 'approved')
    expect(r.updated).toBe(0)
    expect(state.sessionUpdates).toBe(0)
    state.row = { ...own }
    expect((await setUirStatusBulk(['u1'], 'approved')).updated).toBe(1)
  })
})
