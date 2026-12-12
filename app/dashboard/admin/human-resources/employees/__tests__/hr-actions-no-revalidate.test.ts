import { beforeEach, describe, expect, it, vi } from 'vitest'

// The employee-profile / employees-list actions below must NOT revalidatePath:
// every caller router.refresh()es on success, and any revalidatePath in an
// action makes its response carry a second full render of the route. Each test
// drives the SUCCESS path and asserts the ok result, so a never-reached
// success can't pass vacuously.

const mocks = vi.hoisted(() => ({ revalidatePath: vi.fn() }))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async () => ({ ok: true })),
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, userId: 'u1', access: { userId: 'u1' } })),
}))
vi.mock('@/lib/auth', () => ({
  requireAdmin: vi.fn(async () => undefined),
  requireSupervisorOrAdmin: vi.fn(async () => ({ userId: 'u1' })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => ({ allowed: true })),
  rateLimitError: () => ({ message: 'limited' }),
}))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn(async () => undefined) }))
vi.mock('@/lib/doc201/renewal-submit', () => ({
  performRenewalSubmit: vi.fn(async () => ({
    submissionId: 'sub-1',
    employee: { id: 'emp-1', full_name: 'A B', detachment_id: null, status: 'active' },
  })),
}))
vi.mock('@/lib/employees/verify-reassign', () => ({
  verifyReassignMoves: vi.fn(async (_s: unknown, moves: unknown[]) => ({ moved: moves, notMoved: [], warnings: [] })),
  verifyStatusMoves: vi.fn(async (_s: unknown, moves: unknown[]) => ({ moved: moves, notMoved: [], warnings: [] })),
}))

// Chainable, thenable query builder resolving to rows that satisfy every
// action's pre-checks (an OPEN episode, an inserted record, rpc results).
function makeClient() {
  const row = {
    id: 'ep-1', employee_id: 'emp-1', source: 'x', start_date: '2020-01-01', end_date: null, exit_reason: null,
  }
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'insert', 'update', 'delete', 'eq', 'in', 'is', 'order', 'limit']) {
    q[m] = () => q
  }
  q.single = async () => ({ data: { id: 'rec-1' }, error: null })
  q.maybeSingle = async () => ({ data: row, error: null })
  q.then = (resolve: (v: unknown) => unknown) => resolve({ data: [{ id: 'ep-1' }], error: null })
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: () => q,
    rpc: async (fn: string) => ({
      data: fn === 'bulk_apply_guard_movement'
        ? [{ o_guard_id: 'g1', o_movement_id: 'm1', o_applied: true, o_skip_reason: null, o_episode_closed_id: null }]
        : [{ o_movement_id: 'm1', o_undone: true, o_skip_reason: null, o_unassigned: false, o_closed_store_id: null }],
      error: null,
    }),
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeClient() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => makeClient() }))

import { editEpisodeDates } from '../[id]/episode-actions'
import { issueDisciplineRecord } from '../[id]/discipline-information/actions'
import { submitProfileDoc201Renewal } from '../[id]/doc201-renewal-actions'
import { bulkApplyEmployeeMovement, bulkUndoEmployeeMovement } from '../list/bulk-actions'

beforeEach(() => {
  mocks.revalidatePath.mockClear()
})

function disciplineForm() {
  const fd = new FormData()
  fd.set('employee_id', 'emp-1')
  fd.set('outcome', 'verbal_warning')
  return fd
}

describe('HR employee actions — no revalidatePath (callers router.refresh)', () => {
  const cases: Array<[string, () => Promise<unknown>, unknown]> = [
    ['editEpisodeDates', () => editEpisodeDates('ep-1', { start: '2020-02-01' }), { ok: true }],
    ['issueDisciplineRecord', () => issueDisciplineRecord(disciplineForm()), { ok: true, id: 'rec-1' }],
    ['submitProfileDoc201Renewal', () => submitProfileDoc201Renewal({
      employeeId: 'emp-1', docKey: 'nbi', proposedExpiry: '2099-01-01', filePath: 'f', fileName: 'f.pdf', fileSize: 1, mimeType: 'application/pdf',
    } as never), { ok: true, submissionId: 'sub-1' }],
    ['bulkApplyEmployeeMovement', async () => {
      const r = await bulkApplyEmployeeMovement({
        movementType: 'on_sick_leave', effectiveDate: '2026-01-01', reason: 'r', detachmentId: null, expectedReturn: '2026-02-01',
        selection: { mode: 'ids', ids: ['g1'] },
      } as never)
      return { ok: r.ok, applied: r.ok ? r.applied : null }
    }, { ok: true, applied: 1 }],
    ['bulkUndoEmployeeMovement', () => bulkUndoEmployeeMovement(JSON.stringify({ movementIds: ['m1'], episodeIds: [null] })), { ok: true, undone: 1 }],
  ]
  it.each(cases)('%s', async (_name, run, expected) => {
    expect(await run()).toEqual(expected)
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
})
