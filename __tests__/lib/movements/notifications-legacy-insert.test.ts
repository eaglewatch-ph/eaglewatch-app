// The LEGACY (non-registry) branches of the two movement senders must insert the in-app `notifications` row through the
// SERVICE-ROLE client: since 20261012100100 no session role may INSERT into `notifications`, so a cookie-client insert
// fails with 42501 (logged only) and, in the filer sender, the email leg after it is skipped. Reads stay on the session
// client, except the filer's e-mail address (service role). The recorded `sessionInserts` is the assertion that matters.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const state = vi.hoisted(() => ({
  sessionInserts: [] as unknown[],
  adminInserts: [] as unknown[],
  adminError: null as unknown,
  /** Canned `profiles` rows for the session client; null = the default admin pool. */
  profiles: null as unknown[] | null,
  emailEnabled: false,
  /** Overrides the guard_movement_reports row the senders read; null = the default person-filed row. */
  movement: null as Record<string, unknown> | null,
}))

type Reader = (table: string) => { data: unknown; error?: unknown }

// Chainable, thenable query stub. Every filter returns the builder; await / maybeSingle resolve the table's canned data.
function builder(table: string, read: Reader, onInsert: (rows: unknown) => { error: unknown }) {
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'in', 'overlaps', 'is', 'order', 'limit']) b[m] = () => b
  b.maybeSingle = async () => read(table)
  b.insert = async (rows: unknown) => onInsert(rows)
  b.then = (res: (v: unknown) => unknown) => Promise.resolve(read(table)).then(res)
  return b
}

const sessionRead: Reader = (table) => {
  switch (table) {
    case 'profiles': return { data: state.profiles ?? [{ id: 'admin-1', roles: ['guard'], full_name: 'Actor Name' }] }
    case 'user_notification_preferences': return { data: [] }
    case 'guard_movement_reports':
      return { data: state.movement ?? { submitted_by: 'filer-1', guard_id: 'g1', detachment_id: null, movement_type: 'rbtd', reviewer_notes: null } }
    default: return { data: null }
  }
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => builder(table, (t) => {
      // fireMovementNotification reads the admin pool as a list; the filer sender reads one profile row
      if (t === 'profiles') return { data: Array.isArray(sessionRead(t).data) ? (sessionRead(t).data as unknown[]) : sessionRead(t).data }
      return sessionRead(t)
    }, (rows) => { state.sessionInserts.push({ table, rows }); return { error: { code: '42501' } } }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    from: (table: string) => builder(table, (t) => ({ data: t === 'profiles' ? state.profiles : null }), (rows) => { state.adminInserts.push({ table, rows }); return { error: state.adminError } }),
  }),
}))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: async () => ({ mode: 'legacy' }) }))
vi.mock('@/lib/notifications/registry', () => ({
  getNotificationMeta: async () => (state.emailEnabled ? { enabled: true, channels: ['in_app', 'email'] } : { enabled: false, channels: [] }),
}))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn(async () => {}) }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: vi.fn(async () => {}) }))
vi.mock('@/lib/notifications/email-log', () => ({ logEmailSend: vi.fn(async () => {}) }))

import { fireMovementNotification, fireFilerMovementNotification } from '@/lib/movements/notifications'
import { sendEmail } from '@/lib/notifications/email'

describe('movement notification senders, legacy branch', () => {
  beforeEach(() => {
    state.sessionInserts = []
    state.adminInserts = []
    state.adminError = null
    state.profiles = null
    state.emailEnabled = false
    state.movement = null
    vi.mocked(sendEmail).mockClear()
    vi.unstubAllEnvs()
  })

  it('fireMovementNotification inserts through the admin client, never the session client', async () => {
    await fireMovementNotification('movement_discipline_case_filed', {
      movementId: 'm1', guardId: 'g1', detachmentId: 'd1', movementType: 'rbtd', actorUserId: 'actor-1',
    })
    expect(state.sessionInserts).toEqual([])
    expect(state.adminInserts).toHaveLength(1)
    const ins = state.adminInserts[0] as { table: string; rows: { recipient_id: string; kind: string }[] }
    expect(ins.table).toBe('notifications')
    expect(ins.rows.map(r => [r.recipient_id, r.kind])).toEqual([['admin-1', 'movement_discipline_case_filed']])
  })

  it('fireFilerMovementNotification inserts through the admin client, never the session client', async () => {
    await fireFilerMovementNotification('flagged', { movementId: 'm1', actorUserId: 'actor-1' })
    expect(state.sessionInserts).toEqual([])
    expect(state.adminInserts).toHaveLength(1)
    const ins = state.adminInserts[0] as { table: string; rows: { recipient_id: string; kind: string } }
    expect(ins.table).toBe('notifications')
    expect(ins.rows).toMatchObject({ recipient_id: 'filer-1', kind: 'movement_flagged' })
  })

  // The filer of an auto-filed Resignation is the system account: no inbox, and a flag must not reach supervisors as "your filing" (decision 7).
  it('fireFilerMovementNotification on a system-filed Resignation inserts no notification and sends no email', async () => {
    state.movement = {
      submitted_by: '00000000-0000-0000-0000-0000000005a5', guard_id: 'g1', detachment_id: null, movement_type: 'resigned', reviewer_notes: null,
      notes: 'Auto-filed: last working day passed (11 Dec 2026) with no Resignation movement.',
    }
    await fireFilerMovementNotification('flagged', { movementId: 'm1', actorUserId: 'actor-1' })
    expect(state.sessionInserts).toEqual([])
    expect(state.adminInserts).toEqual([])
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('logs an admin-client insert error with the existing constant message (no throw)', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    state.adminError = { code: '23503' }
    await expect(fireFilerMovementNotification('flagged', { movementId: 'm1', actorUserId: 'actor-1' })).resolves.toBeUndefined()
    expect(spy.mock.calls[0][0]).toBe('[movements/notifications] filer notify insert failed:')
    spy.mockRestore()
  })

  describe('the filer email leg (the step after the admin insert)', () => {
    const arrange = () => {
      vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
      state.emailEnabled = true
      state.profiles = [{ id: 'filer-1', email: 'filer@example.test', roles: ['guard'], full_name: 'Filer Name' }]
    }

    it('fires the email to the filer once the admin-client insert succeeded', async () => {
      arrange()
      await fireFilerMovementNotification('flagged', { movementId: 'm1', actorUserId: 'actor-1' })
      expect(state.sessionInserts).toEqual([])
      expect(state.adminInserts).toHaveLength(1)
      expect(sendEmail).toHaveBeenCalledTimes(1)
      expect(vi.mocked(sendEmail).mock.calls[0][0]).toMatchObject({
        to: 'filer@example.test',
        log: { source: 'personal', kind: 'movement_flagged', resourceType: 'guard_movement', resourceId: 'm1' },
      })
    })

    it('sends no email when the admin-client insert failed (the insert gates the email)', async () => {
      arrange()
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
      state.adminError = { code: '23503' }
      await fireFilerMovementNotification('flagged', { movementId: 'm1', actorUserId: 'actor-1' })
      expect(state.adminInserts).toHaveLength(1)
      expect(sendEmail).not.toHaveBeenCalled()
      spy.mockRestore()
    })
  })
})
