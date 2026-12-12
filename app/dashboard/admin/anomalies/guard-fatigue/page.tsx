// app/dashboard/admin/anomalies/guard-fatigue/page.tsx
// Drill-down list: guards currently on a fatigue-level consecutive-duty streak.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { fatigueRule } from '@/lib/dashboard/anomalies/rules/fatigue'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Guard Fatigue' }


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
  const result = await fatigueRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={`${result.count} flagged`}
      items={result.items}
      filename={`guard-fatigue-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
