import { describe, it, expect, vi, beforeEach } from 'vitest'

const loadEmployeePii = vi.fn()
vi.mock('@/lib/employees/pii-lookup', () => ({
  loadEmployeePii: (...args: unknown[]) => loadEmployeePii(...args),
}))

import { getGuardWhereToReport } from '../where-to-report'

/** Every select() argument, by table, so a test can pin the columns the picker filters on. */
const selects: { table: string; columns: string }[] = []

type SupRow = { position: string; employees: { id: string; full_name: string; status: string; is_placeholder: boolean } | null }

function fakeSupabase(sups: SupRow[]) {
  const emp = {
    shift: 'DS',
    detachment_id: 'det-1',
    detachments: { id: 'det-1', name: 'Test Site', address_1: '1 Test St', address_2: null, city: 'Testville', latitude: null, longitude: null, contact_number: null },
  }
  return {
    from(table: string) {
      const q: Record<string, unknown> = {}
      q.select = (columns: string) => { selects.push({ table, columns }); return q }
      q.eq = () => q
      q.maybeSingle = async () => ({ data: emp })
      q.in = async () => ({ data: table === 'detachment_supervisors' ? sups : [] })
      return q
    },
  }
}

const row = (id: string, position: string, status = 'on_duty', is_placeholder = false): SupRow => ({
  position,
  employees: { id, full_name: `Name ${id}`, status, is_placeholder },
})

beforeEach(() => {
  selects.length = 0
  loadEmployeePii.mockReset()
  loadEmployeePii.mockImplementation(async (ids: string[]) => new Map(ids.map((id) => [id, { contact_number: '+639001234567' }])))
})

describe('getGuardWhereToReport supervisor pick', () => {
  it('selects the status and is_placeholder columns the inactive/placeholder filter reads', async () => {
    await getGuardWhereToReport(fakeSupabase([row('s2', 'Supervisor')]), 'g1')
    const sup = selects.find((x) => x.table === 'detachment_supervisors')
    expect(sup, 'detachment_supervisors was never selected').toBeDefined()
    expect(sup!.columns).toMatch(/\bstatus\b/)
    expect(sup!.columns).toMatch(/\bis_placeholder\b/)
  })

  it('returns the picked supervisor id and prefers the highest rank', async () => {
    const w = await getGuardWhereToReport(fakeSupabase([row('s2', 'Supervisor'), row('c1', 'Detachment Commander')]), 'g1')
    expect(w.supervisorEmployeeId).toBe('c1')
    expect(w.supervisorName).toBe('Name c1')
  })

  it('never picks an inactive employee', async () => {
    const w = await getGuardWhereToReport(
      fakeSupabase([row('c1', 'Detachment Commander', 'resigned'), row('s2', 'Supervisor', 'awol_permanent'), row('s3', 'Supervisor Reliever')]),
      'g1',
    )
    expect(w.supervisorEmployeeId).toBe('s3')
  })

  it('never picks a placeholder employee', async () => {
    const w = await getGuardWhereToReport(
      fakeSupabase([row('c1', 'Detachment Commander', 'on_duty', true), row('s2', 'Supervisor')]),
      'g1',
    )
    expect(w.supervisorEmployeeId).toBe('s2')
  })

  it('has no supervisor when only inactive or placeholder rows exist', async () => {
    const w = await getGuardWhereToReport(fakeSupabase([row('c1', 'Detachment Commander', 'dismissed'), row('s2', 'Supervisor', 'on_duty', true)]), 'g1')
    expect(w.supervisorEmployeeId).toBeNull()
    expect(w.supervisorName).toBeNull()
    expect(w.supervisorPhone).toBeNull()
    expect(loadEmployeePii).not.toHaveBeenCalled()
  })
})

describe('getGuardWhereToReport pii gate', () => {
  it('defaults to the guard home gate text', async () => {
    await getGuardWhereToReport(fakeSupabase([row('c1', 'Detachment Commander')]), 'g1')
    expect(loadEmployeePii.mock.calls[0][2]).toContain('guard viewing their own home')
  })

  it('records the caller-supplied gate', async () => {
    await getGuardWhereToReport(fakeSupabase([row('c1', 'Detachment Commander')]), 'g1', 'the guide page gated this')
    expect(loadEmployeePii.mock.calls[0][2]).toBe('the guide page gated this')
  })
})
