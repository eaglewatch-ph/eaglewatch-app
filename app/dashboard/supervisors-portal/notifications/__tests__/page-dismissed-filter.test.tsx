import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

// The inbox overlay settles by dropping its entry and refreshing, after which the list shows exactly what the page
// loader sent. A dismissed row must therefore never be in the loader's rows (the bell and the badge already exclude
// them): this fake applies the page's filters to a table that HOLDS a dismissed row, so dropping the filter shows.
const { rows, inboxSpy } = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  inboxSpy: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdminPage: vi.fn(async () => ({ userId: 'u1' })) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => 0 }))
vi.mock('../SupervisorNotificationsNewItemsBanner', () => ({ SupervisorNotificationsNewItemsBanner: () => null }))
vi.mock('../InboxList', () => ({ InboxList: (props: unknown) => { inboxSpy(props); return null } }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      let data: Array<Record<string, unknown>> = table === 'supervisor_notifications' ? [...rows] : []
      let head = false
      const q = {
        select: (_cols?: string, opts?: { head?: boolean }) => { head = opts?.head === true; return q },
        eq: (col: string, v: unknown) => { data = data.filter((r) => table !== 'supervisor_notifications' || r[col] === v); return q },
        is: (col: string, v: null) => { data = data.filter((r) => r[col] === v); return q },
        order: () => q,
        limit: () => q,
        // A head select resolves { data: null, count } from the filtered rows, like PostgREST.
        then: (res: (v: { data: unknown[] | null; count?: number; error: null }) => unknown) =>
          res(head ? { data: null, count: data.length, error: null } : { data, error: null }),
      }
      return q
    },
  }),
}))

import NotificationsPage from '../page'

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id, kind: 'generic.note', priority: 'medium', title: `T${id}`, body: '', payload: {}, read_at: null,
  dismissed_at: null, detachment_id: null, created_at: '2026-10-05T23:00:00Z', detachments: null,
  recipient_user_id: 'u1', ...over,
})

beforeEach(() => {
  inboxSpy.mockClear()
  rows.length = 0
  rows.push(row('a'), row('b', { read_at: '2026-10-05T23:30:00Z' }), row('gone', { dismissed_at: '2026-10-05T23:40:00Z' }))
})

describe('supervisor inbox page loader', () => {
  it('never sends dismissed rows to the list, and the counts follow', async () => {
    render(await NotificationsPage())
    const props = inboxSpy.mock.calls.at(-1)?.[0] as { items: Array<{ id: string }> }
    expect(props.items.map((i) => i.id)).toEqual(['a', 'b'])
    expect(screen.getByText('1 unread · 2 total')).toBeTruthy()
  })
})
