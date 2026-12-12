// Pure helpers for the employee edit history (#2746): who an entry's editor is, what a changed field reads like, and the
// keyset-cursor shape. No server deps (client-safe), so the reader (edit-history.ts, server-only), the list component and the
// "Show older" action all share ONE wording and ONE cursor rule.
import { employeeStatusText, EMPLOYEE_TYPE_LABELS } from '@/lib/employees'
import { formatDatePHT } from '@/lib/datetime/pht'
import { formatPhtDateTime, parsePhtInstant } from '@/lib/datetime/pht-datetime'
import {
  CIVIL_STATUS_OPTIONS,
  EMPLOYMENT_TYPE_OPTIONS,
  GENDER_OPTIONS,
} from '@/app/dashboard/admin/human-resources/employees/new/employee-form-options'
import { getRoleLabel } from '@/lib/roles'
import { isSystemActor } from '@/lib/system-actor'
import { pickPrimaryOrLoneAlias } from '@/lib/employees/employee-for-user'
import type { UserRole } from '@/types/auth'

/** The day recording began (Asia/Manila, ship day of PR 1's migration): the empty-state text names it. No backfill. */
export const EDIT_HISTORY_STARTED_TEXT = 'Dec 7, 2026'
export const EDIT_HISTORY_EMPTY_TEXT = `No edits recorded yet (history started ${EDIT_HISTORY_STARTED_TEXT})`
/** A failed read is never the empty text and never "Deleted account". */
export const EDIT_HISTORY_ERROR_TEXT = "Edit history couldn't be loaded"

export type EditorProfile = {
  id: string
  full_name: string | null
  email: string | null
  roles: string[] | null
  status?: string | null
}

export type EditorEmployee = {
  id: string
  full_name: string | null
  position: string | null
  status: string | null
  user_id: string | null
  linked_user_ids: string[] | null
}

/** Everything editorLabel needs, read once per page of history. */
export type EditorDirectory = {
  profiles: ReadonlyMap<string, EditorProfile>
  employees: readonly EditorEmployee[]
}

/** The ONE employee record a login resolves to: the primary `user_id` holder (legacy duplicate primaries -> lowest employee
 *  id, the tie-break of lib/auth.ts), else a LONE alias (`linked_user_ids`) match; two or more alias-only matches are ambiguous
 *  (legacy duplicates) -> null, never a guess. Same rule as lib/auth.ts / lib/employees/employee-for-user.ts. */
function employeeForLogin(userId: string, employees: readonly EditorEmployee[]): EditorEmployee | null {
  const matches = employees
    .filter((e) => e.user_id === userId || (e.linked_user_ids ?? []).includes(userId))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return pickPrimaryOrLoneAlias(matches, userId)
}

const DELETED_ACCOUNT = 'Deleted account'

/** The account's own name (profile name, else email), used inside the impersonation phrase and for account-valued fields. */
export function accountName(userId: string, dir: EditorDirectory): string {
  const emp = employeeForLogin(userId, dir.employees)
  const p = dir.profiles.get(userId)
  return emp?.full_name?.trim() || p?.full_name?.trim() || p?.email?.trim() || DELETED_ACCOUNT
}

/** An account-valued field's label: the login's own email (profile), else the profile's name, else the stored id. NOT the linked employee's name: every login
 *  of one employee resolves to the same employee, so "Name -> Name" would not say which login changed (Make primary). */
export function accountLabel(userId: string, dir: EditorDirectory): string {
  const p = dir.profiles.get(userId)
  // A login with no profile keeps its stored id, so two deleted logins stay distinguishable even while an employee's
  // linked_user_ids (no FK) still lists them ("Deleted account" or the employee's name twice would not).
  return p?.email?.trim() || p?.full_name?.trim() || `${DELETED_ACCOUNT} (${userId})`
}

/**
 * "Name · Position · Status" for an editor with a linked employee record (read live), "Name or email · Role" for one without
 * (a super admin account), "System" for no actor / the system account, "Deleted account" for an id nothing resolves.
 */
export function editorLabel(userId: string | null | undefined, dir: EditorDirectory): string {
  if (!userId || isSystemActor(userId)) return 'System'
  const emp = employeeForLogin(userId, dir.employees)
  if (emp) {
    return [emp.full_name?.trim() || accountName(userId, dir), emp.position?.trim(), emp.status ? employeeStatusText(emp.status) : null]
      .filter(Boolean)
      .join(' · ')
  }
  const p = dir.profiles.get(userId)
  if (!p) return 'Deleted account'
  const who = p.full_name?.trim() || p.email?.trim() || 'Unknown'
  const roles = (p.roles ?? []).map((r) => getRoleLabel(r as UserRole) ?? r)
  return roles.length > 0 ? `${who} · ${roles.join(', ')}` : who
}

/** The full attribution: the editor, plus "(signed in as X by Y)" when a super admin edited while impersonating. */
export function attributionLabel(actorId: string | null, impersonatorId: string | null, dir: EditorDirectory): string {
  const base = editorLabel(actorId, dir)
  if (!actorId || !impersonatorId) return base
  return `${base} (signed in as ${accountName(actorId, dir)} by ${accountName(impersonatorId, dir)})`
}

// ---------------------------------------------------------------------------------------------------------------------
// fields
// ---------------------------------------------------------------------------------------------------------------------

const FIELD_LABELS: Record<string, string> = {
  full_name: 'Full name',
  guard_code: 'Guard code',
  employee_type: 'Employee type',
  employment_type: 'Employment type',
  detachment_id: 'Detachment',
  store_id: 'Store',
  user_id: 'Linked account',
  linked_user_ids: 'Other linked accounts',
  birth_date: 'Birth date',
  start_date: 'Start date',
  end_date: 'End date',
  license_expiry_date: 'License expiry',
  contact_number: 'Contact number',
  is_non_confirming: 'Non-confirming',
  travel_grade_admin: 'Travel grade (admin)',
  links_version: 'Account links version',
  training_enrollment_synced_at: 'Training enrollment synced',
  sss_number: 'SSS number',
  bir_tin: 'BIR TIN',
  philhealth_prn: 'PhilHealth PRN',
  hdmf_id: 'HDMF ID',
  gss_number: 'GSS number',
  with_atm: 'With ATM',
}

export function fieldLabel(field: string): string {
  const known = FIELD_LABELS[field]
  if (known) return known
  const spaced = field.replace(/_/g, ' ').trim()
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

export type RawChange = { old?: unknown; new?: unknown; withheld?: boolean } | null | undefined

export type ChangeLine = {
  field: string
  label: string
  /** True for a value-withheld field: `text` is just "changed", no value is ever rendered. */
  withheld: boolean
  /** "changed" (withheld), "old -> new", "set to X" (insert / was empty) or "cleared (was X)". */
  text: string
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

/** Fields whose values are account ids, and fields whose values are ids of other rows (resolved to a name per page). */
export const ACCOUNT_FIELDS = ['user_id', 'linked_user_ids']
export const DETACHMENT_FIELD = 'detachment_id'
export const STORE_FIELD = 'store_id'
const RESOLVED_FIELDS = [...ACCOUNT_FIELDS, DETACHMENT_FIELD, STORE_FIELD]

/** Resolves an id held by `field` to its display text; the default shows the id. */
export type IdResolver = (field: string, id: string) => string

/** timestamptz columns of the value allowlist (employees_edit_history_columns()): shown as a PHT date + time, like the list's own time. */
const TIMESTAMP_FIELDS: readonly string[] = ['created_at', 'training_enrollment_synced_at']
/** `date` columns of the value allowlist: a PHT calendar day (formatDatePHT anchors at noon UTC, so no day shift). */
const DATE_FIELDS: readonly string[] = [
  'birth_date',
  'start_date',
  'end_date',
  'license_expiry_date',
  'regularization_date',
  'latest_uniform_release',
  'latest_vitamins_release',
]
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/

/** The labels the form / profile already use for a stored key; an unknown key (legacy free text) stays as stored. */
const ENUM_LABELS: Record<string, ReadonlyMap<string, string>> = {
  employee_type: new Map(Object.entries(EMPLOYEE_TYPE_LABELS)),
  employment_type: new Map(EMPLOYMENT_TYPE_OPTIONS.map((o) => [o.value, o.label])),
  gender: new Map(GENDER_OPTIONS.map((o) => [o.value, o.label])),
  civil_status: new Map(CIVIL_STATUS_OPTIONS.map((o) => [o.value, o.label])),
}

function valueText(field: string, v: unknown, resolve: IdResolver): string {
  if (v === null || v === undefined || v === '') return 'empty'
  if (field === 'status' && typeof v === 'string') return employeeStatusText(v)
  if (typeof v === 'string') {
    if (TIMESTAMP_FIELDS.includes(field)) {
      const t = formatPhtDateTime(v, 'medium')
      return t === 'Invalid Date' ? v : t
    }
    if (DATE_FIELDS.includes(field) && DATE_ONLY_RE.test(v)) {
      const t = formatDatePHT(v)
      return t === 'Invalid Date' ? v : t
    }
    const label = ENUM_LABELS[field]?.get(v)
    if (label) return label
  }
  if (Array.isArray(v)) {
    if (v.length === 0) return 'empty'
    return v.map((x) => valueText(field, x, resolve)).join(', ')
  }
  if (typeof v === 'boolean') return v ? 'Yes' : 'No'
  if (typeof v === 'string' && RESOLVED_FIELDS.includes(field) && UUID_RE.test(v)) return resolve(field, v)
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

/**
 * One changed field as a line. A withheld field (government ID, bank detail, any column no HR screen shows) is "changed" and
 * NOTHING else: its value is not in the row to begin with, so this can never leak one.
 */
export function formatChange(field: string, change: RawChange, resolve: IdResolver = (_field, id) => id): ChangeLine {
  const label = fieldLabel(field)
  if (!change || change.withheld === true) return { field, label, withheld: true, text: 'changed' }
  const hasOld = Object.prototype.hasOwnProperty.call(change, 'old') && change.old !== null && change.old !== undefined && change.old !== ''
  const hasNew = Object.prototype.hasOwnProperty.call(change, 'new') && change.new !== null && change.new !== undefined && change.new !== ''
  let text: string
  const oldText = valueText(field, change.old, resolve)
  const newText = valueText(field, change.new, resolve)
  // One Save's rows merged (mergeGroupChanges) can end where they began (a typo corrected back): never "Guard → Guard" / "empty → empty".
  // "Set back" is decided on the STORED values (JSON-equal, so equal arrays match), never the rendered text: two different ids that
  // resolve to one display name, or null vs '', render alike but the record did move, so they read plain "changed".
  if (Object.prototype.hasOwnProperty.call(change, 'old') && Object.prototype.hasOwnProperty.call(change, 'new') && oldText === newText) {
    text = JSON.stringify(change.old ?? null) === JSON.stringify(change.new ?? null) ? `changed, then set back to ${oldText}` : 'changed'
  } else if (hasOld && hasNew) text = `${oldText} → ${newText}`
  else if (hasNew) text = `set to ${valueText(field, change.new, resolve)}`
  else if (hasOld) text = `cleared (was ${valueText(field, change.old, resolve)})`
  else text = 'changed'
  return { field, label, withheld: false, text }
}

/** Every id a `changes` object holds in the given fields (account ids, detachment ids, store ids: resolution targets). */
export function idsInChanges(changes: Record<string, RawChange> | null | undefined, fields: readonly string[]): string[] {
  const out: string[] = []
  const take = (v: unknown) => {
    if (typeof v === 'string' && UUID_RE.test(v)) out.push(v)
    else if (Array.isArray(v)) v.forEach(take)
  }
  for (const field of fields) {
    const c = changes?.[field]
    if (!c || c.withheld === true) continue
    take(c.old)
    take(c.new)
  }
  return out
}

export type EditHistoryEntry = {
  id: number
  op: 'insert' | 'update' | 'delete'
  /** Raw Postgres timestamptz text (microseconds); render with PhtDateTime, never round-trip it through Date for paging. */
  changedAt: string
  /** "Name · Position · Status" etc., with "(signed in as X by Y)" for an impersonated edit. */
  editor: string
  changes: ChangeLine[]
}

/** One entry of the by-account list (Manage Users sheet): the same entry plus the employee it changed. `employeeName` null = the
 *  employee record no longer exists ("Deleted employee", no link). `editor` is null when the account itself made the edit (nothing to
 *  attribute); otherwise the full attribution, which names the impersonation ("... signed in as X by Y"). */
export type AccountEditHistoryEntry = Omit<EditHistoryEntry, 'editor'> & {
  employeeId: string
  employeeName: string | null
  editor: string | null
}

/** The "Last edited by" line (profile header, Edit Employee heading). `edited`: the newest entry a person made (system-bookkeeping-only
 *  entries never count); `none`: nothing recorded yet; `error`: the read failed (never shown as `none`). */
export type LastEdit =
  | { status: 'edited'; label: string; at: string }
  | { status: 'none' }
  | { status: 'error' }

/** The line out of a page 1 read (the reader's result): the newest entry, which with grouping is the newest Save. */
export function lastEditOf(
  page: { ok: false } | { ok: true; entries: ReadonlyArray<Pick<EditHistoryEntry, 'editor' | 'changedAt'>> },
): LastEdit {
  if (!page.ok) return { status: 'error' }
  const newest = page.entries[0]
  return newest ? { status: 'edited', label: newest.editor, at: newest.changedAt } : { status: 'none' }
}

// ---------------------------------------------------------------------------------------------------------------------
// keyset cursor
// ---------------------------------------------------------------------------------------------------------------------

/** `changedAt` is the raw Postgres text of the last row's changed_at (microsecond precision): never a JS Date, which keeps
 *  milliseconds only and would skip or repeat rows that tie within the same millisecond. */
export type EditHistoryCursor = { changedAt: string; id: number }

// timestamptz as PostgREST / Postgres print it: 2026-12-07T10:20:30.123456+00:00 (or a space, +00, Z).
const CURSOR_TS_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$/

/** Validate an UNTRUSTED cursor (the "Show older" action receives it from the browser) before it reaches `.or()`. */
export function parseCursor(raw: unknown): EditHistoryCursor | null {
  if (!raw || typeof raw !== 'object') return null
  const { changedAt, id } = raw as { changedAt?: unknown; id?: unknown }
  if (typeof changedAt !== 'string' || !CURSOR_TS_RE.test(changedAt)) return null
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return null
  return { changedAt, id }
}

// ---------------------------------------------------------------------------------------------------------------------
// grouping: one Save = one entry (#3137)
// ---------------------------------------------------------------------------------------------------------------------

/**
 * One Save on Edit Employee writes several employees rows, so the table holds several history rows for it. They are grouped by
 * the editor and the clock, NOT by transaction id: `updateEmployee` makes three separate PostgREST calls (the main update,
 * `pruneStaleLinks`, the `hr_apply_employee_posting` RPC), and each call is its own transaction with its own txid. Owner
 * decision 2026-12-07: the same editor within 60 seconds.
 */
export const EDIT_GROUP_WINDOW_MS = 60_000

/** What grouping needs of a raw history row (the reader's HistoryRow satisfies it). */
export type GroupableRow = {
  id: number
  /** Rows of different employees never share a group (the by-account list mixes employees; one employee's list has one value). */
  employee_id?: string
  op: 'insert' | 'update' | 'delete'
  changed_at: string
  actor_id: string | null
  impersonator_id: string | null
}

function changedAtMs(row: GroupableRow): number {
  return parsePhtInstant(row.changed_at).getTime()
}

/**
 * Does `row` belong to the group whose NEWEST row is `anchor`? Same employee, same actor (null = null) and same impersonator, neither a delete
 * (a delete stands alone), and within the window of the NEWEST row (not chained from the previous one, so a group spans at
 * most 60 s). `row` is older than (or tied with) `anchor` in the `(changed_at DESC, id DESC)` order.
 */
export function joinsGroup(anchor: GroupableRow, row: GroupableRow): boolean {
  if (anchor.op === 'delete' || row.op === 'delete') return false
  if (anchor.employee_id !== row.employee_id) return false
  if (anchor.actor_id !== row.actor_id || anchor.impersonator_id !== row.impersonator_id) return false
  const gap = changedAtMs(anchor) - changedAtMs(row)
  return Number.isFinite(gap) && gap <= EDIT_GROUP_WINDOW_MS
}

/** Rows already ordered `(changed_at DESC, id DESC)` -> groups, each newest-first (`group[0]` is the group's newest row). */
export function groupEditRows<T extends GroupableRow>(rows: readonly T[]): T[][] {
  const groups: T[][] = []
  for (const row of rows) {
    const current = groups[groups.length - 1]
    if (current && joinsGroup(current[0], row)) current.push(row)
    else groups.push([row])
  }
  return groups
}

/** A group's op: `insert` when any row created the record, else the newest row's op (`update`, or a lone `delete`). */
export function groupOp(group: readonly GroupableRow[]): 'insert' | 'update' | 'delete' {
  return group.some((r) => r.op === 'insert') ? 'insert' : group[0].op
}

/**
 * A newest-first group's `changes` merged per field: `old` from the OLDEST row that touched the field, `new` from the NEWEST,
 * and a withheld occurrence anywhere keeps the field withheld ("changed" only, never a value). Fields keep the order in which
 * they were first changed, so the list is stable.
 */
export function mergeGroupChanges(group: ReadonlyArray<{ changes: Record<string, RawChange> | null }>): Record<string, RawChange> {
  const merged: Record<string, RawChange> = {}
  for (let i = group.length - 1; i >= 0; i--) {
    for (const [field, change] of Object.entries(group[i].changes ?? {})) {
      const prev = merged[field]
      const withheld = !change || change.withheld === true
      if (prev === undefined) {
        merged[field] = withheld ? { withheld: true } : { ...change }
      } else if (withheld || prev?.withheld === true) {
        merged[field] = { withheld: true }
      } else {
        // later (newer) row: keep the oldest `old`, take the newest `new`
        const next: { old?: unknown; new?: unknown } = { old: prev?.old, new: change.new }
        if (!Object.prototype.hasOwnProperty.call(change, 'new')) delete next.new
        merged[field] = next
      }
    }
  }
  return merged
}
