// app/dashboard/admin/anomalies/onduty-unclosed-leave/page.tsx
// Drill-down list: guards stored on_duty who still have an unclosed overdue
// leave (the supervisor roster demotes them to AWOL-Unverified). Fixed by the
// close_stale_leave_returns sweep — see the stale-leave-autoclose spec.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { onDutyUnclosedLeaveRule } from '@/lib/dashboard/anomalies/rules/onduty-unclosed-leave'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Onduty Unclosed Leave' }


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
  const result = await onDutyUnclosedLeaveRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={`${result.count} flagged`}
      items={result.items}
      filename={`onduty-unclosed-leave-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
