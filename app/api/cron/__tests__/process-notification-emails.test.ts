import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The outbox email cron (#265): how a failing send is recorded and which rows a run reads. The notifications table is an in-memory fake that honours the filters and the order the route sends.

type Row = { id: string; recipient_id: string; kind: string; email_attempts: number; email_retry_at: string | null; stamped?: boolean }
const h = vi.hoisted(() => ({ sendEmail: vi.fn(), logEmailSend: vi.fn(), rows: [] as unknown[], reads: [] as string[][], claims: [] as { id: string; from: string | null; to: string | null }[], afterRead: null as (() => void) | null, kindsOff: [] as string[], registryDown: false, metaCalls: [] as [string, string][] }))
const rows = () => h.rows as Row[]

vi.mock('server-only', () => ({}))
vi.mock('@/lib/cron-health/with-cron-health', () => ({ withCronHealth: (_cron: unknown, handler: (sb: unknown) => unknown) => () => handler(fakeSb()) }))
vi.mock('@/lib/cron-health/registry', () => ({ processNotificationEmails: { key: 'process-notification-emails' } }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: h.sendEmail }))
vi.mock('@/lib/notifications/email-log', () => ({ logEmailSend: h.logEmailSend }))
// The REAL emailableKindsForRows runs; only the registry read is faked, with realistic { enabled, channels } rows. The 'personal' source is the one these notifications are
// registered under: any other source reads as an unregistered kind (in-app only, email off), so a route that resolves the wrong source suppresses and stamps the queue.
// A failed registry read (registryDown) rejects, like the strict resolver; the default (non-strict) resolver falls back to an empty registry where every kind is in-app only.
vi.mock('@/lib/notifications/registry', () => ({
  getNotificationMetaStrict: async (source: string, key: string) => {
    h.metaCalls.push([source, key])
    if (h.registryDown) throw new Error('registry read failed')
    if (source !== 'personal') return { enabled: true, channels: ['in_app'] }
    return h.kindsOff.includes(key) ? { enabled: true, channels: ['in_app'] } : { enabled: true, channels: ['in_app', 'email'] }
  },
  getNotificationMeta: async () => ({ enabled: true, channels: ['in_app'] }),
}))
vi.mock('@/lib/notifications/templates', () => ({ buildEmailContent: () => ({ subject: 's', html: '<p>h</p>' }) }))

const request = { id: 'q-1', request_type: 'leave', start_date: '2027-03-01', end_date: '2027-03-02', status: 'approved', employees: { full_name: 'Test Guard' }, detachments: { name: 'Test Site' } }

function fakeSb() {
  return {
    from: (table: string) => {
      if (table === 'profiles') return { select: () => ({ in: () => { h.afterRead?.(); return Promise.resolve({ data: [{ id: 'u-1', email: 'a@pgtap.invalid' }], error: null }) } }) }
      let below = Infinity
      let dueAt: string | null = null
      const orders: string[] = []
      let patch: Record<string, unknown> | null = null
      // the filters of a write: the rows it touches are the unsent ones that match all of them (an awaited write and a write ended by .select('id') both apply it)
      let kinds: string[] | null = null
      let idIs: string | null = null
      let attemptsIs: number | null = null
      let retryIs: string | null = null
      let orSeen = false
      // a write that carries a due filter (the claim) only touches rows that are still due; a write that matches email_retry_at (the release) only rows still holding that value
      const isDue = (r: Row) => r.email_retry_at === null || (dueAt !== null && r.email_retry_at <= dueAt)
      const writeHits = () => rows().filter((r) => !r.stamped && (idIs === null || r.id === idIs) && (kinds === null || kinds.includes(r.kind)) && (attemptsIs === null || r.email_attempts === attemptsIs) && (retryIs === null || r.email_retry_at === retryIs) && (!orSeen || isDue(r)))
      const applyWrite = () => {
        const hit = writeHits()
        for (const r of hit) {
          if (patch && 'email_attempts' in patch) { r.email_attempts = patch.email_attempts as number; r.email_retry_at = patch.email_retry_at as string | null }
          else if (patch && 'email_retry_at' in patch) { h.claims.push({ id: r.id, from: r.email_retry_at, to: patch.email_retry_at as string | null }); r.email_retry_at = patch.email_retry_at as string | null }
          if (patch && 'email_sent_at' in patch) r.stamped = true
        }
        return hit
      }
      const q: Record<string, unknown> = {}
      q.select = () => (patch ? Promise.resolve({ data: applyWrite().map((r) => ({ id: r.id })), error: null }) : q)
      q.update = (p: Record<string, unknown>) => { patch = p; return q }
      q.is = () => q
      q.in = (c: string, v: string[]) => { if (c === 'kind') kinds = v; return q }
      q.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => { applyWrite(); return Promise.resolve({ error: null }).then(res, rej) }
      q.lt = (_c: string, v: number) => { below = v; return q }
      q.or = (f: string) => { dueAt = /email_retry_at\.lte\.([^,]+)/.exec(f)?.[1] ?? null; orSeen = true; return q }
      q.order = (c: string) => { orders.push(c); return q }
      q.eq = (c: string, v: string | number) => { if (c === 'id') idIs = v as string; else if (c === 'email_retry_at') retryIs = v as string; else attemptsIs = v as number; return q }
      q.limit = (n: number) => {
        const key = (r: Row, c: string) => (c === 'email_attempts' ? String(r.email_attempts).padStart(8, '0') : c === 'created_at' ? String(rows().indexOf(r)).padStart(8, '0') : r.id)
        const hit = rows()
          .filter((r) => !r.stamped && (kinds === null || kinds.includes(r.kind)) && r.email_attempts < below && (r.email_retry_at === null || (dueAt !== null && r.email_retry_at <= dueAt)))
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
  h.claims = []
  h.afterRead = null
  h.kindsOff = []
  h.registryDown = false
  h.metaCalls = []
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
    expect(h.logEmailSend).toHaveBeenCalledWith(expect.objectContaining({ kind: 'request_materialized', status: 'suppressed', reason: 'given_up', resourceId: 'n5' }))
  })

  // failure caught (two overlapping runs): both read a row at 4 attempts and fail it; the second write must change nothing, so the give-up is logged and counted once, not twice
  it('logs and counts a give-up once when another run has already recorded the same failed attempt', async () => {
    h.rows = [row('n5', { email_attempts: 4 })]
    h.sendEmail.mockImplementation(async () => { rows()[0].email_attempts = 5; rows()[0].email_retry_at = null; return { ok: false, error: 'provider down' } })
    const out = await run()
    expect(out).toMatchObject({ failed: 1, gave_up: 0 })
    expect(h.logEmailSend).not.toHaveBeenCalled()
  })

  // failure caught: a failure recorded on a row the other run delivered and stamped meanwhile (it would be marked given up although it was sent)
  it('does not record a failure on a row that was delivered meanwhile', async () => {
    h.rows = [row('n5', { email_attempts: 4 })]
    h.sendEmail.mockImplementation(async () => { rows()[0].stamped = true; return { ok: false, error: 'provider down' } })
    const out = await run()
    expect(out).toMatchObject({ failed: 1, gave_up: 0 })
    expect(rows()[0].email_attempts).toBe(4)
    expect(h.logEmailSend).not.toHaveBeenCalled()
  })

  // failure caught: the give-up trace counted as a failed send (sendEmail already logged the failed attempt, so 5 failures read as 6 in the Email Activity Log)
  it('writes the give-up trace as a suppressed row, never as a failed send', async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'provider down' })
    h.rows = [row('n5', { email_attempts: 4 })]
    await run()
    expect(h.logEmailSend).toHaveBeenCalledTimes(1)
    expect(h.logEmailSend.mock.calls[0][0]).toMatchObject({ status: 'suppressed', reason: 'given_up' })
  })
})

describe('process-notification-emails cron: a row is claimed before its email is sent', () => {
  // Catches: two overlapping runs that read the same due row both calling the provider (a row at 4 attempts reached it a 5th and 6th time)
  it('lets only the run whose claim wins send a row both runs read', async () => {
    h.rows = [row('n1')]
    const [a, b] = await Promise.all([run(), run()])
    expect(h.reads).toEqual([['n1'], ['n1']])
    expect(h.sendEmail).toHaveBeenCalledTimes(1)
    // the loser sent nothing and is not a failure; its totals still add up (the row is in its total, counted as skipped)
    const lost = [a, b].find((o) => o.skipped === 1)!
    expect(lost).toMatchObject({ sent: 0, failed: 0, total: 1 })
    expect([a, b].reduce((n, o) => n + (o.sent as number), 0)).toBe(1)
  })

  // Catches: a lost claim still sending, or charging an attempt to a row the other run owns
  it('sends nothing and charges no attempt when the claim matches no row', async () => {
    h.rows = [row('n1', { email_attempts: 4 })]
    h.sendEmail.mockResolvedValue({ ok: false, error: 'provider down' })
    // the other run claims the row between this run's read and its claim
    h.afterRead = () => { rows()[0].email_retry_at = at(10 * MIN) }
    const out = await run()
    expect(h.reads).toEqual([['n1']])
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(rows()[0]).toMatchObject({ email_attempts: 4, email_retry_at: at(10 * MIN) })
    expect(out).toMatchObject({ sent: 0, failed: 0, skipped: 1, total: 1 })
    expect(h.logEmailSend).not.toHaveBeenCalled()
  })

  // Catches: the claim's lease left on a row that was neither sent nor charged (a missing key): the row would wait the lease out although the outage may end any minute
  it('releases the claim on a send that neither stamps nor charges an attempt', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('RESEND_API_KEY', '')
    h.sendEmail.mockResolvedValue({ ok: false, error: 'not configured' })
    h.rows = [row('n1', { email_attempts: 2, email_retry_at: at(-1 * MIN) })]
    await run()
    expect(h.claims).toEqual([{ id: 'n1', from: at(-1 * MIN), to: at(10 * MIN) }, { id: 'n1', from: at(10 * MIN), to: null }])
    expect(rows()[0]).toMatchObject({ email_attempts: 2, email_retry_at: null })
    expect(rows()[0].stamped).toBeUndefined()
  })

  // Catches: a failed send keeping the claim's lease instead of the backoff time (the row would be retried after 10 minutes, not 30)
  it('overwrites the lease with the backoff time when the send is unsuccessful', async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'provider down' })
    h.rows = [row('n1')]
    await run()
    expect(rows()[0]).toMatchObject({ email_attempts: 1, email_retry_at: at(30 * MIN) })
  })

  // Catches: a run that died mid-send (claim never released) leaving the row unsendable for ever
  it('makes a row whose claim was abandoned due again after the lease, with no attempt charged', async () => {
    h.rows = [row('n1', { email_attempts: 3, email_retry_at: at(10 * MIN) })]
    await run()
    expect(h.sendEmail).not.toHaveBeenCalled()
    vi.setSystemTime(at(10 * MIN))
    await run()
    expect(h.sendEmail).toHaveBeenCalledTimes(1)
    expect(rows()[0].stamped).toBe(true)
  })
})

describe('process-notification-emails cron: the registry is read for the right source', () => {
  // failure caught: the route resolving the wrong source (e.g. admin): the real helper then sees email off, suppresses and permanently stamps valid queued emails, and nothing is sent
  it('asks the registry about both cron kinds under the personal source, and sends the queued email', async () => {
    h.rows = [row('n1')]
    const out = await run()
    expect(h.metaCalls).toEqual([['personal', 'request_materialized'], ['personal', 'request_auto_returned']])
    expect(rows()[0].stamped).toBe(true)
    expect(h.sendEmail).toHaveBeenCalledTimes(1)
    expect(out).toMatchObject({ sent: 1, failed: 0 })
  })
})

describe('process-notification-emails cron: a parked row does not outlive an email switch-off', () => {
  // failure caught: the due-time filter running before the suppression stamps, so a row parked for a retry is not stamped while email is off and goes out when it is switched back on
  it('stamps a parked row of a kind whose email is off, and sends it never after the kind is switched back on', async () => {
    h.rows = [row('p1', { email_attempts: 4, email_retry_at: at(600 * MIN) })]
    h.kindsOff = ['request_materialized']
    const off = await run()
    expect(rows()[0].stamped).toBe(true)
    expect(off).toMatchObject({ sent: 0, skipped: 1 })
    h.kindsOff = []
    vi.setSystemTime(at(700 * MIN))
    await run()
    expect(h.sendEmail).not.toHaveBeenCalled()
  })

  it('stamps a parked row when email is off for the whole environment', async () => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'false')
    h.rows = [row('p1', { email_attempts: 4, email_retry_at: at(600 * MIN) })]
    const out = await run()
    expect(rows()[0].stamped).toBe(true)
    expect(out).toMatchObject({ sent: 0, skipped: 1, reason: 'email_disabled' })
  })
})

describe('process-notification-emails cron: an outage is not an email switch-off', () => {
  // failure caught: a failed registry read looking like "email off for every kind", so the whole backlog (parked retries included) is stamped sent and can never be delivered
  it('a failed registry read stamps nothing', async () => {
    h.registryDown = true
    h.rows = [row('n1'), row('p1', { email_attempts: 2, email_retry_at: at(60 * MIN) })]
    await expect(run()).rejects.toThrow('registry read failed')
    expect(rows().every((r) => !r.stamped)).toBe(true)
    expect(h.sendEmail).not.toHaveBeenCalled()
  })

  // failure caught: a missing key in production treated as "email off": the queue is stamped sent for good, or the outage uses up the five attempts and gives every row up
  it('a missing key in production stamps nothing and charges no attempt', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('RESEND_API_KEY', '')
    h.sendEmail.mockResolvedValue({ ok: false, error: 'not configured' })
    h.rows = [row('n1'), row('p1', { email_attempts: 2, email_retry_at: at(-1 * MIN) })]
    const out = await run()
    expect(rows().every((r) => !r.stamped)).toBe(true)
    expect(rows().map((r) => r.email_attempts)).toEqual([0, 2])
    expect(out).toMatchObject({ sent: 0, failed: 2, degraded: true })
  })

  it('a missing key outside production still stamps the queue (nothing to send with)', async () => {
    vi.stubEnv('NODE_ENV', 'test')
    vi.stubEnv('RESEND_API_KEY', '')
    h.rows = [row('n1')]
    const out = await run()
    expect(rows()[0].stamped).toBe(true)
    expect(out).toMatchObject({ reason: 'email_disabled' })
  })
})
