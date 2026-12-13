import { describe, it, expect, vi, beforeEach } from 'vitest'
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

import { createClient } from '@/lib/supabase/server'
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
