// app/dashboard/admin/deployment/expiring-files/overview/no-date-count.ts
//
// The count behind the Overview's "N guards with no licence date" link (NoDateLicenceLink), read ONLY for a caller who may open the Licences tab
// (isAdmin AND the Deployment section: the same gate LicencesView applies before it creates the service-role client). A caller who fails the gate
// gets null and the admin client is never created. Fail-soft: null on a failed read (loadNoDateCount) or any throw, so the calendar still renders
// and no link shows (never a 0). The filter is NO_DATE_COUNT_PARAMS, the one the link opens, so the figure equals the list's size.
import { createAdminClient } from '@/lib/supabase/admin'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { loadNoDateCount, parseLicenceListParams } from '@/lib/doc201/licence-list'
import { NO_DATE_COUNT_PARAMS } from './due-by-month-links'

export async function loadOverviewNoDateCount(today: string): Promise<number | null> {
  try {
    const access = await getAdminAccess()
    // isAdmin too: a section gate alone admits a classified non-admin, and this reads through the service-role client (lint:authz).
    if (!access?.isAdmin || !canViewSection(access, 'deployment')) return null
    return await loadNoDateCount(createAdminClient(), today, parseLicenceListParams(NO_DATE_COUNT_PARAMS, today), { all: true })
  } catch (error) {
    console.error('[doc201] loadOverviewNoDateCount', { error })
    return null
  }
}
