/* eslint-disable @typescript-eslint/no-explicit-any */
// lib/movements/records-query.ts
//
// Server-only query + row enrichment for the movement records loader.
// Extracted from the admin Records page (app/dashboard/admin/deployment/
// guard-movement/records/page.tsx) so a detachment-scoped supervisors-portal
// Records tab can call the same loader with a `scopeIds` allowlist. Never
// import this from a client component — it pulls in lib/supabase/server.

import { createClient } from '@/lib/supabase/server'
import { resolveGuardSearch, applyGuardSearch } from './guard-search'
import { EMPLOYEE_OUT_STATUSES } from '@/lib/employee-statuses'
import { resolveUserNames } from './resolve-user-names'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import type { MovementRecordsParams } from './records-params'
import type { Row } from './types'
import { ADMIN_TIER_ROLES } from '@/lib/roles'

export type MovementRecordsResult = {
  rows: Row[]
  total: number
  /** Set (with empty rows) when the guard-code lookup behind a name/code search
   *  OR the list read itself failed. The list must show this instead of a "0 records"
   *  result — an unresolved search or a failed read is never "no filter" or "no matches". */
  error?: string
}

/** Short, user-facing line for a failed guard search (rows are not loaded). */
export const GUARD_SEARCH_FAILED_MESSAGE = "Couldn't run the guard search — try again."

/** Short, user-facing line for a failed list read (rows are not loaded). */
export const RECORDS_LOAD_FAILED_MESSAGE = "Couldn't load the movement records — try again."

// `detachment_name` / `guard_full_name` are joined by v_guard_movement_queue.
// Selecting the name here is what lets the detachment list stay optional —
// before, every call fetched all ~630 detachments purely to build a
// id→name map for these labels.
export const COLS =
  'id, effective_date, expected_return, movement_type, review_status, notes, reviewer_notes, reviewer_id, reviewed_at, created_at, updated_at, edited_by, detachment_id, detachment_name, guard_id, submitted_by, duplicate_of, training_warning, rbtd_is_discipline_case, rbtd_violation_count'

// `detachment` / `guard` sort A–Z by the joined display name exposed by the
// v_guard_movement_queue view (not the raw *_id UUID, which ordered randomly).
export const SORT_KEY_TO_COL: Record<string, string> = {
  movement: 'movement_type',
  detachment: 'detachment_name',
  guard: 'guard_full_name',
  start_date: 'effective_date',
  end_date: 'expected_return',
  reported: 'created_at',
}

// review_status values that count as "applied" for the status=out filter —
// a movement only counts as the reason a guard is currently out once it's
// been acted on (a still-pending leave request hasn't moved the guard yet).
// Exported so the CSV export loader (guard-movement/export-loader.ts) mirrors
// the same 3-value set instead of duplicating it.
export const APPLIED_OUT_REVIEW = ['acknowledged', 'deployed', 'borrowed']

export async function loadMovementRecords(opts: {
  params: MovementRecordsParams
  /** Detachment allowlist. null/undefined = unscoped (admin Records). Callers
   *  guarantee a bounded list (an officer's portfolio) — never the full company. */
  scopeIds?: string[] | null
}): Promise<MovementRecordsResult> {
  const { params, scopeIds } = opts
  const supabase = await createClient()

  // Started BEFORE the guard search so it overlaps rather than queueing behind
  // it — the admin id set doesn't depend on the search result.
  const adminProfilesPromise = (supabase as any)
    .from('profiles').select('id').overlaps('roles', [...ADMIN_TIER_ROLES])

  // ── Guard search (hybrid) ─────────────────────────────────────────────
  // Shared with the Queue tab via lib/movements/guard-search.ts: NAME matches
  // filter the view column directly (uncapped ilike), GUARD-CODE matches are
  // pre-resolved from `employees` to a small id set, each token becomes one
  // AND-ed `.or()`. See that module for the full rationale.
  let guardSearch: Awaited<ReturnType<typeof resolveGuardSearch>>
  try {
    guardSearch = await resolveGuardSearch(supabase, params.q)
  } catch {
    // Fail closed (resolveGuardSearch already logged): no rows, never an
    // unfiltered or silently narrower list.
    return { rows: [], total: 0, error: GUARD_SEARCH_FAILED_MESSAGE }
  }

  // ── base query ───────────────────────────────────────────────────────
  let query = (supabase as any)
    // Joined view so detachment/guard A–Z can ORDER BY the display name.
    // `SELECT gmr.*, …` → every COLS field still resolves.
    .from('v_guard_movement_queue')
    .select(COLS, { count: 'exact' })

  if (params.sort && SORT_KEY_TO_COL[params.sort.key]) {
    query = query
      .order(SORT_KEY_TO_COL[params.sort.key], {
        ascending: params.sort.dir === 'asc',
        nullsFirst: false,
      })
      // Stable tiebreaker so equal sort values keep deterministic page order.
      .order('created_at', { ascending: false })
  } else {
    query = query.order('created_at', { ascending: false })
  }

  if (params.type) query = query.eq('movement_type', params.type)
  if (params.det) query = query.eq('detachment_id', params.det)
  if (params.startDate) query = query.gte('effective_date', params.startDate)
  if (params.endDate) query = query.lte('expected_return', params.endDate)
  // Training gap — rows with a non-null training_warning snapshot (assignment_order
  // movements filed with an incomplete/overdue enforced-training requirement).
  if (params.trainingGap) query = query.not('training_warning', 'is', null)
  // wide-scope-ok: scopeIds is supervisor-portal only (max 26); null for admins, so the filter is skipped
  if (scopeIds) query = query.in('detachment_id', scopeIds)

  // Per-token name-OR-code filter (see the Guard search block above).
  query = applyGuardSearch(query, guardSearch)

  // 'out' = applied movements of guards who are CURRENTLY out, filtered
  // directly on the view's guard_status column (employees.status, added by
  // migration 20260710150000) — no id lists, no cap, works scoped and
  // unscoped. Any other non-empty value is a direct review_status match.
  if (params.status === 'out') {
    query = query.in('guard_status', EMPLOYEE_OUT_STATUSES).in('review_status', APPLIED_OUT_REVIEW)
  } else if (params.status) {
    query = query.eq('review_status', params.status)
  }

  const from = (params.page - 1) * params.pageSize
  const to = from + params.pageSize - 1
  query = query.range(from, to)

  const [{ data: rowsRaw, count, error: listError, status: listStatus }, { data: adminProfiles }] = await Promise.all([
    query,
    adminProfilesPromise,
  ])

  // A failed list read is not "0 records" (the page would show an all-clear): hand the error up. supabase-js can resolve
  // a network failure as { data: null, error: null, status: 0 }: that is a failed read too.
  if (listError || listStatus === 0 || !rowsRaw) {
    console.error('[records-query] list read failed', { code: listError?.code })
    return { rows: [], total: 0, error: RECORDS_LOAD_FAILED_MESSAGE }
  }

  const rawRows = (rowsRaw ?? []) as any[]

  // Hydrate guard names. Submitter / reviewer / editor names come from
  // the userIdToName map below (keyed by auth.users.id).
  const employeeIds = Array.from(
    new Set(rawRows.map((r) => r.guard_id).filter(Boolean)),
  )

  // Resolve display names for the three audit auth users (submitter,
  // reviewer, editor) via the canonical chunk-safe resolver — up to 3 auth
  // ids per row × 200-row pages can exceed the 50-id .in() URL-safety rule.
  // Independent of the guard hydration — run in parallel.
  const submitterAuthIds = Array.from(new Set([
    ...rawRows.map((r) => r.submitted_by),
    ...rawRows.map((r) => r.reviewer_id),
    ...rawRows.map((r) => r.edited_by),
  ].filter(Boolean) as string[]))

  // contact_number is closed to `authenticated` by the employees column grant
  // — read separately with the service-role client. The parent view query
  // above stays on the session client: `guard_movement_reports` is
  // supervisor-row-scoped, and this loader is also called from the
  // detachment-scoped supervisors-portal Records tab.
  const [{ data: emps }, userIdToName, piiByGuard] = await Promise.all([
    employeeIds.length
      ? (supabase as any)
          .from('employees')
          .select('id, full_name, user_id, guard_code, position, detachment_id, photo_url')
          .in('id', employeeIds)
      : Promise.resolve({ data: [] }),
    resolveUserNames(supabase, submitterAuthIds),
    loadEmployeePii(
      employeeIds,
      ['contact_number'],
      "requireAdminSection('deployment') in app/dashboard/admin/deployment/layout.tsx, and requireSupervisorOrAdminPage() in supervisors-portal/layout.tsx",
    ),
  ])

  const empName = new Map<string, string>(
    ((emps ?? []) as any[]).map((e) => [e.id, e.full_name ?? '(unnamed)']),
  )
  const empCode = new Map<string, string>(
    ((emps ?? []) as any[]).map((e) => [e.id, e.guard_code ?? '']),
  )
  const empPosition = new Map<string, string>(
    ((emps ?? []) as any[]).map((e) => [e.id, e.position ?? '']),
  )
  const empPhoto = new Map<string, string | null>(
    ((emps ?? []) as any[]).map((e) => [e.id, e.photo_url ?? null]),
  )
  const empContact = new Map<string, string | null>(
    ((emps ?? []) as any[]).map((e) => [e.id, piiByGuard.get(e.id)?.contact_number ?? null]),
  )

  const adminUserIds = new Set<string>(((adminProfiles ?? []) as Array<{ id: string }>).map((p) => p.id))

  const rows: Row[] = rawRows.map((r) => ({
    id: r.id,
    movement_type: r.movement_type,
    guard_id: r.guard_id,
    guard_name: empName.get(r.guard_id) ?? '—',
    guard_code: empCode.get(r.guard_id) ?? '',
    guard_position: empPosition.get(r.guard_id) ?? '',
    guard_photo_url: empPhoto.get(r.guard_id) ?? null,
    guard_contact_number: empContact.get(r.guard_id) ?? null,
    detachment_id: r.detachment_id,
    detachment_name: r.detachment_name ?? '—',
    effective_date: r.effective_date,
    expected_return: r.expected_return ?? null,
    notes: r.notes ?? null,
    reviewer_notes: r.reviewer_notes ?? null,
    review_status: r.review_status,
    created_at: r.created_at,
    supervisor_name: r.submitted_by ? (userIdToName.get(r.submitted_by) ?? '—') : '—',
    submitted_by: r.submitted_by ?? null,
    reviewed_at: r.reviewed_at ?? null,
    reviewer_name: r.reviewer_id ? (userIdToName.get(r.reviewer_id) ?? null) : null,
    submitted_by_admin: r.submitted_by ? adminUserIds.has(r.submitted_by) : false,
    reviewer_is_admin:  r.reviewer_id  ? adminUserIds.has(r.reviewer_id)  : false,
    updated_at:         r.updated_at ?? null,
    edited_by_name:     r.edited_by ? (userIdToName.get(r.edited_by) ?? null) : null,
    edited_by_is_admin: r.edited_by ? adminUserIds.has(r.edited_by) : false,
    duplicate_of: r.duplicate_of ?? null,
    training_warning: r.training_warning ?? null,
    rbtd_is_discipline_case: r.rbtd_is_discipline_case ?? null,
    rbtd_violation_count: r.rbtd_violation_count ?? null,
  }))

  return { rows, total: count ?? 0 }
}
