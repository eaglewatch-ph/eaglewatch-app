import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  meta: vi.fn(),
  resolveAudience: vi.fn(),
  sendEmail: vi.fn(),
  people: [] as { id: string; email: string | null }[],
  prefs: { data: [] as unknown[], error: null as unknown },
  // notification_registry rows with mandatory = true for (admin, kind); [] = unseeded or non-mandatory
  registry: { data: [] as unknown[] | null, error: null as unknown },
}))

vi.mock('server-only', () => ({}))
vi.mock('../registry', () => ({ getNotificationMeta: h.meta }))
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
          insert: () => q, select: () => q, update: () => q,
          single: async () => ({ data: { id: 'row-1' }, error: null }),
          eq: async () => ({ error: null }),
        }
        return q
      }
      if (table === 'profiles') {
        return { select: () => ({ in: async () => ({ data: h.people, error: null }) }) }
      }
      if (table === 'notification_registry') {
        return { select: () => ({ eq: () => ({ eq: () => ({ eq: async () => h.registry }) }) }) }
      }
      // user_notification_preferences
      return { select: () => ({ in: async () => h.prefs }) }
    },
  }),
}))

import { notifyAdmins } from '../admin-notify'

const mk = (type: string) => ({ type, priority: 'low' as const, title: 't', body: 'b', allFailed: 'caller-retries' as const })

function emailedTo(): string[] {
  return h.sendEmail.mock.calls.map((c) => c[0].to).sort()
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.sendEmail.mockResolvedValue({ ok: true })
  h.meta.mockResolvedValue({ enabled: true, channels: ['in_app', 'email'], audience: [{ t: 'all_admins' }], email_fanout_cap: null })
  h.resolveAudience.mockResolvedValue(['a', 'b', 'c'])
  h.people = [
    { id: 'a', email: 'a@x.ph' },
    { id: 'b', email: 'b@x.ph' },
    { id: 'c', email: 'c@x.ph' },
  ]
  h.prefs = {
    data: [
      { user_id: 'a', channel_email: true, prefs: { 'sa_payroll.period_digest': false, 'idof.accounting_notice': true } },
      { user_id: 'b', channel_email: true, prefs: {} },
      { user_id: 'c', channel_email: true, prefs: null },
    ],
    error: null,
  }
  h.registry = { data: [], error: null }
})

describe('notifyAdmins email honours per-kind prefs', () => {
  it('optional kind: an opted-out admin is skipped, the others are emailed', async () => {
    await notifyAdmins(mk('sa_payroll.period_digest'))
    expect(emailedTo()).toEqual(['b@x.ph', 'c@x.ph'])
  })

  it('optional kind: a pref of true (or another kind off) still emails', async () => {
    await notifyAdmins(mk('idof.accounting_notice'))
    expect(emailedTo()).toEqual(['a@x.ph', 'b@x.ph', 'c@x.ph'])
  })

  it('mandatory kind: the same pref false is ignored and everyone is emailed', async () => {
    h.prefs = {
      data: [{ user_id: 'a', channel_email: true, prefs: { 'dar.deadline_missed': false } }],
      error: null,
    }
    await notifyAdmins(mk('dar.deadline_missed'))
    expect(emailedTo()).toEqual(['a@x.ph', 'b@x.ph', 'c@x.ph'])
  })

  it('channel_email off still blocks the email for any kind', async () => {
    h.prefs = { data: [{ user_id: 'a', channel_email: false, prefs: {} }], error: null }
    await notifyAdmins(mk('dar.deadline_missed'))
    expect(emailedTo()).toEqual(['b@x.ph', 'c@x.ph'])
  })

  it('a prefs read error fails open: everyone with an address is emailed', async () => {
    h.prefs = { data: null as unknown as unknown[], error: { code: 'XX000' } }
    await notifyAdmins(mk('sa_payroll.period_digest'))
    expect(emailedTo()).toEqual(['a@x.ph', 'b@x.ph', 'c@x.ph'])
    expect(console.error).toHaveBeenCalled()
  })
})

describe('notifyAdmins email: the registry mandatory flag wins over a personal opt-out', () => {
  // 'sa_payroll.period_digest' is in OPTIONAL_NOTIFICATIONS and reader 'a' has it switched off (see beforeEach).
  it('a registry-mandatory kind is still emailed to the reader who opted out', async () => {
    h.registry = { data: [{ key: 'sa_payroll.period_digest' }], error: null }
    await notifyAdmins(mk('sa_payroll.period_digest'))
    expect(emailedTo()).toEqual(['a@x.ph', 'b@x.ph', 'c@x.ph'])
  })

  it('a non-mandatory seeded kind: the opted-out reader is dropped', async () => {
    h.registry = { data: [], error: null }
    await notifyAdmins(mk('sa_payroll.period_digest'))
    expect(emailedTo()).toEqual(['b@x.ph', 'c@x.ph'])
  })

  it('an unseeded kind (no registry row; getNotificationMeta defaults it to mandatory) stays switchable', async () => {
    h.meta.mockResolvedValue({ enabled: true, channels: ['in_app', 'email'], audience: [{ t: 'all_admins' }], email_fanout_cap: null, mandatory: true })
    h.registry = { data: [], error: null }
    await notifyAdmins(mk('sa_payroll.period_digest'))
    expect(emailedTo()).toEqual(['b@x.ph', 'c@x.ph'])
  })

  it('a failed registry read delivers to everyone (same direction as supervisor-notify)', async () => {
    h.registry = { data: null, error: { code: 'XX000' } }
    await notifyAdmins(mk('sa_payroll.period_digest'))
    expect(emailedTo()).toEqual(['a@x.ph', 'b@x.ph', 'c@x.ph'])
    expect(console.error).toHaveBeenCalled()
  })

  it('channel_email off still blocks a registry-mandatory kind', async () => {
    h.registry = { data: [{ key: 'sa_payroll.period_digest' }], error: null }
    h.prefs = { data: [{ user_id: 'a', channel_email: false, prefs: { 'sa_payroll.period_digest': false } }], error: null }
    await notifyAdmins(mk('sa_payroll.period_digest'))
    expect(emailedTo()).toEqual(['b@x.ph', 'c@x.ph'])
  })
})
