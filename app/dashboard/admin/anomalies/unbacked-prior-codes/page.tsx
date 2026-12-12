// app/dashboard/admin/anomalies/unbacked-prior-codes/page.tsx
// Drill-down list: prior guard codes where `employees.previous_guard_codes` and
// the employment episodes it is DERIVED from disagree — either a code sitting in
// the array with no marker episode (armed to be wiped by the next episode write),
// or a code an episode carries that the array is missing (invisible to guard-code
// search until the trigger heals it). Expected to be empty. Each row links to the
// employee profile, where the marker episode is added on the employment timeline.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { unbackedPriorCodesRule } from '@/lib/dashboard/anomalies/rules/unbacked-prior-codes'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Unbacked Prior Codes' }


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
  const result = await unbackedPriorCodesRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={`${result.count} flagged`}
      items={result.items}
      filename={`unbacked-prior-codes-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
