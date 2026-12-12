// Server half of the McDonald's Dashboard analytics: loads today's rollup +
// the snapshot trend for the requested range (+ the IDOF-authorized figures as of
// ?asof) and renders the client. Auth is
// the page's job (resolveDashboardViewer + requireSaOrAdmin ran first).
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { getAdminAccess, canEditSection, canViewSection } from '@/lib/admin-rbac/access'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { normalizeAsOf } from '@/lib/store-shifts/date-range'
import { loadShiftRollup } from '@/lib/store-shifts/load-shift-rollup'
import { loadDqFixContext } from '@/lib/store-shifts/load-dq-fix-context'
import { loadTrendHistory, withLivePoint } from '@/lib/store-shifts/load-dashboard-trend'
import { buildStoreShiftCounts } from '@/lib/store-shifts/sa-workload'
import { MCDO_CONFIG } from '@/lib/store-shifts/clients'
import StoreShiftsClient, { type SummaryView } from './StoreShiftsClient'

export default async function McdoStoresAnalytics({ from, to, asof }: { from?: string; to?: string; asof?: string | string[] }) {
  const supabase = await createClient()
  const access = await getAdminAccess()
  // Backfill dialog actions are keyed `master-lists`; a non-admin SA can only VIEW.
  const canEditMasterLists = canEditSection(access, 'master-lists')
  // SA → profile links: that page gates on requireAdminSection('human-resources').
  const canViewEmployees = canViewSection(access, 'human-resources')
  // DQ Fix buttons: terminate / IDOF options need `clients` edit; window fills need
  // `master-lists` edit (canEditMasterLists above). The store-name link goes to
  // the detachment page, whose layout gates on the `clients` VIEW section.
  const canEditClients = canEditSection(access, 'clients')
  const canViewDetachments = canViewSection(access, 'clients')

  // Same "today" source loadShiftRollup uses, so the as-of date can never be "after today" by a clock skew.
  const asOf = normalizeAsOf(asof, getRequestTodayPHT())
  const [roll, hist] = await Promise.all([
    loadShiftRollup(supabase, MCDO_CONFIG, { authAsOf: asOf.date }),
    loadTrendHistory(supabase, MCDO_CONFIG, { from, to }),
  ])
  const trend = withLivePoint(hist, roll, MCDO_CONFIG.clientName)
  // Evidence + suggestions for the DQ Fix buttons — editors only, and only when there is something to fix. The admin
  // client reads dq_notify_claims (no session grants) so the Ask SAs buttons can skip stores already asked this week.
  const fixContext = (canEditMasterLists || canEditClients) && roll.dq.length > 0
    ? await loadDqFixContext(supabase, MCDO_CONFIG, roll.dq, getRequestTodayPHT(), hasAdminClient() ? createAdminClient() : undefined)
    : null
  const { clientName, summary, perStore, dq, agg, dayPosts, nightPosts } = roll

  const view: SummaryView = {
    clientName,
    hoursPresent: summary.hoursPresent,
    totalPosts: summary.totalPosts,
    distinctStores: summary.distinctStores,
    dayPosts,
    nightPosts,
    regions: summary.regions.map((r) => ({
      region: r.region,
      totalPosts: r.totalPosts,
      cells: summary.hoursPresent.map((h) => {
        const c = r.byHours.get(h) ?? { day: 0, night: 0 }
        return { hours: h, day: c.day, night: c.night }
      }),
    })),
  }

  return (
    <div>
      <div className="border-b border-gray-200 bg-white px-4 py-3 md:px-6">
        <h1 className="text-lg font-semibold text-gray-900">McDonald&apos;s Stores — Shift Count</h1>
        <p className="text-sm text-gray-500">
          Manned posts by shift length and shift, split by region — with contracted man-hours, required
          relievers, coverage, a data-quality cross-check against the IDOF ledger, and the daily trend.
        </p>
      </div>
      <StoreShiftsClient
        summary={view}
        stores={perStore}
        dq={dq}
        agg={agg}
        auth={roll.auth}
        phonesUnavailable={roll.phonesUnavailable}
        authAdjusted={asOf.adjusted}
        trend={trend}
        shiftCounts={buildStoreShiftCounts(roll.rows)}
        canEditMasterLists={canEditMasterLists}
        canViewEmployees={canViewEmployees}
        canEditClients={canEditClients}
        canViewDetachments={canViewDetachments}
        fixContext={fixContext}
      />
    </div>
  )
}
