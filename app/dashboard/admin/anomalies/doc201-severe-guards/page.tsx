// app/dashboard/admin/anomalies/doc201-severe-guards/page.tsx
// Drill-down list: guards carrying DOC201_SEVERE_DOCS_THRESHOLD or more 201
// documents lapsed a year or more. Click a guard for their profile, whose 201
// Files panel shows the per-document detail and import history.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { doc201SevereGuardsRule } from '@/lib/dashboard/anomalies/rules/doc201-severe-guards'
import { DOC201_SEVERE_DOCS_THRESHOLD } from '@/lib/dashboard/doc201-severe-guards'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — 201 Severe Guards' }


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
  const result = await doc201SevereGuardsRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={
        result.unavailable
          ? 'This check is temporarily unavailable — the 201 severity query failed. Try again shortly.'
          : `${result.count} flagged — every listed guard has ${DOC201_SEVERE_DOCS_THRESHOLD} or more 201 documents that lapsed a year or more ago. Click a guard for their 201 panel.`
      }
      items={result.items}
      unavailable={result.unavailable}
      filename={`doc201-severe-guards-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
