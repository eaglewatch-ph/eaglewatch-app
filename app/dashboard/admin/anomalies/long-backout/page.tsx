// app/dashboard/admin/anomalies/long-backout/page.tsx
// Drill-down list: backout episodes whose recorded span exceeds 90 days. A
// back-out never reported for duty, so months on record contradict the exit
// reason — these are likely misfiled resignations/dismissals, and while they
// stay misfiled their service is zeroed out of every experience figure. Each
// row links to the employee profile, where the employment timeline / movement
// record is corrected.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { longBackoutRule } from '@/lib/dashboard/anomalies/rules/long-backout'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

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
  const result = await longBackoutRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={`${result.count} flagged`}
      items={result.items}
      filename={`long-backout-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
