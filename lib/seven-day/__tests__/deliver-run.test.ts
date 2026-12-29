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
// the cron route's body on its own: the wrapper's auth and run record are covered by the cron-health and auth-matrix tests
vi.mock('@/lib/cron-health/with-cron-health', () => ({ withCronHealth: (_cron: unknown, run: unknown) => run }))
vi.mock('@/lib/notifications/templates', () => ({ buildSevenDayNoticeEmail: (n: { kind: string }) => ({ subject: `subject ${n.kind}`, html: `<p>${n.kind}</p>` }) }))

import { deliverSevenDayNotices, sweepSevenDayEmails } from '../deliver-run'
import { GET } from '@/app/api/cron/seven-day-deliver/route'

type Row = { id: string; recipient_id: string; kind: string; payload: Record<string, unknown>; email_attempts?: number; email_retry_at?: string | null; created_at?: string }
type Rec = Record<string, unknown>
type Person = { email: string | null; status: string; roles?: string[]; admin_classifications?: string[]; manager_classifications?: string[] }
const U1 = '11111111-1111-4111-8111-111111111111'
const U2 = '22222222-2222-4222-8222-222222222222'

// the other tables the sweep reads: every filter it sends is APPLIED to the seeded rows, so a dropped or wrong filter changes the answer; an Error in place of the rows makes the read error
function table(rows: Rec[] | Error) {
  const tests: ((r: Rec) => boolean)[] = []
  let max = Infinity
  const c = {
    select: () => c,
    eq: (col: string, v: unknown) => { tests.push((r) => r[col] === v); return c },
    in: (col: string, vs: unknown[]) => { tests.push((r) => vs.includes(r[col])); return c },
    not: (col: string, op: string, list: string) => {
      if (op !== 'in') throw new Error(`unmodelled operator ${op}`)
      const out = list.replace(/[()"]/g, '').split(',')
      tests.push((r) => !out.includes(r[col] as string)); return c
    },
    gte: (col: string, v: string) => { tests.push((r) => r[col] !== null && (r[col] as string) >= v); return c },
    lte: (col: string, v: string) => { tests.push((r) => r[col] !== null && (r[col] as string) <= v); return c },
    limit: (n: number) => { max = n; return c },
    then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve(rows instanceof Error ? { data: null, error: rows } : { data: rows.filter((r) => tests.every((t) => t(r))).slice(0, max), error: null }).then(res, rej),
  }
  return c
}

// a notifications table that remembers which rows are stamped: the bulk stamp (like + is + not-in) and the stamp by id both mark rows, the batch read returns the unsent ones
// that match the filters the sweep sends (attempts below the limit, retry time due) in the order it asks for; `parked` holds what a failed send wrote back on its row, `reads` the ids each batch read returned
// the claim a sweep takes on a row before its send (claim-email-send.ts) is a write of email_retry_at alone: `leases` holds the value it set (a failure write overwrites it), `claims` logs each claim / release
// `fresh` is what a single-row profile read returns at send time (default: the same people); 'error' makes that read error
function fakeSb(rows: Row[], people: Record<string, Person>, access: (fn: string, args: Record<string, unknown>) => unknown = () => true, fresh: Record<string, Person> | 'error' = people, parkError = false) {
  const stamped = new Set<string>()
  const parked = new Map<string, { email_attempts: number; email_retry_at: string | null }>()
  const reads: string[][] = []
  const leases = new Map<string, string | null>()
  const hooks: { afterRead?: () => void } = {}
  const claims: { id: string; from: string | null; to: string | null }[] = []
  // seeded by a test after the client is built; `settings` holds what was upserted into app_settings
  const db: Record<string, Rec[] | Error> = {}
  const settings: Rec[] = []
  const unsent = () => rows.filter((r) => !stamped.has(r.id))
  const attemptsOf = (r: Row) => parked.get(r.id)?.email_attempts ?? r.email_attempts ?? 0
  const retryOf = (r: Row) => (leases.has(r.id) ? leases.get(r.id)! : parked.has(r.id) ? parked.get(r.id)!.email_retry_at : r.email_retry_at ?? null)
  const notifications = {
    select: (cols: string) => {
      // the batch read returns only the columns it asks for, so a column a check needs cannot be left out of the select unnoticed
      const picked = cols.split(',').map((x) => x.trim())
      let attemptsBelow = Infinity
      let dueAt: string | null = null
      const orders: string[] = []
      const c: Record<string, unknown> = {}
      for (const m of ['like', 'is']) c[m] = () => c
      c.lt = (col: string, v: number) => { if (col === 'email_attempts') attemptsBelow = v; return c }
      c.or = (f: string) => { dueAt = /email_retry_at\.lte\.([^,]+)/.exec(f)?.[1] ?? null; return c }
      c.order = (col: string) => { orders.push(col); return c }
      c.limit = (n: number) => {
        let hit = unsent().filter((r) => attemptsOf(r) < attemptsBelow && (retryOf(r) === null || (dueAt !== null && retryOf(r)! <= dueAt)))
        const key = (r: Row, col: string) => (col === 'email_attempts' ? String(attemptsOf(r)).padStart(8, '0') : col === 'created_at' ? String(rows.indexOf(r)).padStart(8, '0') : r.id)
        hit = [...hit].sort((a, b) => { for (const col of orders) { const x = key(a, col); const y = key(b, col); if (x < y) return -1; if (x > y) return 1 } return 0 })
        hit = hit.slice(0, n)
        reads.push(hit.map((r) => r.id))
        return Promise.resolve({ data: hit.map((r) => Object.fromEntries(Object.entries({ ...r, email_attempts: attemptsOf(r) }).filter(([k]) => picked.includes(k)))), error: null })
      }
      return c
    },
    update: (patch: Record<string, unknown>) => {
      let keep: string[] = []
      let idIs: string | null = null
      let attemptsIs: number | null = null
      let retryIs: string | null = null
      let dueAt: string | null | undefined
      const c: Record<string, unknown> = {}
      c.like = () => c
      c.is = () => c
      c.or = (f: string) => { dueAt = /email_retry_at\.lte\.([^,]+)/.exec(f)?.[1] ?? null; return c }
      c.not = (_col: string, _op: string, list: string) => { keep = list.replace(/[()"]/g, '').split(',').filter(Boolean); return c }
      c.select = () => {
        if (idIs !== null) {
          // a failed send writes its attempt count and retry time back by id, only while the row is unsent and still at the count it was read with
          if (parkError && 'email_attempts' in patch) return Promise.resolve({ data: null, error: { code: 'XX000' } })
          const r = rows.find((x) => x.id === idIs)
          if (!r || stamped.has(r.id) || (attemptsIs !== null && attemptsOf(r) !== attemptsIs)) return Promise.resolve({ data: [], error: null })
          if (!('email_attempts' in patch)) {
            // a claim (still due) or a release (still holding the lease it set)
            const now = retryOf(r)
            if (retryIs !== null && now !== retryIs) return Promise.resolve({ data: [], error: null })
            if (dueAt !== undefined && !(now === null || (dueAt !== null && now <= dueAt))) return Promise.resolve({ data: [], error: null })
            claims.push({ id: r.id, from: now, to: patch.email_retry_at as string | null })
            leases.set(r.id, patch.email_retry_at as string | null)
            return Promise.resolve({ data: [{ id: idIs }], error: null })
          }
          leases.delete(idIs)
          parked.set(idIs, { email_attempts: patch.email_attempts as number, email_retry_at: patch.email_retry_at as string | null })
          return Promise.resolve({ data: [{ id: idIs }], error: null })
        }
        const hit = unsent().filter((r) => !keep.includes(r.kind)); hit.forEach((r) => stamped.add(r.id)); return Promise.resolve({ data: hit.map((r) => ({ id: r.id })), error: null })
      }
      // a write awaited without .select() (the release of a claim) applies the same filters
      c.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => (c.select as () => Promise<unknown>)().then(res, rej)
      c.in = (_c: string, ids: string[]) => { ids.forEach((i) => stamped.add(i)); return Promise.resolve({ error: null }) }
      c.eq = (col: string, v: string | number) => { if (col === 'id') idIs = v as string; else if (col === 'email_retry_at') retryIs = v as string; else attemptsIs = v as number; return c }
      return c
    },
  }
  const profiles = {
    select: () => ({
      in: () => { hooks.afterRead?.(); return Promise.resolve({ data: Object.entries(people).map(([id, p]) => ({ id, ...p })), error: null }) },
      eq: (_c: string, id: string) => ({ maybeSingle: () => Promise.resolve(fresh === 'error' ? { data: null, error: new Error('read errored') } : { data: fresh[id] ?? null, error: null }) }),
    }),
  }
  const appSettings = {
    upsert: (row: Rec) => {
      const broken = db.app_settings
      if (broken instanceof Error) return Promise.resolve({ error: broken })
      settings.push(row)
      return Promise.resolve({ error: null })
    },
  }
  const sb = { from: (t: string) => (t === 'notifications' ? notifications : t === 'profiles' ? profiles : t === 'app_settings' ? appSettings : table(db[t] ?? [])), rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => { const v = access(fn, args); return v instanceof Error ? { data: null, error: v } : { data: v, error: null } }) }
  return { sb, stamped, parked, reads, claims, leases, hooks, db, settings }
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

  // failure caught: a missing production email key stamping the pending notices as skipped (never emailed once the key is back), or charging each a failed attempt (an outage of 20 hours uses up all 5 and drops them for good)
  it('keeps the rows, counts a failure and charges no attempt when the email key is missing in production', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('RESEND_API_KEY', '')
    registry.emailKinds = new Set(['seven_day.submitted', 'seven_day.approved'])
    sendEmail.mockResolvedValue({ ok: false, error: 'Email provider not configured (RESEND_API_KEY missing)' })
    const { sb, stamped, parked } = fakeSb(rows, both)
    const out = await sweepSevenDayEmails(sb)
    expect(stamped.size).toBe(0)
    expect(parked.size).toBe(0)
    expect(out).toMatchObject({ sent: 0, failed: 3, gave_up: 0 })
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

describe('sweepSevenDayEmails: a failing send is parked, not retried first every run', () => {
  const NOW = new Date('2027-03-02T01:00:00.000Z')
  const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString()
  const MIN = 60_000
  const submitted = (id: string, extra: Partial<Row> = {}): Row => ({ id, recipient_id: U1, kind: 'seven_day.submitted', payload: { event_id: id }, ...extra })
  beforeEach(() => {
    registry.emailKinds = new Set(['seven_day.submitted'])
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
  })
  afterEach(() => vi.useRealTimers())

  // failure caught: a hard failure leaving the row exactly as it was, so it is read again first at the next run (50 of them fill the batch for ever and no newer email is sent)
  it('gives a failing row attempts + 1 and a retry time instead of re-reading it first next run', async () => {
    sendEmail.mockResolvedValue({ ok: false, error: 'provider down' })
    const { sb, stamped, parked } = fakeSb([submitted('n1')], both)
    const out = await sweepSevenDayEmails(sb)
    expect(out).toMatchObject({ sent: 0, failed: 1, gave_up: 0 })
    expect(stamped.size).toBe(0)
    expect(parked.get('n1')).toEqual({ email_attempts: 1, email_retry_at: at(30 * MIN) })
    // the next run, 10 minutes later, does not touch it; after the wait it is tried again
    vi.setSystemTime(at(10 * MIN))
    sendEmail.mockClear()
    await sweepSevenDayEmails(sb)
    expect(sendEmail).not.toHaveBeenCalled()
    vi.setSystemTime(at(31 * MIN))
    await sweepSevenDayEmails(sb)
    expect(sendEmail).toHaveBeenCalledTimes(1)
  })

  // failure caught: a select that still reads rows at the attempt limit or not yet due (they fill the 50 and block every newer row), or does not put fresh rows ahead of retried ones
  it('reads only due rows below 5 attempts, fresh rows before retried ones, and sends newer mail past 50 parked rows', async () => {
    const waiting = Array.from({ length: 50 }, (_, i) => submitted(`w${i}`, { email_attempts: 1, email_retry_at: at(20 * MIN) }))
    const exhausted = submitted('x1', { email_attempts: 5, email_retry_at: null })
    const dueRetry = submitted('r1', { email_attempts: 2, email_retry_at: at(-1 * MIN) })
    const fresh = [submitted('f1'), submitted('f2'), submitted('f3')]
    // created order: the retried row is the oldest, the 50 parked ones next, the fresh ones last
    const { sb, reads } = fakeSb([dueRetry, exhausted, ...waiting, ...fresh], both)
    const out = await sweepSevenDayEmails(sb)
    expect(reads[0]).toEqual(['f1', 'f2', 'f3', 'r1'])
    expect(out).toMatchObject({ sent: 4, failed: 0 })
    expect(sendEmail).toHaveBeenCalledTimes(4)
  })

  // failure caught: the 5th failure being retried again (an endless loop of failing sends) or happening silently (nobody can see an email that never goes out)
  it('logs the 5th failure once as given up, counts it, and a 4th failure is not logged', async () => {
    sendEmail.mockResolvedValue({ ok: false, error: 'provider down' })
    const { sb, parked } = fakeSb([submitted('n4', { email_attempts: 3 }), submitted('n5', { email_attempts: 4, recipient_id: U2 })], both)
    const out = await sweepSevenDayEmails(sb)
    expect(out).toMatchObject({ failed: 2, gave_up: 1 })
    expect(parked.get('n4')).toEqual({ email_attempts: 4, email_retry_at: at(720 * MIN) })
    expect(parked.get('n5')).toEqual({ email_attempts: 5, email_retry_at: null })
    expect(logEmailSend).toHaveBeenCalledTimes(1)
    expect(logEmailSend).toHaveBeenCalledWith(expect.objectContaining({ kind: 'seven_day.submitted', status: 'suppressed', reason: 'given_up', resourceId: 'n5' }))
  })

  // failure caught: a failed bookkeeping write being counted as a give-up (the run says an email was dropped that is in fact still queued)
  it('does not count a give-up whose attempt record could not be written', async () => {
    sendEmail.mockResolvedValue({ ok: false, error: 'provider down' })
    const { sb } = fakeSb([submitted('n5', { email_attempts: 4 })], both, undefined, both, true)
    const out = await sweepSevenDayEmails(sb)
    expect(out).toMatchObject({ failed: 1, gave_up: 0 })
    expect(logEmailSend).not.toHaveBeenCalled()
  })

  // failure caught (two overlapping sweeps): both read a row at 4 attempts and fail it; the second write must change nothing, so the give-up is logged and counted once
  it('logs and counts a give-up once when another sweep has already recorded the same failed attempt', async () => {
    const { sb, parked } = fakeSb([submitted('n5', { email_attempts: 4 })], both)
    sendEmail.mockImplementation(async () => { parked.set('n5', { email_attempts: 5, email_retry_at: null }); return { ok: false, error: 'provider down' } })
    const out = await sweepSevenDayEmails(sb)
    expect(out).toMatchObject({ failed: 1, gave_up: 0 })
    expect(logEmailSend).not.toHaveBeenCalled()
  })

  // failure caught: the give-up trace counted as a failed send (sendEmail already logged the failed attempt, so 5 failures read as 6 in the Email Activity Log)
  it('writes the give-up trace as a suppressed row, never as a failed send', async () => {
    sendEmail.mockResolvedValue({ ok: false, error: 'provider down' })
    await sweepSevenDayEmails(fakeSb([submitted('n5', { email_attempts: 4 })], both).sb)
    expect(logEmailSend.mock.calls[0][0]).toMatchObject({ status: 'suppressed', reason: 'given_up' })
  })
})

describe('sweepSevenDayEmails: a row is claimed before its email is sent', () => {
  const NOW = new Date('2027-03-02T01:00:00.000Z')
  const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString()
  const MIN = 60_000
  const submitted = (id: string, extra: Partial<Row> = {}): Row => ({ id, recipient_id: U1, kind: 'seven_day.submitted', payload: { event_id: id }, ...extra })
  beforeEach(() => {
    registry.emailKinds = new Set(['seven_day.submitted'])
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
  })
  afterEach(() => vi.useRealTimers())

  // Catches: two overlapping sweeps that read the same due row both calling the provider (a row at 4 attempts reached it a 5th and 6th time)
  it('lets only the sweep whose claim wins send a row both sweeps read', async () => {
    const { sb, reads } = fakeSb([submitted('n1', { email_attempts: 4 })], both)
    const [a, b] = await Promise.all([sweepSevenDayEmails(sb), sweepSevenDayEmails(sb)])
    expect(reads).toEqual([['n1'], ['n1']])
    expect(sendEmail).toHaveBeenCalledTimes(1)
    // the loser is not a failure; its total still adds up (the row counted as skipped)
    const lost = [a, b].find((o) => o.skipped === 1)!
    expect(lost).toMatchObject({ sent: 0, failed: 0, total: 1 })
  })

  // Catches: a lost claim still sending, or charging an attempt to a row the other sweep owns
  it('sends nothing and charges no attempt when the claim matches no row', async () => {
    const { sb, parked, leases, hooks } = fakeSb([submitted('n1', { email_attempts: 4 })], both)
    // the other sweep claims the row between this sweep's read and its claim
    hooks.afterRead = () => { leases.set('n1', at(10 * MIN)) }
    sendEmail.mockResolvedValue({ ok: false, error: 'provider down' })
    const out = await sweepSevenDayEmails(sb)
    expect(sendEmail).not.toHaveBeenCalled()
    expect(parked.size).toBe(0)
    expect(out).toMatchObject({ sent: 0, failed: 0, skipped: 1, total: 1 })
  })

  // Catches: a sweep whose access check errors marks a row given up (attempt 5 and a give-up trace) that another sweep's claimed send delivers
  it('a sweep whose access check errors marks a row given up that another sweep\'s claimed send delivers', async () => {
    const { sb, parked, leases, hooks } = fakeSb([submitted('n1', { email_attempts: 4 })], both, () => new Error('rpc down'))
    // the other sweep claims the row between this sweep's read and its checks
    hooks.afterRead = () => { leases.set('n1', at(10 * MIN)) }
    const out = await sweepSevenDayEmails(sb)
    expect(parked.size).toBe(0)
    expect(logEmailSend).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
    expect(out).toMatchObject({ sent: 0, failed: 0, gave_up: 0, skipped: 1, total: 1 })
  })

  // Catches: the claim's lease left on a row that was neither sent nor charged (a missing key in production): it would wait the lease out although the outage may end any minute
  it('releases the claim on a send that neither stamps nor charges an attempt', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('RESEND_API_KEY', '')
    sendEmail.mockResolvedValue({ ok: false, error: 'Email provider not configured (RESEND_API_KEY missing)' })
    const { sb, claims, parked, stamped } = fakeSb([submitted('n1', { email_attempts: 2, email_retry_at: at(-1 * MIN) })], both)
    await sweepSevenDayEmails(sb)
    expect(claims).toEqual([{ id: 'n1', from: at(-1 * MIN), to: at(10 * MIN) }, { id: 'n1', from: at(10 * MIN), to: null }])
    expect(parked.size).toBe(0)
    expect(stamped.size).toBe(0)
  })

  // Catches: a failed send keeping the claim's lease instead of the backoff time (the row would be retried after 10 minutes, not 30)
  it('overwrites the lease with the backoff time when the send is unsuccessful', async () => {
    sendEmail.mockResolvedValue({ ok: false, error: 'provider down' })
    const { sb, parked, leases } = fakeSb([submitted('n1')], both)
    await sweepSevenDayEmails(sb)
    expect(parked.get('n1')).toEqual({ email_attempts: 1, email_retry_at: at(30 * MIN) })
    expect(leases.has('n1')).toBe(false)
  })

  // Catches: a sweep that died mid-send (claim never released) leaving the row unsendable for ever
  it('makes a row whose claim was abandoned due again after the lease, with no attempt charged', async () => {
    const { sb, parked } = fakeSb([submitted('n1', { email_attempts: 3 })], both)
    sendEmail.mockImplementationOnce(() => { throw new Error('process died') })
    await expect(sweepSevenDayEmails(sb)).rejects.toThrow('process died')
    sendEmail.mockClear()
    vi.setSystemTime(at(5 * MIN))
    await sweepSevenDayEmails(sb)
    expect(sendEmail).not.toHaveBeenCalled()
    vi.setSystemTime(at(10 * MIN))
    await sweepSevenDayEmails(sb)
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(parked.size).toBe(0)
  })
})

describe('sweepSevenDayEmails: access is rechecked before each send', () => {
  const DET = '33333333-3333-4333-8333-333333333333'
  const queued: Row[] = [
    { id: 'a1', recipient_id: U1, kind: 'seven_day.submitted', payload: { event_id: 1, detachment_id: DET } },
    { id: 'a2', recipient_id: U2, kind: 'seven_day.created', payload: { event_id: 2, detachment_id: DET } },
    { id: 'a3', recipient_id: U1, kind: 'seven_day.approved', payload: { event_id: 3, detachment_id: DET, first_work_date: '2027-01-10' } },
  ]
  beforeEach(() => { registry.emailKinds = new Set(queued.map((r) => r.kind)) })

  // failure caught: a notice queued before a revoke (an errored send stays queued) emailed with guard names and site details to a login that no longer has the right to see them
  it('settles without sending when the access the notice was built for is gone, and sends when it is not', async () => {
    const { sb, stamped } = fakeSb(queued, both, (fn, a) => !(fn === 'seven_day_user_is_approver' && a.p_user === U1))
    const out = await sweepSevenDayEmails(sb)
    expect(sendEmail).toHaveBeenCalledTimes(2)
    expect(stamped.has('a1')).toBe(true)
    expect(out).toMatchObject({ sent: 2, skipped: 1, failed: 0 })
    const calls = (sb.rpc as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
    expect(calls).toEqual(['seven_day_user_is_approver', 'seven_day_user_is_site_sa', 'seven_day_user_can_read'])
  })

  // failure caught: a day-6 notice queued before the SA lost the site, emailed with the guard and site details anyway (a kind missing from the recheck list is sent unchecked)
  it('sends no day-6 email once the SA lost the site', async () => {
    registry.emailKinds = new Set(['seven_day.upcoming'])
    const upcoming: Row[] = [{ id: 'u1', recipient_id: U1, kind: 'seven_day.upcoming', payload: { event_id: 'upcoming:g:2027-01-10', detachment_id: DET } }]
    const { sb, stamped } = fakeSb(upcoming, both, (fn) => fn !== 'seven_day_user_is_site_sa')
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 0, skipped: 1 })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(stamped.has('u1')).toBe(true)
  })

  // failure caught: dated coverage valid on the first day only releasing a multi-day decision notice whose later days the recipient can no longer read
  it('sends no decision email when the reader check fails for the last work date', async () => {
    const span: Row[] = [{ id: 's1', recipient_id: U1, kind: 'seven_day.approved', payload: { event_id: 3, detachment_id: DET, first_work_date: '2027-03-05', last_work_date: '2027-03-06' } }]
    const { sb, stamped } = fakeSb(span, both, (fn, a) => !(fn === 'seven_day_user_can_read' && a.p_work_date === '2027-03-06'))
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 0, skipped: 1 })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(stamped.has('s1')).toBe(true)
  })

  // failure caught: a notice that groups several decided days released when dated coverage still covers the first and last day but not a day in between
  it('sends no decision email when a day between the first and the last work date is not readable', async () => {
    const span: Row[] = [{ id: 's2', recipient_id: U1, kind: 'seven_day.approved', payload: { event_id: 4, detachment_id: DET, first_work_date: '2027-03-05', last_work_date: '2027-03-07', day_count: 3 } }]
    const { sb, stamped } = fakeSb(span, both, (fn, a) => !(fn === 'seven_day_user_can_read' && a.p_work_date === '2027-03-06'))
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 0, skipped: 1 })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(stamped.has('s2')).toBe(true)
  })

  // failure caught: a notice for days 5 and 7 (grouped without day 6) denied and stamped for good because the sweep also asked about the 6th, a day the notice never mentions
  it('sends a decision email for non-consecutive decided days when each of them is readable, whatever the days between', async () => {
    const gap: Row[] = [{ id: 's3', recipient_id: U1, kind: 'seven_day.approved', payload: { event_id: 5, detachment_id: DET, first_work_date: '2027-03-05', last_work_date: '2027-03-07', day_count: 2, work_dates: ['2027-03-05', '2027-03-07'] } }]
    const { sb, stamped } = fakeSb(gap, both, (fn, a) => !(fn === 'seven_day_user_can_read' && a.p_work_date === '2027-03-06'))
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 1, skipped: 0 })
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(stamped.has('s3')).toBe(true)
    const dates = (sb.rpc as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[0] === 'seven_day_user_can_read').map((c) => c[1].p_work_date)
    expect(dates).toEqual(['2027-03-05', '2027-03-07'])
  })

  // failure caught: one of the listed decided days no longer readable still releasing the email
  it('sends no decision email when one of the listed decided days is not readable', async () => {
    const gap: Row[] = [{ id: 's4', recipient_id: U1, kind: 'seven_day.approved', payload: { event_id: 6, detachment_id: DET, first_work_date: '2027-03-05', last_work_date: '2027-03-07', day_count: 2, work_dates: ['2027-03-05', '2027-03-07'] } }]
    const { sb } = fakeSb(gap, both, (fn, a) => !(fn === 'seven_day_user_can_read' && a.p_work_date === '2027-03-07'))
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 0, skipped: 1 })
    expect(sendEmail).not.toHaveBeenCalled()
  })

  // failure caught: the same revoke reaching a retry (the row is still unstamped after an errored send) because only the first attempt was checked
  it('rechecks on the retry of an errored send, and stops sending once access is revoked', async () => {
    let revoked = false
    sendEmail.mockResolvedValueOnce({ ok: false, error: 'provider down' })
    const { sb, stamped } = fakeSb(queued.slice(0, 1), both, () => !revoked)
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 0, failed: 1 })
    expect(stamped.size).toBe(0)
    revoked = true
    // the failed send is parked for 30 minutes (email-retry-policy), so the retry is the first run after that
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 31 * 60_000)
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 0, skipped: 1 })
    vi.useRealTimers()
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(stamped.has('a1')).toBe(true)
  })

  // failure caught: a discipline flag (guard name, month) emailed to a login whose discipline classification was removed after the notice was queued, or while an earlier send of the
  // same run was in flight (the batch profile read is older than the send, so the classification is read again right before it)
  it('sends a repeat flag only while the recipient is still in the discipline audience, read fresh before the send', async () => {
    const repeat: Row[] = [{ id: 'r1', recipient_id: U1, kind: 'seven_day.repeat', payload: { event_id: 9 } }, { id: 'r2', recipient_id: U2, kind: 'seven_day.repeat', payload: { event_id: 9 } }]
    registry.emailKinds = new Set(['seven_day.repeat'])
    const still = { [U1]: { email: 'a@pgtap.invalid', status: 'active', roles: ['admin'], admin_classifications: ['discipline'] }, [U2]: { email: 'b@pgtap.invalid', status: 'active', roles: ['admin'], manager_classifications: ['discipline'] } }
    const allowed = fakeSb(repeat, still)
    expect(await sweepSevenDayEmails(allowed.sb)).toMatchObject({ sent: 2, skipped: 0 })
    sendEmail.mockClear()
    // the batch read still shows both as discipline; by the send U1 lost the classification and U2 (a discipline manager) is no longer admin-tier
    const revoked = fakeSb(repeat, still, undefined, { [U1]: { ...still[U1], admin_classifications: ['deployment'] }, [U2]: { ...still[U2], roles: ['sa'] } })
    expect(await sweepSevenDayEmails(revoked.sb)).toMatchObject({ sent: 0, skipped: 2 })
    expect(sendEmail).not.toHaveBeenCalled()
    expect([...revoked.stamped].sort()).toEqual(['r1', 'r2'])
  })

  // failure caught: a fresh profile read that errors being taken for "revoked" (the flag is lost) or "allowed" (a possible leak)
  it('keeps a repeat flag unsent and unstamped when the fresh profile read errors', async () => {
    registry.emailKinds = new Set(['seven_day.repeat'])
    const { sb, stamped } = fakeSb([{ id: 'r1', recipient_id: U1, kind: 'seven_day.repeat', payload: { event_id: 9 } }], both, undefined, 'error')
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 0, failed: 1 })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(stamped.size).toBe(0)
  })

  // failure caught: an access check that errors being taken for "revoked" (the notice is lost) or for "allowed" (a possible leak)
  it('keeps the row unsent and unstamped when the access check itself errors', async () => {
    const { sb, stamped, parked } = fakeSb(queued.slice(0, 1), both, () => new Error('rpc down'))
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 0, failed: 1 })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(stamped.size).toBe(0)
    // and it counts as a failed attempt (a check that errors for good must not stay first in line either)
    expect(parked.get('a1')?.email_attempts).toBe(1)
  })
})

describe('sweepSevenDayEmails: a queued notice that is no longer true is settled, not sent', () => {
  // 09:00 PHT on 2 March
  const NOW = new Date('2027-03-02T01:00:00.000Z')
  const DET = '33333333-3333-4333-8333-333333333333'
  const OTHER = '44444444-4444-4444-8444-444444444444'
  const G1 = '55555555-5555-4555-8555-555555555555'
  const G2 = '66666666-6666-4666-8666-666666666666'
  const retried = { email_attempts: 1, email_retry_at: '2027-03-02T00:00:00.000Z' }
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
  })
  afterEach(() => vi.useRealTimers())

  const upcoming = (id: string, expected: string, extra: Partial<Row> = {}): Row => ({ id, recipient_id: U1, kind: 'seven_day.upcoming', payload: { event_id: id, guard_id: G1, detachment_id: DET, first_work_date: expected }, ...extra })
  const duty6 = (work_date: string, extra: Rec = {}): Rec => ({ guard_id: G1, work_date, status: 'present', detachment_id: DET, ...extra })

  // a qualifying row of the streak view: six straight duty days ending on `latest`
  const streak6 = (latest: string, extra: Rec = {}): Rec => ({ guard_id: G1, current_duty_streak: 6, latest_work_date: latest, detachment_id: DET, streak_start_evidence: 'rested', ...extra })

  // failure caught: a day-6 email that is still right being dropped: on the expected day itself before the 7th duty starts (a night duty past midnight), because of another guard's rows,
  // an absent row on day 7, or an advance request that lapsed
  it.each([
    ['the day before day 7', '2027-03-03', 'rested'],
    ['on day 7 before the duty starts', '2027-03-02', 'filing_gap'],
    // the streak view's value for a run that began after a week or more without duty: left out of ACTIONABLE_EVIDENCE, the email is dropped
    ['for a run that began after a long break', '2027-03-03', 'after_break'],
  ])('sends the day-6 email %s', async (_n, expected, evidence) => {
    registry.emailKinds = new Set(['seven_day.upcoming'])
    const before = expected === '2027-03-03' ? '2027-03-02' : '2027-03-01'
    const { sb, db } = fakeSb([upcoming('u1', expected, retried)], both)
    db.dtr_entries = [duty6(before), duty6(expected, { status: 'absent' }), duty6(expected, { guard_id: G2 })]
    db.v_dtr_duty_streak_current = [streak6(before, { streak_start_evidence: evidence })]
    db.seven_day_advance_requests = [
      { id: 'q1', guard_id: G1, expected_date: expected, status: 'expired' },
      { id: 'q2', guard_id: G1, expected_date: expected, status: 'used' },
      { id: 'q3', guard_id: G2, expected_date: expected, status: 'for_approval' },
      { id: 'q4', guard_id: G1, expected_date: '2027-03-09', status: 'for_approval' },
    ]
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 1, skipped: 0 })
    expect(sendEmail).toHaveBeenCalledTimes(1)
  })

  // failure caught: a queued day-6 email going out after it stopped being true: the SA already asked, day 7 already started, the day is over, or day 6 was corrected away or moved
  // the streak view still qualifies in each case (it lags the duty rows by up to 5 minutes), so the live rows are what settle it
  it.each<[string, string, Rec[], Rec[]]>([
    ['an advance request exists', '2027-03-03', [duty6('2027-03-02')], [{ id: 'q', guard_id: G1, expected_date: '2027-03-03', status: 'for_approval' }]],
    ['day 7 already has a duty', '2027-03-02', [duty6('2027-03-01'), duty6('2027-03-02', { detachment_id: OTHER })], []],
    ['the expected day is over', '2027-03-01', [duty6('2027-02-28')], []],
    ['day 6 was moved to another site', '2027-03-03', [duty6('2027-03-02', { detachment_id: OTHER })], []],
    ['day 6 was corrected away', '2027-03-03', [duty6('2027-03-02', { status: 'absent' }), duty6('2027-03-01')], []],
  ])('settles a day-6 retry without sending when %s', async (_n, expected, entries, requests) => {
    registry.emailKinds = new Set(['seven_day.upcoming'])
    const { sb, db, stamped } = fakeSb([upcoming('u1', expected, retried)], both)
    db.dtr_entries = entries
    db.seven_day_advance_requests = requests
    db.v_dtr_duty_streak_current = [streak6(expected === '2027-03-03' ? '2027-03-02' : expected === '2027-03-02' ? '2027-03-01' : '2027-02-28')]
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 0, skipped: 1, failed: 0 })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(stamped.has('u1')).toBe(true)
  })

  // failure caught: "guard on a 6th straight day" emailed after an earlier duty was corrected away, so the run is no longer six days (or no longer one the notice would be made for)
  it.each<[string, Rec]>([
    ['an earlier duty was corrected away', streak6('2027-03-02', { current_duty_streak: 2 })],
    ['the start of the streak is no longer observed', streak6('2027-03-02', { streak_start_evidence: 'unknown' })],
    ['the streak ends on another day', streak6('2027-03-01')],
    ['the streak is at another site', streak6('2027-03-02', { detachment_id: OTHER })],
    ['only another guard has such a streak', streak6('2027-03-02', { guard_id: G2 })],
  ])('settles a day-6 retry without sending when %s', async (_n, row) => {
    registry.emailKinds = new Set(['seven_day.upcoming'])
    const { sb, db, stamped } = fakeSb([upcoming('u1', '2027-03-03', retried)], both)
    db.dtr_entries = [duty6('2027-03-02')]
    db.v_dtr_duty_streak_current = [row]
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 0, skipped: 1, failed: 0 })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(stamped.has('u1')).toBe(true)
  })

  const NOTICED = '2027-03-01T00:00:00.000Z'
  const EARLIER = '2027-02-28T00:00:00.000Z'
  const reason = (kind: string, extra: Partial<Row> = {}): Row => ({
    id: 'p1', recipient_id: U1, kind, created_at: NOTICED,
    payload: { event_id: 7, guard_id: G1, detachment_id: DET, first_work_date: '2027-02-26', last_work_date: '2027-02-27' }, ...extra,
  })
  const day = (extra: Rec = {}): Rec => ({ id: 'd', guard_id: G1, detachment_id: DET, work_date: '2027-02-26', status: 'pending_sa', pending_since: EARLIER, ...extra })

  // failure caught: "give the reason" emailed after the reason was sent, because a day of another site, of another date range or of another guard still waits
  it.each(['seven_day.created', 'seven_day.restored', 'seven_day.site_changed', 'seven_day.overdue'])('settles a %s retry once the reason was sent', async (kind) => {
    registry.emailKinds = new Set([kind])
    const { sb, db, stamped } = fakeSb([reason(kind, retried)], both)
    db.seven_day_duties = [
      day({ status: 'for_approval', pending_since: null }),
      day({ detachment_id: OTHER }),
      day({ work_date: '2027-02-25' }),
      day({ work_date: '2027-02-28' }),
      // one `created` notice covers several guards, the other kinds one guard
      ...(kind === 'seven_day.created' ? [] : [day({ guard_id: G2 })]),
    ]
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 0, skipped: 1, failed: 0 })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(stamped.has('p1')).toBe(true)
  })

  // failure caught: a reminder about a day that still waits being dropped (pending or returned before the notice)
  it.each(['pending_sa', 'returned'])('sends an overdue retry while a day is %s', async (status) => {
    registry.emailKinds = new Set(['seven_day.overdue'])
    const { sb, db } = fakeSb([reason('seven_day.overdue', retried)], both)
    db.seven_day_duties = [day({ status, work_date: '2027-02-27' })]
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 1, skipped: 0 })
  })

  // failure caught: an old queued notice going out again after the day was answered and then returned (the return has its own notice)
  it('does not revive a notice for a day returned after it', async () => {
    registry.emailKinds = new Set(['seven_day.overdue'])
    const { sb, db, stamped } = fakeSb([reason('seven_day.overdue', retried)], both)
    db.seven_day_duties = [day({ status: 'returned', pending_since: '2027-03-01T12:00:00.000Z' })]
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 0, skipped: 1 })
    expect(stamped.has('p1')).toBe(true)
  })

  // failure caught: a grouped `created` notice dropped because its first guard (the only one in guard_id) is answered while a second guard still waits
  it('sends a created notice while a second guard of the group still waits', async () => {
    registry.emailKinds = new Set(['seven_day.created'])
    const { sb, db } = fakeSb([reason('seven_day.created')], both)
    db.seven_day_duties = [day({ status: 'for_approval', pending_since: null }), day({ guard_id: G2 })]
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 1, skipped: 0 })
  })

  const listed = (guard_id: string, first_work_date: string, last_work_date: string) => ({ guard_id, name: 'Demo Guard', first_work_date, last_work_date })
  const created = (id: string, payload: Rec, extra: Partial<Row> = {}): Row => {
    const base = reason('seven_day.created', extra)
    return { ...base, id, payload: { ...base.payload, ...payload } }
  }
  const answered = { status: 'for_approval', pending_since: null }

  // failure caught: an answered `created` notice sent because a guard of ANOTHER notice for the same site and dates still waits
  it('sends only the created notice whose own guard still waits', async () => {
    registry.emailKinds = new Set(['seven_day.created'])
    const own = (guard: string) => ({ guard_id: guard, guards: [listed(guard, '2027-02-26', '2027-02-26')], more: 0, work_dates: ['2027-02-26'] })
    const { sb, db, stamped } = fakeSb([created('a', own(G1)), created('b', own(G2), { recipient_id: U2 })], both)
    db.seven_day_duties = [day(answered), day({ guard_id: G2 })]
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 1, skipped: 1, failed: 0 })
    expect(sendEmail.mock.calls.map((c) => (c[0] as { to: string }).to)).toEqual(['b@pgtap.invalid'])
    expect(stamped.size).toBe(2)
  })

  // failure caught: a day of a listed guard outside that guard's own dates (another notice's day) keeping an answered notice alive
  it('counts a waiting day only within the dates of its own guard', async () => {
    registry.emailKinds = new Set(['seven_day.created'])
    const { sb, db } = fakeSb([created('a', { guards: [listed(G1, '2027-02-26', '2027-02-26'), listed(G2, '2027-02-27', '2027-02-27')], more: 0 })], both)
    db.seven_day_duties = [day(answered), day({ work_date: '2027-02-27' }), day({ guard_id: G2, work_date: '2027-02-27', ...answered })]
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 0, skipped: 1 })
  })

  // failure caught: a notice dropped while a guard it covers still waits, because its guard list is cut at 20 or cannot be used and only the listed guards were asked about
  it.each<[string, Rec]>([
    ['cut', { guards: [listed(G1, '2027-02-26', '2027-02-27')], more: 1 }],
    ['empty', { guards: [], more: 0 }],
    ['malformed', { guards: [{ guard_id: G1 }], more: 0 }],
  ])('asks about the whole site when the guard list is %s', async (_n, payload) => {
    registry.emailKinds = new Set(['seven_day.created'])
    const { sb, db } = fakeSb([created('a', payload)], both)
    db.seven_day_duties = [day(answered), day({ guard_id: G2 })]
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 1, skipped: 0 })
  })

  // failure caught: an answered notice for days 26 and 28 sent because a separate notice's day 27, which it never mentions, still waits
  it.each<[string, Rec]>([
    ['seven_day.overdue', {}],
    ['seven_day.created', { guards: [listed(G1, '2027-02-26', '2027-02-28')], more: 0 }],
  ])('settles an answered %s notice when only a day in the gap between its dates waits', async (kind, extra) => {
    registry.emailKinds = new Set([kind])
    const base = reason(kind)
    const { sb, db } = fakeSb([{ ...base, payload: { ...base.payload, last_work_date: '2027-02-28', work_dates: ['2027-02-26', '2027-02-28'], ...extra } }], both)
    db.seven_day_duties = [day(answered), day({ work_date: '2027-02-27' }), day({ work_date: '2027-02-28', ...answered })]
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 0, skipped: 1 })
  })

  // failure caught: a notice queued before payloads listed their dates being dropped although a day between its first and last date waits
  it('uses the first to last range for a payload without work_dates', async () => {
    registry.emailKinds = new Set(['seven_day.overdue'])
    const base = reason('seven_day.overdue')
    const { sb, db } = fakeSb([{ ...base, payload: { ...base.payload, last_work_date: '2027-02-28' } }], both)
    db.seven_day_duties = [day({ work_date: '2027-02-27' })]
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 1, skipped: 0 })
  })

  // failure caught: a read that errors being taken for "no longer true" (the email is lost) or for "still true" (a stale email goes out)
  it.each<[string, Row]>([
    ['dtr_entries', upcoming('p1', '2027-03-03')],
    ['seven_day_advance_requests', upcoming('p1', '2027-03-03')],
    ['v_dtr_duty_streak_current', upcoming('p1', '2027-03-03')],
    ['seven_day_duties', reason('seven_day.overdue')],
  ])('sends nothing and keeps the row for a retry when the %s read errors', async (name, row) => {
    registry.emailKinds = new Set([row.kind])
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sb, db, stamped, parked } = fakeSb([row], both)
    db.dtr_entries = [duty6('2027-03-02')]
    db.v_dtr_duty_streak_current = [streak6('2027-03-02')]
    db[name] = new Error('read errored')
    expect(await sweepSevenDayEmails(sb)).toMatchObject({ sent: 0, failed: 1, skipped: 0 })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(stamped.size).toBe(0)
    expect(parked.get('p1')?.email_attempts).toBe(1)
    vi.mocked(console.error).mockRestore()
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

describe('seven-day-deliver route: the day-6 notices', () => {
  const run = (sb: unknown) => (GET as unknown as (c: unknown) => Promise<Record<string, unknown>>)(sb)
  // failure caught: an error in the day-6 routine (e.g. the deploy running before its migration) stopping the event delivery or the emails, or passing as a clean run
  it('degrades the run when they error, and the delivery and the emails still run', async () => {
    registry.emailKinds = new Set(['seven_day.submitted'])
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sb, settings } = fakeSb(rows.slice(0, 1), both, (fn) => (fn === 'seven_day_notify_upcoming' ? new Error('errored') : fn === 'seven_day_deliver' ? { events: 0 } : true))
    const out = await run(sb)
    expect(sb.rpc).toHaveBeenCalledWith('seven_day_deliver', expect.anything())
    expect(out).toMatchObject({ degraded: true, degraded_detail: 'the day-6 notices errored, retried next run', upcoming_notices: 0, emails_sent: 1 })
    // an errored run knows no count: storing 0 would clear a real one on the Cron Health page
    expect(settings).toEqual([])
    vi.mocked(console.error).mockRestore()
  })

  const noSa = (fn: string) => (fn === 'seven_day_notify_upcoming' ? { notices: 1, guards: 3, no_sa: 2 } : fn === 'seven_day_deliver' ? { events: 0 } : true)

  // failure caught: guards on day 6 at a site nobody can be told about staying invisible (the count dropped by the route), or that information turning the run into an alert
  it('reports and stores the guards at a site with no SA login, without degrading the run', async () => {
    const { sb, settings } = fakeSb([], both, noSa)
    const out = await run(sb)
    expect(out).toMatchObject({ upcoming_notices: 1, upcoming_guards: 3, upcoming_no_sa: 2 })
    expect(out).not.toHaveProperty('degraded')
    expect(settings).toEqual([{ key: 'cron.health.seven-day-deliver.upcoming_no_sa', value: '2' }])
  })

  // failure caught: the write of an informational count degrading or stopping a run whose notices and emails all went out
  it('does not degrade or stop the run when the count cannot be stored', async () => {
    registry.emailKinds = new Set(['seven_day.submitted'])
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sb, db } = fakeSb(rows.slice(0, 1), both, noSa)
    db.app_settings = new Error('write errored')
    const out = await run(sb)
    expect(out).toMatchObject({ upcoming_no_sa: 2, emails_sent: 1 })
    expect(out).not.toHaveProperty('degraded')
    expect(log).toHaveBeenCalledWith('[cron/seven-day-deliver] no-SA count not stored')
    log.mockRestore()
  })
})
