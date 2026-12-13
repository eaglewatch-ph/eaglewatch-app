import { beforeEach, describe, expect, it, vi } from 'vitest'

// cancelRequest / unapproveRequest must NOT revalidatePath: every caller
// router.refresh()es, and a revalidatePath here renders the route twice per
// click. The success result is asserted so an early return can't pass vacuously.

const mocks = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  req: { current: null as Record<string, unknown> | null },
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
// The Deployment edit gate (cancel / undo-approval, admin path) is covered in actions.atomic-writes.test.ts; here the admin is an editor.
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdmin: vi.fn(async () => ({ isAdmin: true })),
  assertDetachmentAccess: vi.fn(async () => true),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(), rateLimitError: vi.fn() }))
vi.mock('../status-transitions', () => ({ transitionStatus: vi.fn(async () => ({ ok: true })) }))
vi.mock('../notifications', () => ({
  fanOutNotifications: vi.fn(async () => undefined),
  COGUARD_EXCLUDED_STATUS_IN_LIST: '(x)',
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    from: () => {
      const q = {
        select: () => q,
        eq: () => q,
        single: async () => ({ data: mocks.req.current, error: null }),
      }
      return q
    },
  }),
}))

import { cancelRequest, unapproveRequest } from '../actions'

function request(status: string) {
  return {
    id: 'req-1', status, materialized_movement_id: null, subject_guard_id: 'g1',
    request_type: 'vacation_leave', filing_supervisor_id: 'sup-1', detachment_id: 'd1',
    start_date: '2000-01-01', end_date: '2000-01-05',
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('guard-requests lib actions — no revalidatePath (callers router.refresh)', () => {
  it('cancelRequest', async () => {
    mocks.req.current = request('pending')
    expect(await cancelRequest({ request_id: 'req-1', reason: 'no longer needed' })).toEqual({ ok: true, data: { id: 'req-1' } })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('unapproveRequest', async () => {
    mocks.req.current = request('approved')
    expect(await unapproveRequest({ request_id: 'req-1' })).toEqual({ ok: true, data: { id: 'req-1', rolledBack: false } })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
})
