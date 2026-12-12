// app/dashboard/admin/anomalies/idof-hours-drift/page.tsx
// Drill-down list: active detachments (all clients) whose explicit duty-window
// length disagrees with the authorized IDOF hours. Admins with clients-edit can
// resolve drift inline (global banner + per-row), reusing the Manpower resolve flow.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { buildDriftAnomalyItems, loadDriftingStores, DRIFT_ANOMALY_LABEL } from '@/lib/dashboard/anomalies/rules/idof-hours-drift'
import DriftAnomalyList from './DriftAnomalyList'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — IDOF Hours Drift' }


export const dynamic = 'force-dynamic'

export default async function Page({
  searchParams,
}: {
  searchParams?: Promise<{ page?: string; per_page?: string }>
}) {
  try {
    await requireAdmin()
  } catch {
    redirect('/dashboard/overview')
  }

  const sp = await searchParams
  const page = Math.max(1, parseInt(sp?.page ?? '1', 10) || 1)
  const perPage = Math.max(1, parseInt(sp?.per_page ?? '25', 10) || 25)

  const access = await getAdminAccess()
  const canResolve = canEditSection(access, 'master-lists')

  const supabase = await createClient()
  const today = getRequestTodayPHT()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const stores = (await loadDriftingStores({ supabase: supabase as any, today })) ?? []
  const items = buildDriftAnomalyItems(stores)

  return (
    <DriftAnomalyList
      title={DRIFT_ANOMALY_LABEL}
      subtitle={`${items.length} flagged`}
      items={items}
      filename={`idof-hours-drift-${today}.csv`}
      page={page}
      perPage={perPage}
      stores={canResolve ? stores : []}
      canResolve={canResolve}
    />
  )
}
