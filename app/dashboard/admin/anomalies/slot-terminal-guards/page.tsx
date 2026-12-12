// app/dashboard/admin/anomalies/slot-terminal-guards/page.tsx
// Drill-down list: Manpower masterlist slots (and temp-out rows) still naming
// a guard whose employment has ended — linked to a terminal record, or typed
// with a phone that belongs only to one. The store reads as manned while the
// guard is gone; clear the slot or type the replacement.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { slotTerminalGuardsRule } from '@/lib/dashboard/anomalies/rules/slot-terminal-guards'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Slots Naming Departed Guards' }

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
  const result = await slotTerminalGuardsRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={`${result.count} flagged`}
      items={result.items}
      filename={`slot-terminal-guards-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
