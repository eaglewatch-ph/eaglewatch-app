import { beforeEach, describe, expect, it, vi } from 'vitest'

// closeoutAugmentation's server-side floor: completing a report with ZERO
// matched DTR days sends accounting "Verified 0/N — update billing", so a
// direct POST of the action must not do it by default. CloseoutPanel enforces
// the same rule in the UI; these prove the action does not rely on it.

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  comparison: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: vi.fn(), assertDetachmentAccess: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(),
  requireSectionView: vi.fn(),
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { userId: 'admin', isAdmin: true } })),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: mocks.rpc,
    from: () => {
      const q = {
        select: () => q,
        eq: () => q,
        single: async () => ({
          data: { detachment_id: 'site', idof_entry_id: 'line', submitted_by: 'filer', review_status: 'approved' },
          error: null,
        }),
        maybeSingle: async () => ({ data: { name: 'Site' }, error: null }),
      }
      return q
    },
  }),
}))
vi.mock('@/lib/augmentation/closeout-data', () => ({ getCloseoutComparison: mocks.comparison }))
vi.mock('@/lib/augmentation/notify', () => ({ notifyReviewedAfterWrite: vi.fn(), notifyCloseoutAfterWrite: mocks.notify }))
vi.mock('@/lib/allowance/tier-crossing-orchestrator', () => ({ snapshotStandards: vi.fn(), notifyAfterIDOFWrite: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { augmentation: {} } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { closeoutAugmentation } from '../augmentation-actions'

function comparisonWith(matchedCount: number, isReduction = false) {
  return {
    report: { endDate: '2026-09-30' },
    isReduction,
    comparison: { matchedCount, plannedCount: 5 },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.rpc.mockResolvedValue({ error: null })
})

describe('closeoutAugmentation — zero-evidence floor', () => {
  it('REJECTS a plain close when no planned day matched', async () => {
    mocks.comparison.mockResolvedValue(comparisonWith(0))
    expect(await closeoutAugmentation('r1')).toHaveProperty('error')
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect(mocks.notify).not.toHaveBeenCalled()
  })

  it('REJECTS re-sending the unchanged end date as if it were a decision', async () => {
    mocks.comparison.mockResolvedValue(comparisonWith(0))
    expect(await closeoutAugmentation('r1', '2026-09-30')).toHaveProperty('error')
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('allows it with an explicit acknowledgement', async () => {
    mocks.comparison.mockResolvedValue(comparisonWith(0))
    expect(await closeoutAugmentation('r1', undefined, { acknowledgeZeroMatch: true })).toEqual({ ok: true })
    expect(mocks.rpc).toHaveBeenCalledOnce()
  })

  it('allows it with a real end-date change', async () => {
    mocks.comparison.mockResolvedValue(comparisonWith(0))
    expect(await closeoutAugmentation('r1', '2026-09-26')).toEqual({ ok: true })
    expect(mocks.rpc).toHaveBeenCalledOnce()
  })

  it('does not block a report with evidence', async () => {
    mocks.comparison.mockResolvedValue(comparisonWith(3))
    expect(await closeoutAugmentation('r1')).toEqual({ ok: true })
  })

  it('does not block a temporary reduction (no DTR concept)', async () => {
    mocks.comparison.mockResolvedValue(comparisonWith(0, true))
    expect(await closeoutAugmentation('r1')).toEqual({ ok: true })
  })
})
