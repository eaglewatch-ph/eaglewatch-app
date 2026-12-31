import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  allowed: true,
  rpc: vi.fn(),
  revalidate: vi.fn(),
}))
vi.mock('next/cache', () => ({ revalidatePath: m.revalidate }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => undefined) }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async () => (m.allowed ? { ok: true } : { ok: false, error: 'read-only' })),
}))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { detachment: { update: 'u' } } }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({ rpc: m.rpc })) }))

import { correctPositionPeriods, removeSupervisorAssignment, saveSupervisorAssignment } from '../mutations'
import { SUPERVISOR_RETRY_TEXT, supervisorResultText } from '@/lib/employees/supervisor-results'

const save = () => saveSupervisorAssignment({ detachmentId: 'd1', employeeId: 'e1', expected: { shift: 'DS' }, values: { shift: 'NS' } })

beforeEach(() => {
  vi.clearAllMocks()
  m.allowed = true
  m.rpc.mockResolvedValue({ data: { result: 'saved' }, error: null })
})

describe('Supervisors tab writes', () => {
  // Failure caught: a viewer without the Clients edit right calling the action straight.
  it('a denied caller throws and nothing is written', async () => {
    m.allowed = false
    await expect(save()).rejects.toThrow('read-only')
    expect(m.rpc).not.toHaveBeenCalled()
  })

  // Failure caught: a refused save reported as saved, or a stale screen never loading again.
  it('a stale answer is a fixed text that asks the screen to read again, and nothing is revalidated', async () => {
    m.rpc.mockResolvedValue({ data: { result: 'stale' }, error: null })
    expect(await save()).toEqual({ error: supervisorResultText('save_supervisor_assignment', 'stale'), reread: true })
    expect(m.revalidate).not.toHaveBeenCalled()
  })

  // Failure caught: the database's own message reaching the screen.
  it('a database error never shows its own text', async () => {
    m.rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'relation "x" does not exist' } })
    const r = await removeSupervisorAssignment({
      detachmentId: 'd1', employeeId: 'e1', reason: 'left',
      expected: { position: 'Supervisor', shift: null, promotion_order_label: null, position_since: null },
    })
    expect(r).toEqual({ error: SUPERVISOR_RETRY_TEXT, reread: true })
  })

  // Failure caught: moving a shared boundary on both periods sends it twice, and the second is answered "stale".
  it('sends a shared boundary once and gives both periods the one result', async () => {
    const period = { employee_id: 'e1', detachment_id: 'd1', detachment_name: 'Site', merged_away: false }
    m.rpc.mockResolvedValue({ data: [{ id: 1, result: 'saved' }], error: null })
    const r = await correctPositionPeriods('d1', [
      { ...period, id: 1, expected: { started_on: '2025-01-01', ended_on: '2025-06-01' }, started_on: '2025-01-01', ended_on: '2025-07-01' },
      { ...period, id: 2, expected: { started_on: '2025-06-01', ended_on: null }, started_on: '2025-07-01', ended_on: null },
    ])
    expect((m.rpc.mock.calls[0][1] as { p_rows: { id: number }[] }).p_rows.map((p) => p.id)).toEqual([1])
    expect(r).toEqual({ ok: true, data: { failed: [], reread: false } })
  })
})
