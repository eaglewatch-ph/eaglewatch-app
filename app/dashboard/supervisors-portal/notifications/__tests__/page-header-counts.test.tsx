import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

// The header counts must be the user's REAL totals, not the length of the 100-row page the list loads. The fake
// answers `select(cols, { head: true })` with `{ data: null, count }` computed from the filtered rows, and a flag
// makes the head queries fail so the loaded-row fallback is pinned too.
const { rows, inboxSpy, fake } = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  inboxSpy: vi.fn(),
  fake: { headError: false, headQueries: 0 },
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
      let max = Infinity
      const q = {
        select: (_cols?: string, opts?: { head?: boolean }) => { head = opts?.head === true; if (head) fake.headQueries++; return q },
        eq: (col: string, v: unknown) => { data = data.filter((r) => table !== 'supervisor_notifications' || r[col] === v); return q },
        is: (col: string, v: null) => { data = data.filter((r) => r[col] === v); return q },
        order: () => q,
        limit: (n: number) => { max = n; return q },
        then: (res: (v: { data: unknown[] | null; count?: number; error: unknown }) => unknown) =>
          res(head
            ? (fake.headError
              ? { data: null, count: 5, error: { message: 'boom' } }
              : { data: null, count: data.length, error: null })
            : { data: data.slice(0, max), error: null }),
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
  fake.headError = false
  fake.headQueries = 0
  rows.length = 0
  // 130 rows for u1: 40 read, 5 dismissed, 85 unread. Read rows come first, so the 100-row page holds 40 read + 60 unread.
  for (let i = 0; i < 40; i++) rows.push(row(`r${i}`, { read_at: '2026-10-05T23:30:00Z' }))
  for (let i = 0; i < 85; i++) rows.push(row(`u${i}`))
  for (let i = 0; i < 5; i++) rows.push(row(`d${i}`, { dismissed_at: '2026-10-05T23:40:00Z' }))
  // Someone else's unread rows must never be counted.
  for (let i = 0; i < 7; i++) rows.push(row(`o${i}`, { recipient_user_id: 'u2' }))
})

describe('supervisor inbox header counts', () => {
  it('shows the real unread and total counts, not the length of the loaded page', async () => {
    render(await NotificationsPage())
    const props = inboxSpy.mock.calls.at(-1)?.[0] as { items: unknown[] }
    expect(props.items).toHaveLength(100)
    expect(fake.headQueries).toBe(2)
    expect(screen.getByText('85 unread · 125 total')).toBeTruthy()
  })

  // The error path ALSO carries a (bogus) non-null count: only the `.error ||` half of the fallback keeps it out.
  it('falls back to the loaded rows when the count queries fail, even if they still return a count', async () => {
    fake.headError = true
    render(await NotificationsPage())
    expect(screen.getByText('60 unread · 100 total')).toBeTruthy()
  })
})
