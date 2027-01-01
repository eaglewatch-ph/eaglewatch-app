import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ allowed: true, rpc: vi.fn(), section: vi.fn(), revalidate: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: m.revalidate }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => undefined) }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: m.section.mockImplementation(async () => (m.allowed ? { ok: true, access: { userId: 'u1' } } : { ok: false, error: 'read-only' })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { employee: { supervisor_dates_save: 's' } } }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({ rpc: m.rpc })) }))

import { addSupervisorPeriod, correctSupervisorPeriods } from '../actions'

const edit = {
  id: 1, employee_id: 'e1', detachment_id: 'd1', detachment_name: 'Site', merged_away: false,
  expected: { started_on: '2025-01-01', ended_on: null }, started_on: '2025-02-01', ended_on: null,
}
const earlier = { siteId: 'd1', position: 'Supervisor', startedOn: '2023-01-01', endedOn: '2024-01-01' }

beforeEach(() => {
  vi.clearAllMocks()
  m.allowed = true
})

describe('position history writes from the employee profile', () => {
  // Failure caught: the profile's saves not reaching the database for someone with the Human Resources edit right.
  it('with the Human Resources edit right, both are saved', async () => {
    m.rpc.mockResolvedValueOnce({ data: [{ id: 1, result: 'saved' }], error: null }).mockResolvedValueOnce({ data: { result: 'saved' }, error: null })
    expect(await correctSupervisorPeriods('e1', [edit])).toEqual({ ok: true, data: { failed: [], reread: false } })
    expect(await addSupervisorPeriod('e1', earlier)).toEqual({ ok: true })
    expect(m.section).toHaveBeenCalledWith('human-resources')
    expect(m.rpc.mock.calls.map((c) => c[0])).toEqual(['correct_position_periods', 'add_position_period'])
    expect(m.rpc.mock.calls[1][1]).toMatchObject({ p_employee_id: 'e1', p_detachment_id: 'd1', p_source: 'manual' })
    expect(m.revalidate).toHaveBeenCalledWith('/dashboard/admin/human-resources/employees/e1')
  })

  // Failure caught: someone without that right calling an action straight.
  it('without it, nothing is written', async () => {
    m.allowed = false
    expect(await correctSupervisorPeriods('e1', [edit])).toEqual({ error: 'read-only' })
    expect(await addSupervisorPeriod('e1', earlier)).toEqual({ error: 'read-only' })
    expect(m.rpc).not.toHaveBeenCalled()
  })
})
