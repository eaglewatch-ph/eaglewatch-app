import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  stamps: [] as Array<Record<string, unknown>>,
  overdueFails: true,
}))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({
      update: (payload: Record<string, unknown>) => ({
        eq: async () => { h.stamps.push(payload); return { error: null } },
      }),
    }),
  }),
}))
vi.mock('@/lib/deployment-soundoff/enabled', () => ({
  isArrivalSoundoffGloballyEnabled: () => true,
  arrivalSweepLookbackDays: () => 3,
}))
vi.mock('@/lib/deployment-soundoff/read', () => ({
  getArrivalObligations: async () => ({
    rows: [{
      movementId: 'm1',
      status: { state: 'overdue', deadline: '2026-11-20T00:00:00.000Z' },
      reminderMinutes: 30,
      escalationTier1Minutes: 30,
      escalationTier2Minutes: 60,
      overdueNotifiedAt: null,
      officerEscalatedAt: null,
      escalatedNotifiedAt: null,
      reminderSentAt: null,
      guardUserId: null,
    }],
  }),
}))
vi.mock('@/lib/deployment-soundoff/notifications', () => ({
  fireArrivalOverdueNotification: async () => { if (h.overdueFails) throw new Error('supervisor lookup failed') },
  fireArrivalReminderNotification: async () => {},
  fireArrivalOfficerEscalationNotification: async () => {},
  fireArrivalManagerEscalationNotification: async () => {},
  flushArrivalEmails: async () => {},
}))

import { runArrivalSweep } from './sweep'

// R2-B1: a persistently failing supervisor lookup (overdue rung) must not block the officer/manager rungs, which need no supervisor lookup.
describe('runArrivalSweep: a failing rung does not block the later rungs', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.stamps = []
    h.overdueFails = true
  })
  it('overdue rung fails: it is left unstamped and counted, the officer and manager rungs still fire and stamp', async () => {
    const res = await runArrivalSweep({ now: '2026-11-20T03:00:00.000Z' })
    expect(res).toMatchObject({ overdueFired: 0, officerEscalationsFired: 1, managerEscalationsFired: 1, errors: 1 })
    expect(h.stamps.map(s => Object.keys(s)[0]).sort()).toEqual(['arrival_escalated_notified_at', 'arrival_escalation_supervisor_at'])
  })
})
