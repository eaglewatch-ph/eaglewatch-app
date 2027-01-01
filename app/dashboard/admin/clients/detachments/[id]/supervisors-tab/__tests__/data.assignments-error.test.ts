import { describe, expect, it, vi } from 'vitest'

// The assignments read fails; every other read is fine.
const assignmentsResult = { data: null as unknown, error: { message: 'boom' } as unknown }
const table = (result: { data: unknown; error: unknown }, one: unknown) => {
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'in', 'or', 'order', 'limit']) q[m] = () => q
  q.is = () => q
  q.range = () => q
  q.maybeSingle = async () => ({ data: one, error: null })
  q.then = (resolve: (v: unknown) => unknown) => resolve(result)
  return q
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (name: string) =>
      table(name === 'detachment_supervisors' ? assignmentsResult : { data: [], error: null }, name === 'detachments' ? { name: 'Site' } : null),
  }),
}))
const amounts = { client_subsidized: '1200', agency_subsidized: null, standard_override: null }
vi.mock('@/lib/allowance/compute', () => ({
  computeAllowanceForDetachment: async () => ({ rows: [], headcount: null, headcountScope: null, tiers: [], storedByKey: new Map([['det-1:e1', amounts]]) }),
}))
vi.mock('@/lib/sa-scope/head-chips', () => ({
  deriveSaChipEmployees: () => [],
  loadHeadChipInfo: async () => ({}),
}))

import { loadSupervisorsTabData } from '../data'

// Production failure: a failed assignments read came back as an empty roster, so the tab rendered an empty table that
// still posted supervisors_loaded=1, and the next unrelated Save Detachment wiped every real assignment.
describe('loadSupervisorsTabData — assignments read failure', () => {
  it('rejects instead of returning an empty assignedSupervisors', async () => {
    await expect(loadSupervisorsTabData('det-1')).rejects.toThrow('Could not load the supervisor assignments.')
  })
})

// Production failure: a person the computation returns no row for lost their stored amounts on the way to the panel.
describe('loadSupervisorsTabData — stored amounts', () => {
  it('gives each person on the tab the amounts on file, computed row or not', async () => {
    assignmentsResult.data = [{ employee_id: 'e1', position: null, shift: null, promotion_order_label: null }]
    assignmentsResult.error = null
    expect((await loadSupervisorsTabData('det-1')).people.e1.stored).toEqual(amounts)
  })
})
