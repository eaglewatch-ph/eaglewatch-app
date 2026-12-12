// lib/training/targeting-bulk.ts
// Bulk counterpart to lib/training/assignment.ts's per-employee resolvers.
//
// resolveEnrolledCurriculumIds runs 5 queries PER EMPLOYEE — fine for a portal
// page load, impossible for a nightly sweep or a coverage panel over 2,006
// active employees. This module loads the whole universe once (~6 queries) and
// then reuses the SAME pure matcher (matchAssignedCurricula) so the bulk answer
// and the per-employee answer can never disagree.
import { matchesAudience, type TrainingAudience } from '@/lib/training/dashboard-state'
import { matchAssignedCurricula, type CurriculumAssignmentRow } from '@/lib/training/assignment'

/** The minimum an employee must supply to be matched against assignments. */
export interface TargetingSubject {
  employeeId: string
  detachmentId: string | null
  clientId: string | null
  /** distinct detachment_supervisors.position values held at ANY detachment */
  positions: string[]
}

export interface BuildTargetingIndexInput {
  subjects: TargetingSubject[]
  assignments: CurriculumAssignmentRow[]
  defaultCurriculumId: string | null
}

/** Stable assignment order so the resolved id list — which ends up in cron
 *  output, CSV exports and notification payloads — never depends on the order
 *  PostgREST happened to return rows in. */
function stableAssignmentOrder(rows: CurriculumAssignmentRow[]): CurriculumAssignmentRow[] {
  const key = (a: CurriculumAssignmentRow) =>
    `${a.curriculumId}|${a.detachmentId ?? ''}|${a.clientId ?? ''}|${a.position ?? ''}`
  return [...rows].sort((a, b) => key(a).localeCompare(key(b)))
}

/**
 * PURE: employeeId → the curriculum ids that employee is targeted by, using
 * enroll-set semantics (default ⋃ detachment ⋃ client ⋃ position). Every
 * subject gets an entry, even when the list is empty, so callers can iterate
 * the index directly.
 */
export function buildTargetingIndex(input: BuildTargetingIndexInput): Map<string, string[]> {
  const assignments = stableAssignmentOrder(input.assignments)
  const alwaysOnCurriculumIds = input.defaultCurriculumId ? [input.defaultCurriculumId] : []
  const out = new Map<string, string[]>()
  for (const s of input.subjects) {
    out.set(s.employeeId, matchAssignedCurricula({
      alwaysOnCurriculumIds,
      detachmentId: s.detachmentId,
      clientId: s.clientId,
      positions: s.positions,
      assignments,
    }))
  }
  return out
}

// ── Server loader ────────────────────────────────────────────────────────────
// Everything below needs the service-role client. The module has no
// `import 'server-only'` on purpose so the pure builder above stays unit
// testable; do NOT import this file from a 'use client' module.
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses'

export interface TargetingEmployee extends TargetingSubject {
  fullName: string
  guardCode: string | null
  email: string | null
  status: string
  employeeType: string | null
  detachmentName: string | null
  /** owning client of the employee's detachment — the invite dialog cuts the
   *  drive by client, and it is the natural grouping for a coverage lens */
  clientName: string | null
  /** every auth user id linked to this employee (user_id ⋃ linked_user_ids) */
  userIds: string[]
}

export interface TargetingCurriculum {
  id: string
  name: string
  isDefault: boolean
}

export interface TargetingUniverse {
  /** active (non-terminal) employees, with everything needed to match + display */
  employees: TargetingEmployee[]
  /** active curricula, default first then by name */
  curricula: TargetingCurriculum[]
  /** employeeId → targeted curriculum ids (enroll-set semantics) */
  targeted: Map<string, string[]>
  /** employeeId → curriculum ids that already have a training_enrollments row */
  enrolled: Map<string, Set<string>>
}

export interface LoadTargetingUniverseArgs {
  /** Guards by default; null explicitly includes both audiences for enrollment backfills. */
  audience?: TrainingAudience | null
}

/** Load the active workforce for the requested audience plus every active curriculum assignment, and
 *  resolve who is targeted by what. ~6 round-trips regardless of headcount.
 *
 *  Scope note: "active" here means NOT one of the five terminal statuses
 *  (EMPLOYEE_INACTIVE_STATUSES) — the same denominator every other workforce
 *  KPI uses. Callers that need a narrower set (e.g. only reachable employees)
 *  filter the result themselves rather than pushing the filter into SQL, so
 *  the coverage panel can still report the excluded slice. */
export async function loadTargetingUniverse(
  admin: any,
  { audience = 'guards' }: LoadTargetingUniverseArgs = {},
): Promise<TargetingUniverse> {
  const [emps, dets, rosterRows, currRows, assignRows] = await Promise.all([
    fetchAllRows<any>(() => admin
      // pii-read: service-role — every caller passes createAdminClient(), behind requireSectionEdit('training') or the training cron
      .from('employees')
      .select('id, full_name, guard_code, email, status, employee_type, detachment_id, user_id, linked_user_ids')
      .not('status', 'in', PERMANENT_OUT_STATUS_IN_LIST)),
    // `clients(name)` is a bare embed on purpose: detachments has exactly one
    // FK to clients, so it does not need disambiguation.
    fetchAllRows<any>(() => admin.from('detachments').select('id, name, client_id, clients(name)')),
    // Default `id` tiebreak is correct here and MUST NOT be replaced with a
    // composite of the selected columns: (employee_id, position) is NOT unique
    // — 42 employees hold the same position at more than one detachment, which
    // is the normal shape of a roving supervisor. A non-unique tiebreak makes
    // OFFSET pages overlap and silently drops rows.
    fetchAllRows<any>(() => admin
      .from('detachment_supervisors')
      .select('employee_id, position')),
    fetchAllRows<any>(() => admin
      .from('training_curricula')
      .select('id, name, is_default')
      .eq('active', true)),
    fetchAllRows<any>(() => admin
      .from('training_curriculum_assignments')
      .select('curriculum_id, detachment_id, client_id, position, training_curricula!inner(active)')
      .eq('training_curricula.active', true)),
  ])

  const detById = new Map<string, { name: string; clientId: string | null; clientName: string | null }>(
    (dets ?? []).map((d: any) => [
      d.id,
      { name: d.name, clientId: d.client_id ?? null, clientName: (d.clients?.name as string | null) ?? null },
    ]),
  )

  const positionsByEmployee = new Map<string, Set<string>>()
  for (const r of rosterRows ?? []) {
    if (!r.position) continue
    const set = positionsByEmployee.get(r.employee_id) ?? new Set<string>()
    set.add(r.position)
    positionsByEmployee.set(r.employee_id, set)
  }

  const employees: TargetingEmployee[] = (emps ?? []).filter((e: any) =>
    audience === null || matchesAudience(e.status ?? 'unknown', audience),
  ).map((e: any) => {
    const det = e.detachment_id ? detById.get(e.detachment_id) : undefined
    // Multi-login guards: resolve by user_id OR linked_user_ids[] (the
    // aliasMatchOr invariant). An employee is "reachable" iff this is non-empty.
    const userIds = [
      ...(e.user_id ? [e.user_id as string] : []),
      ...(((e.linked_user_ids ?? []) as string[]).filter(Boolean)),
    ]
    return {
      employeeId: e.id as string,
      fullName: (e.full_name as string) ?? '',
      guardCode: (e.guard_code as string | null) ?? null,
      email: (e.email as string | null) ?? null,
      status: (e.status as string) ?? '',
      employeeType: (e.employee_type as string | null) ?? null,
      detachmentId: (e.detachment_id as string | null) ?? null,
      detachmentName: det?.name ?? null,
      clientId: det?.clientId ?? null,
      clientName: det?.clientName ?? null,
      positions: [...(positionsByEmployee.get(e.id) ?? [])],
      userIds: [...new Set(userIds)],
    }
  })

  const curricula: TargetingCurriculum[] = (currRows ?? [])
    .map((c: any) => ({ id: c.id as string, name: c.name as string, isDefault: !!c.is_default }))
    .sort((a: TargetingCurriculum, b: TargetingCurriculum) =>
      (Number(b.isDefault) - Number(a.isDefault)) || a.name.localeCompare(b.name))

  const assignments: CurriculumAssignmentRow[] = (assignRows ?? []).map((r: any) => ({
    curriculumId: r.curriculum_id as string,
    detachmentId: (r.detachment_id as string | null) ?? null,
    clientId: (r.client_id as string | null) ?? null,
    position: (r.position as string | null) ?? null,
  }))

  const targeted = buildTargetingIndex({
    subjects: employees,
    assignments,
    defaultCurriculumId: curricula.find((c) => c.isDefault)?.id ?? null,
  })

  // `training_enrollments` has a unique `id`, so the default tiebreak applies.
  const enrollmentRows = await fetchAllRows<any>(() => admin
    .from('training_enrollments')
    .select('employee_id, curriculum_id'))
  const enrolled = new Map<string, Set<string>>()
  for (const r of enrollmentRows ?? []) {
    const set = enrolled.get(r.employee_id) ?? new Set<string>()
    set.add(r.curriculum_id)
    enrolled.set(r.employee_id, set)
  }

  return { employees, curricula, targeted, enrolled }
}
