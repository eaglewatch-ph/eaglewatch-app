import { beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'

// Hard rule h34 / issue #1913: a failed bulk_apply_guard_movement / bulk_undo_guard_movement call returns a FIXED sentence, never the
// database's own message (not even the constant 55000 "changed during the call" text), and a skipped row's reason is fixed too. The
// real error stays in the server log (SQLSTATE + error object). Covers the four callers: the Employees list and the three anomaly pages.

const RAW = 'bulk apply: guard changed during the call, reload and try again (secret_constraint_xyz)'
const m = vi.hoisted(() => ({
  rpcError: { code: '55000', message: '' } as { code: string; message: string },
  rpcCalls: [] as string[],
  // permanent-out-supervisor's one call: its arguments and what it answers
  clearArgs: null as unknown,
  clearResult: { data: null as unknown, error: null as null | { code: string; message: string } },
}))
m.rpcError.message = RAW

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: async (fn: string, args: unknown) => {
      m.rpcCalls.push(fn)
      if (fn !== 'clear_permanent_out_assignments') return { data: null, error: m.rpcError }
      m.clearArgs = args
      return m.clearResult
    },
    from: () => {
      const q: Record<string, unknown> = {}
      q.select = () => q
      q.eq = () => q
      q.in = () => q
      q.maybeSingle = async () => ({ data: { id: 'det-1', status: 'operational' } })
      q.then = (resolve: (v: unknown) => unknown) => resolve({ data: [{ id: 'e1' }], error: null })
      return q
    },
  }),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true, access: { userId: 'u1' } }) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => new Error('limited') }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}), AUDIT_ACTIONS: { movement: {} } }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: async () => '2026-11-13' }))
vi.mock('@/lib/datetime/pht', async (orig) => ({ ...(await orig<object>()), todayPHT: () => '2026-11-13' }))
vi.mock('@/lib/dashboard/closed-stores-active-guards', () => ({ getClosedStoresWithActiveGuards: async () => [{ id: 'g1' }] }))
vi.mock('@/lib/dashboard/guards-on-terminated-detachments', () => ({ getGuardsOnTerminatedDetachments: async () => [{ id: 'g1' }] }))
vi.mock('@/lib/dashboard/misfiled-guards', () => ({ getMisfiledGuards: async () => [{ id: 'g1', actual_detachment_id: 'det-9' }] }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async () => [] }))

import { bulkApplyEmployeeMovement, bulkUndoEmployeeMovement } from '@/app/dashboard/admin/human-resources/employees/list/bulk-actions'
import { bulkReassignClosedStoreGuards, undoBulkReassignClosedStore } from '@/app/dashboard/admin/anomalies/closed-store-active-guards/actions'
import { bulkReassignTerminatedGuards, undoBulkReassignTerminated } from '@/app/dashboard/admin/anomalies/guards-terminated-detachment/actions'
import { reassignMisfiledGuards, undoReassignMisfiled } from '@/app/dashboard/admin/anomalies/misfiled-guards/actions'
import { clearPermanentOutAssignments } from '@/app/dashboard/admin/anomalies/permanent-out-supervisor/actions'
import { BULK_APPLY_FAILED_MESSAGE, BULK_UNDO_FAILED_MESSAGE } from '@/lib/employees/bulk-movements'
import { logAuditEvent } from '@/lib/audit-log'

const TOKEN = JSON.stringify({ movementIds: ['mv-1'], episodeIds: [null] })
const reassign = { guardIds: ['g1'], detachmentId: 'det-1', effectiveDate: '2026-11-13', reason: 'r' }

let consoleError: MockInstance
beforeEach(() => {
  m.rpcCalls.length = 0
  m.rpcError.code = '55000'
  m.rpcError.message = RAW
  m.clearArgs = null
  m.clearResult = { data: null, error: null }
  vi.mocked(logAuditEvent).mockClear()
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
})

function expectFixed(res: unknown, fixed: string) {
  expect(res).toEqual({ ok: false, error: fixed })
  expect(JSON.stringify(res)).not.toContain('secret_constraint')
  expect(JSON.stringify(res)).not.toContain('reload and try again (')
}

describe.each([
  ['Employees list', () => bulkApplyEmployeeMovement({
    movementType: 'resigned', effectiveDate: '2026-11-13', reason: 'r', detachmentId: null, expectedReturn: null,
    selection: { mode: 'ids', ids: ['g1'] },
  } as never), () => bulkUndoEmployeeMovement(TOKEN)],
  ['closed-store anomaly', () => bulkReassignClosedStoreGuards(reassign), () => undoBulkReassignClosedStore(TOKEN)],
  ['terminated-detachment anomaly', () => bulkReassignTerminatedGuards(reassign), () => undoBulkReassignTerminated(TOKEN)],
])('%s: a failed RPC returns fixed text', (_name, apply, undo) => {
  it.each([['55000', RAW], ['XX000', 'relation "employees" does not exist'], ['', 'fetch failed']])(
    'apply with SQLSTATE %j: the raw message is absent, the code is logged',
    async (code, message) => {
      m.rpcError.code = code
      m.rpcError.message = message
      const res = await apply()
      expect(m.rpcCalls).toEqual(['bulk_apply_guard_movement'])
      expectFixed(res, BULK_APPLY_FAILED_MESSAGE)
      expect(JSON.stringify(res)).not.toContain(message)
      expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('rpc failed'), expect.objectContaining({ code }))
    },
  )

  it('undo: the raw message is absent', async () => {
    const res = await undo()
    expect(m.rpcCalls).toEqual(['bulk_undo_guard_movement_rows'])
    expectFixed(res, BULK_UNDO_FAILED_MESSAGE)
  })
})

describe('misfiled-guards anomaly', () => {
  it('a failed apply group returns fixed skipped-row reasons, never the database text', async () => {
    const res = await reassignMisfiledGuards({ guardIds: ['g1'], reason: 'r' })
    expect(m.rpcCalls).toEqual(['bulk_apply_guard_movement'])
    expect(res).toMatchObject({ ok: true, applied: 0, skipped: [{ id: 'g1', reason: BULK_APPLY_FAILED_MESSAGE }] })
    expect(JSON.stringify(res)).not.toContain('secret_constraint')
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('rpc failed'), expect.objectContaining({ code: '55000' }))
  })

  it('undo returns fixed text', async () => {
    expectFixed(await undoReassignMisfiled(TOKEN), BULK_UNDO_FAILED_MESSAGE)
  })
})

describe('permanent-out-supervisor anomaly (#1913 fold-in)', () => {
  const pairs = [{ employeeId: 'e1', detachmentId: 'det-1' }]
  const FIXED = "Couldn't clear those assignments — reload the page and try again."

  it('a failed clear returns fixed text, never the database message, and logs the code', async () => {
    m.clearResult = { data: null, error: { code: '42501', message: 'permission denied for table detachment_supervisors' } }
    const res = await clearPermanentOutAssignments(pairs)
    expect(m.rpcCalls).toEqual(['clear_permanent_out_assignments'])
    expect(res).toEqual({ ok: false, error: FIXED })
    expect(JSON.stringify(res)).not.toContain('permission denied')
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('[clear-permanent-out]'), expect.objectContaining({ code: '42501' }))
  })

  // catches: "Cleared 0" being shown and audited when nothing was deleted; pair keys the database function does not read
  it('nothing deleted is an error, not an audited clear', async () => {
    m.clearResult = { data: [], error: null }
    const res = await clearPermanentOutAssignments(pairs)
    expect(m.clearArgs).toEqual({ p_pairs: [{ employee_id: 'e1', detachment_id: 'det-1' }] })
    expect(res).toEqual({ ok: false, error: 'None of the selected people are permanently out (already resolved?).' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // catches: a pair the database skipped (that person is still working) being counted and audited as cleared
  it('counts and audits only the pairs the database deleted', async () => {
    m.clearResult = { data: [{ employee_id: 'e2', detachment_id: 'det-2' }], error: null }
    const res = await clearPermanentOutAssignments([...pairs, { employeeId: 'e2', detachmentId: 'det-2' }])
    expect(res).toEqual({ ok: true, cleared: 1 })
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: { cleared: 1, pairs: ['e2:det-2'] } }))
  })
})
