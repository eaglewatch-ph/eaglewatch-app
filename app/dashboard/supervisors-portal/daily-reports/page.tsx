import { Suspense } from 'react'
import Link from 'next/link'
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { loadInspectionDayCount } from '@/lib/post-inspections/load-filing'
import { defaultShiftForMinute, inspectionDateForShift, phtMinuteOfDay } from '@/lib/post-inspections/rounds'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import PickDetachment from '@/components/supervisors-portal/PickDetachment'
import { deriveAugmentationState, type AugmentationShellState } from '@/lib/augmentation/derived'
import EndEarlyControl from './EndEarlyControl'
import { PORTAL_BASE, portalScopeHref } from '@/components/nav/portal-nav-config'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { PostSetupCard } from './PostSetupCard'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { addDaysPHT } from '@/lib/datetime/pht'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { summarizeDarHistory, type DarHistoryDay, type DarHistoryEntry } from '@/lib/dar/history'
import type { DarStatus } from '@/lib/dar/list-dar-rows'

export const metadata = { title: 'Daily Reports (DAR)' }


export const dynamic = 'force-dynamic'

// Status chip tones for the derived augmentation shell state (not a raw DB
// column — see lib/augmentation/derived.ts:deriveAugmentationState).
const AUGMENTATION_STATE_STYLE: Record<AugmentationShellState, string> = {
  pending: 'bg-amber-100 text-amber-800',
  active: 'bg-blue-100 text-blue-800',
  awaiting_closeout: 'bg-orange-100 text-orange-800',
  completed: 'bg-green-100 text-green-800',
  rejected: 'bg-gray-100 text-gray-600',
}
const AUGMENTATION_STATE_LABEL: Record<AugmentationShellState, string> = {
  pending: 'Pending',
  active: 'Active',
  awaiting_closeout: 'Awaiting closeout',
  completed: 'Completed',
  rejected: 'Rejected',
}

export default async function DailyReportsIndex({
  searchParams,
}: {
  searchParams: Promise<{
    det?: string; dets?: string; sup?: string; client?: string; view?: string
    filed?: string; start?: string; end?: string
  }>
}) {
  const params = await searchParams
  const { det, view, filed, start, end } = params
  const access = await requireSupervisorOrAdminPage()

  if (!det) {
    const viewingAsOfficer = access.isAdmin && view && view !== 'supervisor'
    return (
      <PickDetachment
        access={access}
        path={`${PORTAL_BASE}/daily-reports`}
        params={params}
        title="Pick a detachment"
        body={viewingAsOfficer
          ? 'Choose a detachment from the header to see reports for that detachment.'
          : 'Choose a detachment from the header to see reports and submit new ones.'}
      />
    )
  }
  if (!access.detachmentIds.includes(det)) return <EmptyState title="Access denied" body="You don't have access to this detachment." />

  const today = getRequestTodayPHT()
  // Every link below lands on another portal route, so it carries the WHOLE
  // header scope, not just ?det= — a hand-built `?det=` blanks the
  // supervisor/client/view-as filters the moment you drill in.
  const darHref = portalScopeHref(`${PORTAL_BASE}/daily-reports/${today}/dar`, params, { det })
  const beyond12Href = portalScopeHref(`${PORTAL_BASE}/daily-reports/beyond-12-hours/new`, params, { det })
  const augHref = portalScopeHref(`${PORTAL_BASE}/daily-reports/augmentation/new`, params, { det })

  // "File another for this site" quick-repeat link — carries forward the
  // just-filed date range so back-to-back filings for the same window (e.g.
  // several guards augmenting the same post) don't re-type dates.
  const repeatHref = portalScopeHref(
    `${PORTAL_BASE}/daily-reports/augmentation/new`, params,
    { det, start: start ?? undefined, end: end ?? undefined },
  )

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-gray-900">Daily Reports (DAR)</h2>
        <div className="flex flex-wrap gap-2">
          {/* DAR (Daily Activity Report) is the primary daily report — surface
              it here alongside the others. Opens today's DAR for this
              detachment; the DAR page handles not-enabled detachments. */}
          <Link
            href={darHref}
            className={`inline-flex items-center text-sm rounded-lg px-4 py-1.5 font-medium text-white bg-blue-600 hover:bg-blue-700 ${TAP_ALWAYS}`}
          >+ DAR</Link>
          <Link
            href={augHref}
            className={`inline-flex items-center text-sm rounded-lg px-4 py-1.5 font-medium text-white bg-blue-600 hover:bg-blue-700 ${TAP_ALWAYS}`}
          >+ Augmentation</Link>
          <Link
            href={beyond12Href}
            className={`inline-flex items-center text-sm rounded-lg px-4 py-1.5 font-medium text-white bg-blue-600 hover:bg-blue-700 ${TAP_ALWAYS}`}
          >+ Beyond 12 Hours</Link>
        </div>
      </div>

      {filed === '1' && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">
          <span className="font-medium">✓ Augmentation report filed — awaiting approval.</span>
          <Link
            href={repeatHref}
            className={`inline-flex items-center text-green-800 underline hover:text-green-900 font-medium ${TAP_ALWAYS}`}
          >
            + File another for this site
          </Link>
        </div>
      )}

      <Suspense fallback={null}>
        <PostSetupCard det={det} scope={params} />
      </Suspense>

      <Suspense fallback={null}>
        <InspectionsCrossLink det={det} scope={params} />
      </Suspense>

      <Suspense fallback={<ReportSectionSkeleton title="DAR — last 14 days" />}>
        <DarHistorySection det={det} scope={params} />
      </Suspense>

      <Suspense fallback={<ReportSectionSkeleton title="Augmentation" />}>
        <AugmentationSection det={det} userId={access.userId} />
      </Suspense>
    </div>
  )
}

async function AugmentationSection({ det, userId }: { det: string; userId: string }) {
  const supabase = await createClient()
  const { data } = await (supabase as any)
    .from('augmentation_reports')
    .select('id, report_date, end_date, shift, review_status, reason, completed_at, created_at, tenant_name')
    .eq('detachment_id', det)
    .eq('submitted_by', userId)
    .order('report_date', { ascending: false })
    .limit(25)
  const rows = (data ?? []) as {
    id: string
    report_date: string
    end_date: string | null
    shift: string
    review_status: string
    reason: string | null
    completed_at: string | null
    tenant_name: string | null
  }[]
  const today = getRequestTodayPHT()

  return (
    <section>
      <h3 className="text-sm font-semibold text-gray-700 mb-2 uppercase tracking-wide">Augmentation — my submissions</h3>
      {rows.length === 0 ? (
        <div className="text-sm text-gray-500 bg-white border border-gray-200 rounded-lg px-4 py-3">No submissions yet.</div>
      ) : (
        <div className="bg-white border border-gray-200 rounded-lg divide-y divide-gray-100">
          {rows.map((r) => {
            const state = deriveAugmentationState(r, today)
            const canEndEarly = state === 'active' || state === 'awaiting_closeout'
            const dateRange = r.end_date && r.end_date !== r.report_date
              ? `${r.report_date} → ${r.end_date}`
              : r.report_date
            return (
              <div key={r.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-sm">
                <div>
                  <div className="font-medium text-gray-900">
                    {dateRange} — {r.shift}
                    {r.tenant_name && <span className="text-gray-500 font-normal"> · {r.tenant_name}</span>}
                  </div>
                  <div className="text-xs text-gray-500 truncate max-w-xl">
                    {r.reason ?? ''}
                  </div>
                  {canEndEarly && (
                    <div className="mt-1">
                      <EndEarlyControl reportId={r.id} reportDate={r.report_date} currentEndDate={r.end_date} />
                    </div>
                  )}
                </div>
                <span className={`inline-block rounded px-2 py-0.5 text-xs font-medium ${AUGMENTATION_STATE_STYLE[state]}`}>
                  {AUGMENTATION_STATE_LABEL[state]}
                </span>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}

const DAR_HISTORY_DAYS = 14

const DAR_DAY_STYLE: Record<DarStatus, string> = {
  submitted: 'bg-green-100 text-green-800',
  draft: 'bg-amber-100 text-amber-800',
  not_started: 'bg-gray-100 text-gray-600',
  overshoot_blocked: 'bg-red-100 text-red-800',
  past_deadline: 'bg-red-100 text-red-800',
}
const DAR_DAY_LABEL: Record<DarStatus, string> = {
  submitted: 'Submitted',
  draft: 'Draft',
  not_started: 'Not started',
  overshoot_blocked: 'Overshoot blocked',
  past_deadline: 'Past deadline',
}

// The DAR is the main daily report, but this page used to show only a "+ DAR"
// button for today — a week of filed DARs left no trace here. List the last
// two weeks, each day linking to its DAR (view, finish a draft, or amend).
async function DarHistorySection({ det, scope }: { det: string; scope: Record<string, string | undefined> }) {
  const supabase = await createClient()
  const { data: detRow } = await (supabase as any)
    .from('detachments').select('is_dar_enabled').eq('id', det).maybeSingle() as { data: { is_dar_enabled: boolean } | null }
  // Not enrolled: PostSetupCard above already says so and how to get there.
  if (!detRow?.is_dar_enabled) return null

  const today = getRequestTodayPHT()
  const from = addDaysPHT(today, -(DAR_HISTORY_DAYS - 1))
  const rows = await fetchAllRows<DarHistoryEntry>(() =>
    (supabase as any)
      .from('dar_entries')
      .select('id, work_date, shift, draft_or_submitted, signed_at, is_late')
      .eq('detachment_id', det)
      .gte('work_date', from).lte('work_date', today))
  const days = summarizeDarHistory(rows, today, DAR_HISTORY_DAYS)
  const filed = days.filter((d) => d.status === 'submitted').length

  return (
    <section>
      <div className="flex items-baseline justify-between gap-3 mb-2">
        <h3 className="text-sm font-semibold text-gray-700 uppercase tracking-wide">DAR — last {DAR_HISTORY_DAYS} days</h3>
        <span className="text-xs text-gray-500">{filed}/{DAR_HISTORY_DAYS} submitted</span>
      </div>
      <ul className="bg-white border border-gray-200 rounded-lg divide-y divide-gray-100">
        {days.map((d) => (
          <li key={d.date}>
            <Link
              href={portalScopeHref(`${PORTAL_BASE}/daily-reports/${d.date}/dar`, scope, { det })}
              className={`flex items-center justify-between gap-3 px-4 py-2.5 text-sm hover:bg-blue-50/40 ${TAP_ALWAYS}`}
            >
              <div className="min-w-0">
                <div className="font-medium text-gray-900">
                  {formatDarDay(d.date)}
                  {d.date === today && <span className="text-gray-500 font-normal"> · today</span>}
                </div>
                <div className="text-xs text-gray-500">{darDayDetail(d)}</div>
              </div>
              <span className={`inline-block shrink-0 rounded px-2 py-0.5 text-xs font-medium ${DAR_DAY_STYLE[d.status]}`}>
                {DAR_DAY_LABEL[d.status]}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  )
}

function darDayDetail(d: DarHistoryDay): string {
  if (d.entries === 0) return 'No entries'
  const parts = [`${d.entries} ${d.entries === 1 ? 'entry' : 'entries'}`]
  if (d.shifts.length) parts.push(d.shifts.map(shiftLabel).join(' + '))
  if (d.late) parts.push(`${d.late} late`)
  return parts.join(' · ')
}

function shiftLabel(shift: string): string {
  if (shift === 'day' || shift === 'ds') return 'Day'
  if (shift === 'night' || shift === 'ns') return 'Night'
  return shift
}

/** "Tue, Oct 6" — a date column, so anchored at noon UTC (invariant #5). */
function formatDarDay(date: string): string {
  return new Date(date + 'T12:00:00Z').toLocaleDateString('en-PH', {
    weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC',
  })
}

function ReportSectionSkeleton({ title }: { title: string }) {
  return (
    <section>
      <h3 className="text-sm font-semibold text-gray-700 mb-2 uppercase tracking-wide">{title}</h3>
      <div className="bg-white border border-gray-200 rounded-lg divide-y divide-gray-100">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="flex items-center justify-between gap-3 px-4 py-3">
            <div className="space-y-2 flex-1">
              <Skeleton className="h-4 w-48" />
              <Skeleton className="h-3 w-80" />
            </div>
            <Skeleton className="h-5 w-20 rounded" />
          </div>
        ))}
      </div>
    </section>
  )
}

async function InspectionsCrossLink({ det, scope }: { det: string; scope: Record<string, string | undefined> }) {
  // Count the OPERATIONAL day, not the calendar day: NS filings before noon
  // attribute to the previous date, so from 00:00–11:59 counting todayPHT()
  // would disagree with the inspections home. (The page's own `today` — the
  // + DAR link — deliberately stays calendar-day.)
  const nowMs = getRequestNow()
  const opDate = inspectionDateForShift(defaultShiftForMinute(phtMinuteOfDay(nowMs)), nowMs)
  const counts = await loadInspectionDayCount(det, opDate)
  if (!counts.enabled) return null
  return (
    <Link
      href={portalScopeHref(`${PORTAL_BASE}/inspections`, scope, { det })}
      className={`flex items-center justify-between gap-3 bg-white border border-gray-200 rounded-lg px-4 py-3 hover:border-blue-300 hover:bg-blue-50/40 transition-colors ${TAP_ALWAYS}`}
    >
      <div>
        <p className="text-sm font-medium text-gray-900">Post inspections today</p>
        <p className="text-xs text-gray-500">{counts.filed}/{counts.required} checks filed</p>
      </div>
      <span className="text-blue-600 text-sm font-medium shrink-0">Open →</span>
    </Link>
  )
}
