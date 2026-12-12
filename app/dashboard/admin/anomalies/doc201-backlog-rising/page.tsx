// app/dashboard/admin/anomalies/doc201-backlog-rising/page.tsx
// Drill-down list: detachments whose expired-201 backlog has gone UP for
// DOC201_RISING_MONTHS consecutive months of EXACT data. Sibling of
// doc201-expired-load, which flags size rather than direction.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { doc201BacklogRisingRule } from '@/lib/dashboard/anomalies/rules/doc201-backlog-rising'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — 201 Backlog Rising' }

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
  const result = await doc201BacklogRisingRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={
        result.subtitle ??
        `${result.count} flagged — the backlog rose every month across the exact-data window; click a detachment for its monthly history and chase sheet.`
      }
      items={result.items}
      filename={`doc201-backlog-rising-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
