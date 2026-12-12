import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createFakeProfilesDb, sortedCopy, TIER_SORTED } from '@/lib/__tests__/helpers/fake-profiles-db'

// The arrival-overdue officer escalation goes to the "deployment officers" =
// the admin pool. The pool follows the admin TIER (admin | super_admin |
// department_manager), not only the 'admin' role mergeAdminRoles injects.

vi.mock('server-only', () => ({}))
let db: ReturnType<typeof createFakeProfilesDb>
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => db.client) }))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: vi.fn(async () => ({ mode: 'legacy' })) }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: vi.fn() }))

import { resolveDispatch } from '@/lib/notifications/dispatch'
import {
  fireArrivalOverdueNotification, fireArrivalOfficerEscalationNotification,
  fireArrivalManagerEscalationNotification, fireArrivalReminderNotification,
} from './notifications'

const obligation = {
  movementId: 'm-1', guardId: 'g-1', detachmentId: 'd-1', guardName: 'G', detachmentName: 'D',
  shift: 'DS', effectiveDate: '2026-10-08', status: { deadline: '2026-10-08T00:00:00Z' },
} as never

beforeEach(() => {
  db = createFakeProfilesDb([
    { id: 'u-admin', roles: ['admin'] },
    { id: 'u-super', roles: ['super_admin'] },
    { id: 'u-dm', roles: ['department_manager'] },
    { id: 'u-sup', roles: ['supervisor'] },
  ])
})

describe('arrival escalation admin pool', () => {
  it('asks for profiles overlapping exactly the three tier roles', async () => {
    await fireArrivalOfficerEscalationNotification(obligation, [])
    const asked = db.rolesFilterArgs('overlaps')
    expect(asked).toHaveLength(1)
    expect(sortedCopy(asked[0])).toEqual(TIER_SORTED)
    expect(db.rolesFilterArgs('contains')).toEqual([])
  })

  it('notifies a super_admin / department_manager who carries no admin role, not a supervisor', async () => {
    await fireArrivalOfficerEscalationNotification(obligation, [])
    const recipients = (db.inserts.notifications as { recipient_id: string }[]).map((r) => r.recipient_id).sort()
    expect(recipients).toEqual(['u-admin', 'u-dm', 'u-super'])
  })
})

// #2521: a registry-routed MIXED audience (supervisors + others) whose supervisor lookup fails. Non-strict resolveDispatch answers the smaller
// audience (the others only); the fire fn would write their rows and return, the sweep would stamp the rung, and the supervisors would never be
// told. Strict makes the same failure a throw, which the sweep's per-rung catch turns into "rung left unstamped, counted, retried next run".
describe('arrival fire functions resolve the registry audience strictly (#2521)', () => {
  beforeEach(() => {
    vi.mocked(resolveDispatch).mockImplementation((async (_s: string, _k: string, _c: unknown, _d: string, strict?: boolean) => {
      if (strict) throw new Error('recipient lookup failed')
      return { mode: 'registry', recipientIds: ['u-others-only'], channels: ['in_app'], emailThrottleSeconds: null, emailFanoutCap: null }
    }) as never)
  })
  const withGuardAccount = { ...(obligation as object), guardUserId: 'u-guard' } as never
  const fires: [string, () => Promise<void>][] = [
    ['overdue', () => fireArrivalOverdueNotification(obligation, [])],
    ['officer escalation', () => fireArrivalOfficerEscalationNotification(obligation, [])],
    ['manager escalation', () => fireArrivalManagerEscalationNotification(obligation, [])],
    ['reminder', () => fireArrivalReminderNotification(withGuardAccount, [])],
  ]
  it.each(fires)('%s: a failed lookup throws and writes no rows to the other recipients', async (_name, fire) => {
    await expect(fire()).rejects.toThrow('recipient lookup failed')
    expect(db.inserts.notifications ?? []).toEqual([])
  })
})
