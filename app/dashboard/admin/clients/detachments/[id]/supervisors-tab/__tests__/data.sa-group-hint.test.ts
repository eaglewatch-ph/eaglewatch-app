import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import { buildSnapshot } from '@/lib/store-groups/snapshot'

// A fake client: the store's own row, and its IDOF rows (the Manpower page's count ledger input: IDOF rows, else the saved count).
let detachmentRow: Record<string, unknown> | null
let idofRows: unknown[]
let idofError: unknown
const table = (name: string) => {
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'eq']) q[m] = () => q
  q.maybeSingle = async () => ({ data: detachmentRow, error: null })
  q.then = (resolve: (v: unknown) => unknown) => resolve(name === 'idof_entries' ? { data: idofRows, error: idofError } : { data: [], error: null })
  return q
}
const supabase = { from: (name: string) => table(name) }

const snapshot = buildSnapshot({
  branches: [
    { id: 'det-1', store_group: null, status: 'operational', sa_key: 'sa-1', sa_name_raw: null },
    { id: 'det-2', store_group: 3, status: 'operational', sa_key: 'sa-1', sa_name_raw: null },
  ],
  names: [],
})
vi.mock('@/lib/store-groups/snapshot', async (orig) => ({ ...(await orig<typeof import('@/lib/store-groups/snapshot')>()), loadStoreGroups: async () => snapshot }))
const resolveCanEditGroups = vi.fn()
vi.mock('@/lib/store-groups/server', () => ({ resolveCanEditGroups: (...a: unknown[]) => resolveCanEditGroups(...a) }))
let access: AdminAccess | null
vi.mock('@/lib/admin-rbac/access', async (orig) => ({ ...(await orig<typeof import('@/lib/admin-rbac/access')>()), getAdminAccess: async () => access }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => supabase }))
vi.mock('@/lib/allowance/compute', () => ({ computeAllowanceForDetachment: async () => ({}) }))
vi.mock('@/lib/sa-scope/head-chips', () => ({ deriveSaChipEmployees: () => [], loadHeadChipInfo: async () => ({}) }))

import { loadSaGroupHint } from '../data'

const TODAY = '2026-12-09' // a Wednesday
const adminAccess = (restrictions: string[] = []): AdminAccess => ({
  userId: 'u1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true, isActive: true,
  classifications: ['hr'], managerClassifications: [], restrictions: new Set(restrictions),
})
const sup = [{ id: 'sa-1', full_name: 'Ben Cruz', employee_type: 'sa' as const }]
beforeEach(() => {
  detachmentRow = { client_id: 'c1', status: 'operational', ds_count: 2, ns_count: 0, start_date: '2025-01-01', clients: { name: 'McDonalds' } }  // no IDOF row: the saved count is the requirement
  idofRows = []
  idofError = null
  access = adminAccess()
  resolveCanEditGroups.mockReset()
  resolveCanEditGroups.mockResolvedValue(true)
})

// Production failure (#3473): the hint pointed every viewer to the Manpower page's Move button, which is missing for a store without a live
// requirement and for an admin without the Reports SA view / Master Lists edit right.
describe('loadSaGroupHint — the Manpower instruction is only given where it leads to a control', () => {
  it('a viewer who can open the page and edit groups, for a store with a live requirement: the link with the page\'s own button label', async () => {
    const hint = await loadSaGroupHint(supabase, 'det-1', sup, TODAY)
    expect(hint).toEqual({ saName: 'Ben Cruz', groups: [3], move: { kind: 'link', href: '/dashboard/reports/securityassistant/mcdonalds/manpower', label: 'Move' } })
    expect(resolveCanEditGroups).toHaveBeenCalledWith(supabase, expect.objectContaining({ isAdmin: true, clientId: 'c1' }))
  })

  it('no link when the viewer lacks the Manpower group-edit right (Master Lists edit)', async () => {
    resolveCanEditGroups.mockResolvedValue(false)
    const hint = await loadSaGroupHint(supabase, 'det-1', sup, TODAY)
    expect(hint).toEqual({ saName: 'Ben Cruz', groups: [3], move: { kind: 'no_right' } })
  })

  it('no link when the viewer cannot open the Manpower page (Reports SA view restricted), even if they could edit groups', async () => {
    access = adminAccess(['hr:reports-sa:read'])
    const hint = await loadSaGroupHint(supabase, 'det-1', sup, TODAY)
    expect(hint?.move).toEqual({ kind: 'no_right' })
  })

  it('no link when the store has no live staffing requirement: the Manpower page does not list it', async () => {
    detachmentRow = { ...detachmentRow, ds_count: 0, ns_count: 0 }
    const hint = await loadSaGroupHint(supabase, 'det-1', sup, TODAY)
    expect(hint).toEqual({ saName: 'Ben Cruz', groups: [3], move: { kind: 'no_requirement' } })
  })

  it('a failed IDOF read means no hint at all, never a wrong "no requirement" claim or a broken tab', async () => {
    idofError = { message: 'boom' }
    expect(await loadSaGroupHint(supabase, 'det-1', sup, TODAY)).toBeNull()
  })
})
