// Everything the Supervisors tab needs, in one server-side load.
//
// This used to be spread across the detachment page's opening query wave (the
// assignable-employee picker options + the assignment rows) and the tab's own
// async render (allowance computation + audit log). All of it ran on every view
// of the detachment page even though Supervisors is not the default tab — 13
// queries for a panel most visits never open. It now runs only when the tab is
// opened; see SupervisorsTab.tsx and components/master-lists/TabActive.tsx.
import { createClient } from '@/lib/supabase/server'
import { computeAllowanceForDetachment, type ComputedSupervisorRow } from '@/lib/allowance/compute'
import { positionRank } from '@/lib/allowance/types'
import type { DetachmentHeadcount, TierRow } from '@/lib/allowance/types'
import type { HeadcountScope } from '@/lib/allowance/pool-scope'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { fetchAssignableEmployees, SUPPORT_JOB_TITLES } from '@/lib/detachments/assignable-employees'
import { todayPHT } from '@/lib/datetime/pht'
import { deriveSaChipEmployees, loadHeadChipInfo, type HeadChipInfo } from '@/lib/sa-scope/head-chips'
import { TERRITORY_CLIENTS } from '@/lib/sa-territories/clients'
import { loadStoreGroups } from '@/lib/store-groups/snapshot'
import { saEmployeeIdOf, saOtherGroups } from '@/lib/store-groups/sa-group-hint'
import { resolveCanEditGroups } from '@/lib/store-groups/server'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { passesSectionView } from '@/lib/admin-rbac/require'
import { profileName } from '@/lib/profiles/profile-names'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { countLedgerForStore, hasLiveRequirement, idofCoversStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import type { IdofEntry } from '@/types/master-lists'

export interface SupervisorOption {
  id: string
  full_name: string | null
  employee_type: 'supervisor' | 'sa' | 'guard'
  guard_code?: string | null
  position?: string | null
  start_date?: string | null
  status?: string | null
  awol_notice_sequence?: number | null
}

export interface AssignedSupervisor {
  employee_id: string
  position: string | null
  shift: string | null
  promotion_order_label: string | null
  start_date: string | null
  status?: string | null
  awol_notice_sequence?: number | null
}

/** One allowance-audit entry with its actor + employee names already resolved,
 *  so the panel that renders it can be a plain client component. */
export interface AllowanceAuditEntry {
  id: number
  changed_at: string
  op: 'INSERT' | 'UPDATE' | 'DELETE'
  changed_fields: string[] | null
  old_row: Record<string, unknown> | null
  new_row: Record<string, unknown> | null
  actorName: string
  employeeName: string
}

/** What the viewer can do about the store's group: the Manpower page's own control, or why not (issue #3473). */
export type SaGroupMove =
  | { kind: 'link'; href: string; label: string }
  /** The store has no live staffing requirement today, so the Manpower pages do not list it: there is no row to move. */
  | { kind: 'no_requirement' }
  /** The viewer cannot open the Manpower page or cannot edit groups there. */
  | { kind: 'no_right' }

/** Shown for a McDo / Planet Sports store whose SA keeps other stores in a group this store is not in (issue #3447). */
export interface SaGroupHint {
  saName: string
  /** Groups of the SA's other active stores, sorted. */
  groups: number[]
  move: SaGroupMove
}

export interface SupervisorsTabData {
  /** Today in PHT (YYYY-MM-DD) — resolved on the server so the tenure badge and
   *  a new row's default Start Date are stable across SSR/hydration. */
  today: string
  supervisors: SupervisorOption[]
  assignedSupervisors: AssignedSupervisor[]
  /** Supervisors/SAs/support staff whose employees.detachment_id is THIS site but who have no
   *  detachment_supervisors row for it — they cannot see the site in their
   *  portal, so they cannot file its DAR or inspections. */
  postedUnassigned: SupervisorOption[]
  rows: ComputedSupervisorRow[]
  headcount: DetachmentHeadcount
  /** Pool context of this detachment's headcount (plan E2): own, a main pooled with subs, or a sub of a pool. */
  headcountScope: HeadcountScope
  tiers: TierRow[]
  audit: AllowanceAuditEntry[]
  /** Head-SA chips by employee id. Only SAs on this tab are looked up; {} when none / on error. */
  headChips: Record<string, HeadChipInfo>
  /** null when there is nothing to say (other client, no SA, store already grouped with its SA's stores) or the groups could not be read. */
  saGroupHint: SaGroupHint | null
}

// Shift ordering inside a position group: DS, then NS, then roving / unset.
const shiftRank = (s: string | null): number => (s === 'DS' ? 0 : s === 'NS' ? 1 : 2)

type SupEmp = {
  id: string
  full_name: string | null
  employee_type: 'supervisor' | 'sa' | 'guard'
  guard_code?: string | null
  position?: string | null
  status?: string | null
  awol_notice_sequence?: number | null
}

/** The people a supervisor can be picked from: assignable minus permanent-out, each with their per-person Start Date.
 *  `strict` throws on a failed read: a missing Start Date would prefill today and then overwrite the stored one. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadPickerPeople(supabase: any, opts: { strict?: boolean } = {}) {
  const [assignable, startDateRes] = await Promise.all([
    fetchAssignableEmployees<SupEmp>(supabase, opts),
    // 52 rows org-wide — cheaper to read whole than to filter by a few hundred ids.
    supabase.from('supervisor_profiles').select('employee_id, start_date'),
  ])
  if (opts.strict && startDateRes.error) throw new Error('Could not load the supervisor start dates.')
  const startDateByEmp = new Map<string, string | null>(
    ((startDateRes.data ?? []) as { employee_id: string; start_date: string | null }[])
      .map((p) => [p.employee_id, p.start_date ?? null]),
  )
  // Picker options exclude permanent-out people: assigning one would create a
  // row that's hidden from the editable list (permanent-out filter below) and
  // preserved forever by the save-guard — i.e. invisible and un-removable.
  const supervisors: SupervisorOption[] = assignable
    .filter((s) => !isPermanentOutStatus(s.status))
    .map((s) => ({ ...s, start_date: startDateByEmp.get(s.id) ?? null }))
  return { assignable, startDateByEmp, supervisors }
}

export type NewDetachmentSupervisors = Pick<SupervisorsTabData, 'today' | 'supervisors'>

/** What "Add Detachment" needs of this tab: the picker list only, no assignments, allowance or audit. */
export async function loadNewDetachmentSupervisorOptions(): Promise<NewDetachmentSupervisors> {
  const supabase = await createClient()
  const { supervisors } = await loadPickerPeople(supabase, { strict: true })
  return { today: todayPHT(), supervisors }
}

export async function loadSupervisorsTabData(detachmentId: string): Promise<SupervisorsTabData> {
  const supabase = await createClient()
  const today = todayPHT()

  type AssignmentRow = {
    employee_id: string
    position: string | null
    shift: string | null
    promotion_order_label: string | null
  }

  const [{ assignable, startDateByEmp, supervisors }, assignmentsRes, allowance, audit, postedRes] = await Promise.all([
    loadPickerPeople(supabase),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('detachment_supervisors')
      .select('employee_id, position, shift, promotion_order_label')
      .eq('detachment_id', detachmentId),
    computeAllowanceForDetachment({ detachmentId }),
    loadAllowanceAudit(supabase, detachmentId),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('employees')
      .select('id, full_name, employee_type, guard_code, position, status')
      .eq('detachment_id', detachmentId)
      // Match the picker's eligibility: support positions remain guard-typed.
      .or(`employee_type.in.(supervisor,sa),position.in.(${SUPPORT_JOB_TITLES.map((title) => `"${title}"`).join(',')})`),
  ])

  // A failed read must not look like an empty roster: the table would render empty and post supervisors_loaded=1, and the
  // next unrelated save would delete every real assignment. Throwing shows the tab's load-error box instead.
  if (assignmentsRes.error) throw new Error('Could not load the supervisor assignments.')
  const assignments = (assignmentsRes.data ?? []) as AssignmentRow[]
  const statusByEmp = new Map(
    assignable.map((s) => [s.id, { status: s.status ?? null, awol_notice_sequence: s.awol_notice_sequence ?? null }]),
  )

  // Assigned rows carry each person's live status for the Status column, and
  // permanent-out people are hidden from the editable list (kept in the DB; the
  // Save-guard in updateDetachment preserves them across saves).
  const nameById = new Map(supervisors.map((s) => [s.id, (s.full_name ?? '').toLowerCase()]))
  const assignedSupervisors = assignments
    .map((a) => {
      const st = statusByEmp.get(a.employee_id)
      return {
        ...a,
        start_date: startDateByEmp.get(a.employee_id) ?? null,
        status: st?.status ?? null,
        awol_notice_sequence: st?.awol_notice_sequence ?? null,
      }
    })
    .filter((a) => !isPermanentOutStatus(a.status))
    // Sort BOTH sections by the canonical position order (DC → ADC → Supervisor
    // → Supervisor Reliever → Safety Marshal → Security Assistant), then shift,
    // then name — so the assignment table and the Allowance table read in the
    // same command order.
    .sort((a, b) => {
      const pr = positionRank(a.position) - positionRank(b.position)
      if (pr !== 0) return pr
      const sr = shiftRank(a.shift) - shiftRank(b.shift)
      if (sr !== 0) return sr
      return (nameById.get(a.employee_id) ?? '').localeCompare(nameById.get(b.employee_id) ?? '')
    })

  // "Posted here" (employees.detachment_id) and "assigned here"
  // (detachment_supervisors) are different facts, and only the second one
  // grants portal access. The gap is invisible everywhere else in the app.
  const assignedIds = new Set(assignments.map((a) => a.employee_id))
  const postedUnassigned: SupervisorOption[] = ((postedRes.data ?? []) as SupEmp[])
    .filter((e) => !assignedIds.has(e.id))
    .filter((e) => !isPermanentOutStatus(e.status))
    .map((e) => ({ ...e, start_date: startDateByEmp.get(e.id) ?? null }))
    .sort((a, b) => (a.full_name ?? '').localeCompare(b.full_name ?? ''))

  const rows = [...allowance.rows].sort((a, b) => {
    const pr = positionRank(a.position) - positionRank(b.position)
    if (pr !== 0) return pr
    const sr = shiftRank(a.shift) - shiftRank(b.shift)
    if (sr !== 0) return sr
    return (a.full_name ?? '').localeCompare(b.full_name ?? '')
  })

  // Head-SA chips: only for the SAs shown here (position Security Assistant, or typed 'sa'), and no
  // query at all when there is none. Never throws — a failed read just means no chips.
  const typeById = new Map(assignable.map((s) => [s.id, s.employee_type]))
  const saRows = deriveSaChipEmployees(rows, typeById, statusByEmp)
  const headChips = await loadHeadChipInfo(supabase, saRows)

  const saGroupHint = await loadSaGroupHint(supabase, detachmentId, supervisors, today)

  return {
    today,
    supervisors,
    assignedSupervisors,
    postedUnassigned,
    rows,
    headcount: allowance.headcount,
    headcountScope: allowance.headcountScope,
    // computeAllowanceForDetachment already loaded the active tier version to do
    // its own math — reuse it rather than paying a second loadActiveTiers round
    // trip for the same rows.
    tiers: allowance.tiers,
    audit,
    headChips,
    saGroupHint,
  }
}

/**
 * Only the clients that have a Manpower page with Assign group (TERRITORY_CLIENTS). A failed read means no hint, never a broken tab.
 * The "use <button> on the Manpower page" instruction is given only when it leads somewhere (issue #3473): the Manpower page lists a
 * store only while it has a live staffing requirement (hasLiveRequirement over the count ledger, as the page computes it), and shows
 * its group control only to a viewer who passes the page's own gates (requireSectionViewPage('reports-sa') = passesSectionView, and
 * resolveCanEditGroups). Otherwise the hint keeps the group information and says why there is nothing to click.
 * Exported for its test.
 */
export async function loadSaGroupHint(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  detachmentId: string,
  supervisors: SupervisorOption[],
  today: string,
): Promise<SaGroupHint | null> {
  try {
    const { data, error } = await supabase
      .from('detachments')
      .select('client_id, status, ds_count, ns_count, start_date, clients(name)')
      .eq('id', detachmentId)
      .maybeSingle()
    if (error) throw error
    const row = data as {
      client_id: string | null
      status: string
      ds_count: number | null
      ns_count: number | null
      start_date: string | null
      clients: { name: string } | null
    } | null
    const config = Object.values(TERRITORY_CLIENTS).find((c) => c.clientName === row?.clients?.name)
    if (!row?.client_id || !config) return null
    const snapshot = await loadStoreGroups(supabase, row.client_id)
    const groups = saOtherGroups(snapshot, detachmentId)
    const saId = saEmployeeIdOf(snapshot, detachmentId)
    const saName = saId ? supervisors.find((s) => s.id === saId)?.full_name : null
    if (!groups || !saName) return null

    // The same test as the Manpower pages' branch list: an active store whose count ledger nets to a requirement on some day of this week.
    const { data: idofData, error: idofError } = await supabase.from('idof_entries').select('*').eq('detachment_id', detachmentId)
    if (idofError) throw idofError
    const idofs = (idofData ?? []) as IdofEntry[]
    const live =
      (DETACHMENT_ACTIVE_STATUSES as readonly string[]).includes(row.status) &&
      hasLiveRequirement(
        countLedgerForStore(
          idofs,
          { id: detachmentId, ds_count: row.ds_count, ns_count: row.ns_count, status: row.status, start_date: row.start_date },
          idofCoversStore(idofs),
        ),
        today,
      )
    if (!live) return { saName, groups, move: { kind: 'no_requirement' } }

    const access = await getAdminAccess()
    const canUse =
      !!access &&
      passesSectionView(access, 'reports-sa') &&
      (await resolveCanEditGroups(supabase, { isAdmin: access.isAdmin, isSa: access.roles.includes('sa'), adminAccess: access, clientId: row.client_id }))
    return {
      saName,
      groups,
      move: canUse ? { kind: 'link', href: config.manpowerHref, label: config.manpowerMoveLabel } : { kind: 'no_right' },
    }
  } catch (error) {
    console.warn('[store-groups] SA group hint failed; showing none', { error })
    return null
  }
}

/** Last 50 allowance changes for a detachment, with actor + employee names
 *  resolved. */
async function loadAllowanceAudit(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  detachmentId: string,
): Promise<AllowanceAuditEntry[]> {
  type AuditRow = {
    id: number
    changed_at: string
    changed_by: string | null
    employee_id: string
    op: 'INSERT' | 'UPDATE' | 'DELETE'
    old_row: Record<string, unknown> | null
    new_row: Record<string, unknown> | null
    changed_fields: string[] | null
  }

  const { data: rows } = await supabase
    .from('detachment_supervisor_allowance_audit')
    .select('id, changed_at, changed_by, employee_id, op, old_row, new_row, changed_fields')
    .eq('detachment_id', detachmentId)
    .order('changed_at', { ascending: false })
    .limit(50)

  const audit = (rows ?? []) as AuditRow[]
  if (audit.length === 0) return []

  const userIds = Array.from(new Set(audit.map((a) => a.changed_by).filter(Boolean) as string[]))
  const employeeIds = Array.from(new Set(audit.map((a) => a.employee_id)))

  const [profilesRes, employeesRes] = await Promise.all([
    userIds.length > 0
      ? supabase.from('profiles').select('id, full_name, first_name, last_name').in('id', userIds)
      : Promise.resolve({ data: [] }),
    employeeIds.length > 0
      ? supabase.from('employees').select('id, full_name').in('id', employeeIds)
      : Promise.resolve({ data: [] }),
  ])

  const actorName = new Map<string, string>()
  for (const p of (profilesRes.data ?? []) as { id: string; full_name: string | null; first_name: string | null; last_name: string | null }[]) {
    actorName.set(p.id, profileName(p) ?? 'Unknown user')
  }
  const employeeName = new Map<string, string>()
  for (const e of (employeesRes.data ?? []) as { id: string; full_name: string | null }[]) {
    employeeName.set(e.id, e.full_name || '—')
  }

  return audit.map((row) => ({
    id: row.id,
    changed_at: row.changed_at,
    op: row.op,
    changed_fields: row.changed_fields,
    old_row: row.old_row,
    new_row: row.new_row,
    actorName: row.changed_by ? (actorName.get(row.changed_by) ?? 'Unknown user') : 'System',
    employeeName: employeeName.get(row.employee_id) ?? '—',
  }))
}
