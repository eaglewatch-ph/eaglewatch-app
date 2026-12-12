// app/dashboard/admin/anomalies/manhour-change-without-idof/page.tsx
// Drill-down list: participating, IDOF-covered detachments whose actual on-duty
// headcount has differed from authorized for N consecutive completed days with
// no IDOF filed in that window.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { manhourChangeWithoutIdofRule } from '@/lib/dashboard/anomalies/rules/manhour-change-without-idof'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Manhour Change Without IDOF' }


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
  const result = await manhourChangeWithoutIdofRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={`${result.count} flagged`}
      items={result.items}
      filename={`manhour-change-without-idof-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
