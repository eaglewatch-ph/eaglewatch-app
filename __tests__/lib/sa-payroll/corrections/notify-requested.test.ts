import { describe, it, expect, vi, beforeEach } from 'vitest'

const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))
const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

import {
  CORRECTION_REQUESTED_KIND, CORRECTION_DECIDED_KIND, correctionRequestedCopy, notifyReviewersOfRequest,
} from '@/lib/sa-payroll/corrections/notify'

const INPUT = { correctionId: 'c-1', saId: 'sa-1', saName: 'Sa Rosa', soundoffId: 'so-1', kind: 'add_end' as const }

beforeEach(() => { notifyAdmins.mockReset().mockResolvedValue(undefined); consoleError.mockClear() })

describe('correctionRequestedCopy', () => {
  it('fixed title and body naming only the SA', () => {
    const c = correctionRequestedCopy({ saName: 'Sa Rosa' })
    expect(c.title).toBe('SA correction requested')
    expect(c.body).toBe('Sa Rosa asked for a payroll correction — review it on SA Payroll → Corrections.')
  })
  it('carries no reason, time or fix kind even when the caller has them to hand', () => {
    const extra = { saName: 'Sa Rosa', reason: 'Phone died at the gate', proposedLocal: '2026-10-13T17:30', kind: 'add_end' } as { saName: string }
    const c = correctionRequestedCopy(extra)
    const text = `${c.title} ${c.body}`
    for (const leak of ['Phone died', '17:30', '2026-10-13', 'add_end', 'add end']) expect(text).not.toContain(leak)
  })
})

describe('notifyReviewersOfRequest', () => {
  it('kind constants', () => {
    expect(CORRECTION_REQUESTED_KIND).toBe('sa_payroll.correction_requested')
    expect(CORRECTION_DECIDED_KIND).toBe('sa_payroll.correction_decided')
  })
  it('calls notifyAdmins with the registry type, the correction as the resource, and an ids-and-kind-only payload', async () => {
    expect(await notifyReviewersOfRequest(INPUT)).toBe(true)
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    const arg = notifyAdmins.mock.calls[0][0]
    expect(arg).toMatchObject({ type: 'sa_payroll.correction_requested', resourceType: 'sa_soundoff_corrections', resourceId: 'c-1', title: 'SA correction requested' })
    expect(arg.payload).toEqual({ correctionId: 'c-1', saId: 'sa-1', soundoffId: 'so-1', kind: 'add_end' })
    expect(arg.body).toBe(correctionRequestedCopy({ saName: 'Sa Rosa' }).body)
    expect(JSON.stringify(arg)).not.toMatch(/reason|proposed/i)
  })
  it('returns false (does not throw) when notifyAdmins rejects, and logs', async () => {
    notifyAdmins.mockRejectedValue(new Error('registry down'))
    await expect(notifyReviewersOfRequest(INPUT)).resolves.toBe(false)
    expect(consoleError).toHaveBeenCalled()
  })
  it('returns false when notifyAdmins throws synchronously', async () => {
    notifyAdmins.mockImplementation(() => { throw new Error('boom') })
    await expect(notifyReviewersOfRequest(INPUT)).resolves.toBe(false)
  })
})
