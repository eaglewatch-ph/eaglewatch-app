// app/dashboard/admin/anomalies/exit-spike/page.tsx
// Drill-down list: days where exits (resigned + dismissed + AWOL permanent)
// ran far above their own recent baseline. Each row links to the Statistics
// Discipline tab pinned to that day, where the breakdown by reason lives.
// The detection itself is lib/deployment-stats/exit-spike.ts.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { exitSpikeRule } from '@/lib/dashboard/anomalies/rules/exit-spike'
import { EXIT_SPIKE } from '@/lib/deployment-stats/thresholds'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Exit Spikes' }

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
  const result = await exitSpikeRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={
        result.subtitle
          ?? `No day in the last ${EXIT_SPIKE.lookbackDays} days ran above ${EXIT_SPIKE.multiplier}x its own 30-day average`
      }
      items={result.items}
      filename={`exit-spikes-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
