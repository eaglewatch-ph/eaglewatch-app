// app/dashboard/admin/anomalies/episode-missing-date/page.tsx
// Drill-down list: employment episodes whose dates contradict the employee
// record — a closed stint with no exit date (invisible to attrition and the
// Experience trend), or an open stint with no start date on an employee whose
// hire date IS known (which showed 17 guards a confident "0.0 years").
// Prior-guard-code markers (source='legacy_array') are dateless by design and
// never appear here. Each row links to the employee profile, where the
// employment timeline is edited.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { episodeMissingDateRule } from '@/lib/dashboard/anomalies/rules/episode-missing-date'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Episode Missing Date' }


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
  const result = await episodeMissingDateRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={`${result.count} flagged`}
      items={result.items}
      filename={`episode-missing-date-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
