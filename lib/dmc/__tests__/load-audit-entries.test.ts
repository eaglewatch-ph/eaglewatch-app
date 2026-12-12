import { describe, it, expect, vi, beforeEach } from 'vitest'

// loadDmcAuditEntries is a 'use server' action. audit_log RLS admits only the super-admin, so after the section gate
// the read must go through the service-role client, never the caller's session client.
const h = vi.hoisted(() => ({
  hasAdmin: true,
  rows: [] as unknown[],
  readError: null as null | { message: string },
  sessionFrom: vi.fn(),
  adminFrom: vi.fn(),
  createAdmin: vi.fn(),
  createSignedUrl: vi.fn(),
  getAdminAccess: vi.fn(),
  canViewSection: vi.fn(),
}))

function auditQuery() {
  const q: any = {
    select: () => q,
    eq: () => q,
    order: () => q,
    limit: async () => ({ data: h.rows, error: h.readError }),
  }
  return q
}

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: h.sessionFrom }) }))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => h.hasAdmin,
  createAdminClient: () => {
    h.createAdmin()
    return { from: h.adminFrom, storage: { from: () => ({ createSignedUrl: h.createSignedUrl }) } }
  },
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: async () => ({ ok: true, access: { isAdmin: true } }) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: h.getAdminAccess, canViewSection: h.canViewSection }))
vi.mock('@/lib/dtr-scope', () => ({ periodLockMessage: vi.fn(), periodLockState: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/lib/dmc/render', () => ({
  buildDmcProps: vi.fn(), renderDmcBuffer: vi.fn(), renderBeyondTwelveBuffer: vi.fn(), renderBundleBuffer: vi.fn(),
}))
vi.mock('@/lib/dmc/line-items', () => ({ toLineItems: vi.fn(() => []) }))
vi.mock('@/lib/dmc/snapshot', () => ({ toDmcSnapshot: vi.fn(() => ({})), propsForStoredDoc: vi.fn() }))
vi.mock('@/lib/dmc/supplement', () => ({ refreshBeyondSupplement: vi.fn() }))
vi.mock('@/lib/dmc/drift-check', () => ({ runDmcDriftCheck: vi.fn() }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { loadDmcAuditEntries, getDmcSignedUrl } from '@/app/dashboard/admin/manhour/dmc/actions'

// canViewSection also admits a profile that holds admin_classifications but no admin role; isAdmin is the admin-tier flag.
const ADMIN = { role: 'admin', isAdmin: true }
const NON_ADMIN_WITH_SECTION = { role: 'employee', isAdmin: false }
const ROW = { id: 'a1', action: 'dmc.generate', created_at: '2026-10-01T00:00:00Z', actor_email: 'ops@example.test', metadata: { k: 1 } }

beforeEach(() => {
  vi.clearAllMocks()
  h.hasAdmin = true
  h.rows = [ROW]
  h.readError = null
  h.getAdminAccess.mockResolvedValue(ADMIN)
  h.createSignedUrl.mockResolvedValue({ data: { signedUrl: 'https://signed.example.test/x' }, error: null })
  h.canViewSection.mockReturnValue(true)
  h.sessionFrom.mockImplementation(() => auditQuery())
  h.adminFrom.mockImplementation(() => auditQuery())
})

describe('loadDmcAuditEntries', () => {
  it('returns entries for a non-super-admin with DMC view, read through the admin client', async () => {
    const res = await loadDmcAuditEntries('doc-1')
    expect(res).toEqual({
      ok: true,
      entries: [{ id: 'a1', action: 'dmc.generate', created_at: ROW.created_at, actor_name: 'ops@example.test', metadata: { k: 1 } }],
    })
    expect(h.canViewSection).toHaveBeenCalledWith(ADMIN, 'manhour-dmc')
    expect(h.adminFrom).toHaveBeenCalledWith('audit_log')
    expect(h.sessionFrom).not.toHaveBeenCalled()
  })

  it('refuses without section access and never reads audit_log', async () => {
    h.canViewSection.mockReturnValue(false)
    expect(await loadDmcAuditEntries('doc-1')).toEqual({ ok: false, error: 'Forbidden' })
    h.getAdminAccess.mockResolvedValue(null)
    expect(await loadDmcAuditEntries('doc-1')).toEqual({ ok: false, error: 'Forbidden' })
    expect(h.adminFrom).not.toHaveBeenCalled()
    expect(h.sessionFrom).not.toHaveBeenCalled()
  })

  it('a non-admin profile that still has manhour-dmc via classifications gets Forbidden and no audit read / no admin client', async () => {
    h.getAdminAccess.mockResolvedValue(NON_ADMIN_WITH_SECTION)
    h.canViewSection.mockReturnValue(true)
    expect(await loadDmcAuditEntries('doc-1')).toEqual({ ok: false, error: 'Forbidden' })
    expect(h.createAdmin).not.toHaveBeenCalled()
    expect(h.adminFrom).not.toHaveBeenCalled()
    expect(h.sessionFrom).not.toHaveBeenCalled()
  })

  it('returns fixed text, not the database message, when the read fails', async () => {
    h.readError = { message: 'permission denied for table audit_log' }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await loadDmcAuditEntries('doc-1')
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).not.toContain('permission denied')
    if (!res.ok) expect(res.error).toBe('Could not load the audit history. Try again.')
    expect(spy).toHaveBeenCalled()
    for (const call of spy.mock.calls) expect(String(call[0])).not.toContain('permission denied')
    spy.mockRestore()
  })

  it('returns fixed text when the service role is not configured', async () => {
    h.hasAdmin = false
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await loadDmcAuditEntries('doc-1')
    expect(res).toEqual({ ok: false, error: 'Could not load the audit history. Try again.' })
    expect(h.adminFrom).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})

describe('getDmcSignedUrl', () => {
  it('returns a signed URL for an admin with DMC view', async () => {
    expect(await getDmcSignedUrl('a/b.pdf')).toEqual({ ok: true, url: 'https://signed.example.test/x' })
    expect(h.createSignedUrl).toHaveBeenCalledWith('a/b.pdf', 3600)
  })

  it('a non-admin profile that still has manhour-dmc via classifications gets Forbidden and no admin client', async () => {
    h.getAdminAccess.mockResolvedValue(NON_ADMIN_WITH_SECTION)
    h.canViewSection.mockReturnValue(true)
    expect(await getDmcSignedUrl('a/b.pdf')).toEqual({ ok: false, error: 'Forbidden' })
    expect(h.createAdmin).not.toHaveBeenCalled()
    expect(h.createSignedUrl).not.toHaveBeenCalled()
  })

  // Failure caught (#3175 R2-F1): an admin restricted on the parent 'manhour' section but not on 'manhour-dmc' passed a child-only check and got a
  // one-hour service-role link to any path in the dmc-documents bucket (and the sheet's audit history) although the Manhour layout refuses them.
  it('refuses an admin barred from the parent Manhour section (DMC section open): no admin client, no signed link, no audit read', async () => {
    h.canViewSection.mockImplementation((_a: unknown, key: string) => key !== 'manhour')
    expect(await getDmcSignedUrl('a/b.pdf')).toEqual({ ok: false, error: 'Forbidden' })
    expect(await loadDmcAuditEntries('doc-1')).toEqual({ ok: false, error: 'Forbidden' })
    expect(h.createAdmin).not.toHaveBeenCalled()
    expect(h.createSignedUrl).not.toHaveBeenCalled()
    expect(h.adminFrom).not.toHaveBeenCalled()
  })

  it('refuses without access and never creates the admin client', async () => {
    h.getAdminAccess.mockResolvedValue(null)
    expect(await getDmcSignedUrl('a/b.pdf')).toEqual({ ok: false, error: 'Forbidden' })
    expect(h.createAdmin).not.toHaveBeenCalled()
  })
})
