import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  dispatch: vi.fn(),
  insertError: null as null | { code: string; message: string },
  legacyUsers: [] as string[],
  coverUsers: [] as string[],
  // supervisor reads served by the (service-role) admin client, and the table whose read should resolve with { error }
  adminReads: [] as string[],
  readErrorTable: null as null | string,
  inserts: [] as { table: string; rows: unknown }[],
  summaryRow: null as null | { enabled: boolean; route_via_registry: boolean },
  channels: ['in_app'] as string[],
  sendEmail: vi.fn(),
}))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: h.dispatch }))
vi.mock('../registry', () => ({ getNotificationMeta: async () => ({ mandatory: true, channels: h.channels, email_fanout_cap: null }) }))
vi.mock('../email', () => ({ sendEmail: h.sendEmail }))
vi.mock('../email-retry', () => ({ enqueueEmailRetryOutcome: vi.fn(), recipientsAlreadyQueued: vi.fn() }))
vi.mock('../supervisor-email-body', () => ({ renderSupervisorEmailBody: () => '<p/>' }))
vi.mock('../collect-supervisor-ids', () => ({ collectSupervisorUserIds: (_own: unknown, cover: string[] = []) => [...h.legacyUsers, ...cover] }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-29' }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => {}),
  AUDIT_ACTIONS: { admin_notification: { create: 'admin_notification.create' } },
}))
// The legacy path runs from crons with no user session: a cookie-session client reads as anon and 42501s (#2266). It must never be created.
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => { throw new Error('session client used on the legacy supervisor path') },
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === 'detachment_supervisors' || table === 'dar_supervisor_coverage') {
        h.adminReads.push(table)
        const q: any = { select: () => q, eq: () => q, is: () => q, lte: () => q, gte: () => q }
        q.then = (res: any) => res({ data: table === 'dar_supervisor_coverage' ? h.coverUsers : [], error: h.readErrorTable === table ? { code: '42501' } : null })
        return q
      }
      if (table === 'notification_registry') {
        const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: h.summaryRow, error: null }) }
        return q
      }
      if (table === 'profiles' || table === 'user_notification_preferences') {
        return { select: () => ({ in: async (_c: string, ids: string[]) => ({ data: table === 'profiles' ? ids.map((id) => ({ id, email: `${id}+synthetic@example.test` })) : [], error: null }) }) }
      }
      // every insert resolves (never throws) with the configured error, exactly like supabase-js
      return { insert: async (rows: unknown) => { h.inserts.push({ table, rows }); return { error: h.insertError } } }
    },
  }),
}))

import { notifySupervisors } from '../supervisor-notify'

const input = { type: 'dar.deadline_missed', priority: 'low' as const, detachmentId: 'd1', title: 't', body: 'b', allFailed: 'caller-retries' as const }
const ERR = { code: 'XX000', message: 'boom' }

beforeEach(() => {
  vi.clearAllMocks()
  h.insertError = null
  h.legacyUsers = []
  h.coverUsers = []
  h.adminReads = []
  h.readErrorTable = null
  h.inserts = []
  h.summaryRow = null
  h.channels = ['in_app']
  h.sendEmail.mockResolvedValue({ ok: true })
})

describe('notifySupervisors inspects supervisor_notifications / stand-in insert errors (h19)', () => {
  it.each([
    ['registry path', () => h.dispatch.mockResolvedValue({ mode: 'registry', recipientIds: ['a'] }), '[notifySupervisors] insert failed'],
    ['legacy path', () => { h.dispatch.mockResolvedValue({ mode: 'legacy' }); h.legacyUsers = ['a'] }, '[notifySupervisors] insert failed'],
    ['legacy stand-in (no supervisors)', () => h.dispatch.mockResolvedValue({ mode: 'legacy' }), '[notifySupervisors] stand-in insert failed'],
  ])('%s: a returned error is logged once with the constant message and does not throw', async (_n, setup, message) => {
    setup()
    h.insertError = ERR
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(notifySupervisors(input)).resolves.toEqual({ emailSent: expect.any(Boolean), inAppExpected: true, inAppWritten: false })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0]).toBe(message)
    spy.mockRestore()
  })
  it('a successful insert logs nothing', async () => {
    h.dispatch.mockResolvedValue({ mode: 'registry', recipientIds: ['a'] })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await notifySupervisors(input)
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})

// #2266: the daily crons have no session; the legacy audience read must use the service-role client and must not read a failed read as "zero supervisors".
describe('notifySupervisors legacy path: audience read (#2266)', () => {
  beforeEach(() => { h.dispatch.mockResolvedValue({ mode: 'legacy' }) })

  it('reads detachment_supervisors and dar_supervisor_coverage through the admin client and writes rows for the supervisors it finds', async () => {
    h.legacyUsers = ['sup1']
    await expect(notifySupervisors(input)).resolves.toEqual({ emailSent: expect.any(Boolean), inAppExpected: true, inAppWritten: true })
    expect(h.adminReads.sort()).toEqual(['dar_supervisor_coverage', 'detachment_supervisors'])
    expect(h.inserts.map((i) => i.table)).toEqual(['supervisor_notifications'])
  })
  it.each(['detachment_supervisors', 'dar_supervisor_coverage'])('a failed %s read writes no [no supervisors] stand-in and reports not delivered', async (table) => {
    h.readErrorTable = table
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    // emailFailed (#3196): an email-only caller (restricted away from in-app) must not read this lookup failure as "nobody to notify"
    await expect(notifySupervisors(input)).resolves.toEqual({ emailSent: false, inAppExpected: true, inAppWritten: false, emailFailed: true })
    await expect(notifySupervisors({ ...input, restrictChannels: ['email'] })).resolves.toEqual({ emailSent: false, inAppExpected: false, inAppWritten: false, emailFailed: true })
    await expect(notifySupervisors({ ...input, restrictChannels: ['in_app'] })).resolves.toEqual({ emailSent: false, inAppExpected: true, inAppWritten: false })
    expect(h.inserts).toEqual([])
    expect(spy).toHaveBeenCalledWith('[notifySupervisors] supervisor lookup failed; not delivered', expect.anything())
    spy.mockRestore()
  })
})

describe('notifySupervisors inboxVia daily-summary (the morning summary carries the supervisors\u2019 copy)', () => {
  const written = () => h.inserts.flatMap((i) => i.rows as { recipient_user_id: string }[]).map((r) => r.recipient_user_id)
  beforeEach(() => {
    h.dispatch.mockResolvedValue({ mode: 'registry', recipientIds: ['sup1', 'office1'] })
    h.legacyUsers = ['sup1']
    h.summaryRow = { enabled: true, route_via_registry: true }
  })

  // Catches: supervisors still getting both notices, Deployment staff losing theirs, or the email leg silenced.
  it('skips the supervisor row only; Deployment keeps its row and the email still goes to both', async () => {
    h.channels = ['in_app', 'email']
    const res = await notifySupervisors({ ...input, inboxVia: 'daily-summary' })
    expect(written()).toEqual(['office1'])
    expect(h.sendEmail).toHaveBeenCalledTimes(2)
    expect(res).toEqual({ emailSent: true, inAppExpected: true, inAppWritten: true })
  })
  // Catches: a sweep never stamping its marker (and re-sending forever) when every row is folded.
  it('reads as delivered when only supervisors were in the audience', async () => {
    h.dispatch.mockResolvedValue({ mode: 'registry', recipientIds: ['sup1'] })
    await expect(notifySupervisors({ ...input, inboxVia: 'daily-summary' })).resolves.toEqual({ emailSent: false, inAppExpected: true, inAppWritten: true })
    expect(written()).toEqual([])
  })
  // Catches: the notice vanishing before the migration is applied, with the summary off, or on a manual nudge.
  it.each([
    ['unseeded', null, 'daily-summary'], ['switched off', { enabled: false, route_via_registry: true }, 'daily-summary'],
    // The morning run sends no summary for a row left on default recipients, so nothing may be held back for it.
    ['on default recipients', { enabled: true, route_via_registry: false }, 'daily-summary'],
    ['a manual nudge', { enabled: true, route_via_registry: true }, undefined],
  ] as const)(
    'writes every row: %s', async (_n, row, inboxVia) => {
      h.summaryRow = row
      await notifySupervisors({ ...input, ...(inboxVia ? { inboxVia } : {}) })
      expect(written()).toEqual(['sup1', 'office1'])
    })
  // Catches: a covering supervisor losing the only notice about a covered site: the summary counts these over own sites only.
  it.each([
    ['accessibility.overdue_digest', ['cover1', 'office1']], ['training.refresher_due', ['cover1', 'office1']],
    ['training.guard_stuck', ['cover1', 'office1']], ['guard.fatigue_digest', ['cover1', 'office1']],
    ['post_inspections.shift_digest', ['cover1', 'office1']],
  ])('%s with a covering supervisor writes %j', async (type, expected) => {
    h.coverUsers = ['cover1']
    h.dispatch.mockResolvedValue({ mode: 'registry', recipientIds: ['sup1', 'cover1', 'office1'] })
    await notifySupervisors({ ...input, type, inboxVia: 'daily-summary' })
    expect(written()).toEqual(expected)
  })
})
