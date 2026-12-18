import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ deliveryFails: false }))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/auth', () => ({ getAdminContext: async () => ({ isSuperAdmin: true }) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => null }))
vi.mock('@/lib/dashboard/fetch-keyset-rows', () => ({
  fetchKeysetRows: async () => ({
    rows: [{ id: 'l1', created_at: '2026-12-01T01:00:00Z', status: 'sent', reason: '', to_email: 'a@example.test', source: 'x', kind: null, subject: 'Hi', error: null, provider_message_id: 'msg-1', resource_type: null, resource_id: null }],
    truncated: false,
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    from: (table: string) => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'order', 'range']) q[m] = () => q
      q.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
        Promise.resolve(
          table === 'email_delivery_events' && h.deliveryFails
            ? { data: null, error: { message: 'delivery table down' }, status: 500 }
            : table === 'email_delivery_events'
              ? { data: [{ provider_message_id: 'msg-1', event_type: 'delivered', recipients: ['a@example.test'], occurred_at: '2026-12-01T01:05:00Z', bounce_type: null, bounce_sub_type: null, bounce_message: null }], error: null, status: 200 }
              : { data: [], error: null, status: 200 },
        ).then(res, rej)
      return q
    },
  }),
}))

import { GET } from '../email-log/export/route'

const req = () => ({ nextUrl: new URL('http://localhost/dashboard/admin/notifications/email-log/export') }) as never

beforeEach(() => { h.deliveryFails = false; vi.spyOn(console, 'error').mockImplementation(() => {}) })

describe('email log CSV export', () => {
  // Catches: a failed delivery-status read downloading as a 200 CSV with a blank Delivery column on every row (issue #286).
  it('answers an error, not a CSV, when the delivery lookup fails', async () => {
    h.deliveryFails = true
    const res = await GET(req())
    expect(res.status).toBe(500)
    const body = await res.text()
    expect(body).toContain('Export failed')
    expect(body).not.toContain('delivery table down')
  })

  // Catches: a 200 CSV whose Delivery column is blank although the lookup worked (successful results discarded).
  it('still exports when the delivery lookup works, with the delivery status in the row', async () => {
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toContain('text/csv')
    const body = await res.text()
    expect(body).toContain('msg-1')
    expect(body).toContain('1 delivered')
  })
})
