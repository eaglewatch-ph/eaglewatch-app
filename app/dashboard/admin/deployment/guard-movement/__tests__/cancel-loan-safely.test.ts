import { beforeEach, describe, expect, it, vi } from 'vitest'

// The one-click "Cancel this loan" of the two-loans notice (PR 4b, Task 12): gated exactly like cancelMovement before any read, a fresh
// pure pre-check (safeCancelLoanId) refuses a stale page without an rpc, and the cancel goes through the REAL funnel to
// gm_cancel_loan_safely with the guard's expected state. A `not_safe` reply is the fixed stale text, a lost reply the unknown text.

const mocks = vi.hoisted(() => ({
  editGate: vi.fn(),
  user: { id: 'u-1' } as { id: string } | null,
  reads: [] as string[],
  loanRow: null as Record<string, unknown> | null,
  transitionRows: [] as unknown[],
  openLoans: [] as unknown[] | { error: true },
  guards: [] as unknown[] | { error: true },
  /** 1-based number of the guard_movement_reports read that answers with a database error (the pre-check read is 1, the funnel own is 2). */
  loanReadErrorAt: null as number | null,
  loanReads: 0,
  rpcNames: [] as string[],
  plans: [] as Array<Record<string, any>>,
  rpcReply: { data: { status: 'committed', linked: null } as unknown, error: null as unknown, status: 200 },
  consoleError: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: mocks.editGate, requireSectionEdit: vi.fn() }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(), canViewSection: vi.fn(), canEditSection: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => ({ data: false, error: null }) }) }))
vi.mock('@/lib/movements/submit', () => ({ submitMovement: vi.fn() }))
vi.mock('@/lib/movements/duplicate', () => ({ findDuplicateMovement: async () => null, DUP_AUTOFLAG_NOTES: 'dup' }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/movements/notifications', () => ({ fireFilerMovementNotification: async () => undefined, movementNotificationEventForEdge: () => null }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: { movement: { borrowed_return: 'guard_movement.borrowed_return', review: 'movement.review' } },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: mocks.user } }) },
    rpc: async (name: string, a: { p: Record<string, any> }) => {
      mocks.rpcNames.push(name)
      mocks.plans.push(a.p)
      return mocks.rpcReply
    },
    from: (table: string) => {
      mocks.reads.push(table)
      const b: Record<string, unknown> = {}
      for (const k of ['select', 'eq', 'is', 'in', 'order', 'limit']) b[k] = () => b
      b.maybeSingle = async () => {
        if (table === 'guard_movement_reports' && mocks.loanReadErrorAt === ++mocks.loanReads) {
          return { data: null, error: { code: 'XX000', message: 'secret_sql_text' }, status: 500 }
        }
        if (table === 'guard_movement_reports') return { data: mocks.loanRow ?? mocks.transitionRows.shift() ?? null, error: null }
        if (table === 'employees') return { data: { status: 'borrowed', detachment_id: 'd-b', full_name: 'Juan Synthetic' }, error: null }
        return { data: null, error: null }
      }
      b.range = async () => {
        const t = table === 'employees' ? mocks.guards : mocks.openLoans
        if (!Array.isArray(t)) return { data: null, error: { code: 'XX000', message: 'secret_sql_text' }, status: 500 }
        return { data: t, error: null, status: 200 }
      }
      return b
    },
  }),
}))

import { cancelLoanSafely } from '../actions'
import { SAFE_CANCEL_FAILED_MESSAGE, SAFE_CANCEL_STALE_MESSAGE, SAFE_CANCEL_UNKNOWN_MESSAGE } from '@/lib/movements/safe-cancel-messages'
import { COMMIT_REFUSED_MESSAGE, GUARD_RECORD_BUSY_MESSAGE, GUARD_RECORD_NOT_UPDATED_MESSAGE } from '@/lib/movements/commit-messages'

// The chain Home -> A (older, m-1), A -> B (newer, m-2); the guard is borrowed at B.
const older = { id: 'm-1', guard_id: 'g-1', applied_to_status: true, prior_status: 'on_duty', prior_detachment_id: 'd-home', borrowed_to_detachment_id: 'd-a' }
const newer = { id: 'm-2', guard_id: 'g-1', applied_to_status: true, prior_status: 'borrowed', prior_detachment_id: 'd-a', borrowed_to_detachment_id: 'd-b' }
const newerFull = {
  guard_id: 'g-1', movement_type: 'on_duty_borrowed', detachment_id: 'd-b', effective_date: '2026-10-01',
  applied_to_status: true, prior_status: 'borrowed', prior_detachment_id: 'd-a',
  rbtd_leave_type: null, rbtd_is_discipline_case: false, borrowed_to_detachment_id: 'd-b',
}
const preRead = { id: 'm-2', guard_id: 'g-1', movement_type: 'on_duty_borrowed', review_status: 'borrowed', returned_at: null }
const spy = vi.spyOn(console, 'error')

beforeEach(() => {
  mocks.editGate.mockReset().mockResolvedValue({ ok: true })
  mocks.user = { id: 'u-1' }
  mocks.reads.length = 0
  mocks.rpcNames.length = 0
  mocks.plans.length = 0
  mocks.loanRow = null
  mocks.loanReadErrorAt = null
  mocks.loanReads = 0
  mocks.transitionRows = [preRead, newerFull]
  mocks.openLoans = [older, newer]
  mocks.guards = [{ id: 'g-1', status: 'borrowed', detachment_id: 'd-b' }]
  mocks.rpcReply = { data: { status: 'committed', linked: null }, error: null, status: 200 }
  spy.mockReset()
  spy.mockImplementation((...a: unknown[]) => { mocks.consoleError(...a) })
  mocks.consoleError.mockReset()
})

describe('cancelLoanSafely: gates', () => {
  it('not signed in, or the section gate refuses (non-admin / read-only classification): refused before ANY read or rpc', async () => {
    mocks.user = null
    expect(await cancelLoanSafely({ movementId: 'm-2' })).toEqual({ ok: false, error: 'Not authenticated' })
    mocks.user = { id: 'u-1' }
    mocks.editGate.mockResolvedValue({ ok: false, error: 'You have read-only access to this section.' })
    expect(await cancelLoanSafely({ movementId: 'm-2' })).toEqual({ ok: false, error: 'You have read-only access to this section.' })
    expect(mocks.editGate).toHaveBeenCalledWith('deployment', 'cancel guard movements')
    expect(mocks.reads).toEqual([])
    expect(mocks.rpcNames).toEqual([])
  })
})

describe('cancelLoanSafely: the pre-check on a fresh read', () => {
  it('a stale page (the guard moved, a third loan appeared, this is the older loan, the loan is gone): the fixed stale text, NO rpc', async () => {
    const cases: Array<() => void> = [
      () => { mocks.guards = [{ id: 'g-1', status: 'on_leave', detachment_id: 'd-b' }] },
      () => { mocks.openLoans = [older, newer, { ...older, id: 'm-3' }] },
      () => { mocks.openLoans = [older] },
      () => { mocks.transitionRows = [{ ...preRead, id: 'm-1' }, newerFull] },
      () => { mocks.transitionRows = [] },
      () => { mocks.transitionRows = [{ ...preRead, returned_at: '2026-10-05T00:00:00Z' }] },
    ]
    for (const arrange of cases) {
      mocks.transitionRows = [preRead, newerFull]
      mocks.openLoans = [older, newer]
      mocks.guards = [{ id: 'g-1', status: 'borrowed', detachment_id: 'd-b' }]
      arrange()
      const movementId = mocks.transitionRows.length && (mocks.transitionRows[0] as { id: string }).id === 'm-1' ? 'm-1' : 'm-2'
      expect(await cancelLoanSafely({ movementId })).toEqual({ ok: false, error: SAFE_CANCEL_STALE_MESSAGE })
    }
    expect(mocks.rpcNames).toEqual([])
  })

  it('a failed pre-check read: the stale text, no rpc, no database text anywhere', async () => {
    mocks.guards = { error: true }
    const r = await cancelLoanSafely({ movementId: 'm-2' })
    expect(r).toEqual({ ok: false, error: SAFE_CANCEL_STALE_MESSAGE })
    expect(mocks.rpcNames).toEqual([])
    expect(JSON.stringify(mocks.consoleError.mock.calls)).not.toContain('secret_sql_text')
  })
})

describe('cancelLoanSafely: failed reads never carry database text (h34)', () => {
  const noLeak = (r: unknown) => {
    expect(JSON.stringify(r)).not.toContain('secret_sql_text')
    expect(JSON.stringify(mocks.consoleError.mock.calls)).not.toContain('secret_sql_text')
  }

  it('the loan read fails: the stale text, no rpc, a constant log line with { movementId, code }', async () => {
    mocks.loanReadErrorAt = 1
    const r = await cancelLoanSafely({ movementId: 'm-2' })
    expect(r).toEqual({ ok: false, error: SAFE_CANCEL_STALE_MESSAGE })
    expect(mocks.rpcNames).toEqual([])
    expect(mocks.consoleError).toHaveBeenCalledWith(expect.stringContaining('loan read failed'), { movementId: 'm-2', code: 'read_failed' })
    noLeak(r)
  })

  it('the open-loans read fails (loadOpenLoanRows returns null): the stale text, no rpc', async () => {
    mocks.openLoans = { error: true }
    const r = await cancelLoanSafely({ movementId: 'm-2' })
    expect(r).toEqual({ ok: false, error: SAFE_CANCEL_STALE_MESSAGE })
    expect(mocks.rpcNames).toEqual([])
    noLeak(r)
  })

  it('the funnel own row read fails after the pre-check passed: a fixed text, never the database error', async () => {
    mocks.loanReadErrorAt = 2
    const r = await cancelLoanSafely({ movementId: 'm-2' })
    expect(r).toEqual({ ok: false, error: SAFE_CANCEL_FAILED_MESSAGE })
    expect(mocks.rpcNames).toEqual([])
    noLeak(r)
  })
})

describe('cancelLoanSafely: a definite database rejection', () => {
  const reject = (code: string, status: number) => {
    mocks.rpcReply = { data: null, error: { code, message: 'secret_sql_text' }, status }
  }

  it.each([
    ['42501', 403, COMMIT_REFUSED_MESSAGE],
    ['22023', 400, COMMIT_REFUSED_MESSAGE],
    ['P0002', 400, GUARD_RECORD_NOT_UPDATED_MESSAGE],
    ['55P03', 500, GUARD_RECORD_BUSY_MESSAGE],
  ])('%s (HTTP %i) answers the fixed text and the planted database message never reaches the result or the log', async (code, status, text) => {
    reject(code, status)
    const r = await cancelLoanSafely({ movementId: 'm-2' })
    expect(r).toEqual({ ok: false, error: text })
    expect(JSON.stringify(r)).not.toContain('secret_sql_text')
    expect(mocks.consoleError).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ movementId: 'm-2', code }))
    expect(JSON.stringify(mocks.consoleError.mock.calls)).not.toContain('secret_sql_text')
  })

  it('a rejection with a code the funnel has no specific copy for answers the funnel generic refusal (#2014: it no longer relays the database text)', async () => {
    reject('PGRST116', 406)
    const r = await cancelLoanSafely({ movementId: 'm-2' })
    expect(r).toEqual({ ok: false, error: COMMIT_REFUSED_MESSAGE })
    expect(JSON.stringify(r)).not.toContain('secret_sql_text')
  })

  const CLOSED_REPLY = {
    data: { status: 'conflict', reason: 'store_closed', detachment_id: 'd-closed', detachment_name: 'Site Closed', end_date: '2026-10-01' },
    error: null,
    status: 200,
  }

  it('the funnel own closed-store refusal (the revert would put the guard back at a terminated store) is the safe-cancel sentence: names the store, says reopen it first, no "confirm" wording, and no storeClosed for the UI to prompt on', async () => {
    mocks.rpcReply = CLOSED_REPLY
    const r = await cancelLoanSafely({ movementId: 'm-2' })
    expect(r).toEqual({
      ok: false,
      error: 'Juan Synthetic would go back to Site Closed, which closed on October 1, 2026, so the loan was not cancelled. Reopen the store first, then cancel this loan again.',
    })
    expect((r as { error: string }).error).not.toMatch(/confirm/i)
    expect(r).not.toHaveProperty('storeClosed')
    expect(mocks.rpcNames).toEqual(['gm_cancel_loan_safely'])
    expect(mocks.plans[0].employee).not.toHaveProperty('unassign_if_store_closed')
  })

  it('a store with no name or end date, and a guard with no name, still gets a complete sentence', async () => {
    mocks.rpcReply = { data: { status: 'conflict', reason: 'store_closed', detachment_id: 'd-closed', detachment_name: null, end_date: null }, error: null, status: 200 }
    const r = await cancelLoanSafely({ movementId: 'm-2' })
    expect((r as { error: string }).error).toMatch(/^.+ would go back to that store, which is closed, so the loan was not cancelled\. Reopen the store first, then cancel this loan again\.$/)
    expect((r as { error: string }).error).not.toMatch(/confirm/i)
  })

  it('no call ever sends unassign_if_store_closed, even when a caller passes confirmClosedStore (the old confirm is gone: it left the guard borrowed with no store)', async () => {
    mocks.rpcReply = CLOSED_REPLY
    for (const extra of [{ confirmClosedStore: true }, { confirmClosedStore: false }, {}]) {
      mocks.transitionRows = [preRead, newerFull] // each call reads its own copy
      await cancelLoanSafely({ movementId: 'm-2', ...extra } as never)
    }
    expect(mocks.plans).toHaveLength(3)
    for (const p of mocks.plans) expect(p.employee).not.toHaveProperty('unassign_if_store_closed')
  })
})

describe('cancelLoanSafely: the cancel', () => {
  it('calls rpc(gm_cancel_loan_safely, { p }) ONCE with expected_status borrowed and expected_detachment_id = the loan destination', async () => {
    const r = await cancelLoanSafely({ movementId: 'm-2' })
    expect(r).toEqual({ ok: true })
    expect(mocks.rpcNames).toEqual(['gm_cancel_loan_safely'])
    expect(mocks.plans[0].employee).toEqual({
      id: 'g-1', status: 'borrowed', detachment_id: 'd-a', expected_status: 'borrowed', expected_detachment_id: 'd-b',
    })
    expect(mocks.plans[0]).toMatchObject({ id: 'm-2', from: 'borrowed', audit: { to_status: 'cancelled', actor_role: 'admin', reason: 'Cancelled from the two-loans notice' } })
  })

  it('a not_safe reply (the race the pre-check cannot see) -> the stale text; nothing else', async () => {
    mocks.rpcReply = { data: { status: 'not_safe' }, error: null, status: 200 }
    const r = await cancelLoanSafely({ movementId: 'm-2' })
    expect(r).toEqual({ ok: false, error: SAFE_CANCEL_STALE_MESSAGE })
  })

  it('a conflict reply -> the transition layer message (not an unknown outcome)', async () => {
    mocks.rpcReply = { data: { status: 'conflict' }, error: null, status: 200 }
    const r = await cancelLoanSafely({ movementId: 'm-2' })
    expect(r).toEqual({ ok: false, error: 'Movement m-2 is not in borrowed state (concurrent update?)' })
  })

  it('a lost reply -> the unknown-outcome text with the flag (the UI repaints once)', async () => {
    mocks.rpcReply = { data: null, error: { message: 'fetch failed secret_sql_text' }, status: 0 }
    const r = await cancelLoanSafely({ movementId: 'm-2' })
    expect(r).toEqual({ ok: false, error: SAFE_CANCEL_UNKNOWN_MESSAGE, outcomeUnknown: true })
  })

  it('logs only constant lines with { movementId, code }: no guard name, no database text', async () => {
    mocks.rpcReply = { data: { status: 'not_safe' }, error: null, status: 200 }
    await cancelLoanSafely({ movementId: 'm-2' })
    mocks.guards = [{ id: 'g-1', status: 'on_leave', detachment_id: 'd-b' }]
    mocks.transitionRows = [preRead, newerFull]
    await cancelLoanSafely({ movementId: 'm-2' })
    const logged = JSON.stringify(mocks.consoleError.mock.calls)
    expect(logged).toContain('m-2')
    expect(logged).not.toMatch(/Juan Synthetic|secret_sql_text/)
  })
})
