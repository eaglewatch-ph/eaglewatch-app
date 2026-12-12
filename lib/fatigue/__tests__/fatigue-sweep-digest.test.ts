import { describe, it, expect, vi, beforeEach } from 'vitest'

// The REAL run cadence (createDigestRunCadence + its release rule) runs over a stubbed registry/claim; only the I/O edges are mocked.
vi.mock('server-only', () => ({}))
vi.mock('@/lib/datetime/pht', async (orig) => ({ ...(await orig<typeof import('@/lib/datetime/pht')>()), todayPHT: () => '2026-10-12' }))
const names = { data: [] as unknown[] }
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: () => { const q = { select: () => q, in: async () => names }; return q } }),
}))
const fetchAllRows = vi.fn()
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: (...a: unknown[]) => fetchAllRows(...a) }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
const notifySupervisors = vi.fn()
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: (...a: unknown[]) => notifySupervisors(...a) }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ email_digest_cadence: 'weekly' }) }))
const claim = vi.fn()
const release = vi.fn()
vi.mock('@/lib/notifications/email-throttle', () => ({ claimEmailThrottle: (...a: unknown[]) => claim(...a), releaseEmailThrottle: (...a: unknown[]) => release(...a) }))

import { runFatigueDigestSweep } from '../fatigue-sweep'

const SLOT = 'cadence:supervisor:guard.fatigue_digest'
const row = (guard: string, det: string) => ({ guard_id: guard, detachment_id: det, latest_work_date: '2026-10-12', current_duty_streak: 10, shift: 'DS', streak_start_evidence: 'worked' })

beforeEach(() => {
  vi.clearAllMocks()
  claim.mockResolvedValue(true)
  release.mockResolvedValue(undefined)
  notifySupervisors.mockResolvedValue({ emailSent: true })
  fetchAllRows.mockResolvedValue([row('g1', 'd1'), row('g2', 'd2')])
})

describe('runFatigueDigestSweep: the email cadence slot (#1996) and provider key (#1995)', () => {
  it('claims one slot for the whole run and keeps it when an email went out', async () => {
    expect(await runFatigueDigestSweep()).toMatchObject({ detachments: 2, errors: 0 })
    expect(claim).toHaveBeenCalledTimes(1)
    expect(release).not.toHaveBeenCalled()
  })
  it('keeps the slot when only one of the detachments emailed anyone', async () => {
    notifySupervisors.mockResolvedValueOnce({ emailSent: false }).mockResolvedValueOnce({ emailSent: true })
    await runFatigueDigestSweep()
    expect(release).not.toHaveBeenCalled()
  })
  it('gives the slot back once, at the end, when no detachment emailed anyone', async () => {
    notifySupervisors.mockResolvedValue({ emailSent: false })
    await runFatigueDigestSweep()
    expect(release).toHaveBeenCalledTimes(1)
    expect(release).toHaveBeenCalledWith(SLOT)
  })
  it('keeps the slot when a send threw (an email may already have left)', async () => {
    notifySupervisors.mockRejectedValue(new Error('boom'))
    expect(await runFatigueDigestSweep()).toMatchObject({ errors: 2 })
    expect(release).not.toHaveBeenCalled()
  })
  it('nothing to send: no slot was claimed, none is released', async () => {
    fetchAllRows.mockResolvedValue([])
    await runFatigueDigestSweep()
    expect(claim).not.toHaveBeenCalled()
    expect(release).not.toHaveBeenCalled()
  })
  it('passes a provider key base per day and detachment', async () => {
    await runFatigueDigestSweep()
    expect(notifySupervisors.mock.calls.map((c) => (c[0] as { idempotencyBase: string }).idempotencyBase).sort())
      .toEqual(['guard.fatigue_digest:2026-10-12:d1', 'guard.fatigue_digest:2026-10-12:d2'])
  })
})
