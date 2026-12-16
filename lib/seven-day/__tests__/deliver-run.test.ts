import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sendEmail = vi.fn()
const logEmailSend = vi.fn()
const registry = { emailKinds: new Set<string>(), unreadable: false }
vi.mock('@/lib/notifications/email', () => ({ sendEmail: (a: unknown) => sendEmail(a) }))
vi.mock('@/lib/notifications/email-log', () => ({ logEmailSend: (a: unknown) => logEmailSend(a) }))
// only the STRICT resolver exists here: the fail-open getNotificationMeta is deliberately absent, so a sweep that used it would throw "not a function"
vi.mock('@/lib/notifications/registry', () => ({
  getNotificationMetaStrict: async (_s: string, k: string) => {
    if (registry.unreadable) throw new Error('notification registry read errored')
    return { enabled: true, channels: registry.emailKinds.has(k) ? ['in_app', 'email'] : ['in_app'] }
  },
}))
vi.mock('@/lib/notifications/templates', () => ({ buildSevenDayNoticeEmail: (n: { kind: string }) => ({ subject: `subject ${n.kind}`, html: `<p>${n.kind}</p>` }) }))

import { deliverSevenDayNotices, sweepSevenDayEmails } from '../deliver-run'

type Row = { id: string; recipient_id: string; kind: string; payload: Record<string, unknown> }
type Person = { email: string | null; status: string }
const U1 = '11111111-1111-4111-8111-111111111111'
const U2 = '22222222-2222-4222-8222-222222222222'

// a notifications table that remembers which rows are stamped: the bulk stamp (like + is + not-in) and the stamp by id both mark rows, the batch read returns the unsent ones
function fakeSb(rows: Row[], people: Record<string, Person>) {
  const stamped = new Set<string>()
  const unsent = () => rows.filter((r) => !stamped.has(r.id))
  const notifications = {
    select: () => {
      const c: Record<string, unknown> = {}
      for (const m of ['like', 'is', 'order']) c[m] = () => c
      c.limit = (n: number) => Promise.resolve({ data: unsent().slice(0, n), error: null })
      return c
    },
    update: () => {
      let keep: string[] = []
      const c: Record<string, unknown> = {}
      c.like = () => c
      c.is = () => c
      c.not = (_col: string, _op: string, list: string) => { keep = list.replace(/[()"]/g, '').split(',').filter(Boolean); return c }
      c.select = () => { const hit = unsent().filter((r) => !keep.includes(r.kind)); hit.forEach((r) => stamped.add(r.id)); return Promise.resolve({ data: hit.map((r) => ({ id: r.id })), error: null }) }
      c.in = (_c: string, ids: string[]) => { ids.forEach((i) => stamped.add(i)); return Promise.resolve({ error: null }) }
      return c
    },
  }
  const profiles = { select: () => ({ in: () => Promise.resolve({ data: Object.entries(people).map(([id, p]) => ({ id, ...p })), error: null }) }) }
  const sb = { from: (t: string) => (t === 'notifications' ? notifications : profiles), rpc: vi.fn() }
  return { sb, stamped }
}

const rows: Row[] = [
  { id: 'n1', recipient_id: U1, kind: 'seven_day.submitted', payload: { event_id: 41 } },
  { id: 'n2', recipient_id: U2, kind: 'seven_day.submitted', payload: { event_id: 41 } },
  { id: 'n3', recipient_id: U1, kind: 'seven_day.approved', payload: { event_id: 50 } },
]
const both = { [U1]: { email: 'a@pgtap.invalid', status: 'active' }, [U2]: { email: 'b@pgtap.invalid', status: 'active' } }

beforeEach(() => {
  vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
  vi.stubEnv('RESEND_API_KEY', 'test-key')
  sendEmail.mockReset().mockResolvedValue({ ok: true })
  logEmailSend.mockReset()
  registry.emailKinds = new Set()
  registry.unreadable = false
})
afterEach(() => vi.unstubAllEnvs())

describe('sweepSevenDayEmails', () => {
  // failure caught: a kind nobody turned email on for leaving rows unstamped (only the first 50 were stamped per run), so a backlog built while email was off is emailed the day it is switched on
  it('stamps EVERY unsent row of a kind whose email channel is off, beyond one batch, and sends nothing', async () => {
    const many: Row[] = Array.from({ length: 120 }, (_, i) => ({ id: `m${i}`, recipient_id: U1, kind: 'seven_day.created', payload: { event_id: i } }))
    const { sb, stamped } = fakeSb(many, both)
    const out = await sweepSevenDayEmails(sb)
    expect(sendEmail).not.toHaveBeenCalled()
    expect(stamped.size).toBe(120)
    expect(out).toMatchObject({ sent: 0, skipped: 120 })
  })

  // failure caught: one key for the whole kind (or none), so two recipients of one event, or a retry of one send, are emailed twice or one of them is dropped by the provider
  it('sends one email per notification with a key that differs per recipient and event, stable on a retry', async () => {
    registry.emailKinds = new Set(['seven_day.submitted', 'seven_day.approved'])
    await sweepSevenDayEmails(fakeSb(rows, both).sb)
    const keys = sendEmail.mock.calls.map((c) => (c[0] as { idempotencyKey: string }).idempotencyKey)
    expect(keys).toHaveLength(3)
    expect(new Set(keys).size).toBe(3)
    sendEmail.mockClear()
    await sweepSevenDayEmails(fakeSb(rows, both).sb)
    expect(sendEmail.mock.calls.map((c) => (c[0] as { idempotencyKey: string }).idempotencyKey)).toEqual(keys)
  })

  // failure caught: a refused send being stamped (the notice is lost) or thrown (the whole run, and delivery, reported errored)
  it('leaves a refused send unstamped and reports it, without throwing', async () => {
    registry.emailKinds = new Set(['seven_day.submitted', 'seven_day.approved'])
    sendEmail.mockResolvedValueOnce({ ok: false, error: 'provider down' })
    const { sb, stamped } = fakeSb(rows.slice(0, 2), both)
    const out = await sweepSevenDayEmails(sb)
    expect(out).toMatchObject({ sent: 1, failed: 1 })
    expect([...stamped]).toEqual(['n2'])
  })

  // failure caught: a registry read that errors being taken for "email is off", which stamps every pending notice for good (the emails are lost)
  it('throws and leaves every row unstamped when the notification settings cannot be read', async () => {
    registry.unreadable = true
    const { sb, stamped } = fakeSb(rows, both)
    await expect(sweepSevenDayEmails(sb)).rejects.toThrow()
    expect(stamped.size).toBe(0)
    expect(sendEmail).not.toHaveBeenCalled()
  })

  // failure caught: a missing production email key stamping the pending notices as skipped, so they are never emailed once the key is restored
  it('keeps the rows for a retry and counts a failure when the email key is missing in production', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('RESEND_API_KEY', '')
    registry.emailKinds = new Set(['seven_day.submitted', 'seven_day.approved'])
    sendEmail.mockResolvedValue({ ok: false, error: 'Email provider not configured (RESEND_API_KEY missing)' })
    const { sb, stamped } = fakeSb(rows, both)
    const out = await sweepSevenDayEmails(sb)
    expect(stamped.size).toBe(0)
    expect(out).toMatchObject({ sent: 0, failed: 3 })
  })

  // failure caught: with the environment's email off, notices piling up unstamped (the flag is later switched on and the whole history is sent)
  it('stamps everything when the email flag is off', async () => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'false')
    const { sb, stamped } = fakeSb(rows, both)
    await sweepSevenDayEmails(sb)
    expect(stamped.size).toBe(3)
    expect(sendEmail).not.toHaveBeenCalled()
  })

  // failure caught: a queued notice (an earlier send errored, or a long queue) emailed to a login that was deactivated meanwhile, with the guard and site in it
  it('stamps without sending to a recipient who is no longer active', async () => {
    registry.emailKinds = new Set(['seven_day.submitted', 'seven_day.approved'])
    const { sb, stamped } = fakeSb(rows, { [U1]: { email: 'a@pgtap.invalid', status: 'inactive' }, [U2]: { email: 'b@pgtap.invalid', status: 'active' } })
    const out = await sweepSevenDayEmails(sb)
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect([...stamped].sort()).toEqual(['n1', 'n2', 'n3'])
    expect(out).toMatchObject({ sent: 1, skipped: 2 })
  })
})

describe('deliverSevenDayNotices', () => {
  // failure caught: the loop continuing after an errored group, which would burn the 5 attempts in one run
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
