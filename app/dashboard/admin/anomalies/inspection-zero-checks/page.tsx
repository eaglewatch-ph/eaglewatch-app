import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { inspectionZeroChecksRule } from '@/lib/dashboard/anomalies/rules/inspection-zero-checks'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Inspection Zero Checks' }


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
  const result = await inspectionZeroChecksRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={`${result.count} inspection-enabled ${result.count === 1 ? 'site' : 'sites'} with a completed shift and zero checks`}
      items={result.items}
      filename={`inspection-zero-checks-${today}.csv`}
      page={page}
      perPage={perPage}
      banner={
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
          These inspection-enabled detachments had a completed shift with zero post inspections filed. Click a
          name to open its Post Inspections compliance report.
        </div>
      }
    />
  )
}
