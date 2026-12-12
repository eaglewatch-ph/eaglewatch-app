// app/dashboard/admin/anomalies/notification-misconfig/page.tsx
// Drill-down list: notification_registry rows that won't deliver as configured
// — a malformed audience target, an enabled rule with no channel, or custom
// routing with no recipients chosen.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { notificationMisconfigRule } from '@/lib/dashboard/anomalies/rules/notification-misconfig'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Notification Misconfig' }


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
  const result = await notificationMisconfigRule.compute({ supabase: supabase as any, today })

  return (
    <AnomalyListPage
      title={result.label}
      subtitle={`${result.count} flagged`}
      items={result.items}
      filename={`notification-misconfig-${today}.csv`}
      page={page}
      perPage={perPage}
      banner={
        <div className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-800">
          Fix these on the{' '}
          {/* tap-ok: inline prose link mid-sentence in the banner paragraph */}
          <a href="/dashboard/admin/notifications/settings" className="font-medium underline">
            Notification Rules
          </a>{' '}
          page — turn on a channel, choose recipients, or correct the audience.
        </div>
      }
    />
  )
}
