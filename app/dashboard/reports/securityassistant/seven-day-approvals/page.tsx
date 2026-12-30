// "7th-Day Approvals" (issue #393): both clients' 7th-day duty cases by status and SA, for approvers only. Gated like the 7th-Day Duty tab, and the
// database enforces the same on every read and write. `?month=YYYY-MM` picks the month of the approved and rejected numbers.
import { redirect } from 'next/navigation'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { canEditSection, canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { getAuthUser } from '@/lib/auth'
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { fetchNonComplianceActions } from '@/lib/deviations/noncompliance-view'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { getRequestLayout } from '@/lib/ui/request-layout'
import { sevenDayRights } from '@/lib/seven-day/rights'
import { canOpenSevenDayApprovals } from '@/lib/seven-day/can-open-approvals'
import { loadSevenDayApprovals, loadSevenDayStatus } from '@/lib/seven-day/load'
import { loadSasBySite, loadSevenDayOverview } from '@/lib/seven-day/overview-load'
import { siteIdsForSas } from '@/lib/seven-day/overview'
import { summaryMonths } from '@/lib/seven-day/summary'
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

/** The switch, the month on offer and that month's overview. The months start at the feature's floor date: unread, the totals are not read. */
async function loadTotals(asked: string | undefined, today: string) {
  const switchRead = await loadSevenDayStatus()
  const months = summaryMonths('error' in switchRead ? null : switchRead.data.floor, today)
  const month = asked && months.includes(asked) ? asked : months[0]
  const overview = 'error' in switchRead ? switchRead : await loadSevenDayOverview(month)
  return { switchRead, months, month, overview }
}

export default async function SevenDayApprovalsPage({ searchParams }: { searchParams: Promise<{ month?: string }> }) {
  await requireSectionViewPage('reports-sa')
  const user = await getAuthUser()
  if (!user) redirect('/login')
  const roles = await getCurrentUserRoles()
  const access = await getAdminAccess()
  const rightsWhen = (active: boolean) => sevenDayRights({ roles, viewSA: canViewSection(access, 'reports-sa'), editSA: canEditSection(access, 'reports-sa'), active })
  // Approvers only; the menu row follows the same rule.
  if (!canOpenSevenDayApprovals(roles, access)) redirect('/dashboard/reports/securityassistant')

  const params = await searchParams
  const today = getRequestTodayPHT()
  const [{ switchRead, months, month, overview: overviewRead }, list, layout] = await Promise.all([loadTotals(params.month, today), loadSevenDayApprovals(), getRequestLayout()])
  const switchUnread = 'error' in switchRead
  const switchOn = !switchUnread && switchRead.data.active
  const rows = 'error' in list ? [] : list.data.rows
  const overview = 'error' in overviewRead ? null : overviewRead.data
  const [sas, { legacy, failed }] = await Promise.all([
    loadSasBySite(siteIdsForSas(overview ?? [], rows, 'error' in list ? [] : list.data.advance)),
    loadLegacy(rows),
  ])

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
      {/* The caption goes on a narrow screen, so the first case comes sooner. */}
      <PageHeading title="7th-Day Approvals" caption={<span className="hidden md:inline">7th-day duty cases of McDonald&apos;s and Planet Sports together. Waiting cases are grouped by Security Assistant, longest wait first.</span>} />
      <SevenDaySwitchAlerts unread={switchUnread} on={switchOn} />
      <SevenDayApprovals
        viewerId={user.id} rights={rightsWhen(switchOn)}
        list={'error' in list ? null : list.data} loadError={'error' in list ? list.error : null}
        legacy={legacy} legacyLoadFailed={failed}
        overview={overview} sasBySite={'error' in sas ? null : [...sas.data]}
        month={month} months={months} today={today} initialLayout={layout}
      />
    </div>
  )
}
