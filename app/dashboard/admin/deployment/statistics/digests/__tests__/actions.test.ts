// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { FakeDb } from '@/lib/deployment-stats/__tests__/fake-digest-db'

vi.mock('server-only', () => ({}))

// Synthetic data only. The real ensureDigestWeek / readAttachmentDecision run against an in-memory db (the Sunday gate and the freeze are
// what this action must not bypass); the mailer, throttle, audit log, request clock and the heavy builders are mocked.
const h = vi.hoisted(() => ({
  requireAdminSection: vi.fn(),
  gate: vi.fn(),
  sendEmail: vi.fn(),
  claimEmailThrottle: vi.fn(),
  releaseEmailThrottle: vi.fn(),
  logAuditEvent: vi.fn(),
  loadStats: vi.fn(),
  loadImportState: vi.fn(),
  loadKpiAppFill: vi.fn(),
  buildMonthlyPdf: vi.fn(),
  profileEmail: { data: { email: 'admin@example.test' } as { email: string | null } | null, error: null as unknown },
  profileEq: vi.fn(),
  nowMs: 0,
  today: '',
  db: null as unknown,
}))

vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: h.requireAdminSection }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => h.nowMs, getRequestTodayPHT: () => h.today }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: h.sendEmail }))
vi.mock('@/lib/notifications/email-throttle', () => ({
  claimEmailThrottle: h.claimEmailThrottle,
  releaseEmailThrottle: h.releaseEmailThrottle,
  throttleClaimKey: (s: string, k: string, e: string) => `throttle:${s}:${k}:${e.trim().toLowerCase()}`,
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: h.gate,
  rateLimitError: (_r: unknown, name: string) => ({ error: 'rate_limit_exceeded', message: `limited:${name}`, retryAfter: 60 }),
}))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<typeof import('@/lib/audit-log')>()), logAuditEvent: h.logAuditEvent }))
// The service-role client: the caller's own address from `profileEmail`, every other table from the digest db.
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () =>
    new Proxy({}, {
      get: (_t, prop) => {
        const db = h.db as Record<string | symbol, unknown>
        if (prop === 'from') {
          return (table: string) => table === 'profiles'
            ? { select: () => ({ eq: (...a: unknown[]) => { h.profileEq(...a); return { maybeSingle: async () => h.profileEmail } } }) }
            : (db.from as (t: string) => unknown).call(db, table)
        }
        const value = db?.[prop]
        return typeof value === 'function' ? value.bind(db) : value
      },
    }),
}))
vi.mock('@/lib/deployment-stats/load', () => ({ loadStats: h.loadStats, loadImportState: h.loadImportState }))
vi.mock('@/lib/deployment-stats/kpi-fill-load', () => ({ loadKpiAppFill: h.loadKpiAppFill }))
vi.mock('@/lib/deployment-stats/monthly-pdf-build', () => ({ buildMonthlyPdf: h.buildMonthlyPdf }))
vi.mock('@/lib/deployment-stats/weekly-digest', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>
  return { ...actual, buildWeeklyDigest: vi.fn(actual.buildWeeklyDigest as never) }
})

import { buildWeeklyDigest, digestWeek } from '@/lib/deployment-stats/weekly-digest'
import { sendMyDigestNow } from '../actions'

// Wed 18 Nov 2026 (PHT): the Monday on or before is 16 Nov, so the week is 9-15 Nov. 2 Nov is a FIRST Monday: its week (26 Oct-1 Nov)
// carries last month's PDF.
const WEEK = digestWeek('2026-11-16')!
const FIRST_MONDAY_WEEK = digestWeek('2026-11-02')!
const SUNDAY_COMPUTED = '2026-11-15T17:00:00Z'
const PDF_BYTES = Buffer.from('%PDF-1.7 synthetic october report')
const NOON_WED = Date.parse('2026-11-18T04:00:00Z')
const SELF = 'admin@example.test'
const KIND = 'deployment_stats.digest_send_now'

const storedRow = (week: { weekStart: string }, scope: string, extra: Record<string, unknown> = {}) => ({
  week_start: week.weekStart, scope, built_at: '2026-11-16T00:30:00Z', sunday_computed_at: SUNDAY_COMPUTED, covered_through: '2026-11-15',
  provisional: false, figures: { this: [], prev: [] }, subject: `Stored subject ${scope}`, html: `<p>stored html ${scope}</p>`,
  text_body: 'stored text', attachment: null, ...extra,
})
const ATTACHED = (week: { weekStart: string }) => ({
  week_start: week.weekStart, month: '2026-10', status: 'attached', failure_reason: null, filename: 'deployment-statistics-2026-10.pdf',
  pdf: `\\x${PDF_BYTES.toString('hex')}`, sha256: 'x',
})

const superAdmin = { isAdmin: true, userId: 'user-1', isSuperAdmin: true, isDepartmentManager: false, managerClassifications: [] }
const manager = (cls: string[]) => ({ isAdmin: true, userId: 'user-2', isSuperAdmin: false, isDepartmentManager: true, managerClassifications: cls })
const frozenCount = (db: FakeDb) => db.rows('deployment_stat_digest_weeks').length
const dbOf = () => h.db as FakeDb

function seedDb(opts: { rows?: Record<string, unknown>[]; computedAt?: string | null; week?: { weekStart: string; weekEnd: string }; attachments?: Record<string, unknown>[] } = {}) {
  const week = opts.week ?? WEEK
  h.db = new FakeDb({
    deployment_stat_import_state: opts.computedAt === null ? [] : [{ day: week.weekEnd, computed_at: opts.computedAt ?? SUNDAY_COMPUTED }],
    deployment_stat_digest_weeks: opts.rows ?? [],
    deployment_stat_digest_sends: [],
    deployment_stat_digest_attachments: opts.attachments ?? [],
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.nowMs = NOON_WED
  h.today = '2026-11-18'
  h.requireAdminSection.mockResolvedValue(superAdmin)
  h.gate.mockResolvedValue({ allowed: true })
  h.profileEmail.data = { email: 'Admin@Example.test' }
  h.profileEmail.error = null
  h.claimEmailThrottle.mockResolvedValue(true)
  h.sendEmail.mockResolvedValue({ ok: true })
  h.logAuditEvent.mockResolvedValue(undefined)
  h.loadStats.mockResolvedValue([])
  h.loadImportState.mockResolvedValue([])
  h.loadKpiAppFill.mockResolvedValue(undefined)
  h.buildMonthlyPdf.mockResolvedValue({ ok: true, buffer: PDF_BYTES, filename: 'deployment-statistics-2026-10.pdf' })
  seedDb({ rows: [storedRow(WEEK, 'owner'), storedRow(WEEK, 'hr'), storedRow(WEEK, 'accounting')] })
})
afterEach(() => { vi.restoreAllMocks() })

describe('sendMyDigestNow: gate', () => {
  it('throws for a classified non-admin, before any read', async () => {
    h.requireAdminSection.mockResolvedValue({ ...superAdmin, isAdmin: false, isSuperAdmin: false })
    await expect(sendMyDigestNow()).rejects.toThrow()
    expect(h.requireAdminSection).toHaveBeenCalledWith('deployment')
    expect(h.profileEq).not.toHaveBeenCalled()
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(dbOf().log).toEqual([])
  })

  it('throws for an admin who is neither a super admin nor a manager with a department', async () => {
    for (const a of [
      { ...superAdmin, isSuperAdmin: false },
      manager([]),
      manager(['medical']), // a classification with no department digest
      { ...manager(['hr']), isDepartmentManager: false },
    ]) {
      h.requireAdminSection.mockResolvedValue(a)
      await expect(sendMyDigestNow()).rejects.toThrow()
    }
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(h.claimEmailThrottle).not.toHaveBeenCalled()
    expect(dbOf().log).toEqual([])
  })

  it('lets the section gate throw through', async () => {
    h.requireAdminSection.mockRejectedValue(new Error('NEXT_REDIRECT'))
    await expect(sendMyDigestNow()).rejects.toThrow('NEXT_REDIRECT')
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
})

describe('sendMyDigestNow: per-user rate limit', () => {
  it('gates stats_email_self per user, after the authorization', async () => {
    await sendMyDigestNow()
    expect(h.gate).toHaveBeenCalledWith('stats_email_self', 'user:user-1', expect.objectContaining({ userId: 'user-1' }))
  })

  it('a denied gate answers the fixed limit text: no profile read, no throttle claim, no freeze, no send', async () => {
    h.gate.mockResolvedValue({ allowed: false, retryAfter: 60 })
    const before = frozenCount(dbOf())
    expect(await sendMyDigestNow()).toEqual({ error: 'limited:stats_email_self' })
    expect(h.profileEq).not.toHaveBeenCalled()
    expect(h.claimEmailThrottle).not.toHaveBeenCalled()
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(frozenCount(dbOf())).toBe(before)
  })

  it('an authorization denial throws before the gate is consulted', async () => {
    h.requireAdminSection.mockResolvedValue({ ...superAdmin, isAdmin: false, isSuperAdmin: false })
    await expect(sendMyDigestNow()).rejects.toThrow()
    expect(h.gate).not.toHaveBeenCalled()
  })
})

describe('sendMyDigestNow: sending', () => {
  it('a super admin gets the owner copy only, at their own current address, with no idempotency key', async () => {
    const res = await sendMyDigestNow()
    expect(res).toEqual({ ok: true, data: { sent: ['owner'] } })
    expect(h.profileEq).toHaveBeenCalledWith('id', 'user-1')
    expect(h.sendEmail).toHaveBeenCalledTimes(1)
    const args = h.sendEmail.mock.calls[0][0]
    expect(args.to).toBe('Admin@Example.test')
    expect(args).not.toHaveProperty('idempotencyKey')
    expect(args.attachments).toBeUndefined()
    expect(args.log).toEqual({
      source: 'admin', kind: 'deployment_stats.weekly_digest', resourceType: 'deployment_stat_digest_weeks', resourceId: `${WEEK.weekStart}:owner`,
    })
  })

  it('a manager gets one email per department scope, in reading order', async () => {
    h.requireAdminSection.mockResolvedValue(manager(['accounting', 'hr', 'medical']))
    const res = await sendMyDigestNow()
    expect(res).toEqual({ ok: true, data: { sent: ['hr', 'accounting'] } })
    expect(h.sendEmail).toHaveBeenCalledTimes(2)
    expect(h.sendEmail.mock.calls.map((c) => c[0].subject)).toEqual(['Stored subject hr', 'Stored subject accounting'])
    expect(h.sendEmail.mock.calls.every((c) => c[0].to === 'Admin@Example.test')).toBe(true)
    expect(h.sendEmail.mock.calls[0][0].log.kind).toBe('deployment_stats.weekly_digest_department')
  })

  it('sends the stored copy unchanged: no rebuild, nothing frozen or written', async () => {
    const before = JSON.stringify(dbOf().rows('deployment_stat_digest_weeks'))
    await sendMyDigestNow()
    const args = h.sendEmail.mock.calls[0][0]
    expect(args.subject).toBe('Stored subject owner')
    expect(args.html).toBe('<p>stored html owner</p>')
    expect(buildWeeklyDigest).not.toHaveBeenCalled()
    expect(h.loadStats).not.toHaveBeenCalled()
    expect(JSON.stringify(dbOf().rows('deployment_stat_digest_weeks'))).toBe(before)
  })

  it('writes nothing to the sends table (it is an extra copy, not the weekly send)', async () => {
    await sendMyDigestNow()
    expect(dbOf().rows('deployment_stat_digest_sends')).toEqual([])
    expect(dbOf().log.filter((l) => l.table === 'deployment_stat_digest_sends')).toEqual([])
  })

  it('records an audit event per sent scope, without the address', async () => {
    h.requireAdminSection.mockResolvedValue(manager(['hr', 'accounting']))
    await sendMyDigestNow()
    expect(h.logAuditEvent).toHaveBeenCalledTimes(2)
    expect(h.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'deployment_stats.digest_resend', resourceType: 'deployment_stat_digest_weeks', resourceId: `${WEEK.weekStart}:hr`,
    }))
    expect(h.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ resourceId: `${WEEK.weekStart}:accounting` }))
    expect(JSON.stringify(h.logAuditEvent.mock.calls)).not.toContain('example.test')
  })

  it('builds the week through the cron path when it is not stored yet (Sunday computed), freezing all six scopes, then sends the stored row', async () => {
    seedDb({ rows: [] })
    const res = await sendMyDigestNow()
    expect(res).toEqual({ ok: true, data: { sent: ['owner'] } })
    expect(frozenCount(dbOf())).toBe(6)
    const stored = dbOf().rows('deployment_stat_digest_weeks').find((r) => r.scope === 'owner')!
    expect(h.sendEmail.mock.calls[0][0].subject).toBe(stored.subject)
    expect(h.sendEmail.mock.calls[0][0].html).toBe(stored.html)
  })
})

describe('sendMyDigestNow: Sunday gate', () => {
  it('at 00:10 PHT Monday, before the 00:45 compute: refuses, sends nothing, freezes NO row for any scope, gives the slot back', async () => {
    h.today = '2026-11-16'
    h.nowMs = Date.parse('2026-11-15T16:10:00Z') // 00:10 PHT Monday
    seedDb({ rows: [], computedAt: '2026-11-15T14:00:00Z' }) // Sunday last computed Sunday 22:00 PHT: before the bound
    for (const a of [superAdmin, manager(['hr', 'accounting', 'operations'])]) {
      h.requireAdminSection.mockResolvedValue(a)
      const res = await sendMyDigestNow()
      expect(res).toEqual({ error: "Last week's numbers are not ready yet: Sunday has not been computed." })
    }
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(frozenCount(dbOf())).toBe(0)
    expect(dbOf().log.filter((l) => l.op !== 'select')).toEqual([])
    expect(h.loadStats).not.toHaveBeenCalled()
    expect(h.releaseEmailThrottle).toHaveBeenCalledTimes(2)
    expect(h.logAuditEvent).not.toHaveBeenCalled()
  })

  it('a Sunday that was never computed is the same refusal', async () => {
    seedDb({ rows: [], computedAt: null })
    expect(await sendMyDigestNow()).toEqual({ error: "Last week's numbers are not ready yet: Sunday has not been computed." })
    expect(frozenCount(dbOf())).toBe(0)
  })
})

describe('sendMyDigestNow: refusals and failures (fixed texts, slot given back)', () => {
  const RELEASE = `throttle:admin:${KIND}:${SELF}`

  it('tables not there yet (both missing-table codes): "not set up", no send', async () => {
    for (const code of ['PGRST205', '42P01']) {
      h.releaseEmailThrottle.mockClear()
      dbOf().failNext('deployment_stat_digest_weeks', 'select', { code, message: 'no table' })
      expect(await sendMyDigestNow(), code).toEqual({ error: 'Digests are not set up yet.' })
      expect(h.releaseEmailThrottle).toHaveBeenCalledWith(RELEASE)
    }
    expect(h.sendEmail).not.toHaveBeenCalled()
  })

  it('a snapshot read error is the fixed retry text', async () => {
    dbOf().failNext('deployment_stat_digest_weeks', 'select', { code: 'XX000', message: 'secret db detail' })
    const res = await sendMyDigestNow()
    expect(res).toEqual({ error: "Couldn't send the digest. Try again in a minute." })
    expect(h.releaseEmailThrottle).toHaveBeenCalledWith(RELEASE)
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('secret db detail')
  })

  it('an unreadable first-Monday attachment decision (attachment_read) is the fixed retry text, nothing frozen or sent', async () => {
    h.today = '2026-11-04'
    seedDb({ rows: [], week: FIRST_MONDAY_WEEK })
    dbOf().failNext('deployment_stat_digest_attachments', 'select', { code: 'XX000', message: 'boom' })
    const res = await sendMyDigestNow()
    expect(res).toEqual({ error: "Couldn't send the digest. Try again in a minute." })
    expect(h.releaseEmailThrottle).toHaveBeenCalledWith(RELEASE)
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(frozenCount(dbOf())).toBe(0)
  })

  it('a paused mailer says so, gives the slot back and records no audit event', async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Email paused (master switch)', suppressed: 'paused' })
    expect(await sendMyDigestNow()).toEqual({ error: 'Email sending is paused right now.' })
    expect(h.releaseEmailThrottle).toHaveBeenCalledWith(RELEASE)
    expect(h.logAuditEvent).not.toHaveBeenCalled()
  })

  it('a daily-reserve hold says the routine-email share is used up and resets at 8:00 AM, not "try again in a minute"', async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Email held: daily limit reserved for important email', suppressed: 'daily_reserve' })
    const r = await sendMyDigestNow()
    expect(r).toEqual({ error: expect.stringContaining('8:00 AM') })
    expect(JSON.stringify(r)).not.toContain('Try again in a minute')
    expect(h.releaseEmailThrottle).toHaveBeenCalledWith(RELEASE)
  })

  it('any other send failure (or a throw) is the fixed retry text, never the provider text', async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Resend 500: secret provider detail' })
    expect(await sendMyDigestNow()).toEqual({ error: "Couldn't send the digest. Try again in a minute." })
    h.sendEmail.mockRejectedValue(new Error('network down'))
    expect(await sendMyDigestNow()).toEqual({ error: "Couldn't send the digest. Try again in a minute." })
    expect(h.releaseEmailThrottle).toHaveBeenCalledTimes(2)
    expect(h.logAuditEvent).not.toHaveBeenCalled()
  })

  it('a profile read error is the fixed retry text, no claim, no send', async () => {
    h.profileEmail.data = null
    h.profileEmail.error = { message: 'boom' }
    expect(await sendMyDigestNow()).toEqual({ error: "Couldn't send the digest. Try again in a minute." })
    expect(h.claimEmailThrottle).not.toHaveBeenCalled()
    expect(h.sendEmail).not.toHaveBeenCalled()
  })

  it.each([null, ''])('an account without an address (%j): fixed text, no claim, no weeks read', async (email) => {
    h.profileEmail.data = { email }
    expect(await sendMyDigestNow()).toEqual({ error: 'Your account has no email address.' })
    expect(h.claimEmailThrottle).not.toHaveBeenCalled()
    expect(dbOf().log).toEqual([])
  })

  it('claims a 10-minute throttle keyed on the caller\'s address; inside the cooldown it refuses without reading or sending', async () => {
    await sendMyDigestNow()
    expect(h.claimEmailThrottle).toHaveBeenCalledWith(`throttle:admin:${KIND}:${SELF}`, 600)
    h.claimEmailThrottle.mockResolvedValue(false)
    h.sendEmail.mockClear()
    dbOf().log.length = 0
    expect(await sendMyDigestNow()).toEqual({ error: 'You asked for a copy a moment ago. Try again in a few minutes.' })
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(dbOf().log).toEqual([])
    expect(h.releaseEmailThrottle).not.toHaveBeenCalled()
  })
})

describe('sendMyDigestNow: several scopes', () => {
  beforeEach(() => { h.requireAdminSection.mockResolvedValue(manager(['hr', 'accounting'])) })

  it('one scope failing still reports the scopes that went out, keeps the slot, audits only the sent ones', async () => {
    h.sendEmail.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, error: 'Resend 500' })
    expect(await sendMyDigestNow()).toEqual({ ok: true, data: { sent: ['hr'] } })
    expect(h.releaseEmailThrottle).not.toHaveBeenCalled()
    expect(h.logAuditEvent).toHaveBeenCalledTimes(1)
    expect(h.logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ resourceId: `${WEEK.weekStart}:hr` }))
  })

  it('every scope failing is an error and gives the slot back', async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Resend 500' })
    expect(await sendMyDigestNow()).toEqual({ error: "Couldn't send the digest. Try again in a minute." })
    expect(h.sendEmail).toHaveBeenCalledTimes(2)
    expect(h.releaseEmailThrottle).toHaveBeenCalledTimes(1)
  })

  it('a scope that cannot be prepared sends NOTHING (all rows are resolved before the first email)', async () => {
    seedDb({ rows: [storedRow(WEEK, 'hr'), storedRow(WEEK, 'accounting')] })
    dbOf().failNext('deployment_stat_digest_weeks', 'select', { code: 'XX000', message: 'boom' }, 1)
    // hr is read first and fails; nothing is sent for accounting either
    expect(await sendMyDigestNow()).toEqual({ error: "Couldn't send the digest. Try again in a minute." })
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(h.releaseEmailThrottle).toHaveBeenCalledTimes(1)
  })
})

describe('sendMyDigestNow: first-Monday PDF', () => {
  beforeEach(() => { h.today = '2026-11-04' })

  it('attaches the frozen PDF when the weeks row says attached', async () => {
    seedDb({ week: FIRST_MONDAY_WEEK, rows: [storedRow(FIRST_MONDAY_WEEK, 'owner', { attachment: 'attached' })], attachments: [ATTACHED(FIRST_MONDAY_WEEK)] })
    expect(await sendMyDigestNow()).toEqual({ ok: true, data: { sent: ['owner'] } })
    expect(h.sendEmail.mock.calls[0][0].attachments).toEqual([
      { filename: 'deployment-statistics-2026-10.pdf', content: PDF_BYTES.toString('base64') },
    ])
    expect(h.buildMonthlyPdf).not.toHaveBeenCalled()
  })

  it('attaches nothing when the frozen decision is "failed", even if bytes exist', async () => {
    seedDb({ week: FIRST_MONDAY_WEEK, rows: [storedRow(FIRST_MONDAY_WEEK, 'owner', { attachment: 'failed' })], attachments: [ATTACHED(FIRST_MONDAY_WEEK)] })
    await sendMyDigestNow()
    expect(h.sendEmail.mock.calls[0][0].attachments).toBeUndefined()
  })

  it('a row that promises a PDF whose bytes cannot be read sends nothing and gives the slot back', async () => {
    seedDb({ week: FIRST_MONDAY_WEEK, rows: [storedRow(FIRST_MONDAY_WEEK, 'owner', { attachment: 'attached' })], attachments: [] })
    expect(await sendMyDigestNow()).toEqual({ error: "Couldn't send the digest. Try again in a minute." })
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(h.releaseEmailThrottle).toHaveBeenCalledTimes(1)
  })

  it('a non-first-Monday week never reads the attachment table', async () => {
    h.today = '2026-11-18'
    await sendMyDigestNow()
    expect(dbOf().log.filter((l) => l.table === 'deployment_stat_digest_attachments')).toEqual([])
  })
})
