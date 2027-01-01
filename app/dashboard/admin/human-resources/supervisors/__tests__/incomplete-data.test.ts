import { describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))

import { loadIncompletePeople } from '../incomplete-data'

const tables: Record<string, unknown[]> = {
  employees: ['e1', 'e2'].map((id) => ({ id, full_name: id, guard_code: null, user_id: 'u', linked_user_ids: null, start_date: null })),
  // e1 has an amount at one of two sites; e2 only at a site they are no longer on.
  detachment_supervisor_allowance: [
    { employee_id: 'e1', detachment_id: 'd1', client_subsidized: '1,500', agency_subsidized: null },
    { employee_id: 'e2', detachment_id: 'd-left', client_subsidized: '900', agency_subsidized: null },
  ],
}
const supabase = {
  from: (table: string) => {
    const b: Record<string, unknown> = {}
    for (const f of ['select', 'in', 'lte', 'or', 'order']) b[f] = () => b
    b.range = async () => ({ data: tables[table] ?? [], error: null })
    return b
  },
}
const site = (employeeId: string, detachmentId: string, position = 'Supervisor') => ({ employeeId, detachmentId, detachmentName: detachmentId, position })

describe('Incomplete info: allowance not recorded', () => {
  // Caught: someone paid at one of their sites listed as having no allowance, or a reliever with none left off the list.
  it('counts a person only when none of their sites has an amount', async () => {
    const people = await loadIncompletePeople(
      supabase, [site('e1', 'd1'), site('e1', 'd2'), site('e2', 'd2', 'Supervisor Reliever')], new Map(), false, '2026-03-02')
    expect(people.map((p) => [p.employeeId, p.sites.map((s) => s.allowanceMissing)])).toEqual([['e1', [false, false]], ['e2', [true]]])
  })
})
