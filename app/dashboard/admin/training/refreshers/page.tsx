import { redirect } from 'next/navigation'
import { loadRefresherDueRows } from '@/lib/training/recert-admin'
import { resolvePageDefaultRedirect } from '@/lib/queue-views/page-defaults'
import RefresherLensClient from './RefresherLensClient'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Training Refreshers' }


export const dynamic = 'force-dynamic'

export default async function TrainingRefreshersPage({
  searchParams,
}: { searchParams: Promise<{ det?: string; audience?: string; view?: string }> }) {
  const sp = await searchParams
  // Saved-view defaults. The config has had `savedViews: true` since #889, but
  // without this the star ("set as my default") saved a preference that never
  // applied — the redirect is what makes a personal/team default open by
  // itself. Only fires on a CLEAN open: any filter param (or ?view=none)
  // suppresses it, so this never fights a deep link. `sp` carries the
  // client-side params (q/track/client/age/sort) at runtime even though the
  // type above only names the two the server reads, which is what lets
  // hasFilterParams see them.
  const defaultQuery = await resolvePageDefaultRedirect(
    'training-refreshers',
    sp as Record<string, string | string[] | undefined>,
  )
  if (defaultQuery) redirect(`/dashboard/admin/training/refreshers?${defaultQuery}`)
  // Only `det` and `audience` narrow the server query. Search / track / client /
  // overdue-age / sort / paging are applied in the browser over the row set
  // below (it is already fully materialised in memory), so those params never
  // reach this component — the client reads them straight off useSearchParams.
  const detachmentId = sp.det ?? null
  // `?audience=office` shows the head-office cohort instead of the guard workforce.
  // Same disjoint split as the onboarding lens — the two are never mixed, and this
  // param is how the Office staff lens links to its own refreshers.
  const audience = sp.audience === 'office' ? 'office' as const : 'guards' as const
  // View gate (requireAdminSection('training')) is applied by the parent layout
  // (urlPrefixes include /dashboard/admin/training) — same as the onboarding page.
  const rows = await loadRefresherDueRows({ detachmentId, audience })
  // Stable PHT date string passed to the client so daysOverdue() and the
  // overdue-age filter are hydration-safe (no Date.now() inside render).
  const today = getRequestTodayPHT()
  return (
    <div className="p-4 md:p-6">
      {audience === 'office' && (
        <p className="mb-4 text-sm text-slate-600">
          Showing <span className="font-medium">head-office</span> refreshers (admins and
          managers).{' '}
          {/* tap-ok: inline prose link mid-sentence — 44px would break the paragraph */}
          <a href="/dashboard/admin/training/refreshers" className="font-medium text-indigo-600 hover:underline">
            Back to guard refreshers
          </a>
        </p>
      )}
      <RefresherLensClient
        rows={rows}
        initialDetachment={detachmentId}
        exportParams={{ detachmentId, audience }}
        today={today}
      />
    </div>
  )
}
