// app/dashboard/supervisors-portal/daily-reports/[date]/dar/page.tsx
//
// DC Portal — supervisor (and covering supervisor) DAR encoding surface.
// First [date] route in the supervisor portal.
//
// Behavior:
// - Bare /daily-reports/[date]/dar (no det param) redirects to the single
//   accessible detachment when there's exactly one, otherwise renders a picker.
// - Auth gates via requireSupervisorCoverageOrAdmin(det, date) — admin gets
//   in for any detachment; primary supervisor for their assigned ones; a
//   covering supervisor for the date range of an active dar_supervisor_coverage
//   row.
// - Mobile-first DARMobileCards is the default layout. The admin form
//   (MatrixLayout / GuardView) remains the desktop encoding surface at
//   /dashboard/admin/manhour/dar/[id]/[date].

import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { mapSession } from '@/lib/dmc/dar-context'
import { hintLabel, type DarSoundoffHint } from '@/lib/dar/soundoff-hint'
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { requireSupervisorCoverageOrAdmin } from '@/lib/dar-scope'
import { periodLockState } from '@/lib/dtr-scope'
import { buildRoster, type RosterRow } from '@/lib/dar/build-roster'
import { effectivePostsForDate } from '@/lib/dar/effective-posts'
import { phtDow } from '@/lib/dar/pht-time'
import { darAuthorizedForDate } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { DARMobileCards } from '@/components/dar/DARMobileCards'
import { loadReportClosedHolds } from '@/lib/dar/closed-cell-holds'
import { DeadlineCountdownBanner } from '@/components/dar/DeadlineCountdownBanner'
import { DcPortalDatePicker } from '@/components/dar/DcPortalDatePicker'
import { SupervisorHandoverPanel } from '@/components/dar/SupervisorHandoverPanel'
import { SupervisorDarScope } from '@/components/dar/supervisor-dar-scope'
import { DarPageMetaStrip } from '@/components/dar/DarPageMetaStrip'
import { OpenSoloLink } from '@/components/dar/OpenSoloLink'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses'
import Link from 'next/link'
import { PORTAL_BASE, portalScopeHref } from '@/components/nav/portal-nav-config'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { todayPHT } from '@/lib/datetime/pht'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { UUID_RE } from '@/lib/uuid'

export const metadata = { title: 'DAR' }


export const dynamic = 'force-dynamic'

type Params = Promise<{ date: string }>

type Search = Promise<{ det?: string; dets?: string; sup?: string; client?: string; view?: string; guard?: string }>

// -----------------------------------------------------------------------------
// Flexible-pool guard union (Task 5c-9)
//
// At DAR-enabled sites, the default picker scope is "guards currently
// assigned to THIS detachment" (employees.detachment_id = det). Two more
// guard sources belong in the picker WITHOUT flipping detachment_id:
//
//   Source A (the primary gap) — guards named on an APPROVED augmentation
//   report for this detachment covering `date`. An approved augmentation
//   deliberately does NOT flip employees.detachment_id (the guard stays
//   assigned to their home detachment), so today they never appear in the
//   receiving site's DAR picker by default. Reductions have no guard
//   (augmenting_guard_id IS NULL), so they're naturally excluded.
//
//   Source B (belt-and-suspenders) — guards on an active on_duty_borrowed
//   movement borrowed TO this detachment covering `date`. An APPROVED
//   on_duty_borrowed already flips employees.detachment_id to
//   borrowed_to_detachment_id, so these guards are usually already in the
//   default scope; this union only matters for the pending/edge window.
//   review_status stays 'borrowed' for the life of the loan — `returned_at`
//   (not review_status) is the sole "loan is over" signal, so we gate on
//   `returned_at IS NULL` rather than a status transition.
//
//   Source C (added 2026-09-11, owner ruling) — the MIRROR of B: guards
//   borrowed OUT *from* this detachment. Because an applied on_duty_borrowed
//   moves employees.detachment_id to the borrowing site
//   (lib/movements/submit.ts), a guard on loan DISAPPEARS from their home
//   site's picker — and the home supervisor still has to account for the post
//   they left. They now stay in the picker so that supervisor can file them
//   `BORROWED`, the same click as marking someone on leave. That row claims no
//   payroll (dar_status_codes.propagates_to_dtr = false, 20260911200000): the
//   host site's DAR owns the guard's one dtr_entries row for the day.
//
// This ONLY widens the picker's searchable guard list — it does not touch
// buildRoster, DAR status derivation, or coverage windows.
// -----------------------------------------------------------------------------

/** Builds (but does not await) the two flexible-pool source queries so
 *  callers can fold them into their own Promise.all and avoid a serial
 *  round-trip. */
function flexiblePoolQueryPromises(supabase: any, det: string, date: string) {
  return [
    // Source A — approved augmentation reports covering `date`. end_date is
    // nullable at the schema level (the rest of lib/augmentation/ coalesces
    // end_date ?? report_date), so a null end_date is treated as open-ended
    // (still covering), mirroring Source B's expected_return handling. `date`
    // is regex-validated as YYYY-MM-DD, so the interpolation is safe.
    supabase.from('augmentation_reports')
      .select('augmenting_guard_id')
      .eq('detachment_id', det)
      .eq('review_status', 'approved')
      .lte('report_date', date)
      .or(`end_date.is.null,end_date.gte.${date}`)
      .not('augmenting_guard_id', 'is', null),
    // Source B — active on_duty_borrowed movements borrowed TO this
    // detachment, covering `date`.
    supabase.from('guard_movement_reports')
      .select('guard_id')
      .eq('movement_type', 'on_duty_borrowed')
      .eq('review_status', 'borrowed')
      .eq('borrowed_to_detachment_id', det)
      .lte('effective_date', date)
      .is('returned_at', null)
      .or(`expected_return.is.null,expected_return.gte.${date}`),
    // Source C — the mirror of B: active on_duty_borrowed movements borrowed
    // OUT *from* this detachment. `detachment_id` on the movement is the home
    // (lending) site; the apply already moved employees.detachment_id away, so
    // without this the guard is missing from the very roster that has to
    // account for their empty post.
    supabase.from('guard_movement_reports')
      .select('guard_id')
      .eq('movement_type', 'on_duty_borrowed')
      .eq('review_status', 'borrowed')
      .eq('detachment_id', det)
      .lte('effective_date', date)
      .is('returned_at', null)
      .or(`expected_return.is.null,expected_return.gte.${date}`),
  ] as const
}

function extractFlexiblePoolGuardIds(
  augRows: any[] | null,
  borrowedInRows: any[] | null,
  borrowedOutRows: any[] | null,
): string[] {
  const ids = new Set<string>()
  for (const r of augRows ?? []) if (r.augmenting_guard_id) ids.add(r.augmenting_guard_id)
  for (const r of borrowedInRows ?? []) if (r.guard_id) ids.add(r.guard_id)
  for (const r of borrowedOutRows ?? []) if (r.guard_id) ids.add(r.guard_id)
  return Array.from(ids)
}

type PickerGuard = { id: string; full_name: string; guard_code: string | null }

/** Merge the default detachment-assigned scope with the flexible-pool
 *  guards (fetched separately), dedupe by id, sort by full_name. Does NOT
 *  touch employees.detachment_id — this is picker data only. */
function mergeDetachmentGuards(
  baseGuards: PickerGuard[] | null,
  poolEmployees: PickerGuard[] | null,
): PickerGuard[] {
  const byId = new Map<string, PickerGuard>()
  for (const g of baseGuards ?? []) byId.set(g.id, g)
  for (const g of poolEmployees ?? []) byId.set(g.id, g)
  return Array.from(byId.values()).sort((a, b) => a.full_name.localeCompare(b.full_name))
}

// -----------------------------------------------------------------------------
// DAR-is-the-source-of-truth reads (service role; run AFTER the page's own
// scope gate, same stance as lib/dmc/dar-context.ts)
// -----------------------------------------------------------------------------

/** Which of `ids` have the DAR owning their hours on `date`? The rule lives
 *  only in SQL (dar_owns_hours); a failed read fails CLOSED — not owned. */
async function readOwnedDetIds(ids: string[], date: string): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  try {
    const admin = createAdminClient() as any
    // POST body, not .in(): a McDonald's-sized scope must not truncate the URL.
    const { data, error } = await admin.rpc('dar_owned_dates', { p_detachment_ids: ids, p_from: date, p_to: date })
    if (error) throw error
    return new Set(((data ?? []) as { detachment_id: string }[]).map((r) => r.detachment_id))
  } catch (e) {
    console.error('[dar-page] dar_owned_dates failed — treating the date as not DAR-owned', e)
    return new Set()
  }
}

/** Sound-off sessions for `date`, as per-site, per-guard hints. A failure
 *  costs the "Use sound-off times" buttons, never the page. */
async function readSoundoffHints(
  ids: string[],
  date: string,
): Promise<Map<string, Record<string, DarSoundoffHint>>> {
  const out = new Map<string, Record<string, DarSoundoffHint>>()
  if (ids.length === 0) return out
  try {
    const admin = createAdminClient() as any
    const rows = await fetchAllRows<Record<string, unknown>>(
      () => admin.rpc('soundoff_sessions_for', { p_detachment_ids: ids, p_from: date, p_to: date })
        .order('detachment_id').order('work_date').order('guard_id'),
      1000, { tiebreak: null }, // one row per (detachment_id, work_date, guard_id)
    )
    for (const r of rows) {
      const ss = mapSession(r)
      // Keyed by site first: a guard can sound off at two sites in one day.
      const perGuard = out.get(ss.detachmentId) ?? {}
      perGuard[ss.guardId] = { startAt: ss.startAt, endAt: ss.endAt, hours: ss.hours, isDayOff: ss.isDayOff }
      out.set(ss.detachmentId, perGuard)
    }
  } catch (e) {
    console.error('[dar-page] soundoff_sessions_for failed — no sound-off hints', e)
    return new Map()
  }
  return out
}

function DarOffNote({ name }: { name: string }) {
  return (
    <div role="status" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
      {`DAR is switched off at ${name}, but this day's payroll hours still come from the DAR — correct them here.`}
    </div>
  )
}

export default async function DcPortalDarPage(
  { params, searchParams }: { params: Params; searchParams: Search }
) {
  const { date } = await params
  const scope = await searchParams
  const { det } = scope

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    redirect(portalScopeHref(`${PORTAL_BASE}/daily-reports/${getRequestTodayPHT()}/dar`, scope))
  }

  const access = await requireSupervisorOrAdminPage()

  // No det param: default to MULTI-detachment view. A supervisor handling
  // multiple detachments (e.g. SO Antipolo covering Abiva + Hiyas) gets all
  // their DARs in one scroll. Single-detachment supervisors auto-redirect to
  // the single-det route for the deep-linkable URL. Excessive scope
  // (10+ detachments) falls back to the picker.
  if (!det) {
    if (access.detachmentIds.length === 0) {
      return (
        <div className="max-w-2xl mx-auto p-4 space-y-2">
          <h1 className="text-lg font-semibold">No detachments</h1>
          <p className="text-sm text-zinc-600">
            You're not assigned to any detachment. Ask an admin to grant you supervisor
            assignment.
          </p>
        </div>
      )
    }
    if (access.detachmentIds.length === 1) {
      redirect(portalScopeHref(`${PORTAL_BASE}/daily-reports/${date}/dar`, scope, { det: access.detachmentIds[0] }))
    }
    if (access.detachmentIds.length > 10) {
      // Fall back to picker for SA-portfolio-sized scope to keep load times
      // sane.
      return (
        <div className="max-w-2xl mx-auto p-4 space-y-3">
          <h1 className="text-lg font-semibold">Daily Activity Report — {date}</h1>
          <p className="text-sm text-zinc-600">
            You handle {access.detachmentIds.length} detachments — choose one to begin.
          </p>
          <ul className="space-y-1.5">
            {access.detachments.map((d) => (
              <li key={d.id}>
                <Link
                  href={portalScopeHref(`${PORTAL_BASE}/daily-reports/${date}/dar`, scope, { det: d.id })}
                  className={`block border rounded p-3 hover:bg-zinc-50 ${TAP_ALWAYS}`}
                >
                  <span className="font-medium">{d.name}</span>
                  {d.clientName && (
                    <span className="ml-2 text-xs text-zinc-500">{d.clientName}</span>
                  )}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )
    }
    // 2-10 detachments → multi-detachment stacked view.
    return <MultiDetachmentView access={access} date={date} />
  }

  // det param present → gate via dar-scope; this redirects if no authority.
  await requireSupervisorCoverageOrAdmin(det, date)

  const supabase = await createClient()

  const [
    { data: detachment },
    { data: posts },
    { data: existing },
    { data: idofs },
    { data: handover },
    { data: assignments },
    { data: flexPoolAugRows },
    { data: flexPoolBorrowedRows },
    { data: flexPoolBorrowedOutRows },
  ] = await Promise.all([
    (supabase as any).from('detachments')
      .select('id, name, dar_submit_deadline_minutes, is_dar_enabled, ds_count, ns_count, batch_id, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, clients!client_id(name)')
      .eq('id', det).maybeSingle(),
    // No is_active filter — a deactivated (e.g. ended augmentation) post must
    // still surface if it has a dar_entries row on this date. See
    // lib/dar/effective-posts.ts; effectivePostsForDate below drops any
    // inactive post with nothing filed for `date`.
    (supabase as any).from('detachment_posts')
      .select('id, post_code, post_name, display_order, shift_filter, command_role, is_active, days_active, post_type, area_id, ds_start, ds_end, ns_start, ns_end, area:inspection_quadrants!area_id(id, name, sort_order, color)')
      .eq('detachment_id', det)
      .order('display_order'),
    (supabase as any).from('dar_entries')
      .select('id, post_id, shift, guard_id, status_code, time_in, time_out, draft_or_submitted, photo_urls, unmanned_reason, signed_at, notes')
      .eq('detachment_id', det).eq('work_date', date),
    (supabase as any).from('idof_entries').select('*').eq('detachment_id', det),
    (supabase as any).from('dar_handover_notes')
      .select('shift, notes')
      .eq('detachment_id', det).eq('work_date', date),
    (supabase as any).from('inspection_assignments')
      .select('supervisory_post_id, shift, covers_all, quadrant_ids, is_active')
      .eq('detachment_id', det).eq('is_active', true),
    ...flexiblePoolQueryPromises(supabase, det, date),
  ])

  const flexPoolGuardIds = extractFlexiblePoolGuardIds(flexPoolAugRows, flexPoolBorrowedRows, flexPoolBorrowedOutRows)

  if (!detachment) redirect(portalScopeHref(PORTAL_BASE, scope))
  // A site whose DAR was switched off still OWNS the hours of the days it ran
  // (dar_owns_hours_from): those days stay reachable so they can be corrected.
  const ownedOnDate = detachment.is_dar_enabled ? false : (await readOwnedDetIds([det], date)).has(det)
  const darReachable = detachment.is_dar_enabled || ownedOnDate
  if (!darReachable) {
    return (
      <div className="max-w-2xl mx-auto p-4 space-y-3">
        <h1 className="text-lg font-semibold">DAR not enabled</h1>
        <p className="text-sm text-zinc-600">
          {detachment.name} is not enrolled in DAR. Ask an admin to enable it from
          the detachment profile.
        </p>
        <Link href="/dashboard/supervisors-portal" className={`inline-flex items-center text-blue-600 underline text-sm ${TAP_ALWAYS}`}>
          Back to supervisor portal
        </Link>
      </div>
    )
  }

  // Per-store source rule (invariant #3): a PERMANENT IDOF => the IDOF decides, except on dates before its first
  // permanent IDOF starts (idofSourceForDate — same rule as submit-core); with none, the total is the saved count plus
  // the live temporary delta (staticGdsWithTemp), as submit-core does.
  // (darAuthorizedForDate: one definition shared with the admin DAR page and the DAR list.)
  const { dsPerm: dsAuthPerm, dsTotal: dsAuthTotal, nsPerm: nsAuthPerm, nsTotal: nsAuthTotal } =
    darAuthorizedForDate(idofs ?? [], date, detachment)

  // Payroll context for the meta strip.
  const [{ data: batchRow }, { data: periodRow }] = await Promise.all([
    detachment.batch_id
      ? (supabase as any).from('payroll_batches')
          .select('batch_number')
          .eq('id', detachment.batch_id)
          .maybeSingle()
      : Promise.resolve({ data: null }),
    detachment.batch_id
      ? (supabase as any).from('payroll_periods')
          .select('period_code, start_date, end_date')
          .eq('batch_id', detachment.batch_id)
          .lte('start_date', date)
          .gte('end_date', date)
          .maybeSingle()
      : Promise.resolve({ data: null }),
  ])

  // Postgres `time` columns serialize as 'HH:MM:SS'; the DAR pre-fill/time
  // inputs work in 'HH:MM', so truncate at the source. Mirrors the admin
  // page (app/dashboard/admin/manhour/dar/[detachment_id]/[date]/page.tsx).
  const hhmm = (t: string | null | undefined): string | null => (t ? t.slice(0, 5) : null)

  // Active posts + any inactive post that filed on `date` (historical row).
  const effectivePosts = effectivePostsForDate((posts ?? []) as any[], (existing ?? []) as any[])

  const rosterPosts = effectivePosts.map((p: any) => ({
    id: p.id,
    post_code: p.post_code,
    post_name: p.post_name,
    shift_filter: p.shift_filter,
    command_role: p.command_role,
    days_active: p.days_active,
    post_type: p.post_type,
    is_active: p.is_active,
    area_id: p.area_id ?? null,
    area_name: p.area?.name ?? null,
    area_sort: p.area?.sort_order ?? null,
    area_color: p.area?.color ?? null,
    ds_start: hhmm(p.ds_start),
    ds_end: hhmm(p.ds_end),
    ns_start: hhmm(p.ns_start),
    ns_end: hhmm(p.ns_end),
  }))

  const { rows: roster } = buildRoster({
    posts: rosterPosts as any,
    activeMovements: [],
    existingEntries: ((existing ?? []) as any[]).map((e) => ({
      post_id: e.post_id,
      shift: e.shift,
      guard_id: e.guard_id,
      status_code: e.status_code,
      time_in: e.time_in,
      time_out: e.time_out,
      draft_or_submitted: e.draft_or_submitted,
      unmanned_reason: e.unmanned_reason,
      dar_entry_id: e.id,
      photo_urls: e.photo_urls,
    })) as any,
    todayDow: phtDow(date),
    idofPermanent: { DS: dsAuthPerm, NS: nsAuthPerm },
    idofTotal:     { DS: dsAuthTotal, NS: nsAuthTotal },
    detachmentWindows: {
      duty_ds_start: hhmm(detachment.duty_ds_start),
      duty_ds_end:   hhmm(detachment.duty_ds_end),
      duty_ns_start: hhmm(detachment.duty_ns_start),
      duty_ns_end:   hhmm(detachment.duty_ns_end),
    },
    assignments: (assignments ?? []) as any,
  })

  const guardIds = Array.from(new Set((roster as RosterRow[]).map((r) => r.guard_id).filter(Boolean) as string[]))
  const [{ data: guards }, { data: baseDetachmentGuards }, flexPoolEmployees, hintsByDet] = await Promise.all([
    guardIds.length
      ? (supabase as any).from('employees')
          .select('id, full_name, guard_code')
          .in('id', guardIds)
      : Promise.resolve({ data: [] }),
    // All guards currently assigned to this detachment. Default picker scope
    // so the DC sees their own roster first; a "Guard is not part of roster"
    // toggle lets them search any active guard if a covering guard from
    // another detachment shows up.
    (supabase as any).from('employees')
      .select('id, full_name, guard_code')
      .eq('detachment_id', det)
      .eq('employee_type', 'guard')
      .in('status', ['on_duty', 'borrowed', 'reserve', 'new_guard', 'for_interview', 'for_ojt'])
      .order('full_name'),
    // Flexible-pool guards (Task 5c-9) — approved-augmentation / active-borrowed
    // guards from OTHER detachments. Not re-applying the base scope's narrow
    // active-status allowlist (that would wrongly drop a legitimately-active
    // 'borrowed' guard), but we DO exclude the terminal/permanent-out statuses
    // (EMPLOYEE_INACTIVE_STATUSES) so a since-terminated guard on a not-yet-
    // closed-out augmentation can't surface as selectable in the picker.
    flexPoolGuardIds.length
      ? selectInChunks<PickerGuard>(flexPoolGuardIds, (chunk) =>
          (supabase as any).from('employees').select('id, full_name, guard_code')
            .in('id', chunk)
            .not('status', 'in', PERMANENT_OUT_STATUS_IN_LIST),
        )
      : Promise.resolve([] as PickerGuard[]),
    readSoundoffHints([det], date),
  ])
  const detachmentGuards = mergeDetachmentGuards(baseDetachmentGuards, flexPoolEmployees)
  const soundoffByGuard = hintsByDet.get(det) ?? {}

  // ?guard= from the DMC's DAR grid names a guard with no card on this roster:
  // say so (and what their sound-off shows) instead of landing on nothing.
  // The id is only ever compared against sound-off keys and fed to an `.eq('id', …)` lookup: accept a
  // UUID and nothing else, so a hand-edited link cannot reach either with arbitrary text.
  const focusGuard = scope.guard && UUID_RE.test(scope.guard) ? scope.guard : null
  let missingGuard: { name: string; hint: DarSoundoffHint | null } | null = null
  if (focusGuard && !(roster as RosterRow[]).some((r) => r.guard_id === focusGuard)) {
    const { data: emp, error: empErr } = await (supabase as any).from('employees')
      .select('full_name').eq('id', focusGuard).maybeSingle()
    if (empErr) console.error('[dar-page] ?guard= name lookup failed', empErr)
    missingGuard = { name: emp?.full_name ?? 'this guard', hint: Object.hasOwn(soundoffByGuard, focusGuard) ? soundoffByGuard[focusGuard] : null }
  }

  // Seed the submit bar: the most recent signature across this (det, date),
  // and the stored notes the portal has no field for but must not erase.
  const submittedAt = ((existing ?? []) as any[])
    .filter((e) => (e.draft_or_submitted === 'submitted' || e.draft_or_submitted === 'amended') && e.signed_at)
    .reduce<string | null>((max, e) => (max == null || e.signed_at > max ? e.signed_at : max), null)
  const notesByKey: Record<string, string | null> = {}
  for (const e of ((existing ?? []) as any[])) notesByKey[`${e.post_id}-${e.shift}`] = e.notes ?? null
  const periodLock = await periodLockState(supabase, det, date)
  const nowMs = getRequestNow()

  return (
    <div className="max-w-2xl mx-auto p-3 space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h1 className="text-base font-semibold leading-tight">{detachment.name}</h1>
          <p className="text-xs text-zinc-500">Daily Activity Report — {date}</p>
        </div>
        <Link
          href={`/dashboard/supervisors-portal/daily-reports/${date}/dar`}
          className={`inline-flex items-center text-xs text-blue-600 underline ${TAP_ALWAYS}`}
        >
          Change detachment
        </Link>
      </div>

      <DcPortalDatePicker
        workDate={date}
        todayPHT={getRequestTodayPHT()}
        detachmentId={det}
      />

      <DarPageMetaStrip
        workDate={date}
        batchNumber={batchRow?.batch_number ?? null}
        periodCode={periodRow?.period_code ?? null}
        cutoffStart={periodRow?.start_date ?? null}
        cutoffEnd={periodRow?.end_date ?? null}
        clientName={detachment.clients?.name ?? null}
      />

      <DeadlineCountdownBanner
        workDate={date}
        deadlineMinutes={detachment.dar_submit_deadline_minutes}
        dutyWindows={{
          duty_ds_start: detachment.duty_ds_start, duty_ds_end: detachment.duty_ds_end,
          duty_ns_start: detachment.duty_ns_start, duty_ns_end: detachment.duty_ns_end,
        }}
        nowMs={nowMs}
      />

      {!detachment.is_dar_enabled && <DarOffNote name={detachment.name} />}

      {missingGuard && (
        <div role="status" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 space-y-0.5">
          <p className="font-medium">{`No DAR entry for ${missingGuard.name} yet — add them to a post.`}</p>
          {missingGuard.hint && <p>{`Sound-off: ${hintLabel(missingGuard.hint)}`}</p>}
        </div>
      )}

      <SupervisorDarScope>
        <DARMobileCards
          detachmentId={det}
          workDate={date}
          roster={roster}
          guards={(guards ?? []) as any}
          detachmentGuards={detachmentGuards as any}
          leadEmployeeId={access.employeeId}
          deadlineMinutes={detachment.dar_submit_deadline_minutes ?? null}
          dutyWindows={{
            duty_ds_start: detachment.duty_ds_start, duty_ds_end: detachment.duty_ds_end,
            duty_ns_start: detachment.duty_ns_start, duty_ns_end: detachment.duty_ns_end,
          }}
          initialSubmittedAt={submittedAt}
          periodClosed={periodLock !== 'open'}
          periodLockUnknown={periodLock === 'unknown'}
          initialNotes={notesByKey}
          nowMs={nowMs}
          soundoffByGuard={soundoffByGuard}
          focusGuardId={focusGuard}
          heldGuards={await loadReportClosedHolds(det, date)}
          siteName={detachment.name}
        />

        <SupervisorHandoverPanel
          key={`${det}:${date}`}
          detachmentId={det}
          workDate={date}
          initial={(handover ?? []) as { shift: 'DS' | 'NS'; notes: string }[]}
        />
      </SupervisorDarScope>

      <div className="flex flex-wrap gap-2 text-xs pt-1">
        <a
          href={`/dashboard/supervisors-portal/daily-reports/${date}/dar/print?det=${det}`}
          target="_blank"
          rel="noreferrer"
          className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-zinc-200 bg-white hover:bg-zinc-50 text-zinc-700 ${TAP_ALWAYS}`}
        >
          Print forecast PDF
        </a>
        <a
          href={`/dashboard/supervisors-portal/daily-reports/${date}/dar/print?det=${det}&sheet=physical`}
          target="_blank"
          rel="noreferrer"
          className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-amber-200 bg-amber-50 hover:bg-amber-100 text-amber-900 ${TAP_ALWAYS}`}
        >
          Print physical sign-in sheet
        </a>
      </div>

      <div className="text-xs text-zinc-500 pt-2 border-t">
        Changes save automatically as you type. Tap <strong>Submit DAR</strong> when
        the day is complete — edits after that are recorded as amendments.
      </div>
    </div>
  )
}

// -----------------------------------------------------------------------------
// Multi-detachment view (no det param + 2-10 detachments)
// -----------------------------------------------------------------------------

type AccessShape = Awaited<ReturnType<typeof requireSupervisorOrAdminPage>>

async function loadDetachmentSectionData(
  supabase: any,
  det: string,
  date: string,
  leadEmployeeId: string | null,
) {
  const [
    { data: detachment },
    { data: posts },
    { data: existing },
    { data: idofs },
    { data: handover },
    { data: assignments },
    { data: flexPoolAugRows },
    { data: flexPoolBorrowedRows },
    { data: flexPoolBorrowedOutRows },
  ] = await Promise.all([
    supabase.from('detachments')
      .select('id, name, dar_submit_deadline_minutes, is_dar_enabled, ds_count, ns_count, batch_id, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, clients!client_id(name)')
      .eq('id', det).maybeSingle(),
    // No is_active filter — see effectivePostsForDate below.
    supabase.from('detachment_posts')
      .select('id, post_code, post_name, display_order, shift_filter, command_role, is_active, days_active, post_type, area_id, ds_start, ds_end, ns_start, ns_end, area:inspection_quadrants!area_id(id, name, sort_order, color)')
      .eq('detachment_id', det).order('display_order'),
    supabase.from('dar_entries')
      .select('id, post_id, shift, guard_id, status_code, time_in, time_out, draft_or_submitted, photo_urls, unmanned_reason, signed_at, notes')
      .eq('detachment_id', det).eq('work_date', date),
    supabase.from('idof_entries').select('*').eq('detachment_id', det),
    supabase.from('dar_handover_notes')
      .select('shift, notes')
      .eq('detachment_id', det).eq('work_date', date),
    supabase.from('inspection_assignments')
      .select('supervisory_post_id, shift, covers_all, quadrant_ids, is_active')
      .eq('detachment_id', det).eq('is_active', true),
    ...flexiblePoolQueryPromises(supabase, det, date),
  ])

  if (!detachment) return null

  const flexPoolGuardIds = extractFlexiblePoolGuardIds(flexPoolAugRows, flexPoolBorrowedRows, flexPoolBorrowedOutRows)

  // Per-store source rule (invariant #3): a PERMANENT IDOF => the IDOF decides, except on dates before its first
  // permanent IDOF starts (idofSourceForDate — same rule as submit-core); with none, the total is the saved count plus
  // the live temporary delta (staticGdsWithTemp), as submit-core does.
  // (darAuthorizedForDate: one definition shared with the admin DAR page and the DAR list.)
  const { dsPerm: dsAuthPerm, dsTotal: dsAuthTotal, nsPerm: nsAuthPerm, nsTotal: nsAuthTotal } =
    darAuthorizedForDate(idofs ?? [], date, detachment)

  // Postgres `time` columns serialize as 'HH:MM:SS'; the DAR pre-fill/time
  // inputs work in 'HH:MM', so truncate at the source. Mirrors the admin
  // page (app/dashboard/admin/manhour/dar/[detachment_id]/[date]/page.tsx).
  const hhmm = (t: string | null | undefined): string | null => (t ? t.slice(0, 5) : null)

  // Active posts + any inactive post that filed on `date` (historical row).
  const effectivePosts = effectivePostsForDate((posts ?? []) as any[], (existing ?? []) as any[])

  const rosterPosts = effectivePosts.map((p: any) => ({
    id: p.id,
    post_code: p.post_code,
    post_name: p.post_name,
    shift_filter: p.shift_filter,
    command_role: p.command_role,
    days_active: p.days_active,
    post_type: p.post_type,
    is_active: p.is_active,
    area_id: p.area_id ?? null,
    area_name: p.area?.name ?? null,
    area_sort: p.area?.sort_order ?? null,
    area_color: p.area?.color ?? null,
    ds_start: hhmm(p.ds_start),
    ds_end: hhmm(p.ds_end),
    ns_start: hhmm(p.ns_start),
    ns_end: hhmm(p.ns_end),
  }))

  const { rows: roster } = buildRoster({
    posts: rosterPosts as any,
    activeMovements: [],
    existingEntries: ((existing ?? []) as any[]).map((e) => ({
      post_id: e.post_id, shift: e.shift, guard_id: e.guard_id,
      status_code: e.status_code, time_in: e.time_in, time_out: e.time_out,
      draft_or_submitted: e.draft_or_submitted, unmanned_reason: e.unmanned_reason,
      dar_entry_id: e.id, photo_urls: e.photo_urls,
    })) as any,
    todayDow: phtDow(date),
    idofPermanent: { DS: dsAuthPerm, NS: nsAuthPerm },
    idofTotal:     { DS: dsAuthTotal, NS: nsAuthTotal },
    detachmentWindows: {
      duty_ds_start: hhmm(detachment.duty_ds_start),
      duty_ds_end:   hhmm(detachment.duty_ds_end),
      duty_ns_start: hhmm(detachment.duty_ns_start),
      duty_ns_end:   hhmm(detachment.duty_ns_end),
    },
    assignments: (assignments ?? []) as any,
  })

  const guardIds = Array.from(new Set((roster as RosterRow[]).map((r) => r.guard_id).filter(Boolean) as string[]))
  const [{ data: guards }, { data: baseDetachmentGuards }, flexPoolEmployees] = await Promise.all([
    guardIds.length
      ? supabase.from('employees')
          .select('id, full_name, guard_code')
          .in('id', guardIds)
      : Promise.resolve({ data: [] }),
    supabase.from('employees')
      .select('id, full_name, guard_code')
      .eq('detachment_id', det)
      .eq('employee_type', 'guard')
      .in('status', ['on_duty', 'borrowed', 'reserve', 'new_guard', 'for_interview', 'for_ojt'])
      .order('full_name'),
    // Flexible-pool guards (Task 5c-9) — see comment above the module-scope
    // helpers for the two sources this widens the picker with. Excludes
    // EMPLOYEE_INACTIVE_STATUSES (terminal/permanent-out) so a since-terminated
    // guard on a not-yet-closed-out augmentation can't surface as selectable.
    flexPoolGuardIds.length
      ? selectInChunks<PickerGuard>(flexPoolGuardIds, (chunk) =>
          supabase.from('employees').select('id, full_name, guard_code')
            .in('id', chunk)
            .not('status', 'in', PERMANENT_OUT_STATUS_IN_LIST),
        )
      : Promise.resolve([] as PickerGuard[]),
  ])
  const detachmentGuards = mergeDetachmentGuards(baseDetachmentGuards, flexPoolEmployees)

  // Status counts for the section header summary.
  // Historical (deactivated-post) rows are display-only — excluded from the
  // "filled/total" count the same way they're excluded from mismatchKind.
  const countedRoster = roster.filter((r) => !r.is_historical)
  const filled = countedRoster.filter((r) => r.guard_id !== null).length
  const total = countedRoster.length
  const submittedCount = (existing ?? []).filter((e: any) => e.draft_or_submitted === 'submitted' || e.draft_or_submitted === 'amended').length

  const [{ data: batchRow }, { data: periodRow }] = await Promise.all([
    detachment.batch_id
      ? supabase.from('payroll_batches').select('batch_number').eq('id', detachment.batch_id).maybeSingle()
      : Promise.resolve({ data: null }),
    detachment.batch_id
      ? supabase.from('payroll_periods')
          .select('period_code, start_date, end_date')
          .eq('batch_id', detachment.batch_id)
          .lte('start_date', date).gte('end_date', date)
          .maybeSingle()
      : Promise.resolve({ data: null }),
  ])

  const submittedAt = ((existing ?? []) as any[])
    .filter((e) => (e.draft_or_submitted === 'submitted' || e.draft_or_submitted === 'amended') && e.signed_at)
    .reduce<string | null>((max, e) => (max == null || e.signed_at > max ? e.signed_at : max), null)
  const notesByKey: Record<string, string | null> = {}
  for (const e of ((existing ?? []) as any[])) notesByKey[`${e.post_id}-${e.shift}`] = e.notes ?? null
  const periodLock = await periodLockState(supabase, det, date)

  return {
    detachment,
    roster,
    guards: guards ?? [],
    detachmentGuards,
    leadEmployeeId,
    handover: (handover ?? []) as { shift: 'DS' | 'NS'; notes: string }[],
    payroll: {
      batchNumber: (batchRow?.batch_number as number | null) ?? null,
      periodCode: (periodRow?.period_code as string | null) ?? null,
      cutoffStart: (periodRow?.start_date as string | null) ?? null,
      cutoffEnd: (periodRow?.end_date as string | null) ?? null,
    },
    summary: { filled, total, submittedCount },
    submittedAt,
    notesByKey,
    periodLock,
  }
}

async function MultiDetachmentView({ access, date }: { access: AccessShape; date: string }) {
  const supabase = await createClient()
  const nowMs = getRequestNow()
  const todayPHT = new Date(nowMs + 8 * 3600 * 1000).toISOString().slice(0, 10)
  const sections = await Promise.all(
    access.detachments.map((d) => loadDetachmentSectionData(supabase as any, d.id, date, access.employeeId)),
  )
  // A site with DAR switched off stays on the page for a day it still owns.
  const offIds = sections.filter((s) => s && !s.detachment.is_dar_enabled).map((s) => s!.detachment.id)
  const ownedIds = await readOwnedDetIds(offIds, date)
  const isShown = (s: NonNullable<(typeof sections)[number]>) =>
    s.detachment.is_dar_enabled || ownedIds.has(s.detachment.id)
  const enrolled = sections.filter((s) => s && isShown(s))
  // ONE paged read for every shown site, grouped by site before it reaches a
  // card set — a guard id alone is not a key across sites.
  const hintsByDet = await readSoundoffHints(enrolled.map((s) => s!.detachment.id), date)
  // Guards the office holds on each site's report (closed payroll at another site): the badge after a reload. A failed lookup shows nothing.
  const heldByDet = new Map(await Promise.all(enrolled.map(async (s) => [s!.detachment.id, await loadReportClosedHolds(s!.detachment.id, date)] as const)))

  return (
    <div className="max-w-2xl mx-auto p-3 space-y-3">
      <div>
        <h1 className="text-base font-semibold leading-tight">Daily Activity Report — All My Detachments</h1>
        <p className="text-xs text-zinc-500">
          {enrolled.length} of {access.detachmentIds.length} detachments with a DAR today
        </p>
      </div>

      <DcPortalDatePicker
        workDate={date}
        todayPHT={todayPHT}
        // Picker uses the first detachment id as a fallback; for single-det
        // links it routes there.
        detachmentId={enrolled[0]?.detachment.id ?? access.detachmentIds[0]}
      />

      {enrolled.length === 0 && (
        <div className="rounded border bg-zinc-50 p-6 text-center text-sm text-zinc-600">
          None of your detachments have DAR enabled yet. Ask an admin to enable it
          from the detachment profile.
        </div>
      )}

      {enrolled.length >= 2 && (
        <div className="flex flex-wrap gap-2 text-xs">
          <a
            href={`/dashboard/supervisors-portal/daily-reports/${date}/dar/print?dets=${enrolled.map((s) => s!.detachment.id).join(',')}`}
            target="_blank"
            rel="noreferrer"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-zinc-200 bg-white hover:bg-zinc-50 text-zinc-700 ${TAP_ALWAYS}`}
          >
            Print all forecast PDFs ({enrolled.length})
          </a>
          <a
            href={`/dashboard/supervisors-portal/daily-reports/${date}/dar/print?dets=${enrolled.map((s) => s!.detachment.id).join(',')}&sheet=physical`}
            target="_blank"
            rel="noreferrer"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-amber-200 bg-amber-50 hover:bg-amber-100 text-amber-900 ${TAP_ALWAYS}`}
          >
            Print all physical sign-in sheets ({enrolled.length})
          </a>
        </div>
      )}

      {sections.map((sec, i) => {
        if (!sec) return null
        const { detachment, roster, guards, detachmentGuards, leadEmployeeId, handover, payroll, summary, submittedAt, notesByKey, periodLock } = sec
        if (!isShown(sec)) {
          return (
            <details key={detachment.id} className="rounded-md border bg-white">
              <summary className="px-3 py-2 cursor-pointer text-sm flex justify-between items-center">
                <span>
                  <span className="font-medium">{detachment.name}</span>
                  <span className="text-xs text-zinc-500 ml-2">Not enrolled</span>
                </span>
                <Link
                  href={`/dashboard/admin/clients/detachments/${detachment.id}`}
                  className={`inline-flex items-center text-xs text-blue-600 underline ${TAP_ALWAYS}`}
                >
                  Open admin
                </Link>
              </summary>
              <div className="px-3 py-2 text-xs text-zinc-500 border-t">
                Ask an admin to enable DAR for this detachment.
              </div>
            </details>
          )
        }
        return (
          <details key={detachment.id} open={i === 0} className="rounded-md border bg-white">
            <summary className="px-3 py-2 cursor-pointer text-sm flex justify-between items-center gap-2">
              <span className="flex flex-col flex-1 min-w-0">
                <span className="font-medium truncate">{detachment.name}</span>
                <span className="text-[10px] text-zinc-500">
                  {summary.filled}/{summary.total} posts filled · {summary.submittedCount} submitted
                </span>
              </span>
              <OpenSoloLink
                href={`/dashboard/supervisors-portal/daily-reports/${date}/dar?det=${detachment.id}`}
                className="text-[11px] text-blue-600 underline whitespace-nowrap"
              >
                Open solo
              </OpenSoloLink>
            </summary>
            <div className="border-t px-3 py-3 space-y-3">
              {!detachment.is_dar_enabled && <DarOffNote name={detachment.name} />}
              <DarPageMetaStrip
                workDate={date}
                batchNumber={payroll.batchNumber}
                periodCode={payroll.periodCode}
                cutoffStart={payroll.cutoffStart}
                cutoffEnd={payroll.cutoffEnd}
                clientName={detachment.clients?.name ?? null}
              />
              <DeadlineCountdownBanner
                workDate={date}
                deadlineMinutes={detachment.dar_submit_deadline_minutes}
                dutyWindows={{
                  duty_ds_start: detachment.duty_ds_start, duty_ds_end: detachment.duty_ds_end,
                  duty_ns_start: detachment.duty_ns_start, duty_ns_end: detachment.duty_ns_end,
                }}
                nowMs={nowMs}
              />
              <SupervisorDarScope>
                <DARMobileCards
                  detachmentId={detachment.id}
                  workDate={date}
                  roster={roster}
                  guards={guards as any}
                  detachmentGuards={detachmentGuards as any}
                  leadEmployeeId={leadEmployeeId}
                  deadlineMinutes={detachment.dar_submit_deadline_minutes ?? null}
                  dutyWindows={{
                    duty_ds_start: detachment.duty_ds_start, duty_ds_end: detachment.duty_ds_end,
                    duty_ns_start: detachment.duty_ns_start, duty_ns_end: detachment.duty_ns_end,
                  }}
                  initialSubmittedAt={submittedAt}
                  periodClosed={periodLock !== 'open'}
                  periodLockUnknown={periodLock === 'unknown'}
                  initialNotes={notesByKey}
                  nowMs={nowMs}
                  soundoffByGuard={hintsByDet.get(detachment.id) ?? {}}
                  heldGuards={heldByDet.get(detachment.id)}
                  siteName={detachment.name}
                />
                <SupervisorHandoverPanel
                  key={`${detachment.id}:${date}`}
                  detachmentId={detachment.id}
                  workDate={date}
                  initial={handover}
                />
              </SupervisorDarScope>
              <div className="flex flex-wrap gap-2 text-xs pt-1">
                <a
                  href={`/dashboard/supervisors-portal/daily-reports/${date}/dar/print?det=${detachment.id}`}
                  target="_blank"
                  rel="noreferrer"
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-zinc-200 bg-white hover:bg-zinc-50 text-zinc-700 ${TAP_ALWAYS}`}
                >
                  Forecast PDF
                </a>
                <a
                  href={`/dashboard/supervisors-portal/daily-reports/${date}/dar/print?det=${detachment.id}&sheet=physical`}
                  target="_blank"
                  rel="noreferrer"
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-amber-200 bg-amber-50 hover:bg-amber-100 text-amber-900 ${TAP_ALWAYS}`}
                >
                  Physical sheet
                </a>
              </div>
            </div>
          </details>
        )
      })}

      <div className="text-xs text-zinc-500 pt-2 border-t">
        Changes save automatically per detachment, and each detachment is
        submitted on its own. Tap "Open solo" to focus on one detachment.
      </div>
    </div>
  )
}
