import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// AdminNotifyResult.emailSent (#1953): true only when the provider accepted at least one email in THIS call. Callers that hold a
// once-per-window email slot use it to give the slot back when nothing went out.

const h = vi.hoisted(() => ({
  meta: vi.fn(),
  resolveAudience: vi.fn(),
  sendEmail: vi.fn(),
  people: [] as { id: string; email: string | null }[],
  peopleError: null as unknown,
  roleRows: [] as { id: string }[],
  roleError: null as unknown,
  queued: [] as Record<string, unknown>[],
  queueKeys: [] as string[],
  // address stored on a queued row, by recipient id (default `<id>@x.ph`, the recipient's current address)
  queueEmails: {} as Record<string, string>,
  queueReadError: null as unknown,
  queueInsertError: null as unknown,
  // the queue insert fails only for the row addressed to this email (per-recipient failure)
  queueInsertFailTo: null as string | null,
  stamped: [] as Record<string, unknown>[],
}))

vi.mock('server-only', () => ({}))
vi.mock('../registry', () => ({ getNotificationMeta: h.meta, getNotificationMetaStrict: h.meta }))
vi.mock('../resolve-audience', () => ({ resolveAudience: h.resolveAudience }))
vi.mock('../email', () => ({ sendEmail: h.sendEmail }))
vi.mock('../email-log', () => ({ logEmailSend: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => {}),
  AUDIT_ACTIONS: { admin_notification: { create: 'admin_notification.create' } },
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === 'admin_notifications') {
        const q = {
          insert: () => q, select: () => q, update: (v: Record<string, unknown>) => { h.stamped.push(v); return q },
          single: async () => ({ data: { id: 'row-1' }, error: null }),
          eq: async () => ({ error: null }),
        }
        return q
      }
      if (table === 'email_retry_queue') {
        return {
          insert: async (row: Record<string, unknown>) => { if (h.queueInsertFailTo && row.to_email === h.queueInsertFailTo) return { error: { message: 'db down' } }; if (h.queueInsertError) return { error: h.queueInsertError }; h.queued.push(row); return { error: null } },
          select: () => ({ like: () => ({ gt: async () => ({ data: h.queueKeys.map((k) => ({ idempotency_key: k, to_email: h.queueEmails[k.split(':')[2]] ?? `${k.split(':')[2]}@x.ph` })), error: h.queueReadError }) }) }),
        }
      }
      if (table === 'profiles') {
        return {
          select: () => ({
            in: async () => ({ data: h.people, error: h.peopleError }),
            overlaps: () => ({ eq: async () => ({ data: h.roleRows, error: h.roleError }) }),
          }),
        }
      }
      // user_notification_preferences: nobody has a row, so the defaults apply
      return { select: () => ({ in: async () => ({ data: [], error: null }) }) }
    },
  }),
}))

import { notifyAdmins } from '../admin-notify'

const input = { type: 'x.kind', priority: 'medium' as const, title: 't', body: 'b', allFailed: 'caller-retries' as const }
const both = { enabled: true, channels: ['in_app', 'email'], audience: [{ t: 'all_admins' }], email_fanout_cap: null }

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  h.sendEmail.mockResolvedValue({ ok: true })
  h.meta.mockResolvedValue(both)
  h.resolveAudience.mockResolvedValue(['a', 'b'])
  h.people = [{ id: 'a', email: 'a@x.ph' }, { id: 'b', email: 'b@x.ph' }]
  h.roleRows = [{ id: 'a' }, { id: 'b' }]
  h.roleError = null
  h.peopleError = null
  h.queued = []
  h.queueKeys = []
  h.queueEmails = {}
  h.queueReadError = null
  h.queueInsertError = null
  h.queueInsertFailTo = null
  h.stamped = []
})

// #3172: a keyed notice whose content drifted gets a new provider key, so the queue (pending or delivered rows) is what stops a duplicate copy.
describe('notifyAdmins: a recipient who already has a queued copy of a keyed notice', () => {
  const keyed = { ...input, idempotencyBase: 'x.kind:2026-W46', allFailed: 'queue' as const }
  it('is skipped (no second send, no second queue row); the others are still emailed', async () => {
    h.queueKeys = ['x.kind:2026-W46:a:0123456789abcdef']
    expect((await notifyAdmins(keyed)).emailSent).toBe(true)
    expect(h.sendEmail).toHaveBeenCalledTimes(1)
    expect(h.sendEmail.mock.calls[0][0].to).toBe('b@x.ph')
  })
  it('every recipient already queued: nothing is sent, the queue owns delivery (emailSent true, no email_sent_at stamp)', async () => {
    h.queueKeys = ['x.kind:2026-W46:a:0123456789abcdef', 'x.kind:2026-W46:b:fedcba9876543210']
    expect((await notifyAdmins(keyed)).emailSent).toBe(true)
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(h.stamped).toEqual([])
  })
  it('a queue row of another window or recipient does not suppress the send', async () => {
    h.queueKeys = ['x.kind:2026-W45:a:0123456789abcdef', 'x.kind:2026-W46:other:0123456789abcdef']
    await notifyAdmins(keyed)
    expect(h.sendEmail).toHaveBeenCalledTimes(2)
  })
  it('an unreadable queue sends as before (a possible duplicate beats a lost notice)', async () => {
    h.queueKeys = ['x.kind:2026-W46:a:0123456789abcdef']
    h.queueReadError = { code: 'XX000' }
    await notifyAdmins(keyed)
    expect(h.sendEmail).toHaveBeenCalledTimes(2)
  })
  // R4-B1: the worker finds the person by the STORED address, so a copy queued for an old address is dropped once the profile changed: the new address must be sent.
  it('a queued copy for the recipient\'s OLD address does not cover the new address: it is still sent', async () => {
    h.queueKeys = ['x.kind:2026-W46:a:0123456789abcdef']
    h.queueEmails = { a: 'old@x.ph' }
    expect((await notifyAdmins(keyed)).emailSent).toBe(true)
    expect(h.sendEmail.mock.calls.map((c) => c[0].to).sort()).toEqual(['a@x.ph', 'b@x.ph'])
  })
  // R4-B4: A is held by the queue, B is throttled (suppressed, not a failure): the queue still owns A's delivery, so the caller must not retry the whole notice.
  it('one recipient queued and the rest suppressed: reports the queue as holding the email', async () => {
    h.queueKeys = ['x.kind:2026-W46:a:0123456789abcdef']
    h.sendEmail.mockResolvedValue({ ok: false, suppressed: 'throttled', error: 'Email throttled' })
    expect((await notifyAdmins(keyed)).emailSent).toBe(true)
  })
  it('one recipient queued and the other FAILED for real: not reported as sent (a caller-retries sender re-sends the failed one)', async () => {
    h.queueKeys = ['x.kind:2026-W46:a:0123456789abcdef']
    h.sendEmail.mockResolvedValue({ ok: false, error: 'boom' })
    expect((await notifyAdmins({ ...keyed, allFailed: 'caller-retries' })).emailSent).toBe(false)
  })
  it('an unkeyed notice never reads the queue', async () => {
    h.queueKeys = ['x.kind:2026-W46:a:0123456789abcdef']
    await notifyAdmins({ ...input, allFailed: 'queue' as const })
    expect(h.sendEmail).toHaveBeenCalledTimes(2)
  })
})

describe('notifyAdmins emailSent (registry path)', () => {
  it('one or more emails accepted ⇒ true', async () => {
    expect((await notifyAdmins(input)).emailSent).toBe(true)
  })
  it('only some sends accepted ⇒ true', async () => {
    h.sendEmail.mockResolvedValueOnce({ ok: false, error: 'x' }).mockResolvedValueOnce({ ok: true })
    expect((await notifyAdmins(input)).emailSent).toBe(true)
  })
  it('every send failed (ok: false) ⇒ false', async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'x' })
    expect((await notifyAdmins(input)).emailSent).toBe(false)
  })
  it('every send rejected ⇒ false', async () => {
    h.sendEmail.mockRejectedValue(new Error('boom'))
    expect((await notifyAdmins(input)).emailSent).toBe(false)
  })
  it('a rejected send logs a constant message and ids only: no recipient address in any log argument (h14)', async () => {
    h.sendEmail.mockRejectedValue(new Error('boom'))
    await notifyAdmins(input)
    const logged = (console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls
    const sendLogs = logged.filter((c) => c[0] === '[notifyAdmins] email failed')
    expect(sendLogs).toHaveLength(2)
    for (const c of sendLogs) expect(c[1]).toMatchObject({ kind: 'x.kind', error: expect.any(Error) })
    expect(sendLogs.map((c) => (c[1] as { recipientId: string }).recipientId).sort()).toEqual(['a', 'b'])
    expect(JSON.stringify(logged.map((c) => c.map((x) => (x instanceof Error ? x.message : x))))).not.toMatch(/@x\.ph/)
  })
  it('audience resolved to 0 recipients ⇒ false, nothing sent', async () => {
    h.resolveAudience.mockResolvedValue([])
    expect((await notifyAdmins(input)).emailSent).toBe(false)
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it('recipients without an address ⇒ false', async () => {
    h.people = [{ id: 'a', email: null }, { id: 'b', email: null }]
    expect((await notifyAdmins(input)).emailSent).toBe(false)
  })
  it('email channel not in effect (registry in_app only) ⇒ false', async () => {
    h.meta.mockResolvedValue({ ...both, channels: ['in_app'] })
    expect((await notifyAdmins(input)).emailSent).toBe(false)
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it('email channel restricted away ⇒ false', async () => {
    expect((await notifyAdmins({ ...input, restrictChannels: ['in_app'] })).emailSent).toBe(false)
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it('over the fan-out cap (whole blast suppressed) ⇒ false', async () => {
    h.meta.mockResolvedValue({ ...both, email_fanout_cap: 1 })
    expect((await notifyAdmins(input)).emailSent).toBe(false)
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it('registry kind disabled ⇒ false (skipped: disabled)', async () => {
    h.meta.mockResolvedValue({ ...both, enabled: false })
    expect(await notifyAdmins(input)).toEqual({ inAppExpected: false, inAppRowId: null, skipped: 'disabled', emailSent: false })
  })
  it('emails accepted even though the in-app row was not written ⇒ true', async () => {
    // single() ok is baked into the mock; the in-app-only miss is covered by admin-notify-result.test.ts, here the email leg stands alone
    h.meta.mockResolvedValue(both)
    const res = await notifyAdmins({ ...input, restrictChannels: ['email'] })
    expect(res).toEqual({ inAppExpected: false, inAppRowId: null, emailSent: true })
  })
})

// #2288: "at least one accepted" still counts as the email leg done (marker, cadence, cursor), but the recipient whose own send FAILED used to be
// lost for good. The fan-out now parks exactly that recipient's email in email_retry_queue for the email-retry cron.
describe('notifyAdmins retry queue (#2288)', () => {
  beforeEach(() => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
    vi.stubEnv('RESEND_API_KEY', 're_test_synthetic')
  })
  afterEach(() => { vi.unstubAllEnvs() })

  it('A accepted + B failed: emailSent stays true and exactly B is queued with the same subject, html and idempotency key', async () => {
    h.sendEmail.mockImplementation(async (a: { to: string }) => a.to === 'b@x.ph' ? { ok: false, error: 'Resend 500: boom' } : { ok: true })
    const res = await notifyAdmins({ ...input, resourceType: 'things', resourceId: 'thing-1', idempotencyBase: 'x.kind:2026-W46' })
    expect(res.emailSent).toBe(true)
    expect(h.queued).toHaveLength(1)
    const bCall = h.sendEmail.mock.calls.map((c) => c[0]).find((a) => a.to === 'b@x.ph')
    expect(h.queued[0]).toMatchObject({
      to_email: 'b@x.ph', subject: bCall.subject, html: bCall.html, idempotency_key: bCall.idempotencyKey,
      source: 'admin', kind: 'x.kind', resource_type: 'things', resource_id: 'thing-1', last_error: 'Resend 500: boom',
    })
    expect(bCall.idempotencyKey).toMatch(/^x\.kind:2026-W46:b:/)
  })
  // R3-B1/B3: the cron re-resolves the audience from what the row stores, so a lost override or filer id would drop or misroute the copy.
  it('the queued row stores the per-call audience override and the per-event resolution context', async () => {
    h.sendEmail.mockImplementation(async (a: { to: string }) => a.to === 'b@x.ph' ? { ok: false, error: 'Resend 500: boom' } : { ok: true })
    const audienceOverride = [{ t: 'specific_users' as const, ids: ['b'] }]
    await notifyAdmins({ ...input, detachmentId: 'd-1', audienceOverride }, { filerUserId: 'u-f' })
    expect(h.queued[0].audience_context).toEqual({ audienceOverride, ctx: { detachmentId: 'd-1', filerUserId: 'u-f' } })
  })
  it("allFailed 'caller-retries', every send failed: nothing is queued (the caller retries the whole notice, so a queued copy would reach a recipient twice)", async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Resend 500: boom' })
    expect((await notifyAdmins({ ...input, allFailed: 'caller-retries' })).emailSent).toBe(false)
    expect(h.queued).toEqual([])
  })
  // #3107: a one-shot notice has no whole-notice retry, so when every send failed the notice was lost for good.
  it("allFailed 'queue', every send failed: both recipients are queued with their own keys (a one-shot notice is otherwise lost)", async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Resend 500: boom' })
    const res = await notifyAdmins({ ...input, allFailed: 'queue', detachmentId: 'd-1' })
    expect(res.emailSent).toBe(true)
    expect(h.queued.map((q) => q.to_email).sort()).toEqual(['a@x.ph', 'b@x.ph'])
    for (const q of h.queued) {
      const call = h.sendEmail.mock.calls.map((c) => c[0]).find((a) => a.to === q.to_email)
      expect(q).toMatchObject({ idempotency_key: call.idempotencyKey, source: 'admin', kind: 'x.kind', audience_context: { ctx: { detachmentId: 'd-1' } } })
    }
  })
  // R1-B1: enqueueEmailRetry resolves true for a deliberate skip, so a 'queue' notice with nothing stored used to report emailSent true and keep its slot.
  it("allFailed 'queue' with the email channel off: nothing is stored, so emailSent is false (the cadence slot is not kept for an email nobody holds)", async () => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'false')
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Email notifications disabled by feature flag', suppressed: 'email_disabled' })
    expect((await notifyAdmins({ ...input, allFailed: 'queue' })).emailSent).toBe(false)
    expect(h.queued).toEqual([])
  })
  // R1-B2: email_sent_at feeds "Last sent"; a queued copy may expire or be abandoned, so only a provider acceptance stamps it.
  it("allFailed 'queue': a queued copy reports emailSent but does not stamp email_sent_at; a provider acceptance does", async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Resend 500: boom' })
    expect((await notifyAdmins({ ...input, allFailed: 'queue' })).emailSent).toBe(true)
    expect(h.stamped).toEqual([])
    h.sendEmail.mockResolvedValue({ ok: true })
    await notifyAdmins({ ...input, allFailed: 'queue' })
    expect(h.stamped).toEqual([{ email_sent_at: expect.any(String) }])
  })
  it('a deliberately suppressed send (throttled / paused) is not queued', async () => {
    h.sendEmail.mockImplementation(async (a: { to: string }) => a.to === 'a@x.ph' ? { ok: true } : { ok: false, error: 'Email throttled', suppressed: 'throttled' })
    await notifyAdmins(input)
    expect(h.queued).toEqual([])
  })
  it('a send that THROWS is queued with its idempotency key: A accepted + B rejected must not drop B for good', async () => {
    h.sendEmail.mockImplementation(async (a: { to: string }) => { if (a.to === 'a@x.ph') return { ok: true }; throw new Error('boom') })
    expect((await notifyAdmins({ ...input, idempotencyBase: 'x.kind:2026-W46' })).emailSent).toBe(true)
    expect(h.queued).toHaveLength(1)
    expect(h.queued[0]).toMatchObject({ to_email: 'b@x.ph', idempotency_key: expect.stringMatching(/^x\.kind:2026-W46:b:/) })
  })
  it('a one-shot notice (no base) still queues its failed recipient with a key, so a lost-response retry cannot send a second copy', async () => {
    h.sendEmail.mockImplementation(async (a: { to: string }) => a.to === 'b@x.ph' ? { ok: false, error: 'fetch failed' } : { ok: true })
    await notifyAdmins(input)
    expect(h.queued).toHaveLength(1)
    expect(h.queued[0].idempotency_key).toEqual(expect.stringMatching(/^notice:/))
  })
})

// #3196: an EMAIL-ONLY notice has no in-app row, so a cursor-advancing caller decides "delivered" from the email leg alone. emailFailed is set ONLY
// when the email leg failed and nobody holds the email; otherwise a total email failure of an email-only kind would be counted as delivered and lost.
describe('notifyAdmins emailFailed (#3196)', () => {
  const emailOnly = { ...input, restrictChannels: ['email' as const] }
  const failSend = () => h.sendEmail.mockResolvedValue({ ok: false, error: 'Resend 500: boom' })
  // The retry queue only stores a copy with the email channel on, so a failed insert (not a deliberate skip) is what these tests exercise.
  beforeEach(() => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
    vi.stubEnv('RESEND_API_KEY', 're_test_synthetic')
  })
  afterEach(() => { vi.unstubAllEnvs() })

  it('registry path, every send failed and the queue insert failed ⇒ emailFailed true, emailSent false', async () => {
    failSend()
    h.queueInsertError = { message: 'db down' }
    const res = await notifyAdmins({ ...emailOnly, allFailed: 'queue' })
    expect(res).toEqual({ inAppExpected: false, inAppRowId: null, emailSent: false, emailFailed: true })
  })
  it("registry path, 'caller-retries', every send failed ⇒ emailFailed true (nothing is queued)", async () => {
    failSend()
    expect((await notifyAdmins({ ...emailOnly, allFailed: 'caller-retries' })).emailFailed).toBe(true)
  })
  // Owner ruling 2026-12-18: flag off is a deliberate skip. As a plain failure it set emailFailed on every run, so a cursor-advancing cron's delivery assertion threw and its cursor never moved.
  it.each(['queue', 'caller-retries'] as const)("registry path, email-only, the email flag off (suppressed 'email_disabled') with allFailed '%s' ⇒ no emailFailed and nothing queued", async (allFailed) => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Email notifications disabled by feature flag', suppressed: 'email_disabled' })
    const res = await notifyAdmins({ ...emailOnly, allFailed })
    expect(res).not.toHaveProperty('emailFailed')
    expect(res.emailSent).toBe(false)
    expect(h.queued).toEqual([])
  })
  it("registry path, 'queue', every send failed and the copy was queued ⇒ no emailFailed (the queue owns delivery)", async () => {
    failSend()
    const res = await notifyAdmins({ ...emailOnly, allFailed: 'queue' })
    expect(res).toEqual({ inAppExpected: false, inAppRowId: null, emailSent: true })
    expect(res).not.toHaveProperty('emailFailed')
  })
  it('registry path, the recipient email lookup failed ⇒ emailFailed true', async () => {
    h.peopleError = { message: 'boom' }
    expect(await notifyAdmins({ ...emailOnly, allFailed: 'queue' })).toEqual({ inAppExpected: false, inAppRowId: null, emailSent: false, emailFailed: true })
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it("registry path, 'queue', every send failed, one copy queued and the other recipient's insert failed ⇒ emailFailed true (that recipient has no copy)", async () => {
    failSend()
    h.queueInsertFailTo = 'b@x.ph'
    const res = await notifyAdmins({ ...emailOnly, allFailed: 'queue' })
    expect(res).toEqual({ inAppExpected: false, inAppRowId: null, emailSent: false, emailFailed: true })
  })
  it("registry path, 'queue': one failed send queued and the other (monthly quota: no retry plan, nothing stored) ⇒ emailFailed true", async () => {
    h.sendEmail.mockResolvedValueOnce({ ok: false, error: 'Resend 500: boom' }).mockResolvedValueOnce({ ok: false, error: 'monthly_quota_exceeded' })
    const res = await notifyAdmins({ ...emailOnly, allFailed: 'queue' })
    expect(h.queued).toHaveLength(1)
    expect(res).toEqual({ inAppExpected: false, inAppRowId: null, emailSent: false, emailFailed: true })
  })
  it('registry path, email-only, the audience lookup failed ⇒ emailFailed true (not "nobody to email"); a successful empty lookup stays a skip', async () => {
    h.resolveAudience.mockImplementation(async (_p: unknown, _c: unknown, strict?: boolean) => { if (strict) throw new Error('recipient lookup failed'); return [] })
    expect(await notifyAdmins({ ...emailOnly, allFailed: 'queue' })).toEqual({ inAppExpected: false, inAppRowId: null, emailSent: false, emailFailed: true })
    expect(h.sendEmail).not.toHaveBeenCalled()
    h.resolveAudience.mockReset()
    h.resolveAudience.mockResolvedValue([])
    expect(await notifyAdmins({ ...emailOnly, allFailed: 'queue' })).not.toHaveProperty('emailFailed')
  })
  it('registry path, 0 recipients ⇒ no emailFailed (nobody to email)', async () => {
    h.resolveAudience.mockResolvedValue([])
    expect(await notifyAdmins({ ...emailOnly, allFailed: 'queue' })).not.toHaveProperty('emailFailed')
  })
  it('registry path, every recipient lacks an address ⇒ no emailFailed', async () => {
    h.people = [{ id: 'a', email: null }, { id: 'b', email: null }]
    expect(await notifyAdmins({ ...emailOnly, allFailed: 'queue' })).not.toHaveProperty('emailFailed')
  })
  it('registry path, every send suppressed (throttle / pause) ⇒ no emailFailed (held email is dropped on purpose)', async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Email throttled', suppressed: 'throttled' })
    expect(await notifyAdmins({ ...emailOnly, allFailed: 'caller-retries' })).not.toHaveProperty('emailFailed')
  })
  it('registry path, one send accepted and one failed ⇒ no emailFailed', async () => {
    h.sendEmail.mockResolvedValueOnce({ ok: false, error: 'x' }).mockResolvedValueOnce({ ok: true })
    expect(await notifyAdmins({ ...emailOnly, allFailed: 'caller-retries' })).not.toHaveProperty('emailFailed')
  })
  it('registry kind disabled ⇒ no emailFailed', async () => {
    h.meta.mockResolvedValue({ ...both, enabled: false })
    expect(await notifyAdmins({ ...emailOnly, allFailed: 'queue' })).not.toHaveProperty('emailFailed')
  })
  it('legacy retain path, role pool lookup failed ⇒ emailFailed true', async () => {
    h.meta.mockResolvedValue({ ...both, audience: [{ t: 'retain' }] })
    h.roleError = { message: 'boom' }
    expect(await notifyAdmins({ ...emailOnly, allFailed: 'queue' })).toEqual({ inAppExpected: false, inAppRowId: null, emailSent: false, emailFailed: true })
  })
  it('legacy retain path, every send failed and the queue insert failed ⇒ emailFailed true; queued ⇒ none; empty pool ⇒ none', async () => {
    h.meta.mockResolvedValue({ ...both, audience: [{ t: 'retain' }] })
    failSend()
    h.queueInsertError = { message: 'db down' }
    expect((await notifyAdmins({ ...emailOnly, allFailed: 'queue' })).emailFailed).toBe(true)
    h.queueInsertError = null
    expect(await notifyAdmins({ ...emailOnly, allFailed: 'queue' })).not.toHaveProperty('emailFailed')
    h.roleRows = []
    expect(await notifyAdmins({ ...emailOnly, allFailed: 'queue' })).not.toHaveProperty('emailFailed')
  })
})

describe('notifyAdmins emailSent (legacy retain path)', () => {
  const retain = { ...both, audience: [{ t: 'retain' }] }
  beforeEach(() => { h.meta.mockResolvedValue(retain) })

  it('an email accepted ⇒ true', async () => {
    expect(await notifyAdmins(input)).toEqual({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
  })
  it('every send failed ⇒ false', async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'x' })
    expect((await notifyAdmins(input)).emailSent).toBe(false)
  })
  it('role pool lookup failed ⇒ false', async () => {
    h.roleError = { message: 'boom' }
    expect((await notifyAdmins(input)).emailSent).toBe(false)
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it('empty role pool ⇒ false', async () => {
    h.roleRows = []
    expect((await notifyAdmins(input)).emailSent).toBe(false)
  })
  it('registry lists in_app only: the legacy path still emails the admin pool today, so emailSent mirrors what really went out', async () => {
    h.meta.mockResolvedValue({ ...retain, channels: ['in_app'] })
    // The legacy path ignores channels (always in-app + the admin pool); pinned so a change is deliberate.
    expect((await notifyAdmins(input)).emailSent).toBe(true)
    // Asserts the real sends, not just the flag: the legacy path ignores registry channels, so both admins are emailed.
    expect(h.sendEmail).toHaveBeenCalledTimes(2)
  })
  // #2235: the legacy path now honours restrictChannels, so a retry that already emailed can deliver the in-app copy alone.
  it('restricted to in-app: the row is written and NO email is sent', async () => {
    const res = await notifyAdmins({ ...input, restrictChannels: ['in_app'] })
    expect(res).toEqual({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it('restricted to email: no in-app row is written, the emails go out', async () => {
    const res = await notifyAdmins({ ...input, restrictChannels: ['email'] })
    expect(res).toEqual({ inAppExpected: false, inAppRowId: null, emailSent: true })
    expect(h.sendEmail).toHaveBeenCalledTimes(2)
  })
  it('restricted to both channels behaves as unrestricted', async () => {
    expect(await notifyAdmins({ ...input, restrictChannels: ['in_app', 'email'] })).toEqual({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
  })
  it('restricted to an empty channel list: nothing is written or sent', async () => {
    expect(await notifyAdmins({ ...input, restrictChannels: [] })).toEqual({ inAppExpected: false, inAppRowId: null, emailSent: false })
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
})

describe('notifyAdmins idempotencyBase (#1995)', () => {
  const keys = () => h.sendEmail.mock.calls.map((c) => c[0].idempotencyKey as string | undefined)

  it('no base ⇒ a random key per recipient (a queued retry of a one-shot notice reuses it)', async () => {
    await notifyAdmins(input)
    const [a, b] = keys()
    expect(a).toMatch(/^notice:/)
    expect(b).toMatch(/^notice:/)
    expect(a).not.toBe(b)
  })
  it('a base ⇒ one key per recipient (base:recipient id:payload hash)', async () => {
    await notifyAdmins({ ...input, idempotencyBase: 'x.kind:2026-W46' })
    const [a, b] = keys()
    expect(a).toMatch(/^x\.kind:2026-W46:a:[0-9a-f]{16}$/)
    expect(b).toMatch(/^x\.kind:2026-W46:b:[0-9a-f]{16}$/)
  })
  it('the same window and payload gives the same keys on a retry (so the provider delivers once)', async () => {
    await notifyAdmins({ ...input, idempotencyBase: 'x.kind:2026-W46' })
    const first = keys()
    h.sendEmail.mockClear()
    await notifyAdmins({ ...input, idempotencyBase: 'x.kind:2026-W46' })
    expect(keys()).toEqual(first)
  })
  it('a changed payload in the same window gets new keys (never a provider rejection = lost notice)', async () => {
    await notifyAdmins({ ...input, idempotencyBase: 'x.kind:2026-W46' })
    const first = keys()
    h.sendEmail.mockClear()
    await notifyAdmins({ ...input, title: 'a different title', idempotencyBase: 'x.kind:2026-W46' })
    expect(keys()[0]).not.toBe(first[0])
  })
  it('the legacy retain path passes the keys too', async () => {
    h.meta.mockResolvedValue({ ...both, audience: [{ t: 'retain' }] })
    await notifyAdmins({ ...input, idempotencyBase: 'x.kind:2026-W46' })
    expect(keys().every((k) => /^x\.kind:2026-W46:[ab]:/.test(k ?? ''))).toBe(true)
  })
})

// AdminNotifyResult.emailFailed (#3152): the email leg FAILED (not "nobody to email"). The McDo notice outbox reads it for an email-only kind, which has no inbox copy to prove delivery.
describe('notifyAdmins emailFailed (registry path)', () => {
  const emailOnly = { enabled: true, channels: ['email'], audience: [{ t: 'all_admins' }], email_fanout_cap: null }
  it('every attempted send failed => emailFailed true', async () => {
    h.meta.mockResolvedValue(emailOnly)
    h.sendEmail.mockResolvedValue({ ok: false, error: 'x' })
    expect(await notifyAdmins(input)).toMatchObject({ emailSent: false, emailFailed: true })
  })
  it('the recipient lookup failed (profiles read error, nothing sent) => emailFailed true', async () => {
    h.meta.mockResolvedValue(emailOnly)
    h.peopleError = { code: 'XX000' }
    expect(await notifyAdmins(input)).toMatchObject({ emailSent: false, emailFailed: true })
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it('0 recipients, or only suppressed sends => no emailFailed; a partial success => emailSent true', async () => {
    h.meta.mockResolvedValue(emailOnly)
    h.resolveAudience.mockResolvedValue([])
    expect((await notifyAdmins(input)).emailFailed).toBeUndefined()
    h.resolveAudience.mockResolvedValue(['a', 'b'])
    h.sendEmail.mockResolvedValue({ ok: false, suppressed: true, error: 'throttled' })
    expect((await notifyAdmins(input)).emailFailed).toBeUndefined()
    h.sendEmail.mockResolvedValueOnce({ ok: false, error: 'x' }).mockResolvedValueOnce({ ok: true })
    expect(await notifyAdmins(input)).toMatchObject({ emailSent: true })
  })
  it('strictRegistry: a failed audience lookup THROWS before anything is written (no inbox copy to repeat on the retry)', async () => {
    h.resolveAudience.mockRejectedValue(new Error('recipient lookup failed'))
    await expect(notifyAdmins({ ...input, strictRegistry: true })).rejects.toThrow('recipient lookup failed')
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
})
