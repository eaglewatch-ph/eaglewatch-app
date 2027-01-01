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
import type { AllowanceRow, DetachmentHeadcount, TierRow } from '@/lib/allowance/types'
import { allowanceKey, type HeadcountScope } from '@/lib/allowance/pool-scope'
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
import type { IdofEntry, SupervisorDayOff } from '@/types/master-lists'
import { loadSupervisorChanges, type SupervisorChange } from '@/lib/employees/supervisor-changes'
import { selectAllInChunks, selectInChunksStrict } from '@/lib/supabase/chunked-in'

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

/** Another site the person is assigned to, for "change those too?". */
export interface OtherSite {
  detachment_id: string
  detachment_name: string
  position: string | null
  position_since: string | null
}

/** What the tab knows about a person beyond their row here. */
export interface TabPersonDetail {
  /** Start of the open position period at this site; null = not recorded. */
  position_since: string | null
  /** supervisor_profiles.start_date. */
  supervisor_since: string | null
  /** employees.start_date. */
  joined_on: string | null
  other_sites: OtherSite[]
  /** The amounts on file for this site, as a save compares them; null = no allowance row. */
  stored: StoredAmounts | null
}

export type StoredAmounts = Pick<AllowanceRow, 'client_subsidized' | 'agency_subsidized' | 'standard_override'>

export interface SupervisorsTabData {
  /** For the panel heading and the removal question. */
  detachmentName: string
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
  /** By employee id: everyone assigned here or posted here and not assigned. */
  people: Record<string, TabPersonDetail>
  /** Position, addition, removal and role changes at this site, newest first. Allowance changes are in `audit`. */
  changes: SupervisorChange[]
  dayOff: SupervisorDayOff[] | null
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

/** The people a supervisor can be picked from: assignable minus permanent-out. A failed read throws. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadPickerPeople(supabase: any) {
  const assignable = await fetchAssignableEmployees<SupEmp>(supabase, { strict: true })
  // Picker options exclude permanent-out people: assigning one would create a row the tab hides.
  const supervisors: SupervisorOption[] = assignable.filter((s) => !isPermanentOutStatus(s.status))
  return { assignable, supervisors }
}

/** "Supervisor since" by employee id, for these people only. A failed read throws: a missing date must not look like none. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadSupervisorSince(supabase: any, ids: string[]): Promise<Map<string, string | null>> {
  const rows = await selectInChunksStrict<{ employee_id: string; start_date: string | null }>(ids, (chunk) =>
    supabase.from('supervisor_profiles').select('employee_id, start_date').in('employee_id', chunk))
  return new Map(rows.map((r) => [r.employee_id, r.start_date ?? null]))
}

export type NewDetachmentSupervisors = Pick<SupervisorsTabData, 'today' | 'supervisors'>

/** What "Add Detachment" needs of this tab: the picker list only, no assignments, allowance or audit. */
export async function loadNewDetachmentSupervisorOptions(): Promise<NewDetachmentSupervisors> {
  const supabase = await createClient()
  const { supervisors } = await loadPickerPeople(supabase)
  const since = await loadSupervisorSince(supabase, supervisors.map((p) => p.id))
  return { today: todayPHT(), supervisors: supervisors.map((p) => ({ ...p, start_date: since.get(p.id) ?? null })) }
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

  const [{ assignable, supervisors }, assignmentsRes, allowance, audit, postedRes, siteRes] = await Promise.all([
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
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('detachments').select('name, supervisor_day_off').eq('id', detachmentId).maybeSingle(),
  ])

  // A failed read must not look like an empty list: throwing shows the tab's load-error box instead.
  if (assignmentsRes.error) throw new Error('Could not load the supervisor assignments.')
  if (postedRes.error) throw new Error('Could not load the people posted here.')
  if (siteRes.error || !siteRes.data) throw new Error('Could not load the supervisor day-off.')
  const assignments = (assignmentsRes.data ?? []) as AssignmentRow[]
  const statusByEmp = new Map(
    assignable.map((s) => [s.id, { status: s.status ?? null, awol_notice_sequence: s.awol_notice_sequence ?? null }]),
  )

  const postedRows = (postedRes.data ?? []) as SupEmp[]
  const ids = [...new Set([...assignments.map((a) => a.employee_id), ...postedRows.map((e) => e.id)])]
  const [sinceByEmp, joinedRows, openRows, assignedRows, changes] = await Promise.all([
    loadSupervisorSince(supabase, ids),
    selectInChunksStrict<{ id: string; start_date: string | null }>(ids, (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('employees').select('id, start_date').in('id', chunk)),
    selectAllInChunks<{ id: number; employee_id: string; detachment_id: string | null; started_on: string | null }>(ids, (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('supervisor_position_history').select('id, employee_id, detachment_id, started_on').is('ended_on', null).in('employee_id', chunk)),
    selectAllInChunks<{ employee_id: string; detachment_id: string; position: string | null; detachments: { name: string | null } | null }>(ids, (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('detachment_supervisors').select('id, employee_id, detachment_id, position, detachments!detachment_id(name)').in('employee_id', chunk)),
    loadSupervisorChanges(supabase, { detachmentId }),
  ])
  const joinedByEmp = new Map(joinedRows.map((r) => [r.id, r.start_date ?? null]))
  const openSince = new Map(openRows.map((r) => [`${r.employee_id}:${r.detachment_id}`, r.started_on]))
  const people: Record<string, TabPersonDetail> = Object.fromEntries(ids.map((id) => [id, {
    position_since: openSince.get(`${id}:${detachmentId}`) ?? null,
    supervisor_since: sinceByEmp.get(id) ?? null,
    joined_on: joinedByEmp.get(id) ?? null,
    stored: allowance.storedByKey.get(allowanceKey(detachmentId, id)) ?? null,
    other_sites: assignedRows
      .filter((r) => r.employee_id === id && r.detachment_id !== detachmentId)
      .map((r) => ({
        detachment_id: r.detachment_id,
        detachment_name: r.detachments?.name ?? '—',
        position: r.position,
        position_since: openSince.get(`${id}:${r.detachment_id}`) ?? null,
      }))
      .sort((a, b) => a.detachment_name.localeCompare(b.detachment_name)),
  }]))

  // Assigned rows carry each person's live status, and permanent-out people are hidden from the list (kept in the database).
  const nameById = new Map(supervisors.map((s) => [s.id, (s.full_name ?? '').toLowerCase()]))
  const assignedSupervisors = assignments
    .map((a) => {
      const st = statusByEmp.get(a.employee_id)
      return {
        ...a,
        start_date: sinceByEmp.get(a.employee_id) ?? null,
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
  const postedUnassigned: SupervisorOption[] = postedRows
    .filter((e) => !assignedIds.has(e.id))
    .filter((e) => !isPermanentOutStatus(e.status))
    .map((e) => ({ ...e, start_date: sinceByEmp.get(e.id) ?? null }))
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
    detachmentName: (siteRes.data.name as string | null) ?? 'this site',
    supervisors: supervisors.map((p) => ({ ...p, start_date: sinceByEmp.get(p.id) ?? null })),
    people,
    changes,
    dayOff: (siteRes.data.supervisor_day_off as SupervisorDayOff[] | null) ?? null,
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

  const { data: rows, error } = await supabase
    .from('detachment_supervisor_allowance_audit')
    .select('id, changed_at, changed_by, employee_id, op, old_row, new_row, changed_fields')
    .eq('detachment_id', detachmentId)
    .order('changed_at', { ascending: false })
    .limit(50)
  if (error) throw new Error('Could not load the allowance changes.')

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

  if (('error' in profilesRes && profilesRes.error) || ('error' in employeesRes && employeesRes.error)) {
    throw new Error('Could not load the names on the allowance changes.')
  }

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

/** "Supervisor since" on file for someone about to be added; the save sends it back as the value seen. A failed read throws. */
export async function loadSupervisorSinceOnFile(employeeId: string): Promise<string | null> {
  const supabase = await createClient()
  return (await loadSupervisorSince(supabase, [employeeId])).get(employeeId) ?? null
}

/** What "Copy from another detachment" would put on one person here. */
export interface CopyAllowanceRow {
  employee_id: string
  client_subsidized: string | null
  agency_subsidized: string | null
}

/**
 * The source's amounts for today, matched to the people here by position and shift (position only for a Detachment
 * Commander and a Security Assistant), in list order. Only matched people are returned. A failed read throws.
 */
export async function loadCopyAllowanceRows(targetId: string, sourceId: string): Promise<CopyAllowanceRow[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = (await createClient()) as any
  const list = (id: string) => supabase.from('detachment_supervisors').select('employee_id, position, shift').eq('detachment_id', id)
  const [target, source, shown, computed] = await Promise.all([
    list(targetId), list(sourceId), computeAllowanceForDetachment({ detachmentId: targetId }), computeAllowanceForDetachment({ detachmentId: sourceId }),
  ])
  if (target.error || source.error) throw new Error('Could not load the supervisor assignments.')
  type Row = { employee_id: string; position: string | null; shift: string | null }
  const key = (r: Row) =>
    `${r.position}__${r.position === 'Detachment Commander' || r.position === 'Security Assistant' ? 'any' : r.shift ?? 'any'}`
  // Someone the allowance list leaves out (permanently out) takes no part on either side: they would use up a match.
  const targets = new Set(shown.rows.map((r) => r.employee_id))
  const amounts = new Map(computed.rows.map((r) => [r.employee_id, r]))
  const byKey = new Map<string, Row[]>()
  for (const r of ((source.data ?? []) as Row[]).filter((r) => amounts.has(r.employee_id))) byKey.set(key(r), [...(byKey.get(key(r)) ?? []), r])
  return ((target.data ?? []) as Row[]).filter((r) => targets.has(r.employee_id)).flatMap((t) => {
    const from = byKey.get(key(t))?.shift()
    if (!from) return []
    const stored = amounts.get(from.employee_id)
    return [{ employee_id: t.employee_id, client_subsidized: stored?.client_subsidized ?? null, agency_subsidized: stored?.agency_subsidized ?? null }]
  })
}
