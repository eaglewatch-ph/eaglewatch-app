import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { PeriodStoresPanel } from '@/components/reports/sa-payroll/AssignedStoresPanel'
import { loadAssignedStores } from '@/lib/sa-payroll/assigned-stores'
import { loadDayVisits } from '@/lib/sa-payroll/day-data'
import type { DayVisit } from '@/lib/sa-payroll/day-fingerprint'
import { periodStoreVisits } from '@/lib/sa-payroll/planned-vs-actual'

/**
 * Period panel of the admin detail page: visits per currently assigned store over the half-month. Stores are taken as of the period START.
 * `visitsByDay`: the period's visits when the page already loaded them (no second read); `null` = that load failed (stated, never an all-zero table); `undefined` = the page did not load them, so read them here.
 */
export default async function PeriodStoresSection({ saId, periodStart, periodEnd, visitsByDay }: { saId: string; periodStart: string; periodEnd: string; visitsByDay?: Map<string, DayVisit[]> | null }) {
  if (!hasAdminClient()) return <PeriodStoresPanel stores={{ ok: false }} summary={null} />
  const admin = createAdminClient()
  const [stores, visits] = await Promise.all([
    loadAssignedStores(admin, saId, periodStart),
    visitsByDay === undefined ? loadDayVisits(admin, { saId, periodStart, periodEnd }) : Promise.resolve(visitsByDay === null ? { ok: false as const } : { ok: true as const, byDay: visitsByDay }),
  ])
  const summary = stores.ok && visits.ok ? periodStoreVisits(stores.stores, visits.byDay) : null
  return <PeriodStoresPanel stores={stores} summary={summary} />
}
