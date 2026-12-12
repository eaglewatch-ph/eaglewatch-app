// app/dashboard/admin/anomalies/training-refresher/page.tsx
// Drill-down list: guards whose recurring training certification is overdue.
import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { trainingRefresherRule } from '@/lib/dashboard/anomalies/rules/training-refresher'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Training Refresher' }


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
  const result = await trainingRefresherRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={result.subtitle ? `${result.count} flagged · ${result.subtitle}` : `${result.count} flagged`}
      items={result.items}
      filename={`training-refresher-overdue-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
