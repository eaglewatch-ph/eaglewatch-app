// Owner decision 2026-11-13 (#1977): Employees list bulk movement follows every other movement write
// (adminSubmitMovement etc.) — Deployment edit, NOT HR edit. The gate is simulated per section: a viewer
// holds a set of edit sections, so an HR-edit-only viewer must be refused and a Deployment-edit viewer
// allowed. Every refusal asserts the privileged RPC was NEVER reached.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  editSections: new Set<string>(),
  rpc: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ rpc: mocks.rpc }),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}) }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async (section: string) =>
    mocks.editSections.has(section) ? { ok: true } : { ok: false, error: 'Read-only access for your classification' }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }),
}))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectInChunks: async () => [] }))
vi.mock('@/lib/awol/rehire-flag', () => ({ listFlaggedEmployeeIds: async () => new Set<string>() }))
vi.mock('@/lib/medical/expiry-flag', () => ({ listExpiredMedicalIds: async () => new Set<string>() }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async () => [{ id: 'g1' }] }))
vi.mock('@/lib/employees/verify-reassign', () => ({
  verifyReassignMoves: vi.fn(async (_s: unknown, moves: unknown[]) => ({ moved: moves, notMoved: [], warnings: [] })),
  verifyStatusMoves: vi.fn(async (_s: unknown, moves: unknown[]) => ({ moved: moves, notMoved: [], warnings: [] })),
}))

import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { bulkApplyEmployeeMovement, bulkUndoEmployeeMovement, bulkUndoEmployeeMovementWithoutStore, recountEmployeeBulkFilter } from '../bulk-actions'
import { BULK_APPLY_BUSY_MESSAGE, BULK_UNDO_BUSY_MESSAGE, BULK_UNDO_FAILED_MESSAGE } from '@/lib/employees/bulk-movements'

const APPLY = {
  movementType: 'backout', effectiveDate: '2026-11-13', reason: 'No show', detachmentId: null, expectedReturn: null,
  selection: { mode: 'ids' as const, ids: ['g1'] },
}
const TOKEN = JSON.stringify({ movementIds: ['m1'], episodeIds: [null] })

beforeEach(() => {
  mocks.editSections = new Set()
  mocks.rpc.mockReset()
  mocks.rpc.mockImplementation(async (fn: string) => ({
    data: fn === 'bulk_apply_guard_movement'
      ? [{ o_guard_id: 'g1', o_movement_id: 'm1', o_applied: true, o_skip_reason: null, o_episode_closed_id: null }]
      : [{ o_movement_id: 'm1', o_undone: true, o_skip_reason: null, o_unassigned: false, o_closed_store_id: null }],
    error: null,
  }))
  vi.mocked(requireSectionEdit).mockClear()
})

describe('bulk movement actions: Deployment edit, not HR edit', () => {
  it('bulkApplyEmployeeMovement: HR-edit-only viewer is refused and the RPC never runs', async () => {
    mocks.editSections = new Set(['human-resources'])
    const r = await bulkApplyEmployeeMovement(APPLY)
    expect(r).toEqual({ ok: false, error: 'Read-only access for your classification' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('bulkApplyEmployeeMovement: Deployment-edit viewer (no HR edit) is allowed', async () => {
    mocks.editSections = new Set(['deployment'])
    const r = await bulkApplyEmployeeMovement(APPLY)
    expect(r).toMatchObject({ ok: true, applied: 1 })
    expect(mocks.rpc).toHaveBeenCalledWith('bulk_apply_guard_movement', expect.any(Object))
    expect(requireSectionEdit).toHaveBeenCalledWith('deployment')
    expect(requireSectionEdit).not.toHaveBeenCalledWith('human-resources')
  })

  it('bulkUndoEmployeeMovement: HR-edit-only viewer is refused and the RPC never runs', async () => {
    mocks.editSections = new Set(['human-resources'])
    const r = await bulkUndoEmployeeMovement(TOKEN)
    expect(r).toEqual({ ok: false, error: 'Read-only access for your classification' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('bulkUndoEmployeeMovement: Deployment-edit viewer (no HR edit) is allowed', async () => {
    mocks.editSections = new Set(['deployment'])
    expect(await bulkUndoEmployeeMovement(TOKEN)).toEqual({ ok: true, undone: 1 })
    expect(mocks.rpc).toHaveBeenCalledWith('bulk_undo_guard_movement_rows', {
      p_movement_ids: ['m1'], p_episode_ids: [null], p_unassign_if_store_closed: false,
    })
    expect(mocks.rpc).not.toHaveBeenCalledWith('bulk_undo_guard_movement', expect.anything())
  })

  it('recountEmployeeBulkFilter: HR-edit-only viewer is refused (throws, no count)', async () => {
    mocks.editSections = new Set(['human-resources'])
    await expect(recountEmployeeBulkFilter({})).rejects.toThrow('Read-only access for your classification')
  })

  it('recountEmployeeBulkFilter: Deployment-edit viewer (no HR edit) gets the count', async () => {
    mocks.editSections = new Set(['deployment'])
    expect(await recountEmployeeBulkFilter({})).toBe(1)
  })
})

describe('bulk movement actions: closed-store checks (3b-1 B4/B5)', () => {
  const closedRow = (id: string, o: Record<string, unknown> = {}) =>
    ({ o_movement_id: id, o_undone: false, o_skip_reason: 'store_closed', o_unassigned: false, o_closed_store_id: 's9', ...o })

  it('apply: a store_closed row is skipped with the fixed copy', async () => {
    mocks.editSections = new Set(['deployment'])
    mocks.rpc.mockResolvedValueOnce({ data: [{ o_guard_id: 'g1', o_movement_id: null, o_applied: false, o_skip_reason: 'store_closed', o_episode_closed_id: null }], error: null })
    const r = await bulkApplyEmployeeMovement(APPLY)
    expect(r).toMatchObject({ ok: true, applied: 0, skipped: [{ id: 'g1', reason: 'Store has closed — pick an active detachment' }] })
  })

  it('apply: 55P03 -> the fixed busy text, never the database text', async () => {
    mocks.editSections = new Set(['deployment'])
    mocks.rpc.mockResolvedValueOnce({ data: null, error: { code: '55P03', message: 'canceling statement due to lock timeout' } })
    expect(await bulkApplyEmployeeMovement(APPLY)).toEqual({ ok: false, error: BULK_APPLY_BUSY_MESSAGE })
  })

  it('undo: the flag is false, refused rows come back as a refused-only token with their episode', async () => {
    mocks.editSections = new Set(['deployment'])
    mocks.rpc.mockResolvedValueOnce({ data: [closedRow('m1')], error: null })
    const r = await bulkUndoEmployeeMovement(JSON.stringify({ movementIds: ['m1'], episodeIds: ['e1'] }))
    expect(r).toEqual({ ok: true, undone: 0, keptClosed: { token: JSON.stringify({ movementIds: ['m1'], episodeIds: ['e1'] }), count: 1 } })
    expect(mocks.rpc).toHaveBeenCalledWith('bulk_undo_guard_movement_rows', expect.objectContaining({ p_unassign_if_store_closed: false }))
  })

  it('Undo without a store: Deployment-edit gate unchanged (HR-only is refused, no RPC), flag true only here', async () => {
    mocks.editSections = new Set(['human-resources'])
    expect(await bulkUndoEmployeeMovementWithoutStore(TOKEN)).toEqual({ ok: false, error: 'Read-only access for your classification' })
    expect(mocks.rpc).not.toHaveBeenCalled()
    mocks.editSections = new Set(['deployment'])
    mocks.rpc.mockResolvedValueOnce({ data: [closedRow('m1', { o_undone: true, o_unassigned: true })], error: null })
    expect(await bulkUndoEmployeeMovementWithoutStore(TOKEN)).toEqual({ ok: true, undone: 1, unassigned: 1 })
    expect(mocks.rpc).toHaveBeenCalledWith('bulk_undo_guard_movement_rows', expect.objectContaining({ p_unassign_if_store_closed: true }))
  })

  it('undo: 55P03 -> busy text, 55000 -> reload text', async () => {
    mocks.editSections = new Set(['deployment'])
    mocks.rpc.mockResolvedValueOnce({ data: null, error: { code: '55P03', message: 'lock timeout' } })
    expect(await bulkUndoEmployeeMovement(TOKEN)).toEqual({ ok: false, error: BULK_UNDO_BUSY_MESSAGE })
    mocks.rpc.mockResolvedValueOnce({ data: null, error: { code: '55000', message: 'bulk undo: movement changed during the call' } })
    expect(await bulkUndoEmployeeMovementWithoutStore(TOKEN)).toEqual({ ok: false, error: BULK_UNDO_FAILED_MESSAGE })
  })
})
