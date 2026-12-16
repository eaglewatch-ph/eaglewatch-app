import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sendEmail = vi.fn()
const logEmailSend = vi.fn()
const emailableKindsForRows = vi.fn()
vi.mock('@/lib/notifications/email', () => ({ sendEmail: (a: unknown) => sendEmail(a) }))
vi.mock('@/lib/notifications/email-log', () => ({ logEmailSend: (a: unknown) => logEmailSend(a) }))
vi.mock('@/lib/notifications/emailable-kinds', () => ({ emailableKindsForRows: (k: string[]) => emailableKindsForRows(k) }))
vi.mock('@/lib/notifications/templates', () => ({ buildSevenDayNoticeEmail: (n: { kind: string }) => ({ subject: `subject ${n.kind}`, html: `<p>${n.kind}</p>` }) }))

import { deliverSevenDayNotices, sweepSevenDayEmails } from '../deliver-run'

type Row = { id: string; recipient_id: string; kind: string; payload: Record<string, unknown> }
const U1 = '11111111-1111-4111-8111-111111111111'
const U2 = '22222222-2222-4222-8222-222222222222'

function fakeSb(rows: Row[], emails: Record<string, string | null>) {
  const stamped: string[] = []
  const chain = (data: unknown) => {
    const c: Record<string, unknown> = {}
    for (const m of ['select', 'like', 'is', 'order', 'limit', 'in']) c[m] = () => c
    c.then = (res: (v: unknown) => unknown) => res({ data, error: null })
    return c
  }
  const sb = {
    from: (t: string) => t === 'notifications'
      ? { select: () => chain(rows), update: () => ({ in: (_c: string, ids: string[]) => { stamped.push(...ids); return Promise.resolve({ error: null }) } }) }
      : { select: () => chain(Object.entries(emails).map(([id, email]) => ({ id, email }))) },
    rpc: vi.fn(),
  }
  return { sb, stamped }
}

const rows: Row[] = [
  { id: 'n1', recipient_id: U1, kind: 'seven_day.submitted', payload: { event_id: 41 } },
  { id: 'n2', recipient_id: U2, kind: 'seven_day.submitted', payload: { event_id: 41 } },
  { id: 'n3', recipient_id: U1, kind: 'seven_day.approved', payload: { event_id: 50 } },
]

beforeEach(() => {
  vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
  vi.stubEnv('RESEND_API_KEY', 'test-key')
  sendEmail.mockReset().mockResolvedValue({ ok: true })
  logEmailSend.mockReset()
  emailableKindsForRows.mockReset()
})
afterEach(() => vi.unstubAllEnvs())

describe('sweepSevenDayEmails', () => {
  // failure caught: a kind nobody turned email on for (the default) leaving its rows unstamped, so the sweep re-reads the same 50 rows forever and newer rows starve
  it('stamps a kind whose email channel is off and sends nothing', async () => {
    emailableKindsForRows.mockResolvedValue(new Set())
    const { sb, stamped } = fakeSb(rows, { [U1]: 'a@pgtap.invalid' })
    const out = await sweepSevenDayEmails(sb)
    expect(sendEmail).not.toHaveBeenCalled()
    expect(stamped.sort()).toEqual(['n1', 'n2', 'n3'])
    expect(out).toMatchObject({ sent: 0, skipped: 3, total: 3 })
  })

  // failure caught: one key for the whole kind (or none), so two recipients of one event, or a retry of one send, are emailed twice or one of them is dropped by the provider
  it('sends one email per notification with a key that differs per recipient and event, stable on a retry', async () => {
    emailableKindsForRows.mockResolvedValue(new Set(['seven_day.submitted', 'seven_day.approved']))
    const emails = { [U1]: 'a@pgtap.invalid', [U2]: 'b@pgtap.invalid' }
    await sweepSevenDayEmails(fakeSb(rows, emails).sb)
    const keys = sendEmail.mock.calls.map((c) => (c[0] as { idempotencyKey: string }).idempotencyKey)
    expect(keys).toHaveLength(3)
    expect(new Set(keys).size).toBe(3)
    sendEmail.mockClear()
    await sweepSevenDayEmails(fakeSb(rows, emails).sb)
    expect(sendEmail.mock.calls.map((c) => (c[0] as { idempotencyKey: string }).idempotencyKey)).toEqual(keys)
  })

  // failure caught: a failed send being stamped (the notice is lost) or thrown (the whole run, and delivery, reported failed)
  it('leaves a refused send unstamped and reports it, without throwing', async () => {
    emailableKindsForRows.mockResolvedValue(new Set(['seven_day.submitted', 'seven_day.approved']))
    sendEmail.mockResolvedValueOnce({ ok: false, error: 'provider down' })
    const { sb, stamped } = fakeSb(rows.slice(0, 2), { [U1]: 'a@pgtap.invalid', [U2]: 'b@pgtap.invalid' })
    const out = await sweepSevenDayEmails(sb)
    expect(out).toMatchObject({ sent: 1, failed: 1 })
    expect(stamped).toEqual(['n2'])
  })
})

describe('deliverSevenDayNotices', () => {
  // failure caught: the loop continuing after a failed group, which would burn the 5 attempts in one run
  it('stops at the first call that reports an error', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: { events: 0, notices: 0, errors: ['XX999'] }, error: null })
    const out = await deliverSevenDayNotices({ rpc })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(out.errors).toEqual(['XX999'])
  })
  it('keeps calling while events are delivered, at most 5 times', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: { events: 10, notices: 2, errors: [] }, error: null })
    const out = await deliverSevenDayNotices({ rpc })
    expect(rpc).toHaveBeenCalledTimes(5)
    expect(out.notices).toBe(10)
  })
})
