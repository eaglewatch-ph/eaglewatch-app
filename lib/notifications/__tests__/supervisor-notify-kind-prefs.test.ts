import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  dispatch: vi.fn(), meta: vi.fn(), sendEmail: vi.fn(),
  inserted: [] as { table: string; rows: unknown }[],
  people: [] as { id: string; email: string | null }[],
  prefs: [] as { user_id: string; channel_email: boolean; prefs: Record<string, unknown> | null }[],
  // overrides ONLY the opt-out read (the select that asks for 'user_id, prefs'); null = serve h.prefs. The email-leg read of channel_email is untouched.
  optoutRead: null as null | (() => Promise<unknown>),
  legacyUsers: [] as string[],
}))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: h.dispatch }))
vi.mock('../registry', () => ({ getNotificationMeta: h.meta }))
vi.mock('../email', () => ({ sendEmail: h.sendEmail }))
vi.mock('../supervisor-email-body', () => ({ renderSupervisorEmailBody: () => '<p/>' }))
vi.mock('../collect-supervisor-ids', () => ({ collectSupervisorUserIds: () => h.legacyUsers }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-29' }))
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
      // BOTH lookups answer ONLY for the ids they ask about: a mock that returned everyone would make the excluded supervisor reappear in the
      // email list and the assertions below could never pass (and would not prove the filter).
      if (table === 'profiles') {
        return { select: () => ({ in: async (_col: string, ids: string[]) => ({ data: h.people.filter((p) => ids.includes(p.id)) }) }) }
      }
      if (table === 'user_notification_preferences') {
        return { select: (cols: string) => ({ in: async (_col: string, ids: string[]) => {
          if (cols.includes('prefs') && h.optoutRead) return h.optoutRead()
          return { data: h.prefs.filter((r) => ids.includes(r.user_id)), error: null }
        } }) }
      }
      return { insert: async (rows: unknown) => { h.inserted.push({ table, rows }); return { error: null } } }
    },
  }),
}))

import { notifySupervisors } from '../supervisor-notify'

const input = (type: string) => ({ type, priority: 'low' as const, detachmentId: 'd1', title: 't', body: 'b', allFailed: 'caller-retries' as const })
const insertedTo = (table: string) => h.inserted.filter((i) => i.table === table).flatMap((i) => (i.rows as { recipient_user_id: string }[]).map((r) => r.recipient_user_id ?? (r as never)))
const emailedTo = () => h.sendEmail.mock.calls.map((c) => c[0].to).sort()
const OFF = { 'training.exam_failed_final': false }

beforeEach(() => {
  vi.clearAllMocks()
  h.inserted = []
  h.optoutRead = null
  h.dispatch.mockResolvedValue({ mode: 'registry', recipientIds: ['a', 'b', 'c'] })
  h.meta.mockResolvedValue({ mandatory: false, channels: ['in_app', 'email'], email_fanout_cap: null })
  h.sendEmail.mockResolvedValue({ ok: true })
  h.people = [{ id: 'a', email: 'a@x.ph' }, { id: 'b', email: 'b@x.ph' }, { id: 'c', email: 'c@x.ph' }]
  h.prefs = [
    { user_id: 'b', channel_email: true, prefs: OFF },
    { user_id: 'a', channel_email: true, prefs: {} },
  ]
})

describe('notifySupervisors honours personal switches', () => {
  it('optional kind: the opted-out supervisor gets no in-app row and no email', async () => {
    await notifySupervisors(input('training.exam_failed_final'))
    expect(insertedTo('supervisor_notifications')).toEqual(['a', 'c'])
    expect(emailedTo()).toEqual(['a@x.ph', 'c@x.ph'])
  })
  it('a kind the registry marks mandatory is never filtered, even if the pref is false', async () => {
    h.meta.mockResolvedValue({ mandatory: true, channels: ['in_app', 'email'], email_fanout_cap: null })
    await notifySupervisors(input('training.exam_failed_final'))
    expect(insertedTo('supervisor_notifications')).toEqual(['a', 'b', 'c'])
    expect(emailedTo()).toEqual(['a@x.ph', 'b@x.ph', 'c@x.ph'])
  })
  it('a kind outside OPTIONAL_NOTIFICATIONS is never filtered', async () => {
    h.prefs = [{ user_id: 'b', channel_email: true, prefs: { 'crosscheck.audit_pending': false } }]
    await notifySupervisors(input('crosscheck.audit_pending'))
    expect(insertedTo('supervisor_notifications')).toEqual(['a', 'b', 'c'])
  })
  it('the email list is built from the FILTERED ids (the mock answers only for the ids asked, so this bites)', async () => {
    await notifySupervisors(input('training.exam_failed_final'))
    expect(emailedTo()).not.toContain('b@x.ph')
  })
  it.each([
    ['a returned error', () => Promise.resolve({ data: null, error: { code: 'XX000' } })],
    ['a status-0 network failure', () => Promise.resolve({ data: null, error: { message: 'fetch failed' }, status: 0 })],
    ['a rejected request', () => Promise.reject(new Error('boom'))],
    ['a synchronously thrown error', () => { throw new Error('boom') }],
  ])('%s on the opt-out read: UNKNOWN => delivers to EVERY recipient (fail-open), logs once, does not throw', async (_name, fail) => {
    h.optoutRead = fail as () => Promise<unknown>
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(notifySupervisors(input('training.exam_failed_final'))).resolves.toEqual({ emailSent: true, inAppExpected: true, inAppWritten: true })
    expect(insertedTo('supervisor_notifications')).toEqual(['a', 'b', 'c'])
    expect(emailedTo()).toEqual(['a@x.ph', 'b@x.ph', 'c@x.ph'])
    expect(spy.mock.calls.filter((c) => String(c[0]).includes('opt-out read failed'))).toHaveLength(1)
    spy.mockRestore()
  })
  it('everyone opted out: nothing inserted, nobody emailed, no throw', async () => {
    h.prefs = ['a', 'b', 'c'].map((u) => ({ user_id: u, channel_email: true, prefs: OFF }))
    await notifySupervisors(input('training.exam_failed_final'))
    expect(h.inserted.filter((i) => i.table === 'supervisor_notifications')).toEqual([])
    expect(h.sendEmail).not.toHaveBeenCalled()
  })
  it('legacy path: all opted out does NOT create the "[no supervisors]" admin stand-in', async () => {
    h.dispatch.mockResolvedValue({ mode: 'legacy' })
    h.legacyUsers = ['a', 'b', 'c']
    h.prefs = ['a', 'b', 'c'].map((u) => ({ user_id: u, channel_email: true, prefs: OFF }))
    await notifySupervisors(input('training.exam_failed_final'))
    expect(h.inserted.filter((i) => i.table === 'admin_notifications')).toEqual([])
    expect(h.inserted.filter((i) => i.table === 'supervisor_notifications')).toEqual([])
  })
  it('legacy path with zero resolved supervisors still creates the stand-in (unchanged)', async () => {
    h.dispatch.mockResolvedValue({ mode: 'legacy' })
    h.legacyUsers = []
    await notifySupervisors(input('training.exam_failed_final'))
    expect(h.inserted.filter((i) => i.table === 'admin_notifications')).toHaveLength(1)
  })
})
