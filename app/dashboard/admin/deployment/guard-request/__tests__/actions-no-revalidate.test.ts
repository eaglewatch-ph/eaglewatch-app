import { beforeEach, describe, expect, it, vi } from 'vitest'

// approve / materializeNow / flag / unflag / postComment must NOT revalidatePath:
// every caller router.refresh()es, and any revalidatePath in an action makes its
// response carry a second full render of the route. Each test drives the SUCCESS
// path and asserts the ok result, so a never-reached success can't pass vacuously.

const mocks = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  req: { current: null as Record<string, unknown> | null },
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({})) }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async () => ({ ok: true, access: { isAdmin: true } })),
}))
vi.mock('@/lib/guard-requests/status-transitions', () => ({
  transitionStatus: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@/lib/guard-requests/notifications', () => ({
  fanOutNotifications: vi.fn(async () => undefined),
}))
vi.mock('@/lib/guard-requests/actions', () => ({ cancelRequest: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    from: (table: string) => {
      const q = {
        select: () => q,
        eq: () => q,
        single: async () =>
          table === 'profiles'
            ? { data: { status: 'active', roles: ['admin'] }, error: null }
            : { data: mocks.req.current, error: null },
        maybeSingle: async () => ({ data: { status: 'active' }, error: null }),
        insert: async () => ({ error: null }),
      }
      return q
    },
    rpc: async () => ({ error: null }),
  }),
}))

import { approveRequest, materializeNow, flagRequest, unflagRequest, postComment } from '../actions'

function request(status: string) {
  return {
    id: 'req-1', status, request_type: 'vacation_leave', subject_guard_id: 'g1',
    filing_supervisor_id: 'sup-1', detachment_id: 'd1', start_date: '2000-01-01',
    end_date: '2000-01-05', admin_note: null, materialized_movement_id: null,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('guard-request admin actions — no revalidatePath (callers router.refresh)', () => {
  it('approveRequest', async () => {
    mocks.req.current = request('pending')
    expect(await approveRequest({ request_id: 'req-1', expected: { start_date: '2000-01-01', end_date: '2000-01-05', reason: null } })).toEqual({ ok: true, data: { id: 'req-1' } })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('materializeNow', async () => {
    mocks.req.current = request('approved')
    expect(await materializeNow({ request_id: 'req-1' })).toEqual({ ok: true, data: { id: 'req-1' } })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('flagRequest', async () => {
    mocks.req.current = request('pending')
    expect(await flagRequest({ request_id: 'req-1', reason: 'missing letter' })).toEqual({ ok: true, data: { id: 'req-1' } })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('unflagRequest', async () => {
    mocks.req.current = request('flagged')
    expect(await unflagRequest({ request_id: 'req-1' })).toEqual({ ok: true, data: { id: 'req-1' } })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('postComment', async () => {
    mocks.req.current = request('pending')
    expect(await postComment({ request_id: 'req-1', body: 'hello' })).toEqual({ ok: true, data: { id: 'req-1' } })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
})

describe('guard-request actions — dead bulk actions removed', () => {
  it('no longer exports bulkApprove / bulkCancel', async () => {
    const mod = (await import('../actions')) as Record<string, unknown>
    expect(mod.bulkApprove).toBeUndefined()
    expect(mod.bulkCancel).toBeUndefined()
    // the live bulk path is still there
    expect(typeof mod.bulkTransitionRequests).toBe('function')
  })
})
