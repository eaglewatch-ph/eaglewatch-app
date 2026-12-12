import { beforeEach, describe, expect, it, vi } from 'vitest'

// The TS half of the daily hard-copy promise sweep. The admin client is scripted (every RPC is recorded and answered from `h.rpc`), the
// registry / preference reads are scripted, and `send` is injected, so what is asserted is the sweep's own decisions: what it enqueues,
// what it suppresses (and with which reason), and what it never sends.

const GUARD_USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SUP_USER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const EMP = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const PROMISE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const TOKEN = '11111111-1111-4111-8111-111111111111'
const TODAY = '2026-11-09'

const h = vi.hoisted(() => ({
  rpc: {} as Record<string, (args: any) => { data?: any; error?: any }>,
  calls: [] as Array<{ fn: string; args: any }>,
  emails: {} as Record<string, string | null>,
  dispatch: {} as Record<string, { mode: string; channels?: string[] }>,
  optedOut: {} as Record<string, string[]>,
  optedOutKnown: true,
  ranges: [] as Array<[number, number]>,
}))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/notifications/dispatch', () => ({
  resolveDispatch: vi.fn(async (source: string, key: string) => h.dispatch[`${source}:${key}`] ?? { mode: 'legacy', channels: ['in_app', 'email'] }),
}))
vi.mock('@/lib/notifications/kind-opt-out', () => ({
  readOptedOutUserIds: vi.fn(async (_sb: unknown, ids: string[], key: string) =>
    h.optedOutKnown ? { known: true, ids: new Set(ids.filter((i) => (h.optedOut[key] ?? []).includes(i))) } : { known: false }),
}))

import { runDoc201PromiseSweep } from '../promise-sweep'

function makeSb() {
  return {
    // A PostgREST-like rpc builder: awaited as is it returns at most 1,000 rows (the API cap); .order() is a no-op, .range(a, b) pages.
    rpc: vi.fn((fn: string, args: any) => {
      h.calls.push({ fn, args })
      const f = h.rpc[fn]
      const res = f ? f(args) : { data: null, error: null }
      const page = (from: number, to: number) => ({ ...res, status: 200, data: Array.isArray(res.data) ? res.data.slice(from, to + 1) : res.data })
      const builder: any = {
        order: () => builder,
        range: async (from: number, to: number) => { h.ranges.push([from, to]); return page(from, Math.min(to, from + 999)) },
        then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(page(0, 999)).then(ok, bad),
      }
      return builder
    }),
    from: (table: string) => ({
      select: () => ({
        in: async (_c: string, ids: string[]) => ({
          data: table === 'profiles' ? ids.filter((i) => h.emails[i]).map((i) => ({ id: i, email: h.emails[i] })) : [],
          error: null,
        }),
      }),
    }),
  }
}

const cand = (over: Partial<any> = {}) => ({
  promise_id: PROMISE, employee_id: EMP, kind: 'due', recipient_user_id: GUARD_USER, recipient_role: 'guard', source: 'guard_account', ...over,
})
const claim = (over: Partial<any> = {}) => ({
  id: 1, promise_id: PROMISE, employee_id: EMP, kind: 'due', recipient_user_id: GUARD_USER, recipient_role: 'guard', channel: 'in_app',
  attempts: 1, claim_token: TOKEN, ...over,
})
const ctxRow = (over: Partial<any> = {}) => ({
  id: 1, kind: 'due', recipient_role: 'guard', recipient_name: 'Guard One', recipient_email: 'guard.one+synthetic@example.test', employee_id: EMP,
  guard_name: 'Guard One', doc_label: 'Security License', promise_kind: 'will_submit', promised_by: TODAY, overdue_days: null,
  promiser_role: 'guard', promiser_name: 'Guard One', ...over,
})

/** Script one run: `candidates`, then the claim answers `claims` once and then nothing. */
function script(o: { candidates?: any[]; claims?: any[]; context?: any[]; deliver?: any; verify?: boolean }) {
  let claimed = false
  h.rpc.doc201_promise_notice_candidates = () => ({ data: o.candidates ?? [] })
  h.rpc.doc201_promise_notice_enqueue = () => ({ data: { enqueued: 1, reactivated: 0, suppressed_lifecycle: 0, suppressed_obsolete: 0 } })
  h.rpc.doc201_promise_notice_claim = () => { const d = claimed ? [] : (o.claims ?? []); claimed = true; return { data: d } }
  h.rpc.doc201_promise_notice_context = () => ({ data: o.context ?? [] })
  h.rpc.doc201_promise_notice_deliver_in_app = () => ({ data: o.deliver ?? { status: 'sent', notification_id: 'n1' } })
  h.rpc.doc201_promise_notice_verify_claim = () => ({ data: o.verify ?? true })
  h.rpc.doc201_promise_notice_email_result = () => ({ data: { status: 'sent' } })
  h.rpc.doc201_promise_notice_suppress = () => ({ data: true })
}
const called = (fn: string) => h.calls.filter((c) => c.fn === fn)
const run = (send: any = vi.fn(async (_a: unknown) => ({ ok: true }) as any)) =>
  runDoc201PromiseSweep(makeSb(), { today: TODAY, send, appUrl: 'https://app.example.test', claimBatch: 10 }).then((res) => ({ res, send }))

beforeEach(() => {
  h.rpc = {}; h.calls = []; h.ranges = []; h.dispatch = {}; h.optedOut = {}; h.optedOutKnown = true
  h.emails = { [GUARD_USER]: 'guard.one+synthetic@example.test', [SUP_USER]: 'sup.one+synthetic@example.test' }
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('enqueue', () => {
  it('enqueues in_app + email per surviving candidate, with the PHT day', async () => {
    script({ candidates: [cand()] })
    await run()
    const [enq] = called('doc201_promise_notice_enqueue')
    expect(enq.args.p_today).toBe(TODAY)
    expect(enq.args.p_rows).toEqual([
      { promise_id: PROMISE, kind: 'due', recipient_user_id: GUARD_USER, channel: 'in_app' },
      { promise_id: PROMISE, kind: 'due', recipient_user_id: GUARD_USER, channel: 'email' },
    ])
  })

  it('still calls enqueue with [] when nothing survives (its suppression sweep must run)', async () => {
    script({ candidates: [] })
    await run()
    expect(called('doc201_promise_notice_enqueue').map((c) => c.args.p_rows)).toEqual([[]])
  })

  it('R1-B4: more than 1,000 candidates are all read (paged), not just the first API page', async () => {
    const many = Array.from({ length: 1001 }, (_, i) => cand({ promise_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` }))
    script({ candidates: many })
    const { res } = await run()
    expect(res.candidates).toBe(1001)
    expect(h.ranges).toEqual([[0, 999], [1000, 1999]])
    expect(called('doc201_promise_notice_enqueue').flatMap((c) => c.args.p_rows)).toHaveLength(2002)   // in_app + email per candidate
  })

  it('registry off for the kind: nothing enqueued for it', async () => {
    h.dispatch['personal:doc201.hard_copy_due'] = { mode: 'skip' }
    script({ candidates: [cand(), cand({ kind: 'overdue', recipient_user_id: SUP_USER, recipient_role: 'supervisor' })] })
    await run()
    const rows = called('doc201_promise_notice_enqueue')[0].args.p_rows
    expect(rows.every((r: any) => r.kind === 'overdue')).toBe(true)
    expect(rows).toHaveLength(2)
  })

  it('kill switch (legacy mode) still delivers: the SQL recipients ARE the legacy recipients', async () => {
    h.dispatch['personal:doc201.hard_copy_due'] = { mode: 'legacy', channels: ['in_app'] }
    script({ candidates: [cand()] })
    await run()
    expect(called('doc201_promise_notice_enqueue')[0].args.p_rows).toEqual([
      { promise_id: PROMISE, kind: 'due', recipient_user_id: GUARD_USER, channel: 'in_app' },
    ])
  })

  it('an opted-out guard gets nothing enqueued', async () => {
    h.optedOut['doc201.hard_copy_due'] = [GUARD_USER]
    script({ candidates: [cand()] })
    await run()
    expect(called('doc201_promise_notice_enqueue')[0].args.p_rows).toEqual([])
  })

  it('a supervisor whose preferences cannot be read is still delivered to (unknown => deliver)', async () => {
    h.optedOutKnown = false
    script({ candidates: [cand({ kind: 'overdue', recipient_user_id: SUP_USER, recipient_role: 'supervisor' })] })
    await run()
    expect(called('doc201_promise_notice_enqueue')[0].args.p_rows.map((r: any) => r.channel)).toEqual(['in_app', 'email'])
  })

  it('no email row for a recipient without an address', async () => {
    h.emails = {}
    script({ candidates: [cand()] })
    await run()
    expect(called('doc201_promise_notice_enqueue')[0].args.p_rows.map((r: any) => r.channel)).toEqual(['in_app'])
  })

  it('a failing candidates read fails the run (not a quiet day)', async () => {
    h.rpc.doc201_promise_notice_candidates = () => ({ error: { code: 'x' } })
    await expect(run()).rejects.toThrow()
  })
})

describe('delivery', () => {
  it('happy path: in-app row delivered with the worded title / body and the guard href', async () => {
    script({ claims: [claim()], context: [ctxRow()] })
    const { res } = await run()
    const [d] = called('doc201_promise_notice_deliver_in_app')
    expect(d.args).toMatchObject({ p_id: 1, p_token: TOKEN, p_href: '/dashboard/documents', p_today: TODAY })
    expect(d.args.p_title).toContain('Security License')
    expect(d.args.p_title.length).toBeLessThanOrEqual(200)
    expect(res.inAppSent).toBe(1)
    expect(called('doc201_promise_notice_suppress')).toHaveLength(0)
  })

  it('a supervisor row links to the guard page in the supervisors portal', async () => {
    script({
      claims: [claim({ kind: 'overdue', recipient_user_id: SUP_USER, recipient_role: 'supervisor' })],
      context: [ctxRow({ kind: 'overdue', recipient_role: 'supervisor', overdue_days: 3 })],
    })
    await run()
    expect(called('doc201_promise_notice_deliver_in_app')[0].args.p_href).toBe(`/dashboard/supervisors-portal/guards/${EMP}`)
  })

  it('registry off at delivery => suppress registry_off, nothing delivered', async () => {
    h.dispatch['personal:doc201.hard_copy_due'] = { mode: 'skip' }
    script({ claims: [claim()], context: [ctxRow()] })
    const { res } = await run()
    expect(called('doc201_promise_notice_suppress')[0].args).toEqual({ p_id: 1, p_token: TOKEN, p_reason: 'registry_off' })
    expect(called('doc201_promise_notice_deliver_in_app')).toHaveLength(0)
    expect(res.suppressedRegistryOff).toBe(1)
  })

  it('the channel switched off in the registry => registry_off', async () => {
    h.dispatch['personal:doc201.hard_copy_due'] = { mode: 'legacy', channels: ['in_app'] }
    script({ claims: [claim({ channel: 'email' })], context: [ctxRow()] })
    const { send } = await run()
    expect(called('doc201_promise_notice_suppress')[0].args.p_reason).toBe('registry_off')
    expect(send).not.toHaveBeenCalled()
  })

  it('opted out at delivery => suppress opt_out (reversible), nothing delivered', async () => {
    h.optedOut['doc201.hard_copy_due'] = [GUARD_USER]
    script({ claims: [claim()], context: [ctxRow()] })
    const { res } = await run()
    expect(called('doc201_promise_notice_suppress')[0].args.p_reason).toBe('opt_out')
    expect(called('doc201_promise_notice_deliver_in_app')).toHaveLength(0)
    expect(res.suppressedOptOut).toBe(1)
  })

  it('stale_claim from the RPC => counted, no second delivery attempt', async () => {
    script({ claims: [claim()], context: [ctxRow()], deliver: { status: 'stale_claim' } })
    const { res } = await run()
    expect(res.staleClaims).toBe(1)
    expect(res.inAppSent).toBe(0)
    expect(called('doc201_promise_notice_deliver_in_app')).toHaveLength(1)
  })

  it('the RPC suppressing (promise no longer eligible) is counted, not an error', async () => {
    script({ claims: [claim()], context: [ctxRow()], deliver: { status: 'suppressed', reason: 'lifecycle' } })
    const { res } = await run()
    expect(res.suppressedByRpc).toBe(1)
    expect(res.errors).toBe(0)
  })

  it('a gone promise (null context) is worded generically and left to the RPC to suppress', async () => {
    script({ claims: [claim()], context: [], deliver: { status: 'suppressed', reason: 'lifecycle' } })
    await run()
    expect(called('doc201_promise_notice_deliver_in_app')[0].args.p_title.length).toBeGreaterThan(0)
  })

  it('a thrown RPC error is tolerated per row; the next row still goes out', async () => {
    script({ claims: [claim({ id: 1 }), claim({ id: 2 })], context: [ctxRow({ id: 1 }), ctxRow({ id: 2 })] })
    h.rpc.doc201_promise_notice_deliver_in_app = (a) => (a.p_id === 1 ? { error: { code: 'x' } } : { data: { status: 'sent' } })
    const { res } = await run()
    expect(res.errors).toBe(1)
    expect(res.inAppSent).toBe(1)
  })
})

describe('email leg', () => {
  const emailClaim = () => claim({ channel: 'email' })

  it('verifies the claim immediately before the send, then records sent', async () => {
    script({ claims: [emailClaim()], context: [ctxRow()] })
    const order: string[] = []
    const send = vi.fn(async (_a: unknown) => { order.push('send'); return { ok: true } as any })
    const orig = h.rpc.doc201_promise_notice_verify_claim
    h.rpc.doc201_promise_notice_verify_claim = (a) => { order.push('verify'); return orig(a) }
    const { res } = await run(send)
    expect(order).toEqual(['verify', 'send'])
    expect(send.mock.calls[0][0]).toMatchObject({ to: 'guard.one+synthetic@example.test', throttle: { source: 'personal', kind: 'doc201.hard_copy_due' } })
    expect(called('doc201_promise_notice_email_result')[0].args).toMatchObject({ p_outcome: 'sent', p_token: TOKEN })
    expect(res.emailSent).toBe(1)
  })

  it('verify_claim false => no send, no result written', async () => {
    script({ claims: [emailClaim()], context: [ctxRow()], verify: false })
    const { send, res } = await run()
    expect(send).not.toHaveBeenCalled()
    expect(called('doc201_promise_notice_email_result')).toHaveLength(0)
    expect(res.staleClaims).toBe(1)
  })

  it('deliberate suppression (throttle / cap / pause) => email_suppressed, NOT a retry', async () => {
    script({ claims: [emailClaim()], context: [ctxRow()] })
    const { res } = await run(vi.fn(async () => ({ ok: false, error: 'throttled', suppressed: 'throttled' }) as any))
    expect(called('doc201_promise_notice_suppress')[0].args.p_reason).toBe('email_suppressed')
    expect(called('doc201_promise_notice_email_result')).toHaveLength(0)
    expect(res.suppressedEmail).toBe(1)
  })

  it('a real failure => email_result retry with a constant code', async () => {
    script({ claims: [emailClaim()], context: [ctxRow()] })
    const { res } = await run(vi.fn(async () => ({ ok: false, error: 'boom for Guard One' }) as any))
    expect(called('doc201_promise_notice_email_result')[0].args).toMatchObject({ p_outcome: 'retry', p_error_code: 'send_failed' })
    expect(called('doc201_promise_notice_suppress')).toHaveLength(0)
    expect(res.emailRetry).toBe(1)
  })

  it('a send that throws is a retry too', async () => {
    script({ claims: [emailClaim()], context: [ctxRow()] })
    const { res } = await run(vi.fn(async () => { throw new Error('network') }))
    expect(called('doc201_promise_notice_email_result')[0].args.p_outcome).toBe('retry')
    expect(res.emailRetry).toBe(1)
  })

  it('stale_claim from email_result => counted, not a double count', async () => {
    script({ claims: [emailClaim()], context: [ctxRow()] })
    h.rpc.doc201_promise_notice_email_result = () => ({ data: { status: 'stale_claim' } })
    const { res } = await run()
    expect(res.staleClaims).toBe(1)
    expect(res.emailSent).toBe(0)
  })

  it('no address at delivery => email_suppressed, nothing sent', async () => {
    script({ claims: [emailClaim()], context: [ctxRow({ recipient_email: null })] })
    const { send } = await run()
    expect(send).not.toHaveBeenCalled()
    expect(called('doc201_promise_notice_suppress')[0].args.p_reason).toBe('email_suppressed')
  })
})

describe('budget', () => {
  it('stops claiming when the deadline has passed', async () => {
    script({ claims: [claim()], context: [ctxRow()] })
    const res = await runDoc201PromiseSweep(makeSb(), { today: TODAY, deadlineMs: Date.now() - 1, send: vi.fn() as any })
    expect(res.timeBudgetHit).toBe(true)
    expect(called('doc201_promise_notice_claim')).toHaveLength(0)
  })
})
