import Link from 'next/link'
import { loadRefresherDueRows } from '@/lib/training/recert-admin'
import { getRefresherDueSoonDaysStrict } from '@/lib/training/settings'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAdminAccess, canEditSection, canViewSection } from '@/lib/admin-rbac/access'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import RefresherLensClient from './RefresherLensClient'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'

export const metadata = { title: 'Training Refreshers' }


export const dynamic = 'force-dynamic'

export default async function TrainingRefreshersPage({
  searchParams,
}: { searchParams: Promise<{ det?: string; audience?: string }> }) {
  const sp = await searchParams
  // Only `det` and `audience` narrow the server query. Search / track / client /
  // module / overdue-age / sort / paging are applied in the browser over the row set
  // below (it is already fully materialised in memory), so those params never
  // reach this component — the client reads them straight off useSearchParams.
  const detachmentId = sp.det ?? null
  // `?audience=office` shows the head-office cohort instead of the guard workforce.
  // Same disjoint split as the onboarding lens — the two are never mixed, and this
  // param is how the Office staff lens links to its own refreshers.
  const audience = sp.audience === 'office' ? 'office' as const : 'guards' as const
  // View gate (requireAdminSection('training')) is applied by the parent layout
  // (urlPrefixes include /dashboard/admin/training) — same as the onboarding page.
  const [list, access] = await Promise.all([
    Promise.all([loadRefresherDueRows({ detachmentId, audience }), getRefresherDueSoonDaysStrict(createAdminClient())])
      .then(([rows, dueSoonDays]) => ({ rows, dueSoonDays }))
      .catch((error: unknown) => {
        if (isNextRedirect(error)) throw error
        console.error('[training-refreshers] the refresher list did not load', { error })
        return null
      }),
    getAdminAccess(),
  ])
  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <RefresherLensClient
        rows={list?.rows ?? []}
        loadFailed={!list}
        dueSoonDays={list?.dueSoonDays ?? 0}
        initialDetachment={detachmentId}
        exportParams={{ detachmentId, audience }}
        // Stable PHT date string, so daysOverdue() and the overdue-age filter are hydration-safe (no Date.now() inside render).
        today={getRequestTodayPHT()}
        audience={audience}
        canEdit={canEditSection(access, 'training')}
        links={{ employees: canViewSection(access, 'human-resources'), detachments: canViewSection(access, 'clients') }}
        introSlot={audience === 'office' ? (
          <p className="text-sm text-muted-foreground">
            Showing <span className="font-medium">head-office</span> refreshers (admins and
            managers).{' '}
            {/* tap-ok: inline prose link mid-sentence — 44px would break the paragraph */}
            <Link href="/dashboard/admin/training/refreshers" className="font-medium text-link hover:underline">
              Back to guard refreshers
            </Link>
          </p>
        ) : undefined}
      />
    </div>
  )
}
