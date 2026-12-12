// app/dashboard/admin/deployment/expiring-files/licences/LicencesView.tsx
//
// The Licences tab (async server component): the guards the Overview calendar counts in a License cell, read through
// doc201_licence_due_rows (SERVICE ROLE only, so the admin client). The authorization is HERE, before the admin client exists: the page's
// 201 Files gate (Deployment section view; the layout already required it, this re-checks on the server render that reads the list) is the
// ONLY thing that earns `{ all: true }`. Without it the list is not read at all. A failed read throws (error boundary), never a silently
// short list. The "No licence date" window's count rides along (null when it cannot be read: a badge never fails the page).

import { createAdminClient } from '@/lib/supabase/admin'
import { getAdminAccess, canViewSection, canEditSection } from '@/lib/admin-rbac/access'
import { loadLicenceRows, loadNoDateCount, parseLicenceListParams } from '@/lib/doc201/licence-list'
import { withDetachmentCommanders } from '@/lib/doc201/detachment-commanders'
import LicencesTable from './LicencesTable'

const DOWNLOAD_BASE = '/dashboard/admin/deployment/expiring-files/licences'

export default async function LicencesView({ sp, today }: { sp: Record<string, string | undefined>; today: string }) {
  const access = await getAdminAccess()
  // isAdmin too: a section gate alone admits a classified non-admin, and this reads through the service-role client (lint:authz).
  if (!access?.isAdmin || !canViewSection(access, 'deployment')) {
    return (
      <div className="rounded-lg border border-dashed border-gray-200 bg-gray-50 px-4 py-12 text-center text-sm text-gray-500">
        You do not have access to the licence list.
      </div>
    )
  }
  const params = parseLicenceListParams(sp, today)
  const admin = createAdminClient()
  const scope = { all: true } as const
  let { rows, total } = await loadLicenceRows(admin, today, params, scope)
  // A stale ?page= past the end (the list shrank, or a shared link): show the last page, not an empty one.
  if (rows.length === 0 && total > 0) {
    const lastPage = Math.ceil(total / params.perPage)
    params.page = lastPage
    ;({ rows, total } = await loadLicenceRows(admin, today, params, scope))
  }
  rows = await withDetachmentCommanders(admin, rows)
  // Skipped in the no-date window itself: there the table labels the option with `total`.
  const noDateCount = params.noDate ? null : await loadNoDateCount(admin, today, params, scope)
  return (
    <LicencesTable
      rows={rows}
      total={total}
      today={today}
      params={params}
      downloadBase={DOWNLOAD_BASE}
      profileBase="/dashboard/admin/human-resources/employees"
      profileSuffix="?tab=documents"
      canNotify={canEditSection(access, 'deployment')}
      noDateCount={noDateCount}
    />
  )
}
