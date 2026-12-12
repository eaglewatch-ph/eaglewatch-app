// Server half of the Planet Sports Dashboard analytics: loads today's rollup +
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
import { PS_CONFIG } from '@/lib/store-shifts/clients'
import { buildBrandMatrix } from '@/lib/store-shifts/brand-matrix'
import PsStoreShiftsClient from './PsStoreShiftsClient'

export default async function PsStoresAnalytics({ from, to, asof }: { from?: string; to?: string; asof?: string | string[] }) {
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
    loadShiftRollup(supabase, PS_CONFIG, { authAsOf: asOf.date }),
    loadTrendHistory(supabase, PS_CONFIG, { from, to }),
  ])
  const trend = withLivePoint(hist, roll, PS_CONFIG.clientName)
  // Evidence + suggestions for the DQ Fix buttons — editors only, and only when there is something to fix. The admin
  // client reads dq_notify_claims (no session grants) so the Ask SAs buttons can skip stores already asked this week.
  const fixContext = (canEditMasterLists || canEditClients) && roll.dq.length > 0
    ? await loadDqFixContext(supabase, PS_CONFIG, roll.dq, getRequestTodayPHT(), hasAdminClient() ? createAdminClient() : undefined)
    : null
  const { summary, perStore, dq, agg } = roll

  // Brand x Area matrix (plain data — the config carries functions, so the client
  // must not receive PS_CONFIG; build the matrix server-side).
  const matrix = buildBrandMatrix(perStore, PS_CONFIG)
  // The Brand × Area table counts authorized posts as of ?asof over the as-of cohort's own store list — closed-since
  // stores included (spec §6) — not today's stores (built here so the client payload stays the minimal `auth`).
  const authMatrix = buildBrandMatrix(roll.auth.stores, PS_CONFIG)
  // KPI scalar extracted from the Map-bearing summary (which itself is NOT serializable).
  const kpis = { distinctStores: summary.distinctStores }

  return (
    <div>
      <div className="border-b bg-white px-4 py-3 md:px-6">
        <h1 className="text-lg font-semibold text-gray-900">Planet Sports Stores — Shift Count</h1>
        <p className="mt-0.5 text-sm text-gray-500">
          Authorized posts, man-hours and reliever requirements across all Planet Sports retail
          detachments, by brand and area, with the daily trend. Day-only model; windows fall back
          to IDOF authorization.
        </p>
      </div>
      <PsStoreShiftsClient
        stores={perStore}
        dq={dq}
        agg={agg}
        matrix={matrix}
        authMatrix={authMatrix}
        auth={roll.auth}
        phonesUnavailable={roll.phonesUnavailable}
        authAdjusted={asOf.adjusted}
        kpis={kpis}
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
