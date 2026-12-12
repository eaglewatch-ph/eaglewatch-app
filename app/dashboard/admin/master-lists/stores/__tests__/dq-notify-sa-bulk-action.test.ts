// app/dashboard/admin/master-lists/stores/__tests__/dq-notify-sa-bulk-action.test.ts
//
// notifySaAboutDqBulk ("Ask SAs"): gate, 100-target cap, rate limit, server-side eligibility, recipient resolution through
// the SAME lookup as the single button, and that every askable pair goes out in ONE digest call (sendDqConfirmPostDigest:
// one card per SA). The digest sender is mocked here so the pairs it receives can be inspected; the real sender is covered
// in lib/store-shifts/__tests__/dq-notify-sa-digest.test.ts and the RPC in the SQL arm + pgTAP. The single button's real
// sender + RPC contract is covered in dq-notify-sa-action.test.ts.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A hand-driven clock: the bulk action measures its time budget with Date.now() (NOT getRequestNow(), which is a
// React cache()d single instant per request and would never advance). beforeEach points Date.now at `clock`.
const clock = vi.hoisted(() => ({ now: 0 }))
// Lets a test shrink the budget / reserve so it can run on the REAL clock (see the last describe).
const budget = vi.hoisted(() => ({ ms: null as number | null, reserveMs: null as number | null }))
// Hook awaited inside the session client's `detachments` read: lets a test hold a lookup in flight or spend clock time.
const lookupHook = vi.hoisted(() => ({ fn: null as null | ((detId: string) => Promise<void>) }))
const {
  requireAdmin, requireSectionEdit, createClient, createAdminClient, hasAdminClient, logAuditEvent,
  loadShiftRollup, loadDqFixContext, sendDqConfirmPost, sendDqConfirmPostDigest, withRateLimitSpy, adminDirectWrites,
} = vi.hoisted(() => ({
  requireAdmin: vi.fn(), requireSectionEdit: vi.fn(), createClient: vi.fn(), createAdminClient: vi.fn(),
  hasAdminClient: vi.fn(), logAuditEvent: vi.fn(), loadShiftRollup: vi.fn(), loadDqFixContext: vi.fn(),
  sendDqConfirmPost: vi.fn(), sendDqConfirmPostDigest: vi.fn(), withRateLimitSpy: vi.fn(), adminDirectWrites: [] as string[],
}))
vi.mock('@/lib/auth', () => ({ requireAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient, hasAdminClient }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (name: unknown, h: (u: { id: string }, ...a: unknown[]) => unknown) => {
    withRateLimitSpy(name)
    return (...a: unknown[]) => h({ id: 'admin-1' }, ...a)
  },
}))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<object>()), logAuditEvent }))
// getRequestNow is deliberately absent: the action must not read it.
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-06' }))
vi.mock('@/lib/store-shifts/ask-sa-eligibility', async (orig) => {
  const real = await orig<Record<string, unknown>>()
  return Object.defineProperties({ ...real }, {
    ASK_SA_TIME_BUDGET_MS: { enumerable: true, get: () => budget.ms ?? (real.ASK_SA_TIME_BUDGET_MS as number) },
    ASK_SA_RESERVE_MS: { enumerable: true, get: () => budget.reserveMs ?? (real.ASK_SA_RESERVE_MS as number) },
  })
})
vi.mock('@/lib/store-shifts/load-shift-rollup', () => ({ loadShiftRollup }))
vi.mock('@/lib/store-shifts/load-dq-fix-context', () => ({ loadDqFixContext }))
vi.mock('@/lib/store-shifts/dq-notify-sa', async (orig) => ({ ...(await orig<object>()), sendDqConfirmPost, sendDqConfirmPostDigest }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: vi.fn() }))

import { notifySaAboutDq, notifySaAboutDqBulk } from '../dq-fix-actions'

// withRateLimit runs at import; capture before beforeEach's clearAllMocks wipes the calls.
const rateLimitKeys = withRateLimitSpy.mock.calls.map((c) => c[0])

type Row = Record<string, unknown>
type StoreDef = { name: string; sas: { id: string; name: string; user: string | null; linked?: string[] }[] }
/** Session client: detachments / supervisors / employees, keyed by detachment. */
function sessionDb(stores: Record<string, StoreDef>) {
  function from(table: string) {
    const f: Record<string, unknown> = {}
    const q: Record<string, unknown> = {
      select: () => q,
      eq: (k: string, v: unknown) => { f[k] = v; return q },
      in: (k: string, v: unknown) => { f[k] = v; return q },
      maybeSingle: async () => {
        await lookupHook.fn?.(f.id as string)
        const s = stores[f.id as string]
        return { data: s ? { id: f.id, name: s.name } : null, error: null }
      },
      then: (res: (v: unknown) => unknown) => {
        if (table === 'detachment_supervisors') {
          const s = stores[f.detachment_id as string]
          return Promise.resolve(res({ data: (s?.sas ?? []).map((a) => ({ employee_id: a.id })), error: null }))
        }
        const all = Object.values(stores).flatMap((s) => s.sas)
        const ids = f.id as string[]
        return Promise.resolve(res({
          data: all.filter((a) => ids.includes(a.id)).map((a) => ({ id: a.id, full_name: a.name, user_id: a.user, linked_user_ids: a.linked ?? [], status: 'active' })),
          error: null,
        }))
      },
    }
    return q
  }
  return { from }
}

const dqItem = (detId: string, shift: 'day' | 'night', kind = 'idof_no_window') =>
  ({ detId, store: `Store ${detId}`, region: 'R1', shift, kind, detail: '', saRefs: [] })
const bf = (detId: string, o: { day?: number; night?: number }) => {
  const c = (starts: number) => ({ starts, startShare: null, ends: 0, endShare: null, lastDate: null, endBasis: 'fallback', tier: 'none' })
  return {
    detId, missing: { day: o.day !== undefined, night: o.night !== undefined }, day: null, night: null,
    evidence: { ...(o.day !== undefined ? { day: c(o.day) } : {}), ...(o.night !== undefined ? { night: c(o.night) } : {}) }, strength: 'none',
  }
}
type DigestPair = { detId: string; store: string; shift: 'day' | 'night'; recipients: { userId: string; employeeId: string; name: string }[] }
const SENT = (p: { detId: string; shift: string }, names: string[] = ['Someone']) =>
  ({ detId: p.detId, shift: p.shift, status: 'sent', notifiedNames: names, notified: names.length, emailed: 0 })
const SKIPPED = (p: { detId: string; shift: string }, skipped: string, extra: Row = {}) =>
  ({ detId: p.detId, shift: p.shift, status: 'skipped', skipped, ...extra })
/** The digest sender stand-in: every pair sent unless `over` says otherwise for its detId. */
function digestDefault(over: Record<string, (p: DigestPair) => Row> = {}) {
  sendDqConfirmPostDigest.mockImplementation(async (_sb: unknown, i: { pairs: DigestPair[] }) =>
    ({ pairs: i.pairs.map((p) => (over[p.detId] ? over[p.detId](p) : SENT(p))) }))
}

function setup(opts: {
  stores?: Record<string, StoreDef>
  dq?: ReturnType<typeof dqItem>[]
  backfill?: Record<string, ReturnType<typeof bf>>
} = {}) {
  const stores = opts.stores ?? {
    a: { name: 'Alpha', sas: [{ id: 'e1', name: 'Cruz, Juan', user: 'u1' }] },
    b: { name: 'Beta', sas: [{ id: 'e2', name: 'Reyes, Ana', user: 'u2' }] },
    c: { name: 'Gamma', sas: [{ id: 'e3', name: 'Dela, Pia', user: 'u3' }] },
  }
  createClient.mockResolvedValue(sessionDb(stores))
  const admin = { from: (table: string) => ({ insert: () => { adminDirectWrites.push(table); return Promise.resolve({ error: null }) } }) }
  createAdminClient.mockReturnValue(admin)
  const dq = opts.dq ?? [dqItem('a', 'day'), dqItem('b', 'day'), dqItem('c', 'day')]
  loadShiftRollup.mockResolvedValue({ dq, perStore: Object.entries(stores).map(([id, s]) => ({ id, name: s.name })) })
  loadDqFixContext.mockResolvedValue({ backfill: opts.backfill ?? { a: bf('a', { day: 0 }), b: bf('b', { day: 0 }), c: bf('c', { day: 0 }) } })
}

let dateNow = vi.spyOn(Date, 'now')
afterAll(() => { dateNow.mockRestore() })
beforeEach(() => {
  vi.clearAllMocks()
  budget.ms = null
  budget.reserveMs = null
  lookupHook.fn = null
  clock.now = 0
  dateNow = vi.spyOn(Date, 'now').mockImplementation(() => clock.now)
  adminDirectWrites.length = 0
  requireAdmin.mockResolvedValue({ userId: 'admin-1' })
  requireSectionEdit.mockResolvedValue({ ok: true })
  hasAdminClient.mockReturnValue(true)
  digestDefault()
  sendDqConfirmPost.mockResolvedValue({ notified: 1, emailed: 0, failed: 0, notifiedNames: ['Someone'], skipped: null })
})

const T = (detId: string, shift: 'day' | 'night' = 'day') => ({ detId, shift })
type Ok = Extract<Awaited<ReturnType<typeof notifySaAboutDqBulk>>, { ok: true }>
const digestPairs = () => (sendDqConfirmPostDigest.mock.calls[0]?.[1].pairs ?? []) as DigestPair[]

describe('notifySaAboutDqBulk', () => {
  it('is rate-limited under its own key (5 per hour)', async () => {
    expect(rateLimitKeys).toContain('dq_notify_sa_bulk')
    const { RATE_LIMITS, USER_MESSAGES } = await import('@/lib/rate-limit/limits')
    expect(RATE_LIMITS.dq_notify_sa_bulk).toEqual({ limit: 5, windowSeconds: 3600 })
    expect(USER_MESSAGES.dq_notify_sa_bulk).toBe("You've asked SAs in bulk several times in the last hour. Please wait before sending more.")
  })

  it('gate denied → error, nothing loaded or sent', async () => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'No edit access.' })
    setup()
    expect(await notifySaAboutDqBulk({ client: 'ps', targets: [T('a')] })).toEqual({ ok: false, error: 'No edit access.' })
    expect(requireSectionEdit).toHaveBeenCalledWith('master-lists')
    expect(loadShiftRollup).not.toHaveBeenCalled()
    expect(sendDqConfirmPostDigest).not.toHaveBeenCalled()
  })

  it('rejects malformed input', async () => {
    setup()
    for (const bad of [null, {}, { client: 'x', targets: [] }, { client: 'ps' }, { client: 'ps', targets: 'a' }]) {
      expect(await notifySaAboutDqBulk(bad as never)).toEqual({ ok: false, error: 'Invalid request.' })
    }
    expect(await notifySaAboutDqBulk({ client: 'ps', targets: [{ detId: '', shift: 'day' }, { detId: 'a', shift: 'noon' }, null] as never }))
      .toEqual({ ok: false, error: 'No stores selected.' })
    expect(sendDqConfirmPostDigest).not.toHaveBeenCalled()
  })

  it('caps one call at 100 targets AFTER dedupe, before loading or sending anything', async () => {
    setup()
    const many = (n: number) => Array.from({ length: n }, (_, i) => T(`s${i}`))
    expect(await notifySaAboutDqBulk({ client: 'ps', targets: many(101) }))
      .toEqual({ ok: false, error: 'Too many stores at once (101). Ask at most 100 at a time.' })
    expect(loadShiftRollup).not.toHaveBeenCalled()
    expect(sendDqConfirmPostDigest).not.toHaveBeenCalled()
    // 101 entries that dedupe to 100 are fine.
    const res = await notifySaAboutDqBulk({ client: 'ps', targets: [...many(100), T('s0')] })
    expect(res).toMatchObject({ ok: true })
  })

  it('refuses without the service-role client', async () => {
    hasAdminClient.mockReturnValue(false)
    setup()
    expect(await notifySaAboutDqBulk({ client: 'ps', targets: [T('a')] })).toMatchObject({ ok: false })
    expect(sendDqConfirmPostDigest).not.toHaveBeenCalled()
  })

  it('a target with sound-off evidence is skipped not_eligible and never sent', async () => {
    setup({ backfill: { a: bf('a', { day: 0 }), b: bf('b', { day: 3 }), c: bf('c', { day: 0 }) } })
    const res = await notifySaAboutDqBulk({ client: 'ps', targets: [T('a'), T('b'), T('c')] })
    expect(res).toMatchObject({ ok: true })
    const r = res as Ok
    expect(r.sent.map((s) => s.detId)).toEqual(['a', 'c'])
    expect(r.skipped).toEqual([expect.objectContaining({ detId: 'b', store: 'Beta', reason: 'not_eligible', bucket: 'other' })])
    expect(r.buckets).toEqual({ already_sent: [], no_login: [], other: ['Beta'], not_started: [] })
    expect(digestPairs().map((p) => p.detId)).toEqual(['a', 'c'])
  })

  it('re-derives eligibility from the server rollup: a client cannot add a store that is not a DQ item', async () => {
    setup({ dq: [dqItem('a', 'day')], backfill: { a: bf('a', { day: 0 }) } })
    const res = await notifySaAboutDqBulk({ client: 'mcdo', targets: [T('a'), T('zzz')] }) as { ok: true; skipped: { detId: string; reason: string }[] }
    expect(res.skipped.map((s) => [s.detId, s.reason])).toEqual([['zzz', 'not_eligible']])
    expect(digestPairs().map((p) => p.detId)).toEqual(['a'])
    // the rollup context was loaded only for the requested idof_no_window items
    expect(loadDqFixContext.mock.calls[0][2]).toEqual([dqItem('a', 'day')])
  })

  it('ONE digest call for the whole batch: the server-resolved store name and logins, the signed-in admin, the request day', async () => {
    setup({ stores: {
      a: { name: 'Alpha', sas: [{ id: 'e1', name: 'Cruz, Juan', user: 'u1', linked: ['u1b'] }] },
      b: { name: 'Beta', sas: [{ id: 'e1', name: 'Cruz, Juan', user: 'u1', linked: ['u1b'] }, { id: 'e2', name: 'Reyes, Ana', user: 'u2' }] },
    }, dq: [dqItem('a', 'day'), dqItem('b', 'day'), dqItem('b', 'night')],
    backfill: { a: bf('a', { day: 0 }), b: bf('b', { day: 0, night: 0 }) } })
    const res = await notifySaAboutDqBulk({ client: 'ps', targets: [T('a'), T('b'), T('b', 'night')] }) as Ok
    expect(sendDqConfirmPostDigest).toHaveBeenCalledTimes(1)
    const [sb, input] = sendDqConfirmPostDigest.mock.calls[0]
    expect(sb).toBe(createAdminClient.mock.results[0].value)
    expect(input).toMatchObject({ sentBy: 'admin-1', today: '2026-10-06' })
    expect(typeof input.loadEmails).toBe('function')
    expect(input.emailDeadlineAt).toBe(45_000)
    const recips = (p: DigestPair) => p.recipients.map((r) => [r.userId, r.employeeId, r.name])
    expect(input.pairs.map((p: DigestPair) => [p.detId, p.store, p.shift])).toEqual([['a', 'Alpha', 'day'], ['b', 'Beta', 'day'], ['b', 'Beta', 'night']])
    expect(recips(input.pairs[0])).toEqual([['u1', 'e1', 'Cruz, Juan'], ['u1b', 'e1', 'Cruz, Juan']])
    expect(recips(input.pairs[1])).toEqual([['u1', 'e1', 'Cruz, Juan'], ['u1b', 'e1', 'Cruz, Juan'], ['u2', 'e2', 'Reyes, Ana']])
    expect(recips(input.pairs[2])).toEqual(recips(input.pairs[1]))
    // the summary counts DISTINCT stores: b was asked for both shifts
    expect(res.sent).toEqual([{ detId: 'a', store: 'Alpha', shifts: ['day'] }, { detId: 'b', store: 'Beta', shifts: ['day', 'night'] }])
  })

  it('a store asked for day AND night is looked up ONCE', async () => {
    setup({ dq: [dqItem('a', 'day'), dqItem('a', 'night')], backfill: { a: bf('a', { day: 0, night: 0 }) } })
    const looked: string[] = []
    lookupHook.fn = async (detId) => { looked.push(detId) }
    await notifySaAboutDqBulk({ client: 'ps', targets: [T('a'), T('a', 'night')] })
    expect(looked).toEqual(['a'])
    expect(digestPairs().map((p) => p.shift)).toEqual(['day', 'night'])
  })

  it('maps every per-pair digest outcome into its bucket (none dropped); already_sent is a skip, not a failure', async () => {
    setup({
      stores: Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((d, i) => [d, { name: `S${d}`, sas: [{ id: `e${i}`, name: `SA${i}`, user: `u${i}` }] }])),
      dq: ['a', 'b', 'c', 'd', 'e'].map((d) => dqItem(d, 'day')),
      backfill: Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((d) => [d, bf(d, { day: 0 })])),
    })
    digestDefault({
      b: (p) => SKIPPED(p, 'already_sent', { sentAt: '2026-10-03T02:00:00Z' }),
      c: (p) => SKIPPED(p, 'opted_out'),
      d: (p) => SKIPPED(p, 'registry_disabled'),
      e: (p) => SKIPPED(p, 'failed'),
    })
    const res = await notifySaAboutDqBulk({ client: 'ps', targets: ['a', 'b', 'c', 'd', 'e'].map((d) => T(d)) }) as Ok
    expect(res.ok).toBe(true)
    expect(res.sent.map((s) => s.detId)).toEqual(['a'])
    expect(res.buckets).toEqual({ already_sent: ['Sb'], no_login: [], other: ['Sc', 'Sd', 'Se'], not_started: [] })
    expect(res.skipped.map((s) => [s.detId, s.reason])).toEqual([['b', 'already_sent'], ['c', 'opted_out'], ['d', 'disabled'], ['e', 'error']])
  })

  it('a pair the digest could not claim because every login is stale (no_recipient) is reported as no_login', async () => {
    setup()
    digestDefault({ b: (p) => SKIPPED(p, 'no_recipient') })
    const res = await notifySaAboutDqBulk({ client: 'ps', targets: [T('a'), T('b')] }) as Ok
    expect(res.sent.map((s) => s.detId)).toEqual(['a'])
    expect(res.skipped.map((s) => [s.detId, s.reason, s.bucket])).toEqual([['b', 'no_login', 'no_login']])
    expect(res.buckets.no_login).toEqual(['Beta'])
  })

  it('no SA / no login / a failed lookup never reach the digest; each lands in its bucket', async () => {
    setup({
      stores: {
        a: { name: 'Alpha', sas: [] },
        b: { name: 'Beta', sas: [{ id: 'e2', name: 'Reyes, Ana', user: null }] },
        c: { name: 'Gamma', sas: [{ id: 'e3', name: 'Dela, Pia', user: 'u3' }] },
      },
      dq: ['a', 'b', 'c', 'zz'].map((d) => dqItem(d, 'day')),
      backfill: Object.fromEntries(['a', 'b', 'c', 'zz'].map((d) => [d, bf(d, { day: 0 })])),
    })
    const res = await notifySaAboutDqBulk({ client: 'ps', targets: ['a', 'b', 'c', 'zz'].map((d) => T(d)) }) as Ok
    expect(digestPairs().map((p) => p.detId)).toEqual(['c'])
    expect(res.buckets).toEqual({ already_sent: [], no_login: ['Alpha', 'Beta'], other: ['Store zz'], not_started: [] })
    expect(res.skipped.find((s) => s.detId === 'zz')?.reason).toBe('error')
  })

  it('nobody askable: the digest is not called at all', async () => {
    setup({ stores: { a: { name: 'Alpha', sas: [] }, b: { name: 'Beta', sas: [] } }, dq: [dqItem('a', 'day'), dqItem('b', 'day')],
      backfill: { a: bf('a', { day: 0 }), b: bf('b', { day: 0 }) } })
    const res = await notifySaAboutDqBulk({ client: 'ps', targets: [T('a'), T('b')] }) as Ok
    expect(sendDqConfirmPostDigest).not.toHaveBeenCalled()
    expect(res.buckets.no_login).toEqual(['Alpha', 'Beta'])
  })

  it('a thrown lookup is an error skip and the rest of the batch still goes out', async () => {
    setup()
    lookupHook.fn = async (detId) => { if (detId === 'a') throw new Error('boom') }
    const res = await notifySaAboutDqBulk({ client: 'ps', targets: [T('a'), T('b')] }) as Ok
    expect(res.sent.map((s) => s.detId)).toEqual(['b'])
    expect(res.skipped.map((s) => [s.detId, s.reason])).toEqual([['a', 'error']])
  })

  it('a thrown digest send reports every askable pair as an error (the claim makes pressing again safe) and is still an ok call', async () => {
    setup()
    sendDqConfirmPostDigest.mockRejectedValue(new Error('rpc down'))
    const res = await notifySaAboutDqBulk({ client: 'ps', targets: [T('a'), T('b')] }) as Ok
    expect(res.ok).toBe(true)
    expect(res.sent).toEqual([])
    expect(res.skipped.map((s) => [s.detId, s.reason])).toEqual([['a', 'error'], ['b', 'error']])
  })

  it('the bulk send never writes notifications itself, and never uses the single sender', async () => {
    setup()
    await notifySaAboutDqBulk({ client: 'ps', targets: [T('a'), T('b')] })
    expect(sendDqConfirmPostDigest).toHaveBeenCalledTimes(1)
    expect(sendDqConfirmPost).not.toHaveBeenCalled()
    expect(adminDirectWrites).toEqual([])
  })

  it('a rollup load failure is a clean error and sends nothing', async () => {
    setup()
    loadShiftRollup.mockRejectedValue(new Error('detachments read failed'))
    expect(await notifySaAboutDqBulk({ client: 'ps', targets: [T('a')] })).toEqual({ ok: false, error: 'Could not check which stores can be asked. Try again.' })
    expect(sendDqConfirmPostDigest).not.toHaveBeenCalled()
  })

  it('audits each SENT pair with the unchanged dq_notify_sa shape (via dq_bulk); skipped pairs are not audited', async () => {
    setup()
    digestDefault({ a: (p) => ({ ...SENT(p, ['Cruz, Juan']), notified: 2, emailed: 1 }), b: (p) => SKIPPED(p, 'already_sent') })
    await notifySaAboutDqBulk({ client: 'ps', targets: [T('a'), T('b')] })
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect(logAuditEvent).toHaveBeenCalledWith({
      action: 'detachment.dq_notify_sa', resourceType: 'detachment', resourceId: 'a',
      metadata: { shift: 'day', store: 'Alpha', notified: 2, emailed: 1, failed: 0, employee_ids: ['e1'], via: 'dq_bulk' },
    })
  })

  it('parity: the single action and the bulk action resolve the SAME store name and logins for a store', async () => {
    setup()
    await notifySaAboutDq({ detId: 'a', shift: 'day' })
    await notifySaAboutDqBulk({ client: 'ps', targets: [T('a')] })
    const single = sendDqConfirmPost.mock.calls[0][1]
    const bulk = digestPairs()[0]
    expect(bulk).toMatchObject({ detId: single.detId, store: single.store, shift: single.shift })
    expect(bulk.recipients).toEqual(single.recipients)
    expect(sendDqConfirmPost.mock.calls[0][0]).toBe(sendDqConfirmPostDigest.mock.calls[0][0])
  })

  describe('concurrency + time budget (SA lookups are bounded; the digest is one call)', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `s${i}`)
    function setupMany(n: number) {
      const ids = many(n)
      setup({
        stores: Object.fromEntries(ids.map((d, i) => [d, { name: `Store ${d}`, sas: [{ id: `e${i}`, name: `SA ${i}`, user: `u${i}` }] }])),
        dq: ids.map((d) => dqItem(d, 'day')),
        backfill: Object.fromEntries(ids.map((d) => [d, bf(d, { day: 0 })])),
      })
      return ids
    }
    const settle = () => new Promise((r) => setTimeout(r, 0))

    it('looks up at most 4 stores at a time, each once; ONE digest call carries them all; the summary keeps request order', async () => {
      const ids = setupMany(12)
      const waiting: (() => void)[] = []
      let inFlight = 0
      let peak = 0
      const started: string[] = []
      lookupHook.fn = (detId) => new Promise<void>((resolve) => {
        started.push(detId); inFlight++; peak = Math.max(peak, inFlight)
        waiting.push(() => { inFlight--; resolve() })
      })
      const run = notifySaAboutDqBulk({ client: 'ps', targets: ids.map((d) => T(d)) })
      await settle(); await settle(); await settle()
      expect(started).toHaveLength(4)
      for (let k = 0; k < 200; k++) { await settle(); waiting.shift()?.() }
      const res = await run as Ok
      expect(peak).toBe(4)
      expect([...started].sort()).toEqual([...ids].sort())
      expect(sendDqConfirmPostDigest).toHaveBeenCalledTimes(1)
      expect(digestPairs().map((p) => p.detId)).toEqual(ids)
      expect(res.sent.map((s) => s.detId)).toEqual(ids)
      expect(res.buckets.not_started).toEqual([])
    })

    it('when the lookup time is spent it starts no new lookups: those pairs are not_started and are never sent to the digest', async () => {
      const ids = setupMany(12)
      // each lookup "takes" 20 s of the hand-driven clock; 4 start at t=0, so the 35 s lookup deadline (45 s budget - 10 s reserve) is gone before a 5th starts
      lookupHook.fn = async () => { clock.now += 20_000 }
      const res = await notifySaAboutDqBulk({ client: 'ps', targets: ids.map((d) => T(d)) }) as Ok
      expect(res.ok).toBe(true)
      expect(digestPairs().map((p) => p.detId)).toEqual(ids.slice(0, 4))
      expect(res.sent.map((s) => s.detId)).toEqual(ids.slice(0, 4))
      expect(res.skipped.map((s) => [s.detId, s.reason, s.bucket])).toEqual(ids.slice(4).map((d) => [d, 'not_started', 'not_started']))
      expect(res.buckets.not_started).toEqual(ids.slice(4).map((d) => `Store ${d}`))
      expect(res.buckets.other).toEqual([])
    })

    it('reserves 10 s: at 40 s of the 45 s budget no NEW lookup starts (the tail is kept for the RPC, emails and the summary)', async () => {
      setupMany(5)
      let calls = 0
      lookupHook.fn = async () => { if (calls++ === 0) clock.now = 40_000 } // the first lookup ends at 40 s
      const res = await notifySaAboutDqBulk({ client: 'ps', targets: ['s0', 's1', 's2', 's3', 's4'].map((d) => T(d)) }) as Ok
      // s0..s3 started at t=0; s4 would start at 40 s: inside the 45 s budget but past the 35 s lookup deadline
      expect(digestPairs().map((p) => p.detId)).toEqual(['s0', 's1', 's2', 's3'])
      expect(res.buckets.not_started).toEqual(['Store s4'])
      expect(sendDqConfirmPostDigest.mock.calls[0][1].emailDeadlineAt).toBe(45_000)
    })

    it('the budget is measured from the start of the action, so a slow rollup load eats into it: no lookup starts, no digest, all not_started', async () => {
      const ids = setupMany(6)
      loadShiftRollup.mockImplementation(async () => { clock.now += 50_000; return { dq: ids.map((d) => dqItem(d, 'day')), perStore: ids.map((d) => ({ id: d, name: `Store ${d}` })) } })
      const res = await notifySaAboutDqBulk({ client: 'ps', targets: ids.map((d) => T(d)) }) as Ok
      expect(sendDqConfirmPostDigest).not.toHaveBeenCalled()
      expect(res.sent).toEqual([])
      expect(res.buckets.not_started).toHaveLength(6)
    })

    describe('on the REAL wall clock (no clock source mocked)', () => {
      it('a lookup ALREADY RUNNING when the deadline passes is abandoned: its pair is not_started, never claimed, its late result ignored; pressing again picks it up', async () => {
        dateNow.mockRestore() // the real Date.now; getRequestNow is not even provided by the module mock above
        budget.ms = 600
        budget.reserveMs = 520 // lookups must be done ~80 ms after the action starts
        const ids = setupMany(5)
        let slowFinished = false
        lookupHook.fn = async (detId) => {
          if (detId === 's3') { await new Promise((r) => setTimeout(r, 500)); slowFinished = true } // crosses the deadline while running
          else await new Promise((r) => setTimeout(r, 5))
        }
        const res = await notifySaAboutDqBulk({ client: 'ps', targets: ids.map((d) => T(d)) }) as Ok
        expect(slowFinished).toBe(false) // the action did not wait for it
        expect(digestPairs().map((p) => p.detId)).toEqual(['s0', 's1', 's2', 's4'])
        expect(res.sent.map((s) => s.detId)).toEqual(['s0', 's1', 's2', 's4'])
        expect(res.skipped.map((s) => [s.detId, s.reason, s.bucket])).toEqual([['s3', 'not_started', 'not_started']])
        expect(res.buckets.not_started).toEqual(['Store s3'])
        // the late result changes nothing: no second digest call, no audit for it
        await new Promise((r) => setTimeout(r, 600))
        expect(slowFinished).toBe(true)
        expect(sendDqConfirmPostDigest).toHaveBeenCalledTimes(1)
        expect(logAuditEvent.mock.calls.map((c) => c[0].resourceId)).not.toContain('s3')

        // second press: only the leftover pair, fast lookup this time -> sent
        lookupHook.fn = null
        budget.ms = null; budget.reserveMs = null
        sendDqConfirmPostDigest.mockClear()
        const again = await notifySaAboutDqBulk({ client: 'ps', targets: [T('s3')] }) as Ok
        expect(digestPairs().map((p) => p.detId)).toEqual(['s3'])
        expect(again.sent.map((s) => s.detId)).toEqual(['s3'])
        expect(again.buckets.not_started).toEqual([])
      })

      it('lookups never started because the deadline passed between starts are not_started too', async () => {
        dateNow.mockRestore()
        budget.ms = 600
        budget.reserveMs = 520
        const ids = setupMany(8)
        // every lookup takes ~50 ms: the first 4 start at 0, the next batch would start at ~50 ms (still < 80 ms) and
        // finish at ~100 ms > 80 ms, so it is abandoned mid-flight; whatever did not finish in time is not_started
        lookupHook.fn = async () => { await new Promise((r) => setTimeout(r, 50)) }
        const res = await notifySaAboutDqBulk({ client: 'ps', targets: ids.map((d) => T(d)) }) as Ok
        expect(digestPairs().map((p) => p.detId)).toEqual(ids.slice(0, 4))
        expect(res.buckets.not_started).toEqual(ids.slice(4).map((d) => `Store ${d}`))
      })
    })
  })
})
