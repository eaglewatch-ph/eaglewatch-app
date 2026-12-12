// app/dashboard/admin/deployment/arrival-soundoffs/page.tsx
//
// Admin "Arrival Sound-offs" dashboard — the deployment officer's monitoring
// home for arrival obligations across enabled detachments. Server component:
//   - Hard-gated by the kill-switch (isArrivalSoundoffGloballyEnabled). When
//     off, renders an empty state and queries nothing.
//   - View-gated by requireAdminSection('deployment') in layout.tsx (and the
//     parent deployment layout).
//   - URL-driven filters (status / detachment / from / to / page).
//   - getArrivalObligations({ detachmentIds: null }) = all enabled detachments.
//
// Implementation choice: a DEDICATED server-rendered table + a thin client
// action island (ArrivalSoundoffsClient) rather than QueuePageShell. The shell
// is built around a stored `review_status` taxonomy with per-status sections;
// arrival state is DERIVED (not stored) and the surface is a single flat,
// filterable list — a focused table is simpler and avoids fighting the shell's
// section model, while still reusing the shared PaginationFooter + pill + modal.
//
// RSC boundary: the page passes ONLY plain data to the client island. The
// status pill is rendered HERE (server) as a React node and handed to the
// island via `statusPill` — a serializable element, not a function. The island
// imports the server actions directly. No function crosses the boundary.

import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { Panel } from '@/components/ui/panel'
import { PageHeading } from '@/components/ui/page-heading'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import Link from 'next/link'
import { getArrivalObligations, type ArrivalObligationRow } from '@/lib/deployment-soundoff/read'
import { isArrivalSoundoffGloballyEnabled } from '@/lib/deployment-soundoff/enabled'
import { resolveArrivalStatusFilter, resolveArrivalSort } from '@/lib/deployment-soundoff/dashboard-filters'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { createClient } from '@/lib/supabase/server'
import { loadLicenceFlags } from '@/lib/doc201/licence-posting-flags'
import LicenceDutyChip from '@/components/LicenceDutyChip'
import ArrivalStatusPill from '@/components/arrival-soundoff/ArrivalStatusPill'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import { fmtDate } from '@/lib/movements/format'
import ArrivalFilterBar from './ArrivalFilterBar'
import ArrivalSoundoffsClient, { type ClientRow } from './ArrivalSoundoffsClient'
import ArrivalPagination from './ArrivalPagination'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'

export const metadata = { title: 'Arrival sound-off' }


export const dynamic = 'force-dynamic'

// Allowed per-page sizes — kept in sync with PaginationFooter's
// DEFAULT_PER_PAGE_OPTIONS (the selector the user picks from).
const PER_PAGE_OPTIONS = [5, 10, 25, 50, 100] as const
const DEFAULT_PAGE_SIZE = 25

type SearchParams = Promise<{
  status?: string
  detachment?: string
  from?: string
  to?: string
  page?: string
  per_page?: string
  sort?: string
}>

function parsePage(raw: string | undefined): number {
  const n = parseInt(raw ?? '1', 10)
  return Number.isFinite(n) && n > 0 ? n : 1
}

function parsePerPage(raw: string | undefined): number {
  const n = parseInt(raw ?? '', 10)
  return (PER_PAGE_OPTIONS as readonly number[]).includes(n) ? n : DEFAULT_PAGE_SIZE
}

function shiftLabel(shift: ArrivalObligationRow['shift']): string | null {
  if (shift === 'DS') return 'Day'
  if (shift === 'NS') return 'Night'
  return null
}

// Time-only PHT label (e.g. "7:00 AM"). Server-rendered into a plain string the
// client receives verbatim — the explicit Asia/Manila zone keeps it stable.
function fmtTimePHT(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleTimeString('en-PH', {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Asia/Manila',
  })
}

function roleLabel(role: string): string {
  const map: Record<string, string> = {
    admin: 'Admin',
    supervisor: 'Supervisor',
    sa: 'SA',
    guard: 'Guard',
  }
  return map[role] ?? role
}

export default async function ArrivalSoundoffsPage({
  searchParams,
}: {
  searchParams: SearchParams
}) {
  // 1. Kill-switch — render empty state, query nothing.
  if (!isArrivalSoundoffGloballyEnabled()) {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
        <ArrivalHeading />
        <Panel><EmptyState kind="nothing-yet" message="This page is turned off. Ask IT to turn it on." /></Panel>
      </div>
    )
  }

  const sp = await searchParams
  // The record / void actions require Deployment EDIT for an admin (the layout only requires view), so a view-only admin gets the
  // list without the Sound Off, Void and bulk controls (same pattern as awol-notices/page.tsx).
  const canEdit = canEditSection(await getAdminAccess(), 'deployment')
  // Default landing (no `status` param) resolves to OVERDUE; the explicit "All
  // statuses" choice (?status=all) resolves to undefined. Shared with the export
  // route so the download matches the on-screen view.
  const status = resolveArrivalStatusFilter(sp.status)
  const detachment = sp.detachment || undefined
  const dateFrom = sp.from || undefined
  const dateTo = sp.to || undefined
  const page = parsePage(sp.page)
  const pageSize = parsePerPage(sp.per_page)
  // Row order for the table — defaults to urgency (most-overdue-first); the user
  // can switch to guard/detachment A–Z/Z–A via the sortable headers / dropdown.
  const sort = resolveArrivalSort(sp.sort)

  // Scope detachment ids: a single picked detachment narrows to that one (∩
  // enabled is enforced inside the reader); otherwise null = all enabled.
  const detachmentIds = detachment ? [detachment] : null

  // 2. Enabled-detachment options for the filter dropdown (admin client — the
  //    reader scopes to enabled internally; this list mirrors that set).
  const admin = createAdminClient()
  // Paged to the end (name order + id tiebreak) like the reader's own list, so the filter can pick every detachment the
  // table can show; a failed page (an error, or an error-less status 0 reply) throws into the failed-read path below.
  const detPromise = fetchAllRows<{ id: string; name: string }>(() =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (admin as any)
      .from('detachments')
      .select('id, name')
      .eq('is_arrival_soundoff_enabled', true)
      .neq('status', 'terminated') // the reader never shows a terminated detachment's obligations
      .order('name'),
  )

  // 3. Two reads in parallel:
  //    (a) metrics — same date/detachment scope but NO status filter, NO
  //        pagination → derive the four state counts from every obligation.
  //    (b) display — full filter incl. status + pagination.
  let detachments: { id: string; name: string }[]
  let metricsRes: Awaited<ReturnType<typeof getArrivalObligations>>
  let displayRes: Awaited<ReturnType<typeof getArrivalObligations>>
  try {
    const [detRows, metrics, display] = await Promise.all([
      detPromise,
      getArrivalObligations({ detachmentIds, dateFrom, dateTo }),
      getArrivalObligations({ detachmentIds, status, dateFrom, dateTo, page, pageSize, sort }),
    ])
    // A failed dropdown read throws (fetchAllRows): an empty list would read as "no detachment is enabled".
    detachments = detRows.map((d) => ({ id: d.id, name: d.name }))
    metricsRes = metrics
    displayRes = display
  } catch (e) {
    // A failed read must never show as "nothing due" or as 0 tiles: say so, with a Retry (h19).
    console.error('[arrival-soundoffs] read failed', e)
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
        <ArrivalHeading />
        <LoadFailedAlert what="the arrival sound-offs" />
      </div>
    )
  }

  const counts = { pending: 0, overdue: 0, confirmed: 0, late: 0 }
  for (const r of metricsRes.rows) {
    if (r.status.state === 'pending') counts.pending++
    else if (r.status.state === 'overdue') counts.overdue++
    else if (r.status.state === 'confirmed') {
      counts.confirmed++
      if (r.status.late) counts.late++
    }
  }

  // On-duty licence chips for the visible rows (licence_posting_flags, the caller's RLS applies). Fail-soft: a failed read shows no chips.
  let licenceFlags: Awaited<ReturnType<typeof loadLicenceFlags>> = new Map()
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    licenceFlags = await loadLicenceFlags((await createClient()) as any, displayRes.rows.map((r) => r.guardId), getRequestTodayPHT())
  } catch {
    // rows render without the licence chip
  }

  // 4. Map display rows → plain ClientRow (pill rendered server-side here).
  const clientRows: ClientRow[] = displayRes.rows.map((r) => {
    const recordedByLabel = r.recordedByName
      ? r.recordedByRole
        ? `${r.recordedByName} · ${roleLabel(r.recordedByRole)}`
        : r.recordedByName
      : null
    const licence = licenceFlags.get(r.guardId)
    return {
      movementId: r.movementId,
      guardId: r.guardId,
      guardName: r.guardName,
      guardCode: r.guardCode,
      detachmentId: r.detachmentId,
      detachmentName: r.detachmentName,
      shiftLabel: shiftLabel(r.shift),
      effectiveDateLabel: fmtDate(r.effectiveDate),
      // Compact "due → deadline" window so the row reads "7:00 → 9:00 AM"
      // (expected arrival = shift start; deadline = +2h grace).
      windowLabel: `${fmtTimePHT(r.status.expectedArrival)} → ${fmtTimePHT(r.status.deadline)}`,
      explicitSoundoffId: r.explicitSoundoffId,
      latitude: r.verifiedLatitude,
      longitude: r.verifiedLongitude,
      photoUrl: r.verifiedPhotoUrl,
      photoLost: r.verifiedPhotoLostAt != null,
      photoLostReason: r.verifiedPhotoLostReason,
      isConfirmed: r.status.state === 'confirmed',
      recordedByLabel,
      recordedAtLabel: recordedByLabel && r.status.satisfiedAt ? fmtTimePHT(r.status.satisfiedAt) : null,
      statusPill: licence ? (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <ArrivalStatusPill status={r.status} className="md:whitespace-nowrap" />
          <LicenceDutyChip state={licence.state} date={licence.date} />
        </span>
      ) : (
        <ArrivalStatusPill status={r.status} className="md:whitespace-nowrap" />
      ),
    }
  })

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
      <ArrivalHeading />

      {/* Summary metric strip: an all-statuses overview of the picked dates and detachment, whatever the Status filter shows below. */}
      <div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <MetricCard label="Pending" value={counts.pending} tone="warning" />
          <MetricCard label="Overdue" value={counts.overdue} tone="danger" />
          <MetricCard label="Confirmed" value={counts.confirmed} tone="success" note={`of which ${counts.late} late`} />
        </div>
        <p className="mt-1 text-xs text-muted-foreground">All statuses for these dates</p>
      </div>

      <ArrivalFilterBar detachments={detachments} />

      <ArrivalSoundoffsClient rows={clientRows} renderedAt={getRequestNow()} pickedDetachmentId={detachment ?? null} canEdit={canEdit} />

      <ArrivalPagination page={page} perPage={pageSize} total={displayRes.total} />
    </div>
  )
}

// The page's one h1. Export forwards the page's search params to the sibling export route, so it downloads the CURRENT filtered view
// (status defaults to Overdue).
function ArrivalHeading() {
  return (
    <PageHeading
      title="Arrival sound-off"
      caption="Guards who must confirm they reported to a new post. Record an arrival when a guard confirms by call or text."
      secondary={(
        <>
          <Button asChild variant="outline" className={TAP_MD}>
            {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
            <Link href="/dashboard/admin/deployment/arrival-soundoffs/compliance">View compliance</Link>
          </Button>
          <ExportCsvButton exportPath="/dashboard/admin/deployment/arrival-soundoffs/export" />
        </>
      )}
    />
  )
}

function MetricCard({
  label,
  value,
  tone,
  note,
}: {
  label: string
  value: number
  tone: 'warning' | 'danger' | 'success'
  note?: string
}) {
  const toneClass = {
    warning: 'text-warning-fg',
    danger: 'text-danger-fg',
    success: 'text-success-fg',
  }[tone]
  return (
    <Panel as="div" className="px-3 py-2">
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <div className={cn('mt-0.5 text-2xl font-bold tabular-nums', toneClass)}>{value}</div>
      {note && <div className="text-xs text-muted-foreground">{note}</div>}
    </Panel>
  )
}
