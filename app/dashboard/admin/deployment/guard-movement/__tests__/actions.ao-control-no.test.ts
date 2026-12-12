import { beforeEach, describe, expect, it, vi } from 'vitest'

// #1751: createAOLikeMovement no longer counts AO rows or formats the control number in the app: it asks gm_file_movement to assign it
// (assign_ao_control_no) and logs the number the database returned. Failure caught: two admins filing at once, or a day with deleted AO
// rows, got a number computed from a stale count (the app-side `count + 1`), so the filing failed with a vague "could not save".
const m = vi.hoisted(() => ({
  fileRpc: vi.fn(),
  tables: [] as string[],
  audit: vi.fn(async (..._a: unknown[]) => undefined),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/movements/submit', () => ({ submitMovement: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true })),
  requireSectionEdit: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(async () => ({ isSuperAdmin: true })), canViewSection: vi.fn(), canEditSection: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => ({ data: false, error: null }) }) }))
vi.mock('@/lib/training/retro-admin', () => ({ getAssignmentTrainingWarnings: async () => new Map() }))
vi.mock('@/lib/movements/licence-gate', async (orig) => ({
  ...(await orig<typeof import('@/lib/movements/licence-gate')>()),
  precheckLicencePosting: async () => ({ ok: true, check: { blocked: false, enforced: false, state: 'valid', date: null } }),
}))
vi.mock('@/lib/movements/file-movement', async (orig) => ({
  ...(await orig<typeof import('@/lib/movements/file-movement')>()),
  fileMovementViaRpc: (...a: unknown[]) => m.fileRpc(...a),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => m.audit(...a),
  AUDIT_ACTIONS: { movement: { create: 'movement.create', delete: 'movement.delete', update: 'movement.update' } },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    from: (table: string) => {
      m.tables.push(table)
      const o: Record<string, unknown> = new Proxy({}, {
        get: (_t, prop) => {
          if (prop === 'then') return (res: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null, count: 7 }).then(res)
          if (prop === 'maybeSingle') {
            return () => Promise.resolve({ data: table === 'profiles' ? { roles: ['admin'], status: 'active' } : { status: 'on_duty' }, error: null })
          }
          return () => o
        },
      })
      return o
    },
  }),
}))

import { createAOLikeMovement } from '../actions'

function aoForm(type = 'assignment_order') {
  const f = new FormData()
  for (const [k, v] of Object.entries({ guardId: 'g1', detachmentId: 'd1', movementType: type, reportDate: '2026-10-09', reportTime: '08:00', shift: 'DS' })) f.set(k, v)
  return f
}

beforeEach(() => {
  m.fileRpc.mockReset()
  m.tables.length = 0
  m.audit.mockClear()
  m.fileRpc.mockImplementation(async () => {
    m.tables.push('RPC')
    return { kind: 'committed', id: 'mv-1', duplicateOf: null, applied: true, aoControlNo: '26-10-09-4' }
  })
})

describe('createAOLikeMovement: the database numbers the AO (#1751)', () => {
  it('sends assign_ao_control_no, no ao_control_no in the row, and never counts guard_movement_reports', async () => {
    const res = await createAOLikeMovement(aoForm())
    expect(res).toMatchObject({ ok: true, id: 'mv-1' })
    const args = m.fileRpc.mock.calls[0][1] as { row: Record<string, unknown>; assignAoControlNo?: true }
    expect(args.assignAoControlNo).toBe(true)
    expect('ao_control_no' in args.row).toBe(false)
    // nothing reads guard_movement_reports BEFORE the filing call (the old code counted the day's AO rows there)
    expect(m.tables.slice(0, m.tables.indexOf('RPC'))).not.toContain('guard_movement_reports')
  })

  it('the audit metadata control_no is the number the RPC returned, not an app-side count', async () => {
    await createAOLikeMovement(aoForm('for_interview'))
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ control_no: '26-10-09-4', movement_type: 'for_interview' }) }))
  })
})
