// app/dashboard/admin/anomalies/onduty-missing-guard-code/page.tsx
// Drill-down list: guards marked on_duty whose guard_code is blank. The code
// keys every attendance record, so a deployed guard without one loses manhours
// until it's filled in. Each row links to that employee's edit form.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { onDutyMissingGuardCodeRule } from '@/lib/dashboard/anomalies/rules/onduty-missing-guard-code'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Onduty Missing Guard Code' }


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
  const result = await onDutyMissingGuardCodeRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={`${result.count} flagged`}
      items={result.items}
      filename={`onduty-missing-guard-code-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
