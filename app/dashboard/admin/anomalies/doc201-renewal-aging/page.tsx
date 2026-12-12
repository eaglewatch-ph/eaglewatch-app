// app/dashboard/admin/anomalies/doc201-renewal-aging/page.tsx
// Drill-down list: pending doc201 renewal submissions older than the 3-day
// review SLA (RENEWAL_AGING_THRESHOLD_DAYS), oldest first. Click a submission
// to land in the admin renewals queue filtered to that guard.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { doc201RenewalAgingRule } from '@/lib/dashboard/anomalies/rules/doc201-renewal-aging'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: '201 renewals stuck in review' }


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
  const result = await doc201RenewalAgingRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={
        result.unavailable
          ? 'This check is temporarily unavailable — the 201 renewal aging query failed. Try again shortly.'
          : 'Pending renewal submissions older than the 3-day review SLA, oldest first.'
      }
      items={result.items}
      unavailable={result.unavailable}
      filename={`doc201-renewal-aging-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
