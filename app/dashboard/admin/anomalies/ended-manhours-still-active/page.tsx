// app/dashboard/admin/anomalies/ended-manhours-still-active/page.tsx
// Drill-down for "Active store, authorized manhours ended": stores still marked active after every authorized-manhours
// line has ended. Held stores show why the nightly auto-close is not closing them yet; close-ready stores show whether
// it closes them tonight. A second section lists what the job closed in the last 30 days, so a wrong close is easy to
// find and reopen. Same gate as the sibling drill pages: requireAdmin().

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { AutoClosuresSection } from '@/components/dashboard/anomalies/AutoClosuresSection'
import { endedManhoursStillActiveRule } from '@/lib/dashboard/anomalies/rules/ended-manhours-still-active'
import { loadRecentAutoClosures } from '@/lib/detachments/auto-close-closures'
import { loadLastAutoCloseRun, lastRunText } from '@/lib/detachments/auto-close-record'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Active Store, Manhours Ended' }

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
  // The rule reads with the service role itself (like the nightly job); the closures table is admin-read, so the session client works.
  const [result, closures, lastRun] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    endedManhoursStillActiveRule.compute({ supabase: supabase as any, today }),
    loadRecentAutoClosures(supabase, today),
    loadLastAutoCloseRun(supabase),
  ])
  const lastRunLine = <p className="px-6 pt-3 text-sm text-gray-600" data-testid="last-auto-close-run">{lastRunText(lastRun, today)}</p>

  if (result.unavailable) {
    return (
      <>
        <div className="p-6 space-y-3">
          <h1 className="text-xl font-bold text-gray-900">{result.label}</h1>
          <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            Couldn&apos;t check which stores have ended manhours right now — nothing here can be trusted. Try again in a moment.
          </p>
        </div>
        {lastRunLine}
        <AutoClosuresSection closures={closures} />
      </>
    )
  }

  return (
    <>
      {lastRunLine}
      <AnomalyListPage
        title={result.label}
        subtitle={`${result.count} active store${result.count === 1 ? '' : 's'} with all authorized manhours ended`}
        items={result.items}
        filename={`active-stores-manhours-ended-${today}.csv`}
        page={page}
        perPage={perPage}
      />
      <AutoClosuresSection closures={closures} />
    </>
  )
}
