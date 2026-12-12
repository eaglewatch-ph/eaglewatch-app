import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => ({
  updates: [] as Array<{ table: string; values: unknown }>,
  inserts: [] as Array<{ table: string; values: unknown }>,
  sendEmail: vi.fn(),
  today: vi.fn(),
}))

vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: (sb: unknown, req: Request) => unknown) => (req: Request) =>
    handler({
      from: (table: string) => {
        const q: Record<string, unknown> = {}
        for (const m of ['select', 'not', 'order', 'eq']) q[m] = () => q
        // website_inquiries list read resolves on limit(); the per-row re-read on maybeSingle().
        q.limit = async () => ({
          data: [{ id: 'inq-1', company: 'Acme Test Co', contact_person: null, email: null, assigned_to: null, site_details: null,
            meta: { survey: { date: '2026-11-20', note: null, at: '', by: null } } }],
          error: null,
        })
        q.maybeSingle = async () => ({ data: { meta: {} }, error: null })
        q.insert = async (values: unknown) => { h.inserts.push({ table, values }); return { error: null } }
        q.update = (values: unknown) => { h.updates.push({ table, values }); return q }
        return q
      },
    }, req),
}))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: h.sendEmail }))
vi.mock('@/lib/datetime/pht', async (orig) => ({ ...(await orig<typeof import('@/lib/datetime/pht')>()), todayPHT: h.today }))

import { GET } from '../route'
const run = () => GET(new Request('http://x/api/cron/website-survey-reminders')) as unknown as Promise<Record<string, unknown>>

const ENV_KEYS = ['EMAIL_NOTIFICATIONS_ENABLED', 'RESEND_API_KEY', 'LEADS_INQUIRY_RECIPIENTS'] as const
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  vi.clearAllMocks()
  h.updates.length = 0
  h.inserts.length = 0
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
  process.env.RESEND_API_KEY = 'test-key'
  delete process.env.LEADS_INQUIRY_RECIPIENTS
  h.today.mockReturnValue('2026-11-19')
})
afterEach(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
})

describe('website-survey-reminders route', () => {
  // Failure caught: a missing recipient env recorded as a green run, or the reminder stamped though no e-mail went out.
  it('no assignee, recipient env unset, e-mail enabled ⇒ degraded naming the env key, no e-mail, no survey_reminded_for stamp', async () => {
    const out = await run()
    expect(out).toMatchObject({ due: 1, notified: 1, emailed: 0, failed: 1, degraded: true })
    expect(String(out.degraded_detail)).toContain('LEADS_INQUIRY_RECIPIENTS')
    expect(h.inserts).toHaveLength(1) // the admin-bell row is still written
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(h.updates.filter((u) => u.table === 'website_inquiries')).toEqual([])
  })
})
