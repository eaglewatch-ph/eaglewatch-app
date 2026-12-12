// app/dashboard/admin/anomalies/profile-completeness/page.tsx
// Drill-down list: active employees missing key demographic fields
// (gender / contact number / birth date / hire date). Seeded TEST* fixtures are
// excluded by the view — they were 19 of its 25 rows. Each row links to that
// employee's edit form to fill the gaps.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { profileCompletenessRule } from '@/lib/dashboard/anomalies/rules/profile-completeness'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Profile Completeness' }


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
  const result = await profileCompletenessRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={`${result.count} flagged`}
      items={result.items}
      filename={`profile-completeness-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
