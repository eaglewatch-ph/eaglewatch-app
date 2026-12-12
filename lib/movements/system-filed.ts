// lib/movements/system-filed.ts
//
// "System-filed" movements: rows the non-login system actor (lib/system-actor.ts)
// wrote on nobody's behalf. Two writers today:
//   - the roster import (`_reseed_employees_run`): an out-movement per guard it
//     moves onto a leave/AWOL/etc. status, and (from Deployment Statistics PR 3)
//     a "returned to duty" assignment_order / on_duty_borrowed per guard it puts
//     back on duty. Notes start "Auto-filed by roster reseed".
//   - the stale-leave sweep (close_stale_leave_returns): an assignment_order that
//     closes an overdue leave. Notes start "Auto-filed: closes overdue".
//   - the nightly Resignation run (#2607, `_resignation_overdue_movement_impl`): a PENDING `resigned` movement
//     after a resignation letter's last working day passed. Notes start "Auto-filed: last working day passed".
//
// A system-filed assignment order / borrowed row is bookkeeping, not an order a
// person issued: it creates no arrival obligation, is not the guard's "current
// AO", is not a firearm source, and never makes a real AO a "duplicate". This
// module is THE one place that rule lives, so every reader asks the same
// question. Pure and client-safe: constants, predicates and a query helper only.
//
// Keyed on `submitted_by` + `notes` (both readable under RLS), never on the
// roster_import_movements provenance table, which has no session grant.

import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'

/** The movement types a system-filed RETURN to duty is written as
 *  (assignment_order, or on_duty_borrowed when the sheet says borrowed). */
export const SYSTEM_FILED_RETURN_TYPES = ['assignment_order', 'on_duty_borrowed'] as const

/** Notes prefix of every row the roster import files (SPREAD trigger LIKE 'Auto-filed by roster reseed%'). */
export const ROSTER_IMPORT_NOTES_PREFIX = 'Auto-filed by roster reseed'
/** Notes prefix of the stale-leave sweep's assignment orders (20260709170000_close_stale_leave_returns_rpc.sql). */
export const LEAVE_SWEEP_NOTES_PREFIX = 'Auto-filed: closes overdue'
/** Notes prefix of the nightly Resignation run's movements (20270114100300; the row guard 20270114100400 refuses an edit that drops it). */
export const RESIGNATION_SWEEP_NOTES_PREFIX = 'Auto-filed: last working day passed'

/** Who filed a system-actor row: the roster import, the stale-leave sweep, or another cron (AWOL flip, …). */
export type SystemFiledSource = 'roster_import' | 'leave_sweep' | 'resignation_sweep' | 'system'

/** The columns the predicates read. All optional: a row that lacks one is simply not matched. */
export type SystemFiledRow = {
  submitted_by?: string | null
  notes?: string | null
  movement_type?: string | null
}

/** Fixed refusal for lifecycle changes to a return the roster import filed (D7h; the DB trigger is the hard line). */
export const SYSTEM_FILED_IMPORT_RETURN_REFUSAL =
  'Recorded by the roster import — correct the roster sheet instead.'

/** Fixed refusal for printing a system-filed assignment order (no order was ever issued, so there is no paperwork). */
export const SYSTEM_FILED_AO_PRINT_REFUSAL =
  'Filed automatically by the system, so there is no assignment order to print.'

/** Fixed refusal for an edit that would strip the roster-import marker from the notes of a return the import filed. */
export const SYSTEM_FILED_IMPORT_NOTES_REFUSAL =
  'This return was recorded by the roster import. Keep the note that says so at the start; add your own text after it.'

/** True when `notes` still opens with the roster-import marker (the marker `systemFiledSource` and the DB trigger key on). */
export function keepsRosterImportNotesPrefix(notes: string | null | undefined): boolean {
  return (notes ?? '').startsWith(ROSTER_IMPORT_NOTES_PREFIX)
}

/** Fixed refusal for an arrival sound-off against a system-filed assignment order. */
export const SYSTEM_FILED_ARRIVAL_REFUSAL =
  'This assignment order was filed automatically by the system, so no arrival sound-off applies.'

function isReturnType(movementType: string | null | undefined): boolean {
  return (SYSTEM_FILED_RETURN_TYPES as readonly string[]).includes(movementType ?? '')
}

/** True when the system actor filed the row (any type). */
export function isSystemFiled(row: SystemFiledRow): boolean {
  return row.submitted_by === SYSTEM_ACTOR_ID
}

/** True for a system-filed assignment_order / on_duty_borrowed row: the rows the arrival,
 *  current-AO, firearm and duplicate readers ignore. Mirrors `excludeSystemFiledAos`. */
export function isSystemFiledAo(row: SystemFiledRow): boolean {
  return isSystemFiled(row) && isReturnType(row.movement_type)
}

/** Which writer filed a system-actor row; null when a person filed it. */
export function systemFiledSource(row: SystemFiledRow): SystemFiledSource | null {
  if (!isSystemFiled(row)) return null
  const notes = row.notes ?? ''
  if (notes.startsWith(ROSTER_IMPORT_NOTES_PREFIX)) return 'roster_import'
  if (notes.startsWith(LEAVE_SWEEP_NOTES_PREFIX)) return 'leave_sweep'
  if (notes.startsWith(RESIGNATION_SWEEP_NOTES_PREFIX)) return 'resignation_sweep'
  return 'system'
}

/** True for a return the roster import filed (system actor, import notes, AO/borrowed type): the
 *  rows whose status/detachment must never be reverted or re-applied from the app (the DB trigger
 *  enforces the same set; this is the friendly first line and the UI affordance gate). The import's
 *  OUT-movements (leave, AWOL, …) carry the same prefix but a different type, and stay editable. */
export function isSystemFiledImportReturn(row: SystemFiledRow): boolean {
  return systemFiledSource(row) === 'roster_import' && isReturnType(row.movement_type)
}

/** True for a Resignation the nightly run filed (system actor, run notes, `resigned` type): the rows only Discipline / Deployment
 *  staff may acknowledge or cancel (the DB row guard `guard_movement_resignation_sweep_guard` is the hard line; this is the friendly first line). */
export function isAutoFiledResignation(row: SystemFiledRow): boolean {
  return systemFiledSource(row) === 'resignation_sweep' && row.movement_type === 'resigned'
}

/** True when `notes` still opens with the Resignation run's marker (the row guard refuses an edit that drops it). */
export function keepsResignationSweepNotesPrefix(notes: string | null | undefined): boolean {
  return (notes ?? '').startsWith(RESIGNATION_SWEEP_NOTES_PREFIX)
}

/** The only moves an auto-filed Resignation has, for a viewer who may act on it (SQL twin: the row guard's edge list). No Flag, no
 *  Undo (acknowledged -> pending would strand it: the letter is dead once the guard's epoch moved), no Withdraw (the filer is the system). */
export function autoFiledResignationTargets(current: string, canAct: boolean): string[] {
  if (!canAct) return []
  if (current === 'pending') return ['acknowledged', 'cancelled']
  if (current === 'needs_review') return ['acknowledged', 'cancelled', 'pending']
  if (current === 'acknowledged') return ['cancelled']
  return []
}

/** The row guard's five refusals (20270114100400). The database texts are `<key>: <text>`; every one is the same SQLSTATE family, so the
 *  app maps on the KEY and shows these fixed texts, which equal the database's (pinned by a source test). */
export const RESIGNATION_SWEEP_REFUSALS = {
  resignation_sweep_row_locked:
    'Filed automatically from the resignation letter: only Acknowledge or Cancel apply, and the guard, type and filer stay as filed.',
  resignation_sweep_actor: 'Only Discipline or Deployment staff can act on an auto-filed Resignation.',
  resignation_sweep_row_stale:
    "The resignation letter changed after this Resignation was filed. Check the letter; tonight's run updates this movement.",
  resignation_sweep_person_waiting:
    "A Resignation filed by a person is waiting for this guard. Acknowledge that one; tonight's run withdraws this movement.",
  resignation_sweep_row_not_applied:
    "An auto-filed Resignation must change the guard's status in the same step — use Acknowledge on Guard Movement.",
} as const

export const AUTO_FILED_RESIGNATION_LOCKED_REFUSAL = RESIGNATION_SWEEP_REFUSALS.resignation_sweep_row_locked
export const AUTO_FILED_RESIGNATION_ACTOR_REFUSAL = RESIGNATION_SWEEP_REFUSALS.resignation_sweep_actor

/** The fixed refusal for a database error raised by the row guard (matched on the key at the start of the message), else null. */
export function resignationSweepRefusal(error: { message?: unknown } | null | undefined): string | null {
  const text = typeof error?.message === 'string' ? error.message : ''
  for (const [key, refusal] of Object.entries(RESIGNATION_SWEEP_REFUSALS)) {
    if (text.startsWith(`${key}:`)) return refusal
  }
  return null
}

/** The friendly refusal for a status change `to` on an auto-filed Resignation, or null when the viewer may make it. */
export function autoFiledResignationRefusal(from: string, to: string, canAct: boolean): string | null {
  if (!canAct) return AUTO_FILED_RESIGNATION_ACTOR_REFUSAL
  return autoFiledResignationTargets(from, true).includes(to) ? null : AUTO_FILED_RESIGNATION_LOCKED_REFUSAL
}

/**
 * PostgREST `or` filter that KEEPS every row except a system-actor assignment_order /
 * on_duty_borrowed one: NOT (submitted_by = actor AND movement_type IN (…)). By De Morgan that is
 *   submitted_by IS NULL OR submitted_by <> actor OR movement_type NOT IN (…)
 * The explicit `is.null` branch matters: SQL `NULL <> actor` is NULL (not true), so a bare
 * `.neq('submitted_by', actor)` would silently drop every row with no submitter.
 */
export const KEEP_NON_SYSTEM_FILED_AOS_OR =
  `submitted_by.is.null,submitted_by.neq.${SYSTEM_ACTOR_ID},` +
  `movement_type.not.in.(${SYSTEM_FILED_RETURN_TYPES.join(',')})`

/**
 * Narrow a `guard_movement_reports` query to rows that are not system-filed AO/borrowed rows.
 * Chain it like any other filter (it ANDs with the rest of the query, including other `.or()`s).
 * Works on the admin, session and browser clients alike.
 */
export function excludeSystemFiledAos<Q extends { or(filters: string): Q }>(query: Q): Q {
  return query.or(KEEP_NON_SYSTEM_FILED_AOS_OR)
}
