import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  roles: ['admin'] as string[],
  view: { ok: true } as { ok: true } | { ok: false; error: string },
  rpc: vi.fn(async () => ({ data: [{ id: 'u9', name: 'A', role_tag: 'sa' }], error: null })),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn(() => { throw new Error('redirect') }) }))
vi.mock('@/lib/auth', () => ({
  requireSaOrAdmin: vi.fn(),
  getAuthUser: vi.fn(async () => ({ id: 'u1' })),
  getMyProfile: vi.fn(async () => ({ roles: h.roles })),
  getMyActiveRoles: vi.fn(async () => h.roles),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(), requireSectionView: vi.fn(async () => h.view) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { critical_incident: {} } }))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: vi.fn() }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: vi.fn() }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc: h.rpc, from: vi.fn() }) }))

import { getAssignableUsers, getUirsBeforeIncident } from '../assign-actions'

beforeEach(() => { h.roles = ['admin']; h.view = { ok: true }; h.rpc.mockClear() })

describe('assign read helpers: reports-sa view gate', () => {
  it('admin with view → the picker list', async () => {
    expect(await getAssignableUsers()).toEqual([{ id: 'u9', name: 'A', roleTag: 'sa' }])
  })
  it('admin WITHOUT view → [] and no RPC', async () => {
    h.view = { ok: false, error: 'x' }
    expect(await getAssignableUsers()).toEqual([])
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('admin WITHOUT view → UIRs-before card hidden', async () => {
    h.view = { ok: false, error: 'x' }
    expect(await getUirsBeforeIncident('c1')).toEqual({ hidden: true })
  })
  it('supervisor (neither SA nor admin) → [] (unchanged D15b degrade)', async () => {
    h.roles = ['supervisor']
    expect(await getAssignableUsers()).toEqual([])
  })
})
