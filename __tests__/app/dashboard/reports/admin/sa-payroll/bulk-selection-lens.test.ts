// Bulk Approve's "Select all matching" resolves its ids through applySaPayrollFilter. If the Submitted early lens were
// dropped on that path, "Approve all" would approve EVERY pending record instead of the early-submitted ones. This pins that
// the query the selection reads carries the lens (eq('submitted_early', true)) next to the pending predicate, for both the
// resolver the Approve run starts from and the commit dialog's recount, and that without the lens nothing narrows.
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
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: vi.fn(async () => ({ ok: true, ids: new Set<string>() })),
}))

// Every chained call on the view query is recorded, per query, so the assertions read what the filter actually applied.
let queries: unknown[][][] = []
function viewBuilder(): any {
  const calls: unknown[][] = []
  queries.push(calls)
  const b: any = new Proxy(function () {}, {
    get: (_t, p: string) => (p === 'range'
      ? async () => ({ data: [{ id: 'a' }, { id: 'b' }], error: null })
      : (...args: unknown[]) => { calls.push([p, ...args]); return b }),
    apply: () => b,
  })
  return b
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: vi.fn(() => ({ select: vi.fn(() => viewBuilder()) })),
  })),
}))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: vi.fn(() => ({ from: vi.fn(() => ({ select: vi.fn(() => ({ in: vi.fn(async () => ({ data: [], error: null })) })) })) })),
}))

import {
  recountSaPayrollSelection,
  resolveSaPayrollApproveIds,
} from '@/app/dashboard/reports/admin/sa-payroll/queue-actions'

const SEL = (filter: Record<string, string>) => ({ mode: 'filter' as const, filter, excludedIds: [] as string[] })
const has = (calls: unknown[][], ...want: unknown[]) =>
  calls.some((c) => c.length === want.length && c.every((v, i) => v === want[i]))

beforeEach(() => {
  queries = []
  requireAdminSectionEdit.mockReset().mockResolvedValue({ ok: true, access: { userId: 'user-1' } })
})

describe('bulk Approve selection carries the Submitted early lens', () => {
  it('resolveSaPayrollApproveIds: the query it reads is pending AND submitted_early = true', async () => {
    const r = await resolveSaPayrollApproveIds(SEL({ lens: 'submitted_early' }))
    expect(r).toEqual({ ok: true, ids: ['a', 'b'], skipped: [] })
    expect(queries).toHaveLength(1)
    expect(has(queries[0], 'eq', 'queue_status', 'pending')).toBe(true)
    expect(has(queries[0], 'eq', 'submitted_early', true)).toBe(true)
  })

  it('recountSaPayrollSelection (the commit dialog) reads the same lens', async () => {
    await recountSaPayrollSelection(SEL({ lens: 'submitted_early' }))
    expect(queries).toHaveLength(1)
    expect(has(queries[0], 'eq', 'submitted_early', true)).toBe(true)
  })

  it('without the lens the selection is not narrowed by submitted_early', async () => {
    await resolveSaPayrollApproveIds(SEL({}))
    expect(queries).toHaveLength(1)
    expect(queries[0].some((c) => c.includes('submitted_early'))).toBe(false)
  })

  it('another lens does not leak submitted_early into the selection', async () => {
    await resolveSaPayrollApproveIds(SEL({ lens: 'has_hours' }))
    expect(queries[0].some((c) => c.includes('submitted_early'))).toBe(false)
  })
})
