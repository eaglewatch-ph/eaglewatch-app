import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createFakeProfilesDb, sortedCopy, TIER_SORTED } from '@/lib/__tests__/helpers/fake-profiles-db'

// The legacy movement-notification path notifies the admin pool. The pool is the
// admin TIER (admin | super_admin | department_manager), not only the 'admin'
// role mergeAdminRoles injects.

let db: ReturnType<typeof createFakeProfilesDb>
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => db.client) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => db.client) }))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: vi.fn(async () => ({ mode: 'legacy' })) }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/notifications/email-log', () => ({ logEmailSend: vi.fn() }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn() }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: vi.fn(async () => ({ enabled: true, channels: ['email'] })) }))

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendEmail } from '@/lib/notifications/email'
import { logEmailSend } from '@/lib/notifications/email-log'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { fireMovementNotification, fireFilerMovementNotification } from './notifications'

beforeEach(() => {
  db = createFakeProfilesDb([
    { id: 'u-admin', roles: ['admin'] },
    { id: 'u-super', roles: ['super_admin'] },
    { id: 'u-dm', roles: ['department_manager'] },
    { id: 'u-sup', roles: ['supervisor'] },
  ])
})

const ctx = {
  movementId: 'm-1', guardId: 'g-1', detachmentId: 'd-1', movementType: 'leave', actorUserId: 'u-sup',
}

describe('fireMovementNotification admin pool (legacy path)', () => {
  it('asks for profiles overlapping exactly the three tier roles', async () => {
    await fireMovementNotification('movement_discipline_case_filed', ctx)
    const asked = db.rolesFilterArgs('overlaps')
    expect(asked).toHaveLength(1)
    expect(sortedCopy(asked[0])).toEqual(TIER_SORTED)
    expect(db.rolesFilterArgs('contains')).toEqual([])
  })

  it('notifies a super_admin / department_manager who carries no admin role, not a supervisor', async () => {
    await fireMovementNotification('movement_discipline_case_filed', ctx)
    const recipients = (db.inserts.notifications as { recipient_id: string }[]).map((r) => r.recipient_id).sort()
    expect(recipients).toEqual(['u-admin', 'u-dm', 'u-super'])
  })
})

// The discipline-notice outbox (lib/movements/discipline-notice.ts) stamps a row "sent" only when this resolves true, and its cron has no request session.
describe('fireMovementNotification result and client (the outbox contract)', () => {
  // Catches a swallowed insert error reading as success: the outbox would stamp a notice that was never written and it would be lost for good.
  it('resolves false when the inbox insert fails, true when it is written', async () => {
    expect(await fireMovementNotification('movement_discipline_case_filed', ctx)).toBe(true)
    const real = db.client.from
    db.client.from = ((t: string) => (t === 'notifications' ? { insert: async () => ({ error: { code: 'XX000' } }) } : real(t))) as typeof real
    expect(await fireMovementNotification('movement_discipline_case_filed', ctx)).toBe(false)
  })

  // Catches an unreadable opt-out table reading as "nobody opted out": an admin who switched this notice off would get it and the outbox would stamp it final.
  it.each([['legacy'], ['registry']])('resolves false and writes nothing when the preference read errors (%s path)', async (mode) => {
    if (mode === 'registry') vi.mocked(resolveDispatch).mockResolvedValueOnce({ mode: 'registry', recipientIds: ['u-admin'] } as never)
    const real = db.client.from
    db.client.from = ((t: string) => (t === 'user_notification_preferences'
      ? { select: () => ({ in: async () => ({ data: null, error: { code: 'XX000' } }) }) }
      : real(t))) as typeof real
    expect(await fireMovementNotification('movement_discipline_case_filed', ctx)).toBe(false)
    expect(db.inserts.notifications ?? []).toEqual([])
  })

  // Catches a failed registry / recipient read finishing the notice for a smaller audience: the outbox must get a throw (claim released, retried), so the dispatch runs strict.
  it('resolves the dispatch in strict mode', async () => {
    vi.mocked(resolveDispatch).mockClear()
    await fireMovementNotification('movement_discipline_case_filed', ctx)
    expect(vi.mocked(resolveDispatch).mock.calls[0][4]).toBe(true)
  })

  // Catches the sweep failing under cron: with no cookies the session client cannot be built, so the reads must run on the client the caller passes.
  it('reads with the client it is given and never builds a session client', async () => {
    vi.mocked(createClient).mockClear()
    expect(await fireMovementNotification('movement_discipline_case_filed', ctx, { client: db.client })).toBe(true)
    expect(createClient).not.toHaveBeenCalled()
    expect((db.inserts.notifications as unknown[]).length).toBe(3)
  })
})

// fireFilerMovementNotification skips the self-notify when the FILER is an admin-tier
// user (filerIsAdmin = isAdminRole(filer roles)). A filer holding only
// department_manager / super_admin (no injected 'admin' role) is still an admin; a
// supervisor filer is still notified.
describe('fireFilerMovementNotification filer self-notify (legacy path)', () => {
  const notificationsFor = (filerId: string) => {
    db = createFakeProfilesDb(
      [
        { id: 'u-dm', roles: ['department_manager'], full_name: 'DM' },
        { id: 'u-super', roles: ['super_admin'], full_name: 'Super' },
        { id: 'u-sup', roles: ['supervisor'], full_name: 'Sup' },
        { id: 'u-actor', roles: ['admin'], full_name: 'Actor' },
      ],
      { guard_movement_reports: [{ submitted_by: filerId, guard_id: 'g-1', detachment_id: null, movement_type: 'leave', reviewer_notes: null }] },
    )
    return db
  }
  const args = { movementId: 'm-1', actorUserId: 'u-actor' }

  it.each([
    ['department_manager-only', 'u-dm'],
    ['super_admin-only', 'u-super'],
  ])('does not notify a %s filer about their own movement', async (_n, filerId) => {
    notificationsFor(filerId)
    await fireFilerMovementNotification('acknowledged', args)
    expect(db.inserts.notifications ?? []).toEqual([])
  })

  it('still notifies a supervisor filer', async () => {
    notificationsFor('u-sup')
    await fireFilerMovementNotification('acknowledged', args)
    expect((db.inserts.notifications as { recipient_id: string }[]).map((r) => r.recipient_id)).toEqual(['u-sup'])
  })
})

// Catches movement e-mails stopping: the filer's address is read by the server, and a read that did not answer is not "no address".
describe('filer e-mail address', () => {
  // Two different clients: the session one is refused the address column, only the service-role one answers it.
  function arrange(addressRead: () => Promise<unknown>) {
    db = createFakeProfilesDb(
      [{ id: 'u-sup', roles: ['supervisor'], full_name: 'Sup' }, { id: 'u-actor', roles: ['admin'], full_name: 'Actor' }],
      { guard_movement_reports: [{ submitted_by: 'u-sup', guard_id: 'g-1', detachment_id: null, movement_type: 'leave', reviewer_notes: null }] },
    )
    const refused = { in: async () => ({ data: null, error: { code: '42501' }, status: 403 }) }
    const session = {
      from: (t: string) => (t === 'profiles' ? { select: (cols: string) => (/\bemail\b/.test(cols) ? refused : db.client.from(t).select(cols)) } : db.client.from(t)),
    }
    const admin = { from: (t: string) => (t === 'profiles' ? { select: () => ({ in: addressRead }) } : db.client.from(t)) }
    vi.mocked(createClient).mockResolvedValueOnce(session as never)
    vi.mocked(createAdminClient).mockImplementation(() => admin as never)
  }
  const flag = () => fireFilerMovementNotification('flagged', { movementId: 'm-1', actorUserId: 'u-actor' })

  beforeEach(() => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
    vi.mocked(sendEmail).mockReset().mockResolvedValue(undefined as never)
    vi.mocked(logEmailSend).mockReset()
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    vi.mocked(createAdminClient).mockImplementation(() => db.client as never)
  })

  it('mails the address the service-role client read', async () => {
    arrange(async () => ({ data: [{ id: 'u-sup', email: 'filer+synthetic@example.invalid' }], error: null, status: 200 }))
    await flag()
    expect(vi.mocked(sendEmail).mock.calls.map((c) => c[0].to)).toEqual(['filer+synthetic@example.invalid'])
    expect(logEmailSend).not.toHaveBeenCalled()
  })

  it.each([
    ['an error', async () => ({ data: null, error: { code: '57014' }, status: 500 })],
    ['no reply', async () => ({ data: null, error: null, status: 0 })],
    ['a rejected read', async () => { throw new TypeError('fetch failed') }],
  ] as Array<[string, () => Promise<unknown>]>)('%s is logged as an error, never as no_address', async (_name, read) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    arrange(read)
    await flag()
    expect(logged).toHaveBeenCalledWith('[movements/notifications] recipient address read failed', expect.objectContaining({ movementId: 'm-1' }))
    expect(sendEmail).not.toHaveBeenCalled()
    expect(logEmailSend).not.toHaveBeenCalled()
  })
})
