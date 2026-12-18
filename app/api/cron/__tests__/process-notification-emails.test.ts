import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The outbox email cron (#265): how a failing send is recorded and which rows a run reads. The notifications table is an in-memory fake that honours the filters and the order the route sends.

type Row = { id: string; recipient_id: string; kind: string; email_attempts: number; email_retry_at: string | null; stamped?: boolean }
const h = vi.hoisted(() => ({ sendEmail: vi.fn(), logEmailSend: vi.fn(), rows: [] as unknown[], reads: [] as string[][] }))
const rows = () => h.rows as Row[]

vi.mock('server-only', () => ({}))
vi.mock('@/lib/cron-health/with-cron-health', () => ({ withCronHealth: (_cron: unknown, handler: (sb: unknown) => unknown) => () => handler(fakeSb()) }))
vi.mock('@/lib/cron-health/registry', () => ({ processNotificationEmails: { key: 'process-notification-emails' } }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: h.sendEmail }))
vi.mock('@/lib/notifications/email-log', () => ({ logEmailSend: h.logEmailSend }))
vi.mock('@/lib/notifications/emailable-kinds', () => ({ emailableKindsForRows: async (kinds: string[]) => new Set(kinds) }))
vi.mock('@/lib/notifications/templates', () => ({ buildEmailContent: () => ({ subject: 's', html: '<p>h</p>' }) }))

const request = { id: 'q-1', request_type: 'leave', start_date: '2027-03-01', end_date: '2027-03-02', status: 'approved', employees: { full_name: 'Test Guard' }, detachments: { name: 'Test Site' } }

function fakeSb() {
  return {
    from: (table: string) => {
      if (table === 'profiles') return { select: () => ({ in: () => Promise.resolve({ data: [{ id: 'u-1', email: 'a@pgtap.invalid' }], error: null }) }) }
      let below = Infinity
      let dueAt: string | null = null
      const orders: string[] = []
      let patch: Record<string, unknown> | null = null
      const q: Record<string, unknown> = {}
      q.select = () => q
      q.update = (p: Record<string, unknown>) => { patch = p; return q }
      q.is = () => q
      q.in = (c: string, ids: string[]) => {
        if (!patch) return q
        for (const r of rows()) if (c === 'id' && ids.includes(r.id)) r.stamped = true
        return Promise.resolve({ error: null })
      }
      q.lt = (_c: string, v: number) => { below = v; return q }
      q.or = (f: string) => { dueAt = /email_retry_at\.lte\.([^,]+)/.exec(f)?.[1] ?? null; return q }
      q.order = (c: string) => { orders.push(c); return q }
      q.eq = (_c: string, id: string) => {
        const r = rows().find((x) => x.id === id)
        if (r && patch && 'email_attempts' in patch) { r.email_attempts = patch.email_attempts as number; r.email_retry_at = patch.email_retry_at as string | null }
        if (r && patch && 'email_sent_at' in patch) r.stamped = true
        return Promise.resolve({ error: null })
      }
      q.limit = (n: number) => {
        const key = (r: Row, c: string) => (c === 'email_attempts' ? String(r.email_attempts).padStart(8, '0') : c === 'created_at' ? String(rows().indexOf(r)).padStart(8, '0') : r.id)
        const hit = rows()
          .filter((r) => !r.stamped && r.email_attempts < below && (r.email_retry_at === null || (dueAt !== null && r.email_retry_at <= dueAt)))
          .sort((a, b) => { for (const c of orders) { const x = key(a, c); const y = key(b, c); if (x < y) return -1; if (x > y) return 1 } return 0 })
          .slice(0, n)
        h.reads.push(hit.map((r) => r.id))
        return Promise.resolve({ data: hit.map((r) => ({ ...r, payload: {}, related_request_id: 'q-1', created_at: 'x', guard_requests: request })), error: null })
      }
      return q
    },
  }
}

import { GET } from '../process-notification-emails/route'

const NOW = new Date('2027-03-02T01:00:00.000Z')
const MIN = 60_000
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString()
const row = (id: string, extra: Partial<Row> = {}): Row => ({ id, recipient_id: 'u-1', kind: 'request_materialized', email_attempts: 0, email_retry_at: null, ...extra })
const run = async () => (GET as unknown as () => Promise<Record<string, unknown>>)()

beforeEach(() => {
  h.rows = []
  h.reads = []
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
  vi.stubEnv('RESEND_API_KEY', 're_test_synthetic')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  h.sendEmail.mockResolvedValue({ ok: true })
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.useRealTimers() })

describe('process-notification-emails cron: a failing send is parked', () => {
  // failure caught: a hard failure leaving the row as it was, so it is read first again at the next run (50 of them fill the batch for ever and no newer email is sent)
  it('gives a failing row attempts + 1 and a retry time instead of re-reading it first next run', async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'provider down' })
    h.rows = [row('n1')]
    const out = await run()
    expect(out).toMatchObject({ sent: 0, failed: 1, gave_up: 0 })
    expect(rows()[0]).toMatchObject({ email_attempts: 1, email_retry_at: at(30 * MIN) })
    expect(rows()[0].stamped).toBeUndefined()
    h.sendEmail.mockClear()
    vi.setSystemTime(at(10 * MIN))
    await run()
    expect(h.sendEmail).not.toHaveBeenCalled()
  })

  // failure caught: rows at the attempt limit or not yet due still filling the batch of 50, or retried rows going ahead of fresh ones
  it('reads only due rows below 5 attempts and puts fresh rows before retried ones', async () => {
    const waiting = Array.from({ length: 50 }, (_, i) => row(`w${i}`, { email_attempts: 1, email_retry_at: at(20 * MIN) }))
    h.rows = [row('r1', { email_attempts: 2, email_retry_at: at(-1 * MIN) }), row('x1', { email_attempts: 5 }), ...waiting, row('f1'), row('f2')]
    const out = await run()
    expect(h.reads[0]).toEqual(['f1', 'f2', 'r1'])
    expect(out).toMatchObject({ sent: 3, failed: 0 })
  })

  // failure caught: the 5th failure retried for ever, or dropped without a trace nobody can see
  it('logs the 5th failure once as given up, counts it and says so in the run detail', async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'provider down' })
    h.rows = [row('n4', { email_attempts: 3 }), row('n5', { email_attempts: 4 })]
    const out = await run()
    expect(out).toMatchObject({ failed: 2, gave_up: 1, degraded: true })
    expect(String(out.degraded_detail)).toMatch(/1 email given up after 5 failed sends/)
    expect(rows().find((r) => r.id === 'n5')).toMatchObject({ email_attempts: 5, email_retry_at: null })
    expect(rows().find((r) => r.id === 'n4')).toMatchObject({ email_attempts: 4, email_retry_at: at(720 * MIN) })
    expect(h.logEmailSend).toHaveBeenCalledTimes(1)
    expect(h.logEmailSend).toHaveBeenCalledWith(expect.objectContaining({ kind: 'request_materialized', status: 'failed', resourceId: 'n5' }))
  })
})
