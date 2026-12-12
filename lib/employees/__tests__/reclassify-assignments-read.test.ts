import { beforeEach, describe, expect, it, vi } from 'vitest'

// getSupervisorAssignmentsForEmployee feeds the slot warning in BOTH the Change role dialog (human-resources) and the Promote guard
// modal (clients edit), so a caller who can view either section gets the rows; anyone else gets [].

const m = vi.hoisted(() => ({
  viewable: new Set<string>(),
  rows: [{ detachment_id: 'd1', position: 'Safety Marshal', detachments: { name: 'Store A' } }] as unknown[],
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(), requireUser: vi.fn(), requireUserEditPermission: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn() }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => ({}),
  canViewSection: (_a: unknown, key: string) => m.viewable.has(key),
  canEditSection: () => true,
}))
vi.mock('@/lib/admin-rbac/sections', () => ({ sectionKeyForPath: () => 'x' }))
vi.mock('@/lib/system-actor', () => ({ isSystemActor: () => false }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(), rateLimitError: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: {} }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const b: Record<string, unknown> = {}
    b.select = () => b
    b.eq = async () => ({ data: m.rows, error: null })
    return { from: () => b }
  },
}))

import { getSupervisorAssignmentsForEmployee } from '../reclassify'

const EXPECTED = [{ detachment_id: 'd1', detachment_name: 'Store A', position: 'Safety Marshal' }]

beforeEach(() => { m.viewable = new Set() })

describe('getSupervisorAssignmentsForEmployee view gate (R2-F3)', () => {
  it('returns the rows for a caller who can view human-resources only', async () => {
    m.viewable = new Set(['human-resources'])
    expect(await getSupervisorAssignmentsForEmployee('e1')).toEqual(EXPECTED)
  })
  it('returns the rows for a caller who can view clients only', async () => {
    m.viewable = new Set(['clients'])
    expect(await getSupervisorAssignmentsForEmployee('e1')).toEqual(EXPECTED)
  })
  it('returns [] when the caller can view neither', async () => {
    expect(await getSupervisorAssignmentsForEmployee('e1')).toEqual([])
  })
})
