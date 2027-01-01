// lib/employees/supervisor-changes.ts
// The one list of "Promotions and changes": role changes (employee_classification_changes) and position changes
// (supervisor_position_history), for HR > Supervisors, the detachment's change list, the employee profile and the CSV.
// The loader takes the caller's client; the caller gates the page or action (without the view right the reads are empty).

import { employeeStatusText } from '@/lib/employees'
import { phtDateOf } from '@/lib/datetime/pht'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks, selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { profileName } from '@/lib/profiles/profile-names'
import { periodSiteName, type PositionHistoryRow } from './supervisor-periods'

export type SupervisorChangeKind = 'promotion' | 'demotion' | 'role' | 'position' | 'added' | 'removed' | 'moved'

/** The filter chips of the list. */
export type SupervisorChangeCategory = 'promotions' | 'positions' | 'detachments' | 'demotions_roles'

/** Which filter chip a kind of change belongs to. */
export const SUPERVISOR_CHANGE_CATEGORY: Record<SupervisorChangeKind, SupervisorChangeCategory> = {
  promotion: 'promotions',
  position: 'positions',
  // pii-read: open-columns — a filter chip's key, not a table
  added: 'detachments',
  // pii-read: open-columns — a filter chip's key, not a table
  removed: 'detachments',
  // pii-read: open-columns — a filter chip's key, not a table
  moved: 'detachments',
  demotion: 'demotions_roles',
  role: 'demotions_roles',
}

/** An employee_classification_changes row, with the site's name embedded. */
export interface ClassificationChangeRow {
  id: string
  employee_id: string
  from_type: string
  to_type: string
  direction: 'promote' | 'demote' | 'lateral'
  detachment_id: string | null
  detachments?: { name: string | null } | null
  position: string | null
  reason: string | null
  reason_added_by: string | null
  reason_added_at: string | null
  changed_at: string
  changed_by: string | null
}

/** A supervisor_exit_snapshots row: what says why a removal without a reason happened. */
export interface ExitSnapshotRow {
  employee_id: string
  detachment_id: string | null
  detachment_name: string | null
  exit_status: string
  exited_at: string
}

/** One line of the list. */
export interface SupervisorChangeEvent {
  /** Unique within one result. */
  key: string
  kind: SupervisorChangeKind
  /** PHT day, YYYY-MM-DD. */
  date: string
  employeeId: string
  detachmentId: string | null
  detachmentName: string | null
  /** 'moved' only: the site left. */
  fromDetachmentId: string | null
  fromDetachmentName: string | null
  fromPosition: string | null
  toPosition: string | null
  /** Role changes only (guard / supervisor / sa). */
  fromType: string | null
  toType: string | null
  reason: string | null
  /** Set on promotions, demotions and role changes: the row "Add reason" writes to. */
  classificationId: string | null
  reasonAddedBy: string | null
  reasonAddedAt: string | null
  /** A removal without a reason: what made it, the person leaving (e.g. "Resigned") or a role change the same day. */
  cause: string | null
  /** Login account that made the change; null when the app did. */
  actorId: string | null
}

const SA = 'Security Assistant'

const siteKey = (r: { detachment_id: string | null; detachment_name: string | null }) => r.detachment_id ?? `name:${r.detachment_name}`

/** A start and/or an end of periods that make one line. */
interface Step { start?: PositionHistoryRow; end?: PositionHistoryRow }

function stepEvent({ start, end }: Step): SupervisorChangeEvent {
  const row = (start ?? end)!
  const moved = !!start && !!end && siteKey(start) !== siteKey(end)
  const kind: SupervisorChangeKind = !end ? 'added' : !start ? 'removed' : moved ? 'moved' : 'position'
  return {
    key: `p:${start?.id ?? ''}:${end?.id ?? ''}`,
    kind,
    date: end ? end.ended_on! : (start!.started_on ?? phtDateOf(start!.created_at)),
    employeeId: row.employee_id,
    detachmentId: row.detachment_id,
    detachmentName: periodSiteName(row),
    fromDetachmentId: moved ? end!.detachment_id : null,
    fromDetachmentName: moved ? periodSiteName(end!) : null,
    fromPosition: end?.position ?? null,
    toPosition: start?.position ?? null,
    fromType: null,
    toType: null,
    reason: start?.reason ?? end?.end_reason ?? null,
    classificationId: null,
    reasonAddedBy: null,
    reasonAddedAt: null,
    cause: null,
    actorId: start?.created_by ?? end?.closed_by ?? null,
  }
}

function classificationEvent(c: ClassificationChangeRow, start?: PositionHistoryRow): SupervisorChangeEvent {
  return {
    key: `c:${c.id}`,
    kind: c.direction === 'promote' ? 'promotion' : c.direction === 'demote' ? 'demotion' : 'role',
    date: phtDateOf(c.changed_at),
    employeeId: c.employee_id,
    detachmentId: c.detachment_id,
    detachmentName: c.detachments?.name ?? (start ? periodSiteName(start) : null),
    fromDetachmentId: null,
    fromDetachmentName: null,
    fromPosition: null,
    toPosition: start?.position ?? c.position,
    fromType: c.from_type,
    toType: c.to_type,
    reason: c.reason?.trim() || null,
    classificationId: c.id,
    reasonAddedBy: c.reason_added_by,
    reasonAddedAt: c.reason_added_at,
    cause: null,
    actorId: c.changed_by,
  }
}

/** The status someone left with, when that is what ended this period: their last one at the site, with an exit saved for that
 *  site on or after its last day. */
function exitCause(end: PositionHistoryRow, periods: readonly PositionHistoryRow[], exits: readonly ExitSnapshotRow[]): string | null {
  const site = siteKey(end)
  const later = periods.some((p) => p.id !== end.id && p.employee_id === end.employee_id && siteKey(p) === site
    && (p.ended_on === null || p.ended_on > end.ended_on!))
  if (later) return null
  const exit = exits
    .filter((x) => x.employee_id === end.employee_id && siteKey(x) === site && phtDateOf(x.exited_at) >= end.ended_on!)
    .sort((a, b) => a.exited_at.localeCompare(b.exited_at))[0]
  return exit ? employeeStatusText(exit.exit_status) : null
}

/** A demotion or role change of the person on that day: it takes their assignments away, without writing a reason on them. */
function roleChangeCause(employeeId: string, date: string, changes: readonly ClassificationChangeRow[]): string | null {
  const change = changes.find((c) => c.direction !== 'promote' && c.employee_id === employeeId && phtDateOf(c.changed_at) === date)
  return change ? (change.direction === 'demote' ? 'Demoted' : 'Role changed') : null
}

/**
 * The changes, newest first. An event is decided per END of a period: a start counts only for a period opened in the app, an
 * end for app and opening periods that a store merge did not make; typed and paper periods give none. An end and a start of
 * one person at one site on the same day are one position change; an end on the day a period at another site was recorded is
 * a move; a promotion and the assignment recorded the same day at its site are one line. Security Assistants are left out.
 * Pass every period of the people concerned: a move needs both sites.
 */
export function supervisorChangeEvents(input: {
  periods: readonly PositionHistoryRow[]
  classifications: readonly ClassificationChangeRow[]
  exits?: readonly ExitSnapshotRow[]
}): SupervisorChangeEvent[] {
  const periods = [...input.periods].sort((a, b) => a.id - b.id)
  const starts = new Set(periods.filter((p) => p.source === 'app'))
  const ends = periods.filter((p) => p.ended_on !== null && !p.merged_away && (p.source === 'app' || p.source === 'opening'))

  /** Takes the first unused start that fits. */
  const takeStart = (fits: (s: PositionHistoryRow) => boolean) => {
    for (const s of starts) if (fits(s)) { starts.delete(s); return s }
    return undefined
  }

  const changed: Step[] = []
  const left: PositionHistoryRow[] = []
  for (const end of ends) {
    const start = takeStart((s) => s.id !== end.id && s.employee_id === end.employee_id && siteKey(s) === siteKey(end)
      && (s.started_on ?? phtDateOf(s.created_at)) === end.ended_on)
    if (start) changed.push({ start, end })
    else left.push(end)
  }

  const events: SupervisorChangeEvent[] = []
  // Guard to or from Security Assistant is a Security Assistant's own change; supervisor to or from one stays.
  const roleChanges = input.classifications.filter((c) => !([c.from_type, c.to_type].includes('sa') && [c.from_type, c.to_type].includes('guard')))
  for (const c of roleChanges) {
    let assignment: PositionHistoryRow | undefined
    if (c.direction === 'promote' && c.detachment_id) {
      const day = phtDateOf(c.changed_at)
      const fits = (s: PositionHistoryRow) =>
        s.employee_id === c.employee_id && s.detachment_id === c.detachment_id && phtDateOf(s.created_at) === day
      const at = changed.findIndex((step) => fits(step.start!))
      assignment = at >= 0 ? changed.splice(at, 1)[0].start : takeStart(fits)
    }
    events.push(classificationEvent(c, assignment))
  }

  const steps: Step[] = [...changed]
  for (const end of left) {
    const start = takeStart((s) => s.employee_id === end.employee_id && siteKey(s) !== siteKey(end) && phtDateOf(s.created_at) === end.ended_on)
    steps.push({ start, end })
  }
  for (const start of starts) steps.push({ start })

  for (const step of steps) {
    const positions = [step.start?.position, step.end?.position].filter(Boolean)
    if (positions.every((p) => p === SA)) continue
    const event = stepEvent(step)
    if (event.kind === 'removed' && !event.reason) {
      event.cause = exitCause(step.end!, periods, input.exits ?? []) ?? roleChangeCause(event.employeeId, event.date, roleChanges)
    }
    events.push(event)
  }

  return events.sort((a, b) => b.date.localeCompare(a.date) || a.employeeId.localeCompare(b.employeeId) || a.key.localeCompare(b.key))
}

/** A change with the names the screens show. */
export interface SupervisorChange extends SupervisorChangeEvent {
  employeeName: string | null
  guardCode: string | null
  actorName: string | null
  reasonAddedByName: string | null
}

type Named = { employees?: { full_name: string | null; guard_code: string | null } | null }

const PERIOD_COLUMNS = 'id, employee_id, detachment_id, detachment_name, position, started_on, ended_on, reason, end_reason, source, merged_away, '
  + 'evidence_order_id, created_at, created_by, closed_by, detachments!detachment_id(name), employees!employee_id(full_name, guard_code)'
const CLASSIFICATION_COLUMNS = 'id, employee_id, from_type, to_type, direction, detachment_id, position, reason, reason_added_by, reason_added_at, '
  + 'changed_at, changed_by, detachments!detachment_id(name), employees!employee_id(full_name, guard_code)'
const EXIT_COLUMNS = 'id, employee_id, detachment_id, detachment_name, exit_status, exited_at'

/** The changes, all of them or one detachment's or one employee's, newest first. Every read is whole and a failed one throws. */
export async function loadSupervisorChanges(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  filter: { detachmentId?: string; employeeId?: string } = {},
): Promise<SupervisorChange[]> {
  const { detachmentId, employeeId } = filter

  // Whose rows to read: null = everyone's. A move has a row at each of two sites, so a detachment reads its people whole.
  let ids: string[] | null = employeeId ? [employeeId] : null
  if (!ids && detachmentId) {
    const [there, changedThere] = await Promise.all(['supervisor_position_history', 'employee_classification_changes'].map((table) =>
      fetchAllRows<{ employee_id: string }>(() => supabase.from(table).select('id, employee_id').eq('detachment_id', detachmentId))))
    ids = [...new Set([...there, ...changedThere].map((r) => r.employee_id))]
  }

  const read = <T>(table: string, columns: string): Promise<T[]> =>
    ids
      ? selectAllInChunks<T>(ids, (chunk) => supabase.from(table).select(columns).in('employee_id', chunk))
      : fetchAllRows<T>(() => supabase.from(table).select(columns))

  const [periods, classifications, exits] = await Promise.all([
    read<PositionHistoryRow & Named>('supervisor_position_history', PERIOD_COLUMNS),
    read<ClassificationChangeRow & Named>('employee_classification_changes', CLASSIFICATION_COLUMNS),
    read<ExitSnapshotRow>('supervisor_exit_snapshots', EXIT_COLUMNS),
  ])

  const events = supervisorChangeEvents({ periods, classifications, exits })
    .filter((e) => !detachmentId || e.detachmentId === detachmentId || e.fromDetachmentId === detachmentId)

  const people = new Map([...periods, ...classifications].map((r) => [r.employee_id, r.employees]))
  const userIds = [...new Set(events.flatMap((e) => [e.actorId, e.reasonAddedBy]).filter((v): v is string => !!v))]
  const users = await selectInChunksStrict<{ id: string; full_name: string | null; first_name: string | null; last_name: string | null }>(
    userIds,
    (chunk) => supabase.from('profiles').select('id, full_name, first_name, last_name').in('id', chunk),
  )
  const userName = new Map(users.map((u) => [u.id, profileName(u) ?? `(account ${u.id.slice(0, 8)})`]))

  return events.map((e) => ({
    ...e,
    employeeName: people.get(e.employeeId)?.full_name ?? null,
    guardCode: people.get(e.employeeId)?.guard_code ?? null,
    actorName: (e.actorId && userName.get(e.actorId)) || null,
    reasonAddedByName: (e.reasonAddedBy && userName.get(e.reasonAddedBy)) || null,
  }))
}
