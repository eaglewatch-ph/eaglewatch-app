// The select-all commit dialog's live recount must count what a decision would
// touch: pending ∩ filter, minus the rows the reviewer unticked, minus their own
// DMCs. It runs the SAME gate and the SAME resolver as the decide path, and every
// failure rejects (the shell shows its recount error and blocks Confirm) — a
// guessed number would feed the typed-count gate.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}), AUDIT_ACTIONS: { sa_payroll: { bulk_reviewed: 'x', nudged: 'y', approve_blocked: 'z' } } }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn() }))

const requireAdminSectionEdit = vi.fn()
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: (...a: unknown[]) => requireAdminSectionEdit(...a),
  requireSectionEdit: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: vi.fn(async () => ({ userId: 'user-1' })) }))

type Own = { ok: true; ids: Set<string> } | { ok: false }
let own: Own = { ok: true, ids: new Set(['emp-1']) }
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: vi.fn(async () => own),
}))

// The REAL fetchAllRows runs: it throws when a page read returns { error }, which is
// the behaviour the fail-closed assertions depend on. Only the query builder is faked.
let pendingResult: { data: { id: string }[] | null; error: { message: string } | null } = { data: [], error: null }
const viewSelect = vi.fn()
function viewBuilder(): any {
  const b: any = new Proxy(function () {}, {
    get: (_t, p: string) => (p === 'range' ? async () => pendingResult : () => b),
    apply: () => b,
  })
  return b
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: vi.fn(() => ({ select: vi.fn((...a: unknown[]) => { viewSelect(...a); return viewBuilder() }) })),
  })),
}))

let ownDmcResult: { data: { id: string }[] | null; error: { message: string } | null } = { data: [], error: null }
const ownDmcIn = vi.fn()
const hasAdminClient = vi.fn(() => true)
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => hasAdminClient(),
  createAdminClient: vi.fn(() => ({
    from: vi.fn(() => ({
      select: vi.fn(() => ({ in: vi.fn(async (col: string, ids: string[]) => { ownDmcIn(col, ids); return ownDmcResult }) })),
      update: vi.fn(() => { throw new Error('a recount must never write') }),
    })),
  })),
}))

import { recountSaPayrollSelection } from '@/app/dashboard/reports/admin/sa-payroll/queue-actions'

const rows = (...ids: string[]) => ids.map((id) => ({ id }))
const FILTER_SEL = (excludedIds: string[]) => ({ mode: 'filter' as const, filter: {}, excludedIds })

beforeEach(() => {
  viewSelect.mockClear()
  ownDmcIn.mockClear()
  hasAdminClient.mockReset().mockReturnValue(true)
  requireAdminSectionEdit.mockReset().mockResolvedValue({ ok: true, access: { userId: 'user-1' } })
  own = { ok: true, ids: new Set(['emp-1']) }
  pendingResult = { data: rows('a', 'b', 'c', 'd', 'e'), error: null }
  ownDmcResult = { data: [], error: null }
})

describe('recountSaPayrollSelection', () => {
  it('5 pending match the filter, 2 unticked -> 3 (the rows the bulk action would decide)', async () => {
    expect(await recountSaPayrollSelection(FILTER_SEL(['b', 'd']))).toBe(3)
  })

  it('a remaining row that is the admin\'s own DMC is not counted -> 2', async () => {
    ownDmcResult = { data: rows('c'), error: null }
    expect(await recountSaPayrollSelection(FILTER_SEL(['b', 'd']))).toBe(2)
    expect(ownDmcIn).toHaveBeenCalledWith('sa_id', ['emp-1'])
  })

  it('ids mode counts only the ids that are still pending', async () => {
    pendingResult = { data: [{ id: 'a', queue_status: 'pending' }, { id: 'b', queue_status: 'approved' }] as never, error: null }
    expect(await recountSaPayrollSelection({ mode: 'ids', ids: ['a', 'b', 'gone'] })).toBe(1)
  })

  it('nothing unticked: every pending row is counted', async () => {
    await expect(recountSaPayrollSelection(FILTER_SEL([]))).resolves.toBe(5)
  })

  describe('fails closed', () => {
    it('gate denied -> rejects with the gate\'s error, before any read', async () => {
      requireAdminSectionEdit.mockResolvedValue({ ok: false, error: 'Only admins can review SA payroll.' })
      await expect(recountSaPayrollSelection(FILTER_SEL([]))).rejects.toThrow('Only admins can review SA payroll.')
      expect(viewSelect).not.toHaveBeenCalled()
    })

    it('no service-role client -> rejects', async () => {
      hasAdminClient.mockReturnValue(false)
      await expect(recountSaPayrollSelection(FILTER_SEL([]))).rejects.toThrow()
      expect(viewSelect).not.toHaveBeenCalled()
    })

    it('own-employee lookup fails -> rejects', async () => {
      own = { ok: false }
      await expect(recountSaPayrollSelection(FILTER_SEL([]))).rejects.toThrow()
      expect(viewSelect).not.toHaveBeenCalled()
    })

    it('the pending-rows query returns { error } -> rejects (no guessed count)', async () => {
      pendingResult = { data: null, error: { message: 'boom' } }
      await expect(recountSaPayrollSelection(FILTER_SEL([]))).rejects.toThrow()
    })

    it('the own-DMC read inside the resolver returns { error } -> rejects', async () => {
      ownDmcResult = { data: null, error: { message: 'boom' } }
      await expect(recountSaPayrollSelection(FILTER_SEL([]))).rejects.toThrow(/your own/)
    })
  })
})
