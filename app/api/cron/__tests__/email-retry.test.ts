import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The email-retry cron (#2288): how one run treats each queued row. The queue is an in-memory fake that honours the filters the route uses.

type Row = Record<string, unknown> & { id: number; attempts: number; next_attempt_at: string; expires_at: string; created_at: string }
const h = vi.hoisted(() => ({
  sendEmail: vi.fn(), rows: [] as unknown[], profiles: [] as Record<string, unknown>[], prefs: [] as Record<string, unknown>[], settings: [] as Record<string, unknown>[], settingsError: false, noDeliveredColumn: false,
  meta: vi.fn(), audience: vi.fn(), envRecipients: vi.fn(), supIds: vi.fn(), resolve: vi.fn(),
}))
const rows = () => h.rows as Row[]

vi.mock('server-only', () => ({}))
vi.mock('@/lib/cron-health/with-cron-health', () => ({ withCronHealth: (_cron: unknown, handler: (sb: unknown, req: Request) => unknown) => () => handler(fakeSb(), new Request('http://x.test')) }))
vi.mock('@/lib/cron-health/registry', () => ({ emailRetry: { key: 'email-retry' } }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: h.sendEmail }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMetaStrict: h.meta }))
vi.mock('@/lib/notifications/email-recipients', () => ({ audienceEmailsForKind: h.audience }))
vi.mock('@/lib/website-leads/recipients', () => ({
  recipientsFor: h.envRecipients,
  LeadRecipientsConfigError: class LeadRecipientsConfigError extends Error {},
}))
vi.mock('@/lib/notifications/resolve-audience', async (orig) => ({ ...(await orig<object>()), detachmentSupervisorUserIds: h.supIds, resolveAudience: h.resolve }))

function fakeSb() {
  return {
    from: (table: string) => {
      const source = (): Record<string, unknown>[] => table === 'profiles' ? h.profiles : table === 'user_notification_preferences' ? h.prefs : table === 'app_settings' ? h.settings : rows()
      type Filter = (r: Row) => boolean
      const filters: Filter[] = []
      let op: 'select' | 'delete' | 'update' = 'select'
      let patch: Record<string, unknown> = {}
      let limit = Infinity
      let usesDelivered = false
      const q = {
        select: (cols?: string) => { usesDelivered ||= /delivered_at/.test(cols ?? ''); return q },
        delete: () => { op = 'delete'; return q },
        update: (p: Record<string, unknown>) => { op = 'update'; patch = p; usesDelivered ||= 'delivered_at' in p; return q },
        eq: (c: string, v: unknown) => { filters.push((r) => r[c] === v); return q },
        is: (c: string, v: unknown) => { usesDelivered ||= c === 'delivered_at'; filters.push((r) => (r[c] ?? null) === v); return q },
        in: (c: string, vs: unknown[]) => { filters.push((r) => vs.includes(r[c])); return q },
        lt: (c: string, v: string) => { filters.push((r) => (r[c] as string) < v); return q },
        lte: (c: string, v: string) => { filters.push((r) => (r[c] as string) <= v); return q },
        gte: (c: string, v: number) => { filters.push((r) => (r[c] as number) >= v); return q },
        overlaps: (c: string, vs: string[]) => { filters.push((r) => ((r[c] as string[] | undefined) ?? []).some((x) => vs.includes(x))); return q },
        order: () => q,
        limit: (n: number) => { limit = n; return q },
        then: (res: (v: unknown) => unknown) => {
          // The migration adding email_retry_queue.delivered_at is not applied yet: any query that names the column fails like Postgres would.
          if (usesDelivered && h.noDeliveredColumn) return res({ data: null, error: { code: '42703', message: 'column email_retry_queue.delivered_at does not exist' } })
          const hit = (source() as Row[]).filter((r) => filters.every((f) => f(r))).slice(0, limit)
          if (op === 'delete') h.rows = rows().filter((r) => !hit.includes(r))
          if (op === 'update') for (const r of hit) Object.assign(r, patch)
          if (table === 'app_settings' && h.settingsError) return res({ data: null, error: { code: 'XX000' } })
          return res({ data: hit.map((r) => ({ ...r })), error: null })
        },
      }
      return q
    },
  }
}

import { GET } from '../email-retry/route'
import { LeadRecipientsConfigError } from '@/lib/website-leads/recipients'
import { contextualUserIds } from '@/lib/notifications/resolve-audience'
import type { AudiencePlan } from '@/lib/notifications/audience'

const MIN = 60_000
let nextId = 1
function queued(over: Partial<Row> = {}): Row {
  const now = Date.now()
  return {
    id: nextId++, to_email: 'b@x.ph', subject: 's', html: '<p>h</p>', from_email: null, reply_to: null, idempotency_key: 'k:b:1',
    source: 'admin', kind: 'x.kind', resource_type: null, resource_id: null, audience_context: { ctx: { detachmentId: null } }, attempts: 0, last_error: null,
    created_at: new Date(now - 20 * MIN).toISOString(), next_attempt_at: new Date(now - 5 * MIN).toISOString(), expires_at: new Date(now + 20 * 3_600_000).toISOString(),
    ...over,
  }
}
const supQueued = (ctx: Record<string, unknown> = { detachmentId: 'd-1' }) => queued({ source: 'supervisor', resource_type: 'detachments', resource_id: 'd-1', audience_context: ctx })
const run = async () => (GET as unknown as () => Promise<Record<string, unknown>>)()

beforeEach(() => {
  h.rows = []
  h.profiles = [{ id: 'u-b', email: 'b@x.ph', status: 'active', roles: ['super_admin'] }]
  h.prefs = []
  h.settings = []
  h.settingsError = false
  h.noDeliveredColumn = false
  vi.clearAllMocks()
  h.meta.mockResolvedValue({ enabled: true, mandatory: false, channels: ['in_app', 'email'], audience: [{ t: 'specific_users', ids: ['u-b'] }], route_via_registry: true })
  // A faithful stand-in for resolveAudience's role / named-user / contextual branches (the real one reads the database): the audience the notifier
  // would email, from the plan and the stored context.
  h.resolve.mockImplementation(async (plan: AudiencePlan, ctx: Record<string, string>) => h.profiles
    .filter((p) => p.status === 'active' && (
      ((p.roles as string[] | undefined) ?? []).some((r) => plan.roles.includes(r))
      || plan.specificUserIds.includes(p.id as string)
      || contextualUserIds(plan.contextual, ctx).includes(p.id as string)))
    .map((p) => p.id))
  h.audience.mockResolvedValue(null)
  h.envRecipients.mockReturnValue([])
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
  vi.stubEnv('RESEND_API_KEY', 're_test_synthetic')
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('email-retry cron', () => {
  // #3172: a delivered row is kept so a replay of the keyed notice finds it; it must never be sent a second time.
  it('an accepted retry stamps delivered_at (the row stays until expiry) and a later run does not send it again', async () => {
    h.rows = [queued()]
    h.sendEmail.mockResolvedValue({ ok: true })
    expect(await run()).toMatchObject({ sent: 1 })
    expect(rows()).toHaveLength(1)
    expect(rows()[0].delivered_at).toEqual(expect.any(String))
    rows()[0].next_attempt_at = new Date(Date.now() - MIN).toISOString()
    expect(await run()).toMatchObject({ sent: 0, total: 0 })
    expect(h.sendEmail).toHaveBeenCalledTimes(1)
  })
  it('delivered_at column not there yet (deploy before the migration): the worker still sends and deletes the row as before', async () => {
    h.noDeliveredColumn = true
    h.rows = [queued()]
    h.sendEmail.mockResolvedValue({ ok: true })
    expect(await run()).toMatchObject({ sent: 1, failed: 0 })
    expect(rows()).toEqual([])
  })
  // R4-S1: delivered rows are kept until expires_at as receipts; the expiry sweep must not report each one as an abandoned email.
  it('an expired delivered receipt is purged without counting as an abandoned email; an expired pending row still is', async () => {
    h.rows = [queued({ expires_at: new Date(Date.now() - MIN).toISOString(), delivered_at: new Date(Date.now() - 60 * MIN).toISOString() })]
    expect(await run()).toMatchObject({ expired: 0, skipped: true })
    expect(rows()).toEqual([])
    h.rows = [queued({ expires_at: new Date(Date.now() - MIN).toISOString() })]
    expect(await run()).toMatchObject({ expired: 1 })
  })
  it('delivered_at column not there yet: the expiry sweep still purges (it must not name the missing column unguarded)', async () => {
    h.noDeliveredColumn = true
    h.rows = [queued({ expires_at: new Date(Date.now() - MIN).toISOString() })]
    expect(await run()).toMatchObject({ expired: 1 })
    expect(rows()).toEqual([])
  })
  // #3165: a queued fire alert must not page after the job recovered.
  it('a cron-health copy is sent while its episode is the current one, and dropped once the job recovered or a newer episode began', async () => {
    h.sendEmail.mockResolvedValue({ ok: true })
    const mk = () => queued({ audience_context: { audienceOverride: [{ t: 'specific_users', ids: ['u-b'] }], audienceKey: 'cron.health.x.audience', episode: { state: 'failing', lastAlertAt: '2027-01-21T08:00:00.000Z' }, ctx: { detachmentId: null } } })
    h.settings = [{ key: 'cron.health.x.alert_state', value: 'failing' }, { key: 'cron.health.x.last_alert_at', value: '2027-01-21T08:00:00.000Z' }]
    h.rows = [mk()]
    expect(await run()).toMatchObject({ sent: 1 })
    h.settings = [{ key: 'cron.health.x.alert_state', value: 'ok' }, { key: 'cron.health.x.last_alert_at', value: '2027-01-21T09:00:00.000Z' }]
    h.rows = [mk()]
    expect(await run()).toMatchObject({ suppressed: 1, sent: 0 })
    h.settings = [{ key: 'cron.health.x.alert_state', value: 'failing' }, { key: 'cron.health.x.last_alert_at', value: '2027-01-21T10:00:00.000Z' }]
    h.rows = [mk()]
    expect(await run()).toMatchObject({ suppressed: 1, sent: 0 })
    expect(h.sendEmail).toHaveBeenCalledTimes(1)
  })
  // R4-B2: the watchdog queues the copy before it writes the episode stamp; if that write fails the stored stamp is OLDER than the copy's (or absent).
  // That is not a recovery: the job is still failing and the queued copy is the only one.
  it("stored episode stamp older than the queued copy's (state upsert failed): the copy is still sent, not dropped", async () => {
    h.sendEmail.mockResolvedValue({ ok: true })
    const mk = () => queued({ audience_context: { audienceOverride: [{ t: 'specific_users', ids: ['u-b'] }], audienceKey: 'cron.health.x.audience', episode: { state: 'failing', lastAlertAt: '2027-01-21T08:00:00.000Z' }, ctx: { detachmentId: null } } })
    h.settings = [{ key: 'cron.health.x.alert_state', value: 'ok' }, { key: 'cron.health.x.last_alert_at', value: '2027-01-21T07:00:00.000Z' }]
    h.rows = [mk()]
    expect(await run()).toMatchObject({ sent: 1, suppressed: 0 })
    h.settings = []
    h.rows = [mk()]
    expect(await run()).toMatchObject({ sent: 1, suppressed: 0 })
  })
  // R4-B3: the watchdog stays silent for a snoozed job's fire alerts and lets recovery notices through; a queued copy follows the same rule.
  it('a cron-health fire copy is held (kept queued, not sent, not dropped) while the job is snoozed; a recovery copy still goes out; a lapsed snooze sends', async () => {
    h.sendEmail.mockResolvedValue({ ok: true })
    const mk = (state: string) => queued({ audience_context: { audienceOverride: [{ t: 'specific_users', ids: ['u-b'] }], audienceKey: 'cron.health.x.audience', episode: { state, lastAlertAt: '2027-01-21T08:00:00.000Z' }, ctx: { detachmentId: null } } })
    const snooze = (ms: number) => ({ key: 'cron.health.x.snooze_until', value: new Date(Date.now() + ms).toISOString() })
    h.settings = [{ key: 'cron.health.x.alert_state', value: 'failing' }, { key: 'cron.health.x.last_alert_at', value: '2027-01-21T08:00:00.000Z' }, snooze(3_600_000)]
    h.rows = [mk('failing')]
    expect(await run()).toMatchObject({ sent: 0, suppressed: 0, failed: 0 })
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(rows()).toHaveLength(1)
    h.settings = [{ key: 'cron.health.x.alert_state', value: 'ok' }, { key: 'cron.health.x.last_alert_at', value: '2027-01-21T08:00:00.000Z' }, snooze(3_600_000)]
    h.rows = [mk('ok')]
    expect(await run()).toMatchObject({ sent: 1 })
    h.settings = [{ key: 'cron.health.x.alert_state', value: 'failing' }, { key: 'cron.health.x.last_alert_at', value: '2027-01-21T08:00:00.000Z' }, snooze(-3_600_000)]
    h.rows = [mk('failing')]
    expect(await run()).toMatchObject({ sent: 1 })
  })
  // R5-B1: a held row keeps only the claim lease, which lapses before the next 15-minute run; 50+ of them would be re-picked every run and starve newer retries.
  it('a held snoozed copy is not due again until a short snooze ends', async () => {
    const until = new Date(Date.now() + 30 * MIN).toISOString()
    h.settings = [{ key: 'cron.health.x.alert_state', value: 'failing' }, { key: 'cron.health.x.last_alert_at', value: '2027-01-21T08:00:00.000Z' }, { key: 'cron.health.x.snooze_until', value: until }]
    h.rows = [queued({ audience_context: { audienceOverride: [{ t: 'specific_users', ids: ['u-b'] }], audienceKey: 'cron.health.x.audience', episode: { state: 'failing', lastAlertAt: '2027-01-21T08:00:00.000Z' }, ctx: { detachmentId: null } } })]
    expect(await run()).toMatchObject({ sent: 0, held: 1 })
    expect(rows()[0].next_attempt_at).toBe(until)
  })
  // R6-B1: the snooze can be cleared or shortened after the hold (it only rewrites app_settings); the only queued copy of a still-failing alert must be re-checked.
  it('a held copy is re-checked within the hour, so a cleared snooze sends it', async () => {
    h.sendEmail.mockResolvedValue({ ok: true })
    const t0 = Date.now()
    h.settings = [{ key: 'cron.health.x.alert_state', value: 'failing' }, { key: 'cron.health.x.last_alert_at', value: '2027-01-21T08:00:00.000Z' }, { key: 'cron.health.x.snooze_until', value: new Date(t0 + 24 * 3_600_000).toISOString() }]
    h.rows = [queued({ audience_context: { audienceOverride: [{ t: 'specific_users', ids: ['u-b'] }], audienceKey: 'cron.health.x.audience', episode: { state: 'failing', lastAlertAt: '2027-01-21T08:00:00.000Z' }, ctx: { detachmentId: null } } })]
    expect(await run()).toMatchObject({ sent: 0, held: 1 })
    expect(Date.parse(rows()[0].next_attempt_at)).toBeLessThanOrEqual(t0 + 3_600_000 + 5_000)
    h.settings = [{ key: 'cron.health.x.alert_state', value: 'failing' }, { key: 'cron.health.x.last_alert_at', value: '2027-01-21T08:00:00.000Z' }, { key: 'cron.health.x.snooze_until', value: '' }]
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(t0 + 3_600_000 + MIN)
      expect(await run()).toMatchObject({ sent: 1 })
    } finally { vi.useRealTimers() }
  })
  it('a cron-health copy queued without episode fields (before this change) is judged as before', async () => {
    h.sendEmail.mockResolvedValue({ ok: true })
    h.settings = [{ key: 'cron.health.x.alert_state', value: 'ok' }]
    h.rows = [queued({ audience_context: { audienceOverride: [{ t: 'specific_users', ids: ['u-b'] }], audienceKey: 'cron.health.x.audience', ctx: { detachmentId: null } } })]
    expect(await run()).toMatchObject({ sent: 1 })
  })
  it('an accepted retry re-sends the stored fields with the same idempotency key and log labels', async () => {
    h.rows = [queued({ resource_type: 'things', resource_id: 't1' })]
    h.sendEmail.mockResolvedValue({ ok: true })
    const res = await run()
    expect(res).toMatchObject({ sent: 1 })
    expect(h.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'b@x.ph', subject: 's', html: '<p>h</p>', idempotencyKey: 'k:b:1',
      log: { source: 'admin', kind: 'x.kind', resourceType: 'things', resourceId: 't1' },
    }))
  })
  it('a failed retry stays queued with attempts + 1, the error and the next backoff (1 h after the first failed retry): not hammered every run', async () => {
    h.rows = [queued()]
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Resend 500: boom' })
    const before = Date.now()
    const res = await run()
    expect(rows()).toHaveLength(1)
    expect(rows()[0]).toMatchObject({ attempts: 1, last_error: 'Resend 500: boom' })
    const delay = Date.parse(rows()[0].next_attempt_at) - before
    expect(delay).toBeGreaterThan(59 * MIN)
    expect(delay).toBeLessThan(61 * MIN)
    expect(res).toMatchObject({ retried: 1, degraded: true })
  })
  it('the 4th failed attempt abandons the email: the row is deleted, not retried forever', async () => {
    h.rows = [queued({ attempts: 3 })]
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Resend 500: boom' })
    const res = await run()
    expect(rows()).toEqual([])
    expect(res).toMatchObject({ abandoned: 1, degraded: true })
  })
  it('a suppressed retry (throttle / pause) deletes the row: a deliberate drop is never retried', async () => {
    h.rows = [queued()]
    h.sendEmail.mockResolvedValue({ ok: false, error: 'Email throttled', suppressed: 'throttled' })
    const res = await run()
    expect(rows()).toEqual([])
    expect(res).toMatchObject({ suppressed: 1 })
    expect(res.degraded).toBeUndefined()
  })
  it('expired rows are deleted without a send and rows not yet due are left alone', async () => {
    h.rows = [queued({ expires_at: new Date(Date.now() - MIN).toISOString() }), queued({ next_attempt_at: new Date(Date.now() + 30 * MIN).toISOString() })]
    const res = await run()
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(rows()).toHaveLength(1)
    expect(res).toMatchObject({ expired: 1, total: 0 })
  })
  it('two overlapping runs send a due row once: the second run loses the claim and skips it (no double delivery)', async () => {
    h.rows = [queued()]
    h.sendEmail.mockResolvedValue({ ok: true })
    const [a, b] = await Promise.all([run(), run()])
    expect(h.sendEmail).toHaveBeenCalledTimes(1)
    expect([a.sent, b.sent].sort()).toEqual([0, 1])
    expect([a.claimedByOther, b.claimedByOther].sort()).toEqual([0, 1])
  })
  it('with email switched off the queue is cleared and nothing is sent (no stale backlog flushed on re-enable)', async () => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'false')
    h.rows = [queued(), queued()]
    const res = await run()
    expect(rows()).toEqual([])
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(res).toMatchObject({ skipped: true, dropped: 2 })
  })

  // R1-B4: a lost provider key in production is a retryable failure in sendEmail, so it must not wipe rows (including ones not due yet).
  it('flag on but RESEND_API_KEY missing in production: unexpired rows are left untouched and the run is reported, not cleared', async () => {
    vi.stubEnv('RESEND_API_KEY', '')
    vi.stubEnv('NODE_ENV', 'production')
    h.rows = [queued(), queued({ next_attempt_at: new Date(Date.now() + 30 * MIN).toISOString() })]
    const res = await run()
    expect(rows()).toHaveLength(2)
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(res).toMatchObject({ degraded: true })
  })
  // R2-B4: a multi-day key outage must not keep recipient addresses and bodies past their expiry.
  it('rows past their expiry are purged even while the provider key is missing in production', async () => {
    vi.stubEnv('RESEND_API_KEY', '')
    vi.stubEnv('NODE_ENV', 'production')
    h.rows = [queued({ expires_at: new Date(Date.now() - MIN).toISOString() }), queued()]
    const res = await run()
    expect(rows()).toHaveLength(1)
    expect(res).toMatchObject({ degraded: true, expired: 1 })
  })

  // R1-B1: the stored body is released only to someone who is still a recipient.
  it('a recipient who was deactivated or turned email off since the failure gets nothing: the row is dropped as suppressed', async () => {
    h.profiles = [{ id: 'u-b', email: 'b@x.ph', status: 'inactive' }]
    h.rows = [queued()]
    expect(await run()).toMatchObject({ suppressed: 1, sent: 0 })
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(rows()).toEqual([])

    h.profiles = [{ id: 'u-b', email: 'b@x.ph', status: 'active', roles: ['super_admin'] }]
    h.prefs = [{ user_id: 'u-b', channel_email: false }]
    h.rows = [queued()]
    expect(await run()).toMatchObject({ suppressed: 1, sent: 0 })
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it('a recipient who opted out of an optional kind after the first try is dropped as suppressed; a mandatory kind ignores the opt-out', async () => {
    h.prefs = [{ user_id: 'u-b', channel_email: true, prefs: { 'training.exam_failed_final': false } }]
    h.rows = [queued({ kind: 'training.exam_failed_final' })]
    expect(await run()).toMatchObject({ suppressed: 1, sent: 0 })
    expect(h.sendEmail).not.toHaveBeenCalled()

    h.meta.mockResolvedValue({ enabled: true, mandatory: true, channels: ['in_app', 'email'], audience: [{ t: 'specific_users', ids: ['u-b'] }], route_via_registry: true })
    h.rows = [queued({ kind: 'training.exam_failed_final' })]
    h.sendEmail.mockResolvedValue({ ok: true })
    expect(await run()).toMatchObject({ sent: 1 })
  })
  it('a kind whose email channel was switched off in the registry since the failure is not sent', async () => {
    h.meta.mockResolvedValue({ enabled: true, channels: ['in_app'] })
    h.rows = [queued()]
    expect(await run()).toMatchObject({ suppressed: 1, sent: 0 })
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  // R1-B7: the settings editor changes the digest cadence independently of the channels, and 'off' means no email leg at send time.
  it("a queued digest is not sent once its email cadence was set to 'off'; a daily cadence still sends", async () => {
    h.rows = [queued({ kind: 'website.leads_digest' })]
    h.meta.mockResolvedValue({ enabled: true, mandatory: false, channels: ['in_app', 'email'], audience: [{ t: 'specific_users', ids: ['u-b'] }], route_via_registry: true, email_digest_cadence: 'off' })
    expect(await run()).toMatchObject({ suppressed: 1, sent: 0 })
    expect(h.sendEmail).not.toHaveBeenCalled()
    h.rows = [queued({ kind: 'website.leads_digest' })]
    h.meta.mockResolvedValue({ enabled: true, mandatory: false, channels: ['in_app', 'email'], audience: [{ t: 'specific_users', ids: ['u-b'] }], route_via_registry: true, email_digest_cadence: 'daily' })
    expect(await run()).toMatchObject({ sent: 1 })
  })
  // R2-B4: the cadence column is digest-only; a one-off notice with it set to 'off' is still delivered from the queue.
  it("a queued one-off notice is still sent when its cadence column reads 'off'", async () => {
    h.rows = [queued({ kind: 'detachment.auto_closed' })]
    h.meta.mockResolvedValue({ enabled: true, mandatory: false, channels: ['in_app', 'email'], audience: [{ t: 'specific_users', ids: ['u-b'] }], route_via_registry: true, email_digest_cadence: 'off' })
    h.sendEmail.mockResolvedValue({ ok: true })
    expect(await run()).toMatchObject({ sent: 1 })
  })
  // #3174: senders gate these with digestCadenceGate although the settings editor does not list them as digests.
  it.each(['critical_incident.ops_digest', 'travel.flagged_digest', 'dar.not_filed_digest', 'manhour.dmc_snapshot_drift', 'doc201.license_offscreen_digest'])(
    "a queued %s copy is dropped once its cadence reads 'off'", async (kind) => {
      h.rows = [queued({ kind })]
      h.meta.mockResolvedValue({ enabled: true, mandatory: false, channels: ['in_app', 'email'], audience: [{ t: 'specific_users', ids: ['u-b'] }], route_via_registry: true, email_digest_cadence: 'off' })
      expect(await run()).toMatchObject({ suppressed: 1, sent: 0 })
      expect(h.sendEmail).not.toHaveBeenCalled()
    })
  it('a website-lead copy goes only to a mailbox still in the lead audience (the applicant details are in the body)', async () => {
    h.audience.mockResolvedValue(['other@x.ph'])
    h.rows = [queued({ kind: 'website.new_application', to_email: 'gone@x.ph' })]
    expect(await run()).toMatchObject({ suppressed: 1, sent: 0 })
    expect(h.sendEmail).not.toHaveBeenCalled()

    h.audience.mockResolvedValue(['Gone@X.ph'])
    h.rows = [queued({ kind: 'website.new_application', to_email: 'gone@x.ph' })]
    h.sendEmail.mockResolvedValue({ ok: true })
    expect(await run()).toMatchObject({ sent: 1 })
  })
  // R2-B2: a failed audience lookup is not "nobody configured".
  it('a failed lead-audience lookup leaves the row queued; only an unset lead list drops it', async () => {
    h.audience.mockRejectedValue(new Error('profiles read failed'))
    h.rows = [queued({ kind: 'website.new_application', to_email: 'b@x.ph' })]
    expect(await run()).toMatchObject({ failed: 1, suppressed: 0, degraded: true })
    expect(rows()).toHaveLength(1)
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(h.audience).toHaveBeenCalledWith('admin', 'website.new_application', 'website-leads', true)

    h.audience.mockResolvedValue(null)
    h.envRecipients.mockImplementation(() => { throw new LeadRecipientsConfigError('application') })
    h.rows = [queued({ kind: 'website.new_application', to_email: 'b@x.ph' })]
    expect(await run()).toMatchObject({ suppressed: 1, sent: 0 })
    expect(rows()).toEqual([])
  })
  // R3-B1: the admin copy is re-checked against the audience notifyAdmins itself would resolve now, not a whole role pool.
  it('a demoted owner now a department manager is dropped for an owner-only kind; a current owner still gets it', async () => {
    h.meta.mockResolvedValue({ enabled: true, mandatory: false, channels: ['in_app', 'email'], audience: [{ t: 'owner' }], route_via_registry: true })
    h.profiles = [{ id: 'u-b', email: 'b@x.ph', status: 'active', roles: ['department_manager'] }]
    h.rows = [queued()]
    expect(await run()).toMatchObject({ suppressed: 1, sent: 0 })
    expect(h.sendEmail).not.toHaveBeenCalled()
    expect(rows()).toEqual([])

    h.profiles = [{ id: 'u-b', email: 'b@x.ph', status: 'active', roles: ['super_admin'] }]
    h.rows = [queued()]
    h.sendEmail.mockResolvedValue({ ok: true })
    expect(await run()).toMatchObject({ sent: 1 })
    // The resolver ran strict (a failed read must not look like "nobody") with the current plan.
    expect(h.resolve).toHaveBeenCalledWith(expect.objectContaining({ roles: ['super_admin'] }), expect.anything(), true)
  })
  it('a watchdog-style per-call audience override recipient is still sent, though the registry audience is someone else', async () => {
    h.meta.mockResolvedValue({ enabled: true, mandatory: false, channels: ['in_app', 'email'], audience: [{ t: 'owner' }], route_via_registry: true })
    h.profiles = [{ id: 'u-b', email: 'b@x.ph', status: 'active', roles: ['department_manager'] }]
    h.sendEmail.mockResolvedValue({ ok: true })
    h.rows = [queued({ audience_context: { audienceOverride: [{ t: 'specific_users', ids: ['u-b'] }], ctx: { detachmentId: null } } })]
    expect(await run()).toMatchObject({ sent: 1 })
    // ...and an override that no longer names them drops the copy.
    h.rows = [queued({ audience_context: { audienceOverride: [{ t: 'specific_users', ids: ['u-other'] }], ctx: { detachmentId: null } } })]
    expect(await run()).toMatchObject({ suppressed: 1 })
  })
  // R4-B1: the watchdog re-reads the cron's CURRENT audience preset on each dispatch; a queued copy must follow a preset switch too.
  it('a copy queued under the accounting preset is dropped once the cron was switched to owner_only; one still on the preset is sent', async () => {
    h.meta.mockResolvedValue({ enabled: true, mandatory: false, channels: ['in_app', 'email'], audience: [{ t: 'owner' }], route_via_registry: true })
    h.profiles = [{ id: 'u-b', email: 'b@x.ph', status: 'active', roles: ['department_manager'] }]
    h.resolve.mockImplementation(async (plan: AudiencePlan) => (plan.adminClassifications.includes('accounting') ? ['u-b'] : []))
    h.sendEmail.mockResolvedValue({ ok: true })
    const accounting = [{ t: 'class_admin', c: 'accounting' }, { t: 'owner' }]
    const mk = () => queued({ audience_context: { audienceOverride: accounting, audienceKey: 'cron.health.x.audience', ctx: { detachmentId: null } } })
    h.settings = [{ key: 'cron.health.x.audience', value: 'accounting' }]
    h.rows = [mk()]
    expect(await run()).toMatchObject({ sent: 1 })
    h.settings = [{ key: 'cron.health.x.audience', value: 'owner_only' }]
    h.rows = [mk()]
    expect(await run()).toMatchObject({ suppressed: 1, sent: 0 })
    expect(h.sendEmail).toHaveBeenCalledTimes(1)
  })
  // R5-B1: the watchdog also applies the cron's CURRENT mute and channel settings at dispatch.
  it('a cron-health copy is dropped once its cron was muted or switched to channels without email; an enabled cron with email is still sent', async () => {
    h.sendEmail.mockResolvedValue({ ok: true })
    const mk = () => queued({ audience_context: { audienceOverride: [{ t: 'specific_users', ids: ['u-b'] }], audienceKey: 'cron.health.x.audience', ctx: { detachmentId: null } } })
    h.settings = [{ key: 'cron.health.x.enabled', value: 'true' }, { key: 'cron.health.x.channels', value: 'in_app,email' }]
    h.rows = [mk()]
    expect(await run()).toMatchObject({ sent: 1 })
    h.settings = [{ key: 'cron.health.x.enabled', value: 'false' }]
    h.rows = [mk()]
    expect(await run()).toMatchObject({ suppressed: 1, sent: 0 })
    h.settings = [{ key: 'cron.health.x.channels', value: 'in_app' }]
    h.rows = [mk()]
    expect(await run()).toMatchObject({ suppressed: 1, sent: 0 })
    expect(h.sendEmail).toHaveBeenCalledTimes(1)
  })
  it('an unreadable cron audience setting leaves the queued copy in place (fail closed, not sent)', async () => {
    h.settingsError = true
    h.rows = [queued({ audience_context: { audienceOverride: [{ t: 'specific_users', ids: ['u-b'] }], audienceKey: 'cron.health.x.audience', ctx: { detachmentId: null } } })]
    expect(await run()).toMatchObject({ failed: 1, suppressed: 0, degraded: true })
    expect(rows()).toHaveLength(1)
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it('a legacy (retain) admin notice goes only to the legacy admin pool', async () => {
    h.meta.mockResolvedValue({ enabled: true, mandatory: false, channels: ['in_app', 'email'], audience: [{ t: 'retain' }], route_via_registry: true })
    h.profiles = [{ id: 'u-b', email: 'b@x.ph', status: 'active', roles: ['guard'] }]
    h.rows = [queued()]
    expect(await run()).toMatchObject({ suppressed: 1, sent: 0 })

    h.profiles = [{ id: 'u-b', email: 'b@x.ph', status: 'active', roles: ['admin'] }]
    h.rows = [queued()]
    h.sendEmail.mockResolvedValue({ ok: true })
    expect(await run()).toMatchObject({ sent: 1 })
  })
  // R3-B3: a contextual target (filer / assignee / ...) is resolved from the stored per-event ids.
  it('a filer target on a contextual kind is still sent, from the stored context; a different filer is dropped', async () => {
    h.meta.mockResolvedValue({ enabled: true, mandatory: false, channels: ['in_app', 'email'], audience: [{ t: 'filer' }], route_via_registry: true })
    h.profiles = [{ id: 'u-b', email: 'b@x.ph', status: 'active', roles: ['guard'] }]
    h.sendEmail.mockResolvedValue({ ok: true })
    h.rows = [queued({ audience_context: { ctx: { detachmentId: null, filerUserId: 'u-b' } } })]
    expect(await run()).toMatchObject({ sent: 1 })
    h.rows = [queued({ audience_context: { ctx: { detachmentId: null, filerUserId: 'u-other' } } })]
    expect(await run()).toMatchObject({ suppressed: 1 })
  })
  it('a row with no stored audience context cannot be checked and is dropped as suppressed (fail closed)', async () => {
    h.rows = [queued({ audience_context: null }), queued({ source: 'supervisor', resource_type: 'detachments', resource_id: 'd-1', audience_context: null })]
    expect(await run()).toMatchObject({ suppressed: 2, sent: 0 })
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it('a failed audience read leaves the admin row queued (it must not look like a lost role)', async () => {
    h.resolve.mockRejectedValue(new Error('recipient lookup failed'))
    h.rows = [queued()]
    expect(await run()).toMatchObject({ failed: 1, suppressed: 0, degraded: true })
    expect(rows()).toHaveLength(1)
    expect(h.sendEmail).not.toHaveBeenCalled()
  })

  // R3-B2: supervisor copies follow notifySupervisors' own routing (resolveDispatch), not "is a supervisor of the detachment".
  const supMeta = (over: Record<string, unknown>) => ({ enabled: true, mandatory: false, channels: ['in_app', 'email'], audience: [], route_via_registry: true, ...over })
  it('a detachment supervisor who is not in a registry-mode audience is dropped; one the audience names or the plan routes to is sent', async () => {
    h.profiles = [{ id: 'u-b', email: 'b@x.ph', status: 'active', roles: ['supervisor'] }, { id: 'u-other', email: 'o@x.ph', status: 'active', roles: ['supervisor'] }]
    h.supIds.mockResolvedValue(['u-b'])
    // Registry names only someone else (and u-b was removed from the list while still assigned to the detachment).
    h.meta.mockResolvedValue(supMeta({ audience: [{ t: 'specific_users', ids: ['u-other'] }] }))
    h.rows = [supQueued()]
    expect(await run()).toMatchObject({ suppressed: 1, sent: 0 })
    expect(h.sendEmail).not.toHaveBeenCalled()

    h.meta.mockResolvedValue(supMeta({ audience: [{ t: 'specific_users', ids: ['u-b'] }] }))
    h.rows = [supQueued()]
    h.sendEmail.mockResolvedValue({ ok: true })
    expect(await run()).toMatchObject({ sent: 1 })

    // The plan itself names detachment_supervisor: the stored detachment decides (resolveAudience gets it as context).
    h.meta.mockResolvedValue(supMeta({ audience: [{ t: 'detachment_supervisor' }] }))
    h.resolve.mockImplementation(async (_p: unknown, ctx: { detachmentId?: string }) => (ctx.detachmentId === 'd-1' ? ['u-b'] : []))
    h.rows = [supQueued()]
    expect(await run()).toMatchObject({ sent: 1 })
  })
  it('a legacy-routed supervisor notice goes to the detachment supervisors only; a registryOnly notice is not sent when routing is legacy', async () => {
    h.meta.mockResolvedValue(supMeta({ route_via_registry: false }))
    h.profiles = [{ id: 'u-b', email: 'b@x.ph', status: 'active', roles: ['guard'] }]
    h.supIds.mockResolvedValue(['u-other'])
    h.rows = [supQueued()]
    expect(await run()).toMatchObject({ suppressed: 1, sent: 0 })
    expect(h.supIds).toHaveBeenCalledWith(expect.anything(), 'd-1', expect.any(String))

    h.supIds.mockResolvedValue(['u-b'])
    h.rows = [supQueued()]
    h.sendEmail.mockResolvedValue({ ok: true })
    expect(await run()).toMatchObject({ sent: 1 })

    h.rows = [supQueued({ detachmentId: 'd-1', registryOnly: true })]
    expect(await run()).toMatchObject({ suppressed: 1 })
  })
  it('a supervisor copy for a filer target is sent to the stored filer', async () => {
    h.meta.mockResolvedValue(supMeta({ audience: [{ t: 'filer' }] }))
    h.profiles = [{ id: 'u-b', email: 'b@x.ph', status: 'active', roles: ['supervisor'] }]
    h.sendEmail.mockResolvedValue({ ok: true })
    h.rows = [supQueued({ detachmentId: 'd-1', filerUserId: 'u-b' })]
    expect(await run()).toMatchObject({ sent: 1 })
    expect(h.resolve).toHaveBeenCalledWith(expect.anything(), { detachmentId: 'd-1', filerUserId: 'u-b' }, true)
  })
  it('a failed supervisor read leaves the row queued (it must not look like a lost role)', async () => {
    h.meta.mockResolvedValue(supMeta({ route_via_registry: false }))
    h.supIds.mockRejectedValue(new Error('detachment supervisor lookup failed'))
    h.rows = [supQueued()]
    expect(await run()).toMatchObject({ failed: 1, suppressed: 0, degraded: true })
    expect(rows()).toHaveLength(1)
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it('an unreadable registry leaves the row queued (a failed read must not look like a switched-off kind)', async () => {
    h.meta.mockRejectedValue(new Error('registry down'))
    h.rows = [queued()]
    expect(await run()).toMatchObject({ failed: 1, degraded: true })
    expect(rows()).toHaveLength(1)
    expect(h.sendEmail).not.toHaveBeenCalled()
  })

  // R1-B6: the lease is measured from the claim, and a run stops claiming near its invocation limit.
  describe('claim lease timing', () => {
    afterEach(() => { vi.useRealTimers() })
    it('a row claimed after a slow earlier send still holds a full 10-minute lease from ITS claim', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const t0 = Date.now()
      h.rows = [queued({ created_at: new Date(t0 - 30 * MIN).toISOString() }), queued()]
      let secondLease = 0
      h.sendEmail.mockImplementation(async (a: { to: string }) => {
        if (rows().filter((r) => !r.delivered_at).length === 2 && !secondLease) { vi.setSystemTime(t0 + 3 * MIN); return { ok: true } }
        // The first row is kept (stamped delivered) and shares the address: the lease being read is the still-pending row's.
        secondLease = Date.parse(String(rows().find((r) => r.to_email === a.to && !r.delivered_at)?.next_attempt_at))
        return { ok: true }
      })
      await run()
      expect(secondLease - t0).toBeGreaterThanOrEqual(13 * MIN)
    })
    it('past the run budget the remaining due rows are left untouched for the next run', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const t0 = Date.now()
      h.rows = [queued({ created_at: new Date(t0 - 30 * MIN).toISOString() }), queued()]
      const second = rows()[1].next_attempt_at
      h.sendEmail.mockImplementation(async () => { vi.setSystemTime(t0 + 5 * MIN); return { ok: true } })
      const res = await run()
      expect(h.sendEmail).toHaveBeenCalledTimes(1)
      // The first row was delivered (kept, stamped); only the second is still pending and untouched.
      const pending = rows().filter((r) => !r.delivered_at)
      expect(pending).toHaveLength(1)
      expect(pending[0].next_attempt_at).toBe(second)
      expect(res).toMatchObject({ sent: 1, deferred: 1 })
    })
  })
})
