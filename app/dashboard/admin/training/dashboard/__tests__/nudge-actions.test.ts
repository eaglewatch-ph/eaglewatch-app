// A training nudge reports what really went out to the supervisors (#579).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { notify } = vi.hoisted(() => ({ notify: vi.fn() }))
const EMPLOYEES = [
  { id: 'g1', full_name: 'Sample, Guard One', detachment_id: 'det-1' },
  { id: 'g2', full_name: 'Sample, Guard Two', detachment_id: 'det-2' },
  { id: 'g3', full_name: 'Sample, Guard Three', detachment_id: 'det-2' },
]
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: async () => ({ userId: 'u1', isAdmin: true, isSupervisor: false }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: vi.fn() }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: notify }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({
      select: () => ({
        in: async () => ({ data: EMPLOYEES }),
        eq: () => ({ maybeSingle: async () => ({ data: EMPLOYEES[0] }) }),
      }),
    }),
  }),
}))

import { bulkNudgeTrainingSupervisors, nudgeTrainingSupervisor } from '../nudge-actions'

const IDS = EMPLOYEES.map((e) => e.id)
const sent = { emailSent: false, inAppExpected: true, inAppWritten: true }
const nothingSent = { emailSent: false, inAppExpected: true, inAppWritten: false }
const NONE_SENT = 'No notice was sent. Try again; if it keeps failing, check the notification settings.'
const NOT_SENT = 'The notice was not sent. Try again; if it keeps failing, check the notification settings.'

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  notify.mockReset()
})
afterEach(() => { vi.restoreAllMocks() })

describe('bulkNudgeTrainingSupervisors', () => {
  // The failure caught: every send throws and the button still reads "Nudged 0 detachments", as if it had worked.
  it('is an error when every send throws', async () => {
    notify.mockRejectedValue(new Error('boom'))
    expect(await bulkNudgeTrainingSupervisors(IDS)).toEqual({ ok: false, error: NONE_SENT })
  })

  // The failure caught: the sends resolve with nothing written or emailed (insert failed, kind off, all opted out) and read as sent.
  it('is an error when every send resolves without sending anything', async () => {
    notify.mockResolvedValue(nothingSent)
    expect(await bulkNudgeTrainingSupervisors(IDS)).toEqual({ ok: false, error: NONE_SENT })
  })

  // The failure caught: the guards of a site whose notice never went out are counted as nudged, so nobody chases them again.
  it.each([
    ['throws', () => Promise.reject(new Error('boom'))],
    ['sends nothing', () => Promise.resolve(nothingSent)],
  ])('counts a site whose send %s as skipped', async (_how, fail) => {
    notify.mockImplementation((input: { detachmentId: string }) => (input.detachmentId === 'det-2' ? fail() : Promise.resolve(sent)))
    expect(await bulkNudgeTrainingSupervisors(IDS)).toEqual({ ok: true, data: { guards: 1, detachments: 1, skipped: 2 } })
  })

  // The failure caught: an email-only notice that did go out is reported as a failure, so the supervisor is mailed again on retry.
  it('counts a site that was only emailed as nudged', async () => {
    notify.mockResolvedValue({ emailSent: true, inAppExpected: false, inAppWritten: false })
    expect(await bulkNudgeTrainingSupervisors(IDS)).toEqual({ ok: true, data: { guards: 3, detachments: 2, skipped: 0 } })
  })
})

describe('nudgeTrainingSupervisor', () => {
  // The failure caught: the row's button reads "done" although the send threw or nothing went out.
  it.each([
    ['throws', () => Promise.reject(new Error('boom'))],
    ['sends nothing', () => Promise.resolve(nothingSent)],
  ])('is an error when the send %s', async (_how, fail) => {
    notify.mockImplementation(fail)
    expect(await nudgeTrainingSupervisor('g1')).toEqual({ ok: false, error: NOT_SENT })
  })
})
