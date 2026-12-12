// app/dashboard/admin/anomalies/gps-misfiled-soundoffs/page.tsx
// Drill-down list: guards whose sound-offs consistently land far from the store
// they filed against. Their hours are booked to the wrong client, and at that
// client's site the duty reads as an unauthorized post nobody authorized —
// which is exactly how A&F Mall of Asia appeared to run 3 posts on 1
// authorization when only 1 guard was ever there.
//
// The fix is an UPDATE of guard_soundoffs.detachment_id (never dtr_entries):
// trg_rederive_dtr_after_update fires on that column and rederive_dtr_cell()
// recomputes the DTR cell in place, hours preserved, no duplicate row.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { gpsMisfiledSoundoffsRule } from '@/lib/dashboard/anomalies/rules/gps-misfiled-soundoffs'
import { THRESHOLDS } from '@/lib/dashboard/anomalies/thresholds'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Sound-offs Filed Far From GPS' }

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
  const result = await gpsMisfiledSoundoffsRule.compute({ supabase: supabase as any, today })

  const subtitle =
    result.count === 0
      ? 'No clusters — every guard is filing at a store they were actually at.'
      : `${result.count} guard/store cluster${result.count === 1 ? '' : 's'} — ` +
        `at least ${THRESHOLDS.gpsMisfileMinRows} sound-offs, ` +
        `${THRESHOLDS.gpsMisfileMinFarPct}%+ of them over ` +
        `${THRESHOLDS.gpsMisfileMinKm} km away, in the last ${THRESHOLDS.gpsMisfileWindowDays} days. ` +
        `Sites whose own pin is wrong are excluded and reported separately — repairing those ` +
        `sound-offs would move real duty to a store the guards were never at. ` +
        `A row reading “nothing closer than the post itself” is the leftover of that: one guard, ` +
        `too few to confirm the site, but nothing in the fleet is nearer than the post they picked ` +
        `— fix that site’s pin, not the sound-offs. ` +
        `Confirm with the SA before repairing — GPS says where the phone was, not who was posted there.`

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={subtitle}
      items={result.items}
      filename={`gps-misfiled-soundoffs-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
