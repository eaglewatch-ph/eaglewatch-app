import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createFakeProfilesDb, sortedCopy, TIER_SORTED } from '@/lib/__tests__/helpers/fake-profiles-db'

// A filed guard request notifies the admin pool. The pool is the admin TIER
// (admin | super_admin | department_manager), not only the 'admin' role
// mergeAdminRoles injects.

let db: ReturnType<typeof createFakeProfilesDb>
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => db.client) }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/notifications/email-log', () => ({ logEmailSend: vi.fn() }))
vi.mock('@/lib/notifications/dispatch', () => ({
  resolveDispatch: vi.fn(async () => ({ mode: 'legacy', channels: [], emailFanoutCap: null })),
  isKindDisabled: vi.fn(async () => false),
}))

import { fanOutNotifications } from './notifications'

beforeEach(() => {
  db = createFakeProfilesDb([
    { id: 'u-admin', roles: ['admin'] },
    { id: 'u-super', roles: ['super_admin'] },
    { id: 'u-dm', roles: ['department_manager'] },
    { id: 'u-sup', roles: ['supervisor'] },
  ])
})

const request = {
  id: 'r-1', request_type: 'vacation_leave', subject_guard_id: 'g-1', filing_supervisor_id: null,
  detachment_id: 'd-1', start_date: '2026-10-10', end_date: '2026-10-12', status: 'pending',
} as never

describe('fanOutNotifications admin pool', () => {
  it('asks for profiles overlapping exactly the three tier roles', async () => {
    await fanOutNotifications(request, 'filed')
    const asked = db.rolesFilterArgs('overlaps')
    expect(asked).toHaveLength(1)
    expect(sortedCopy(asked[0])).toEqual(TIER_SORTED)
    expect(db.rolesFilterArgs('contains')).toEqual([])
  })

  it('notifies a super_admin / department_manager who carries no admin role, not a supervisor', async () => {
    await fanOutNotifications(request, 'filed')
    const recipients = (db.inserts.notifications as { recipient_id: string }[]).map((r) => r.recipient_id).sort()
    expect(recipients).toEqual(['u-admin', 'u-dm', 'u-super'])
  })
})
