// Shared server loader for the Out-Guards population: one Row per guard whose
// employees.status is one of the 13 out-guard tracker statuses — either
// movement-backed (latest tracked movement) or a status-only synthetic.
// Extracted verbatim from tracker/page.tsx sections 1–5 so the tracker page
// and the admin-dashboard Out-Guards card show the SAME numbers by
// construction. Search/missing filters, bucketing, and row enrichments
// (coverage, origin request, AWOL links, nudges) remain the tracker page's
// concern.

import type { Row } from '@/lib/movements/types'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { EMPLOYEE_OUT_GUARD_TRACKER_STATUSES } from '@/lib/employee-statuses'
import { ALL_TRACKER_MOVEMENTS } from '@/app/dashboard/admin/deployment/guard-movement/tracker/categories'
import { statusOnlyRow, type OutGuardEmployee } from '@/app/dashboard/admin/deployment/guard-movement/tracker/status-only-row'
import { ADMIN_TIER_ROLES } from '@/lib/roles'
import { newerPendingForRecord } from './newer-pending-report'
import { phtDateOf } from '@/lib/datetime/pht'

const OVERDUE_VIEW_COLS = 'id, effective_date, expected_return, movement_type, review_status, notes, reviewer_notes, reviewer_id, reviewed_at, created_at, updated_at, edited_by, detachment_id, guard_id, submitted_by'

const REPORT_COLS = 'id, effective_date, expected_return, movement_type, review_status, notes, reviewer_notes, reviewer_id, reviewed_at, created_at, updated_at, edited_by, detachment_id, guard_id, submitted_by, prior_status'

/**
 * A read behind the Out-Guards population failed. Callers must show a failed
 * state, never an empty/all-clear one (#2608). Constant message (h14): the
 * underlying PostgREST error rides on `cause` for logging only.
 */
export class OutGuardsLoadError extends Error {
  readonly stage: string
  constructor(stage: string, cause?: unknown) {
    super('Out Guards could not be loaded', { cause })
    this.name = 'OutGuardsLoadError'
    this.stage = stage
  }
}

/** Run a chunked read that throws on any failed chunk, re-thrown as OutGuardsLoadError. */
async function strictChunks<T>(stage: string, run: () => Promise<T[]>): Promise<T[]> {
  try {
    return await run()
  } catch (e) {
    throw new OutGuardsLoadError(stage, e)
  }
}

/**
 * Latest `changed_at` per employee whose `new_status` equals the employee's CURRENT status, as a PHT `YYYY-MM-DD`.
 * `rows` must arrive newest first (the first match per employee wins).
 */
export function statusSinceFromAudit(
  rows: { employee_id: string; new_status: string; changed_at: string }[],
  statusById: Map<string, string>,
): Map<string, string> {
  const since = new Map<string, string>()
  for (const row of rows) {
    if (!row.employee_id) continue
    if (since.has(row.employee_id)) continue // already found latest
    if (row.new_status === statusById.get(row.employee_id)) {
      // changed_at is a UTC timestamptz — shift +8h to land on the PHT calendar
      // day before slicing to YYYY-MM-DD (a 9pm-UTC change is already "tomorrow"
      // in Manila). Mirrors the PHT-date convention in CLAUDE.md invariant #5.
      since.set(row.employee_id, new Date(new Date(row.changed_at).getTime() + 8 * 3_600_000).toISOString().slice(0, 10))
    }
  }
  return since
}

/** First PHT day `employees_status_audit` existed (migration 20260427080100). Earlier employees have no audit trail. */
export const STATUS_AUDIT_START_PHT = '2026-04-28'

/**
 * The "in this stage since" date for one employee: the audit date when there is one, else (a guard INSERTed straight into
 * its status, which the AFTER UPDATE trigger never logs) the PHT day the record was created, but only when the audit
 * table already existed then. Older records stay null ("start date not recorded").
 */
export function statusSinceOrCreated(auditSince: string | undefined, createdAt: string | null | undefined): string | null {
  if (auditSince) return auditSince
  if (!createdAt) return null
  const created = phtDateOf(createdAt)
  return created >= STATUS_AUDIT_START_PHT ? created : null
}

/** The chunked `employees_status_audit` read behind "out since" / "in this stage since". A failed chunk throws OutGuardsLoadError. */
export async function loadStatusSince(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  employees: { id: string; status: string }[],
): Promise<Map<string, string>> {
  const auditRows = await strictChunks('status_audit', () => selectAllInChunks<{ employee_id: string; new_status: string; changed_at: string }>(
    employees.map((e) => e.id),
    (chunk) => supabase
      .from('employees_status_audit')
      .select('employee_id, new_status, changed_at')
      .in('employee_id', chunk)
      .order('changed_at', { ascending: false }),
  ))
  return statusSinceFromAudit(auditRows, new Map(employees.map((e) => [e.id, e.status])))
}

export type OutGuardsData = {
  /** One Row per out guard: movement-backed or status-only synthetic. */
  rows: Row[]
  /** guard_ids currently in v_overdue_movements (drives the Overdue (AWOL Unverified) bucket). */
  overdueGuardIds: Set<string>
  /** Non-terminated detachments (id+name) — the tracker's filter dropdown. */
  detachments: { id: string; name: string }[]
  /** auth user_id → display name (submitter/reviewer/editor resolution).
   *  Empty in lean mode. The tracker's nudge-history section uses it as a
   *  fallback name source for nudgers. */
  userIdToName: Map<string, string>
}

/**
 * Load the Out-Guards population (see file header).
 *
 * @param opts.det  Detachment scope filter — restricts the population query
 *                  and the overdue view to that detachment_id.
 * @param opts.lean Skip auth-name/admin-flag resolution (the section-4
 *                  employees/profiles lookups): `userIdToName` returns empty
 *                  and Row assembly degrades to '—'/null/false for
 *                  supervisor/reviewer/editor names and admin flags.
 */
export async function loadOutGuards(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  opts: { det?: string; lean?: boolean } = {},
): Promise<OutGuardsData> {
  const { det, lean = false } = opts

  // ── 1. Population query (status-first) ─────────────────────────────────────
  // Source the population from employees.status IN the 13 canonical out-guard
  // statuses, optionally det-scoped. This IS the population (~119 today) —
  // on_duty and terminal statuses are excluded by construction.
  let popQuery = supabase
    .from('employees')
    .select('id, full_name, guard_code, position, detachment_id, photo_url, status')
    .in('status', [...EMPLOYEE_OUT_GUARD_TRACKER_STATUSES])
  if (det) popQuery = popQuery.eq('detachment_id', det)

  // Overdue view: rows whose expected_return < today and not yet closed by a
  // later movement. Drives the Overdue (AWOL Unverified) bucket.
  let overdueQuery = supabase
    .from('v_overdue_movements')
    .select(OVERDUE_VIEW_COLS)
  if (det) overdueQuery = overdueQuery.eq('detachment_id', det)

  const [
    { data: popList, error: popError, status: popStatus },
    { data: overdueReports, error: overdueError, status: overdueStatus },
    { data: detList, error: detError, status: detStatus },
  ] = await Promise.all([
    popQuery,
    overdueQuery,
    // Operational filter dropdown — exclude terminated detachments
    // per CLAUDE.md invariant #9.
    supabase.from('detachments').select('id, name').neq('status', 'terminated').order('name'),
  ])

  // A failed read must never look like "no guards are out" (#2608).
  // supabase-js can also resolve a network failure as { data: null, error: null, status: 0 } (see
  // lib/dashboard/fetch-all-rows.ts): that is a failed read too, never an empty population.
  if (popError || popStatus === 0) throw new OutGuardsLoadError('population', popError)
  if (overdueError || overdueStatus === 0) throw new OutGuardsLoadError('overdue', overdueError)
  if (detError || detStatus === 0) throw new OutGuardsLoadError('detachments', detError)

  const rawOutGuards = (popList ?? []) as Array<Omit<OutGuardEmployee, 'contact_number'>>
  const outGuardIds = rawOutGuards.map((e) => e.id).filter(Boolean)

  // contact_number is closed to `authenticated` by the employees column grant
  // — read separately with the service-role client and spliced onto each
  // population row. Both callers of loadOutGuards are admin-gated:
  // requireAdminSection('deployment') in deployment/layout.tsx (Tracker page)
  // and requireAdmin() in lib/dashboard/actions/out-guards.ts (Out-Guards card).
  const piiByGuard = await loadEmployeePii(
    outGuardIds,
    ['contact_number'],
    "requireAdminSection('deployment') in guard-movement/tracker/page.tsx, and requireAdmin() in lib/dashboard/actions/out-guards.ts",
  )
  const outGuards: OutGuardEmployee[] = rawOutGuards.map((e) => ({
    ...e,
    contact_number: piiByGuard.get(e.id)?.contact_number ?? null,
  }))

  const detachments = (detList ?? []) as { id: string; name: string }[]
  const detName = new Map<string, string>(detachments.map((d) => [d.id, d.name]))

  // Set of guard_ids that are currently overdue (drives the Overdue (AWOL Unverified) bucket).
  const overdueGuardIds = new Set<string>(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ((overdueReports ?? []) as any[]).map((r) => r.guard_id).filter(Boolean),
  )

  // ── 2. Movement enrichment (scoped to the population) ─────────────────────
  // Latest acknowledged/flagged/approved_back_to_duty tracker movement per
  // out-guard, chunked ≤50 (Vercel URL-length limit). Rows arrive newest-first
  // (reviewed_at DESC, then id) and each guard's rows land in one chunk →
  // first-seen wins. selectAllInChunks THROWS on a failed chunk: the lenient
  // selectInChunks would turn those guards into "No record on file" rows.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const movementRows = await strictChunks<any>('movements', () => selectAllInChunks<any>(
    outGuardIds,
    (chunk) => supabase
      .from('guard_movement_reports')
      .select(REPORT_COLS)
      .in('review_status', ['acknowledged', 'flagged', 'approved_back_to_duty'])
      .in('movement_type', ALL_TRACKER_MOVEMENTS as readonly string[])
      .in('guard_id', chunk)
      .order('reviewed_at', { ascending: false }),
  ))

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const movementMap = new Map<string, any>()
  for (const r of movementRows) {
    if (r.guard_id && !movementMap.has(r.guard_id)) movementMap.set(r.guard_id, r)
  }

  // ── 3. Out-since (employees_status_audit) ─────────────────────────────────
  // Latest changed_at per guard where new_status = guard's current status.
  const outSinceByGuard = await loadStatusSince(supabase, outGuards)

  // ── 3b. Reports waiting for review (status-only guards) ────────────────────
  // A status-only guard with a filed-but-unreviewed report is NOT "missing a
  // record" (#2608). Latest pending/needs_review tracker report per guard.
  // Skipped in lean mode (the dashboard card never renders it).
  // A guard whose shown record is a FLAGGED one is looked up too (it stays the row's record): a report filed after the flag may be waiting.
  const movementGuardIds = new Set(movementMap.keys())
  const statusOnlyIds = lean ? [] : outGuardIds.filter((id) => !movementGuardIds.has(id) || movementMap.get(id)?.review_status === 'flagged')
  const pendingRows = await strictChunks<{ id: string; guard_id: string; review_status: string; movement_type: string; created_at: string }>(
    'pending_reports',
    () => selectAllInChunks<{ id: string; guard_id: string; review_status: string; movement_type: string; created_at: string }>(
      statusOnlyIds,
      (chunk) => supabase
        .from('guard_movement_reports')
        .select('id, guard_id, review_status, movement_type, created_at')
        .in('review_status', ['pending', 'needs_review'])
        .in('movement_type', ALL_TRACKER_MOVEMENTS as readonly string[])
        .in('guard_id', chunk)
        .order('created_at', { ascending: false }),
    ),
  )
  const pendingByGuard = new Map<string, { id: string; review_status: string; movement_type: string; created_at: string }>()
  for (const p of pendingRows) {
    if (p.guard_id && !pendingByGuard.has(p.guard_id)) {
      pendingByGuard.set(p.guard_id, { id: p.id, review_status: p.review_status, movement_type: p.movement_type, created_at: p.created_at })
    }
  }

  // ── 4. Resolve auth-user names + admin flags (skipped in lean mode) ────────
  // Only movement-backed rows carry submitter/reviewer/editor. In lean mode the
  // maps stay empty and Row assembly degrades to '—'/null/false — the card
  // never renders those fields.
  const dedupedMovements = [...movementMap.values()]
  const userIdToName = new Map<string, string>()
  const adminUserIds = new Set<string>()
  if (!lean) {
    const submitterAuthIds = Array.from(new Set([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ...dedupedMovements.map((r: any) => r.submitted_by),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ...dedupedMovements.map((r: any) => r.reviewer_id),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ...dedupedMovements.map((r: any) => r.edited_by),
    ].filter(Boolean) as string[]))

    const { data: empsByUser } = submitterAuthIds.length
      ? await supabase.from('employees').select('user_id, full_name').in('user_id', submitterAuthIds)
      : { data: [] }

    for (const e of (empsByUser ?? []) as Array<{ user_id: string | null; full_name: string | null }>) {
      if (e.user_id && !userIdToName.has(e.user_id) && e.full_name) {
        userIdToName.set(e.user_id, e.full_name)
      }
    }
    // Fallback to profiles for auth users with no employee row
    const missingUsers = submitterAuthIds.filter((id) => !userIdToName.has(id))
    if (missingUsers.length) {
      const { data: profs } = await supabase
        .from('profiles').select('id, first_name, last_name, full_name').in('id', missingUsers)
      for (const p of (profs ?? []) as Array<{ id: string; first_name: string | null; last_name: string | null; full_name: string | null }>) {
        const name = [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || p.full_name || '(unnamed)'
        userIdToName.set(p.id, name)
      }
    }

    const { data: adminProfiles } = submitterAuthIds.length
      ? await supabase.from('profiles').select('id').overlaps('roles', [...ADMIN_TIER_ROLES]).in('id', submitterAuthIds)
      : { data: [] }
    for (const p of (adminProfiles ?? []) as Array<{ id: string }>) adminUserIds.add(p.id)
  }

  // ── 5. Build Row objects (status-first + movement-as-enrichment) ───────────
  const rows: Row[] = outGuards.map((e) => {
    const outSince = outSinceByGuard.get(e.id) ?? null
    const r = movementMap.get(e.id)
    if (r) {
      const newerPending = newerPendingForRecord(r, pendingByGuard.get(e.id))
      return {
        id:              r.id,
        movement_type:   r.movement_type,
        guard_id:        r.guard_id,
        guard_name:      e.full_name ?? '(unnamed)',
        guard_code:      e.guard_code ?? '',
        guard_position:  e.position ?? '',
        guard_photo_url: e.photo_url ?? null,
        guard_contact_number: e.contact_number ?? null,
        detachment_id:   r.detachment_id ?? '',
        detachment_name: r.detachment_id ? (detName.get(r.detachment_id) ?? '—') : '—',
        current_detachment_id:   e.detachment_id ?? null,
        current_detachment_name: e.detachment_id ? (detName.get(e.detachment_id) ?? null) : null,
        effective_date:  r.effective_date,
        expected_return: r.expected_return ?? null,
        notes:           r.notes ?? null,
        reviewer_notes:  r.reviewer_notes ?? null,
        review_status:   r.review_status,
        created_at:      r.created_at,
        supervisor_name: r.submitted_by ? (userIdToName.get(r.submitted_by) ?? '—') : '—',
        submitted_by:    r.submitted_by ?? null,
        reviewed_at:     r.reviewed_at ?? null,
        reviewer_name:   r.reviewer_id ? (userIdToName.get(r.reviewer_id) ?? null) : null,
        submitted_by_admin: r.submitted_by ? adminUserIds.has(r.submitted_by) : false,
        reviewer_is_admin:  r.reviewer_id  ? adminUserIds.has(r.reviewer_id)  : false,
        updated_at:         r.updated_at ?? null,
        edited_by_id:       r.edited_by ?? null,
        current_status:     e.status,
        edited_by_name:     r.edited_by ? (userIdToName.get(r.edited_by) ?? null) : null,
        edited_by_is_admin: r.edited_by ? adminUserIds.has(r.edited_by) : false,
        prior_status:       r.prior_status ?? null,
        is_awol_unverified: false,
        days_overdue:       null,
        is_status_only: false,
        out_since: outSince,
        // Only a flagged record ever carries one (a report filed after the flag, still waiting): see newerPendingForRecord.
        ...(newerPending ? { pending_report: newerPending } : {}),
      } satisfies Row
    } else {
      // Status-only: synthesize a Row from employees.status. id='' suppresses
      // all movement actions/view/print gates naturally.
      const row = statusOnlyRow(e, e.detachment_id ? (detName.get(e.detachment_id) ?? '—') : '—', outSince)
      const pending = pendingByGuard.get(e.id)
      if (pending) row.pending_report = pending
      return row
    }
  })

  return { rows, overdueGuardIds, detachments, userIdToName }
}
