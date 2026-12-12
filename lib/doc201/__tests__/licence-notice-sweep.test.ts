import { beforeEach, describe, expect, it, vi } from 'vitest'

// The TS half of the licence notice sweep. The admin client is scripted (every RPC is recorded and answered from `h.rpc`), the registry and the
// officer read are scripted, and `send` is injected: what is asserted is the runner's own decisions (what it asks SQL for, what it suppresses,
// what it never sends), never the SQL rules (those are the pgTAP file's).

const GUARD_USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SUP_USER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const EMP = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const EMP2 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'
const DET = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const TOKEN = '11111111-1111-4111-8111-111111111111'
const TODAY = '2026-11-14'

const h = vi.hoisted(() => ({
  rpc: {} as Record<string, (args: any) => { data?: any; error?: any }>,
  calls: [] as Array<{ fn: string; args: any }>,
  registry: {} as Record<string, { enabled: boolean; channels: string[] } | 'throw'>,
}))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/notifications/registry', () => ({
  getNotificationMetaStrict: vi.fn(async (source: string, key: string) => {
    const r = h.registry[`${source}:${key}`] ?? { enabled: true, channels: ['in_app', 'email'] }
    if (r === 'throw') throw new Error('notification registry read failed')
    return r
  }),
}))
vi.mock('../training-officer-server', () => ({
  // pii-ok: synthetic officer number for the runner test
  loadTrainingOfficer: vi.fn(async () => ({ name: null, phone: '0917 000 0000' })),
}))

import { buildLicenceChannels, runLicenceNoticeSweep, LicenceNoticeBusyError } from '../licence-notice-sweep'
import { licenceSweepHealth } from '../licence-notice-health'

function makeSb() {
  return {
    rpc: vi.fn(async (fn: string, args: any) => {
      h.calls.push({ fn, args })
      const f = h.rpc[fn]
      return f ? f(args) : { data: null, error: null }
    }),
  }
}

const claim = (over: Partial<any> = {}) => ({
  id: 1, stage: 'expired', recipient_role: 'supervisor', recipient_user_id: SUP_USER, employee_id: null, detachment_id: DET,
  channel: 'in_app', batch_key: `cron:${TODAY}:x`, attempts: 1, claim_token: TOKEN, lineup: true, ...over,
})
const member = (over: Partial<any> = {}) => ({
  employee_id: EMP, guard_name: 'Cruz, Ana', guard_code: 'EW-0012', detachment_name: 'Alpha Post', licence_expiry_date: '2026-11-03', stage: 'expired', ...over,
})
const ctxRow = (over: Partial<any> = {}) => ({
  id: 1, recipient_name: 'Sup One', recipient_email: 'sup.one+synthetic@example.test', detachment_name: 'Alpha Post', email_payload: null,
  payload_version: 0, members: [member()], ...over,
})
const ENQ = { rows: 1, members: 1, dropped_members: 0, suppressed_rows: 0, hr_unreachable: 0, results: [] as any[] }

function script(o: { claims?: any[]; context?: any[] | ((a: any) => any[]); enqueue?: any; deliver?: any[]; verify?: any[]; emailResult?: any }) {
  let claimed = false
  const deliver = [...(o.deliver ?? [])]
  const verify = [...(o.verify ?? [])]
  h.rpc.doc201_licence_notice_enqueue = () => ({ data: o.enqueue ?? ENQ })
  h.rpc.doc201_licence_notice_claim = () => { const d = claimed ? [] : (o.claims ?? []); claimed = true; return { data: d } }
  h.rpc.doc201_licence_notice_context = (a) => ({ data: typeof o.context === 'function' ? o.context(a) : (o.context ?? []) })
  h.rpc.doc201_licence_notice_deliver_in_app = () => ({ data: deliver.shift() ?? { status: 'sent', notification_id: 'n1' } })
  h.rpc.doc201_licence_notice_verify_claim = (a) => ({
    data: verify.shift() ?? {
      status: 'ok', payload: { ...a.p_payload, member_ids: a.p_member_ids }, idempotency_key: 'doc201-licence-notice:1:v1',
    },
  })
  h.rpc.doc201_licence_notice_email_result = () => ({ data: o.emailResult ?? { status: 'sent' } })
  h.rpc.doc201_licence_notice_suppress = () => ({ data: true })
}
const called = (fn: string) => h.calls.filter((c) => c.fn === fn)
const run = (send: any = vi.fn(async (_a: unknown) => ({ ok: true }) as any), extra: Record<string, unknown> = {}) =>
  runLicenceNoticeSweep(makeSb(), { today: TODAY, send, appUrl: 'https://app.example.test', claimBatch: 10, ...extra }).then((res) => ({ res, send }))

beforeEach(() => {
  h.rpc = {}; h.calls = []; h.registry = {}
  delete process.env.NOTIF_REGISTRY_DOCUMENTS_OFF
  delete process.env.RESEND_FROM_EMAIL
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('buildLicenceChannels', () => {
  it('reads all six kinds from the registry; a switched-off kind is an empty list', async () => {
    h.registry['supervisor:doc201.licence_expired'] = { enabled: false, channels: ['in_app', 'email'] }
    h.registry['admin:doc201.licence_expiring_no_supervisor'] = { enabled: true, channels: ['email'] }
    const c = await buildLicenceChannels()
    expect(c.supervisor.expired).toEqual([])
    expect(c.supervisor.expiring).toEqual(['in_app', 'email'])
    expect(c.hr.expiring).toEqual(['email'])
    expect(c.guard.expired).toEqual(['in_app', 'email'])
  })

  it('a switched-off on-duty kind empties only that stage; the guard has no on-duty switch', async () => {
    h.registry['supervisor:doc201.licence_expired_on_duty'] = { enabled: false, channels: ['in_app', 'email'] }
    const c = await buildLicenceChannels()
    expect(c.supervisor.expired_on_duty).toEqual([])
    expect(c.supervisor.expired).toEqual(['in_app', 'email'])
    expect(c.hr.expired_on_duty).toEqual(['in_app', 'email'])
    expect(c.guard.expired_on_duty).toEqual([])
  })

  it('the documents kill switch never turns a disabled kind back on (F8)', async () => {
    process.env.NOTIF_REGISTRY_DOCUMENTS_OFF = 'true'
    h.registry['personal:doc201.licence_expired'] = { enabled: false, channels: ['in_app', 'email'] }
    expect((await buildLicenceChannels()).guard.expired).toEqual([])
  })

  it('a registry read failure throws', async () => {
    h.registry['admin:doc201.licence_expired_no_supervisor'] = 'throw'
    await expect(buildLicenceChannels()).rejects.toThrow()
  })
})

describe('enqueue', () => {
  it('is called once with the registry channels and the PHT day; the run reports its counts', async () => {
    h.registry['personal:doc201.licence_expiring'] = { enabled: false, channels: ['in_app'] }
    script({ enqueue: { ...ENQ, rows: 4, members: 6, dropped_members: 1, suppressed_rows: 2, hr_unreachable: 1 } })
    const { res } = await run()
    const enq = called('doc201_licence_notice_enqueue')
    expect(enq).toHaveLength(1)
    expect(enq[0].args.p_today).toBe(TODAY)
    expect(enq[0].args.p_channels.guard.expiring).toEqual([])
    expect(enq[0].args.p_channels.supervisor.expired).toEqual(['in_app', 'email'])
    expect(enq[0].args.p_actor ?? null).toBeNull()
    expect(res).toMatchObject({ rows: 4, members: 6, droppedMembers: 1, suppressedRows: 2, hrUnreachable: 1 })
  })

  it('a lock timeout on the enqueue advisory lock (55P03) throws the typed busy error, any other error a plain one', async () => {
    h.rpc.doc201_licence_notice_enqueue = () => ({ error: { code: '55P03' } })
    await expect(run()).rejects.toBeInstanceOf(LicenceNoticeBusyError)
    h.rpc.doc201_licence_notice_enqueue = () => ({ error: { code: '22023' } })
    await expect(run()).rejects.not.toBeInstanceOf(LicenceNoticeBusyError)
  })

  it('an RPC error on enqueue or claim throws', async () => {
    h.rpc.doc201_licence_notice_enqueue = () => ({ error: { code: 'x' } })
    await expect(run()).rejects.toThrow()
    h.rpc = {}
    script({})
    h.rpc.doc201_licence_notice_claim = () => ({ error: { code: 'x' } })
    await expect(run()).rejects.toThrow()
  })
})

describe('claim loop', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => claim({ id: i + 1 }))
  it('stops on a short batch', async () => {
    script({ claims: many(3), context: [ctxRow()] })
    await run()
    expect(called('doc201_licence_notice_claim')).toHaveLength(1)
  })
  it('stops on maxBatches', async () => {
    h.rpc.doc201_licence_notice_enqueue = () => ({ data: ENQ })
    h.rpc.doc201_licence_notice_claim = () => ({ data: many(10) })
    h.rpc.doc201_licence_notice_context = () => ({ data: [] })
    const { res } = await run(undefined, { maxBatches: 2 })
    expect(called('doc201_licence_notice_claim')).toHaveLength(2)
    // F1: the loop gave up with the last batch still full: the run must not look clean
    expect(res.backlog).toBe(true)
    expect(res.timeBudgetHit).toBe(false)
  })
  it('a short last batch is not a backlog', async () => {
    script({ claims: many(3), context: [ctxRow()] })
    expect((await run()).res.backlog).toBe(false)
  })
  it('checks the budget before EACH row: the unstarted claims are released, nothing else is touched (B2)', async () => {
    script({ claims: many(5), context: [ctxRow()] })
    let t = 1_000
    const now = vi.spyOn(Date, 'now').mockImplementation(() => t)
    // every delivery costs 10 ms of the 25 ms budget: rows 1..3 start, rows 4 and 5 do not
    h.rpc.doc201_licence_notice_deliver_in_app = () => { t += 10; return { data: { status: 'sent', notification_id: 'n1' } } }
    h.rpc.doc201_licence_notice_release = () => ({ data: 2 })
    try {
      const { res } = await run(undefined, { deadlineMs: 1_025 })
      expect(res.timeBudgetHit).toBe(true)
      expect(res.inAppSent).toBe(3)
      expect(res.errors).toBe(0)
      expect(called('doc201_licence_notice_deliver_in_app')).toHaveLength(3)
      const rel = called('doc201_licence_notice_release')
      expect(rel).toHaveLength(1)
      expect(rel[0].args).toEqual({ p_ids: [4, 5], p_tokens: [TOKEN, TOKEN] })
      expect(called('doc201_licence_notice_claim')).toHaveLength(1)
    } finally {
      now.mockRestore()
    }
  })
  it('a failed release is counted as errors (the leases then expire on their own), never thrown', async () => {
    script({ claims: many(2), context: [ctxRow()] })
    h.rpc.doc201_licence_notice_release = () => ({ error: { message: 'boom' } })
    // the deadline passes between the claim and the first row
    let calls = 0
    const now = vi.spyOn(Date, 'now').mockImplementation(() => (calls++ < 1 ? 0 : 10_000))
    try {
      const late = await run(undefined, { deadlineMs: 5_000 })
      expect(late.res.timeBudgetHit).toBe(true)
      expect(late.res.errors).toBe(2)
      expect(called('doc201_licence_notice_deliver_in_app')).toHaveLength(0)
    } finally {
      now.mockRestore()
    }
  })
  it('a failed context read hands the whole batch back (no attempt burned, #2144), counts the rows as errors and claims no more', async () => {
    h.rpc.doc201_licence_notice_enqueue = () => ({ data: ENQ })
    h.rpc.doc201_licence_notice_claim = () => ({ data: many(10) })
    h.rpc.doc201_licence_notice_context = () => ({ error: { message: 'timeout' } })
    h.rpc.doc201_licence_notice_release = () => ({ data: 10 })
    const { res } = await run(undefined, { maxBatches: 3 })
    expect(res.errors).toBe(10)
    expect(called('doc201_licence_notice_claim')).toHaveLength(1)
    expect(called('doc201_licence_notice_deliver_in_app')).toHaveLength(0)
    const rel = called('doc201_licence_notice_release')
    expect(rel).toHaveLength(1)
    expect(rel[0].args.p_ids).toEqual(many(10).map((r) => r.id))
    expect(res.backlog).toBe(false)
  })
  it('a failed context read whose release also fails counts each row once', async () => {
    script({ claims: many(2) })
    h.rpc.doc201_licence_notice_context = () => ({ error: { message: 'timeout' } })
    h.rpc.doc201_licence_notice_release = () => ({ error: { message: 'boom' } })
    const { res } = await run()
    expect(res.errors).toBe(2)
  })
  it('stops on the deadline and says so', async () => {
    script({ claims: many(1) })
    const { res } = await run(undefined, { deadlineMs: Date.now() - 1 })
    expect(res.timeBudgetHit).toBe(true)
    expect(called('doc201_licence_notice_claim')).toHaveLength(0)
  })
})

describe('in-app delivery', () => {
  it('delivers the worded notice for exactly the context members, with the DB clock (p_today null)', async () => {
    script({ claims: [claim()], context: [ctxRow()] })
    const { res } = await run()
    const [d] = called('doc201_licence_notice_deliver_in_app')
    expect(d.args).toMatchObject({ p_id: 1, p_token: TOKEN, p_member_ids: [EMP], p_today: null })
    expect(d.args.p_title).toBe('1 guard with an expired security licence')
    expect(d.args.p_body).toContain('Cruz, Ana (EW-0012)')
    expect(d.args.p_href).toBe(`/dashboard/supervisors-portal/expiring-files?tab=licences&det=${DET}&window=expired&pending=0`)
    expect(called('doc201_licence_notice_context')[0].args.p_today).toBeNull()
    expect(called('doc201_licence_notice_enqueue')[0].args.p_today).toBe(TODAY)
    expect(res.inAppSent).toBe(1)
  })

  it('a lineup = false row is worded as "N more"', async () => {
    script({ claims: [claim({ lineup: false })], context: [ctxRow()] })
    await run()
    expect(called('doc201_licence_notice_deliver_in_app')[0].args.p_title).toBe('1 more guard with an expired security licence')
  })

  it('a manual batch is worded as a full notice, never "New this week"', async () => {
    script({ claims: [claim({ lineup: false, batch_key: 'manual:11111111-1111-4111-8111-111111111111' })], context: [ctxRow()] })
    await run()
    expect(called('doc201_licence_notice_deliver_in_app')[0].args.p_title).toBe('1 guard with an expired security licence')
  })

  it('members_changed: the context is re-read once and the delivery retried', async () => {
    let reads = 0
    script({
      claims: [claim()], deliver: [{ status: 'members_changed' }, { status: 'sent' }],
      context: () => { reads++; return [ctxRow({ members: reads === 1 ? [member(), member({ employee_id: EMP2, guard_name: 'Rodel, Ben' })] : [member()] })] },
    })
    const { res } = await run()
    const ds = called('doc201_licence_notice_deliver_in_app')
    expect(ds).toHaveLength(2)
    expect(ds[0].args.p_member_ids).toHaveLength(2)
    expect(ds[1].args.p_member_ids).toEqual([EMP])
    expect(res.inAppSent).toBe(1)
    expect(res.membersChanged).toBe(0)
  })

  it('a second members_changed leaves the row, counted, not an error', async () => {
    script({ claims: [claim()], context: [ctxRow()], deliver: [{ status: 'members_changed' }, { status: 'members_changed' }] })
    const { res } = await run()
    expect(res.membersChanged).toBe(1)
    expect(res.errors).toBe(0)
    expect(called('doc201_licence_notice_suppress')).toHaveLength(0)
  })

  it('suppressed and stale_claim from the RPC are counted', async () => {
    script({ claims: [claim({ id: 1 }), claim({ id: 2 })], context: [ctxRow({ id: 1 }), ctxRow({ id: 2 })], deliver: [{ status: 'suppressed' }, { status: 'stale_claim' }] })
    const { res } = await run()
    expect(res.suppressedByRpc).toBe(1)
    expect(res.staleClaims).toBe(1)
  })

  it('a channel now off in the registry => suppress registry_off, nothing delivered', async () => {
    h.registry['supervisor:doc201.licence_expired'] = { enabled: true, channels: ['email'] }
    script({ claims: [claim()], context: [ctxRow()] })
    const { res } = await run()
    expect(called('doc201_licence_notice_suppress')[0].args).toEqual({ p_id: 1, p_token: TOKEN, p_reason: 'registry_off' })
    expect(called('doc201_licence_notice_deliver_in_app')).toHaveLength(0)
    expect(res.suppressedRegistryOff).toBe(1)
  })

  it('a thrown RPC error is tolerated per row', async () => {
    script({ claims: [claim({ id: 1 }), claim({ id: 2 })], context: [ctxRow({ id: 1 }), ctxRow({ id: 2 })] })
    h.rpc.doc201_licence_notice_deliver_in_app = (a) => (a.p_id === 1 ? { error: { code: 'x' } } : { data: { status: 'sent' } })
    const { res } = await run()
    expect(res.errors).toBe(1)
    expect(res.inAppSent).toBe(1)
  })
})

describe('email leg', () => {
  const emailClaim = (over: Partial<any> = {}) => claim({ channel: 'email', ...over })

  it('verifies with the built payload, then sends EXACTLY the frozen request with the idempotency key', async () => {
    process.env.RESEND_FROM_EMAIL = 'env-sender@example.test'
    script({
      claims: [emailClaim()], context: [ctxRow()],
      verify: [{
        status: 'ok', idempotency_key: 'doc201-licence-notice:1:v2',
        payload: { to: 'frozen.to@example.test', from: 'frozen-sender@example.test', subject: 'Frozen subject', html: '<p>frozen</p>', member_ids: [EMP] },
      }],
    })
    const order: string[] = []
    const send = vi.fn(async (_a: unknown) => { order.push('send'); return { ok: true } as any })
    const orig = h.rpc.doc201_licence_notice_verify_claim
    h.rpc.doc201_licence_notice_verify_claim = (a) => { order.push('verify'); return orig(a) }
    const { res } = await run(send)
    expect(order).toEqual(['verify', 'send'])
    const v = called('doc201_licence_notice_verify_claim')[0].args
    expect(v.p_today).toBeNull()
    expect(v.p_member_ids).toEqual([EMP])
    expect(v.p_payload).toMatchObject({ to: 'sup.one+synthetic@example.test', from: 'env-sender@example.test' })
    expect(v.p_payload.subject).toBe('1 guard with an expired security licence')
    expect(send.mock.calls[0][0]).toMatchObject({
      to: 'frozen.to@example.test', from: 'frozen-sender@example.test', subject: 'Frozen subject', html: '<p>frozen</p>', idempotencyKey: 'doc201-licence-notice:1:v2',
    })
    expect(called('doc201_licence_notice_email_result')[0].args).toMatchObject({ p_outcome: 'sent', p_token: TOKEN, p_today: null })
    expect(res.emailSent).toBe(1)
  })

  it('no address => suppress no_email, nothing verified or sent', async () => {
    script({ claims: [emailClaim()], context: [ctxRow({ recipient_email: null })] })
    const { send, res } = await run()
    expect(send).not.toHaveBeenCalled()
    expect(called('doc201_licence_notice_verify_claim')).toHaveLength(0)
    expect(called('doc201_licence_notice_suppress')[0].args.p_reason).toBe('no_email')
    expect(res.suppressedEmail).toBe(1)
  })

  it('verify members_changed: re-read and retry once; a second one leaves the row', async () => {
    script({ claims: [emailClaim()], context: [ctxRow()], verify: [{ status: 'members_changed' }, { status: 'members_changed' }] })
    const { send, res } = await run()
    expect(called('doc201_licence_notice_verify_claim')).toHaveLength(2)
    expect(send).not.toHaveBeenCalled()
    expect(res.membersChanged).toBe(1)
  })

  it('verify suppressed / stale_claim => no send', async () => {
    script({ claims: [emailClaim({ id: 1 }), emailClaim({ id: 2 })], context: [ctxRow({ id: 1 }), ctxRow({ id: 2 })], verify: [{ status: 'suppressed' }, { status: 'stale_claim' }] })
    const { send, res } = await run()
    expect(send).not.toHaveBeenCalled()
    expect(res.suppressedByRpc).toBe(1)
    expect(res.staleClaims).toBe(1)
  })

  it('deliberate suppression => email_suppressed, no retry', async () => {
    script({ claims: [emailClaim()], context: [ctxRow()] })
    const { res } = await run(vi.fn(async () => ({ ok: false, error: 'throttled', suppressed: 'throttled' }) as any))
    expect(called('doc201_licence_notice_suppress')[0].args.p_reason).toBe('email_suppressed')
    expect(called('doc201_licence_notice_email_result')).toHaveLength(0)
    expect(res.suppressedEmail).toBe(1)
  })

  it('a real failure and a thrown send are retries with a constant code', async () => {
    script({ claims: [emailClaim({ id: 1 }), emailClaim({ id: 2 })], context: [ctxRow({ id: 1 }), ctxRow({ id: 2 })] })
    let n = 0
    const { res } = await run(vi.fn(async () => { if (n++ === 0) return { ok: false, error: 'boom for Ana' } as any; throw new Error('network') }))
    const results = called('doc201_licence_notice_email_result').map((c) => c.args)
    expect(results).toHaveLength(2)
    for (const r of results) expect(r).toMatchObject({ p_outcome: 'retry', p_error_code: 'send_failed', p_today: null })
    expect(res.emailRetry).toBe(2)
  })

  it('stale_claim from email_result is not counted as sent', async () => {
    script({ claims: [emailClaim()], context: [ctxRow()], emailResult: { status: 'stale_claim' } })
    const { res } = await run()
    expect(res.staleClaims).toBe(1)
    expect(res.emailSent).toBe(0)
  })
})

describe('manual mode', () => {
  const KEY = 'manual:11111111-1111-4111-8111-111111111111'
  it('enqueues with actor, ids and key, claims only that batch and reports the enqueue results', async () => {
    script({
      enqueue: { ...ENQ, results: [{ employee_id: EMP, status: 'queued' }, { employee_id: EMP2, status: 'recently_sent' }] },
      claims: [claim({ batch_key: KEY })], context: [ctxRow()],
    })
    const { res } = await run(undefined, { actorUserId: SUP_USER, employeeIds: [EMP, EMP2], batchKey: KEY })
    const enq = called('doc201_licence_notice_enqueue')[0].args
    expect(enq).toMatchObject({ p_actor: SUP_USER, p_employee_ids: [EMP, EMP2], p_batch_key: KEY })
    expect(called('doc201_licence_notice_claim')[0].args.p_batch_key).toBe(KEY)
    expect(res.results).toEqual([{ employeeId: EMP, status: 'queued' }, { employeeId: EMP2, status: 'recently_sent' }])
  })

  it('has its own 20 s deadline: unclaimed guards come back queued', async () => {
    script({ enqueue: { ...ENQ, results: [{ employee_id: EMP, status: 'queued' }] }, claims: [claim({ batch_key: KEY })], context: [ctxRow()] })
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-11-14T00:00:00Z'))
      const p = runLicenceNoticeSweep(makeSb(), { today: TODAY, actorUserId: SUP_USER, employeeIds: [EMP], batchKey: KEY, send: vi.fn() as any })
      const res = await p
      expect(res.timeBudgetHit).toBe(false)
      // the default is 20 s, not the cron's 240 s: a deadline in the past stops the claim loop at once
      h.calls = []
      script({ enqueue: { ...ENQ, results: [{ employee_id: EMP, status: 'queued' }] }, claims: [claim({ batch_key: KEY })], context: [ctxRow()] })
      const late = await runLicenceNoticeSweep(makeSb(), { today: TODAY, actorUserId: SUP_USER, employeeIds: [EMP], batchKey: KEY, deadlineMs: Date.now() - 1, send: vi.fn() as any })
      expect(late.timeBudgetHit).toBe(true)
      expect(late.results).toEqual([{ employeeId: EMP, status: 'queued' }])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('licenceSweepHealth', () => {
  const base = { rows: 0, members: 0, droppedMembers: 0, suppressedRows: 0, hrUnreachable: 0, claimed: 0, inAppSent: 0, emailSent: 0, emailRetry: 0,
    suppressedRegistryOff: 0, suppressedEmail: 0, suppressedByRpc: 0, membersChanged: 0, staleClaims: 0, errors: 0, timeBudgetHit: false, backlog: false, results: [] }
  it('is quiet on a clean run', () => expect(licenceSweepHealth(base, null)).toEqual({}))
  it('unreachable HR is degraded with a constant detail', () => {
    expect(licenceSweepHealth({ ...base, hrUnreachable: 2 }, null)).toEqual({ degraded: true, degraded_detail: 'licence_hr_unreachable' })
  })
  it('a backlog (the loop ended at maxBatches with rows still due) is degraded', () => {
    expect(licenceSweepHealth({ ...base, backlog: true }, null)).toEqual({ degraded: true, degraded_detail: 'licence_backlog' })
    expect(licenceSweepHealth({ ...base, backlog: true, timeBudgetHit: true }, null).degraded_detail).toBe('licence_time_budget; licence_backlog')
  })
  it('a thrown run, row errors and a hit time budget are listed', () => {
    expect(licenceSweepHealth(null, new Error('x'))).toEqual({ degraded: true, degraded_detail: 'licence_sweep_failed' })
    expect(licenceSweepHealth({ ...base, errors: 1, timeBudgetHit: true }, null).degraded_detail).toBe('licence_row_errors; licence_time_budget')
  })
})
