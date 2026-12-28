// "7th-Day Approvals" (issue #393): both clients' cases waiting for a decision, for approvers only. Gated like the 7th-Day Duty tab, and the
// database enforces the same on every read and write.
import { redirect } from 'next/navigation'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { canEditSection, canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { getAuthUser } from '@/lib/auth'
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { fetchNonComplianceActions } from '@/lib/deviations/noncompliance-view'
import { sevenDayRights } from '@/lib/seven-day/rights'
import { canOpenSevenDayApprovals } from '@/lib/seven-day/can-open-approvals'
import { loadSevenDayApprovals, loadSevenDayStatus } from '@/lib/seven-day/load'
import type { ApprovalRow } from '@/lib/seven-day/approvals'
import type { DeviationActionRecord } from '@/components/reports/NonComplianceDashboard'
import SevenDayApprovals from '@/components/seven-day/SevenDayApprovals'
import { SevenDaySwitchAlerts } from '@/components/seven-day/SwitchAlerts'
import { legacyKeyFor } from '@/components/seven-day/helpers'
import { PageHeading } from '@/components/ui/page-heading'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'

export const metadata = { title: '7th-Day Approvals' }

export const dynamic = 'force-dynamic'

/** Reasons and approvals recorded on the old Non-Compliance menu, for the history drawer. A failed read is passed on, never shown as none. */
async function loadLegacy(rows: ApprovalRow[]): Promise<{ legacy: Record<string, DeviationActionRecord[]>; failed: boolean }> {
  const keys = rows.flatMap((r) => r.group.days.map((d) => legacyKeyFor(r.group.guard_id, d.work_date)))
  if (!keys.length) return { legacy: {}, failed: false }
  try {
    const supabase = await createClient()
    // Every store of both clients, as an admin's tab passes its client's: an old reason may sit at a store the day has since moved from.
    const stores = await fetchAllRows<{ id: string }>(() => supabase.from('detachments').select('id, clients!client_id!inner(name)').in('clients.name', ['McDonalds', 'Planet Sports']))
    const read = await fetchNonComplianceActions(supabase, { keys, detachmentIds: stores.map((s) => s.id) })
    return { legacy: Object.fromEntries(read.byKey), failed: !!read.error }
  } catch {
    return { legacy: {}, failed: true }
  }
}

export default async function SevenDayApprovalsPage() {
  await requireSectionViewPage('reports-sa')
  const user = await getAuthUser()
  if (!user) redirect('/login')
  const roles = await getCurrentUserRoles()
  const access = await getAdminAccess()
  const rightsWhen = (active: boolean) => sevenDayRights({ roles, viewSA: canViewSection(access, 'reports-sa'), editSA: canEditSection(access, 'reports-sa'), active })
  // Approvers only; the menu row follows the same rule.
  if (!canOpenSevenDayApprovals(roles, access)) redirect('/dashboard/reports/securityassistant')

  const [switchRead, list] = await Promise.all([loadSevenDayStatus(), loadSevenDayApprovals()])
  const switchUnread = 'error' in switchRead
  const switchOn = !switchUnread && switchRead.data.active
  const { legacy, failed } = await loadLegacy('error' in list ? [] : list.data.rows)

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
      <PageHeading title="7th-Day Approvals" caption="Every 7th-day duty case waiting for a decision, McDonald's and Planet Sports together, oldest first." />
      <SevenDaySwitchAlerts unread={switchUnread} on={switchOn} />
      <SevenDayApprovals
        viewerId={user.id} rights={rightsWhen(switchOn)}
        list={'error' in list ? null : list.data} loadError={'error' in list ? list.error : null}
        legacy={legacy} legacyLoadFailed={failed}
      />
    </div>
  )
}
