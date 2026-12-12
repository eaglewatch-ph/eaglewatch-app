import { redirect } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdminPage } from '@/lib/auth'
import { buildSaScopeOr, ZERO_UUID } from '@/lib/uir/queue-filters'
import { addDaysPHT } from '@/lib/datetime/pht'
import { loadViewerCoverageWindows } from '@/lib/coverage-windows'
import { coveredDetachmentIdsForClient, scopeOrWithCovered } from '@/lib/uir/coverage-scope'
import { isUirInOwnRowScope } from '@/lib/uir/row-scope'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import StackedUirEditor from './StackedUirEditor'
import { cn } from '@/lib/utils'
import { DETAIL_PAGE } from '@/lib/ui/page-width'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { reviewHint } from '@/lib/ai-grammar/review-hint'
import { uirCoachingAudience } from '@/lib/ai-grammar/rates-scope'
import { TAP_MD } from '@/lib/ui/tap-target'

export const metadata = { title: 'Guard UIR Day' }


export default async function UirDayEditorPage({
  params,
}: {
  params: Promise<{ guardId: string; date: string }>
}) {
  await requireSectionViewPage('reports-sa')
  // Both are network HINTS (the route and actions keep their own gates) and neither ever rejects, so they start
  // now and overlap every read below instead of queuing behind the access and guard lookups.
  const hintPromise = reviewHint('uir_review')
  const coachingPromise = uirCoachingAudience()
  const { guardId, date } = await params
  const access = await requireSaOrAdminPage()
  const supabase = await createClient()

  // Classification axis, computed once here and threaded down. requireSaOrAdmin()
  // admits plain SAs, who hold no classifications — mirror requireSectionEdit's own
  // "non-admins pass through" rule or they'd wrongly lose their controls. Key is
  // 'reports-sa' because that is what every UIR server action actually gates on
  // (uir/actions.ts, uir/share-actions.ts).
  const [adminAccess, hint, showCoaching] = await Promise.all([getAdminAccess(), hintPromise, coachingPromise])
  const canEdit = !adminAccess?.isAdmin || canEditSection(adminAccess, 'reports-sa')
  const aiReviewHint = canEdit && hint

  // Fetch guard info
  const { data: guard } = await supabase
    .from('employees')
    .select('id, full_name, guard_code')
    .eq('id', guardId)
    .maybeSingle()

  if (!guard) redirect('/dashboard/reports/securityassistant/uir')

  // Fetch all UIRs for this guard on this date.
  // Date is YYYY-MM-DD (Manila time); incident_date is timestamptz.
  // Use exclusive next-day bound to avoid dropping the last second of the day.
  // addDaysPHT, not +24h on the +08:00 instant: that instant is 16:00 UTC the
  // day before, so +24h sliced back to the SAME date and the range was empty.
  const nextDate = addDaysPHT(date, 1)
  // Listed by DUTY day (v_uir_duty_day), the day the No-UIR count and the profile's Lacking rows use: a night-shift UIR written
  // after midnight (before 08:00) sits on the night before, so clicking a lacking night shows it. The view includes deleted rows
  // (filtered here and again below). If the view read fails, fall back to the incident date rather than show an empty day.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: dutyRows, error: dutyErr } = await (supabase as any)
    .from('v_uir_duty_day')
    .select('uir_id')
    .eq('guard_id', guardId)
    .eq('duty_date', date)
    .is('deleted_at', null)
  if (dutyErr) console.error('[uir-guard-day] duty-day lookup failed', { error: dutyErr })
  const dutyUirIds = ((dutyRows ?? []) as Array<{ uir_id: string }>).map((r) => r.uir_id)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let uirQuery = (supabase as any)
    .from('guard_uirs')
    // select('*') must keep carrying how_text: StackedUirEditor never renders or sends HOW, but its shared text (the AI panel's) needs it.
    .select('*')
    .eq('guard_id', guardId)
    .is('deleted_at', null)
    .order('incident_date', { ascending: true })
  uirQuery = dutyErr
    ? uirQuery.gte('incident_date', `${date}T00:00:00+08:00`).lt('incident_date', `${nextDate}T00:00:00+08:00`)
    // Zero-uuid sentinel keeps an empty duty day from becoming an unfiltered `in ()`.
    : uirQuery.in('id', dutyUirIds.length > 0 ? dutyUirIds : [ZERO_UUID])
  // Covered sites (READ only): the SELECT policy "guard_uirs: read scoped" also admits a covering SA / supervisor to a covered
  // detachment's UIRs on the dates its window covers, so a window that includes this day adds its detachment to the filter and the day
  // opens what the history calendar showed. Those rows are view_only below. This page has no section or client, so the windows' own
  // detachments are the candidates (RLS still decides every row). A failed coverage read, or an admin, keeps the own scope.
  let coveredIds: string[] = []
  if (!access.isAdmin) {
    const cov = await loadViewerCoverageWindows(supabase, access.userId, { from: date, to: date })
    if (cov.ok) {
      coveredIds = coveredDetachmentIdsForClient(cov.windows, {
        clientDetachmentIds: cov.windows.map((w) => w.detachmentId), ownDetachmentIds: access.detachmentIds, from: date, to: date,
      })
    }
  }
  if (!access.isAdmin) {
    // Match by EITHER store or detachment — many UIRs are filed against a
    // detachment with store_id NULL. Mirrors the queue's filter on the
    // list page; without this, drilling into a guard-day shows "no UIRs"
    // even when the queue listed them.
    // Ordinary assignments by id + a head SA's whole client on client_id (buildSaScopeOr);
    // empty scope → zero-uuid sentinel.
    uirQuery = uirQuery.or(scopeOrWithCovered(buildSaScopeOr(access), coveredIds))
  }
  const { data: uirs } = await uirQuery
  // Rows outside a non-admin's own row scope are view-only (no edit / approve / AI controls), whatever the coverage read returned: the
  // store arm of the scope filter can admit a covered-site row even when the coverage lookup failed (empty coveredIds), so this fails
  // closed. The write actions keep their own gate.
  const rows = ((uirs ?? []) as Array<{ store_id?: string | null; detachment_id?: string | null }>)
    .map((u) => (!access.isAdmin && !isUirInOwnRowScope(access, u.store_id, u.detachment_id) ? { ...u, view_only: true } : u))

  return (
    <div className={cn(DETAIL_PAGE, 'py-6 space-y-4')}>
      <BreadcrumbName value={guardId} label={guard.full_name} />
      <div>
        <h1 className="text-xl font-bold text-gray-900">
          UIRs for {guard.full_name}
        </h1>
        <p className="text-sm text-gray-500 mt-0.5">
          {guard.guard_code} &middot;{' '}
          {new Date(`${date}T12:00:00+08:00`).toLocaleDateString('en-PH', {
            dateStyle: 'long',
          })}{' '}(duty day)
        </p>
        {showCoaching && (
          <Link
            href={`/dashboard/reports/securityassistant/uir/guards/${guardId}/history#ai-coaching`}
            className={`text-xs text-blue-600 hover:text-blue-700 font-medium inline-flex items-center md:inline ${TAP_MD}`}
          >
            Coaching →{' '}<span className="sr-only">for {guard.full_name ?? guard.guard_code ?? 'Guard'}</span>
          </Link>
        )}
      </div>

      {rows.length === 0 ? (
        <p className="text-sm text-gray-500">
          No UIRs found for this guard on this duty day.
        </p>
      ) : (
        <StackedUirEditor uirs={rows as any[]} canEdit={canEdit} aiReviewHint={aiReviewHint} dutyDate={date} />
      )}
    </div>
  )
}
