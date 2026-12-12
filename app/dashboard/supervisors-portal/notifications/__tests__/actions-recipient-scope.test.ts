import { beforeEach, describe, expect, it, vi } from 'vitest'

// RLS lets an ADMIN update every supervisor_notifications row
// (supervisor_notifications_admin_all). An admin opening the portal bell must
// still only touch their OWN notifications, so every write carries an explicit
// recipient_user_id = caller filter. Each test drives the success path and
// asserts the ok result, so a never-reached update can't pass vacuously.

const mocks = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  calls: [] as { method: string; args: unknown[] }[],
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdmin: vi.fn(async () => ({ userId: 'admin-1', isAdmin: true })),
}))

function makeClient() {
  const q: Record<string, unknown> = {}
  for (const m of ['update', 'eq', 'is']) {
    q[m] = (...args: unknown[]) => { mocks.calls.push({ method: m, args }); return q }
  }
  q.then = (resolve: (v: unknown) => unknown) => resolve({ error: null })
  return { from: (table: string) => { mocks.calls.push({ method: 'from', args: [table] }); return q } }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeClient() }))

import {
  markAllNotificationsRead,
  markNotificationDismissed,
  markNotificationRead,
} from '../actions'

const eqFilters = () => mocks.calls.filter((c) => c.method === 'eq').map((c) => c.args)

beforeEach(() => {
  mocks.calls.length = 0
  mocks.revalidatePath.mockClear()
})

describe('supervisor notification writes are limited to the caller', () => {
  it('markNotificationRead filters by id AND the caller as recipient', async () => {
    expect(await markNotificationRead('n-1')).toEqual({ ok: true })
    expect(mocks.calls[0]).toEqual({ method: 'from', args: ['supervisor_notifications'] })
    expect(eqFilters()).toEqual([['id', 'n-1'], ['recipient_user_id', 'admin-1']])
  })

  it('markNotificationDismissed filters by id AND the caller as recipient', async () => {
    expect(await markNotificationDismissed('n-2')).toEqual({ ok: true })
    expect(eqFilters()).toEqual([['id', 'n-2'], ['recipient_user_id', 'admin-1']])
  })

  it('markAllNotificationsRead only touches the caller\'s rows', async () => {
    expect(await markAllNotificationsRead({ revalidate: false })).toEqual({ ok: true })
    expect(eqFilters()).toEqual([['recipient_user_id', 'admin-1']])
  })
})
