// app/dashboard/admin/anomalies/never-filed-attendance/page.tsx
// Drill-down list: active sound-off sites that are staffed but have never filed
// a single attendance record. These are invisible to every attendance-derived
// metric (duty streaks, fatigue, coverage, manhours) — and `silent-detachments`
// cannot catch them, because it only evaluates sites that already participate.
// Each row links to the detachment so the filing start date can be set once the
// site goes live. See docs/ship-reports/2026-08-18-dtr-coverage-gap-audit-review.html.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { neverFiledAttendanceRule } from '@/lib/dashboard/anomalies/rules/never-filed-attendance'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Never Filed Attendance' }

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
  const result = await neverFiledAttendanceRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={
        result.subtitle
          ?? `${result.count} staffed site${result.count === 1 ? '' : 's'} with no attendance on record`
      }
      items={result.items}
      filename={`sites-never-filed-attendance-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
