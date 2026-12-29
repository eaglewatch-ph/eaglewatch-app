import type { SupabaseClient } from '@supabase/supabase-js'
import type {
  AttendanceDeviation,
  UirDeviation,
  InspectionDeviation,
} from '@/components/reports/NonComplianceDashboard'
import { createAdminClient } from '@/lib/supabase/admin'
import { addDaysPHT, phtDateOf, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { createLoadErrorTracker, type DeviationLoadFailure } from '@/lib/deviations/load-error'
import { uirLackingLabel } from '@/lib/deviations/labels'
import { sevenDayDetail, type StreakStartEvidence } from '@/lib/deviations/streak-label'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { loadUirGuardDayCounts, withGuardDayCounts } from '@/lib/uir/guard-day-counts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySupabase = any

/** `.error` off a PostgREST result that may instead be a plain `{ data }` stub. */
function errorOf(res: unknown): unknown {
  return (res as { error?: unknown } | null | undefined)?.error ?? null
}

type UirDeviationRow = {
  guard_id: string; detachment_id: string; deviation_date: string
  kind: 'lacking' | 'for_revision' | 'rejected'; uir_id: string | null
  uir_count: number | null; deviation_at: string | null; shift: string | null
}

type ShortfallDayRow = {
  guard_id: string; detachment_id: string; report_date: string; uir_count: number; shift: string | null
}

/**
 * The guard's UIR deviation rows. The `lacking` ones are rebuilt from the shortfall view with each day's UIR count at ANY site
 * (issue 411): v_uir_deviations filters on the count the viewer's row security shows, so it is read for the other two kinds only.
 * A listed day with no count row is left out: cancelled by a start or day-off the viewer cannot see, or outside the viewer's sites (this
 * read has no site filter, so it also lists starts the viewer filed elsewhere). See lib/uir/guard-day-counts.ts.
 * A failed read comes back as `error` with NO rows, never an uncorrected list.
 */
async function loadUirDeviationRows(
  supabase: AnySupabase,
  p: { guardId: string; periodStart: string; periodEnd: string },
): Promise<{ data: UirDeviationRow[]; error: unknown }> {
  const lacking = async (): Promise<UirDeviationRow[]> => {
    const days = await fetchAllRows<ShortfallDayRow>(
      () => supabase
        .from('v_uir_shortfall_daily')
        .select('guard_id, detachment_id, store_id, report_date, uir_count, shift')
        .eq('guard_id', p.guardId)
        .gte('report_date', p.periodStart)
        .lte('report_date', p.periodEnd),
      1000,
      { tiebreak: ['report_date', 'detachment_id', 'store_id', 'shift'] },
    )
    const counts = await loadUirGuardDayCounts(supabase, days.map((d) => d.guard_id), p.periodStart, p.periodEnd)
    return withGuardDayCounts(days, counts)
      .filter((d) => d.uir_count < 2)
      .map((d) => ({
        guard_id: d.guard_id, detachment_id: d.detachment_id, deviation_date: d.report_date, kind: 'lacking',
        uir_id: null, uir_count: d.uir_count, deviation_at: null, shift: d.shift,
      }))
  }
  try {
    const [short, flagged] = await Promise.all([
      lacking(),
      supabase
        .from('v_uir_deviations')
        .select('guard_id, detachment_id, store_id, deviation_date, kind, uir_id, uir_count, deviation_at, shift')
        .eq('guard_id', p.guardId)
        .gte('deviation_date', p.periodStart)
        .lte('deviation_date', p.periodEnd)
        .in('kind', ['for_revision', 'rejected']),
    ])
    const error = errorOf(flagged)
    if (error) return { data: [], error }
    return { data: [...short, ...((flagged.data ?? []) as UirDeviationRow[])], error: null }
  } catch (error) {
    return { data: [], error }
  }
}

const TIME_FMT = new Intl.DateTimeFormat('en-PH', {
  timeZone: 'Asia/Manila',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

function timeFromTimestamp(ts: string | null | undefined): string | null {
  if (!ts) return null
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return null
  return TIME_FMT.format(d)
}

export type GuardDeviationsResult = {
  attendance: AttendanceDeviation[]
  uir: UirDeviation[]
  inspection: InspectionDeviation[]
  /**
   * Non-null when one of the reads failed. When `loadError.fatal`, an empty
   * list means "we don't know", not "this guard is clean" — the panel must say
   * so rather than render its usual all-clear empty state.
   */
  loadError: DeviationLoadFailure | null
}

// Load every deviation kind for a single guard within a date range.
// Mirrors the multi-source fan-out in `noncompliance-loader.ts` but scoped
// to one guard_id and not bound to a particular client. Unmanned-post rows
// are skipped here because they have no guard_id.
export async function loadDeviationsForGuard(p: {
  supabase: SupabaseClient
  guardId: string
  periodStart: string
  periodEnd: string
  /**
   * Whether the viewer may open a McDonald's / Planet Sports inspection detail
   * page (`canOpenSoundoffInspection(roles)`: admin tier or SA). Owner decision
   * 2026-10-06: a supervisor who is not also an SA may not. The Deviations page still admits
   * them, so when false the flagged inspection rows carry NO href (the table
   * renders plain text rather than a link that would 404). The flag itself never
   * leaves the server: it only decides whether each row's `href` string is set.
   */
  viewerCanOpenInspection: boolean
  /**
   * REQUIRED, no default: true for every viewer below the admin tier (supervisor / SA): the streak RPC is then read through the viewer's
   * OWN session, where get_consecutive_streaks keeps only guard-days at the viewer's own (or covered) detachments. false (admin tier)
   * is the explicit opt-in to the unscoped service read. Callers pass !isAdminRole(roles).
   */
  rowScopedStreaks: boolean
}): Promise<GuardDeviationsResult> {
  // Fail closed for a caller that got past the type (any / JS): an omitted flag must never mean the unscoped service-key read.
  if (typeof p.rowScopedStreaks !== 'boolean') throw new Error('loadDeviationsForGuard: rowScopedStreaks must be passed explicitly')
  const supabase = p.supabase as AnySupabase
  const track = createLoadErrorTracker('deviations:guard')

  // Resolve the guard's home detachment for display + the SA in charge of it.
  const empRes = await supabase
    .from('employees')
    .select('id, full_name, guard_code, detachment_id, detachments!detachment_id(name)')
    .eq('id', p.guardId)
    .single()
  // Display only — the deviation rows key off `p.guardId`, not this row.
  track.note('guard record', errorOf(empRes))
  const emp = empRes.data
  const empAny = emp as
    | { id: string; full_name: string | null; guard_code: string | null; detachment_id: string | null; detachments: { name: string } | null }
    | null
  const guardName = empAny?.full_name ?? ''
  const guardCode = empAny?.guard_code ?? null

  // Run all 4 source queries in parallel
  const [incidentsRes, streaksRes, uirDevRes, inspectionDevRes] = await Promise.all([
    supabase
      .from('v_dtr_noncompliance_incidents')
      .select('guard_id, detachment_id, incident_date, incident_type, incident_at, shift')
      .eq('guard_id', p.guardId)
      .gte('incident_date', p.periodStart)
      .lte('incident_date', p.periodEnd)
      .in('incident_type', ['late_start', 'missing_end']),
    // Streaks read goes through the is_active_user()-gated definer RPC (the
    // matview is REVOKE'd from authenticated). Returns all rows for the guard +
    // range; the threshold (duty>=7 / off>=2) is re-applied per row below.
    // p.guardId must stay server-derived (a NULL p_guard_id returns the whole org). The RPC gates and scopes the caller itself since
    // 20261201100300 (granted to authenticated + service_role): a signed-in caller must be an active SA / supervisor / admin, and below
    // the admin tier it keeps only guard-days at their own (or covered) detachments. The service role has no auth.uid(), so it is
    // NOT scoped: it returns every site's dated guard-days and detachment names for the guard. Hence the service key is only the
    // explicit admin-tier opt-in (rowScopedStreaks: false); everyone else reads through the SESSION client. The page above
    // (app/dashboard/employees/[id]/deviations/page.tsx) redirects anyone who is not an admin or an SA, then narrows SAs to their scope.
    ((p.rowScopedStreaks ? supabase : createAdminClient()) as any)
      .rpc('get_consecutive_streaks', {
        p_guard_id: p.guardId,
        p_start: p.periodStart,
        p_end: p.periodEnd,
      }),
    loadUirDeviationRows(supabase, p),
    supabase
      .from('v_inspection_deviations')
      .select('id, client_kind, guard_id, guard_name, detachment_id, sa_id, submitted_at, haircut_flagged, uniform_flagged, bearing_low, attitude_low, logbook_flagged, sec_procedures_low')
      .eq('guard_id', p.guardId)
      .gte('submitted_at', phtDayBoundsUtc(p.periodStart).gteUtc)
      // Exclusive at the next PHT midnight: timestamps are microsecond, so an inclusive 23:59:59.999 bound drops the day's last sub-millisecond.
      .lt('submitted_at', phtDayBoundsUtc(addDaysPHT(p.periodEnd, 1)).gteUtc),
  ])
  // All four feed the tables directly. A failure in any of them means the
  // corresponding section is unknown, NOT clean — the panel renders the
  // failure instead of "no deviations in this period".
  track.note('attendance incidents', errorOf(incidentsRes), { fatal: true })
  track.note('duty streaks', errorOf(streaksRes), { fatal: true })
  track.note('UIR deviations', uirDevRes.error, { fatal: true })
  track.note('inspection deviations', errorOf(inspectionDevRes), { fatal: true })

  // Build a detachment-name lookup from the touched detachment_ids
  const touchedDetIds = new Set<string>()
  for (const r of (incidentsRes.data ?? []) as Array<{ detachment_id: string }>) touchedDetIds.add(r.detachment_id)
  for (const r of (streaksRes.data ?? []) as Array<{ detachment_id: string }>) touchedDetIds.add(r.detachment_id)
  for (const r of uirDevRes.data) touchedDetIds.add(r.detachment_id)
  for (const r of (inspectionDevRes.data ?? []) as Array<{ detachment_id: string }>) touchedDetIds.add(r.detachment_id)
  if (empAny?.detachment_id) touchedDetIds.add(empAny.detachment_id)

  const [detsRes, saAssignmentsRes] = await Promise.all([
    touchedDetIds.size
      ? supabase.from('detachments').select('id, name').in('id', [...touchedDetIds])
      : Promise.resolve({ data: [] }),
    touchedDetIds.size
      ? supabase
          .from('detachment_supervisors')
          .select('detachment_id, employee_id, employees!inner(id, full_name, employee_type)')
          .eq('employees.employee_type', 'sa')
          .in('detachment_id', [...touchedDetIds])
      : Promise.resolve({ data: [] }),
  ])
  // Row decoration only — a failure blanks the Detachment / SA columns.
  track.note('detachment names', errorOf(detsRes))
  track.note('SA assignments', errorOf(saAssignmentsRes))
  const detsLookup = detsRes.data
  const saAssignmentsRaw = saAssignmentsRes.data
  const detNameById = new Map<string, string>()
  for (const d of (detsLookup ?? []) as Array<{ id: string; name: string }>) detNameById.set(d.id, d.name)

  const detachmentToSa = new Map<string, { id: string; name: string }>()
  for (const row of (saAssignmentsRaw ?? []) as Array<{
    detachment_id: string
    employee_id: string
    employees: { id: string; full_name: string | null; employee_type: string } | null
  }>) {
    const e = row.employees
    if (!e) continue
    const cand = { id: e.id, name: e.full_name ?? '(unnamed SA)' }
    const cur = detachmentToSa.get(row.detachment_id)
    if (!cur || cand.name.localeCompare(cur.name) < 0) detachmentToSa.set(row.detachment_id, cand)
  }

  // Inspection rows reference SAs directly (sa_id) — collect those names too
  const saIds = new Set<string>()
  for (const r of (inspectionDevRes.data ?? []) as Array<{ sa_id: string | null }>) {
    if (r.sa_id) saIds.add(r.sa_id)
  }
  const saLookupRes = saIds.size
    ? await supabase.from('employees').select('id, full_name').in('id', [...saIds])
    : { data: [] as Array<{ id: string; full_name: string | null }> }
  track.note('SA names', errorOf(saLookupRes))
  const saLookup = saLookupRes.data
  const saNameById = new Map<string, string>()
  for (const s of (saLookup ?? []) as Array<{ id: string; full_name: string | null }>) {
    saNameById.set(s.id, s.full_name ?? '')
  }

  const attendance: AttendanceDeviation[] = []
  for (const r of (incidentsRes.data ?? []) as Array<{
    guard_id: string; detachment_id: string; incident_date: string; incident_type: string; incident_at: string | null; shift: string | null
  }>) {
    const kind: AttendanceDeviation['kind'] | null =
      r.incident_type === 'late_start' ? 'late_start'
      : r.incident_type === 'missing_end' ? 'missing_end'
      : null
    if (!kind) continue
    attendance.push({
      id: `${kind}:${r.guard_id}:${r.incident_date}`,
      kind,
      guardId: r.guard_id,
      guardName,
      guardCode,
      detachmentId: r.detachment_id,
      detachmentName: detNameById.get(r.detachment_id) ?? '',
      saId: detachmentToSa.get(r.detachment_id)?.id ?? null,
      saName: detachmentToSa.get(r.detachment_id)?.name ?? null,
      date: r.incident_date.slice(0, 10),
      time: timeFromTimestamp(r.incident_at),
      shift: r.shift,
      detail: 'View',
      href: `/dashboard/employees/${r.guard_id}/consecutive-duty?around=${r.incident_date.slice(0, 10)}`,
    })
  }
  for (const r of (streaksRes.data ?? []) as Array<{
    guard_id: string; detachment_id: string; work_date: string;
    duty_streak_days: number | null; off_streak_days: number | null; shift: string | null
    streak_bounded?: boolean | null
    streak_start_evidence?: StreakStartEvidence | null
  }>) {
    if (r.duty_streak_days != null && r.duty_streak_days >= 7) {
      attendance.push({
        id: `seven_day:${r.guard_id}:${r.work_date}`,
        kind: 'seven_day',
        guardId: r.guard_id,
        guardName,
        guardCode,
        detachmentId: r.detachment_id,
        detachmentName: detNameById.get(r.detachment_id) ?? '',
        saId: detachmentToSa.get(r.detachment_id)?.id ?? null,
        saName: detachmentToSa.get(r.detachment_id)?.name ?? null,
        date: r.work_date,
        time: null,
        shift: r.shift,
        detail: sevenDayDetail(r.duty_streak_days, r.streak_start_evidence, r.work_date),
        href: `/dashboard/employees/${r.guard_id}/consecutive-duty?around=${r.work_date}`,
      })
    }
    if (r.off_streak_days != null && r.off_streak_days >= 2) {
      attendance.push({
        id: `two_off:${r.guard_id}:${r.work_date}`,
        kind: 'two_off',
        guardId: r.guard_id,
        guardName,
        guardCode,
        detachmentId: r.detachment_id,
        detachmentName: detNameById.get(r.detachment_id) ?? '',
        saId: detachmentToSa.get(r.detachment_id)?.id ?? null,
        saName: detachmentToSa.get(r.detachment_id)?.name ?? null,
        date: r.work_date,
        time: null,
        shift: r.shift,
        detail: `${r.off_streak_days} consecutive day-offs`,
        href: `/dashboard/employees/${r.guard_id}/consecutive-duty?around=${r.work_date}`,
      })
    }
  }

  const uir: UirDeviation[] = []
  for (const r of uirDevRes.data) {
    uir.push({
      // Same-day, same-guard, multiple-detachment lacking rows can occur;
      // include detachment_id in the React key.
      id: `uir-${r.kind}:${r.uir_id ?? `${r.guard_id}:${r.detachment_id}`}:${r.deviation_date}`,
      kind: r.kind,
      guardId: r.guard_id,
      guardName,
      guardCode,
      detachmentId: r.detachment_id,
      detachmentName: detNameById.get(r.detachment_id) ?? '',
      saId: detachmentToSa.get(r.detachment_id)?.id ?? null,
      saName: detachmentToSa.get(r.detachment_id)?.name ?? null,
      date: r.deviation_date,
      time: timeFromTimestamp(r.deviation_at),
      shift: r.shift,
      detail: r.kind === 'lacking' ? `${r.uir_count ?? 0} of 2 filed` : 'View',
      ...(r.kind === 'lacking' ? { badgeLabel: uirLackingLabel(r.uir_count) } : {}),
      href: r.uir_id
        ? `/dashboard/reports/securityassistant/uir/${r.uir_id}`
        : `/dashboard/employees/${r.guard_id}/consecutive-duty?around=${r.deviation_date}`,
    })
  }

  const inspection: InspectionDeviation[] = []
  for (const r of (inspectionDevRes.data ?? []) as Array<{
    id: string; client_kind: 'mcdonalds' | 'planet-sports';
    guard_id: string | null; detachment_id: string; sa_id: string | null;
    submitted_at: string;
    haircut_flagged: boolean; uniform_flagged: boolean;
    bearing_low: boolean; attitude_low: boolean;
    logbook_flagged: boolean; sec_procedures_low: boolean;
  }>) {
    const detachmentName = detNameById.get(r.detachment_id) ?? ''
    const saName = r.sa_id ? saNameById.get(r.sa_id) ?? null : null
    const date = phtDateOf(r.submitted_at)
    const time = timeFromTimestamp(r.submitted_at)
    const flagPath = p.viewerCanOpenInspection
      ? `/dashboard/reports/securityassistant/${r.client_kind}/inspection/${r.id}`
      : undefined

    const fanout: { kind: InspectionDeviation['kind']; flag: boolean }[] = [
      { kind: 'haircut',         flag: r.haircut_flagged },
      { kind: 'uniform',         flag: r.uniform_flagged },
      { kind: 'bearing',         flag: r.bearing_low },
      { kind: 'attitude',        flag: r.attitude_low },
      { kind: 'logbook',         flag: r.logbook_flagged },
      { kind: 'sec_procedures',  flag: r.sec_procedures_low },
    ]
    for (const { kind, flag } of fanout) {
      if (!flag) continue
      inspection.push({
        id: `insp-${kind}:${r.id}`,
        kind,
        guardId: r.guard_id,
        guardName,
        guardCode,
        detachmentId: r.detachment_id,
        detachmentName,
        saId: r.sa_id,
        saName,
        date,
        time,
        shift: null,
        href: flagPath,
      })
    }
  }

  attendance.sort((a, b) => b.date.localeCompare(a.date))
  uir.sort((a, b) => b.date.localeCompare(a.date))
  inspection.sort((a, b) => b.date.localeCompare(a.date))

  return { attendance, uir, inspection, loadError: track.failure() }
}
