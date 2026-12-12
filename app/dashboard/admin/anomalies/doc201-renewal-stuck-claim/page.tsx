// app/dashboard/admin/anomalies/doc201-renewal-stuck-claim/page.tsx
// Drill-down list: doc201 renewals whose approval started and never finished
// (approved, claim still set, older than STALE_CLAIM_MINUTES), longest-stuck first.
// Click one to land in the admin renewals queue filtered to that guard, where
// Approve / Reject take the stale claim over.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { doc201RenewalStuckClaimRule } from '@/lib/dashboard/anomalies/rules/doc201-renewal-stuck-claim'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: '201 renewals stuck mid-approval' }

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
  // The list names guards, documents and detachments: the Deployment section view gate the Renewals queue sits behind (R1-B2).
  await requireSectionViewPage('deployment')

  const sp = await searchParams
  const page = Math.max(1, parseInt(sp?.page ?? '1', 10) || 1)
  const perPage = Math.max(1, parseInt(sp?.per_page ?? '25', 10) || 25)

  const supabase = await createClient()
  const today = getRequestTodayPHT()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = await doc201RenewalStuckClaimRule.compute({ supabase: supabase as any, today, nowMs: getRequestNow() })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={
        result.unavailable
          ? 'This check is temporarily unavailable — the stuck renewal query failed. Try again shortly.'
          : 'Renewals whose approval started but never finished, longest-stuck first. Approve again or reject from the Renewals queue.'
      }
      items={result.items}
      unavailable={result.unavailable}
      filename={`doc201-renewal-stuck-claim-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
