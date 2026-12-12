// app/dashboard/admin/activity/page.tsx
// Full-page activity stream with tabs, load-more history, and CSV export.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { canSeeClassification } from '@/lib/dashboard/rbac-visibility'
import { getActivityStream } from '@/lib/dashboard/activity/load'
import { ActivityFeed } from './ActivityFeed'
import { cn } from '@/lib/utils'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { getRequestNow } from '@/lib/datetime/request-now'

export const metadata = { title: 'Activity Stream' }


export const dynamic = 'force-dynamic'

export default async function ActivityPage() {
  try {
    await requireAdmin()
  } catch {
    redirect('/dashboard/overview')
  }

  const access = await getAdminAccess()
  const { events } = await getActivityStream({ limit: 50 })
  const initial = events.filter((e) => canSeeClassification(access, e.classification))

  return (
    <div className={cn(DOCUMENT_PAGE, 'py-6 space-y-6')}>
      <header className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Activity Stream</h1>
          <p className="text-sm text-gray-500 mt-0.5">Recent actions across deployment, compliance, and reports</p>
        </div>
      </header>
      <ActivityFeed initial={initial} nowSec={Math.floor(getRequestNow() / 1000)} />
    </div>
  )
}
