import { Suspense } from 'react'
import { redirect } from 'next/navigation'
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import RosterTable from './RosterTable'
import type { GuardRow } from './types'
import type { ManpowerMatrixData } from './ManpowerMatrix'
import { buildRosterMatrix, type RosterPoolInput } from './build-matrix'
import { Skeleton } from '@/components/ui/skeleton'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { ageOnDate } from '@/lib/screening/age'
import { isArrivalSoundoffGloballyEnabled } from '@/lib/deployment-soundoff/enabled'
import { getArrivalObligations } from '@/lib/deployment-soundoff/read'
import type { ArrivalStatus } from '@/lib/deployment-soundoff/arrival-status'
import { ON_DUTY_SET, OUT_TEMP_SET } from './constants'
import { EMPLOYEE_OUT_GUARD_TRACKER_STATUSES, EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { createAdminClient } from '@/lib/supabase/admin'
import { formatShortDate, formatTenureWithDate, resolveDetachmentSince, formatOffenseLine, selectTopOffenses, countWarnings, type DetMovement, type OffenseRow } from '@/lib/supervisors-portal/service-record'
import { formatTenure } from '@/lib/tenure'
import { selectInChunks, selectAllInChunks } from '@/lib/supabase/chunked-in'
import type { IdofEntry } from '@/types/master-lists'
import { resolvePools, poolVisibility, type Pool } from '@/lib/detachments/pools'
import { loadPermanentCoverage } from '@/lib/idof/permanent-coverage'
import type { SavedCountStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { staffCounts, type StaffRow } from '@/lib/staffing/on-duty'
import { loadOverdueGuardIds, loadMainOfficeId, OVERDUE_RELEVANT_STATUSES } from '@/lib/staffing/on-duty-loaders'
import { resolveRosterScope } from '@/lib/supervisors-portal/scope'
import { getDoc201TypeMap, getDoc201Records } from '@/lib/doc201/read'
import { summarizeChipCounts, DOC201_DOC_KEYS, type Doc201ChipCounts } from '@/lib/doc201/expiry'
import { buildDoc201Slots, type Doc201Slots } from './doc201-slots'
import { loadLicenceFlags } from '@/lib/doc201/licence-posting-flags'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import { PORTAL_BASE, portalScopeHref } from '@/components/nav/portal-nav-config'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { canFileRosterMovements } from '@/lib/supervisors-portal/can-file-roster-movements'

export const metadata = { title: 'Roster' }


export const dynamic = 'force-dynamic'

type DetInfo = { id: string; name: string; reliever_ratio: string | null; allows_consecutive_do: boolean | null; parent_detachment_id: string | null }

export default async function RosterPage({
  searchParams,
}: {
  searchParams: Promise<{ det?: string; dets?: string; sup?: string; view?: string; client?: string; req?: string }>
}) {
  const { det, dets, sup, view, client, req } = await searchParams

  // Old notification emails deep-link roster?req=<id>; requests now live on the
  // Movements & Requests tab.
  if (req) {
    redirect(portalScopeHref(
      `${PORTAL_BASE}/movements-requests`,
      { det, dets, sup, view, client },
      { req },
    ))
  }

  const access = await requireSupervisorOrAdminPage()
  const scope = resolveRosterScope({ det, dets, sup, view, client }, access)
  if (!scope.ok) return <EmptyState title={scope.title} body={scope.body} />
  const { scopeIds, combinedMode, supervisorName, effectiveIsAdmin, viewerAccessibleIds } = scope
  // An admin filing a movement here applies it at once, so the inner gate asks for Deployment edit: RosterContent hides
  // the controls from an admin who lacks it. It resolves that itself (in parallel with its row loads, behind this
  // Suspense boundary) so the skeleton flushes without awaiting getAdminAccess. Keyed on the real viewer
  // (access.isAdmin), not effectiveIsAdmin: an admin previewing a supervisor's roster is still gated as an admin on the
  // server. Supervisors are unaffected.
  const showBubblePicker = scope.showBubblePicker
  const pickerDetachments = scope.pickerDetachments
  const pickerSelectedIds = scope.pickerSelectedIds

  return (
    <Suspense fallback={<RosterSkeleton />}>
      <RosterContent
        scopeIds={scopeIds}
        combinedMode={combinedMode}
        supervisorName={supervisorName}
        effectiveIsAdmin={effectiveIsAdmin}
        viewerIsAdmin={access.isAdmin}
        userId={access.userId}
        viewerAccessibleIds={viewerAccessibleIds}
        det={det ?? null}
        bubblePickerDetachments={pickerDetachments}
        bubblePickerSelected={pickerSelectedIds}
      />
    </Suspense>
  )
}

async function RosterContent({
  scopeIds, combinedMode, supervisorName, effectiveIsAdmin, viewerIsAdmin, userId, viewerAccessibleIds, det,
  bubblePickerDetachments, bubblePickerSelected,
}: {
  scopeIds: string[]
  combinedMode: boolean
  supervisorName: string | null
  effectiveIsAdmin: boolean
  /** The real viewer (access.isAdmin), not the ?view= preview: drives the Deployment-edit gate on movement controls. */
  viewerIsAdmin: boolean
  /** The signed-in viewer (server-resolved): the back-to-duty form's upload id. */
  userId: string
  /** Spec §8: everything the viewer reaches (null = admin). Plain strings across the RSC boundary. */
  viewerAccessibleIds: string[] | null
  det: string | null
  bubblePickerDetachments: { id: string; name: string }[]
  bubblePickerSelected: string[]
}) {
  const supabase = await createClient()

  // Load detachment metadata for the scope
  const { data: detsData } = await (supabase as any)
    .from('detachments').select('id, name, reliever_ratio, allows_consecutive_do, parent_detachment_id').in('id', scopeIds)
  const dets: DetInfo[] = (detsData ?? []) as DetInfo[]
  if (dets.length === 0) {
    return <EmptyState title="Detachment not found" body="" />
  }
  const detsMap = new Map<string, DetInfo>(dets.map((d) => [d.id, d]))
  const detNames = scopeIds.map((id) => detsMap.get(id)?.name ?? '').filter(Boolean).sort((a, b) => a.localeCompare(b))

  const today = getRequestTodayPHT()
  const dow = new Date(today + 'T12:00:00Z').getUTCDay()
  const DS_DOW_KEYS = ['sun_ds_count', 'mon_ds_count', 'tue_ds_count', 'wed_ds_count', 'thu_ds_count', 'fri_ds_count', 'sat_ds_count'] as const
  const NS_DOW_KEYS = ['sun_ns_count', 'mon_ns_count', 'tue_ns_count', 'wed_ns_count', 'thu_ns_count', 'fri_ns_count', 'sat_ns_count'] as const
  const dsDowKey = DS_DOW_KEYS[dow]
  const nsDowKey = NS_DOW_KEYS[dow]

  type EmpRow = {
    id: string; full_name: string | null; guard_code: string | null; position: string | null; status: string
    employee_type: string
    contact_number: string | null
    city: string | null
    height_feet: number | null; height_inches: number | null
    birth_date: string | null
    educational_attainment: string | null
    remarks: string | null
    remarks_updated_at: string | null
    detachment_id: string
    awol_notice_sequence: number | null
    start_date: string | null
  }

  // Supporting queries: filter via employees!inner(detachment_id).in(scopeIds)
  // wide-scope-ok: supervisor-portal scope, max 26 detachments
  const byScope = (q: any) => q.in('employees.detachment_id', scopeIds)

  // Single parallel batch: all 10 queries run together. Wave-2 tables
  // filter via employees!inner(detachment_id), which only needs scopeIds
  // (known upfront), so they don't have to wait for the employees roster
  // query to resolve. Net: one round-trip instead of two.
  const rpcAdmin = createAdminClient()

  const [
    { data: empData },
    { data: detSupRows },
    terminalByEpisodeRes,
    { data: idofRows },
    { data: augIdofRows },
    { data: mvRows },
    { data: leavesData },
    { data: dtrToday, error: dtrTodayError },
    { data: thirdDay },
    { data: btd },
    { data: overdueRows },
    { data: borrowedLoanRows },
    { data: borrowedOutRows },
    { data: statusAuditRows },
    adminAccess,
  ] = await Promise.all([
    fetchAllRows<EmpRow>(() => (supabase as any)
      .from('employees')
      // The eleven PII columns this row renders are closed to every signed-in
      // user by the employees column grant; they are merged back in below from a
      // single service-role read, so this query — and the RLS on everything it
      // touches — is unchanged.
      .select('id, full_name, guard_code, position, status, employee_type, detachment_id, awol_notice_sequence, start_date')
      // Supervisors + SAs assigned to the detachment ARE part of the
      // manpower roster — they're guards with higher rank, count as on-duty
      // manpower, and file their own DTR (owner decision 2026-06-10). The
      // per-row position column differentiates them.
      //
      // Paginated via fetchAllRows so large detachments never truncate at
      // PostgREST's 1000-row cap (Bug ①). A detachment can accumulate 1,400+
      // employee rows once terminal guards (resigned/dismissed/…) pile up via
      // uncleared detachment_id; truncating the first 1000 alphabetically used
      // to drop on-duty guards from the count, undercounting manpower. We keep
      // ALL statuses here (no active-status filter) so the default-collapsed
      // "Permanent Out Guards" section still renders — clearing the stale
      // detachment_id off terminal employees is a separate data fix (Bug ③).
      // Terminal employees whose detachment_id has already been cleared are
      // re-attached via the get_terminal_employees_by_last_detachment RPC merge
      // below, so the "Permanent Out Guards" section retains its full history.
      .in('employee_type', ['guard', 'supervisor', 'sa'])
      // wide-scope-ok: supervisor-portal scope, max 26 detachments
      .in('detachment_id', scopeIds)
      .order('full_name')
    ).then((rows) => ({ data: rows })),
    (supabase as any)
      .from('detachment_supervisors')
      .select('employee_id, position, employees!inner(employee_type)')
      // wide-scope-ok: supervisor-portal scope, max 26 detachments
      .in('detachment_id', scopeIds),
    // Paginated like the emps query above: PostgREST caps set-returning RPC
    // results at 1000 rows too, and a scope's terminal-by-last-episode set can
    // exceed it (UP-Ayala alone is 1,200+ post-null). The RPC's ORDER BY
    // full_name keeps .range() paging stable.
    // Called as the SERVICE ROLE. The RPC is SECURITY INVOKER and used to
    // return ten columns the employees column grant now closes, so it was
    // trimmed to the granted set and its EXECUTE revoked from authenticated —
    // deliberately not made DEFINER, because p_detachment_ids is caller-supplied
    // and it does not check that the caller supervises them. The scoping stays
    // here, in scopeIds, which requireSupervisorOrAdminPage() derived.
    fetchAllRows<any>(() => (rpcAdmin as any)
      .rpc('get_terminal_employees_by_last_detachment', { p_detachment_ids: scopeIds })
    ).then((rows) => ({ data: rows })),
    (supabase as any)
      .from('idof_entries')
      .select('*')
      // wide-scope-ok: supervisor-portal scope, max 26 detachments
      .in('detachment_id', scopeIds)
      .eq('post_type', 'permanent'),
    (supabase as any)
      .from('idof_entries')
      .select('*')
      // wide-scope-ok: supervisor-portal scope, max 26 detachments
      .in('detachment_id', scopeIds)
      .eq('post_type', 'temporary'),
    byScope((supabase as any)
      .from('guard_movement_reports')
      // Disambiguate the employees embed: guard_movement_reports has 4 FKs to
      // employees (guard_id, ao_sic_id, rbtd_*_person_id), so a bare
      // `employees!inner(...)` throws PGRST201 and silently returns null (this
      // broke when the RBTD/AO person FKs were added). Pin it to guard_id so the
      // scope filter + the flagged-set derivation actually see the rows.
      .select('guard_id, movement_type, effective_date, expected_return, notes, review_status, created_at, prior_status, detachment_id, prior_detachment_id, employees!guard_id!inner(detachment_id)')
      .order('created_at', { ascending: false })),
    byScope((supabase as any)
      .from('leave_applications')
      .select('guard_id, leave_type, leave_start, leave_end, reason, review_status, employees!inner(detachment_id)')
      .lte('leave_start', today)
      .gte('leave_end', today)
      .order('created_at', { ascending: false })),
    // Today's time-record STATUS of the home roster. dtr_entries is row-scoped by the site that filed the record, so a borrowed / relieved
    // guard's record at another site is invisible here; roster_dtr_today (DEFINER, scope-intersected, status only) keeps the "has a record
    // elsewhere today" signal without exposing the other site's row, site or times.
    (supabase as any).rpc('roster_dtr_today', { p_detachment_ids: scopeIds }),
    byScope((supabase as any)
      .from('leave_3rd_day_status')
      .select('guard_id, review_status, report_date, created_at, employees!inner(detachment_id)')
      .order('created_at', { ascending: false })),
    byScope((supabase as any)
      .from('back_to_duty_requests')
      .select('guard_id, review_status, return_date, created_at, employees!inner(detachment_id)')
      .order('created_at', { ascending: false })),
    // Overdue movements — drives the AWOL Unverified auto-derivation. A
    // guard whose stored status is a leave (SL/EL/VL/ML/PL/201/TL/Educ/
    // under_investigation) AND whose `expected_return < today` AND
    // who has no subsequent closing movement appears here. The roster maps
    // their effective status to `awol_unverified` and surfaces the source
    // leave type in the pill ("AWOL Unverified – From Sick Leave").
    // NOTE: confirmed borrowed loans are review_status='borrowed' (not
    // 'acknowledged'), so they do NOT flow through v_overdue_movements — an
    // overdue loan is owned by the Borrowed tab's Overdue filter + the nightly
    // cron_return_due_borrowed auto-return, by design.
    (supabase as any)
      .from('v_overdue_movements')
      .select('guard_id, movement_type, expected_return, detachment_id')
      // wide-scope-ok: supervisor-portal scope, max 26 detachments
      .in('detachment_id', scopeIds),
    // Active borrowed loans — for guards now assigned to this detachment as
    // borrowed-in (status='borrowed', detachment_id in scopeIds), look up the
    // home detachment name via the active loan row. prior_detachment_id is the
    // home. Scoped via the employees!guard_id!inner join (same pattern as mvRows
    // above) so only guards under the supervisor's detachment scope are returned.
    // Keyed by guard_id → home detachment name for the "Borrowed from X" chip.
    byScope((supabase as any)
      .from('guard_movement_reports')
      .select('guard_id, prior_detachment_id, detachments!prior_detachment_id(name), employees!guard_id!inner(detachment_id)')
      .eq('movement_type', 'on_duty_borrowed')
      .eq('review_status', 'borrowed')
      .is('returned_at', null)),
    // Active borrowed-OUT loans — the mirror of the query above. Guards whose
    // HOME detachment is in scope (prior_detachment_id ∈ scopeIds) but who were
    // lent to another detachment: on confirm their employees.detachment_id moved
    // to the borrowing detachment, so they dropped off the `emps` roster query
    // and would silently vanish from the home roster. We re-inject them below as
    // synthetic rows tagged "Borrowed out → {borrowing}". NOT scoped via the
    // employees!guard_id join (their current detachment_id is the borrowing det,
    // out of scope) — we scope by prior_detachment_id directly. borrowed_to is
    // where they're working now; the embedded guard carries their profile fields.
    (supabase as any)
      .from('guard_movement_reports')
      .select('guard_id, prior_detachment_id, effective_date, expected_return, notes, created_at, to_det:detachments!borrowed_to_detachment_id(name), guard:employees!guard_id(id, full_name, guard_code, position, status, employee_type, detachment_id, awol_notice_sequence, start_date)')
      .eq('movement_type', 'on_duty_borrowed')
      .eq('review_status', 'borrowed')
      .is('returned_at', null)
      // wide-scope-ok: supervisor-portal scope, max 26 detachments
      .in('prior_detachment_id', scopeIds)
      .order('created_at', { ascending: false }),
    // "Out since" — latest employees_status_audit change landing on an out
    // status, scoped to the roster via the employees FK embed (single FK →
    // no disambiguation), bounded to the 13 out-statuses. Drives the "Out since
    // · Nd" indicator on Out-Guards rows, esp. status-only out guards (e.g.
    // awol_notice_sent) with no movement record and therefore no Period to show.
    // Ordered DESC + limited to 2000: we only need the FIRST (latest) matching
    // row per guard (resolved in JS below), so the newest rows are exactly the
    // ones that matter and the cap drops only stale history. If a guard's latest
    // out-change still falls beyond the cap (would take a huge combined scope
    // with heavy churn), out_since is simply absent → the cell renders "—"
    // gracefully. Single batched query (no extra round-trip) keeps the heavy
    // roster page fast.
    byScope((supabase as any)
      .from('employees_status_audit')
      .select('employee_id, new_status, changed_at, employees!inner(detachment_id)')
      .in('new_status', [...EMPLOYEE_OUT_GUARD_TRACKER_STATUSES])
      .order('changed_at', { ascending: false })
      .limit(2000)),
    // Request-cached, so this adds no query; it just runs alongside the row loads instead of before the skeleton.
    viewerIsAdmin ? getAdminAccess() : Promise.resolve(null),
  ])
  // A failed status RPC (or one not deployed yet) must not read as "no time record today" for every guard: fail to the error boundary.
  if (dtrTodayError) throw new Error('roster_dtr_today failed')
  const canFileMovements = canFileRosterMovements(viewerIsAdmin, adminAccess)

  const emps: EmpRow[] = (empData ?? []) as EmpRow[]

  // Terminal employees whose employees.detachment_id has been cleared (Bug ③
  // Option-2) are re-attached via their latest CLOSED episode's detachment so
  // the "Permanent Out Guards" section keeps its history. Pre-null this RPC
  // returns only already-cleared rows (no overlap with `emps`, which requires
  // detachment_id IN scope); post-null it returns the whole terminal set.
  const terminalByEpisodeData = (terminalByEpisodeRes as { data: any[] | null }).data
  const seenIds = new Set(emps.map((e) => e.id))
  for (const t of ((terminalByEpisodeData ?? []) as any[])) {
    if (seenIds.has(t.id)) continue
    emps.push({ ...t, detachment_id: t.effective_detachment_id } as EmpRow)
  }
  emps.sort((a, b) => (a.full_name ?? '').localeCompare(b.full_name ?? ''))

  // ── PR3: offense / warning counts from employee_offenses ─────────────────
  // Run AFTER emps is fully materialised (including terminal re-attach) so we
  // have the complete guard-ID list. employee_offenses has no detachment_id —
  // offenses follow the person, not the posting — so we filter only by employee_id.
  // Uses selectInChunks (50 per chunk) to avoid URL-length truncation (CLAUDE.md).
  const empIds = emps.map((e) => e.id)

  // ONE service-role read for every closed column this page renders, covering
  // the roster and the borrowed-out riders alike. It runs after the scope-bound
  // queries above, so it can only ever be asked about guards this supervisor was
  // already allowed to see. street/barangay/province are deliberately absent —
  // the roster shows CITY only (owner decision 2026-09-08) — and birth_date is
  // read only to derive `age` here, so it never reaches the browser.
  const piiById = await loadEmployeePii(
    [
      ...empIds,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ...((borrowedOutRows ?? []) as any[]).map((r) => r.guard?.id as string | null),
    ],
    ['contact_number', 'city', 'height_feet', 'height_inches', 'birth_date',
      'educational_attainment', 'remarks', 'remarks_updated_at'],
    'requireSupervisorOrAdminPage() + the detachment scope every query above is bound to',
  )
  for (const e of emps) Object.assign(e, piiById.get(e.id) ?? {})
  const offenseRows = await selectInChunks(
    empIds,
    (chunk) =>
      (supabase as any)
        .from('employee_offenses')
        .select('employee_id, kind, deviation, date_reported')
        .in('employee_id', chunk),
  )

  const offensesByGuard = new Map<string, { label: string; dateLabel: string | null }[]>()
  const warningCountByGuard = new Map<string, number>()

  // Group rows per guard, then apply the shared helpers per guard. Equivalent
  // to the previous global-sort-then-bucket implementation: the comparator is
  // guard-agnostic (only date_reported) and Array.prototype.sort is stable, so
  // each guard's rows keep the same relative order whether sorted globally or
  // in isolation — per-guard application produces the exact same output.
  const offenseRowsByGuard = new Map<string, OffenseRow[]>()
  for (const r of (offenseRows as any[])) {
    const key = r.employee_id as string
    if (!offenseRowsByGuard.has(key)) offenseRowsByGuard.set(key, [])
    offenseRowsByGuard.get(key)!.push(r)
  }
  for (const [key, rows] of offenseRowsByGuard) {
    offensesByGuard.set(key, selectTopOffenses(rows))
    warningCountByGuard.set(key, countWarnings(rows))
  }

  // Arrival Sound-off obligations (PR5b). Kill-switch off ⇒ skip the query
  // entirely and leave the map empty, so the roster is byte-for-byte unchanged.
  // Scope is exactly the supervisor's resolved `scopeIds` (already intersected
  // with their accessible detachments) — never widened. When a guard has
  // multiple obligations, the OPEN one wins over a confirmed one so the pill
  // nudges action; within open, overdue > pending; within confirmed, the
  // most-recent (latest effectiveDate) wins.
  type ArrivalEntry = {
    movementId: string
    status: ArrivalStatus
    effectiveDate: string
  }
  const arrivalByGuard = new Map<string, ArrivalEntry>()
  // The reader throws on a failed read. The arrival cell is advisory: keep the roster up, leave the map empty and say so
  // above the table (a missing pill alone would read as "nothing to confirm").
  let arrivalReadFailed = false
  if (isArrivalSoundoffGloballyEnabled()) {
    // Intentionally unpaginated — every obligation is keyed into a per-guard
    // map below, so the roster needs ALL rows in scope (not a page of them).
    let arrivalRows: Awaited<ReturnType<typeof getArrivalObligations>>['rows'] = []
    try {
      ;({ rows: arrivalRows } = await getArrivalObligations({
        detachmentIds: scopeIds,
      }))
    } catch (e) {
      console.error('[supervisor-roster] arrival read failed', e)
      arrivalReadFailed = true
    }
    // Higher rank = more important to surface. Open beats confirmed; within
    // open, overdue beats pending.
    const rank = (s: ArrivalStatus): number =>
      s.state === 'overdue' ? 3 : s.state === 'pending' ? 2 : 1
    for (const r of arrivalRows) {
      const prev = arrivalByGuard.get(r.guardId)
      const candidate: ArrivalEntry = {
        movementId: r.movementId,
        status: r.status,
        effectiveDate: r.effectiveDate,
      }
      if (!prev) {
        arrivalByGuard.set(r.guardId, candidate)
        continue
      }
      const pr = rank(prev.status)
      const cr = rank(candidate.status)
      if (cr > pr) {
        arrivalByGuard.set(r.guardId, candidate)
      } else if (cr === pr && candidate.effectiveDate > prev.effectiveDate) {
        // Same precedence tier → prefer the most-recent obligation.
        arrivalByGuard.set(r.guardId, candidate)
      }
    }
  }

  // 201-file expiry chip (PR2): one batched records lookup for the page's
  // guards — no N+1 (getDoc201Records chunks the `.in()` internally). Guards
  // with only ok/absent docs are absent from the map. Progressive
  // enhancement — a failed lookup must never take the roster down.
  //
  // Terminal-status guards (EMPLOYEE_INACTIVE_STATUSES) are excluded here even
  // though they're included in `empIds` (the roster renders a "Permanent Out
  // Guards" section from the full id list). Both the 201 Files tab and the nav
  // badge exclude terminal guards at read time, so a chip on a terminal guard's
  // row here would deep-link into a tab where that guard is invisible.
  const activeEmpIdsForDoc201 = emps
    .filter((e) => !(EMPLOYEE_INACTIVE_STATUSES as readonly string[]).includes(e.status))
    .map((e) => e.id)
  const doc201ByGuard = new Map<string, Doc201ChipCounts>()
  const doc201SlotsByGuard = new Map<string, Doc201Slots>()
  // Guards the 201 lookup actually covered — i.e. it ran to completion and
  // this guard was in the queried set. Populated ONLY on the success path
  // below (never on the early-exit or the catch): a guard absent from
  // `doc201SlotsByGuard` because they have zero records is a real "nothing on
  // file" (all documents missing); a guard absent because the lookup itself failed
  // or was skipped is NOT — defaulting the whole roster to "all documents missing"
  // off a transient query failure would be worse than showing nothing.
  const doc201ScopeIds = new Set<string>()
  try {
    const doc201TypeMap = await getDoc201TypeMap(supabase)
    if (doc201TypeMap.size > 0 && activeEmpIdsForDoc201.length > 0) {
      const doc201Records = await getDoc201Records(supabase, activeEmpIdsForDoc201, doc201TypeMap)
      // Renewal already submitted + awaiting admin review is "not chased" —
      // excluded from the chip counts below. buildDoc201Slots is handed ALL
      // records (not chaseRecords): it derives expired/expiring/ok/
      // soonestDays from the non-pending subset internally, but `missing`
      // from every record — a doc with a pending renewal IS on file, so it
      // must never be reported as "no record on file" just because the
      // renewal submission excluded it from the chase set — and collects the
      // pending doc keys themselves into `pending`.
      const chaseRecords = doc201Records.filter((r) => !r.pendingRenewalId)
      const counts = summarizeChipCounts(chaseRecords, today)
      for (const [id, c] of counts) doc201ByGuard.set(id, c)
      for (const [id, s] of buildDoc201Slots(doc201Records, today)) doc201SlotsByGuard.set(id, s)
      for (const id of activeEmpIdsForDoc201) doc201ScopeIds.add(id)
    }
  } catch {
    // Rows render without chips. doc201ScopeIds stays empty, so
    // doc201DefaultMissing falls back to [] for every guard.
  }
  // Fallback for guards in scope but absent from doc201SlotsByGuard (zero
  // records of any of the 5 types) — terminal-status guards (never in scope)
  // and any guard on a failed/skipped lookup (doc201ScopeIds empty) get [].
  const doc201DefaultMissing = (id: string) =>
    doc201ScopeIds.has(id) ? [...DOC201_DOC_KEYS] : []

  // Build per-guard lookup maps
  const supRoleByEmp = new Map<string, string>()
  for (const r of (detSupRows ?? []) as any[]) {
    const emp = r.employees
    if (!emp) continue
    const label = emp.employee_type === 'sa' ? 'Security Assistant' : 'Supervisor'
    supRoleByEmp.set(r.employee_id, label)
  }

  // Build Maps from per-guard queries
  const latestMovementByGuard = new Map<string, any>()
  for (const r of (mvRows ?? []) as any[]) {
    if (!latestMovementByGuard.has(r.guard_id)) latestMovementByGuard.set(r.guard_id, r)
  }

  // R10: guards with an open flagged movement get a red ⚑ on the roster.
  const flaggedGuardIds = new Set<string>(
    ((mvRows ?? []) as any[]).filter((r) => r.review_status === 'flagged').map((r) => r.guard_id).filter(Boolean),
  )

  // Safety net (status-vs-movement drift). For each guard, the LATEST
  // movement that ACTUALLY changed employees.status. mvRows is ordered
  // created_at DESC, so the first qualifying row per guard is the latest. We
  // compare this against the guard's actual employees.status below: if the
  // latest such movement implies the guard is OUT (a leave / suspension /
  // under-investigation type that covers today) yet they're still counted On
  // Duty, the status flip silently failed — the class of bug the dropped
  // enforce_admin_movement_acked trigger caused. We FLAG it (never silently
  // recount) so an admin can refile / re-acknowledge to correct it.
  //
  // The "applied" review_statuses are the ones that write employees.status:
  //   - acknowledged → leaves / AWOL / resignation / suspension / etc.
  //   - deployed     → assignment_order (admin AO returns are ALWAYS 'deployed',
  //                    never 'acknowledged')
  //   - borrowed     → on_duty_borrowed
  // Only filtering to 'acknowledged' made an AO return invisible here, so a
  // guard who returned from leave via a (deployed) AO kept showing the stale
  // leave as their latest status movement → a false "Active leave on file"
  // flag. Including deployed/borrowed lets the actual return (movement_type
  // assignment_order / on_duty_borrowed ∈ ON_DUTY_SET) win and clear the flag.
  const APPLIED_STATUS_REVIEW = new Set(['acknowledged', 'deployed', 'borrowed'])
  const latestStatusMvByGuard = new Map<string, { movement_type: string; effective_date: string | null; expected_return: string | null }>()
  for (const r of (mvRows ?? []) as any[]) {
    if (!APPLIED_STATUS_REVIEW.has(r.review_status)) continue
    if (r.movement_type === 'request_back_to_duty') continue // no employees.status effect
    if (!r.guard_id || latestStatusMvByGuard.has(r.guard_id)) continue
    latestStatusMvByGuard.set(r.guard_id, {
      movement_type: r.movement_type,
      effective_date: r.effective_date ?? null,
      expected_return: r.expected_return ?? null,
    })
  }
  // Returns the active OUT movement_type when a guard counted On Duty actually
  // has an unapplied out-movement covering today; otherwise null.
  function leaveStatusMismatchFor(empId: string, effStatus: string | null, storedStatus: string): { movementType: string } | null {
    if (!ON_DUTY_SET.has(effStatus ?? storedStatus)) return null // only meaningful for On-Duty-counted guards
    const m = latestStatusMvByGuard.get(empId)
    if (!m || !OUT_TEMP_SET.has(m.movement_type)) return null     // latest status movement isn't an "out" one
    if (m.effective_date && m.effective_date > today) return null // future-dated → not active yet
    if (m.expected_return && m.expected_return < today) return null // window ended → handed off to awol_unverified effectiveStatus
    return { movementType: m.movement_type }
  }

  const activeLeaveByGuard = new Map<string, any>()
  for (const l of (leavesData ?? []) as any[]) {
    if (!activeLeaveByGuard.has(l.guard_id)) activeLeaveByGuard.set(l.guard_id, l)
  }

  const dtrByGuard = new Map<string, string>()
  for (const r of (dtrToday ?? []) as any[]) dtrByGuard.set(r.guard_id, r.status)

  const thirdDayByGuard = new Map<string, string>()
  const thirdDayDateByGuard = new Map<string, string>()
  for (const r of (thirdDay ?? []) as any[]) {
    if (!thirdDayByGuard.has(r.guard_id)) {
      thirdDayByGuard.set(r.guard_id, r.review_status)
      thirdDayDateByGuard.set(r.guard_id, r.report_date ?? r.created_at?.slice(0,10) ?? '')
    }
  }

  const btdByGuard = new Map<string, string>()
  for (const r of (btd ?? []) as any[]) if (!btdByGuard.has(r.guard_id)) btdByGuard.set(r.guard_id, r.review_status)

  // Overdue leave map — drives AWOL Unverified auto-derivation. Per the
  // `v_overdue_movements` view, a row here means: the guard has an
  // acknowledged leave-type movement whose expected_return has passed and
  // hasn't been closed by a later return movement. We surface them as
  // "AWOL Unverified – From <leave type>" on the roster. The view already
  // filters to leave-type movements (SL/EL/VL/ML/PL/201/TL/Educ/UI),
  // so we trust its movement_type column verbatim as the source label.
  const overdueByGuard = new Map<string, string>()  // guardId → source movement_type
  for (const r of (overdueRows ?? []) as { guard_id: string | null; movement_type: string | null }[]) {
    if (r.guard_id && r.movement_type && !overdueByGuard.has(r.guard_id)) {
      overdueByGuard.set(r.guard_id, r.movement_type)
    }
  }

  // "Out since" map — for each guard, the latest status-audit change (DESC) whose
  // new_status equals their CURRENT employees.status. We compare per-guard against
  // the live status (not just "any out change") so a guard who churned between out
  // statuses shows the date they entered their CURRENT one. changed_at is a UTC
  // timestamptz → shift +8h to land on the PHT calendar day before slicing.
  const statusById = new Map<string, string>(emps.map((e) => [e.id, e.status]))
  const outSinceByGuard = new Map<string, string>()
  for (const r of (statusAuditRows ?? []) as { employee_id: string | null; new_status: string | null; changed_at: string | null }[]) {
    if (!r.employee_id || !r.changed_at) continue
    if (outSinceByGuard.has(r.employee_id)) continue // DESC → first seen is latest
    if (r.new_status !== statusById.get(r.employee_id)) continue
    const phtDate = new Date(new Date(r.changed_at).getTime() + 8 * 3_600_000)
      .toISOString().slice(0, 10)
    outSinceByGuard.set(r.employee_id, phtDate)
  }

  // Borrowed-from name map — used by the "Borrowed from {home}" chip on the
  // borrowing detachment's roster. Each row is an active loan (review_status=
  // 'borrowed', returned_at IS NULL) whose guard is currently in scopeIds.
  const borrowedFromNameByGuard = new Map<string, string>()  // guardId → home detachment name
  for (const r of (borrowedLoanRows ?? []) as { guard_id: string | null; detachments: { name: string | null } | null }[]) {
    if (r.guard_id && r.detachments?.name) {
      borrowedFromNameByGuard.set(r.guard_id, r.detachments.name)
    }
  }

  // Service Record: detachment-since per guard. Gather each guard's movements
  // as DetMovement[] (using the top-level detachment_id / prior_detachment_id
  // columns added to the mvRows select above), then call resolveDetachmentSince
  // against the guard's current detachment_id and start_date.
  const detachmentSinceByGuard = new Map<string, { since: string | null; estimated: boolean }>()
  const mvsByGuard = new Map<string, DetMovement[]>()
  for (const r of (mvRows ?? []) as any[]) {
    if (!r.guard_id) continue
    if (!mvsByGuard.has(r.guard_id)) mvsByGuard.set(r.guard_id, [])
    mvsByGuard.get(r.guard_id)!.push({
      detachmentId: r.detachment_id ?? null,
      priorDetachmentId: r.prior_detachment_id ?? null,
      effectiveDate: r.effective_date ?? null,
      reviewStatus: r.review_status ?? '',
    })
  }
  for (const e of emps) {
    const mvs = mvsByGuard.get(e.id) ?? []
    detachmentSinceByGuard.set(e.id, resolveDetachmentSince(mvs, e.detachment_id, e.start_date))
  }

  // On the PHT day — the host-zone (UTC) date turned the age over 8h late.
  function ageFromBirth(birth: string | null): number | null {
    return ageOnDate(birth, getRequestTodayPHT())
  }
  function heightLabel(feet: number | null, inches: number | null): string | null {
    if (feet == null && inches == null) return null
    return `${feet ?? 0}' ${inches ?? 0}"`
  }
  // City only. The street, barangay and province are no longer read at all —
  // a supervisor gets where the guard travels from, not their doorstep.
  function residenceLabel(e: EmpRow): string | null {
    return e.city || null
  }
  function parseContactNumbers(s: string | null): string[] {
    if (!s) return []
    return s.split(/[\/,;|]|\s{2,}/).map((x) => x.trim()).filter(Boolean)
  }

  const guards: GuardRow[] = emps.map((e) => {
    const leave = activeLeaveByGuard.get(e.id)
    const latestMv = latestMovementByGuard.get(e.id)
    const dtrStatus = dtrByGuard.get(e.id)
    let derivedStatus: GuardRow['derivedStatus'] = 'active'
    if (leave) derivedStatus = 'on_leave'
    else if (dtrStatus === 'day_off') derivedStatus = 'day_off'
    else if (dtrStatus === 'present') derivedStatus = 'present'
    else if (dtrStatus === 'absent') derivedStatus = 'absent'

    const roleLabel = supRoleByEmp.get(e.id) ?? null
    const startDate = leave?.leave_start ?? latestMv?.effective_date ?? null
    const endDate   = leave?.leave_end   ?? latestMv?.expected_return ?? null
    const reason    = leave?.reason      ?? latestMv?.notes ?? null

    // Effective-status override. The view returns one row per overdue leave;
    // if this guard appears, their stored leave status hasn't been "closed"
    // by a later movement, so they're effectively AWOL Unverified now.
    // Suspended / under_investigation guards can also age into here via the
    // same view — we still flip them to awol_unverified because that's the
    // explicit ops definition ("guard never returned when they should have").
    const overdueSource = overdueByGuard.get(e.id) ?? null
    const effectiveStatus = overdueSource ? 'awol_unverified' : null
    // For guards already swept (employees.status = 'awol_unverified'), they no
    // longer appear in v_overdue_movements (the sweep closed them). Fall back to
    // the prior_status on their latest awol_unverified movement so the "From
    // Sick Leave" chip still renders consistently for all AWOL Unverified guards.
    const effectiveSourceLeaveType = overdueSource
      ?? (e.status === 'awol_unverified' && latestMv?.movement_type === 'awol_unverified'
          ? (latestMv?.prior_status ?? null)
          : null)

    return {
      id: e.id,
      fullName: e.full_name ?? '(unnamed)',
      guardCode: e.guard_code,
      position: e.position,
      roleLabel,
      status: e.status,
      effectiveStatus,
      effectiveSourceLeaveType,
      derivedStatus,
      leaveType: leave?.leave_type ?? null,
      leaveStart: leave?.leave_start ?? null,
      leaveEnd: leave?.leave_end ?? null,
      latest3rdDayStatus: thirdDayByGuard.get(e.id) ?? null,
      latest3rdDayDate: thirdDayDateByGuard.get(e.id) ?? null,
      latestBackToDutyStatus: btdByGuard.get(e.id) ?? null,
      contactNumber: e.contact_number,
      contactNumbers: parseContactNumbers(e.contact_number),
      city: e.city,
      residence: residenceLabel(e),
      height: heightLabel(e.height_feet, e.height_inches),
      age: ageFromBirth(e.birth_date),
      education: e.educational_attainment,
      startDate,
      endDate,
      reason,
      remarks: e.remarks,
      remarksUpdatedAt: e.remarks_updated_at ?? null,
      detachmentId: e.detachment_id,
      detachmentName: detsMap.get(e.detachment_id)?.name ?? null,
      hasFlaggedMovement: flaggedGuardIds.has(e.id),
      doc201: doc201ByGuard.get(e.id) ?? null,
      doc201Expired: doc201SlotsByGuard.get(e.id)?.expired ?? [],
      doc201Expiring: doc201SlotsByGuard.get(e.id)?.expiring ?? [],
      doc201Ok: doc201SlotsByGuard.get(e.id)?.ok ?? [],
      doc201Missing: doc201SlotsByGuard.get(e.id)?.missing ?? doc201DefaultMissing(e.id),
      doc201SoonestDays: doc201SlotsByGuard.get(e.id)?.soonestDays ?? null,
      doc201Pending: doc201SlotsByGuard.get(e.id)?.pending ?? [],
      leaveStatusMismatch: leaveStatusMismatchFor(e.id, effectiveStatus, e.status),
      borrowedFromName: borrowedFromNameByGuard.get(e.id) ?? null,
      awol_notice_sequence: e.awol_notice_sequence,
      outSince: outSinceByGuard.get(e.id) ?? null,
      arrival: (() => {
        // Only on_duty / borrowed guards can have an open arrival obligation.
        // Out-guards (suspended, AWOL, leave, etc.) may still have a stale AO
        // in the DB but the arrival cell doesn't apply to them.
        if (e.status !== 'on_duty' && e.status !== 'borrowed') return null
        const a = arrivalByGuard.get(e.id)
        // An unrecorded arrival has nothing to show or chase here.
        return a && !a.status.arrivalUnrecorded ? { movementId: a.movementId, status: a.status } : null
      })(),
      // ── Service Record (PR1) ────────────────────────────────────────────
      hireDateLabel: formatShortDate(e.start_date),
      ewTenureLabel: formatTenureWithDate(e.start_date, today),
      ...(() => {
        const detSince = detachmentSinceByGuard.get(e.id) ?? resolveDetachmentSince([], e.detachment_id, e.start_date)
        return {
          detachmentSinceLabel: formatShortDate(detSince.since),
          detachmentTenureLabel: formatTenure(detSince.since, today),
          detachmentTenureEstimated: detSince.estimated,
        }
      })(),
      // ── Service Record (PR3) — offense / warning counts ─────────────────
      offenseCount: offensesByGuard.get(e.id)?.length ?? 0,
      offenses: offensesByGuard.get(e.id) ?? [],
      warningCount: warningCountByGuard.get(e.id) ?? 0,
    }
  })

  // Inject synthetic rows for borrowed-OUT guards (home detachment in scope,
  // currently lent elsewhere). They left the `emps` query when their
  // detachment_id moved to the borrowing detachment, so without this they'd
  // silently disappear from the home roster. Each renders in the Out Guards
  // section (RosterTable buckets borrowedOutToName rows there — they're not
  // manning a post here) with a "Borrowed out → {borrowing}" chip. Skip a guard
  // already present — e.g. combined mode that owns BOTH the home and the
  // borrowing detachment, where they already show as borrowed-in — and any whose
  // employee status has drifted off 'borrowed' (stale loan; owned by the Borrowed
  // tab + nightly cron_return_due_borrowed, not the home roster).
  const presentGuardIds = new Set(guards.map((g) => g.id))
  for (const r of (borrowedOutRows ?? []) as any[]) {
    const e = r.guard ? { ...r.guard, ...(piiById.get(r.guard.id) ?? {}) } : null
    if (!e || e.status !== 'borrowed' || presentGuardIds.has(e.id)) continue
    presentGuardIds.add(e.id)
    const homeId = r.prior_detachment_id as string
    guards.push({
      id: e.id,
      fullName: e.full_name ?? '(unnamed)',
      guardCode: e.guard_code,
      position: e.position,
      roleLabel: supRoleByEmp.get(e.id) ?? null,
      status: e.status, // 'borrowed' → buckets into the On Duty section
      effectiveStatus: null, // overdue loans are owned by the Borrowed tab, never awol_unverified
      effectiveSourceLeaveType: null,
      derivedStatus: 'active',
      leaveType: null,
      leaveStart: null,
      leaveEnd: null,
      latest3rdDayStatus: null,
      latest3rdDayDate: null,
      latestBackToDutyStatus: null,
      contactNumber: e.contact_number,
      contactNumbers: parseContactNumbers(e.contact_number),
      city: e.city,
      residence: residenceLabel(e),
      height: heightLabel(e.height_feet, e.height_inches),
      age: ageFromBirth(e.birth_date),
      education: e.educational_attainment,
      startDate: r.effective_date ?? null,
      endDate: r.expected_return ?? null,
      reason: r.notes ?? null,
      remarks: e.remarks,
      remarksUpdatedAt: e.remarks_updated_at ?? null,
      detachmentId: homeId,
      detachmentName: detsMap.get(homeId)?.name ?? null,
      hasFlaggedMovement: false,
      doc201: doc201ByGuard.get(e.id) ?? null,
      doc201Expired: doc201SlotsByGuard.get(e.id)?.expired ?? [],
      doc201Expiring: doc201SlotsByGuard.get(e.id)?.expiring ?? [],
      doc201Ok: doc201SlotsByGuard.get(e.id)?.ok ?? [],
      doc201Missing: doc201SlotsByGuard.get(e.id)?.missing ?? doc201DefaultMissing(e.id),
      doc201SoonestDays: doc201SlotsByGuard.get(e.id)?.soonestDays ?? null,
      doc201Pending: doc201SlotsByGuard.get(e.id)?.pending ?? [],
      borrowedFromName: null,
      borrowedOutToName: r.to_det?.name ?? null,
      awol_notice_sequence: e.awol_notice_sequence ?? null,
      // Borrowed-out guards show the loan period; no "out since" needed (and the
      // audit query is scoped to the home detachment, which they've left).
      outSince: null,
      arrival: null,
      // ── Service Record (PR1) — borrowed-out guard uses HOME detachment (homeId) ──
      hireDateLabel: formatShortDate(e.start_date ?? null),
      ewTenureLabel: formatTenureWithDate(e.start_date ?? null, today),
      ...(() => {
        const mvs = mvsByGuard.get(e.id) ?? []
        const detSince = resolveDetachmentSince(mvs, homeId, e.start_date ?? null)
        return {
          detachmentSinceLabel: formatShortDate(detSince.since),
          detachmentTenureLabel: formatTenure(detSince.since, today),
          detachmentTenureEstimated: detSince.estimated,
        }
      })(),
      // ── Service Record (PR3) — offense / warning counts ─────────────────
      offenseCount: offensesByGuard.get(e.id)?.length ?? 0,
      offenses: offensesByGuard.get(e.id) ?? [],
      warningCount: warningCountByGuard.get(e.id) ?? 0,
    })
  }

  // On-duty licence chip: the posted, in-scope people whose licence is expired / missing / awaiting a check (licence_posting_flags, the
  // caller's RLS applies). Same fail-soft as the 201 chips above: a failed read leaves the rows without chips, the roster still renders.
  try {
    const licenceFlags = await loadLicenceFlags(supabase as any, guards.map((g) => g.id), today)
    for (const g of guards) {
      const f = licenceFlags.get(g.id)
      if (f) g.licence = f
    }
  } catch (e) {
    // rows render without the licence chip; log it, or a failed read looks like "nobody is expired"
    console.error('[roster-page] licence_posting_flags failed — rows render without licence chips', e)
  }

  // Authorized count today from idof_entries (from wave 1) — DS + NS combined
  let authorizedToday = 0
  for (const r of (idofRows ?? []) as any[]) {
    if (r.start_date && today < r.start_date) continue
    if (r.end_date && today > r.end_date) continue
    const sign = r.request_type === 'increase' ? 1 : -1
    authorizedToday += sign * (Number(r[dsDowKey] ?? 0) + Number(r[nsDowKey] ?? 0))
  }
  authorizedToday = Math.max(0, authorizedToday)

  const counts = {
    roster: guards.length,
    onLeave: guards.filter((g) => g.derivedStatus === 'on_leave').length,
    absent: guards.filter((g) => g.derivedStatus === 'absent').length,
    // Safety net: guards counted On Duty whose latest acknowledged status
    // movement says they're actually out (status flip didn't take). Drives the
    // warning banner above the On Duty section.
    statusMismatch: guards.filter((g) => g.leaveStatusMismatch).length,
    authorizedToday,
  }

  // Manpower Matrix — POOLED (spec §4 / §8). A main and its live subs are ONE pool; the pure builder
  // (build-matrix.ts) turns the members' raw rows into the matrix. Employee ROWS above stay on `scopeIds`; pool
  // members outside it feed COUNTS only. A pool the viewer reaches only through a sub ('sub-only') never loads the
  // main's rows at all, so its numbers cannot reach this payload.
  const viewerSet = viewerAccessibleIds ? new Set(viewerAccessibleIds) : null
  const scopeSet = new Set(scopeIds)
  const resolved = await resolvePools(supabase, scopeIds, today)
  // Iterate the scoped ids: `resolved.pools` can hold pools nobody here asked for. A scoped id with no live pool
  // (terminated) stands alone, as it always did.
  const poolDefs: Pool[] = Array.from(new Set(scopeIds.map((id) => resolved.poolOf.get(id) ?? id))).map((mainId) =>
    resolved.pools.get(mainId) ?? {
      mainId, mainName: detsMap.get(mainId)?.name ?? '', memberIds: [mainId], subIds: [],
      relieverRatio: detsMap.get(mainId)?.reliever_ratio ?? null,
    })
  const visibilityOf = (p: Pool) => poolVisibility(p, viewerSet)

  // Counts-only reads for the members of FULL pools that sit outside the caller's scope.
  const outIds = Array.from(new Set(
    poolDefs.filter((p) => visibilityOf(p) === 'full').flatMap((p) => p.memberIds).filter((id) => !scopeSet.has(id))))
  const [extraIdof, extraStaff, mainOfficeId] = await Promise.all([
    selectAllInChunks<IdofEntry>(outIds, (chunk) =>
      (supabase as any).from('idof_entries').select('*').in('detachment_id', chunk)
        .lte('start_date', today).or(`end_date.is.null,end_date.gte.${today}`)),
    // lint:employee-columns — the column list must stay a string literal at the read site.
    selectAllInChunks<StaffRow>(outIds, (chunk) =>
      (supabase as any).from('employees').select('id, detachment_id, status, employee_type')
        .in('detachment_id', chunk)
        .in('employee_type', ['guard', 'supervisor', 'sa'])
        .in('status', [...OVERDUE_RELEVANT_STATUSES])),
    loadMainOfficeId(supabase),
  ])
  const scopeStaff: StaffRow[] = emps.map((e) => ({
    id: e.id, detachment_id: e.detachment_id, employee_type: e.employee_type, status: e.status,
  }))
  const allStaff = [...scopeStaff, ...extraStaff]
  const matrixOverdueIds = await loadOverdueGuardIds(
    supabase, allStaff.filter((s) => OVERDUE_RELEVANT_STATUSES.has(s.status)).map((s) => s.id))
  // The On Duty header uses the matrix's own rule and inputs (scoped staff, main office, overdue flip).
  const onDutyCounts = staffCounts(scopeStaff, { overdueIds: matrixOverdueIds, mainOfficeId })
  const allIdof = [...((idofRows ?? []) as IdofEntry[]), ...((augIdofRows ?? []) as IdofEntry[]), ...extraIdof]
  // The matrix reads the COUNT ledger per carried member (a saved-count store counts its saved ds/ns). (b) the extra out-of-scope
  // read is date-filtered, so "is the store covered" is the date-free permanent read, over the carried members only.
  const carriedIds = Array.from(new Set(poolDefs.flatMap((p) => visibilityOf(p) === 'full' ? p.memberIds : p.memberIds.filter((id) => scopeSet.has(id)))))
  const permanentCovered = await loadPermanentCoverage(supabase, carriedIds)
  const storeOf = (id: string): SavedCountStore | null => {
    const r = resolved.rowsById.get(id)
    return r ? { id, ds_count: r.ds_count, ns_count: r.ns_count, status: r.status, start_date: r.start_date } : null
  }

  const rosterPools: RosterPoolInput[] = poolDefs.map((p) => {
    const visibility = visibilityOf(p)
    // A sub-only pool carries only the members inside the caller's scope.
    const memberIds = visibility === 'full' ? p.memberIds : p.memberIds.filter((id) => scopeSet.has(id))
    const members = new Set(memberIds)
    return {
      mainId: p.mainId, mainName: p.mainName, memberIds,
      subIds: visibility === 'full' ? p.subIds : p.subIds.filter((id) => scopeSet.has(id)),
      relieverRatio: p.relieverRatio, visibility,
      idofRows: allIdof.filter((r) => members.has(r.detachment_id)),
      staff: allStaff.filter((s) => s.detachment_id !== null && members.has(s.detachment_id)),
      subRatios: Object.fromEntries(memberIds.filter((id) => scopeSet.has(id)).map((id) => [id, detsMap.get(id)?.reliever_ratio ?? null])),
      stores: new Map(memberIds.flatMap((id) => { const st = storeOf(id); return st ? [[id, st] as const] : [] })),
      covered: permanentCovered,
    }
  })

  const matrix: ManpowerMatrixData = buildRosterMatrix({
    pools: rosterPools,
    scopeIds: scopeSet,
    detNames: new Map(dets.map((d) => [d.id, d.name])),
    overdueIds: matrixOverdueIds,
    mainOfficeId,
    today,
    // MDDBDO K of a multi-pool scope: the first scoped id's POOL MAIN's ratio (D2), or its own when it stands alone.
    displayRatio: poolDefs.find((p) => p.mainId === (resolved.poolOf.get(scopeIds[0]) ?? scopeIds[0]))?.relieverRatio
      ?? detsMap.get(scopeIds[0])?.reliever_ratio ?? null,
    relieverPositionGuardIds: new Set(
      emps.filter((e) => e.employee_type === 'guard' && (e.position ?? '').toLowerCase().includes('reliever')).map((e) => e.id)),
  })

  // Header labels
  const primaryDetId = det ?? scopeIds[0]
  const detachmentId   = primaryDetId
  const detachmentName = combinedMode
    ? (supervisorName ?? 'Combined')
    : (detsMap.get(primaryDetId)?.name ?? '')
  const relieverRatio  = combinedMode
    ? null
    : (detsMap.get(primaryDetId)?.reliever_ratio ?? null)

  return (
    <>
    {arrivalReadFailed && (
      <div className="px-6 pt-6">
        <LoadFailedAlert what="the arrival status of the guards" />
      </div>
    )}
    <RosterTable
      detachmentId={detachmentId}
      detachmentName={detachmentName}
      relieverRatio={relieverRatio}
      guards={guards}
      counts={counts}
      onDutyCounts={onDutyCounts}
      effectiveIsAdmin={effectiveIsAdmin}
      detachmentOptions={dets.map((d) => ({ id: d.id, name: d.name }))}
      matrix={matrix}
      reportDate={today}
      combinedMode={combinedMode}
      combinedDetNames={combinedMode ? detNames : null}
      bubblePickerDetachments={bubblePickerDetachments}
      bubblePickerSelected={bubblePickerSelected}
      // Task 8: only a single detachment in scope has one well-defined chase
      // list to print. combinedMode is not a reliable proxy — the ?sup=
      // branch in resolveRosterScope forces combinedMode=true even when the
      // picked supervisor owns exactly one detachment — so test the resolved
      // scope id count directly.
      scopeDetachmentId={scopeIds.length === 1 ? scopeIds[0] : null}
      canFileMovements={canFileMovements}
      userId={userId}
    />
    </>
  )
}

function RosterSkeleton() {
  return (
    <div className="p-6 space-y-5">
      <div className="flex items-start justify-between">
        <div className="space-y-2">
          <Skeleton className="h-6 w-48" />
          <Skeleton className="h-4 w-64" />
        </div>
        <Skeleton className="h-9 w-32 rounded-lg" />
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-20 rounded-xl" />
        ))}
      </div>
      <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
        <div className="bg-gray-50 border-b border-gray-200 px-4 py-3 flex gap-4">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-4 w-24" />
          ))}
        </div>
        {Array.from({ length: 10 }).map((_, i) => (
          <div key={i} className="flex items-center gap-4 border-b border-gray-100 last:border-0 px-4 py-3">
            <Skeleton className="h-9 w-9 rounded-full" />
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-4 w-28" />
            <Skeleton className="h-4 w-28" />
            <Skeleton className="h-4 w-20 ml-auto" />
          </div>
        ))}
      </div>
    </div>
  )
}
