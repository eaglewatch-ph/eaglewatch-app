import { beforeEach, describe, expect, it, vi } from 'vitest'

// The 24 h reminder through the REAL dispatcher, audience resolver and supervisor notifier (initial-reminder.test.ts mocks notifySupervisors, so it
// cannot tell "the recipient lookup failed" from "nobody to send to"). Only the database client, the registry reads and the email sender are faked.
const m = vi.hoisted(() => ({
  meta: { current: null as unknown },
  metaStrictThrows: { current: false },
  activeCheck: { current: { data: [] as unknown, error: null as unknown } },
  optedOut: { current: new Set<string>() },
  inserts: [] as unknown[],
}))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/registry', () => ({
  getNotificationMeta: async () => m.meta.current,
  getNotificationMetaStrict: async () => {
    if (m.metaStrictThrows.current) throw new Error('notification registry read failed')
    return m.meta.current
  },
  isNotificationEnabledStrict: async () => true,
}))
vi.mock('@/lib/notifications/kind-opt-out', () => ({ readOptedOutUserIds: async () => ({ known: true, ids: m.optedOut.current }) }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}), AUDIT_ACTIONS: { admin_notification: { create: 'admin_notification.create' } } }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-17' }))
vi.mock('../notify', () => ({ notifyBeyond12: vi.fn(async () => ({ inAppExpected: true, inAppRowId: 'n1', emailSent: false })) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const q: Record<string, unknown> = {}
      for (const k of ['select', 'eq', 'in', 'or', 'limit']) q[k] = () => q
      q.insert = async (rows: unknown) => { m.inserts.push({ table, rows }); return { error: null } }
      q.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
        Promise.resolve(table === 'profiles' ? m.activeCheck.current : { data: [], error: null }).then(res, rej)
      return q
    },
  }),
}))

import { runBeyond12InitialReminder } from '../initial-reminder'

const R1 = '44444444-4444-4444-8444-444444444441'
const DET = '11111111-1111-4111-8111-111111111111'
const F1 = '77777777-7777-4777-8777-777777777771'
const claimed = { report_id: R1, filer_id: F1, det_id: DET, kind: 'beyond_12_hours', filed_at: '2026-11-16T00:00:00Z' }
const filerMeta = (over: Record<string, unknown> = {}) => ({
  source: 'supervisor', key: 'beyond_12_initial_overdue_filer', label: 'k', description: '', topic: 't', severity: 'medium', action_required: false,
  enabled: true, channels: ['in_app'], mandatory: false, audience: [{ t: 'filer' }], route_via_registry: true, added_on: null, ...over,
})
function makeSb() {
  const rpc = vi.fn(async (name: string) => (name === 'beyond12_claim_overdue_initials' ? { data: [claimed], error: null } : { data: 1, error: null }))
  const from = vi.fn((table: string) => {
    const q: Record<string, unknown> = {}
    for (const k of ['select', 'in', 'eq', 'limit']) q[k] = () => q
    q.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve(table === 'profiles' ? { data: [{ id: F1, roles: ['supervisor'], status: 'active' }], error: null } : { data: [], error: null }).then(res, rej)
    return q
  })
  return { rpc, from }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  delete process.env.NOTIF_REGISTRY_SUPERVISOR_OFF
  m.meta.current = filerMeta()
  m.metaStrictThrows.current = false
  m.activeCheck.current = { data: [{ id: F1 }], error: null }
  m.optedOut.current = new Set()
  m.inserts.length = 0
})

describe('the filer leg through the real dispatcher', () => {
  it('delivers to the filer when the lookups succeed (control)', async () => {
    const sb = makeSb()
    expect(await runBeyond12InitialReminder(sb)).toMatchObject({ claimed: 1, filer_notified: 1, filer_skipped: 0, released: 0 })
    expect(m.inserts).toHaveLength(1)
  })
  it('a failed recipient (active-profile) lookup releases the report for a retry instead of skipping it for good', async () => {
    m.activeCheck.current = { data: null, error: { code: 'XX000', message: 'db down' } }
    const sb = makeSb()
    const out = await runBeyond12InitialReminder(sb)
    expect(sb.rpc).toHaveBeenCalledWith('beyond12_release_initial_reminder', { p_ids: [R1] })
    expect(out).toMatchObject({ released: 1, degraded: true, filer_notified: 0, filer_skipped: 0 })
    expect(m.inserts).toHaveLength(0)
  })
  it('an unreadable registry (no meta) releases the report for a retry', async () => {
    m.metaStrictThrows.current = true
    const sb = makeSb()
    expect(await runBeyond12InitialReminder(sb)).toMatchObject({ released: 1, degraded: true, filer_notified: 0, filer_skipped: 0 })
  })
  it('no registry recipient (the active-profile check returns an empty list, no error) is a deliberate skip: not released', async () => {
    m.activeCheck.current = { data: [], error: null }
    const sb = makeSb()
    const out = await runBeyond12InitialReminder(sb)
    expect(out).toMatchObject({ filer_skipped: 1, released: 0 })
    expect(out.degraded).toBeUndefined()
    expect(sb.rpc).not.toHaveBeenCalledWith('beyond12_release_initial_reminder', expect.anything())
  })
  it('the kill switch flipped mid-run is a deliberate skip: not released', async () => {
    const sb = makeSb()
    // the run-level gate reads the switch first; flip it only once the claim has happened
    sb.rpc.mockImplementationOnce(async () => { process.env.NOTIF_REGISTRY_SUPERVISOR_OFF = 'true'; return { data: [claimed], error: null } })
    const out = await runBeyond12InitialReminder(sb)
    expect(out).toMatchObject({ filer_skipped: 1, released: 0 })
    expect(out.degraded).toBeUndefined()
  })
  it('a kind switched off in the registry (meta enabled=false) is a deliberate skip: not released', async () => {
    m.meta.current = filerMeta({ enabled: false })
    const sb = makeSb()
    expect(await runBeyond12InitialReminder(sb)).toMatchObject({ filer_skipped: 1, released: 0 })
  })
})
