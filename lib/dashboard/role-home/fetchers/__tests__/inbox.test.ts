import { beforeEach, describe, expect, it, vi } from 'vitest'

// The home Inbox card must count the same rows as the portal bell and tab
// badge: the viewer's own, unread AND not dismissed. Without the dismissed
// filter the card said 5 while the badge said 3.

const mocks = vi.hoisted(() => ({
  queries: [] as { table: string; eq: unknown[][]; is: unknown[][] }[],
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const rec = { table, eq: [] as unknown[][], is: [] as unknown[][] }
      mocks.queries.push(rec)
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'order', 'limit']) q[m] = () => q
      q.eq = (...a: unknown[]) => { rec.eq.push(a); return q }
      q.is = (...a: unknown[]) => { rec.is.push(a); return q }
      q.then = (resolve: (v: unknown) => unknown) => resolve({
        count: 2,
        data: [{ id: 'n1', title: null, body: null, created_at: '2026-10-06T00:00:00Z' }],
      })
      return q
    },
  }),
}))

import { getInboxForViewer } from '../inbox'

beforeEach(() => { mocks.queries.length = 0 })

describe('getInboxForViewer', () => {
  it('filters the count AND the list to the viewer\'s unread, undismissed rows', async () => {
    const res = await getInboxForViewer('viewer-1')
    expect(mocks.queries).toHaveLength(2)
    for (const q of mocks.queries) {
      expect(q.table).toBe('supervisor_notifications')
      expect(q.eq).toEqual([['recipient_user_id', 'viewer-1']])
      expect(q.is).toEqual([['read_at', null], ['dismissed_at', null]])
    }
    expect(res.unread).toBe(2)
    expect(res.latest).toEqual([{ id: 'n1', title: 'Notification', body: '', createdAt: '2026-10-06T00:00:00Z' }])
  })

  it('reads nothing without a viewer', async () => {
    expect(await getInboxForViewer('')).toEqual({ unread: 0, latest: [] })
    expect(mocks.queries).toHaveLength(0)
  })
})
