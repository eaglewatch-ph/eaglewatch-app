import { describe, it, expect, vi } from 'vitest'

const rows = vi.hoisted(() => ({ value: [] as unknown[] }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async () => rows.value }))

import { getStaffingCensus } from '../staffing-census'

describe('getStaffingCensus managerClass', () => {
  // Failure caught: the Settings recipient count includes a non-admin with a stale
  // Manager classification, who the send (resolve-audience) no longer emails.
  it('counts a Manager classification only for admin-tier logins', async () => {
    rows.value = [
      { roles: ['department_manager'], admin_classifications: [], manager_classifications: ['deployment_manager'] },
      { roles: ['super_admin'], admin_classifications: [], manager_classifications: ['deployment_manager'] },
      { roles: ['supervisor'], admin_classifications: [], manager_classifications: ['deployment_manager'] },
      { roles: ['guard'], admin_classifications: [], manager_classifications: ['deployment_manager'] },
    ]
    const census = await getStaffingCensus()
    expect(census.managerClass).toEqual({ deployment_manager: 2 })
  })
})
