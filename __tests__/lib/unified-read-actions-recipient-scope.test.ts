import { beforeEach, describe, expect, it, vi } from 'vitest'

// RLS lets an ADMIN update every supervisor_notifications row
// (supervisor_notifications_admin_all), and the unified admin inbox can hold
// supervisor-sourced items — so the supervisor branch of both writes carries an
// explicit recipient_user_id = caller filter. The `notifications` (personal)
// branch needs none: its only policies are own-row. Each test drives the
// success path and asserts the ok result, so a never-reached update can't pass
// vacuously.

const mocks = vi.hoisted(() => ({
  calls: [] as { method: string; args: unknown[] }[],
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({})) }))
vi.mock('@/lib/notifications/bell-cache', () => ({ invalidateBellCache: vi.fn() }))

function makeClient() {
  const q: Record<string, unknown> = {}
  for (const m of ['update', 'upsert', 'delete', 'eq', 'in']) {
    q[m] = (...args: unknown[]) => { mocks.calls.push({ method: m, args }); return q }
  }
  q.then = (resolve: (v: unknown) => unknown) => resolve({ error: null })
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    from: (table: string) => { mocks.calls.push({ method: 'from', args: [table] }); return q },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeClient() }))

import { markReadUnified, markUnreadUnified } from '@/lib/notifications/unified-read-actions'

const supervisorItems = [{ source: 'supervisor' as const, id: 's-1' }]
const eqFilters = () => mocks.calls.filter((c) => c.method === 'eq').map((c) => c.args)
// The write must still name the rows asked for — a recipient filter alone
// would mark the caller's WHOLE supervisor inbox.
const inFilters = () => mocks.calls.filter((c) => c.method === 'in').map((c) => c.args)

beforeEach(() => { mocks.calls.length = 0 })

describe('unified read actions: supervisor rows are limited to the caller', () => {
  it('markReadUnified filters supervisor_notifications by the caller as recipient', async () => {
    expect(await markReadUnified(supervisorItems, { revalidate: false })).toEqual({ ok: true })
    expect(mocks.calls[0]).toEqual({ method: 'from', args: ['supervisor_notifications'] })
    expect(eqFilters()).toEqual([['recipient_user_id', 'admin-1']])
    expect(inFilters()).toEqual([['id', ['s-1']]])
  })

  it('markUnreadUnified filters supervisor_notifications by the caller as recipient', async () => {
    expect(await markUnreadUnified(supervisorItems)).toEqual({ ok: true })
    expect(mocks.calls[0]).toEqual({ method: 'from', args: ['supervisor_notifications'] })
    expect(eqFilters()).toEqual([['recipient_user_id', 'admin-1']])
    expect(inFilters()).toEqual([['id', ['s-1']]])
  })
})
