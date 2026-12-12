import { beforeEach, describe, expect, it, vi } from 'vitest'

// approveBatch when a filing comes back as a GUARD STATUS CONFLICT (PR 4 T9 / Rev 2.3 decided 1 (c); no server-action test existed
// for approveBatch before). The batch loads every notice with its case and the guard's status (`awol_cases(..., employees(status))`)
// and passes that status to submitMovement as `expectedGuardStatus`. submitMovement answers the conflict message when the guard moved
// since (the roster import returned him and the off-ramp closed the case, or another admin filed): nothing was saved, so the notice
// must stay unstamped (approved_at NULL), the sequence must not be bumped, the case must not be closed, the notice is detached into a
// later batch (`failed`), an `awol.notice.movement_error` event is logged, and the loop goes on with the next notice. A conflict is
// never retried. submitMovement is mocked (its own compare is pinned in __tests__/lib/movements/submit-atomic.test.ts); a control
// proves the fake database does record the stamp and the bump when the filing commits, so the "not stamped" assertions can fail.

const m = vi.hoisted(() => ({
  submitMovement: vi.fn(),
  logAuditEvent: vi.fn(),
  notifyAdmins: vi.fn(),
  createIasFromAwolCase: vi.fn(),
  notices: [] as Array<Record<string, unknown>>,
  updates: [] as Array<{ table: string; patch: Record<string, unknown>; filters: Array<[string, string, unknown]> }>,
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/movements/submit', () => ({ submitMovement: m.submitMovement }))
vi.mock('@/lib/audit-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/audit-log')>()),
  logAuditEvent: m.logAuditEvent,
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: async () => ({ ok: true, access: { userId: 'e17e17e1-0000-4000-8000-0000000000a1' } }) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => null, canViewSection: () => false }))
vi.mock('@/lib/awol/batch-due', () => ({ computeWhoIsDue: vi.fn(), getMondayOfWeek: vi.fn() }))
vi.mock('@/lib/awol/batch-queries', () => ({ loadDueItems: vi.fn() }))
vi.mock('@/lib/awol/letter-generate', () => ({ generateAndStoreLetter: vi.fn() }))
vi.mock('@/lib/awol/transmittal-generate', () => ({ generateAndStoreTransmittal: async () => undefined }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: m.notifyAdmins }))
vi.mock('@/lib/awol/deadline', () => ({ approvalDeadline: vi.fn() }))
vi.mock('@/lib/awol/discipline-link', () => ({ createIasFromAwolCase: m.createIasFromAwolCase }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) } }),
}))
vi.mock('@/lib/supabase/admin', () => { const mod = {
  createAdminClient: () => ({
    from(table: string) {
      const filters: Array<[string, string, unknown]> = []
      let patch: Record<string, unknown> | null = null
      let selectedAfterUpdate = false
      let selectCols = ''
      const q: Record<string, unknown> = {}
      for (const op of ['eq', 'is', 'in', 'not', 'gte', 'order', 'limit']) {
        q[op] = (col: string, val: unknown) => { filters.push([op, col, val]); return q }
      }
      q.select = (cols?: string) => { selectCols = cols ?? ''; if (patch) selectedAfterUpdate = true; return q }
      q.update = (p: Record<string, unknown>) => { patch = p; return q }
      q.maybeSingle = async () => ({ data: null })
      q.then = (resolve: (v: unknown) => unknown) => {
        if (patch) {
          m.updates.push({ table, patch, filters })
          // The atomic claim of the draft batch is the only update that reads its row back.
          return resolve(selectedAfterUpdate ? { data: [{ id: 'batch-1', week_of: '2026-11-02' }], error: null } : { error: null })
        }
        if (table === 'awol_notices') {
          // PostgREST only returns the embeds the select text asks for: a guard status that the select does not embed is never loaded.
          const embedsStatus = /awol_cases\([^)]*employees\(status\)/.test(selectCols)
          const rows = m.notices.map((n) => {
            const c = n.awol_cases as Record<string, unknown>
            if (embedsStatus) return n
            const { employees: _dropped, ...rest } = c
            void _dropped
            return { ...n, awol_cases: rest }
          })
          return resolve({ data: rows, error: null })
        }
        return resolve({ data: [], error: null }) // riders, sub-reason lookup, names: none
      }
      return q
    },
  }),
}; return { ...mod, createAdminClientAs: () => mod.createAdminClient() } })

import { approveBatch } from '../actions'
import { AUDIT_ACTIONS } from '@/lib/audit-log'
import { GUARD_STATUS_CHANGED_MESSAGE } from '@/lib/movements/file-movement'

type Opts = { audience: string; revalidate: boolean; expectedGuardStatus: string | null }

/** A loaded notice: the case is open, the embed carries the guard's status as of the batch load. */
const notice = (id: string, sequence: number, status: string | null | undefined) => ({
  id,
  sequence,
  case_id: `case-${id}`,
  pdf_path: `letters/${id}.pdf`,
  awol_cases: {
    employee_id: `guard-${id}`,
    detachment_id: 'det-1',
    current_notice_sequence: sequence - 1,
    closed_at: null,
    created_at: '2026-10-01T00:00:00.000Z', // the episode start (the idempotency pre-check bounds its search with it)
    employees: status === undefined ? null : { status },
  },
})

const optsFor = (guardId: string): Opts => {
  const call = m.submitMovement.mock.calls.find(([fd]) => (fd as FormData).get('guardId') === guardId)
  expect(call, `a submitMovement call for ${guardId}`).toBeDefined()
  return call![1] as Opts
}
const callsFor = (guardId: string) => m.submitMovement.mock.calls.filter(([fd]) => (fd as FormData).get('guardId') === guardId)

const idEq = (u: { filters: Array<[string, string, unknown]> }) => u.filters.find(([op, col]) => op === 'eq' && col === 'id')?.[2]
/** Updates of `awol_notices` that stamp the letter as approved. */
const stamps = () => m.updates.filter((u) => u.table === 'awol_notices' && 'approved_at' in u.patch)
/** Updates of `awol_cases` that bump the sequence mirror. */
const bumps = () => m.updates.filter((u) => u.table === 'awol_cases' && 'current_notice_sequence' in u.patch)
/** Updates of `awol_cases` that close the case (the 4th notice). */
const closes = () => m.updates.filter((u) => u.table === 'awol_cases' && 'closed_at' in u.patch)
/** The ids detached from the approved batch. */
const detached = () =>
  m.updates
    .filter((u) => u.table === 'awol_notices' && u.patch.awol_batch_id === null)
    .flatMap((u) => (u.filters.find(([op, col]) => op === 'in' && col === 'id')?.[2] as string[]) ?? [])
const movementErrorEvents = () =>
  m.logAuditEvent.mock.calls.map(([a]) => a as { action: string; resourceId: string; metadata: Record<string, unknown> })
    .filter((a) => a.action === AUDIT_ACTIONS.awol.notice_movement_error)

beforeEach(() => {
  m.submitMovement.mockReset()
  m.submitMovement.mockResolvedValue({ ok: true, id: 'mov-1', isDuplicate: false })
  m.logAuditEvent.mockReset()
  m.logAuditEvent.mockResolvedValue(undefined)
  m.notifyAdmins.mockReset()
  m.notifyAdmins.mockResolvedValue(undefined)
  m.createIasFromAwolCase.mockReset()
  m.notices = []
  m.updates.length = 0
})

describe('approveBatch: expectedGuardStatus comes from the embed', () => {
  it('control: committed filings are stamped and bumped, and each gets the status ITS case was loaded with', async () => {
    m.notices = [notice('n1', 1, 'awol_confirmed'), notice('n2', 1, 'awol_unverified')]
    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 2, failed: 0 } })

    expect(optsFor('guard-n1')).toEqual({ audience: 'admin', revalidate: false, expectedGuardStatus: 'awol_confirmed' })
    expect(optsFor('guard-n2').expectedGuardStatus).toBe('awol_unverified')
    expect(stamps().map(idEq).sort()).toEqual(['n1', 'n2'])
    expect(bumps().map(idEq).sort()).toEqual(['case-n1', 'case-n2'])
    expect(movementErrorEvents()).toEqual([])
  })

  it('an empty guard embed passes null (fail closed: submitMovement will conflict), never undefined', async () => {
    m.notices = [notice('n1', 1, undefined)]
    await approveBatch('batch-1')
    const opts = optsFor('guard-n1')
    expect('expectedGuardStatus' in opts).toBe(true)
    expect(opts.expectedGuardStatus).toBeNull()
  })
})

describe('approveBatch: a status conflict on the movement', () => {
  it('1st notice: NOT stamped, sequence NOT bumped, detached as failed, movement_error logged with the message, the loop continues', async () => {
    m.notices = [notice('n1', 1, 'awol_confirmed'), notice('n2', 1, 'awol_confirmed')]
    m.submitMovement.mockImplementation(async (fd: FormData) =>
      fd.get('guardId') === 'guard-n1'
        ? { ok: false, error: GUARD_STATUS_CHANGED_MESSAGE } // n1's guard moved after the batch loaded
        : { ok: true, id: 'mov-2', isDuplicate: false })

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 1, deferred: 0 } })

    // The conflicted notice: nothing was written for it.
    expect(callsFor('guard-n1')).toHaveLength(1) // a conflict is never retried
    expect(optsFor('guard-n1').expectedGuardStatus).toBe('awol_confirmed')
    expect(stamps().map(idEq)).not.toContain('n1')
    expect(bumps().map(idEq)).not.toContain('case-n1')
    expect(closes()).toEqual([])
    // ... it is detached so it re-surfaces in a later batch, and the event carries the fixed message.
    expect(detached()).toEqual(['n1'])
    expect(movementErrorEvents()).toEqual([
      expect.objectContaining({ resourceId: 'n1', metadata: { sequence: 1, error: GUARD_STATUS_CHANGED_MESSAGE } }),
    ])

    // The loop went on: the next notice was filed, stamped and bumped.
    expect(m.submitMovement).toHaveBeenCalledTimes(2)
    expect(stamps().map(idEq)).toEqual(['n2'])
    expect(bumps().map(idEq)).toEqual(['case-n2'])
  })

  it('every notice conflicts: the claim is released back to draft, nothing is stamped, bumped or detached, and the error carries the message', async () => {
    m.notices = [notice('n1', 1, 'awol_confirmed')]
    // The case closed between the batch load and the filing: the import returned the guard (on_duty) and the off-ramp closed the case.
    // submitMovement, comparing the loaded awol_confirmed with the live on_duty, answers the conflict.
    m.submitMovement.mockResolvedValue({ ok: false, error: GUARD_STATUS_CHANGED_MESSAGE })

    const res = await approveBatch('batch-1')
    expect(res).toEqual({
      ok: false,
      error: `Could not send any letters — 1 movement(s) failed. Batch left open to retry. First error: ${GUARD_STATUS_CHANGED_MESSAGE}`,
    })

    expect(m.submitMovement).toHaveBeenCalledTimes(1) // no second submitMovement call, no retry
    expect(optsFor('guard-n1').expectedGuardStatus).toBe('awol_confirmed') // the embed's status, not the live one
    expect(stamps()).toEqual([])
    expect(bumps()).toEqual([])
    expect(closes()).toEqual([])
    expect(detached()).toEqual([]) // total failure returns before the detach; the whole batch stays a draft
    expect(m.updates.filter((u) => u.table === 'awol_batches').map((u) => u.patch)).toEqual([
      expect.objectContaining({ status: 'approved' }), // the claim
      { status: 'draft', approved_by: null, approved_at: null }, // the release
    ])
    expect(movementErrorEvents()).toEqual([
      expect.objectContaining({ resourceId: 'n1', metadata: { sequence: 1, error: GUARD_STATUS_CHANGED_MESSAGE } }),
    ])
    expect(m.notifyAdmins).not.toHaveBeenCalled()
  })

  it('4th notice: the awol_permanent filing conflicts, so the case is NOT closed, no discipline case is filed, nobody is told the guard is permanent', async () => {
    m.notices = [notice('n4', 4, 'awol_notice_sent'), notice('n1', 1, 'awol_confirmed')]
    m.submitMovement.mockImplementation(async (fd: FormData) =>
      fd.get('movementType') === 'awol_permanent'
        ? { ok: false, error: GUARD_STATUS_CHANGED_MESSAGE }
        : { ok: true, id: 'mov-1', isDuplicate: false })

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 1, disciplineFiled: 0, disciplineFailed: 0 } })

    expect(optsFor('guard-n4').expectedGuardStatus).toBe('awol_notice_sent')
    expect(stamps().map(idEq)).toEqual(['n1'])
    expect(bumps().map(idEq)).toEqual(['case-n1'])
    expect(closes()).toEqual([])
    expect(detached()).toEqual(['n4'])
    expect(m.createIasFromAwolCase).not.toHaveBeenCalled()
    expect(m.logAuditEvent.mock.calls.map(([a]) => (a as { action: string }).action)).not.toContain(AUDIT_ACTIONS.awol.permanent)
    expect(m.notifyAdmins.mock.calls.map(([a]) => (a as { type: string }).type)).not.toContain('awol.guard_permanent')
    expect(movementErrorEvents()).toEqual([
      expect.objectContaining({ resourceId: 'n4', metadata: { sequence: 4, error: GUARD_STATUS_CHANGED_MESSAGE } }),
    ])
  })
})
