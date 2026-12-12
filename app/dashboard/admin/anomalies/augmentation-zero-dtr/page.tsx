// app/dashboard/admin/anomalies/augmentation-zero-dtr/page.tsx
// Drill-down list: approved augmentations past the midpoint of their planned
// range with zero matched DTR days so far — the guard may never have shown
// up. Early warning surfaced before the report reaches closeout.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { augmentationZeroDtrRule } from '@/lib/dashboard/anomalies/rules/augmentation-zero-dtr'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Augmentation Zero DTR' }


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
  const result = await augmentationZeroDtrRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={`${result.count} flagged`}
      items={result.items}
      filename={`augmentation-zero-dtr-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
