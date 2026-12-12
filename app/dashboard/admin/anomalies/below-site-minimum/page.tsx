// app/dashboard/admin/anomalies/below-site-minimum/page.tsx
// Drill-down list: guards currently posted at a detachment whose total experience
// (EW + outside) is below the site's minimum.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { belowSiteMinimumRule } from '@/lib/dashboard/anomalies/rules/below-site-minimum'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Below Site Minimum' }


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
  const result = await belowSiteMinimumRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={`${result.count} flagged`}
      items={result.items}
      filename={`below-site-minimum-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
