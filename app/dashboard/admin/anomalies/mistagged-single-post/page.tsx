// app/dashboard/admin/anomalies/mistagged-single-post/page.tsx
// Drill-down list: active stores tagged "Operational" under a client whose sites
// are overwhelmingly Single Post (Planet Sports, McDonald's, …). Those clients'
// inspection forms hard-filter to Single Post, so an Operational store silently
// drops out of the picker. Each row links to the store's detachment page to
// re-tag it (or use the bulk status action on the Detachments list).

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { mistaggedSinglePostRule } from '@/lib/dashboard/anomalies/rules/mistagged-single-post'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Mistagged Single Post' }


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
  const result = await mistaggedSinglePostRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={`${result.count} store${result.count === 1 ? '' : 's'} tagged Operational under a single-post client`}
      items={result.items}
      filename={`stores-hidden-from-inspections-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
