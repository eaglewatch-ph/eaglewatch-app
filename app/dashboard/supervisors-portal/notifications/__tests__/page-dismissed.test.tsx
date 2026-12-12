import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

// The inbox page must drop dismissed rows before its limit (InboxList renders
// the server's rows after every write, so a dismissed row would pop back),
// keep one order for rows that share a timestamp (id tie-break), and map real
// rows into what InboxList gets. page-dismissed-filter.test.tsx pins the
// filter too; this file adds the order and the row mapping.

const calls: { method: string; args: unknown[] }[] = []
const tables: string[] = []
const received = vi.hoisted(() => ({ items: null as unknown }))

vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdminPage: async () => ({ userId: 'viewer-1' }) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-10-06T01:00:00Z') }))
vi.mock('../InboxList', () => ({ InboxList: ({ items }: { items: unknown }) => { received.items = items; return null } }))
vi.mock('../SupervisorNotificationsNewItemsBanner', () => ({ SupervisorNotificationsNewItemsBanner: () => null }))

const ROWS = [
  {
    id: 'n-2', kind: 'dar_missing', priority: 'high', title: 'DAR missing', body: 'No DAR yet',
    payload: { dar_date: '2026-10-05' }, read_at: null, dismissed_at: null, detachment_id: 'd-1',
    created_at: '2026-10-06T00:30:00+00:00', detachments: { name: 'Inoza Tower' },
  },
  {
    id: 'n-1', kind: 'post_uncovered', priority: 'medium', title: 'Post uncovered', body: '',
    payload: null, read_at: '2026-10-06T00:20:00+00:00', dismissed_at: null, detachment_id: null,
    created_at: '2026-10-06T00:10:00+00:00', detachments: null,
  },
]

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      tables.push(table)
      const builder: Record<string, unknown> = {}
      let head = false
      let unreadOnly = false
      for (const m of ['select', 'eq', 'is', 'order', 'limit']) {
        builder[m] = (...args: unknown[]) => {
          if (m === 'is' && args[0] === 'read_at') unreadOnly = true
          if (m === 'select') head = (args[1] as { head?: boolean } | undefined)?.head === true
          if (table === 'supervisor_notifications') calls.push({ method: m, args })
          return builder
        }
      }
      builder.then = (resolve: (v: unknown) => void) => resolve(
        table === 'notification_registry'
          ? { data: [{ key: 'post_uncovered', topic: 'deployment' }, { key: 'dar_missing', topic: null }], error: null }
          // Head selects answer { data: null, count } from the rows the fake holds (2, one of them unread).
          : head
            ? { data: null, count: unreadOnly ? ROWS.filter((r) => !r.read_at).length : ROWS.length, error: null }
            : { data: ROWS, error: null },
      )
      return builder
    },
  }),
}))

import NotificationsPage from '../page'

beforeEach(() => {
  calls.length = 0
  tables.length = 0
  received.items = null
})

describe('supervisor inbox page query', () => {
  it('reads the viewer\'s own undismissed rows, newest first with an id tie-break, before the limit', async () => {
    await NotificationsPage()
    expect(tables).toContain('supervisor_notifications')
    const dismissed = calls.findIndex((c) => c.method === 'is' && c.args[0] === 'dismissed_at' && c.args[1] === null)
    const limit = calls.findIndex((c) => c.method === 'limit')
    expect(dismissed).toBeGreaterThanOrEqual(0)
    expect(dismissed).toBeLessThan(limit)
    expect(calls).toContainEqual({ method: 'eq', args: ['recipient_user_id', 'viewer-1'] })
    expect(calls.filter((c) => c.method === 'order').map((c) => c.args)).toEqual([
      ['created_at', { ascending: false }],
      ['id', { ascending: false }],
    ])
  })

  it('maps the rows into what InboxList renders (detachment name, registry topic, payload default)', async () => {
    const html = renderToStaticMarkup(await NotificationsPage())
    expect(received.items).toEqual([
      {
        id: 'n-2', kind: 'dar_missing', priority: 'high', title: 'DAR missing', body: 'No DAR yet',
        payload: { dar_date: '2026-10-05' }, read_at: null, dismissed_at: null, detachment_id: 'd-1',
        detachment_name: 'Inoza Tower', topic: '', created_at: '2026-10-06T00:30:00+00:00',
      },
      {
        id: 'n-1', kind: 'post_uncovered', priority: 'medium', title: 'Post uncovered', body: '',
        payload: {}, read_at: '2026-10-06T00:20:00+00:00', dismissed_at: null, detachment_id: null,
        detachment_name: null, topic: 'deployment', created_at: '2026-10-06T00:10:00+00:00',
      },
    ])
    expect(html).toContain('1 unread · 2 total')
  })
})
