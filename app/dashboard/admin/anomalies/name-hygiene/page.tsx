// app/dashboard/admin/anomalies/name-hygiene/page.tsx
// Drill-down list: employees whose name/profile fields carry data-quality
// issues (junk suffix, glued initial, double space, ALL-CAPS, missing code…).
// Each row links to that employee's edit form to fix it.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { nameHygieneRule } from '@/lib/dashboard/anomalies/rules/name-hygiene'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Name Hygiene' }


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
  const result = await nameHygieneRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={`${result.count} flagged`}
      items={result.items}
      filename={`name-hygiene-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
