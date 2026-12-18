import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// SupervisorNotifyResult.emailSent (#1996) and the per-recipient provider key (#1995): the supervisor twin of admin-notify-email-sent.test.ts.

const h = vi.hoisted(() => ({
  dispatch: vi.fn(), meta: vi.fn(), sendEmail: vi.fn(),
  people: [] as { id: string; email: string | null }[],
  legacyUsers: [] as string[],
  inserts: [] as { table: string; rows: unknown }[],
  insertError: null as null | { code: string },
  // rows already in the retry queue (key + the address stored on the row)
  queueRows: [] as { idempotency_key: string; to_email: string }[],
  queueInsertError: null as null | { code: string },
  // the queue insert fails only for the row addressed to this email (per-recipient failure)
  queueInsertFailTo: null as string | null,
  peopleError: null as null | { code: string },
}))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: h.dispatch }))
vi.mock('../registry', () => ({ getNotificationMeta: h.meta }))
vi.mock('../email', () => ({ sendEmail: h.sendEmail }))
vi.mock('../supervisor-email-body', () => ({ renderSupervisorEmailBody: () => '<p/>' }))
vi.mock('../collect-supervisor-ids', () => ({ collectSupervisorUserIds: () => h.legacyUsers }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-16' }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => {}),
  AUDIT_ACTIONS: { admin_notification: { create: 'admin_notification.create' } },
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      // legacy path: the supervisor reads (the fold itself is mocked above)
      if (table === 'detachment_supervisors' || table === 'dar_supervisor_coverage') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const q: any = { select: () => q, eq: () => q, is: () => q, lte: () => q, gte: () => q }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        q.then = (res: any) => res({ data: [], error: null })
        return q
      }
      if (table === 'profiles') {
        return { select: () => ({ in: async (_c: string, ids: string[]) => ({ data: h.people.filter((p) => ids.includes(p.id)), error: h.peopleError }) }) }
      }
      if (table === 'user_notification_preferences') return { select: () => ({ in: async () => ({ data: [], error: null }) }) }
      return {
        insert: async (rows: unknown) => { h.inserts.push({ table, rows }); return { error: table === 'email_retry_queue' ? ((rows as { to_email?: string }).to_email === h.queueInsertFailTo ? { code: 'XX000' } : h.queueInsertError) : h.insertError } },
        select: () => ({ like: () => ({ gt: async () => ({ data: h.queueRows, error: null }) }) }),
      }
    },
  }),
}))

import { notifySupervisors } from '../supervisor-notify'

const input = { type: 'x.digest', priority: 'medium' as const, detachmentId: 'd1', title: 't', body: 'b', allFailed: 'caller-retries' as const }

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.dispatch.mockResolvedValue({ mode: 'registry', recipientIds: ['a', 'b'] })
  h.meta.mockResolvedValue({ mandatory: true, channels: ['in_app', 'email'], email_fanout_cap: null })
  h.sendEmail.mockResolvedValue({ ok: true })
  h.people = [{ id: 'a', email: 'a@x.ph' }, { id: 'b', email: 'b@x.ph' }]
  h.legacyUsers = []
  h.inserts = []
  h.insertError = null
  h.queueRows = []
  h.queueInsertError = null
  h.queueInsertFailTo = null
  h.peopleError = null
})

describe('notifySupervisors emailSent (registry path)', () => {
  it('an email accepted ⇒ true', async () => {
    expect(await notifySupervisors(input)).toEqual({ emailSent: true, inAppExpected: true, inAppWritten: true })
  })
  it('only some sends accepted ⇒ true', async () => {
    h.sendEmail.mockResolvedValueOnce({ ok: false, error: 'x' }).mockResolvedValueOnce({ ok: true })
    expect((await notifySupervisors(input)).emailSent).toBe(true)
  })
  it('every send failed ⇒ false', async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'x' })
    expect((await notifySupervisors(input)).emailSent).toBe(false)
  })
  it('every send rejected ⇒ false', async () => {
    h.sendEmail.mockRejectedValue(new Error('boom'))
    expect((await notifySupervisors(input)).emailSent).toBe(false)
  })
  it('a rejected send logs a constant message and ids only: no recipient address in any log argument (h14)', async () => {
    h.sendEmail.mockRejectedValue(new Error('boom'))
    await notifySupervisors(input)
    const logged = (console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls
    const sendLogs = logged.filter((c) => c[0] === '[notifySupervisors] email failed')
    expect(sendLogs).toHaveLength(2)
    for (const c of sendLogs) expect(c[1]).toMatchObject({ kind: 'x.digest', error: expect.any(Error) })
    expect(sendLogs.map((c) => (c[1] as { recipientId: string }).recipientId).sort()).toEqual(['a', 'b'])
    expect(JSON.stringify(logged.map((c) => c.map((x) => (x instanceof Error ? x.message : x))))).not.toMatch(/@x\.ph/)
  })
  it('restricted to in-app ⇒ false, nothing sent', async () => {
    expect((await notifySupervisors({ ...input, restrictChannels: ['in_app'] })).emailSent).toBe(false)
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it('registry kind without an email channel ⇒ false', async () => {
    h.meta.mockResolvedValue({ mandatory: true, channels: ['in_app'], email_fanout_cap: null })
    expect((await notifySupervisors(input)).emailSent).toBe(false)
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it('recipients without an address ⇒ false', async () => {
    h.people = [{ id: 'a', email: null }, { id: 'b', email: null }]
    expect((await notifySupervisors(input)).emailSent).toBe(false)
  })
  it('over the fan-out cap ⇒ false', async () => {
    h.meta.mockResolvedValue({ mandatory: true, channels: ['in_app', 'email'], email_fanout_cap: 1 })
    expect((await notifySupervisors(input)).emailSent).toBe(false)
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it('dispatch skip (kind switched off) ⇒ false', async () => {
    h.dispatch.mockResolvedValue({ mode: 'skip' })
    expect(await notifySupervisors(input)).toEqual({ emailSent: false, inAppExpected: false, inAppWritten: false })
  })
})

// #2288: the supervisor twin of the admin retry-queue test: the recipient whose own send failed is parked, the accepted one is not.
describe('notifySupervisors retry queue (#2288)', () => {
  beforeEach(() => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
    vi.stubEnv('RESEND_API_KEY', 're_test_synthetic')
  })
  afterEach(() => { vi.unstubAllEnvs() })

  it('A accepted + B failed: emailSent stays true and exactly B is queued with the same subject, html and idempotency key', async () => {
    h.sendEmail.mockImplementation(async (a: { to: string }) => a.to === 'b@x.ph' ? { ok: false, error: 'Resend 500: boom' } : { ok: true })
    expect((await notifySupervisors({ ...input, idempotencyBase: 'x.digest:2026-W46' })).emailSent).toBe(true)
    const queued = h.inserts.filter((i) => i.table === 'email_retry_queue').map((i) => i.rows as Record<string, unknown>)
    expect(queued).toHaveLength(1)
    const bCall = h.sendEmail.mock.calls.map((c) => c[0]).find((a) => a.to === 'b@x.ph')
    expect(queued[0]).toMatchObject({
      to_email: 'b@x.ph', subject: bCall.subject, html: bCall.html, idempotency_key: bCall.idempotencyKey,
      source: 'supervisor', kind: 'x.digest', resource_type: 'detachments', resource_id: 'd1',
    })
    expect(bCall.idempotencyKey).toMatch(/^x\.digest:2026-W46:b:/)
  })
  it('the queued row stores the detachment, the filer and the strict-routing flag the cron re-resolves the audience from', async () => {
    h.sendEmail.mockImplementation(async (a: { to: string }) => a.to === 'b@x.ph' ? { ok: false, error: 'Resend 500: boom' } : { ok: true })
    await notifySupervisors({ ...input, filerUserId: 'u-f', registryOnly: true })
    const queued = h.inserts.filter((i) => i.table === 'email_retry_queue').map((i) => i.rows as Record<string, unknown>)
    expect(queued[0].audience_context).toEqual({ detachmentId: 'd1', filerUserId: 'u-f', registryOnly: true })
  })
  it('a send that THROWS is queued with its idempotency key: A accepted + B rejected must not drop B for good', async () => {
    h.sendEmail.mockImplementation(async (a: { to: string }) => { if (a.to === 'a@x.ph') return { ok: true }; throw new Error('boom') })
    expect((await notifySupervisors({ ...input, idempotencyBase: 'x.digest:2026-W46' })).emailSent).toBe(true)
    const queued = h.inserts.filter((i) => i.table === 'email_retry_queue').map((i) => i.rows as Record<string, unknown>)
    expect(queued).toHaveLength(1)
    expect(queued[0]).toMatchObject({ to_email: 'b@x.ph', idempotency_key: expect.stringMatching(/^x\.digest:2026-W46:b:/) })
  })
  it("allFailed 'caller-retries', every send failed: nothing is queued (the caller retries the whole notice, so a queued copy would reach a recipient twice)", async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Resend 500: boom' })
    expect((await notifySupervisors({ ...input, allFailed: 'caller-retries' })).emailSent).toBe(false)
    expect(h.inserts.filter((i) => i.table === 'email_retry_queue')).toEqual([])
  })
  // #3107: a one-shot notice has no whole-notice retry, so when every send failed the notice was lost for good.
  it("allFailed 'queue', every send failed: both recipients are queued with the audience context the cron re-resolves from", async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Resend 500: boom' })
    expect((await notifySupervisors({ ...input, allFailed: 'queue', filerUserId: 'u-f' })).emailSent).toBe(true)
    const queued = h.inserts.filter((i) => i.table === 'email_retry_queue').map((i) => i.rows as Record<string, unknown>)
    expect(queued.map((q) => q.to_email).sort()).toEqual(['a@x.ph', 'b@x.ph'])
    expect(queued[0]).toMatchObject({ source: 'supervisor', kind: 'x.digest', audience_context: { detachmentId: 'd1', filerUserId: 'u-f' } })
  })
})

// #3172 / R4-B1 / R4-B4: a recipient already holding a queued copy of a keyed notice.
describe('notifySupervisors: a recipient who already has a queued copy of a keyed notice', () => {
  const keyed = { ...input, idempotencyBase: 'x.digest:2026-W46', allFailed: 'queue' as const }
  it('a copy queued for the recipient\'s OLD address does not cover the new address: it is still sent', async () => {
    h.queueRows = [{ idempotency_key: 'x.digest:2026-W46:a:0123456789abcdef', to_email: 'old@x.ph' }]
    expect((await notifySupervisors(keyed)).emailSent).toBe(true)
    expect(h.sendEmail.mock.calls.map((c) => c[0].to).sort()).toEqual(['a@x.ph', 'b@x.ph'])
  })
  it('one recipient queued and the rest suppressed: reports the queue as holding the email', async () => {
    h.queueRows = [{ idempotency_key: 'x.digest:2026-W46:a:0123456789abcdef', to_email: 'a@x.ph' }]
    h.sendEmail.mockResolvedValue({ ok: false, suppressed: 'throttled', error: 'Email throttled' })
    expect((await notifySupervisors(keyed)).emailSent).toBe(true)
  })
  it('one recipient queued and the other FAILED for real: not reported as sent (a caller-retries sender re-sends the failed one)', async () => {
    h.queueRows = [{ idempotency_key: 'x.digest:2026-W46:a:0123456789abcdef', to_email: 'a@x.ph' }]
    h.sendEmail.mockResolvedValue({ ok: false, error: 'boom' })
    expect((await notifySupervisors({ ...keyed, allFailed: 'caller-retries' })).emailSent).toBe(false)
  })
})

// R1-B1: a skipped queue insert (channel off) must not read as a stored copy.
describe("notifySupervisors allFailed 'queue' with the email channel off", () => {
  it('nothing is stored, so emailSent is false', async () => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'false')
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Email notifications disabled by feature flag', suppressed: 'email_disabled' })
    expect((await notifySupervisors({ ...input, allFailed: 'queue' })).emailSent).toBe(false)
    expect(h.inserts.filter((i) => i.table === 'email_retry_queue')).toEqual([])
    vi.unstubAllEnvs()
  })
})

describe('notifySupervisors emailSent (legacy path)', () => {
  beforeEach(() => { h.dispatch.mockResolvedValue({ mode: 'legacy' }) })

  it('an email accepted ⇒ true', async () => {
    h.legacyUsers = ['a']
    expect(await notifySupervisors(input)).toEqual({ emailSent: true, inAppExpected: true, inAppWritten: true })
  })
  it('no supervisors (stand-in admin row only) ⇒ false', async () => {
    h.legacyUsers = []
    // the stand-in admin row's insert counts as the in-app write
    expect(await notifySupervisors(input)).toEqual({ emailSent: false, inAppExpected: true, inAppWritten: true })
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
})

describe('notifySupervisors idempotencyBase (#1995)', () => {
  const keys = () => h.sendEmail.mock.calls.map((c) => c[0].idempotencyKey as string | undefined)

  it('no base ⇒ a random key per recipient (a queued retry of a one-shot notice reuses it)', async () => {
    await notifySupervisors(input)
    const [a, b] = keys()
    expect(a).toMatch(/^notice:/)
    expect(b).toMatch(/^notice:/)
    expect(a).not.toBe(b)
  })
  it('a base ⇒ one stable key per recipient', async () => {
    await notifySupervisors({ ...input, idempotencyBase: 'x.digest:2026-W47:d1' })
    const first = keys()
    expect(first[0]).toMatch(/^x\.digest:2026-W47:d1:a:[0-9a-f]{16}$/)
    expect(first[1]).toMatch(/^x\.digest:2026-W47:d1:b:[0-9a-f]{16}$/)
    h.sendEmail.mockClear()
    await notifySupervisors({ ...input, idempotencyBase: 'x.digest:2026-W47:d1' })
    expect(keys()).toEqual(first)
  })
})

describe('notifySupervisors in-app leg + restrictChannels (#2235 retry in-app only)', () => {
  const tables = () => h.inserts.map((i) => i.table)

  it('registry: restricted to in-app writes the rows, emails nobody, reports the in-app write', async () => {
    const res = await notifySupervisors({ ...input, restrictChannels: ['in_app'] })
    expect(res).toEqual({ emailSent: false, inAppExpected: true, inAppWritten: true })
    expect(tables()).toEqual(['supervisor_notifications'])
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it('registry: restricted to email writes NO in-app rows and does not expect one', async () => {
    const res = await notifySupervisors({ ...input, restrictChannels: ['email'] })
    expect(res).toEqual({ emailSent: true, inAppExpected: false, inAppWritten: false })
    expect(h.inserts).toEqual([])
    expect(h.sendEmail).toHaveBeenCalledTimes(2)
  })
  it('registry: a failed rows insert after an accepted email => emailSent true, inAppWritten false', async () => {
    h.insertError = { code: 'XX000' }
    expect(await notifySupervisors(input)).toEqual({ emailSent: true, inAppExpected: true, inAppWritten: false })
  })
  it('registry: no recipients => no in-app expected', async () => {
    h.dispatch.mockResolvedValue({ mode: 'registry', recipientIds: [] })
    expect(await notifySupervisors(input)).toEqual({ emailSent: false, inAppExpected: false, inAppWritten: false })
  })
  it('legacy: restricted to in-app writes the rows and sends no email', async () => {
    h.dispatch.mockResolvedValue({ mode: 'legacy' })
    h.legacyUsers = ['a']
    expect(await notifySupervisors({ ...input, restrictChannels: ['in_app'] })).toEqual({ emailSent: false, inAppExpected: true, inAppWritten: true })
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it('legacy: restricted to email skips the rows', async () => {
    h.dispatch.mockResolvedValue({ mode: 'legacy' })
    h.legacyUsers = ['a']
    expect(await notifySupervisors({ ...input, restrictChannels: ['email'] })).toEqual({ emailSent: true, inAppExpected: false, inAppWritten: false })
    expect(h.inserts).toEqual([])
  })
  it('legacy: restricted to email skips the [no supervisors] stand-in too', async () => {
    h.dispatch.mockResolvedValue({ mode: 'legacy' })
    expect(await notifySupervisors({ ...input, restrictChannels: ['email'] })).toEqual({ emailSent: false, inAppExpected: false, inAppWritten: false })
    expect(h.inserts).toEqual([])
  })
  it('legacy: a failed stand-in insert => inAppWritten false', async () => {
    h.dispatch.mockResolvedValue({ mode: 'legacy' })
    h.insertError = { code: 'XX000' }
    expect(await notifySupervisors(input)).toEqual({ emailSent: false, inAppExpected: true, inAppWritten: false })
  })
})

// #2521: a registry-routed mixed audience (supervisors + others) whose supervisor lookup fails. Non-strict resolveAudience swallows the failure
// and answers the smaller audience (here: the "others" only), so a cron caller would send to them and stamp the hit while the supervisors never
// heard. strictLookup makes the same failure a throw that notifySupervisors turns into "not delivered, nothing sent".
// #3196: an EMAIL-ONLY notice has no in-app row, so a cursor-advancing caller decides "delivered" from the email leg alone. emailFailed is set ONLY
// when the email leg failed and nobody holds the email; otherwise a total email failure of an email-only kind would be counted as delivered and lost.
describe('notifySupervisors emailFailed (#3196)', () => {
  const emailOnly = { ...input, restrictChannels: ['email' as const] }
  const failSend = () => h.sendEmail.mockResolvedValue({ ok: false, error: 'Resend 500: boom' })
  beforeEach(() => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
    vi.stubEnv('RESEND_API_KEY', 're_test_synthetic')
  })
  afterEach(() => { vi.unstubAllEnvs() })

  // Owner ruling 2026-12-18: flag off is a deliberate skip, not a failed send (see the notifyAdmins twin).
  it.each(['queue', 'caller-retries'] as const)("the email flag off (suppressed 'email_disabled') with allFailed '%s' ⇒ no emailFailed and nothing queued", async (allFailed) => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Email notifications disabled by feature flag', suppressed: 'email_disabled' })
    const res = await notifySupervisors({ ...emailOnly, allFailed })
    expect(res).not.toHaveProperty('emailFailed')
    expect(res.emailSent).toBe(false)
    expect(h.inserts.filter((i) => i.table === 'email_retry_queue')).toEqual([])
  })
  it('every send failed and the queue insert failed ⇒ emailFailed true, emailSent false', async () => {
    failSend()
    h.queueInsertError = { code: 'XX000' }
    expect(await notifySupervisors({ ...emailOnly, allFailed: 'queue' })).toEqual({ emailSent: false, inAppExpected: false, inAppWritten: false, emailFailed: true })
  })
  it("'caller-retries', every send failed ⇒ emailFailed true (nothing is queued)", async () => {
    failSend()
    expect((await notifySupervisors({ ...emailOnly, allFailed: 'caller-retries' })).emailFailed).toBe(true)
  })
  it("'queue', every send failed and the copy was queued ⇒ no emailFailed (the queue owns delivery)", async () => {
    failSend()
    const res = await notifySupervisors({ ...emailOnly, allFailed: 'queue' })
    expect(res).toEqual({ emailSent: true, inAppExpected: false, inAppWritten: false })
    expect(res).not.toHaveProperty('emailFailed')
  })
  it("'queue', every send failed, one copy queued and the other recipient's insert failed ⇒ emailFailed true (that recipient has no copy)", async () => {
    failSend()
    h.queueInsertFailTo = 'b@x.ph'
    expect(await notifySupervisors({ ...emailOnly, allFailed: 'queue' })).toEqual({ emailSent: false, inAppExpected: false, inAppWritten: false, emailFailed: true })
  })
  it("'queue': one failed send queued and the other (monthly quota: no retry plan, nothing stored) ⇒ emailFailed true", async () => {
    h.sendEmail.mockResolvedValueOnce({ ok: false, error: 'Resend 500: boom' }).mockResolvedValueOnce({ ok: false, error: 'monthly_quota_exceeded' })
    expect(await notifySupervisors({ ...emailOnly, allFailed: 'queue' })).toEqual({ emailSent: false, inAppExpected: false, inAppWritten: false, emailFailed: true })
    expect(h.inserts.filter((i) => i.table === 'email_retry_queue')).toHaveLength(1)
  })
  it('the recipient email lookup failed ⇒ emailFailed true', async () => {
    h.peopleError = { code: 'XX000' }
    expect(await notifySupervisors({ ...emailOnly, allFailed: 'queue' })).toEqual({ emailSent: false, inAppExpected: false, inAppWritten: false, emailFailed: true })
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it('no recipients resolved ⇒ no emailFailed (nobody to email)', async () => {
    h.dispatch.mockResolvedValue({ mode: 'registry', recipientIds: [] })
    expect(await notifySupervisors({ ...emailOnly, allFailed: 'queue' })).not.toHaveProperty('emailFailed')
  })
  it('recipients without an address ⇒ no emailFailed', async () => {
    h.people = [{ id: 'a', email: null }, { id: 'b', email: null }]
    expect(await notifySupervisors({ ...emailOnly, allFailed: 'queue' })).not.toHaveProperty('emailFailed')
  })
  it('every send suppressed (throttle / pause) ⇒ no emailFailed (held email is dropped on purpose)', async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Email throttled', suppressed: 'throttled' })
    expect(await notifySupervisors({ ...emailOnly, allFailed: 'caller-retries' })).not.toHaveProperty('emailFailed')
  })
  it('one send accepted and one failed ⇒ no emailFailed', async () => {
    h.sendEmail.mockResolvedValueOnce({ ok: false, error: 'x' }).mockResolvedValueOnce({ ok: true })
    expect(await notifySupervisors({ ...emailOnly, allFailed: 'caller-retries' })).not.toHaveProperty('emailFailed')
  })
  it('kind switched off (dispatch skip) ⇒ no emailFailed', async () => {
    h.dispatch.mockResolvedValue({ mode: 'skip' })
    expect(await notifySupervisors({ ...emailOnly, allFailed: 'queue' })).not.toHaveProperty('emailFailed')
  })
})

describe('notifySupervisors strictLookup (#2521)', () => {
  beforeEach(() => {
    h.dispatch.mockImplementation(async (_s: string, _k: string, _c: unknown, _d: string, strict?: boolean) => {
      if (strict) throw new Error('recipient lookup failed')
      return { mode: 'registry', recipientIds: ['others-only'] }
    })
    h.people = [{ id: 'others-only', email: 'recipient+synthetic@example.invalid' }]
  })
  it('lookup failure ⇒ not delivered and no rows/emails to the other recipients', async () => {
    const res = await notifySupervisors({ ...input, strictLookup: true })
    expect(res).toEqual({ emailSent: false, inAppExpected: true, inAppWritten: false, emailFailed: true })
    expect(h.inserts).toEqual([])
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it('restricted away from in-app ⇒ no inbox copy expected on a failed lookup', async () => {
    // ...and an email-only caller cannot tell the lookup failed from "nobody to notify" without emailFailed (#3196)
    expect(await notifySupervisors({ ...input, strictLookup: true, restrictChannels: ['email'] }))
      .toEqual({ emailSent: false, inAppExpected: false, inAppWritten: false, emailFailed: true })
  })
  it('without the flag the smaller audience is still served (unchanged fail-open)', async () => {
    const res = await notifySupervisors(input)
    expect(res).toEqual({ emailSent: true, inAppExpected: true, inAppWritten: true })
    expect(h.dispatch.mock.calls[0][4]).toBe(false)
  })
  it('registryOnly keeps its throw contract (strict, no swallow)', async () => {
    await expect(notifySupervisors({ ...input, registryOnly: true })).rejects.toThrow('recipient lookup failed')
  })
})
