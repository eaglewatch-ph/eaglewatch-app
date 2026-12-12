import { beforeEach, describe, expect, it, vi } from 'vitest'

// The daily expiring-documents-sweep route: the reminder sweep, the guard nudge and (last) the licence notice sweep. The licence sweep never
// blocks the other two and a failure only marks the run degraded.

const h = vi.hoisted(() => ({
  reminder: vi.fn(),
  nudge: vi.fn(),
  licence: vi.fn(),
  resignation: vi.fn(),
  movements: vi.fn(),
  sb: { marker: 'sb' } as Record<string, unknown>,
}))

vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: (sb: unknown, req: Request) => unknown) => (req: Request) => handler(h.sb, req),
}))
vi.mock('@/lib/cron-health/registry', () => ({ expiringDocumentsSweep: {} }))
vi.mock('@/lib/employees/document-reminder-sweep', () => ({ runDocumentReminderSweep: h.reminder }))
vi.mock('@/lib/doc201/guard-nudge', () => ({ runGuardDocNudge: h.nudge }))
vi.mock('@/lib/doc201/licence-notice-sweep', () => ({ runLicenceNoticeSweep: h.licence }))

vi.mock('@/lib/employees/resignation-notices', async (orig) => ({ ...(await orig<typeof import('@/lib/employees/resignation-notices')>()), runResignationNotices: h.resignation, runResignationOverdueMovements: h.movements }))

import { GET } from '../route'
const run = () => GET(new Request('http://x/api/cron/expiring-documents-sweep')) as unknown as Promise<Record<string, unknown>>

const LICENCE = {
  rows: 3, members: 5, droppedMembers: 0, suppressedRows: 0, hrUnreachable: 0, claimed: 3, inAppSent: 2, emailSent: 1, emailRetry: 0,
  suppressedRegistryOff: 0, suppressedEmail: 0, suppressedByRpc: 0, membersChanged: 0, staleClaims: 0, errors: 0, timeBudgetHit: false, backlog: false, results: [],
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.reminder.mockResolvedValue({ remindersSent: 4 })
  h.nudge.mockResolvedValue({ candidates: 2, nudgedGuards: 2, errors: 0 })
  h.licence.mockResolvedValue(LICENCE)
  h.resignation.mockResolvedValue({ sent: 2, skipped: 0, failed: 0, noHr: 0, disabled: 0 })
  h.movements.mockResolvedValue({ filed: 1, withdrawn: 0, cancelled: 0, skipped: 0, failed: 0, noSite: 0, openExit: 0, noticesSkipped: 0, noticeFailed: 0 })
  h.sb = { marker: 'sb' }
})

describe('expiring-documents-sweep route', () => {
  it('calls the licence prune once a day, and a failing prune (error reply or throw) never changes the sweep result', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: 3, error: null })
    h.sb = { marker: 'sb', rpc }
    const ok = await run()
    expect(rpc).toHaveBeenCalledWith('licence_posting_prune')
    for (const failing of [vi.fn().mockResolvedValue({ data: null, error: { code: 'X' } }), vi.fn().mockRejectedValue(new Error('boom'))]) {
      h.sb = { marker: 'sb', rpc: failing }
      const out = await run()
      expect(out).toEqual(ok)
    }
  })
  it('runs the licence sweep last, with the route budget, and reports its counts', async () => {
    const out = await run()
    expect(h.licence).toHaveBeenCalledTimes(1)
    const [sb, opts] = h.licence.mock.calls[0]
    expect(sb).toEqual({ marker: 'sb' })
    expect(opts.deadlineMs).toBeGreaterThan(Date.now() + 200_000)
    expect(opts.deadlineMs).toBeLessThanOrEqual(Date.now() + 240_000)
    expect(out).toMatchObject({ remindersSent: 4, nudgeCandidates: 2, licenceRows: 3, licenceInAppSent: 2, licenceEmailSent: 1 })
    expect(out.degraded).toBeUndefined()
  })

  it('a thrown licence sweep returns degraded and still the reminder sweep and nudge results', async () => {
    h.licence.mockRejectedValue(new Error('boom'))
    const out = await run()
    expect(out).toMatchObject({ remindersSent: 4, nudgeCandidates: 2, degraded: true })
    expect(String(out.degraded_detail)).toContain('licence_sweep_failed')
  })

  it('unreachable HR is degraded with the constant detail', async () => {
    h.licence.mockResolvedValue({ ...LICENCE, hrUnreachable: 1 })
    const out = await run()
    expect(out.degraded).toBe(true)
    expect(String(out.degraded_detail)).toContain('licence_hr_unreachable')
  })

  it('a nudge failure and a licence problem are both listed', async () => {
    h.nudge.mockRejectedValue(new Error('nudge broke'))
    h.licence.mockResolvedValue({ ...LICENCE, errors: 2 })
    const out = await run()
    expect(String(out.degraded_detail)).toContain('nudge broke')
    expect(String(out.degraded_detail)).toContain('licence_row_errors')
  })

  it('#2607: the resignation reminder stage runs with the caller client and reports its counts; a quiet run is not degraded', async () => {
    const out = await run()
    expect(h.resignation).toHaveBeenCalledWith(h.sb, expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/))
    expect(out).toMatchObject({ resignationSent: 2, resignationFailed: 0 })
    expect(out.degraded).toBeUndefined()
  })

  it('#2607: a failed recipient, a filing with no HR, or a thrown stage each mark the run degraded and never block the rest', async () => {
    h.resignation.mockResolvedValue({ sent: 1, skipped: 0, failed: 1, noHr: 1, disabled: 0 })
    let out = await run()
    expect(String(out.degraded_detail)).toContain('resignation_notice_errors')
    expect(String(out.degraded_detail)).toContain('resignation_no_hr')
    h.resignation.mockRejectedValue(new Error('boom'))
    out = await run()
    expect(out).toMatchObject({ remindersSent: 4, degraded: true })
    expect(String(out.degraded_detail)).toContain('resignation_notices_failed')
  })

  // The filing must run first (so the reminder sees the waiting movement) and both stages must agree on "today" (a run straddling midnight must not
  // file for one day and remind for the next).
  it('#2607: the filing stage runs BEFORE the reminder stage with the SAME PHT day', async () => {
    const order: string[] = []
    h.movements.mockImplementation(async () => { order.push('movements'); return { filed: 1, withdrawn: 0, cancelled: 0, skipped: 0, failed: 0, noSite: 0, openExit: 0, noticesSkipped: 0, noticeFailed: 0 } })
    h.resignation.mockImplementation(async () => { order.push('notices'); return { sent: 0, skipped: 0, failed: 0, noHr: 0, disabled: 0 } })
    const out = await run()
    expect(order).toEqual(['movements', 'notices'])
    expect(h.movements.mock.calls[0][1]).toBe(h.resignation.mock.calls[0][1])
    expect(out).toMatchObject({ resignationFiled: 1 })
    expect(out.degraded).toBeUndefined()
  })

  it('#2607: a throwing filing stage still runs the reminders and marks the run degraded; "not installed" is not degraded', async () => {
    h.movements.mockRejectedValue(new Error('boom'))
    let out = await run()
    expect(h.resignation).toHaveBeenCalledTimes(1)
    expect(out).toMatchObject({ degraded: true })
    expect(String(out.degraded_detail)).toContain('resignation_movements_failed')
    h.movements.mockResolvedValue({ installed: false, letterActive: false })
    out = await run()
    expect(out.degraded).toBeUndefined()
    expect(out.resignationMovementDetail).toBe('resignation_movements_not_installed')
    // #2859: the same answer once the letter type is active (the function went missing after activation) turns the run red
    h.movements.mockResolvedValue({ installed: false, letterActive: true })
    out = await run()
    expect(out).toMatchObject({ degraded: true })
    expect(String(out.degraded_detail)).toContain('resignation_movements_not_installed')
  })
  it('#2607: a guard with no site or a leftover open exit is named in the detail but does not turn the run red', async () => {
    h.movements.mockResolvedValue({ filed: 0, withdrawn: 0, cancelled: 0, skipped: 0, failed: 0, noSite: 2, openExit: 1, noticesSkipped: 0, noticeFailed: 0 })
    const out = await run()
    expect(out.degraded).toBeUndefined()
    expect(out.resignationMovementDetail).toBe('resignation_movement_no_site; resignation_movement_open_exit')
  })
})
