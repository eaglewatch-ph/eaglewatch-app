import { beforeEach, describe, expect, it, vi } from 'vitest'

// getReassignTargetCoverage is identical in both anomaly folders' actions.ts (closed-store + terminated-detachment);
// one suite runs against each so a drift between the two copies reds.
const mocks = vi.hoisted(() => ({ coverage: vi.fn(), requireAdmin: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: mocks.requireAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-14' }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: {} }))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectInChunks: vi.fn() }))
vi.mock('@/lib/dashboard/closed-stores-active-guards', () => ({ getClosedStoresWithActiveGuards: vi.fn() }))
vi.mock('@/lib/dashboard/guards-on-terminated-detachments', () => ({ getGuardsOnTerminatedDetachments: vi.fn() }))
vi.mock('@/lib/employees/verify-reassign', () => ({ verifyReassignMoves: vi.fn() }))
vi.mock('@/lib/detachments/coverage', async (orig) => ({
  ...(await orig<typeof import('@/lib/detachments/coverage')>()),
  getCoverageForDetachments: mocks.coverage,
}))

import { getReassignTargetCoverage as closedStore } from '../actions'
import { getReassignTargetCoverage as terminated } from '../../guards-terminated-detachment/actions'

const DET = 'det-sub'
const FIG = { authorized: 6, onDuty: 4, incoming: 1 }

describe.each([['closed-store', closedStore], ['terminated-detachment', terminated]])('getReassignTargetCoverage (%s)', (_name, action) => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.requireAdmin.mockResolvedValue(undefined)
  })

  it('a pooled target (a sub) returns the POOL figures and names the main', async () => {
    mocks.coverage.mockResolvedValue(new Map([[DET, {
      kind: 'pooled', detachmentId: DET, mainId: 'm', mainName: 'Main Mall',
      own: { authorized: 2, onDuty: 1, incoming: 0 }, pool: { ...FIG },
    }]]))
    expect(await action(DET)).toEqual({ authorized: 6, onDuty: 4, pooledWith: 'Main Mall' })
  })

  it('an own target returns its figures with pooledWith null', async () => {
    mocks.coverage.mockResolvedValue(new Map([[DET, { kind: 'own', detachmentId: DET, mainId: DET, memberIds: [DET], subIds: [], ...FIG }]]))
    expect(await action(DET)).toEqual({ authorized: 6, onDuty: 4, pooledWith: null })
  })

  it('no authorized strength (untracked) → null, and a missing entry → null', async () => {
    mocks.coverage.mockResolvedValue(new Map([[DET, { kind: 'own', detachmentId: DET, mainId: DET, memberIds: [DET], subIds: [], authorized: 0, onDuty: 3, incoming: 0 }]]))
    expect(await action(DET)).toBeNull()
    mocks.coverage.mockResolvedValue(new Map())
    expect(await action(DET)).toBeNull()
    expect(await action('')).toBeNull()
  })
})
