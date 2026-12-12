// app/dashboard/admin/anomalies/terminal-guard-activity/page.tsx
// Drill-down list: operational movements — and approved guard requests — filed
// against permanently-out guards (dismissed / backout / resigned /
// awol_permanent / deceased). This is the adjacent-code shape: a leave filed
// against a guard who had resigned years earlier because the guard code was one off, which
// the AWOL sweep then cascaded off. Movement rows link into the movement queue
// filtered to that guard (where the row can be cancelled); request rows link to
// the request detail page. Exit corrections and re-enrolments are not listed —
// they are legitimate against a terminal record.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { terminalGuardActivityRule } from '@/lib/dashboard/anomalies/rules/terminal-guard-activity'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Terminal Guard Activity' }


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
  const result = await terminalGuardActivityRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={`${result.count} filed against a guard who has left`}
      items={result.items}
      filename={`terminal-guard-activity-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
