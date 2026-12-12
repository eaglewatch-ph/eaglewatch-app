import { beforeEach, describe, expect, it, vi } from 'vitest'

// AWOL confirm (confirmAwolCase + bulkConfirmAwolCases, both through confirmCore), PR 4 T17 / Rev 2.3 decided 1: the guard status the
// case was LOADED with is handed to submitMovement as `expectedGuardStatus`. A guard that moved since (the roster import returned him,
// another admin filed) is a conflict BEFORE the case is stamped confirmed, so the case stays unconfirmed and nobody is told the post
// is vacated. The movement call is mocked: this file pins what the caller passes and what it does with the answer.

const m = vi.hoisted(() => ({
  submitMovement: vi.fn(),
  notifySupervisors: vi.fn(),
  logAuditEvent: vi.fn(),
  cases: [] as Array<Record<string, unknown>>,
  selects: [] as string[],
  updates: [] as Array<{ table: string; patch: Record<string, unknown>; eqs: Array<[string, unknown]> }>,
  settingsFail: false,
}))

vi.mock('@/lib/movements/submit', () => ({ submitMovement: m.submitMovement }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: m.notifySupervisors }))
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
vi.mock('@/lib/awol/settings', () => ({
  getAwolSettings: async () => { if (m.settingsFail) throw new Error('settings read failed'); return { dmcGatePolicy: 'strict' } },
}))
vi.mock('@/lib/awol/sweep', () => ({ computeGateForGuard: vi.fn() }))
vi.mock('@/lib/awol/letter-generate', () => ({ generateAndStoreLetter: vi.fn() }))
vi.mock('@/lib/awol/discipline-link', () => ({ createIasFromAwolCase: vi.fn() }))
vi.mock('@/lib/awol/returned-queue', () => ({ remailDesync: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) } }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from(table: string) {
      const eqs: Array<[string, unknown]> = []
      let patch: Record<string, unknown> | null = null
      const q: Record<string, unknown> = {
        select: (cols: string) => { m.selects.push(cols); return q },
        update: (p: Record<string, unknown>) => { patch = p; return q },
        eq: (col: string, val: unknown) => { eqs.push([col, val]); return q },
        in: (_col: string, ids: string[]) => { eqs.push(['in', ids]); return q },
        maybeSingle: async () => {
          const id = eqs.find(([c]) => c === 'id')?.[1]
          return { data: m.cases.find((c) => c.id === id) ?? null }
        },
        then: (resolve: (v: unknown) => unknown) => {
          if (patch) {
            m.updates.push({ table, patch, eqs })
            return resolve({ error: null })
          }
          const ids = (eqs.find(([c]) => c === 'in')?.[1] as string[] | undefined) ?? []
          return resolve({ data: m.cases.filter((c) => ids.includes(c.id as string)), error: null })
        },
      }
      return q
    },
  }),
}))

import { bulkConfirmAwolCases, confirmAwolCase } from '../actions'
import { GUARD_STATUS_CHANGED_MESSAGE } from '@/lib/movements/file-movement'

const caseRow = (id: string, status: string | null | undefined, over: Record<string, unknown> = {}) => ({
  id,
  employee_id: `guard-of-${id}`,
  detachment_id: 'det-1',
  hold_state: 'eligible',
  confirmed_at: null,
  closed_at: null,
  last_duty_date: '2026-10-20',
  // undefined = the embed is missing altogether (a guard row the read could not see); null/a status = a loaded guard
  employees: status === undefined ? null : { full_name: `Guard ${id}`, guard_code: `G-${id}`, status },
  detachments: { name: 'Site A' },
  ...over,
})

/** The options object of the submitMovement call made for the movement of `guardId`. */
function optsFor(guardId: string) {
  const call = m.submitMovement.mock.calls.find(([fd]) => (fd as FormData).get('guardId') === guardId)
  expect(call, `a submitMovement call for ${guardId}`).toBeDefined()
  return call![1] as Record<string, unknown>
}
const caseUpdates = () => m.updates.filter((u) => u.table === 'awol_cases')

beforeEach(() => {
  m.submitMovement.mockReset()
  m.submitMovement.mockResolvedValue({ ok: true, id: 'mov-1', isDuplicate: false })
  m.notifySupervisors.mockReset()
  m.notifySupervisors.mockResolvedValue(undefined)
  m.logAuditEvent.mockReset()
  m.logAuditEvent.mockResolvedValue(undefined)
  m.cases = []
  m.selects.length = 0
  m.updates.length = 0
  m.settingsFail = false
})

describe('confirmAwolCase passes the loaded guard status as expectedGuardStatus', () => {
  it('loads the guard status with the case and hands it to submitMovement; the case is confirmed', async () => {
    m.cases = [caseRow('c1', 'awol_unverified')]
    const res = await confirmAwolCase({ caseId: 'c1', reason: 'plain' })
    expect(res).toEqual({ ok: true })

    expect(m.selects[0]).toMatch(/employees\([^)]*\bstatus\b[^)]*\)/) // the status comes from the same read that proved the case open
    expect(m.submitMovement).toHaveBeenCalledTimes(1)
    const [fd, opts] = m.submitMovement.mock.calls[0] as [FormData, Record<string, unknown>]
    expect(fd.get('movementType')).toBe('awol_confirmed')
    expect(opts).toEqual({ audience: 'admin', revalidate: false, expectedGuardStatus: 'awol_unverified' })

    expect(caseUpdates()).toHaveLength(1)
    expect(caseUpdates()[0].patch).toMatchObject({ reason: 'plain', confirmed_by: 'user-1' })
    expect(m.notifySupervisors).toHaveBeenCalledTimes(1)
  })

  it('an empty guard embed passes null (fail closed: submitMovement will conflict), never undefined', async () => {
    m.cases = [caseRow('c1', undefined)]
    await confirmAwolCase({ caseId: 'c1', reason: 'plain' })
    expect(m.submitMovement).toHaveBeenCalledTimes(1) // shouldSkipConfirmMovement(null) is false: the compare runs
    const opts = optsFor('guard-of-c1')
    expect('expectedGuardStatus' in opts).toBe(true)
    expect(opts.expectedGuardStatus).toBeNull()
  })

  it('a guard with a null status column passes null as well', async () => {
    m.cases = [caseRow('c1', null)]
    await confirmAwolCase({ caseId: 'c1', reason: 'plain' })
    expect(optsFor('guard-of-c1').expectedGuardStatus).toBeNull()
  })

  it('CONFLICT: the case is NOT confirmed, nobody is notified, nothing is audited, the message is returned unchanged', async () => {
    m.cases = [caseRow('c1', 'awol_unverified')]
    m.submitMovement.mockResolvedValue({ ok: false, error: GUARD_STATUS_CHANGED_MESSAGE })
    const res = await confirmAwolCase({ caseId: 'c1', reason: 'plain' })
    expect(res).toEqual({ ok: false, error: GUARD_STATUS_CHANGED_MESSAGE })
    expect(m.submitMovement).toHaveBeenCalledTimes(1) // no retry
    expect(caseUpdates()).toEqual([])
    expect(m.notifySupervisors).not.toHaveBeenCalled()
    expect(m.logAuditEvent).not.toHaveBeenCalled()
  })

  it('control: a guard already at awol_notice_sent skips the movement (no submitMovement, so nothing to compare) and still confirms', async () => {
    m.cases = [caseRow('c1', 'awol_notice_sent')]
    const res = await confirmAwolCase({ caseId: 'c1', reason: 'plain' })
    expect(res).toEqual({ ok: true })
    expect(m.submitMovement).not.toHaveBeenCalled()
    expect(caseUpdates()).toHaveLength(1)
  })
})

describe('bulkConfirmAwolCases passes each case its own loaded status', () => {
  it('every submitMovement call carries the status of ITS case; a conflict fails only that case (not confirmed, no notify)', async () => {
    m.cases = [caseRow('c1', 'awol_unverified'), caseRow('c2', 'on_duty'), caseRow('c3', undefined)]
    m.submitMovement.mockImplementation(async (fd: FormData) =>
      fd.get('guardId') === 'guard-of-c2'
        ? { ok: false, error: GUARD_STATUS_CHANGED_MESSAGE } // c2's guard moved after the bulk load
        : { ok: true, id: 'mov-1', isDuplicate: false })

    const res = await bulkConfirmAwolCases(['c1', 'c2', 'c3'], 'plain')
    expect(res).toEqual({
      ok: true,
      data: {
        confirmed: 2,
        skipped: [],
        failed: [{ key: 'G-c2', error: GUARD_STATUS_CHANGED_MESSAGE }],
      },
    })

    expect(m.submitMovement).toHaveBeenCalledTimes(3)
    expect(optsFor('guard-of-c1').expectedGuardStatus).toBe('awol_unverified')
    expect(optsFor('guard-of-c2').expectedGuardStatus).toBe('on_duty')
    expect(optsFor('guard-of-c3').expectedGuardStatus).toBeNull()

    // Only the two cases whose movement committed are stamped confirmed; the conflicted one is not.
    const stamped = caseUpdates().map((u) => u.eqs.find(([c]) => c === 'id')?.[1]).sort()
    expect(stamped).toEqual(['c1', 'c3'])
    // ... and only they are announced.
    expect(m.notifySupervisors).toHaveBeenCalledTimes(2)
    expect(m.notifySupervisors.mock.calls.map(([a]) => (a as { payload: { case_id: string } }).payload.case_id).sort()).toEqual(['c1', 'c3'])
  })
})

describe('a failed settings read does not turn into the strict DMC rule', () => {
  it('confirmAwolCase fails with a plain message and confirms nothing', async () => {
    // Defaulting to strict would tell a warn-only office that a case is blocked by a rule it did not choose; the officer must retry instead.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    m.settingsFail = true
    m.cases = [caseRow('c1', 'awol_unverified', { hold_state: 'dmc_hold' })]
    const res = await confirmAwolCase({ caseId: 'c1', reason: 'plain' })
    expect(res).toEqual({ ok: false, error: expect.stringContaining('Couldn\'t read the DMC setting') })
    expect(m.submitMovement).not.toHaveBeenCalled()
    expect(caseUpdates()).toHaveLength(0)
  })

  it('bulkConfirmAwolCases fails the whole run the same way, skipping nobody as "DMC not signed"', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    m.settingsFail = true
    m.cases = [caseRow('c1', 'awol_unverified', { hold_state: 'dmc_hold' })]
    const res = await bulkConfirmAwolCases(['c1'], 'plain')
    expect(res).toEqual({ ok: false, error: expect.stringContaining('Couldn\'t read the DMC setting') })
    expect(m.submitMovement).not.toHaveBeenCalled()
  })
})
