import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { FakeDb } from './fake-digest-db'

vi.mock('server-only', () => ({}))

const sendMock = vi.fn()
const resolveAudienceMock = vi.fn()
const notifyAdminsMock = vi.fn()
const loadStatsMock = vi.fn()
const loadImportStateMock = vi.fn()
const loadKpiAppFillMock = vi.fn()
const buildPdfMock = vi.fn()

vi.mock('@/lib/notifications/email', () => ({ sendEmail: (...a: unknown[]) => sendMock(...a) }))
vi.mock('@/lib/notifications/resolve-audience', () => ({ resolveAudience: (...a: unknown[]) => resolveAudienceMock(...a) }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdminsMock(...a) }))
vi.mock('../load', () => ({
  loadStats: (...a: unknown[]) => loadStatsMock(...a),
  loadImportState: (...a: unknown[]) => loadImportStateMock(...a),
}))
vi.mock('../monthly-pdf-build', () => ({ buildMonthlyPdf: (...a: unknown[]) => buildPdfMock(...a) }))
vi.mock('../kpi-fill-load', () => ({ loadKpiAppFill: (...a: unknown[]) => loadKpiAppFillMock(...a) }))
vi.mock('../weekly-digest', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>
  return { ...actual, buildWeeklyDigest: vi.fn(actual.buildWeeklyDigest as never) }
})

import { buildWeeklyDigest, DEPARTMENT_SCOPES, digestWeek } from '../weekly-digest'
import {
  DEPARTMENT_DIGEST_KIND, DIGEST_KIND, STALE_CLAIM_MINUTES, claimDigestSend, digestIdempotencyKey, ensureDigestWeek, runWeeklyDigest,
} from '../weekly-digest-send'

// Synthetic data only. Monday 16 Nov 2026 emails the week 9-15 Nov (the week before: 2-8 Nov; 26 Oct-1 Nov before that).
const MONDAY = '2026-11-16'
const WEEK = digestWeek(MONDAY)!
const AT_0800 = new Date('2026-11-16T00:00:00Z') // 08:00 PHT
const AT_1200 = new Date('2026-11-16T04:00:00Z') // 12:00 PHT
const MONDAY_MIDNIGHT_PHT = '2026-11-15T16:00:00Z'
const SUNDAY_COMPUTED = '2026-11-15T17:00:00Z' // 01:00 PHT Monday: after the bound
const U1 = '00000000-0000-4000-8000-000000000001'
const U2 = '00000000-0000-4000-8000-000000000002'
const U3 = '00000000-0000-4000-8000-000000000003'
const PDF_BYTES = Buffer.from('%PDF-1.7 synthetic november report')
const ALL_SCOPES = ['owner', ...Object.keys(DEPARTMENT_SCOPES)].sort()

type Seed = { registry?: Record<string, unknown> | null; dept?: Record<string, unknown>; profiles?: Record<string, unknown>[]; prefs?: Record<string, unknown>[]; computedAt?: string | null }
function makeDb(seed: Seed = {}): FakeDb {
  return new FakeDb({
    notification_registry: [
      ...(seed.registry === null ? [] : [{
        source: 'admin', key: DIGEST_KIND, enabled: true, channels: ['email'], mandatory: false,
        audience: [{ t: 'owner' }], email_digest_cadence: null, ...seed.registry,
      }]),
      // The department kind is only present when a test asks for it (`dept: {}` = enabled with the seeded defaults).
      ...(seed.dept ? [{
        source: 'admin', key: DEPARTMENT_DIGEST_KIND, enabled: true, channels: ['email'], mandatory: false,
        audience: [{ t: 'department_manager_global' }], email_digest_cadence: null, ...seed.dept,
      }] : []),
    ],
    profiles: seed.profiles ?? [
      { id: U1, email: 'one@example.test', status: 'active' },
      { id: U2, email: 'two@example.test', status: 'active' },
    ],
    user_notification_preferences: seed.prefs ?? [],
    deployment_stat_import_state: seed.computedAt === null ? [] : [{ day: WEEK.weekEnd, computed_at: seed.computedAt ?? SUNDAY_COMPUTED }],
    deployment_stat_digest_weeks: [],
    deployment_stat_digest_sends: [],
    admin_notifications: [],
  })
}
/** notifyAdmins stand-in that stores the broadcast row like the real one (so the once-per-week check can see it). */
const persistNotices = (db: FakeDb) => notifyAdminsMock.mockImplementation(async (input: { type: string; payload?: unknown }) => {
  db.rows('admin_notifications').push({ type: input.type, payload: input.payload ?? {} })
  return { inAppExpected: true, inAppRowId: `n${db.rows('admin_notifications').length}` }
})
const notices = (db: FakeDb) => db.rows('admin_notifications').filter((r) => r.type === DIGEST_KIND)
const run = (db: FakeDb, now = AT_0800) => runWeeklyDigest(db as never, now)
const sendsRow = (db: FakeDb, id: string) => db.rows('deployment_stat_digest_sends').find((r) => r.recipient_id === id)

beforeEach(() => {
  for (const m of [sendMock, resolveAudienceMock, notifyAdminsMock, loadStatsMock, loadImportStateMock, loadKpiAppFillMock, buildPdfMock]) m.mockReset()
  vi.mocked(buildWeeklyDigest).mockClear()
  sendMock.mockResolvedValue({ ok: true })
  notifyAdminsMock.mockResolvedValue({ inAppExpected: true, inAppRowId: 'n1' })
  resolveAudienceMock.mockResolvedValue([U1, U2])
  loadStatsMock.mockResolvedValue([])
  loadImportStateMock.mockResolvedValue([])
  loadKpiAppFillMock.mockResolvedValue(undefined)
  buildPdfMock.mockResolvedValue({ ok: true, buffer: PDF_BYTES, filename: 'deployment-statistics-2026-11.pdf' })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.stubEnv('RESEND_FROM_EMAIL', 'digest@eaglewatch.test')
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('runWeeklyDigest gates', () => {
  it('not_monday: any other day skips before reading anything', async () => {
    const db = makeDb()
    const r = await run(db, new Date('2026-11-17T00:00:00Z')) // Tuesday 08:00 PHT
    expect(r).toMatchObject({ skipped: true, reason: 'not_monday', sent: 0 })
    expect(db.log).toEqual([])
  })

  it('uses the PHT day: Sunday 17:00 UTC is already Monday in Manila', async () => {
    const r = await run(makeDb(), new Date('2026-11-15T17:00:00Z'))
    expect(r.reason).not.toBe('not_monday')
  })

  it('disabled: no registry row, or enabled = false', async () => {
    expect(await run(makeDb({ registry: null }))).toMatchObject({ skipped: true, reason: 'disabled' })
    expect(await run(makeDb({ registry: { enabled: false } }))).toMatchObject({ skipped: true, reason: 'disabled' })
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('email_channel_off and cadence_off', async () => {
    expect(await run(makeDb({ registry: { channels: [] } }))).toMatchObject({ skipped: true, reason: 'email_channel_off' })
    expect(await run(makeDb({ registry: { email_digest_cadence: 'off' } }))).toMatchObject({ skipped: true, reason: 'cadence_off' })
    // daily / weekly are not claimed separately: the week claim already limits it to once a week
    expect((await run(makeDb({ registry: { email_digest_cadence: 'daily' } }))).sent).toBe(2)
  })

  it('a registry read error fails the run', async () => {
    const db = makeDb()
    db.failNext('notification_registry', 'select', { code: 'XX000', message: 'boom' })
    await expect(run(db)).rejects.toThrow()
  })

  it('sunday_not_computed at 08:30 PHT is a quiet skip (the 12:00 run will try again)', async () => {
    const db = makeDb({ computedAt: '2026-11-15T15:00:00Z' }) // Sunday 23:00 PHT: before the bound
    const r = await run(db, new Date('2026-11-16T00:30:00Z'))
    expect(r).toMatchObject({ skipped: true, reason: 'sunday_not_computed' })
    expect(r.degraded).toBeUndefined()
    expect(db.rows('deployment_stat_digest_weeks')).toHaveLength(0)
    expect(loadStatsMock).not.toHaveBeenCalled()
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('sunday_not_computed at the 12:00 run is degraded with a detail', async () => {
    const r = await run(makeDb({ computedAt: null }), new Date('2026-11-16T04:10:00Z'))
    expect(r).toMatchObject({ skipped: true, reason: 'sunday_not_computed', degraded: true })
    expect(r.degraded_detail).toBe('Sunday not computed by 12:00 PHT; no digest this week')
  })

  it('schema_missing when the digest tables are not there yet (both missing-table codes)', async () => {
    for (const code of ['PGRST205', '42P01']) {
      const db = makeDb()
      db.failNext('deployment_stat_digest_weeks', 'select', { code, message: 'no table' })
      expect(await run(db), code).toMatchObject({ skipped: true, reason: 'schema_missing' })
    }
  })
})

describe('ensureDigestWeek', () => {
  it('the first builder freezes ALL SIX scope rows in one insert and returns the requested scope', async () => {
    const db = makeDb()
    const r = await ensureDigestWeek(db as never, WEEK, 'hr', AT_0800)
    expect(r).toMatchObject({ built: true, row: { week_start: WEEK.weekStart, scope: 'hr' } })
    expect(db.rows('deployment_stat_digest_weeks').map((x) => x.scope).sort()).toEqual(ALL_SCOPES)
    const inserts = db.log.filter((l) => l.table === 'deployment_stat_digest_weeks' && l.op === 'upsert')
    expect(inserts).toHaveLength(1)
    expect(loadStatsMock).toHaveBeenCalledTimes(1)
    expect(loadStatsMock).toHaveBeenCalledWith({ from: WEEK.prev2Start, to: WEEK.weekEnd }, db)
    expect(loadImportStateMock).toHaveBeenCalledWith(WEEK.prev2Start, WEEK.weekEnd, db)
    const hr = db.rows('deployment_stat_digest_weeks').find((x) => x.scope === 'hr')!
    expect(hr.subject).toContain('HR KPIs')
    expect(hr.sunday_computed_at).toBe(SUNDAY_COMPUTED)
    expect(hr.attachment).toBeNull()
  })

  it('a later call returns the stored row without rebuilding', async () => {
    const db = makeDb()
    await ensureDigestWeek(db as never, WEEK, 'owner', AT_0800)
    loadStatsMock.mockClear()
    const r = await ensureDigestWeek(db as never, WEEK, 'accounting', AT_1200)
    expect(r).toMatchObject({ built: false, row: { scope: 'accounting' } })
    expect(loadStatsMock).not.toHaveBeenCalled()
  })

  it('the Sunday gate uses Monday 00:00 PHT after the week, not "today": a Thursday call before the compute freezes nothing', async () => {
    const db = makeDb({ computedAt: '2026-11-15T15:59:59Z' })
    const r = await ensureDigestWeek(db as never, WEEK, 'owner', new Date('2026-11-19T02:00:00Z'))
    expect(r).toEqual({ skipped: 'sunday_not_computed' })
    expect(db.rows('deployment_stat_digest_weeks')).toHaveLength(0)
    const ok = makeDb({ computedAt: MONDAY_MIDNIGHT_PHT })
    expect(await ensureDigestWeek(ok as never, WEEK, 'owner', new Date('2026-11-19T02:00:00Z'))).toMatchObject({ built: true })
  })

  it('stored rows are returned even when the gate would fail now (the gate applies only to absent rows)', async () => {
    const db = makeDb()
    await ensureDigestWeek(db as never, WEEK, 'owner', AT_0800)
    db.rows('deployment_stat_import_state').length = 0
    expect(await ensureDigestWeek(db as never, WEEK, 'owner', AT_1200)).toMatchObject({ built: false })
  })

  it('built is false when another run won the insert (and the stored row is returned)', async () => {
    const db = makeDb()
    // The other run's row lands between our read and our insert.
    const realUpsert = db.from.bind(db)
    let raced = false
    db.from = (table: string) => {
      const q = realUpsert(table)
      if (table === 'deployment_stat_digest_weeks' && !raced) {
        const orig = q.upsert.bind(q)
        q.upsert = (p, o) => {
          raced = true
          for (const row of p as Record<string, unknown>[]) db.rows(table).push({ ...row, subject: 'from the other run' })
          return orig(p, o)
        }
      }
      return q
    }
    const r = await ensureDigestWeek(db as never, WEEK, 'owner', AT_0800)
    expect(r).toMatchObject({ built: false, row: { subject: 'from the other run' } })
  })

  it('restatement read: the prevStart snapshot figures reach buildWeeklyDigest as emailedPrev (per scope)', async () => {
    const db = makeDb()
    const emailed = [{ key: 'exits', label: 'Exits this period', valueText: '≈5', provisional: true, coveredThrough: '2026-10-29' }]
    db.rows('deployment_stat_digest_weeks').push(
      { week_start: WEEK.prevStart, scope: 'owner', figures: { this: emailed, prev: [] } },
      { week_start: WEEK.prevStart, scope: 'hr', figures: { this: [], prev: [] } },
    )
    await ensureDigestWeek(db as never, WEEK, 'owner', AT_0800)
    const calls = vi.mocked(buildWeeklyDigest).mock.calls.map((c) => c[0])
    expect(calls).toHaveLength(6)
    expect(calls.find((c) => c.scope === 'owner')!.emailedPrev).toEqual(emailed)
    expect(calls.find((c) => c.scope === 'hr')!.emailedPrev).toEqual([])
    expect(calls.find((c) => c.scope === 'deployment')!.emailedPrev).toBeNull()
  })

  it('a missing table is schema_missing for either code; any other read error is { error: "read" }', async () => {
    for (const code of ['PGRST205', '42P01']) {
      const db = makeDb()
      db.failNext('deployment_stat_digest_weeks', 'select', { code, message: 'x' })
      expect(await ensureDigestWeek(db as never, WEEK, 'owner', AT_0800)).toEqual({ skipped: 'schema_missing' })
    }
    const db = makeDb()
    db.failNext('deployment_stat_digest_weeks', 'select', { code: 'XX000', message: 'x' })
    expect(await ensureDigestWeek(db as never, WEEK, 'owner', AT_0800)).toEqual({ error: 'read' })
    const db2 = makeDb()
    db2.failNext('deployment_stat_digest_weeks', 'upsert', { code: 'XX000', message: 'x' })
    expect(await ensureDigestWeek(db2 as never, WEEK, 'owner', AT_0800)).toEqual({ error: 'read' })
  })

  it('a partial KPI fill is surfaced', async () => {
    loadKpiAppFillMock.mockResolvedValue({ partial: true, values: {}, mtd: {}, mtdMonth: '2026-11' })
    const r = await ensureDigestWeek(makeDb() as never, WEEK, 'owner', AT_0800)
    expect(r).toMatchObject({ built: true, partial: true })
    expect(loadKpiAppFillMock).toHaveBeenCalledWith(expect.anything(), MONDAY, WEEK.weekEnd)
  })
})

describe('runWeeklyDigest: first run', () => {
  it('builds, freezes and sends to the 2 eligible recipients with the frozen envelope and a per-recipient key', async () => {
    const db = makeDb()
    const r = await run(db)
    expect(r).toMatchObject({ week: WEEK.weekStart, built: true, sent: 2, alreadySent: 0, inFlight: 0, failed: 0, paused: 0 })
    expect(r.degraded).toBeUndefined()
    const week = db.rows('deployment_stat_digest_weeks').find((x) => x.scope === 'owner')!
    expect(sendMock).toHaveBeenCalledTimes(2)
    const calls = sendMock.mock.calls.map((c) => c[0])
    expect(calls.map((c) => c.to).sort()).toEqual(['one@example.test', 'two@example.test'])
    for (const c of calls) {
      expect(c).toMatchObject({
        from: 'digest@eaglewatch.test', subject: week.subject, html: week.html,
        log: { source: 'admin', kind: DIGEST_KIND, resourceType: 'deployment_stat_digest_weeks', resourceId: `${WEEK.weekStart}:owner` },
      })
      expect(c.attachments).toBeUndefined()
    }
    expect(new Set(calls.map((c) => c.idempotencyKey)).size).toBe(2)
    expect(calls[0].idempotencyKey).toMatch(new RegExp(`^deployment-stats-digest/${WEEK.weekStart}/owner/`))
    const s1 = sendsRow(db, U1)!
    expect(s1).toMatchObject({ to_email: 'one@example.test', from_email: 'digest@eaglewatch.test', scope: 'owner' })
    expect(s1.sent_at).toBe(AT_0800.toISOString())
  })

  it('the idempotency key differs per week, scope and recipient', () => {
    const k = digestIdempotencyKey('2026-11-09', 'owner', U1)
    expect(k).toBe(`deployment-stats-digest/2026-11-09/owner/${U1}`)
    expect(new Set([k, digestIdempotencyKey('2026-11-09', 'hr', U1), digestIdempotencyKey('2026-11-09', 'owner', U2),
      digestIdempotencyKey('2026-11-16', 'owner', U1)]).size).toBe(4)
  })

  it('in-app: written once per week when the registry has the in_app channel', async () => {
    const db = makeDb({ registry: { channels: ['in_app', 'email'] } })
    persistNotices(db)
    await run(db)
    expect(notifyAdminsMock).toHaveBeenCalledTimes(1)
    const week = db.rows('deployment_stat_digest_weeks').find((x) => x.scope === 'owner')!
    expect(notifyAdminsMock.mock.calls[0][0]).toMatchObject({
      type: DIGEST_KIND, priority: 'low', title: week.subject, body: week.text_body, restrictChannels: ['in_app'],
    })
    await run(db, AT_1200)
    expect(notifyAdminsMock).toHaveBeenCalledTimes(1)
    const emailOnly = makeDb()
    await run(emailOnly)
    expect(notifyAdminsMock).toHaveBeenCalledTimes(1)
  })

  it('R1-B2: a send-now that froze the week before the cron does not cost the in-app copy; two runs still give one notice', async () => {
    const db = makeDb({ registry: { channels: ['in_app', 'email'] } })
    persistNotices(db)
    const snap = await ensureDigestWeek(db as never, WEEK, 'owner', new Date('2026-11-15T17:30:00Z')) // the manual button: freezes, publishes nothing
    expect(snap).toMatchObject({ built: true })
    expect(notices(db)).toHaveLength(0)
    const r1 = await run(db)
    expect(r1.built).toBe(false) // this run did NOT win the snapshot insert
    expect(notices(db)).toHaveLength(1)
    expect(notices(db)[0].payload).toEqual({ week_start: WEEK.weekStart })
    await run(db, AT_1200)
    expect(notices(db)).toHaveLength(1)
  })

  it('R1-B2: notifyAdmins fails at 08:00 (throws or stores nothing): degraded, and the 12:00 run publishes once', async () => {
    for (const fail of [() => Promise.reject(new Error('boom')), () => Promise.resolve({ inAppExpected: true, inAppRowId: null })]) {
      notifyAdminsMock.mockReset()
      const db = makeDb({ registry: { channels: ['in_app', 'email'] } })
      notifyAdminsMock.mockImplementationOnce(fail)
      const early = await run(db)
      expect(early.degraded_detail).toContain('in-app notice failed')
      expect(notices(db)).toHaveLength(0)
      persistNotices(db)
      const late = await run(db, AT_1200)
      expect(late.degraded_detail ?? '').not.toContain('in-app')
      expect(notices(db)).toHaveLength(1)
      await run(db, AT_1200)
      expect(notices(db)).toHaveLength(1)
    }
  })

  it('R2-B1: a race loser (the unique index swallows its insert, a row now exists) answers already, not degraded', async () => {
    const db = makeDb({ registry: { channels: ['in_app', 'email'] } })
    // An overlapping run slips its notice in between this run's dedupe read and its insert; the real notifyAdmins then swallows the 23505 -> null row id.
    notifyAdminsMock.mockImplementationOnce(async (input: { type: string; payload?: unknown }) => {
      db.rows('admin_notifications').push({ type: input.type, payload: input.payload ?? {} })
      return { inAppExpected: true, inAppRowId: null }
    })
    const r = await run(db)
    expect(r.degraded_detail ?? '').not.toContain('in-app')
    expect(notices(db)).toHaveLength(1)
    expect(notifyAdminsMock).toHaveBeenCalledTimes(1)
  })

  it('R2-B1: a null row id with still no row is the degraded "in-app notice failed" as before', async () => {
    const db = makeDb({ registry: { channels: ['in_app', 'email'] } })
    notifyAdminsMock.mockImplementationOnce(async () => ({ inAppExpected: true, inAppRowId: null }))
    const r = await run(db)
    expect(r.degraded_detail).toContain('in-app notice failed')
    expect(notices(db)).toHaveLength(0)
  })

  it('R1-B2: an unreadable dedupe check publishes nothing (no duplicate risk) and is retried', async () => {
    const db = makeDb({ registry: { channels: ['in_app', 'email'] } })
    persistNotices(db)
    db.failNext('admin_notifications', 'select', { code: 'XX000', message: 'x' })
    const r = await run(db)
    expect(r.degraded_detail).toContain('in-app notice dedupe unreadable')
    expect(notices(db)).toHaveLength(0)
    await run(db, AT_1200)
    expect(notices(db)).toHaveLength(1)
  })

  it('R1-F1: channels [in_app] only publishes the in-app copy, sends no email, and is not a kind skip', async () => {
    const db = makeDb({ registry: { channels: ['in_app'] } })
    persistNotices(db)
    const r = await run(db)
    expect(notices(db)).toHaveLength(1)
    expect(sendMock).not.toHaveBeenCalled()
    expect(r.skipped).toBeUndefined()
    expect(r.kindSkipped?.owner).toBeUndefined() // (the department kind is not seeded here)
    expect(r.built).toBe(true)
    expect(r.degraded).toBeUndefined() // no "owner audience resolved empty" noise: the owner never emails
    expect(db.rows('deployment_stat_digest_sends')).toHaveLength(0)
    expect(db.rows('deployment_stat_digest_weeks')).toHaveLength(6)
  })

  it('R1-F1: in_app + email with cadence off still publishes in-app but emails nobody', async () => {
    const db = makeDb({ registry: { channels: ['in_app', 'email'], email_digest_cadence: 'off' } })
    persistNotices(db)
    await run(db)
    expect(notices(db)).toHaveLength(1)
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('R1-F1: in_app only for the owner kind, department kind emailing: the departments still send', async () => {
    const db = makeDb({ registry: { channels: ['in_app'] }, dept: {}, profiles: [{ id: U1, email: 'hr@example.test', status: 'active', manager_classifications: ['hr'] }] })
    persistNotices(db)
    resolveAudienceMock.mockResolvedValue([U1])
    const r = await run(db)
    expect(notices(db)).toHaveLength(1)
    expect(r.byScope?.owner).toBeUndefined()
    expect(r.byScope?.hr).toMatchObject({ sent: 1 })
  })
})

describe('runWeeklyDigest: retry (Review Focus 2)', () => {
  it('a second run with one sent_at set sends only to the other recipient and does NOT rebuild', async () => {
    const db = makeDb()
    sendMock.mockImplementation(async (a: { to: string }) =>
      (a.to === 'two@example.test' ? { ok: false, error: 'Resend 500: x' } : { ok: true }))
    const first = await run(db)
    expect(first).toMatchObject({ sent: 1, failed: 1, degraded: true })
    expect(first.degraded_detail).toContain('1')
    expect(sendsRow(db, U2)).toMatchObject({ claim_token: null, sent_at: null, to_email: 'two@example.test' })

    sendMock.mockReset(); sendMock.mockResolvedValue({ ok: true })
    loadStatsMock.mockClear()
    const second = await run(db, AT_1200)
    expect(second).toMatchObject({ built: false, sent: 1, alreadySent: 1, failed: 0 })
    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(sendMock.mock.calls[0][0].to).toBe('two@example.test')
    expect(loadStatsMock).not.toHaveBeenCalled()
    expect(sendsRow(db, U2)!.sent_at).toBe(AT_1200.toISOString())
  })

  it('paused releases: claim_token set NULL by a token-fenced update, row and envelope kept, no delete', async () => {
    const db = makeDb()
    sendMock.mockResolvedValue({ ok: false, error: 'Email paused (master switch)', suppressed: 'paused' })
    const r = await run(db)
    expect(r).toMatchObject({ sent: 0, paused: 2, failed: 0 })
    expect(sendsRow(db, U1)).toMatchObject({ claim_token: null, sent_at: null, to_email: 'one@example.test', from_email: 'digest@eaglewatch.test' })
    expect(db.log.some((l) => l.table === 'deployment_stat_digest_sends' && l.op === 'delete')).toBe(false)
    const release = db.log.find((l) => l.table === 'deployment_stat_digest_sends' && l.op === 'update' &&
      (l.payload as Record<string, unknown>).claim_token === null)
    expect(release).toBeTruthy()
  })

  // Owner ruling 2026-12-18: an email-off send is a deliberate skip like a pause; counted as failed it degraded every weekly run while the flag was off.
  it('a send skipped because the email flag is off is counted as paused, not failed', async () => {
    const db = makeDb()
    sendMock.mockResolvedValue({ ok: false, error: 'Email notifications disabled by feature flag', suppressed: 'email_disabled' })
    const r = await run(db)
    expect(r).toMatchObject({ sent: 0, paused: 2, failed: 0 })
    expect(sendsRow(db, U1)).toMatchObject({ claim_token: null, sent_at: null })
  })

  it('a daily-reserve hold is its own outcome: counted as held, not failed, and the run is not degraded', async () => {
    const db = makeDb()
    sendMock.mockResolvedValue({ ok: false, error: 'Email held: daily limit reserved for important email', suppressed: 'daily_reserve' })
    const r = await run(db)
    expect(r).toMatchObject({ sent: 0, held: 2, paused: 0, failed: 0 })
    expect(r.degraded).toBeUndefined()
    expect(sendsRow(db, U1)).toMatchObject({ claim_token: null, sent_at: null })
  })

  it('stale claim (20 min, no sent_at) is re-claimed in place with a new token and the FROZEN envelope', async () => {
    const db = makeDb({ profiles: [{ id: U1, email: 'changed@example.test', status: 'active' }] })
    resolveAudienceMock.mockResolvedValue([U1])
    await ensureDigestWeek(db as never, WEEK, 'owner', AT_0800)
    db.rows('deployment_stat_digest_sends').push({
      week_start: WEEK.weekStart, scope: 'owner', recipient_id: U1, to_email: 'frozen@example.test', from_email: 'old-from@eaglewatch.test',
      claim_token: 'old-token', claimed_at: new Date(AT_1200.getTime() - 20 * 60_000).toISOString(), sent_at: null, skipped_reason: null,
    })
    const r = await run(db, AT_1200)
    expect(r).toMatchObject({ sent: 1, inFlight: 0 })
    expect(sendMock.mock.calls[0][0]).toMatchObject({ to: 'frozen@example.test', from: 'old-from@eaglewatch.test' })
    const row = sendsRow(db, U1)!
    expect(row.claim_token).not.toBe('old-token')
    expect(row.sent_at).toBe(AT_1200.toISOString())
    expect(db.rows('deployment_stat_digest_sends')).toHaveLength(1)
    expect(STALE_CLAIM_MINUTES).toBe(15)
  })

  it('a live claim (5 min old) is in flight: no send; at the 12:00 run that makes the run degraded, at 08:00 it does not', async () => {
    const seedLive = async (now: Date) => {
      const db = makeDb()
      resolveAudienceMock.mockResolvedValue([U1])
      await ensureDigestWeek(db as never, WEEK, 'owner', AT_0800)
      db.rows('deployment_stat_digest_sends').push({
        week_start: WEEK.weekStart, scope: 'owner', recipient_id: U1, to_email: 'one@example.test', from_email: 'digest@eaglewatch.test',
        claim_token: 'live', claimed_at: new Date(now.getTime() - 5 * 60_000).toISOString(), sent_at: null, skipped_reason: null,
      })
      return db
    }
    const early = await run(await seedLive(AT_0800), AT_0800)
    expect(early).toMatchObject({ inFlight: 1, sent: 0 })
    expect(early.degraded).toBeUndefined()
    const late = await run(await seedLive(AT_1200), AT_1200)
    expect(late).toMatchObject({ inFlight: 1, sent: 0, degraded: true })
    expect(sendMock).not.toHaveBeenCalled()
  })
})

describe('runWeeklyDigest: one delivery even when the stamp is lost (Codex R1 #2, R2 #1)', () => {
  it('accepted but the sent_at stamp failed: the next run sends again with the SAME key and an identical payload', async () => {
    const db = makeDb()
    resolveAudienceMock.mockResolvedValue([U1])
    // the claim insert succeeded; the stamp (an update after the claim) errors
    const realFrom = db.from.bind(db)
    let stampFailed = false
    db.from = (t: string) => {
      const q = realFrom(t)
      if (t === 'deployment_stat_digest_sends') {
        const upd = q.update.bind(q)
        q.update = (p) => {
          if (!stampFailed && (p as Record<string, unknown>).sent_at) { stampFailed = true; db.failNext(t, 'update', { code: 'XX000', message: 'x' }) }
          return upd(p)
        }
      }
      return q
    }
    const first = await run(db)
    expect(first).toMatchObject({ sent: 0, failed: 1, degraded: true })
    expect(sendsRow(db, U1)!.sent_at).toBeNull()
    const second = await run(db, AT_1200)
    expect(second.sent).toBe(1)
    expect(sendMock).toHaveBeenCalledTimes(2)
    expect(sendMock.mock.calls[1][0]).toEqual(sendMock.mock.calls[0][0])
    expect(sendMock.mock.calls[0][0].idempotencyKey).toBe(digestIdempotencyKey(WEEK.weekStart, 'owner', U1))
  })

  it('ambiguous response (sendEmail throws): claim released, next run reuses the same key', async () => {
    const db = makeDb()
    resolveAudienceMock.mockResolvedValue([U1])
    sendMock.mockRejectedValueOnce(new Error('socket hang up'))
    const first = await run(db)
    expect(first).toMatchObject({ sent: 0, failed: 1 })
    expect(sendsRow(db, U1)).toMatchObject({ claim_token: null, sent_at: null })
    const second = await run(db, AT_1200)
    expect(second.sent).toBe(1)
    expect(sendMock.mock.calls[1][0].idempotencyKey).toBe(sendMock.mock.calls[0][0].idempotencyKey)
  })

  it('409 concurrent: released and counted as failed', async () => {
    const db = makeDb()
    resolveAudienceMock.mockResolvedValue([U1])
    sendMock.mockResolvedValueOnce({ ok: false, error: 'Resend 409: {"name":"concurrent_idempotent_requests"}' })
    const r = await run(db)
    expect(r).toMatchObject({ sent: 0, failed: 1, degraded: true })
    expect(sendsRow(db, U1)).toMatchObject({ claim_token: null, sent_at: null })
  })

  it('invalid_idempotent_request is a defect: degraded with its own detail, claim released', async () => {
    const db = makeDb()
    resolveAudienceMock.mockResolvedValue([U1])
    sendMock.mockResolvedValueOnce({ ok: false, error: 'Resend 400: {"name":"invalid_idempotent_request"}' })
    const r = await run(db)
    expect(r).toMatchObject({ failed: 1, degraded: true })
    expect(r.degraded_detail).toContain('idempotency payload mismatch')
    expect(sendsRow(db, U1)!.claim_token).toBeNull()
    expect(console.error).toHaveBeenCalledWith('[stats-digest] idempotency payload mismatch')
  })
})

describe('runWeeklyDigest: envelope recovery against the real provider request', () => {
  // The REAL sendEmail, a mocked fetch: the complete request (URL, headers incl. Idempotency-Key, JSON body) is compared.
  async function realSend() {
    vi.resetModules()
    vi.doMock('server-only', () => ({}))
    vi.doMock('@/lib/notifications/email-log', () => ({ logEmailSend: vi.fn() }))
    vi.doMock('@/lib/notifications/email-pause', () => ({ isEmailGloballyPaused: async () => false }))
    vi.doMock('@/lib/notifications/registry', () => ({ getNotificationMeta: vi.fn(), getRegisteredSeverity: async () => null }))
    vi.doMock('@/lib/notifications/resend-limiter', () => ({ fetchResendWithRetry: (u: string, i: unknown) => fetch(u, i as never) }))
    const mod = await vi.importActual<typeof import('@/lib/notifications/email')>('@/lib/notifications/email')
    sendMock.mockImplementation((a: Parameters<typeof mod.sendEmail>[0]) => mod.sendEmail(a))
  }
  beforeEach(async () => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
    vi.stubEnv('RESEND_API_KEY', 'k')
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ id: 'm' }) })))
    await realSend()
  })
  afterEach(() => { vi.unstubAllGlobals(); vi.doUnmock('@/lib/notifications/email-log') })
  const requests = () => (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => ({ url: c[0], init: c[1] }))

  async function acceptedButStampLost(db: FakeDb) {
    resolveAudienceMock.mockResolvedValue([U1])
    const realFrom = db.from.bind(db)
    db.from = (t: string) => {
      const q = realFrom(t)
      if (t === 'deployment_stat_digest_sends') {
        const upd = q.update.bind(q)
        q.update = (p) => {
          if ((p as Record<string, unknown>).sent_at) db.failNext(t, 'update', { code: 'XX000', message: 'x' })
          return upd(p)
        }
      }
      return q
    }
    await run(db) // 08:00: Resend accepts, the stamp is lost, the claim is released
    db.from = realFrom
  }

  it('the profile email changes before 12:00: the retry request is byte-identical (frozen to)', async () => {
    const db = makeDb()
    await acceptedButStampLost(db)
    db.rows('profiles').find((p) => p.id === U1)!.email = 'moved@example.test'
    await run(db, AT_1200)
    const [a, b] = requests()
    expect(requests()).toHaveLength(2)
    expect(b).toEqual(a)
    expect(a.init.headers['Idempotency-Key']).toBe(digestIdempotencyKey(WEEK.weekStart, 'owner', U1))
    expect(JSON.parse(a.init.body).to).toBe('one@example.test')
  })

  it('RESEND_FROM_EMAIL changes between runs: the retry request is byte-identical (frozen from)', async () => {
    const db = makeDb()
    await acceptedButStampLost(db)
    vi.stubEnv('RESEND_FROM_EMAIL', 'other@eaglewatch.test')
    await run(db, AT_1200)
    const [a, b] = requests()
    expect(b).toEqual(a)
    expect(JSON.parse(a.init.body).from).toBe('digest@eaglewatch.test')
  })

  it('deactivated or opted out before 12:00: skipped_reason is set and NO request is made', async () => {
    for (const [mutate, reason] of [
      [(db: FakeDb) => { db.rows('profiles').find((p) => p.id === U1)!.status = 'inactive' }, 'inactive'],
      [(db: FakeDb) => { db.rows('user_notification_preferences').push({ user_id: U1, channel_email: true, prefs: { [DIGEST_KIND]: false } }) }, 'opted_out'],
    ] as const) {
      ;(fetch as unknown as ReturnType<typeof vi.fn>).mockClear()
      const db = makeDb()
      await acceptedButStampLost(db)
      expect(requests()).toHaveLength(1)
      mutate(db)
      const r = await run(db, AT_1200)
      expect(requests(), reason).toHaveLength(1)
      expect(sendsRow(db, U1), reason).toMatchObject({ skipped_reason: reason, sent_at: null })
      expect(r.sent).toBe(0)
    }
  })
})

describe('runWeeklyDigest: eligibility (Review Focus 5)', () => {
  it('inactive, channel_email false, opted out and no address are each skipped and counted; no sends row for them', async () => {
    const profiles = [
      { id: U1, email: 'one@example.test', status: 'active' },
      { id: U2, email: 'two@example.test', status: 'inactive' },
      { id: U3, email: null, status: 'active' },
      { id: 'u4', email: 'four@example.test', status: 'active' },
      { id: 'u5', email: 'five@example.test', status: 'active' },
    ]
    const prefs = [
      { user_id: 'u4', channel_email: false, prefs: {} },
      { user_id: 'u5', channel_email: true, prefs: { [DIGEST_KIND]: false } },
    ]
    resolveAudienceMock.mockResolvedValue([U1, U2, U3, 'u4', 'u5', 'ghost'])
    const db = makeDb({ profiles, prefs })
    const r = await run(db)
    expect(r).toMatchObject({ sent: 1, inactive: 2, noAddress: 1, optedOut: 2 }) // ghost (no profile) = inactive; channel_off counts as opted out
    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(db.rows('deployment_stat_digest_sends')).toHaveLength(1)
  })

  it('a mandatory kind ignores the per-kind opt-out', async () => {
    const db = makeDb({ registry: { mandatory: true }, prefs: [{ user_id: U1, channel_email: true, prefs: { [DIGEST_KIND]: false } }] })
    expect((await run(db)).sent).toBe(2)
  })

  it('an eligibility (profiles) read error throws', async () => {
    const db = makeDb()
    db.failNext('profiles', 'select', { code: 'XX000', message: 'x' })
    await expect(run(db)).rejects.toThrow()
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('R1-B1: a preferences read error is NOT "nobody opted out": no send, no claim, no skip stamp, degraded; the 12:00 run sends once', async () => {
    // U1 saved channel_email = false: a failed read must never turn that into a delivery.
    const db = makeDb({ prefs: [{ user_id: U1, channel_email: false, prefs: {} }] })
    db.failNext('user_notification_preferences', 'select', { code: 'XX000', message: 'x' })
    const early = await run(db)
    expect(early).toMatchObject({ sent: 0, degraded: true })
    expect(early.degraded_detail).toContain('preferences unavailable')
    expect(sendMock).not.toHaveBeenCalled()
    expect(db.rows('deployment_stat_digest_sends')).toHaveLength(0) // no claim, and so no permanent skipped_reason stamp either
    expect(db.rows('deployment_stat_digest_weeks')).toHaveLength(6) // the week itself is still frozen

    const late = await run(db, AT_1200) // the read works again
    expect(late.sent).toBe(1) // U2 only: U1's opt-out is honoured once it can be read
    expect(late.optedOut).toBe(1)
    expect(sendMock).toHaveBeenCalledTimes(1)
    expect(sendMock.mock.calls[0][0]).toMatchObject({ to: 'two@example.test' })
    expect(sendsRow(db, U1)?.skipped_reason ?? null).toBeNull()
    const again = await run(db, AT_1200)
    expect(again.sent).toBe(0)
    expect(sendMock).toHaveBeenCalledTimes(1)
  })

  it('R2-F1: the deferred-recipient detail promises a retry only on the 08:00 run; on the 12:00 run it says a manual re-run is needed', async () => {
    const early = makeDb({ prefs: [{ user_id: U1, channel_email: true, prefs: {} }] })
    early.failNext('user_notification_preferences', 'select', { code: 'XX000', message: 'x' })
    expect((await run(early)).degraded_detail).toContain('not emailed this run (retried next run)')

    const late = makeDb({ prefs: [{ user_id: U1, channel_email: true, prefs: {} }] })
    late.failNext('user_notification_preferences', 'select', { code: 'XX000', message: 'x' })
    const r = await run(late, AT_1200)
    expect(r.degraded_detail).toContain('not emailed this week (no later run; re-run manually today, Monday PHT, or they are missed this week)')
    expect(r.degraded_detail).not.toContain('retried next run')
  })

  it('R1-B1: recipients who are inactive or have no address are still skipped when preferences are unreadable (profile facts, not prefs)', async () => {
    const profiles = [
      { id: U1, email: 'one@example.test', status: 'active' },
      { id: U2, email: 'two@example.test', status: 'inactive' },
      { id: U3, email: null, status: 'active' },
    ]
    resolveAudienceMock.mockResolvedValue([U1, U2, U3])
    const db = makeDb({ profiles })
    db.failNext('user_notification_preferences', 'select', { code: 'XX000', message: 'x' })
    const r = await run(db)
    expect(r).toMatchObject({ sent: 0, inactive: 1, noAddress: 1, degraded: true })
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('Fable #4: an empty owner audience is degraded, nothing is sent', async () => {
    resolveAudienceMock.mockResolvedValue([])
    const r = await run(makeDb())
    expect(r).toMatchObject({ sent: 0, degraded: true })
    expect(r.degraded_detail).toBe('owner audience resolved empty')
  })
})

describe('runWeeklyDigest: degraded on the 12:00 run', () => {
  it('Fable #8: failed > 0 is degraded at any hour', async () => {
    sendMock.mockResolvedValue({ ok: false, error: 'Resend 500: x' })
    expect(await run(makeDb())).toMatchObject({ failed: 2, degraded: true })
  })
})

describe('claimDigestSend', () => {
  const args = (over: Partial<Parameters<typeof claimDigestSend>[1]> = {}) => ({
    weekStart: WEEK.weekStart, scope: 'owner' as const, recipientId: U1, toEmail: 'one@example.test', fromEmail: 'digest@eaglewatch.test',
    now: AT_0800, ...over,
  })
  async function seeded() {
    const db = makeDb()
    await ensureDigestWeek(db as never, WEEK, 'owner', AT_0800)
    return db
  }

  it('a fresh claim inserts with ignoreDuplicates and returns the CURRENT envelope', async () => {
    const db = await seeded()
    const c = await claimDigestSend(db as never, args())
    expect(c).toMatchObject({ status: 'claimed', toEmail: 'one@example.test', fromEmail: 'digest@eaglewatch.test', reclaimed: false })
    expect(sendsRow(db, U1)).toMatchObject({ claimed_at: AT_0800.toISOString(), sent_at: null })
  })

  it('an already-sent row, a skipped row and a live claim come back as such', async () => {
    const db = await seeded()
    const base = { week_start: WEEK.weekStart, scope: 'owner', to_email: 'x@example.test', from_email: 'f@example.test' }
    db.rows('deployment_stat_digest_sends').push(
      { ...base, recipient_id: U1, claim_token: null, claimed_at: null, sent_at: AT_0800.toISOString(), skipped_reason: null },
      { ...base, recipient_id: U2, claim_token: null, claimed_at: null, sent_at: null, skipped_reason: 'opted_out' },
      { ...base, recipient_id: U3, claim_token: 'live', claimed_at: AT_1200.toISOString(), sent_at: null, skipped_reason: null },
    )
    expect(await claimDigestSend(db as never, args({ recipientId: U1, now: AT_1200 }))).toEqual({ status: 'already_sent' })
    expect(await claimDigestSend(db as never, args({ recipientId: U2, now: AT_1200 }))).toEqual({ status: 'skipped', reason: 'opted_out' })
    expect(await claimDigestSend(db as never, args({ recipientId: U3, now: AT_1200 }))).toEqual({ status: 'in_flight' })
  })

  it('a database error is { status: "error" }, never a send', async () => {
    const db = await seeded()
    db.failNext('deployment_stat_digest_sends', 'upsert', { code: 'XX000', message: 'x' })
    expect(await claimDigestSend(db as never, args())).toEqual({ status: 'error' })
  })
})

// ── Department scopes (Task 10: P15, P16) ────────────────────────────────────

describe('runWeeklyDigest: department scopes', () => {
  const HR = '00000000-0000-4000-8000-0000000000a1' // HR manager
  const HRACC = '00000000-0000-4000-8000-0000000000a2' // HR + Accounting manager
  const SUPER = '00000000-0000-4000-8000-0000000000a3' // super admin who is also an HR manager
  const MAT = '00000000-0000-4000-8000-0000000000a4' // manages a department with no KPI scope
  const profile = (id: string, over: Record<string, unknown> = {}) =>
    ({ id, email: `${id.slice(-2)}@example.test`, status: 'active', manager_classifications: [], ...over })
  const PROFILES = [
    profile(HR, { manager_classifications: ['hr'] }),
    profile(HRACC, { manager_classifications: ['hr', 'accounting'] }),
    profile(SUPER, { manager_classifications: ['hr'] }),
    profile(MAT, { manager_classifications: ['materials'] }),
  ]
  /** owner audience = the super admin; department audience = every manager (the SUPER one included, as department_manager_global resolves). */
  const useAudiences = (owner: string[], dept: string[]) =>
    resolveAudienceMock.mockImplementation(async (plan: { roles: string[] }) => (plan.roles.includes('super_admin') ? owner : dept))
  const sentTo = () => sendMock.mock.calls.map((c) => `${c[0].log.resourceId.split(':')[1]}:${c[0].to}`).sort()
  const scopeSends = (db: FakeDb, scope: string) => db.rows('deployment_stat_digest_sends').filter((r) => r.scope === scope)

  beforeEach(() => { useAudiences([SUPER], [HR, HRACC, SUPER, MAT]) })

  it('an HR manager gets one hr email; an HR + Accounting manager gets two; a manager outside the five scopes gets none', async () => {
    const db = makeDb({ dept: {}, profiles: PROFILES })
    const r = await run(db)
    expect(sentTo()).toEqual([
      `accounting:${profile(HRACC).email}`, `hr:${profile(HR).email}`, `hr:${profile(HRACC).email}`, `owner:${profile(SUPER).email}`,
    ].sort())
    expect(r).toMatchObject({ sent: 4, failed: 0 })
    const c = sendMock.mock.calls.map((x) => x[0]).find((x) => x.log.resourceId.endsWith(':hr') && x.to === profile(HR).email)
    const hrRow = db.rows('deployment_stat_digest_weeks').find((x) => x.scope === 'hr')!
    expect(c).toMatchObject({ subject: hrRow.subject, html: hrRow.html, log: { source: 'admin', kind: DEPARTMENT_DIGEST_KIND, resourceId: `${WEEK.weekStart}:hr` } })
    expect(c.idempotencyKey).toBe(digestIdempotencyKey(WEEK.weekStart, 'hr', HR))
    expect(sendMock.mock.calls.map((x) => x[0]).find((x) => x.to === profile(SUPER).email)!.log.kind).toBe(DIGEST_KIND)
  })

  it('a class_manager audience (Settings > Notifications): a plain admin (no department_manager role) classified Deployment Manager gets the deployment email, and no other scope', async () => {
    const DEP = '00000000-0000-4000-8000-0000000000b1'
    const db = makeDb({
      dept: { audience: [{ t: 'class_manager', c: 'deployment' }] },
      profiles: [profile(SUPER, { roles: ['admin', 'super_admin'] }), profile(DEP, { roles: ['admin'], manager_classifications: ['deployment'] }), profile(HR, { roles: ['admin'], manager_classifications: ['hr'] })],
    })
    // The real planAudience folds the registry audience; the resolver stand-in matches on the folded plan like the profiles query would.
    resolveAudienceMock.mockImplementation(async (plan: { roles: string[]; managerClassifications: string[] }) =>
      plan.roles.includes('super_admin') ? [SUPER] : plan.managerClassifications.includes('deployment') ? [DEP] : [])
    await run(db)
    const deptPlan = resolveAudienceMock.mock.calls.map((c) => c[0] as { roles: string[]; managerClassifications: string[] }).find((p) => !p.roles.includes('super_admin'))
    expect(deptPlan).toMatchObject({ roles: [], managerClassifications: ['deployment'] })
    expect(sentTo()).toEqual([`deployment:${profile(DEP).email}`, `owner:${profile(SUPER).email}`].sort())
    expect(sendMock.mock.calls.map((x) => x[0]).find((x) => x.to === profile(DEP).email)!.log.kind).toBe(DEPARTMENT_DIGEST_KIND)
    expect(db.rows('deployment_stat_digest_sends').filter((r) => r.recipient_id === DEP).map((r) => r.scope)).toEqual(['deployment'])
  })

  it('a super admin who is also an HR manager gets ONLY the owner email', async () => {
    const db = makeDb({ dept: {}, profiles: PROFILES })
    await run(db)
    expect(scopeSends(db, 'owner').map((x) => x.recipient_id)).toEqual([SUPER])
    expect(scopeSends(db, 'hr').map((x) => x.recipient_id).sort()).toEqual([HR, HRACC].sort())
  })

  it('Fable P3: a super admin the owner kind will NOT email (opted out) still gets the department email', async () => {
    const db = makeDb({ dept: {}, profiles: PROFILES, prefs: [{ user_id: SUPER, channel_email: true, prefs: { [DIGEST_KIND]: false } }] })
    const r = await run(db)
    expect(scopeSends(db, 'owner')).toHaveLength(0)
    expect(scopeSends(db, 'hr').map((x) => x.recipient_id).sort()).toEqual([HR, HRACC, SUPER].sort())
    expect(r.optedOut).toBe(1)
  })

  it('Fable P3: with the owner kind disabled, a super admin manager gets the department email (nobody is excluded)', async () => {
    const db = makeDb({ registry: { enabled: false }, dept: {}, profiles: PROFILES })
    await run(db)
    expect(scopeSends(db, 'owner')).toHaveLength(0)
    expect(scopeSends(db, 'hr').map((x) => x.recipient_id).sort()).toEqual([HR, HRACC, SUPER].sort())
  })

  it('the department kind disabled (or absent): the owner email still goes, no department send, the week is still frozen', async () => {
    for (const dept of [undefined, { enabled: false }, { channels: ['in_app'] }, { email_digest_cadence: 'off' }]) {
      sendMock.mockClear()
      const db = makeDb({ dept, profiles: PROFILES })
      const r = await run(db)
      expect(sentTo(), JSON.stringify(dept)).toEqual([`owner:${profile(SUPER).email}`])
      expect(Object.keys(r.byScope ?? {})).toEqual(['owner'])
      expect(r.skipped).toBeUndefined()
      expect(r.kindSkipped).toMatchObject({ department: expect.any(String) })
      expect(db.rows('deployment_stat_digest_weeks')).toHaveLength(6)
    }
  })

  it('the owner kind disabled: department emails still go, and the week is frozen by the department run', async () => {
    const db = makeDb({ registry: { enabled: false }, dept: {}, profiles: PROFILES })
    const r = await run(db)
    expect(sentTo().filter((x) => x.startsWith('owner:'))).toEqual([])
    expect(r).toMatchObject({ sent: 4, built: true, kindSkipped: { owner: 'disabled' } })
    expect(r.skipped).toBeUndefined()
    expect(db.rows('deployment_stat_digest_weeks')).toHaveLength(6)
    expect(Object.keys(r.byScope!).sort()).toEqual(['accounting', 'deployment', 'discipline', 'hr', 'operations'])
  })

  it('both kinds off: the run is skipped with the owner kind reason and freezes nothing', async () => {
    const db = makeDb({ registry: { enabled: false }, dept: { enabled: false }, profiles: PROFILES })
    expect(await run(db)).toMatchObject({ skipped: true, reason: 'disabled' })
    expect(db.rows('deployment_stat_digest_weeks')).toHaveLength(0)
  })

  it('a scope with no recipient is still frozen (same built_at as the owner row) and sends nothing', async () => {
    const db = makeDb({ dept: {}, profiles: PROFILES })
    await run(db)
    const rows = db.rows('deployment_stat_digest_weeks')
    expect(new Set(rows.map((x) => x.built_at)).size).toBe(1)
    expect(scopeSends(db, 'operations')).toHaveLength(0)
  })

  it('byScope reports each scope and the top-level counters are the sums', async () => {
    const db = makeDb({ dept: {}, profiles: PROFILES })
    const r = await run(db)
    expect(r.byScope).toEqual({
      owner: { built: true, sent: 1, alreadySent: 0, failed: 0, paused: 0 },
      hr: { built: true, sent: 2, alreadySent: 0, failed: 0, paused: 0 },
      accounting: { built: true, sent: 1, alreadySent: 0, failed: 0, paused: 0 },
      deployment: { built: true, sent: 0, alreadySent: 0, failed: 0, paused: 0 },
      discipline: { built: true, sent: 0, alreadySent: 0, failed: 0, paused: 0 },
      operations: { built: true, sent: 0, alreadySent: 0, failed: 0, paused: 0 },
    })
    const sum = (k: 'sent' | 'alreadySent' | 'failed' | 'paused') => Object.values(r.byScope!).reduce((n, v) => n + v[k], 0)
    expect(r).toMatchObject({ sent: sum('sent'), alreadySent: sum('alreadySent'), failed: sum('failed'), paused: sum('paused') })
  })

  it('retry per scope: hr sent and accounting failed, the second run sends only accounting and does not rebuild', async () => {
    const db = makeDb({ dept: {}, profiles: PROFILES })
    sendMock.mockImplementation(async (a: { log: { resourceId: string } }) =>
      (a.log.resourceId.endsWith(':accounting') ? { ok: false, error: 'Resend 500: x' } : { ok: true }))
    const first = await run(db)
    expect(first).toMatchObject({ sent: 3, failed: 1, degraded: true })
    expect(first.byScope!.accounting).toMatchObject({ sent: 0, failed: 1 })
    sendMock.mockReset().mockResolvedValue({ ok: true })
    loadStatsMock.mockClear()
    const second = await run(db, AT_1200)
    expect(sentTo()).toEqual([`accounting:${profile(HRACC).email}`])
    expect(second).toMatchObject({ sent: 1, alreadySent: 3, failed: 0, built: false })
    expect(second.byScope!.hr).toMatchObject({ built: false, sent: 0, alreadySent: 2 })
    expect(loadStatsMock).not.toHaveBeenCalled()
  })

  it('send-now on a Thursday for a scope with no Monday recipient returns the Monday-frozen row, not a rebuild', async () => {
    const db = makeDb({ dept: {}, profiles: PROFILES })
    await run(db)
    const monday = db.rows('deployment_stat_digest_weeks').find((x) => x.scope === 'operations')!
    loadStatsMock.mockClear()
    vi.mocked(buildWeeklyDigest).mockClear()
    const r = await ensureDigestWeek(db as never, WEEK, 'operations', new Date('2026-11-19T02:00:00Z'))
    expect(r).toMatchObject({ built: false, row: { built_at: monday.built_at, html: monday.html } })
    expect(loadStatsMock).not.toHaveBeenCalled()
    expect(buildWeeklyDigest).not.toHaveBeenCalled()
  })

  it('eligibility and opt-out follow the department kind: its own mandatory flag, its own pref key, the owner pref does not apply', async () => {
    const prefs = [
      { user_id: HR, channel_email: true, prefs: { [DEPARTMENT_DIGEST_KIND]: false } },
      { user_id: HRACC, channel_email: true, prefs: { [DIGEST_KIND]: false } }, // the OWNER kind pref: irrelevant to a department email
    ]
    const db = makeDb({ dept: {}, profiles: PROFILES, prefs })
    const r = await run(db)
    expect(scopeSends(db, 'hr').map((x) => x.recipient_id)).toEqual([HRACC])
    expect(scopeSends(db, 'accounting').map((x) => x.recipient_id)).toEqual([HRACC])
    expect(r.optedOut).toBe(1)
    // mandatory department kind ignores the pref
    const db2 = makeDb({ dept: { mandatory: true }, profiles: PROFILES, prefs })
    sendMock.mockClear()
    await run(db2)
    expect(scopeSends(db2, 'hr').map((x) => x.recipient_id).sort()).toEqual([HR, HRACC].sort())
  })

  it('a department manager who is inactive, without an address, or off email is skipped and counted, and gets no sends row', async () => {
    const profiles = [
      profile(HR, { manager_classifications: ['hr'], status: 'inactive' }),
      profile(HRACC, { manager_classifications: ['hr'], email: null }),
      profile(SUPER, { manager_classifications: ['hr'] }),
    ]
    useAudiences([], [HR, HRACC, SUPER])
    const db = makeDb({ dept: {}, profiles, prefs: [{ user_id: SUPER, channel_email: false, prefs: {} }] })
    const r = await run(db)
    expect(r).toMatchObject({ sent: 0, inactive: 1, noAddress: 1, optedOut: 1 })
    expect(db.rows('deployment_stat_digest_sends')).toHaveLength(0)
  })
})

// ── Personal opt-out: the semantics of an ABSENT preference ─────────────────
// Mirrors ci-ops-digest (app/api/cron/ci-ops-digest/route.ts `mayReceive`) and fanOutNotifications for an OPTIONAL kind: ONLY an explicit
// `prefs[kind] === false` opts out. A missing row, a missing key and `true` all mean "on".

describe('runWeeklyDigest: personal opt-out for both kinds (absent pref = opted IN, as ci-ops-digest)', () => {
  const SA1 = '00000000-0000-4000-8000-0000000000b1'
  const DM1 = '00000000-0000-4000-8000-0000000000b2'
  const profiles = [
    { id: SA1, email: 'sa1@example.test', status: 'active', manager_classifications: [] },
    { id: DM1, email: 'dm1@example.test', status: 'active', manager_classifications: ['hr'] },
  ]
  beforeEach(() => {
    resolveAudienceMock.mockImplementation(async (plan: { roles: string[] }) => (plan.roles.includes('super_admin') ? [SA1] : [DM1]))
  })

  it.each([
    ['no preferences row at all', [], true],
    ['a row without the key', [{ prefs: {} }], true],
    ['a row with a null prefs object', [{ prefs: null }], true],
    ['the key true', [{ prefs: { a: true } }], true],
    ['the key false', [{ prefs: { a: false } }], false],
    ['an unrelated kind false', [{ prefs: { 'sa_payroll.period_digest': false } }], true],
  ] as const)('owner kind, super admin with %s: sent = %s', async (_n, rows, sends) => {
    const prefs = rows.map((r) => ({ user_id: SA1, channel_email: true, prefs: r.prefs && 'a' in r.prefs ? { [DIGEST_KIND]: r.prefs.a } : r.prefs }))
    const db = makeDb({ dept: {}, profiles, prefs })
    const r = await run(db)
    expect(sentTo(sendMock, 'owner')).toEqual(sends ? ['sa1@example.test'] : [])
    expect(r.optedOut).toBe(sends ? 0 : 1)
  })

  it.each([
    ['no preferences row at all', [], true],
    ['a row without the key', [{ prefs: {} }], true],
    ['the key true', [{ prefs: { a: true } }], true],
    ['the key false', [{ prefs: { a: false } }], false],
  ] as const)('department kind, manager with %s: sent = %s', async (_n, rows, sends) => {
    const prefs = rows.map((r) => ({ user_id: DM1, channel_email: true, prefs: r.prefs && 'a' in r.prefs ? { [DEPARTMENT_DIGEST_KIND]: r.prefs.a } : r.prefs }))
    const db = makeDb({ dept: {}, profiles, prefs })
    const r = await run(db)
    expect(sentTo(sendMock, 'hr')).toEqual(sends ? ['dm1@example.test'] : [])
    expect(r.optedOut).toBe(sends ? 0 : 1)
  })

  it('opting out of one kind leaves the other kind on', async () => {
    const both = { id: SA1, email: 'sa1@example.test', status: 'active', manager_classifications: ['hr'] }
    resolveAudienceMock.mockResolvedValue([SA1])
    const db = makeDb({ dept: {}, profiles: [both], prefs: [{ user_id: SA1, channel_email: true, prefs: { [DIGEST_KIND]: false } }] })
    await run(db)
    expect(sentTo(sendMock, 'owner')).toEqual([])
    expect(sentTo(sendMock, 'hr')).toEqual(['sa1@example.test'])
  })
})

function sentTo(m: typeof sendMock, scope: string): string[] {
  return m.mock.calls.map((c) => c[0]).filter((c) => c.log.resourceId.endsWith(`:${scope}`)).map((c) => c.to as string).sort()
}

// ── First-Monday PDF attachment (Task 11, P17) ──
// Monday 7 Dec 2026 is the first Monday of December: it emails 30 Nov-6 Dec and carries NOVEMBER's report.
describe('first-Monday PDF attachment', () => {
  const FIRST_MONDAY = digestWeek('2026-12-07')!
  const FM_0800 = new Date('2026-12-07T00:00:00Z')
  const FM_1200 = new Date('2026-12-07T04:00:00Z')
  const ATT = 'deployment_stat_digest_attachments'
  const decisionRow = (over: Record<string, unknown> = {}) => ({
    week_start: FIRST_MONDAY.weekStart, month: '2026-11', status: 'attached', failure_reason: null,
    filename: 'deployment-statistics-2026-11.pdf', pdf: `\\x${PDF_BYTES.toString('hex')}`, sha256: 'abc', ...over,
  })
  function firstMondayDb(): FakeDb {
    const db = makeDb({ computedAt: null })
    db.rows('deployment_stat_import_state').push({ day: FIRST_MONDAY.weekEnd, computed_at: '2026-12-06T17:00:00Z' })
    return db
  }
  const attachmentsOf = (): unknown[] => sendMock.mock.calls.map((c) => (c[0] as { attachments?: unknown }).attachments)

  it('every send gets the attachment, the note says so, and the scope rows carry the status', async () => {
    const db = firstMondayDb()
    const r = await run(db, FM_0800)
    expect(r).toMatchObject({ sent: 2, built: true })
    expect(r.degraded).toBeUndefined()
    expect(buildPdfMock).toHaveBeenCalledTimes(1)
    expect(attachmentsOf()).toEqual(Array(2).fill([{ filename: 'deployment-statistics-2026-11.pdf', content: PDF_BYTES.toString('base64') }]))
    for (const row of db.rows('deployment_stat_digest_weeks')) {
      expect(row.attachment).toBe('attached')
      expect(row.html).toContain('The November 2026 report is attached (PDF).')
    }
    expect(db.rows(ATT)).toHaveLength(1)
    // read once per run, not per recipient
    expect(db.log.filter((l) => l.table === ATT && l.op === 'select')).toHaveLength(3) // freeze: read + re-read after the insert; send step: ONE read for all recipients
  })

  it('the 12:00 run reuses the stored decision: render not called, same bytes attached', async () => {
    const db = firstMondayDb()
    sendMock.mockResolvedValue({ ok: false, error: 'resend down' })
    expect(await run(db, FM_0800)).toMatchObject({ sent: 0, failed: 2 })
    buildPdfMock.mockClear()
    sendMock.mockReset()
    sendMock.mockResolvedValue({ ok: true })
    expect(await run(db, FM_1200)).toMatchObject({ sent: 2, built: false })
    expect(buildPdfMock).not.toHaveBeenCalled()
    expect(attachmentsOf()).toEqual(Array(2).fill([{ filename: 'deployment-statistics-2026-11.pdf', content: PDF_BYTES.toString('base64') }]))
  })

  it('a render failure sends WITHOUT the attachment, says so in the HTML, and degrades the run', async () => {
    const db = firstMondayDb()
    buildPdfMock.mockRejectedValue(new Error('boom'))
    const r = await run(db, FM_0800)
    expect(r).toMatchObject({ sent: 2, degraded: true })
    expect(r.degraded_detail).toContain('monthly PDF could not be attached')
    expect(attachmentsOf()).toEqual([undefined, undefined])
    expect(db.rows(ATT)[0]).toMatchObject({ status: 'failed', failure_reason: 'render' })
    for (const row of db.rows('deployment_stat_digest_weeks')) {
      expect(row.attachment).toBe('failed')
      expect(row.html).toContain('The monthly PDF could not be attached; download it from the statistics page.')
    }
  })

  it('failure at 08:00 then 12:00 with a working renderer: no render, still no attachment, note unchanged', async () => {
    const db = firstMondayDb()
    buildPdfMock.mockRejectedValueOnce(new Error('boom'))
    sendMock.mockResolvedValue({ ok: false, error: 'resend down' })
    await run(db, FM_0800)
    const htmlBefore = db.rows('deployment_stat_digest_weeks').map((r) => r.html)
    buildPdfMock.mockClear()
    sendMock.mockReset()
    sendMock.mockResolvedValue({ ok: true })
    expect(await run(db, FM_1200)).toMatchObject({ sent: 2 })
    expect(buildPdfMock).not.toHaveBeenCalled()
    expect(attachmentsOf()).toEqual([undefined, undefined])
    expect(db.rows('deployment_stat_digest_weeks').map((r) => r.html)).toEqual(htmlBefore)
  })

  it('a scope first frozen at 12:00 gets the 08:00 decision (no render, the stored bytes)', async () => {
    const db = firstMondayDb()
    db.rows(ATT).push(decisionRow()) // decided earlier (e.g. by a send-now); no scope row frozen yet
    expect(await run(db, FM_1200)).toMatchObject({ sent: 2, built: true })
    expect(buildPdfMock).not.toHaveBeenCalled()
    expect(db.rows('deployment_stat_digest_weeks').every((r) => r.attachment === 'attached')).toBe(true)
    expect(attachmentsOf()[0]).toEqual([{ filename: 'deployment-statistics-2026-11.pdf', content: PDF_BYTES.toString('base64') }])
  })

  it('a decision read error freezes no scope and degrades the run (no throw, nothing sent); 12:00 recovers', async () => {
    const db = firstMondayDb()
    db.failNext(ATT, 'select', { code: 'XX000', message: 'boom' })
    const r = await run(db, FM_0800)
    expect(r).toMatchObject({ skipped: true, degraded: true, sent: 0 })
    expect(r.degraded_detail).toContain('PDF')
    expect(db.rows('deployment_stat_digest_weeks')).toHaveLength(0)
    expect(sendMock).not.toHaveBeenCalled()
    expect(await run(db, FM_1200)).toMatchObject({ sent: 2, built: true })
  })

  it('the missing attachments table is schema_missing (the code deploys before the migration)', async () => {
    const db = firstMondayDb()
    db.failNext(ATT, 'select', { code: 'PGRST205', message: 'no table' })
    expect(await run(db, FM_0800)).toMatchObject({ skipped: true, reason: 'schema_missing' })
    expect(db.rows('deployment_stat_digest_weeks')).toHaveLength(0)
  })

  it('a scope that promises the PDF is not sent when the stored bytes cannot be read at send time (nothing claimed; retried)', async () => {
    const db = firstMondayDb()
    sendMock.mockResolvedValue({ ok: false, error: 'resend down' })
    await run(db, FM_0800)
    sendMock.mockReset()
    sendMock.mockResolvedValue({ ok: true })
    db.rows('deployment_stat_digest_sends').length = 0
    db.failNext(ATT, 'select', { code: 'XX000', message: 'boom' })
    const r = await run(db, FM_1200)
    expect(sendMock).not.toHaveBeenCalled()
    expect(r).toMatchObject({ sent: 0, degraded: true })
    expect(r.degraded_detail).toContain('PDF attachment unavailable')
    expect(db.rows('deployment_stat_digest_sends')).toHaveLength(0)
  })

  it('an ordinary Monday never touches the attachments table and sends no attachment', async () => {
    const db = makeDb()
    expect(await run(db)).toMatchObject({ sent: 2 })
    expect(db.log.some((l) => l.table === ATT)).toBe(false)
    expect(attachmentsOf()).toEqual([undefined, undefined])
  })

  it('ensureDigestWeek (send-now) on a Wednesday freezes the send Monday\'s decision; the cron reuses it', async () => {
    const db = firstMondayDb()
    const r = await ensureDigestWeek(db as never, FIRST_MONDAY, 'owner', new Date('2026-12-02T03:00:00Z'))
    expect(r).toMatchObject({ built: true, row: { attachment: 'attached' } })
    expect(buildPdfMock).toHaveBeenCalledWith(expect.objectContaining({ month: '2026-11', today: '2026-12-07' }))
    buildPdfMock.mockClear()
    expect(await run(db, FM_0800)).toMatchObject({ sent: 2, built: false })
    expect(buildPdfMock).not.toHaveBeenCalled()
  })
})
