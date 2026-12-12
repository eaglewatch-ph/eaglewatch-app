import { beforeEach, describe, expect, it, vi } from 'vitest'

// The two bulk actions write their per-row audit rows straight into audit_log (one batch INSERT), so they
// bypass logAuditEvent's session lookup. Their actor_role must still come from the caller's roles through the
// REAL auditActorRole — not a hard-coded 'admin', which hid every super admin and department manager.

const m = vi.hoisted(() => ({
  roles: [] as string[],
  inserted: [] as Record<string, unknown>[],
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/email', () => ({ sendIncidentEmail: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: async () => ({ ok: true, access: { roles: m.roles } }),
  requireSectionEdit: async () => ({ ok: true, access: { roles: m.roles } }),
}))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<object>()), logAuditEvent: vi.fn(async () => {}) }))
vi.mock('@/lib/supabase/chunked-in', () => ({
  selectInChunks: async () => [{ id: 'det-1', email: null, dtr_filing_start_date: '2026-10-01' }],
  selectAllInChunks: async () => [],
}))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    from: () => ({ insert: async (rows: Record<string, unknown>[]) => { m.inserted.push(...rows); return { error: null } } }),
  }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u-1', email: 'U1@Example.com' } } }) },
    from: () => ({ update: () => ({ in: async () => ({ error: null }) }) }),
  }),
}))

import { bulkPatchDetachmentFields, confirmDtrFilingStart } from '../actions'

beforeEach(() => { m.inserted.length = 0 })

const ROWS: Array<[string[], string]> = [
  [['department_manager'], 'department_manager'],
  [['admin', 'department_manager'], 'department_manager'],
  [['super_admin'], 'super_admin'],
  [['admin', 'super_admin'], 'super_admin'],
  [['admin'], 'admin'],
]

describe('data-completeness bulk audit rows carry the caller’s audit role', () => {
  it.each(ROWS)('bulkPatchDetachmentFields: %j logs as %s', async (roles, expected) => {
    m.roles = roles
    expect(await bulkPatchDetachmentFields(['det-1'], { email: 'ops@example.com' })).toEqual({ ok: true, count: 1 })
    expect(m.inserted).toHaveLength(1)
    expect(m.inserted[0]).toMatchObject({ actor_id: 'u-1', actor_email: 'u1@example.com', actor_role: expected })
  })

  it.each(ROWS)('confirmDtrFilingStart: %j logs as %s', async (roles, expected) => {
    m.roles = roles
    expect(await confirmDtrFilingStart(['det-1'])).toEqual({ ok: true, count: 1, skipped: 0 })
    expect(m.inserted).toHaveLength(1)
    expect(m.inserted[0]).toMatchObject({ actor_id: 'u-1', actor_role: expected })
  })
})
