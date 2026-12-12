import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { THRESHOLDS } from '@/lib/dashboard/anomalies/thresholds'
import { inspectionBelowTargetStreakRule } from '@/lib/dashboard/anomalies/rules/inspection-below-target-streak'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Inspection Below Target' }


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

  const supabase = await createClient()
  const today = getRequestTodayPHT()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = await inspectionBelowTargetStreakRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={`${result.count} ${result.count === 1 ? 'site' : 'sites'} below ${THRESHOLDS.inspectionBelowTargetFloorPct}% for ${THRESHOLDS.inspectionBelowTargetStreakDays}+ consecutive days`}
      items={result.items}
      filename={`inspection-below-target-streak-${today}.csv`}
      page={page}
      perPage={perPage}
      banner={
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
          These inspection-enabled sites stayed below {THRESHOLDS.inspectionBelowTargetFloorPct}% compliance for
          at least {THRESHOLDS.inspectionBelowTargetStreakDays} consecutive days. Days when nobody was on DAR are
          skipped, not counted against the site. Click a name to open its compliance report.
        </div>
      }
    />
  )
}
