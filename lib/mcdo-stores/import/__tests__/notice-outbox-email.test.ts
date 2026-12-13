import { describe, it, expect, vi, beforeEach } from 'vitest'

// The outbox through the REAL notifyAdmins with only the provider (sendEmail), the registry and the audience mocked (precedent: lib/notifications/__tests__/admin-notify-email-sent.test.ts):
// a stubbed notifier would pass on a broken implementation (the provider key and `emailFailed` are computed inside the notifier).
const h = vi.hoisted(() => ({
  meta: vi.fn(), resolveAudience: vi.fn(), sendEmail: vi.fn(),
  people: [] as { id: string; email: string | null }[], insertError: null as unknown,
  enqueueOutcome: 'queued' as 'queued' | 'skipped' | 'failed',
  enqueueByTo: {} as Record<string, 'queued' | 'skipped' | 'failed'>,   // per-recipient override of enqueueOutcome
}))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: h.meta, getNotificationMetaStrict: h.meta }))
vi.mock('@/lib/notifications/resolve-audience', () => ({ resolveAudience: h.resolveAudience }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: h.sendEmail }))
vi.mock('@/lib/notifications/email-log', () => ({ logEmailSend: vi.fn() }))
vi.mock('@/lib/notifications/email-retry', () => ({
  enqueueEmailRetry: vi.fn(async () => true),
  enqueueEmailRetryOutcome: vi.fn(async (args: { to: string }, result: { ok: boolean }) => (result.ok ? 'skipped' : h.enqueueByTo[args.to] ?? h.enqueueOutcome)),   // like the real one: an accepted send is never queued
  recipientsAlreadyQueued: vi.fn(async () => new Set<string>()),
}))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}), AUDIT_ACTIONS: { admin_notification: { create: 'admin_notification.create' } } }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === 'admin_notifications') {
        const q = { insert: () => q, select: () => q, update: () => q, single: async () => (h.insertError ? { data: null, error: h.insertError } : { data: { id: 'row-1' }, error: null }), eq: async () => ({ error: null }) }
        return q
      }
      if (table === 'profiles') return { select: () => ({ in: async () => ({ data: h.people, error: null }) }) }
      return { select: () => ({ in: async () => ({ data: [], error: null }) }) }   // user_notification_preferences: defaults apply
    },
  }),
}))

import { deliverImportNotices } from '../notice-outbox'
import { makeOutboxFake } from './outbox-fake'

const fake = makeOutboxFake()
const T0 = Date.parse('2026-12-07T01:00:00.000Z')
const now = () => T0
const base = { v: 1, quarter: 'Sep 2026', contact: [], closed: [] as string[], droppedColumns: [], layoutSuspect: [] as { sheet: string; storeCount: number }[] }
const stage = (notices: object) => fake.rows.splice(0, fake.rows.length, {
  id: 'imp1', status: 'committed', committed_at: new Date(T0 - 60_000).toISOString(), notices, notices_done: [], notices_emailed: [],
  notices_claim: null, notices_claimed_at: null, notices_sent_at: null,
})
const guards = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `g${i}`, detachment_id: 'B' }))
const keys = () => h.sendEmail.mock.calls.map((c) => (c[0] as { idempotencyKey: string }).idempotencyKey)

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  h.insertError = null
  h.enqueueOutcome = 'queued'
  h.enqueueByTo = {}
  h.people = [{ id: 'a', email: 'a@x.ph' }]
  h.resolveAudience.mockResolvedValue(['a'])
  h.sendEmail.mockResolvedValue({ ok: true })
  fake.inject = null
  fake.tables = {}
})

describe('notice outbox through the real notifyAdmins', () => {
  // Failure caught: a retried item (email accepted, worker died before recording it) was emailed again under a NEW provider key, or a CHANGED notice under the OLD key (rejected = lost).
  it('(j) a retry of an unchanged item reuses the provider key; a retry after the guard count changed gets a different one', async () => {
    h.meta.mockResolvedValue({ enabled: true, channels: ['in_app', 'email'], audience: [{ t: 'all_admins' }], email_fanout_cap: null })
    fake.tables = { mcdo_stores: [{ id: 's1', detachment_id: 'B', closed_at: '2026-12-01T00:00:00Z' }], employees: guards(3) }
    stage({ ...base, closed: ['s1'] })
    await deliverImportNotices(fake.admin, 'imp1', { now })
    // the worker "died" before its progress write: the row reads as it did before the pass
    const crash = () => Object.assign(fake.rows[0], { notices_done: [], notices_emailed: [], notices_claim: null, notices_claimed_at: null, notices_sent_at: null })
    crash()
    await deliverImportNotices(fake.admin, 'imp1', { now })
    crash()
    fake.tables.employees = guards(4)
    await deliverImportNotices(fake.admin, 'imp1', { now })
    const [k1, k2, k3] = keys()
    expect(k1).toMatch(/^mcdo_import\.notice:imp1:0:a:/)
    expect(k2).toBe(k1)
    expect(k3).not.toBe(k2)
  })

  // Failure caught (#3208): an import-notice email slept on a slow provider past the 60-s cron route, so the run died before the item's progress write and the lease release.
  // The sender hands the outbox a send deadline; every email of an item must carry it (a send cut by it is an ordinary unsuccessful one, parked by 'queue').
  it('the send deadline of a pass reaches every email of an item as notAfter; without one no notAfter is set', async () => {
    h.meta.mockResolvedValue({ enabled: true, channels: ['email'], audience: [{ t: 'all_admins' }], email_fanout_cap: null })
    stage({ ...base, layoutSuspect: [{ sheet: 'Sheet 1', storeCount: 2 }] })
    h.people = [{ id: 'a', email: 'a@x.ph' }, { id: 'b', email: 'b@x.ph' }]
    h.resolveAudience.mockResolvedValue(['a', 'b'])
    await deliverImportNotices(fake.admin, 'imp1', { now, sendNotAfter: T0 + 45_000 })
    expect(h.sendEmail.mock.calls.map((c) => (c[0] as { notAfter?: number }).notAfter)).toEqual([T0 + 45_000, T0 + 45_000])
    h.sendEmail.mockClear()
    stage({ ...base, layoutSuspect: [{ sheet: 'Sheet 1', storeCount: 2 }] })
    await deliverImportNotices(fake.admin, 'imp1', { now })
    expect(h.sendEmail.mock.calls.every((c) => !('notAfter' in (c[0] as object)))).toBe(true)
  })

  // Failure caught: an email-only kind whose every send failed was counted as delivered (no inbox copy to prove otherwise), so the notice was lost.
  // The notices send with allFailed 'queue' (#3107): a failed send the email-retry queue took is the queue's to deliver; here the queue insert fails too, so nobody holds the email.
  it('(R11) an email-only item with an eligible recipient, a failing provider and no queued copy is NOT delivered; the next sweep with the provider back delivers it once', async () => {
    h.meta.mockResolvedValue({ enabled: true, channels: ['email'], audience: [{ t: 'all_admins' }], email_fanout_cap: null })
    stage({ ...base, layoutSuspect: [{ sheet: 'Sheet 1', storeCount: 2 }] })
    h.enqueueOutcome = 'failed'
    h.sendEmail.mockResolvedValue({ ok: false, error: 'provider down' })
    expect(await deliverImportNotices(fake.admin, 'imp1', { now })).toMatchObject({ outcome: 'incomplete', failed: 1 })
    expect(fake.rows[0]).toMatchObject({ notices_done: [], notices_sent_at: null, notices_claim: null })
    h.sendEmail.mockResolvedValue({ ok: true })
    expect((await deliverImportNotices(fake.admin, 'imp1', { now })).outcome).toBe('done')
    expect(h.sendEmail).toHaveBeenCalledTimes(2)   // one failed send, one accepted
    expect(fake.rows[0]).toMatchObject({ notices_done: [0], notices_sent_at: expect.any(String) })
  })

  // Failure caught: the import notice drifting from the shared email-only rule (#3196, notice-delivered.ts): once the provider took ANY send the notice is
  // delivered, even when B's send failed and B's queue insert failed, so the sweep never re-sends the whole notice to A (owner 2026-12-07, #3206 merge).
  it('a partial success counts as delivered even when a failed recipient has no queued copy (shared email-only rule)', async () => {
    h.meta.mockResolvedValue({ enabled: true, channels: ['email'], audience: [{ t: 'all_admins' }], email_fanout_cap: null })
    stage({ ...base, layoutSuspect: [{ sheet: 'Sheet 1', storeCount: 2 }] })
    h.people = [{ id: 'a', email: 'a@x.ph' }, { id: 'b', email: 'b@x.ph' }]
    h.resolveAudience.mockResolvedValue(['a', 'b'])
    h.sendEmail.mockImplementation(async (a: { to: string }) => (a.to === 'b@x.ph' ? { ok: false, error: 'provider down' } : { ok: true }))
    h.enqueueByTo = { 'b@x.ph': 'failed' }
    expect(await deliverImportNotices(fake.admin, 'imp1', { now })).toMatchObject({ outcome: 'done' })
    expect(fake.rows[0]).toMatchObject({ notices_done: [0], notices_sent_at: expect.any(String) })
  })

  // Failure caught: every send failed, A's copy was queued but B's queue insert failed: one 'queued' outcome hid B's loss and the notice counted as delivered.
  it('(R6-B1) all sends failed, one copy queued and another insert failed: NOT delivered', async () => {
    h.meta.mockResolvedValue({ enabled: true, channels: ['email'], audience: [{ t: 'all_admins' }], email_fanout_cap: null })
    stage({ ...base, layoutSuspect: [{ sheet: 'Sheet 1', storeCount: 2 }] })
    h.people = [{ id: 'a', email: 'a@x.ph' }, { id: 'b', email: 'b@x.ph' }]
    h.resolveAudience.mockResolvedValue(['a', 'b'])
    h.sendEmail.mockResolvedValue({ ok: false, error: 'provider down' })
    h.enqueueByTo = { 'a@x.ph': 'queued', 'b@x.ph': 'failed' }
    expect(await deliverImportNotices(fake.admin, 'imp1', { now })).toMatchObject({ outcome: 'incomplete', failed: 1 })
    expect(fake.rows[0]).toMatchObject({ notices_done: [], notices_sent_at: null })
  })

  // Failure caught: every send failed, A's copy was queued and B was declined by the queue (monthly quota: 'skipped'); only a 'failed' insert was reported
  // in this branch too, so one 'queued' outcome hid B's loss and the notice counted as delivered while B got nothing.
  it('(R8-S1) all sends failed, one copy queued and the other declined by the monthly quota: NOT delivered', async () => {
    h.meta.mockResolvedValue({ enabled: true, channels: ['email'], audience: [{ t: 'all_admins' }], email_fanout_cap: null })
    stage({ ...base, layoutSuspect: [{ sheet: 'Sheet 1', storeCount: 2 }] })
    h.people = [{ id: 'a', email: 'a@x.ph' }, { id: 'b', email: 'b@x.ph' }]
    h.resolveAudience.mockResolvedValue(['a', 'b'])
    h.sendEmail.mockImplementation(async (a: { to: string }) => ({ ok: false, error: a.to === 'b@x.ph' ? 'monthly_quota_exceeded' : 'provider down' }))
    h.enqueueByTo = { 'a@x.ph': 'queued', 'b@x.ph': 'skipped' }
    expect(await deliverImportNotices(fake.admin, 'imp1', { now })).toMatchObject({ outcome: 'incomplete', failed: 1 })
    expect(fake.rows[0]).toMatchObject({ notices_done: [], notices_sent_at: null })
  })
})
