import { describe, it, expect, vi, beforeEach } from 'vitest'

// getImportFileUrl is a VIEW read under the reports-sa section. It must use the same predicate as
// the page gate (passesSectionView): an admin who also holds the `sa` role can open the page, so
// the file link on it must work; a plain admin whose classification cannot view the section stays out.
const h = vi.hoisted(() => ({
  access: null as unknown,
  roles: ['admin'] as string[],
  signed: vi.fn(async (..._args: unknown[]) => ({ data: { signedUrl: 'https://signed/x' }, error: null })),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, fn: (u: { id: string }, ...a: unknown[]) => unknown) => (...a: unknown[]) => fn({ id: 'u1' }, ...a),
}))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<object>()), logAuditEvent: vi.fn(async () => {}) }))
vi.mock('@/lib/admin-rbac/access', async (orig) => ({ ...(await orig<object>()), getAdminAccess: async () => h.access }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'eq']) c[m] = () => c
      c.single = async () => ({ data: { status: 'active', roles: h.roles } })
      return c
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => {
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'eq']) c[m] = () => c
      c.single = async () => ({ data: { file_path: 'mcdo-imports/q/file.xlsx' } })
      return c
    },
    storage: { from: () => ({ createSignedUrl: h.signed }) },
  }),
}))

import { getImportFileUrl } from '../actions'

// An admin whose only classification is barred from reports-sa (the restriction key is
// `<classification>:<section>:all`), so canViewSection is false for them.
const barredAdmin = (roles: string[]) => ({
  userId: 'u1', roles, isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
  classifications: ['hr'], isActive: true, managerClassifications: [], restrictions: new Set(['hr:reports-sa:all']),
})

beforeEach(() => { vi.clearAllMocks(); h.roles = ['admin']; h.access = null })

describe('getImportFileUrl view gate', () => {
  it('an sa + admin whose classification cannot view reports-sa still gets the link (same predicate as the page)', async () => {
    h.access = barredAdmin(['admin', 'sa'])
    expect(await getImportFileUrl('imp1')).toEqual({ ok: true, url: 'https://signed/x' })
    expect(h.signed).toHaveBeenCalledTimes(1)
    // The page navigates to this URL in place: it must be an attachment, or a .csv the browser renders would replace the app page.
    expect(h.signed.mock.calls[0][2]).toEqual({ download: true })
  })

  it('a plain admin whose classification cannot view reports-sa is refused, no URL minted', async () => {
    h.access = barredAdmin(['admin'])
    expect(await getImportFileUrl('imp1')).toEqual({ error: 'Forbidden.' })
    expect(h.signed).not.toHaveBeenCalled()
  })

  it('no session snapshot → Forbidden', async () => {
    h.access = null
    expect(await getImportFileUrl('imp1')).toEqual({ error: 'Forbidden.' })
  })

  it('an unrestricted admin passes; a non-admin role is refused before the section gate', async () => {
    h.access = { ...barredAdmin(['admin']), restrictions: new Set() }
    expect(await getImportFileUrl('imp1')).toMatchObject({ ok: true })
    h.roles = ['guard']
    expect(await getImportFileUrl('imp1')).toEqual({ error: 'Admin role required.' })
  })
})
