// app/dashboard/admin/anomalies/wrongly-pinned-detachments/page.tsx
// Drill-down list: sites whose stored coordinates are wrong, evidenced by every
// guard who files there standing together, kilometres from the pin.
//
// The fix is an UPDATE of detachments.latitude/longitude — NEVER the
// sound-offs. Repairing the sound-offs here would move real duty to a store the
// guards were never at, which is the exact mistake this rule exists to prevent.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { wronglyPinnedDetachmentsRule } from '@/lib/dashboard/anomalies/rules/wrongly-pinned-detachments'
import { THRESHOLDS } from '@/lib/dashboard/anomalies/thresholds'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Sites Pinned In The Wrong Place' }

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
  const result = await wronglyPinnedDetachmentsRule.compute({ supabase: supabase as any, today })

  const subtitle =
    result.count === 0
      ? 'No sites out of place — every pin agrees with where its guards actually stand.'
      : `${result.count} site${result.count === 1 ? '' : 's'} whose guards all file from one spot ` +
        `more than ${THRESHOLDS.pinErrorMinKm} km from the pin, over the last ` +
        `${THRESHOLDS.pinErrorWindowDays} days. Open a site from this list and set its pin there — ` +
        `never the sound-offs, which would move real duty to a store the guards were never at. ` +
        `Sites marked "needs a second guard to confirm" have only one guard filing, ` +
        `which cannot tell a bad pin from a guard filing at the wrong store; those are ` +
        `still listed on the misfiled sound-offs card.`

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={subtitle}
      items={result.items}
      filename={`wrongly-pinned-detachments-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
