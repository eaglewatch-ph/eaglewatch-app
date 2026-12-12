// app/dashboard/admin/anomalies/doc201-expired-load/page.tsx
// Drill-down list: detachments carrying a heavy load of expired 201 documents
// (≥ DOC201_EXPIRED_LOAD_THRESHOLD), ranked by the doc201_expired_by_detachment
// RPC. Ranked from the 201-list import data; click a detachment for its full
// 201 picture and chase-list PDF.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { doc201ExpiredLoadRule } from '@/lib/dashboard/anomalies/rules/doc201-expired-load'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — 201 Expired Load' }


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
  const result = await doc201ExpiredLoadRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={`${result.count} flagged — ranked from the 201-list import data; click a detachment for its full 201 picture and chase-list PDF.`}
      items={result.items}
      filename={`doc201-expired-load-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
