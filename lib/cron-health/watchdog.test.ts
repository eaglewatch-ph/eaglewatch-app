// #2208: the escalation pass stamps escalated_at on the original alert rows only AFTER the escalation was actually delivered.
// notifyAdmins swallows a failed admin_notifications insert, so its result is checked; an undelivered one retries next hour.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('./read', () => ({ readCronHealth: async () => [] }))
vi.mock('./registry', () => ({ MONITORED_CRONS: [] }))
vi.mock('./settings', () => ({ parseEscalationHours: () => 24, ESCALATION_HOURS_KEY: 'k', isSnoozedUntil: () => false }))
vi.mock('./escalation', async (orig) => ({
  ...(await orig<typeof import('./escalation')>()),
  planEscalations: () => [{ job: 'job1', ageHours: 30, rowIds: ['n1'], oldestCreatedAt: '2026-10-01T00:00:00Z' }],
}))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ enabled: true }) }))

const stamp = vi.fn()
let stampError: unknown = null
// The group-stamp function (#3173). Default: not applied yet, so the tests below run the per-row fallback exactly as before.
const MISSING_FN = { code: 'PGRST202', message: 'Could not find the function public.stamp_cron_escalations in the schema cache' }
const rpc = vi.fn()
const sb = {
  rpc: (...a: unknown[]) => rpc(...a),
  from: (t: string) => {
    if (t === 'admin_notifications') {
      let updating = false
      const q: Record<string, unknown> = {
        then: (res: (v: unknown) => unknown) => res({ data: [{ id: 'n1', created_at: '2026-10-01T00:00:00Z', payload: {} }], error: updating ? stampError : null }),
        update: (...a: unknown[]) => { stamp(...a); updating = true; return q },
      }
      for (const m of ['select', 'eq', 'lt', 'order', 'limit']) q[m] = () => q
      return q
    }
    const q: Record<string, unknown> = { maybeSingle: async () => ({ data: { value: '24' } }), upsert: async () => ({ error: null }) }
    for (const m of ['select', 'eq', 'in']) q[m] = () => q
    return q
  },
} as never

import { runCronHealthWatchdog } from './watchdog'

beforeEach(() => {
  vi.clearAllMocks()
  stampError = null
  rpc.mockResolvedValue({ data: null, error: MISSING_FN })
  notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
})

describe('runCronHealthWatchdog: escalation delivery before the stamp (#2208)', () => {
  it('delivered: the original rows are stamped escalated', async () => {
    const out = await runCronHealthWatchdog(sb)
    expect(out).toMatchObject({ escalated: 1, errors: [] })
    expect(stamp).toHaveBeenCalledTimes(1)
  })
  it('in-app row not written: not counted, rows NOT stamped (they retry next hour), the job is reported', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: null, emailSent: false })
    const out = await runCronHealthWatchdog(sb)
    expect(out).toMatchObject({ escalated: 0, errors: ['escalation:job1'] })
    expect(stamp).not.toHaveBeenCalled()
  })
  it('in-app not expected (kind or channel off): nothing to retry, rows are stamped', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: false, inAppRowId: null, emailSent: false })
    const out = await runCronHealthWatchdog(sb)
    expect(out).toMatchObject({ escalated: 1, errors: [] })
    expect(stamp).toHaveBeenCalledTimes(1)
  })
  it('in-app row missing but the [CRITICAL] email went out: rows ARE stamped (no hourly re-send), the job is still reported', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: null, emailSent: true })
    const out = await runCronHealthWatchdog(sb)
    expect(out).toMatchObject({ escalated: 1, errors: ['escalation:job1'] })
    expect(stamp).toHaveBeenCalledTimes(1)
  })
  // #3169: a failed stamp re-runs the pass the next hour; the repeat must carry the same text and provider key so the provider drops it.
  it('two passes for one episode at different hours send the same subject, body and provider key', async () => {
    stampError = { code: '42501', message: 'x' }
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-10-02T01:00:00Z'))
      await runCronHealthWatchdog(sb)
      vi.setSystemTime(new Date('2026-10-02T02:00:00Z'))
      await runCronHealthWatchdog(sb)
    } finally {
      vi.useRealTimers()
    }
    expect(notifyAdmins).toHaveBeenCalledTimes(2)
    const [a, b] = notifyAdmins.mock.calls.map((c) => c[0] as { title: string; body: string; idempotencyBase: string })
    expect(a.idempotencyBase).toBe('cron.health_escalation:n1')
    expect(b).toMatchObject({ title: a.title, body: a.body, idempotencyBase: a.idempotencyBase })
  })
  // #3173: per-row stamps could stamp only part of a group and re-key the next pass's escalation email.
  it('group stamp function applied: the whole group is stamped in one rpc call, with no per-row update', async () => {
    rpc.mockResolvedValue({ data: 1, error: null })
    const out = await runCronHealthWatchdog(sb)
    expect(out).toMatchObject({ escalated: 1, errors: [] })
    expect(rpc).toHaveBeenCalledWith('stamp_cron_escalations', { p_ids: ['n1'], p_stamp: expect.any(String) })
    expect(stamp).not.toHaveBeenCalled()
  })
  it('group stamp function missing (migration not applied yet): falls back to the per-row stamp', async () => {
    const out = await runCronHealthWatchdog(sb)
    expect(out).toMatchObject({ escalated: 1, errors: [] })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(stamp).toHaveBeenCalledTimes(1)
  })
  it('group stamp function fails for another reason: counted as a failed stamp, no per-row fallback', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'permission denied' } })
    const out = await runCronHealthWatchdog(sb)
    expect(out).toMatchObject({ escalated: 0, errors: ['escalation:job1'] })
    expect(stamp).not.toHaveBeenCalled()
  })
  it('stamp update returns an error: reported by job code only, not counted as escalated', async () => {
    stampError = { code: '42501', message: 'secret detail' }
    const out = await runCronHealthWatchdog(sb)
    expect(out).toMatchObject({ escalated: 0, errors: ['escalation:job1'] })
    expect(JSON.stringify(out)).not.toContain('secret detail')
  })
})
