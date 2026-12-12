import { beforeEach, describe, expect, it, vi } from 'vitest'

// runClinicMonthNudge's email cadence slot (#1996) and provider key (#1995). The REAL shared run cadence runs over a stubbed registry read
// and a spied throttle claim/release; only the readers and notifySupervisors are mocked.
const h = vi.hoisted(() => ({
  meta: vi.fn(), claim: vi.fn(), release: vi.fn(), notify: vi.fn(), rows: [] as unknown[],
}))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: h.meta }))
vi.mock('@/lib/notifications/email-throttle', () => ({ claimEmailThrottle: h.claim, releaseEmailThrottle: h.release }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: h.notify }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async () => h.rows }))
vi.mock('../medical-reader', () => ({ medicalTypeIds: async () => ({ ids: ['t1'] }) }))

import { runClinicMonthNudge } from '../clinic-month-fanout'

const SLOT = 'cadence:supervisor:document.clinic_month'
const row = (det: string, emp: string, name: string) => ({ detachment_id: det, employee_id: emp, employee_name: name })

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.meta.mockResolvedValue({ email_digest_cadence: 'weekly' })
  h.claim.mockResolvedValue(true)
  h.notify.mockResolvedValue({ emailSent: true })
  h.rows = [row('d1', 'e1', 'Ana'), row('d2', 'e2', 'Ben')]
})

describe('runClinicMonthNudge: email cadence slot and provider keys', () => {
  it('an email went out for some detachment: the slot is kept', async () => {
    h.notify.mockResolvedValueOnce({ emailSent: false }).mockResolvedValueOnce({ emailSent: true })
    await runClinicMonthNudge({}, '2026-12')
    expect(h.release).not.toHaveBeenCalled()
  })
  it('no detachment emailed anyone: the granted slot is given back', async () => {
    h.notify.mockResolvedValue({ emailSent: false })
    expect(await runClinicMonthNudge({}, '2026-12')).toMatchObject({ detachments: 2, errors: 0 })
    expect(h.release).toHaveBeenCalledWith(SLOT)
  })
  it('nothing to nudge: the claim taken up front is given back too', async () => {
    h.rows = []
    await runClinicMonthNudge({}, '2026-12')
    expect(h.release).toHaveBeenCalledWith(SLOT)
  })
  it('a notify that throws keeps the slot (an email may already have left) and counts as an error', async () => {
    h.notify.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ emailSent: false })
    expect(await runClinicMonthNudge({}, '2026-12')).toMatchObject({ errors: 1 })
    expect(h.release).not.toHaveBeenCalled()
  })
  it('a held gate sends in-app only and releases nothing', async () => {
    h.claim.mockResolvedValue(false)
    h.notify.mockResolvedValue({ emailSent: false })
    await runClinicMonthNudge({}, '2026-12')
    expect(h.notify.mock.calls[0][0].restrictChannels).toEqual(['in_app'])
    expect(h.release).not.toHaveBeenCalled()
  })
  it('passes a provider key base stable per target month and site', async () => {
    await runClinicMonthNudge({}, '2026-12')
    expect(h.notify.mock.calls.map((c) => c[0].idempotencyBase)).toEqual([
      'document.clinic_month:2026-12:d1', 'document.clinic_month:2026-12:d2',
    ])
  })
})
