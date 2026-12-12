// app/dashboard/admin/anomalies/doc201-rejected-not-resubmitted/page.tsx
// Drill-down list: rejected doc201 renewal submissions that have sat for at
// least DOC201_REJECTED_RECOVERY_THRESHOLD_DAYS with no later submission for
// the same (employee, document type) pair — i.e. nobody ever resubmitted.
// Oldest rejection first. Click a row to land on the admin renewals queue's
// Decided history, filtered to that guard, where Reopen restores the row to
// pending without a fresh photo.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { doc201RejectedNotResubmittedRule } from '@/lib/dashboard/anomalies/rules/doc201-rejected-not-resubmitted'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: '201 renewals rejected and never resubmitted' }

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
  const result = await doc201RejectedNotResubmittedRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={
        result.unavailable
          ? 'This check is temporarily unavailable — the rejected-renewal recovery query failed. Try again shortly.'
          : 'Rejected renewal submissions with no later submission on file, oldest first. Use Reopen on the Decided tab to recover one without a fresh photo.'
      }
      items={result.items}
      unavailable={result.unavailable}
      filename={`doc201-rejected-not-resubmitted-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
