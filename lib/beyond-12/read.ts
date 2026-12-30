// Server-only loaders for the Beyond 12 / Unmanned Post report pages. Reads go through the RLS-scoped client (the SELECT policy is
// unchanged); what the caller may DO (edit, acknowledge, reopen) is worked out here for the page's buttons, and is enforced again by the
// database functions when the button is pressed.
import 'server-only'

import { requireSupervisorOrAdmin, type SupervisorPortalAccess } from '@/lib/auth'
import { canEditSection, getAdminAccess, type AdminAccess } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { periodLockState } from '@/lib/dtr-scope'
import { dtrEntryHours } from '@/lib/dtr/hours'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { isUuid } from '@/lib/uuid'
import type { Beyond12Dept, Beyond12Hours } from '@/types/reports'
import type { Beyond12Report } from './types'

export type Beyond12View = {
  row: Beyond12Hours
  guardName: string | null
  recalledGuardName: string | null
  detachmentName: string | null
  /** Who acknowledged, by name (null when unknown or not yet acknowledged). */
  ackNames: { deployment: string | null; manhour: string | null }
  /** Who made the last edit / the last reopen, by name (null when the name cannot be read: the page says "someone"). */
  audit: { editedByName: string | null; reopenedByName: string | null }
  /** The text builder's input (ISO instants, names). */
  report: Beyond12Report
  /** Raw database string; hand it back untouched when saving or acknowledging. */
  updatedAt: string
  canEdit: boolean
  /** Departments this caller may acknowledge right now (Final, not yet acknowledged by that department). */
  canAck: Beyond12Dept[]
  canReopen: boolean
  /** What pay counts for this shift when its time record comes from the DAR (20270315110000); null = nothing to say, or unreadable. */
  darHours: { counted: number; onDuty: number; note: DarHoursNote | null } | null
}

/** What the page may say beside the hours: null = show them with no claim. */
export type DarHoursNote = 'closed' | 'counted' | 'waiting' | 'not_updated'

export type Beyond12ListFilters = {
  status: 'pending' | 'acknowledged' | 'all'
  type: string
  stage: 'all' | 'initial' | 'final'
  awaiting: 'none' | 'deployment' | 'manhour' | 'any'
}

export type Beyond12ListRow = {
  id: string
  report_type: Beyond12Hours['report_type']
  stage: Beyond12Hours['stage']
  filed_via: Beyond12Hours['filed_via']
  review_status: Beyond12Hours['review_status']
  incident_date: string
  guardName: string | null
  detachmentName: string | null
  deployment_ack_at: string | null
  manhour_ack_at: string | null
}

const VIEW_SELECT =
  '*, guard:employees!beyond_12_hours_guard_id_fkey(full_name), recalled:employees!beyond_12_hours_recalled_guard_id_fkey(full_name), detachment:detachments!detachment_id(name)'

async function supervisorAccessOrNull(): Promise<SupervisorPortalAccess | null> {
  try {
    return await requireSupervisorOrAdmin()
  } catch (error) {
    if (isNextRedirect(error)) throw error
    return null
  }
}

/** Holds the department: its classification, its manager seat, or a Super Admin / Department Manager. */
export function holdsDept(access: AdminAccess, dept: Beyond12Dept): boolean {
  return (
    access.classifications.includes(dept as never) ||
    access.managerClassifications.includes(dept as never) ||
    access.isSuperAdmin ||
    access.isDepartmentManager
  )
}

/** What the caller may do with a row. Pure so it can be tested without a database. */
export function beyond12Caps(
  row: Pick<Beyond12Hours, 'stage' | 'filed_via' | 'detachment_id' | 'deployment_ack_at' | 'manhour_ack_at'>,
  supervisor: Pick<SupervisorPortalAccess, 'isAdmin' | 'detachmentIds'> | null,
  admin: AdminAccess | null,
): { canEdit: boolean; canAck: Beyond12Dept[]; canReopen: boolean } {
  const supervised = row.filed_via === 'supervisor' // old guard rows are read-only for everyone
  const closed = !!row.deployment_ack_at && !!row.manhour_ack_at
  const covers = !!supervisor && (supervisor.isAdmin || (!!row.detachment_id && supervisor.detachmentIds.includes(row.detachment_id)))
  // beyond12__writer (file / update / reopen / search): an admin-tier caller also needs the 'reports-supervisor' section write gate
  // (beyond12__can_edit_section = canEditSection). A supervisor is not narrowed by it; acknowledge is department gated, not section gated.
  const tier = !!admin?.isAdmin || !!supervisor?.isAdmin
  const sectionWrite = !tier || canEditSection(admin, 'reports-supervisor')
  const canAck: Beyond12Dept[] = []
  if (supervised && row.stage === 'final' && admin?.isAdmin) {
    if (!row.deployment_ack_at && holdsDept(admin, 'deployment')) canAck.push('deployment')
    if (!row.manhour_ack_at && holdsDept(admin, 'manhour')) canAck.push('manhour')
  }
  return { canEdit: supervised && !closed && covers && sectionWrite, canAck, canReopen: supervised && closed && !!admin?.isAdmin && sectionWrite }
}

/** Names of the people who acknowledged. A name that cannot be read just shows as "Acknowledged" (never blocks the page). */
async function loadAckNames(supabase: unknown, ids: Array<string | null>): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((i): i is string => !!i))]
  const names = new Map<string, string>()
  if (wanted.length === 0) return names
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).from('profiles').select('id, full_name').in('id', wanted)
  if (error || !Array.isArray(data)) return names
  for (const r of data as Array<{ id: string; full_name: string | null }>) if (r.full_name) names.set(r.id, r.full_name)
  return names
}

/**
 * The counted and on-duty hours of the DAR record behind a supervisor's Beyond 12 report. A failed or partial read claims nothing: never a
 * wrong figure. A hand-edited record is left out, as an acknowledgement does not change it.
 */
async function loadDarHours(supabase: Awaited<ReturnType<typeof createClient>>, row: Beyond12Hours): Promise<Beyond12View['darHours']> {
  if (row.filed_via !== 'supervisor' || row.report_type !== 'beyond_12_hours' || !row.detachment_id) return null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('dtr_entries')
    .select('source, status, shift, hours_worked, hours_rendered, manually_edited_at')
    .eq('guard_id', row.guard_id)
    .eq('work_date', row.incident_date)
    .eq('detachment_id', row.detachment_id)
    .maybeSingle()
  if (error) {
    console.error('[beyond12] counted hours read failed', { reportId: row.id, error })
    return null
  }
  if (!data || data.source !== 'dar' || data.status !== 'present' || data.manually_edited_at || data.hours_worked == null) return null
  // The report approves time on its own shift only (dar__credited_hours): the other shift's hours say nothing about it.
  if (row.shift && data.shift && data.shift !== (row.shift === 'day' ? 'DS' : 'NS')) return null
  const hours = { counted: dtrEntryHours(data), onDuty: Number(data.hours_worked) }
  return { ...hours, note: await darHoursNote(supabase, row, data.shift, hours) }
}

/**
 * Whether the stored counted hours are what the rule gives now (dar__credited_hours: the clock capped at the scheduled hours plus the longest
 * acknowledged extra of the shift). They are not after an approval or reopen made while the pay period was closed, until a Recalculate.
 */
async function darHoursNote(
  supabase: Awaited<ReturnType<typeof createClient>>,
  row: Beyond12Hours,
  cellShift: 'DS' | 'NS' | null,
  hours: { counted: number; onDuty: number },
): Promise<DarHoursNote | null> {
  const lock = await periodLockState(supabase, row.detachment_id!, row.incident_date)
  if (lock === 'closed') return 'closed'
  if (lock === 'unknown') {
    console.error('[beyond12] counted hours period check failed', { reportId: row.id })
    return null
  }
  const [owned, scheduled, approved] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).rpc('dar_owns_hours', { p_detachment_id: row.detachment_id, p_work_date: row.incident_date }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).rpc('prescribed_hours_for_shift', { p_detachment_id: row.detachment_id, p_work_date: row.incident_date, p_shift: cellShift }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('beyond_12_hours')
      .select('shift, regular_end_at, time_out_at')
      .eq('report_type', 'beyond_12_hours')
      .eq('filed_via', 'supervisor')
      .eq('stage', 'final')
      .eq('review_status', 'acknowledged')
      .eq('guard_id', row.guard_id)
      .eq('detachment_id', row.detachment_id)
      .eq('incident_date', row.incident_date),
  ])
  const failed = owned.error ?? scheduled.error ?? approved.error
  if (failed) {
    console.error('[beyond12] counted hours rule read failed', { reportId: row.id, error: failed })
    return null
  }
  if (owned.data !== true || scheduled.data == null) return null
  const reportShift = cellShift === 'DS' ? 'day' : cellShift === 'NS' ? 'night' : null
  const extra = ((approved.data ?? []) as Array<{ shift: string | null; regular_end_at: string | null; time_out_at: string | null }>)
    .filter((r) => r.regular_end_at && r.time_out_at && (!r.shift || !reportShift || r.shift === reportShift))
    .reduce((max, r) => Math.max(max, (Date.parse(r.time_out_at!) - Date.parse(r.regular_end_at!)) / 3_600_000), 0)
  // counted is stored to 2 decimals
  if (Math.abs(hours.counted - Math.min(hours.onDuty, Number(scheduled.data) + extra)) > 0.0051) return 'not_updated'
  return row.review_status === 'acknowledged' ? 'counted' : 'waiting'
}

export async function getBeyond12ForView(id: string): Promise<Beyond12View | null> {
  if (!isUuid(id)) return null
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).from('beyond_12_hours').select(VIEW_SELECT).eq('id', id).maybeSingle()
  if (error) throw new Error('Could not load this report.')
  if (!data) return null
  const { guard, recalled, detachment, ...rest } = data as Beyond12Hours & {
    guard: { full_name: string } | null
    recalled: { full_name: string } | null
    detachment: { name: string } | null
  }
  const row = rest as Beyond12Hours
  const [supervisor, admin] = await Promise.all([supervisorAccessOrNull(), getAdminAccess()])
  const caps = beyond12Caps(row, supervisor, admin)
  const [ackNames, darHours] = await Promise.all([
    loadAckNames(supabase, [row.deployment_ack_by, row.manhour_ack_by, row.updated_by, row.reopened_by]),
    loadDarHours(supabase, row),
  ])
  return {
    row,
    guardName: guard?.full_name ?? null,
    recalledGuardName: recalled?.full_name ?? null,
    detachmentName: detachment?.name ?? null,
    ackNames: { deployment: row.deployment_ack_by ? (ackNames.get(row.deployment_ack_by) ?? null) : null, manhour: row.manhour_ack_by ? (ackNames.get(row.manhour_ack_by) ?? null) : null },
    audit: {
      editedByName: row.updated_by ? (ackNames.get(row.updated_by) ?? null) : null,
      reopenedByName: row.reopened_by ? (ackNames.get(row.reopened_by) ?? null) : null,
    },
    report: {
      id: row.id,
      report_type: row.report_type,
      stage: row.stage,
      guard_id: row.guard_id,
      guard_name: guard?.full_name ?? null,
      detachment_name: detachment?.name ?? null,
      incident_date: row.incident_date,
      shift: row.shift,
      post_assigned: row.post_assigned,
      reason: row.reason,
      regular_end_at: row.regular_end_at,
      time_out_at: row.time_out_at,
      recalled_guard_id: row.recalled_guard_id,
      recalled_guard_name: recalled?.full_name ?? null,
      recalled_at: row.recalled_at,
      recalled_time_in_at: row.recalled_time_in_at,
      recalled_duty_end_at: row.recalled_duty_end_at,
      unmanned_from_at: row.unmanned_from_at,
      hazard_pay: row.hazard_pay,
      reported_by_name: row.reported_by_name,
      // `=== true`: the column may not be there yet (the code is deployed before the migration is applied).
      no_guard_recalled: row.no_guard_recalled === true,
    },
    updatedAt: row.updated_at,
    darHours,
    ...caps,
  }
}

export const BEYOND_12_LIST_LIMIT = 200

const STATUSES = ['pending', 'acknowledged', 'all'] as const
const TYPES = ['beyond_12_hours', 'unmanned_post'] as const
const STAGES = ['initial', 'final'] as const
const AWAITING = ['deployment', 'manhour', 'any'] as const

const pick = <T extends string>(allowed: readonly T[], raw: unknown): T | null => (allowed as readonly string[]).includes(raw as string) ? (raw as T) : null

/** Turns the page's raw query-string values into filters the query can trust: anything unknown falls back to the default. */
export function normalizeListFilters(raw: { status?: unknown; type?: unknown; stage?: unknown; awaiting?: unknown }): Beyond12ListFilters {
  return {
    status: pick(STATUSES, raw.status) ?? 'pending',
    type: pick(TYPES, raw.type) ?? 'all',
    stage: pick(STAGES, raw.stage) ?? 'all',
    awaiting: pick(AWAITING, raw.awaiting) ?? 'none',
  }
}

/**
 * The newest `BEYOND_12_LIST_LIMIT` reports. `submittedBy` narrows to one person's own rows (a guard sees only theirs). The filters are
 * normalised here too: whatever a caller passes, an unknown value never reaches the query.
 */
export async function listBeyond12(
  raw: Beyond12ListFilters,
  opts: { submittedBy?: string } = {},
): Promise<{ rows: Beyond12ListRow[]; truncated: boolean }> {
  const filters = normalizeListFilters(raw)
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let q = (supabase as any)
    .from('beyond_12_hours')
    .select('id, report_type, stage, filed_via, review_status, incident_date, deployment_ack_at, manhour_ack_at, guard:employees!beyond_12_hours_guard_id_fkey(full_name), detachment:detachments!detachment_id(name)')
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(BEYOND_12_LIST_LIMIT)
  if (opts.submittedBy) q = q.eq('submitted_by', opts.submittedBy)
  if (filters.status !== 'all') q = q.eq('review_status', filters.status)
  if (filters.type !== 'all') q = q.eq('report_type', filters.type)
  if (filters.stage !== 'all') q = q.eq('stage', filters.stage)
  // Old guard rows have no acknowledgements to wait for, so "awaiting" never lists them.
  if (filters.awaiting === 'deployment') q = q.eq('filed_via', 'supervisor').eq('stage', 'final').is('deployment_ack_at', null)
  if (filters.awaiting === 'manhour') q = q.eq('filed_via', 'supervisor').eq('stage', 'final').is('manhour_ack_at', null)
  // 'any' = waiting on EITHER department: the same predicate as the dashboard card's combined count for a viewer holding both.
  if (filters.awaiting === 'any') q = q.eq('filed_via', 'supervisor').eq('stage', 'final').or('deployment_ack_at.is.null,manhour_ack_at.is.null')
  const { data, error } = await q
  if (error) throw new Error('Could not load Beyond 12 Hours reports.')
  const list = (data ?? []) as Array<Omit<Beyond12ListRow, 'guardName' | 'detachmentName'> & { guard: { full_name: string } | null; detachment: { name: string } | null }>
  return {
    rows: list.map(({ guard, detachment, ...r }) => ({ ...r, guardName: guard?.full_name ?? null, detachmentName: detachment?.name ?? null })),
    truncated: list.length >= BEYOND_12_LIST_LIMIT,
  }
}
