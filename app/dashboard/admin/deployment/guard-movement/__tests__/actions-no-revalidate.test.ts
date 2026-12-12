import { beforeEach, describe, expect, it, vi } from 'vitest'

// Every queue action must pass `revalidate: false` to the transitionMovement
// funnel: the callers router.refresh(), and a revalidatePath in the action makes
// its response carry a second full render. Each test drives the SUCCESS path and
// asserts the ok result, so a never-reached success can't pass vacuously.

const mocks = vi.hoisted(() => ({
  transitionMovement: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/movements/status-transitions', () => ({
  transitionMovement: mocks.transitionMovement,
  statusForMovement: vi.fn(),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true })),
  requireSectionEdit: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(), canViewSection: vi.fn(), canEditSection: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/movements/submit', () => ({ submitMovement: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: {},
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    from: () => {
      // The bulk action reads each row's status/kind with ONE chunked
      // .in('id', ids) select (paged via order + range): answer it with a pending
      // assignment order per requested id so the success path stays reachable.
      // The single-row actions use maybeSingle.
      let chunk: string[] = []
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'is', 'order']) q[m] = () => q
      q.in = (_col: string, ids: string[]) => {
        chunk = ids
        return q
      }
      q.range = async () => ({
        data: chunk.map((id) => ({
          id, review_status: 'pending', movement_type: 'assignment_order', rbtd_is_discipline_case: false,
        })),
        error: null,
      })
      q.maybeSingle = async () => ({
        data: { submitted_by: 'admin-1', review_status: 'pending', roles: ['admin'], status: 'active' },
        error: null,
      })
      q.then = (resolve: (v: unknown) => unknown) => resolve({ data: [], error: null })
      return q
    },
  }),
}))

import {
  acknowledgeMovement, flagMovement, cancelMovement, resubmitMovement,
  confirmBorrowedMovement, approveBackToDutyMovement, withdrawMovement,
  bulkTransitionMovements,
} from '../actions'

beforeEach(() => {
  mocks.transitionMovement.mockReset()
  mocks.transitionMovement.mockResolvedValue({
    ok: true, movementId: 'mv-1', appliedToStatus: true,
    flaggedAsDuplicate: false, revertedToPriorState: false,
  })
})

function lastArgs() {
  return mocks.transitionMovement.mock.calls.at(-1)?.[0]
}

describe('guard-movement queue actions pass revalidate:false to the funnel', () => {
  it('acknowledgeMovement', async () => {
    expect(await acknowledgeMovement({ id: 'mv-1' })).toEqual({
      ok: true, appliedToStatus: true, flaggedAsDuplicate: false,
    })
    expect(lastArgs()).toMatchObject({ toStatus: 'acknowledged', revalidate: false })
  })

  it('flagMovement', async () => {
    expect(await flagMovement({ id: 'mv-1', reason: 'bad date' })).toEqual({ ok: true, flaggedAsDuplicate: false })
    expect(lastArgs()).toMatchObject({ toStatus: 'flagged', revalidate: false })
  })

  it('cancelMovement', async () => {
    expect(await cancelMovement({ id: 'mv-1', fromStatus: 'pending' })).toEqual({
      ok: true, revertedToPriorState: false,
    })
    expect(lastArgs()).toMatchObject({ toStatus: 'cancelled', revalidate: false })
  })

  it('resubmitMovement', async () => {
    expect(await resubmitMovement({ id: 'mv-1', fromStatus: 'flagged' })).toEqual({
      ok: true, revertedToPriorState: false,
    })
    expect(lastArgs()).toMatchObject({ toStatus: 'pending', revalidate: false })
  })

  it('confirmBorrowedMovement', async () => {
    expect(await confirmBorrowedMovement({ id: 'mv-1' })).toEqual({ ok: true, flaggedAsDuplicate: false })
    expect(lastArgs()).toMatchObject({ toStatus: 'borrowed', revalidate: false })
  })

  it('approveBackToDutyMovement', async () => {
    expect(await approveBackToDutyMovement({ id: 'mv-1', fromStatus: 'pending', note: 'ok' })).toEqual({ ok: true })
    expect(lastArgs()).toMatchObject({ toStatus: 'approved_back_to_duty', revalidate: false })
  })

  it('withdrawMovement', async () => {
    expect(await withdrawMovement({ id: 'mv-1', reason: 'mistake' })).toEqual({ ok: true })
    expect(lastArgs()).toMatchObject({ toStatus: 'withdrawn', revalidate: false })
  })

  it('bulkTransitionMovements (every row)', async () => {
    const r = await bulkTransitionMovements({ ids: ['mv-1', 'mv-2'], toStatus: 'acknowledged', fromStatus: 'pending' })
    expect(r).toEqual({ ok: true, results: [{ id: 'mv-1', ok: true }, { id: 'mv-2', ok: true }] })
    expect(mocks.transitionMovement).toHaveBeenCalledTimes(2)
    for (const call of mocks.transitionMovement.mock.calls) {
      expect(call[0]).toMatchObject({ revalidate: false })
    }
  })
})
