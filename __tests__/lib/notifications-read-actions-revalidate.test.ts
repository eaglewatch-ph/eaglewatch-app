import { beforeEach, describe, expect, it, vi } from 'vitest'

// One render per click: the admin inbox read/ack actions' UI callers all
// router.refresh() on success, so the actions must not revalidatePath (it makes
// the action response carry a second full render). markReadUnified is the one
// flagged action — the bell's tap/swipe callers don't refresh and rely on it.
// Every test drives the SUCCESS path and asserts it.

const { revalidatePath } = vi.hoisted(() => ({ revalidatePath: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({})) }))
vi.mock('@/lib/notifications/bell-cache', () => ({ invalidateBellCache: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => {}),
  AUDIT_ACTIONS: { admin_notification: { acknowledge: 'a', unacknowledge: 'u' } },
}))

// Chainable, awaitable builder: every method returns it; awaiting resolves ok.
function builder(rows: unknown[] = []) {
  const b: any = {}
  for (const m of ['select', 'update', 'upsert', 'delete', 'eq', 'in', 'is']) b[m] = () => b
  b.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(res)
  return b
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: (t: string) => builder(t === 'v_admin_inbox' ? [{ id: 'n1' }] : []),
  }),
}))

import { markReadUnified, markUnreadUnified } from '@/lib/notifications/unified-read-actions'
import { markAllRead, unacknowledgeNotification } from '@/lib/notifications/inbox-read-actions'
import { acknowledgeNotifications } from '@/app/dashboard/admin/notifications/actions'

beforeEach(() => revalidatePath.mockClear())

describe('admin notification actions revalidate', () => {
  it('markReadUnified: default revalidates', async () => {
    expect(await markReadUnified([{ source: 'admin', id: 'n1' }])).toEqual({ ok: true })
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard/admin/notifications')
  })
  it('markReadUnified: revalidate:false stays quiet', async () => {
    expect(await markReadUnified([{ source: 'admin', id: 'n1' }], { revalidate: false })).toEqual({ ok: true })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
  it('markUnreadUnified does not revalidate', async () => {
    expect(await markUnreadUnified([{ source: 'admin', id: 'n1' }])).toEqual({ ok: true })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
  it('markAllRead (via markRead) does not revalidate', async () => {
    expect(await markAllRead()).toEqual({ ok: true })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
  it('unacknowledgeNotification does not revalidate', async () => {
    expect(await unacknowledgeNotification('n1')).toEqual({ ok: true })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
  it('acknowledgeNotifications does not revalidate', async () => {
    expect(await acknowledgeNotifications(['n1'])).toEqual({ ok: true })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})
