import { beforeEach, describe, expect, it, vi } from 'vitest'

// Guard Movement actions whose callers all router.refresh() (tracker bulk bars,
// import, Quick File, borrowed-guards) must not revalidate, directly OR through
// the two indirect revalidators: submitMovement and transitionMovement both
// revalidatePath unless handed `revalidate: false`. A forgotten flag silently
// puts the second full render back, so each call site is pinned here.

const m = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  submitMovement: vi.fn(),
  transitionMovement: vi.fn(),
  openRbtd: null as { id: string } | null,
}))

vi.mock('next/cache', () => ({ revalidatePath: m.revalidatePath }))
vi.mock('@/lib/movements/submit', () => ({ submitMovement: m.submitMovement }))
// The real module (createAOLikeMovement files through file-movement.ts, which reads its message constants); only the writer is replaced.
vi.mock('@/lib/movements/status-transitions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/movements/status-transitions')>()),
  transitionMovement: m.transitionMovement,
  statusForMovement: () => 'on_duty',
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true }),
  requireSectionView: async () => ({ ok: true }),
  requireAdminSectionEdit: async () => ({ ok: true }),
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(async () => null),
  canViewSection: () => true,
  canEditSection: () => true,
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({ id: 'user-1' }) }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => new Error('limited'),
}))
vi.mock('@/lib/audit-log', () => ({
  AUDIT_ACTIONS: {
    movement: { create: 'movement.create', borrowed_return: 'movement.borrowed_return', borrowed_extend: 'movement.borrowed_extend' },
  },
  logAuditEvent: async () => undefined,
}))
vi.mock('@/lib/movements/duplicate', () => ({
  findDuplicateMovement: async () => null,
  DUP_AUTOFLAG_NOTES: 'dup',
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ rpc: async () => ({ data: false, error: null }) }),
}))
vi.mock('@/lib/awol/rehire-flag', () => ({ loadRehireFlags: vi.fn(async () => new Map()) }))
vi.mock('@/lib/training/retro-admin', () => ({
  getAssignmentTrainingWarnings: async () => new Map(),
}))
vi.mock('@/lib/employee-search', () => ({ searchEmployees: vi.fn() }))
vi.mock('@/lib/detachment-search', () => ({ searchDetachments: vi.fn() }))

// One chainable client for every table. Only the lookups the actions branch on
// return data: the open approved-back-to-duty lookup (select('id') on
// guard_movement_reports) yields `m.openRbtd`; the borrowed-loan lookups yield
// an active loan. createAOLikeMovement files with ONE gm_file_movement rpc (the
// movement INSERT + employees flip are one transaction), answered as committed.
function makeSupabase() {
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
    // returnBorrowedMovement is ONE gm_return_borrowed rpc (the guard + loan writes are one transaction); every other rpc here is a filing.
    rpc: async (name: string) => ({
      data: name === 'gm_return_borrowed' ? { status: 'returned' }
        : name === 'gm_extend_borrowed_return' ? 'extended'
        : { status: 'committed', id: 'mov-1', duplicate_of: null, applied: true },
      error: null,
      status: 200,
    }),
    from(table: string) {
      let selectedCols = ''
      const q: Record<string, unknown> = {
        select: (cols?: string) => { selectedCols = cols ?? ''; return q },
        insert: () => q,
        update: () => q,
        eq: () => q,
        in: () => q,
        order: () => q,
        limit: () => q,
        range: () => q, // bulkBackfillMovements pages its stale-report re-check (selectAllInChunks)
        maybeSingle: async () => {
          if (table === 'profiles') return { data: { status: 'active', roles: ['admin'] } }
          if (table === 'employees') return { data: { status: 'on_duty', detachment_id: 'det-0' } }
          if (table === 'guard_movement_reports') {
            if (selectedCols === 'id') return { data: m.openRbtd }
            return {
              data: {
                id: 'loan-1', guard_id: 'guard-1', review_status: 'borrowed',
                returned_at: null, prior_detachment_id: 'det-0', expected_return: '2026-10-05',
              },
            }
          }
          return { data: null }
        },
        single: async () => ({ data: { id: 'mov-1' }, error: null }),
        then: (resolve: (v: unknown) => unknown) => resolve({ data: null, error: null, count: 0 }),
      }
      return q
    },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeSupabase() }))

import { adminSubmitMovement, createAOLikeMovement, returnBorrowedMovement, extendBorrowedReturn } from '@/app/dashboard/admin/deployment/guard-movement/actions'
import { bulkMarkReturned } from '@/app/dashboard/admin/deployment/guard-movement/tracker/mark-returned-actions'
import { bulkBackfillMovements } from '@/app/dashboard/admin/deployment/guard-movement/tracker/backfill-actions'
import { BACKFILLABLE_STATUSES, filingProblem } from '@/app/dashboard/admin/deployment/guard-movement/tracker/backfill'
import { commitMovementImport } from '@/app/dashboard/admin/deployment/guard-movement/import/actions'

beforeEach(() => {
  m.revalidatePath.mockReset()
  m.submitMovement.mockReset()
  m.submitMovement.mockResolvedValue({ ok: true, id: 'm-1', isDuplicate: false })
  m.transitionMovement.mockReset()
  m.transitionMovement.mockResolvedValue({ ok: true })
  m.openRbtd = null
})

function expectFlagged() {
  expect(m.submitMovement).toHaveBeenCalled()
  for (const call of m.submitMovement.mock.calls) {
    expect(call[1]).toEqual(expect.objectContaining({ audience: 'admin', revalidate: false }))
  }
  expect(m.revalidatePath).not.toHaveBeenCalled()
}

describe('Guard Movement actions — no revalidate, flagged indirect callees', () => {
  it('adminSubmitMovement passes revalidate:false and never revalidates', async () => {
    const fd = new FormData()
    fd.set('movementType', 'on_sick_leave')
    const res = await adminSubmitMovement(fd)
    expect(res).toMatchObject({ ok: true })
    expectFlagged()
  })

  it('bulkMarkReturned passes revalidate:false and never revalidates', async () => {
    const res = await bulkMarkReturned([
      { guardId: 'guard-1', guardName: 'A B', guardCode: 'G1', detachmentId: 'det-1', detachmentName: 'Det 1' },
    ])
    expect(res).toMatchObject({ ok: true, results: [{ guardId: 'guard-1', ok: true }] })
    expect(m.submitMovement).toHaveBeenCalledTimes(1)
    expectFlagged()
  })

  it('bulkBackfillMovements passes revalidate:false and never revalidates', async () => {
    const movementType = [...BACKFILLABLE_STATUSES].find((t) => filingProblem(t, '2026-10-01', null) === null)!
    expect(movementType).toBeTruthy()
    const res = await bulkBackfillMovements([
      { guardId: 'guard-1', detachmentId: 'det-1', movementType, effectiveDate: '2026-10-01', expectedReturn: null, notes: 'n' },
    ])
    expect(res).toMatchObject({ ok: true, results: [{ guardId: 'guard-1', ok: true }] })
    expect(m.submitMovement).toHaveBeenCalledTimes(1)
    expectFlagged()
  })

  it('commitMovementImport passes revalidate:false and never revalidates', async () => {
    const res = await commitMovementImport([
      {
        rowNum: 1, guardId: 'guard-1', detachmentId: 'det-1', movementType: 'on_sick_leave',
        effectiveDate: '2026-10-01', expectedReturn: null, reason: '', remarks: '',
      },
    ])
    expect(res).toMatchObject({ ok: true, imported: 1, failed: 0 })
    expect(m.submitMovement).toHaveBeenCalledTimes(1)
    expectFlagged()
  })

  it('createAOLikeMovement advances an open RBTD with revalidate:false and never revalidates', async () => {
    m.openRbtd = { id: 'rbtd-1' }
    const fd = new FormData()
    fd.set('guardId', 'guard-1')
    fd.set('detachmentId', 'det-1')
    fd.set('movementType', 'assignment_order')
    fd.set('reportDate', '2026-10-01')
    fd.set('reportTime', '08:00')
    fd.set('shift', 'DS')
    const res = await createAOLikeMovement(fd)
    expect(res).toEqual({ ok: true, id: 'mov-1' })
    expect(m.transitionMovement).toHaveBeenCalledTimes(1)
    expect(m.transitionMovement.mock.calls[0][0]).toEqual(
      expect.objectContaining({ movementId: 'rbtd-1', toStatus: 'back_to_duty', resultingMovementId: 'mov-1', revalidate: false }),
    )
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('returnBorrowedMovement never revalidates', async () => {
    const fd = new FormData()
    fd.set('movementId', 'loan-1')
    expect(await returnBorrowedMovement(fd)).toEqual({ ok: true })
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('extendBorrowedReturn never revalidates', async () => {
    const fd = new FormData()
    fd.set('movementId', 'loan-1')
    fd.set('expectedReturn', '2026-10-20')
    expect(await extendBorrowedReturn(fd)).toEqual({ ok: true })
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })
})
