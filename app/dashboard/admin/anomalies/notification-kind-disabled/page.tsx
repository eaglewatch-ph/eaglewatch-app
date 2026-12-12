// app/dashboard/admin/anomalies/notification-kind-disabled/page.tsx
// Drill-down list: notification kinds switched off in Settings for 30+ days.
import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { notificationKindDisabledRule } from '@/lib/dashboard/anomalies/rules/notification-kind-disabled'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Notification Kind Disabled' }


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
  const result = await notificationKindDisabledRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={`${result.count} flagged`}
      items={result.items}
      filename={`notification-kind-disabled-${today}.csv`}
      page={page}
      perPage={perPage}
      banner={
        <div className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-800">
          Re-enable (or knowingly keep off) on the{' '}
          {/* tap-ok: inline prose link mid-sentence in the banner paragraph */}
          <a href="/dashboard/admin/notifications/settings" className="font-medium underline">
            Notification Rules
          </a>{' '}
          page.
        </div>
      }
    />
  )
}
