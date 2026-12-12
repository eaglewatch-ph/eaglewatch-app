import { beforeEach, describe, expect, it, vi } from 'vitest'

// 3b-1 B4/B5 (misfiled): the apply surfaces a store_closed skip and maps 55P03 to fixed text; the undo runs the rows API, returns the per-row
// result, sends the unassign flag ONLY from the WithoutStore action, audits each unassigned row, and keeps its authorization gates.
const mocks = vi.hoisted(() => ({
  allowed: true,
  rpc: vi.fn(),
  audit: vi.fn(async (_event: unknown) => undefined),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: mocks.rpc,
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: 'd1', status: 'operational' }, error: null }) }), in: async () => ({ data: [], error: null }) }) }),
  }),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}) }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async () => (mocks.allowed ? { ok: true, access: { userId: 'u1' } } : { ok: false, error: 'Read-only access for your classification' })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'slow down' }) }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: mocks.audit,
  AUDIT_ACTIONS: { movement: { bulk_apply: 'guard_movement.bulk_apply', bulk_apply_undo: 'guard_movement.bulk_apply_undo' } },
}))
vi.mock('@/lib/dashboard/misfiled-guards', () => ({ getMisfiledGuards: async () => [{ id: 'g1', actual_detachment_id: 'd1' }] }))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectInChunks: async () => [] }))
vi.mock('@/lib/employees/verify-reassign', () => ({
  verifyReassignMoves: vi.fn(async (_s: unknown, moves: unknown[]) => ({ moved: moves, notMoved: [], warnings: [] })),
}))
vi.mock('@/lib/detachments/coverage', () => ({ getCoverageForDetachments: async () => new Map(), coverageFiguresOf: () => ({}) }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async () => [] }))

import { reassignMisfiledGuards, undoReassignMisfiled, undoReassignMisfiledWithoutStore } from '../actions'
import { BULK_APPLY_BUSY_MESSAGE, BULK_APPLY_FAILED_MESSAGE, BULK_UNDO_BUSY_MESSAGE, BULK_UNDO_FAILED_MESSAGE } from '@/lib/employees/bulk-movements'

const APPLY_INPUT = { guardIds: ['g1'], reason: null }
const TOKEN = JSON.stringify({ movementIds: ['m1', 'm2'], episodeIds: ['e1', null] })
const row = (id: string, o: Record<string, unknown> = {}) =>
  ({ o_movement_id: id, o_undone: true, o_skip_reason: null, o_unassigned: false, o_closed_store_id: null, ...o })

beforeEach(() => {
  mocks.allowed = true
  mocks.rpc.mockReset()
  mocks.audit.mockClear()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

describe('reassignMisfiledGuards: closed-store checks (B4)', () => {
  it('a store_closed row is skipped with the fixed copy and nothing is applied', async () => {
    mocks.rpc.mockResolvedValue({ data: [{ o_guard_id: 'g1', o_movement_id: null, o_applied: false, o_skip_reason: 'store_closed', o_episode_closed_id: null }], error: null })
    const r = await reassignMisfiledGuards(APPLY_INPUT)
    expect(r).toMatchObject({ ok: true, applied: 0, skipped: [{ id: 'g1', reason: 'Store has closed — pick an active detachment' }] })
  })

  it('55P03 (a store held past the bounded wait, batch rolled back) -> the fixed busy text, never the database text', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '55P03', message: 'canceling statement due to lock timeout' } })
    // a failed RPC group is reported inside an ok result: every guard of the group skipped with the fixed text
    const r = await reassignMisfiledGuards(APPLY_INPUT)
    expect(r).toMatchObject({ ok: true, applied: 0, skipped: [{ id: 'g1', reason: BULK_APPLY_BUSY_MESSAGE }] })
  })

  it('55000 (a guard changed during the call) keeps the fixed reload text', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '55000', message: 'guard changed during the call, reload and try again' } })
    const r = await reassignMisfiledGuards(APPLY_INPUT)
    expect(r).toMatchObject({ ok: true, skipped: [{ id: 'g1', reason: BULK_APPLY_FAILED_MESSAGE }] })
  })
})

describe('undoReassignMisfiled: the rows API (B5)', () => {
  it('runs bulk_undo_guard_movement_rows with the flag FALSE and returns the per-row result (undone count + refused-only token)', async () => {
    mocks.rpc.mockResolvedValue({ data: [row('m1'), row('m2', { o_undone: false, o_skip_reason: 'store_closed', o_closed_store_id: 's9' })], error: null })
    const r = await undoReassignMisfiled(TOKEN)
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
    expect(mocks.rpc).toHaveBeenCalledWith('bulk_undo_guard_movement_rows', {
      p_movement_ids: ['m1', 'm2'], p_episode_ids: ['e1', null], p_unassign_if_store_closed: false,
    })
    expect(r).toEqual({ ok: true, undone: 1, keptClosed: { token: JSON.stringify({ movementIds: ['m2'], episodeIds: [null] }), count: 1 } })
    expect(mocks.audit.mock.calls.map((c) => (c[0] as { action: string }).action)).toEqual(['guard_movement.bulk_apply_undo'])
  })

  it('never calls the legacy integer function', async () => {
    mocks.rpc.mockResolvedValue({ data: [row('m1'), row('m2')], error: null })
    await undoReassignMisfiled(TOKEN)
    await undoReassignMisfiledWithoutStore(TOKEN)
    expect(mocks.rpc.mock.calls.map((c) => c[0])).not.toContain('bulk_undo_guard_movement')
  })

  it('Undo without a store: the flag is TRUE only here, and each unassigned row writes a store_closed_unassigned audit with its movement and closed store', async () => {
    mocks.rpc.mockResolvedValue({ data: [
      row('m1', { o_skip_reason: 'store_closed', o_unassigned: true, o_closed_store_id: 's9' }),
      row('m2', { o_skip_reason: 'store_closed', o_unassigned: true, o_closed_store_id: 's8' }),
    ], error: null })
    const r = await undoReassignMisfiledWithoutStore(TOKEN)
    expect(mocks.rpc).toHaveBeenCalledWith('bulk_undo_guard_movement_rows', expect.objectContaining({ p_unassign_if_store_closed: true }))
    expect(r).toEqual({ ok: true, undone: 2, unassigned: 2 })
    const unassigned = mocks.audit.mock.calls.map((c) => c[0] as { action: string; metadata: Record<string, unknown> }).filter((a) => a.action === 'guard_movement.store_closed_unassigned')
    expect(unassigned.map((a) => [a.metadata.movement_id, a.metadata.closed_store_id])).toEqual([['m1', 's9'], ['m2', 's8']])
  })

  it('55P03 -> the fixed busy text; 55000 -> the fixed reload text (both entry points); never the database text', async () => {
    for (const fn of [undoReassignMisfiled, undoReassignMisfiledWithoutStore]) {
      mocks.rpc.mockResolvedValueOnce({ data: null, error: { code: '55P03', message: 'canceling statement due to lock timeout' } })
      expect(await fn(TOKEN)).toEqual({ ok: false, error: BULK_UNDO_BUSY_MESSAGE })
      mocks.rpc.mockResolvedValueOnce({ data: null, error: { code: '55000', message: 'bulk undo: movement changed during the call, reload and try again' } })
      expect(await fn(TOKEN)).toEqual({ ok: false, error: BULK_UNDO_FAILED_MESSAGE })
    }
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('authorization is unchanged: a viewer without Deployment edit is refused on BOTH actions and the RPC never runs', async () => {
    mocks.allowed = false
    expect(await undoReassignMisfiled(TOKEN)).toEqual({ ok: false, error: 'Read-only access for your classification' })
    expect(await undoReassignMisfiledWithoutStore(TOKEN)).toEqual({ ok: false, error: 'Read-only access for your classification' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a malformed token is refused before the RPC; an empty token is a no-op', async () => {
    expect(await undoReassignMisfiledWithoutStore('nope')).toEqual({ ok: false, error: 'Invalid undo token' })
    expect(await undoReassignMisfiledWithoutStore(JSON.stringify({ movementIds: [], episodeIds: [] }))).toEqual({ ok: true })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
})
