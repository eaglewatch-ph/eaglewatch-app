import { beforeEach, describe, expect, it, vi } from 'vitest'

// clearConfirmedCase (clear a CONFIRMED AWOL case by filing the valid leave), PR 4 T17 / Rev 2.3 decided 1: the guard status the case
// was LOADED with is handed to submitMovement as `expectedGuardStatus`. If the guard moved since (the roster import returned him and
// the off-ramp closed the case, another admin filed), the filing is a conflict: nothing is saved and the `awol.clear` audit event,
// which claims the case was cleared, is NOT written. submitMovement is mocked: this file pins what the caller passes and does with
// the answer.

const m = vi.hoisted(() => ({
  submitMovement: vi.fn(),
  logAuditEvent: vi.fn(),
  caseRow: null as Record<string, unknown> | null,
  selects: [] as string[],
}))

vi.mock('@/lib/movements/submit', () => ({ submitMovement: m.submitMovement }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn() }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/audit-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/audit-log')>()),
  logAuditEvent: m.logAuditEvent,
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => null, canViewSection: () => false }))
vi.mock('@/lib/auth', () => ({ requireUser: async () => ({ id: 'user-1' }) }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => new Error('limited'),
}))
vi.mock('@/lib/awol/settings', () => ({ getAwolSettings: async () => ({ dmcGatePolicy: 'strict' }) }))
vi.mock('@/lib/awol/sweep', () => ({ computeGateForGuard: vi.fn() }))
vi.mock('@/lib/awol/letter-generate', () => ({ generateAndStoreLetter: vi.fn() }))
vi.mock('@/lib/awol/discipline-link', () => ({ createIasFromAwolCase: vi.fn() }))
vi.mock('@/lib/awol/returned-queue', () => ({ remailDesync: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) } }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from() {
      const q: Record<string, unknown> = {
        select: (cols: string) => { m.selects.push(cols); return q },
        eq: () => q,
        maybeSingle: async () => ({ data: m.caseRow }),
      }
      return q
    },
  }),
}))

import { clearConfirmedCase } from '../actions'
import { GUARD_STATUS_CHANGED_MESSAGE } from '@/lib/movements/file-movement'

const loaded = (status: string | null | undefined) => ({
  id: 'case-1',
  employee_id: 'guard-1',
  detachment_id: 'det-1',
  closed_at: null,
  confirmed_at: '2026-10-20T00:00:00Z',
  employees: status === undefined ? null : { status },
})

const input = { caseId: 'case-1', leaveType: 'on_sick_leave', startDate: '2026-10-21', endDate: '2026-10-25', reason: 'Medical certificate found' }

beforeEach(() => {
  m.submitMovement.mockReset()
  m.submitMovement.mockResolvedValue({ ok: true, id: 'mov-1', isDuplicate: false })
  m.logAuditEvent.mockReset()
  m.logAuditEvent.mockResolvedValue(undefined)
  m.caseRow = loaded('awol_confirmed')
  m.selects.length = 0
})

describe('clearConfirmedCase passes the loaded guard status as expectedGuardStatus', () => {
  it('loads the guard status with the case and hands it to submitMovement; the clear is audited with the new movement id', async () => {
    const res = await clearConfirmedCase(input)
    expect(res).toEqual({ ok: true })

    expect(m.selects[0]).toMatch(/employees\([^)]*\bstatus\b[^)]*\)/) // the status comes from the same read that proved the case open
    expect(m.submitMovement).toHaveBeenCalledTimes(1)
    const [fd, opts] = m.submitMovement.mock.calls[0] as [FormData, Record<string, unknown>]
    expect(fd.get('movementType')).toBe('on_sick_leave')
    expect(fd.get('guardId')).toBe('guard-1')
    expect(opts).toEqual({ audience: 'admin', revalidate: false, expectedGuardStatus: 'awol_confirmed' })

    expect(m.logAuditEvent).toHaveBeenCalledTimes(1)
    expect(m.logAuditEvent.mock.calls[0][0]).toMatchObject({
      resourceType: 'awol_case',
      resourceId: 'case-1',
      metadata: { leave_type: 'on_sick_leave', movement_id: 'mov-1' },
    })
  })

  it('an empty guard embed passes null (fail closed: submitMovement will conflict), never undefined', async () => {
    m.caseRow = loaded(undefined)
    await clearConfirmedCase(input)
    const opts = m.submitMovement.mock.calls[0][1] as Record<string, unknown>
    expect('expectedGuardStatus' in opts).toBe(true)
    expect(opts.expectedGuardStatus).toBeNull()
  })

  it('CONFLICT: the message comes back unchanged, no retry, and NO awol.clear audit event is written', async () => {
    m.submitMovement.mockResolvedValue({ ok: false, error: GUARD_STATUS_CHANGED_MESSAGE })
    const res = await clearConfirmedCase(input)
    expect(res).toEqual({ ok: false, error: GUARD_STATUS_CHANGED_MESSAGE })
    expect(m.submitMovement).toHaveBeenCalledTimes(1)
    expect(m.logAuditEvent).not.toHaveBeenCalled()
  })

  it('control: a case that is already closed stops before any movement is filed', async () => {
    m.caseRow = { ...loaded('on_duty'), closed_at: '2026-10-21T00:00:00Z' }
    const res = await clearConfirmedCase(input)
    expect(res).toEqual({ ok: false, error: 'Case is already closed.' })
    expect(m.submitMovement).not.toHaveBeenCalled()
  })
})
